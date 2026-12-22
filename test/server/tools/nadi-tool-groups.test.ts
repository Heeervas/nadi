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
    work,
} from "../../helpers.ts";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import { ConfigStore } from "../../../src/server/runtime/config.ts";
import { BotPoliciesDoc } from "../../../src/server/storage/docs.ts";
import { createHandler } from "../../../src/server/http.ts";
import { startProfileSession } from "../../../src/server/nadi/bots/coordination/profile-sessions.ts";
import {
    EXPLICIT_ONLY_TOOLS,
    groupId,
    parseLocalTools,
    parseToolGroups,
    parseToolsField,
    renameSavedGroups,
    upgradeRetiredSelection,
    upgradeTemplateOverrides,
} from "../../../src/server/nadi/tools/tool-groups.ts";
import {
    inheritedSelection,
    parseTemplatesSource,
    seedStarterTemplates,
    STARTER_TEMPLATES_YAML,
} from "../../../src/server/nadi/tools/tool-templates.ts";

const directory = join(home, ".agents", "agents");
const systemOff =
    "system: {chatSearch: false, botSettings: false, sessionTools: false, mail: false}";

mkdirSync(directory, { recursive: true });
after(cleanUp);

test("every bundled tool has a picker group or a documented exception", async (t) => {
    const app = await openApp(scriptedModel(), join(root, "group-coverage"));

    t.after(() => app.close());
    const modules = [
        "agent-teams.ts",
        "antigravity.ts",
        "artifacts.ts",
        "ask.ts",
        "background.ts",
        "browser.ts",
        "camofox.ts",
        "codemode.ts",
        "diagrams.ts",
        "gallery.ts",
        "goals.ts",
        "guard.ts",
        "memory.ts",
        "nadi-apps.ts",
        "nadi-classify.ts",
        "nadi-evals.ts",
        "nadi-external-history.ts",
        "nadi-feedback.ts",
        "nadi-image.ts",
        "nadi-mcp.ts",
        "nadi-radar.ts",
        "nadi-samskara.ts",
        "nadi-skill-organize.ts",
        "nadi-tools-ui.ts",
        "nadi-transcription.ts",
        "nadi-vision.ts",
        "prompt.ts",
        "schedules.ts",
        "secrets.ts",
        "session-cleanup.ts",
        "session-title.ts",
        "session-tools.ts",
        "subagents.ts",
        "tool-search.ts",
        "triggers.ts",
    ];
    const bundled = app.loader.list().filter(({ source }) => source === "built-in");

    assert.deepEqual(bundled.map(({ file }) => file).sort(), modules);

    // The fixture has no drop-ins. Include normally-off registrations without running any tools.
    for (const { file, enabled } of bundled) {
        if (!enabled) {
            await app.setExtensionEnabled(owner(app), file, true);
        }
    }

    for (const { file, error } of app.loader.list()) {
        assert.equal(error, undefined, file);
    }

    const { recommended } = await app.toolPolicies.groups(owner(app));

    type Member = (typeof recommended)[number]["members"][number];
    const members = recommended
        .filter(({ kind }) => kind !== "plugin")
        .flatMap<Member>(({ members }) => members);
    const local = members.filter((member) => member.type === "local");
    const permissions = members.flatMap((member) => (member.type === "system" ? member.tools : []));
    const covered = new Set([
        ...local.filter(({ available }) => available).map(({ name }) => name),
        ...permissions,
    ]);
    const explicit = Object.keys(EXPLICIT_ONLY_TOOLS);
    const exceptions = new Set([...permissions, ...explicit]);
    const registered = new Set(app.registeredTools().map(({ tool }) => tool.name));

    assert.deepEqual([...registered].filter((name) => !covered.has(name)).sort(), explicit.sort());
    assert.deepEqual(
        local.filter(({ name }) => exceptions.has(name)),
        [],
    );
});

function agentFile(name: string, fields: string, system = systemOff) {
    const path = join(directory, `${name}.md`);

    writeFileSync(
        path,
        `---\nname: ${name}\nmodel: faux/faux-1\nnoidFolder: ${work}\n${system}\n${fields}\n---\n\r\nKeep this body.\r\n`,
    );

    return path;
}

async function bot(app: App, name: string, fields: string, system?: string) {
    const path = agentFile(name, fields, system);

    await app.bots.syncAgentFiles();
    const found = app.bots.list().find(({ bot }) => bot.file === path);

    assert.ok(found, `Expected the fixture bot ${name} to sync`);

    return found.conversationId;
}

async function api(app: App, t: import("node:test").TestContext) {
    const server = createServer(
        createHandler({
            app,
            listen: { host: "127.0.0.1", port: 0 },
            localOwner: false,
            restart() {},
        }),
    );

    await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
    t.after(() => {
        server.closeAllConnections();
        server.close();
    });
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/`;

    return (
        path: string,
        method = "GET",
        body?: unknown,
        token = app.config.ownerToken,
        withCsrfHeader = true,
    ) =>
        fetch(base + path, {
            method,
            headers: {
                authorization: `Bearer ${token}`,
                ...(withCsrfHeader ? { "X-Pocket": "1" } : {}),
                "Content-Type": "application/json",
            },
            body: JSON.stringify(body),
        });
}

async function received(response: Response, status = 200) {
    const value = await response.json();

    assert.equal(response.status, status, JSON.stringify(value));

    return value;
}

// Group and kit comparisons are about configurable tools, not built-in recall.
async function offered(app: App, id: ConversationId) {
    const { tools } = await (await app.conversation(id)).agent(context);

    return tools
        .map(({ name }) => name)
        .filter((name) => name !== "chat_search")
        .sort();
}

test("the guarded Tools editor honors a Om map without changing shared fields or open sessions", async (t) => {
    const app = await openApp(scriptedModel(), join(root, "namespaced-tools"));

    t.after(() => app.close());
    const fields = [
        'tools: "artifact, write, write"',
        "excludeTools: 'write, write'",
        "toolGroups: absent-group",
        "noid: {toolGroups: [core-coding], tools: [write], future-key: preserve}",
    ].join("\n");
    const id = await bot(app, "namespaced-tools", fields);
    const filePath = join(directory, "namespaced-tools.md");
    const request = await api(app, t);
    const path = `bots/${id}/tools`;
    const before = await received(await request(path));

    assert.deepEqual(before.profileDefaults.file.toolGroups, ["core-coding"]);
    assert.ok((await offered(app, id)).includes("read"));
    assert.ok(!(await offered(app, id)).includes("write"));
    await received(
        await request(`${path}/file`, "POST", { revision: "stale", toolGroups: [] }),
        409,
    );
    const cleared = await received(
        await request(`${path}/file`, "POST", {
            revision: before.profileDefaults.file.revision,
            tools: ["artifact", "write"],
            excludeTools: ["write"],
            toolGroups: [],
        }),
    );

    assert.deepEqual(cleared.profileDefaults.file.toolGroups, []);
    assert.ok(
        (await offered(app, id)).includes("read"),
        "save must not refresh the original session",
    );
    const fresh = await startProfileSession(app, owner(app), id, "noid-map-fresh");

    assert.ok(!(await offered(app, fresh.id)).includes("read"));
    assert.ok(!(await offered(app, fresh.id)).includes("write"));
    await received(await request(`c/${id}/reload`, "POST"));
    assert.ok(!(await offered(app, id)).includes("read"));
    const reset = await received(
        await request(`${path}/file`, "POST", {
            revision: cleared.profileDefaults.file.revision,
            toolGroups: null,
        }),
    );
    const written = readFileSync(filePath, "utf8");

    assert.equal(reset.profileDefaults.file.toolGroups, undefined);
    // An ordinary Save changes only nadi:; the legacy top-level line keeps its bytes.
    assert.match(written, /^toolGroups: absent-group$/m);
    assert.match(written, /^nadi: \{[^\n]*toolGroups: null/m);
    assert.match(written, /^noid: \{[^\n]*future-key: preserve[^\n]*\}$/m);
    assert.ok(written.includes(`tools: "artifact, write, write"\nexcludeTools: 'write, write'\n`));
    assert.ok(written.endsWith("\r\nKeep this body.\r\n"));
    const empty = await received(
        await request(`${path}/file`, "POST", {
            revision: reset.profileDefaults.file.revision,
            tools: [],
        }),
    );

    assert.deepEqual(empty.profileDefaults.file.tools, []);
    const omitted = await received(
        await request(`${path}/file`, "POST", {
            revision: empty.profileDefaults.file.revision,
            tools: null,
        }),
    );

    assert.equal(omitted.profileDefaults.file.tools, undefined);
    agentFile("namespaced-tools", "tools: []\nnoid: {toolGroups: invalid/group}");
    await assert.rejects(
        startProfileSession(app, owner(app), id, "invalid-noid-map"),
        /missing or could not be read/,
    );
});

test("only the owner can manage bounded group definitions; custom membership adds to built-ins", async (t) => {
    const app = await openApp(scriptedModel(), join(root, "group-api"));

    t.after(() => app.close());
    const request = await api(app, t);
    const guest = app.config.addUser("Guest", "guest");
    const path = "tool-groups/core-coding";

    await received(await request("tool-groups", "GET", undefined, guest.token), 403);
    const { explicitOnly } = await received(await request("tool-groups"));

    assert.deepEqual(
        explicitOnly,
        Object.entries(EXPLICIT_ONLY_TOOLS).map(([name, reason]) => ({ name, reason })),
    );
    await received(
        await request("tool-groups", "POST", { id: "private", tools: [] }, guest.token),
        403,
    );
    await received(await request(path, "PUT", { tools: [] }, guest.token), 403);
    await received(await request(path, "DELETE", undefined, guest.token), 403);

    const denied = await received(
        await request(
            "tool-groups",
            "POST",
            { id: "private", tools: [] },
            app.config.ownerToken,
            false,
        ),
        403,
    );

    assert.match(denied.error, /Missing X-Nadi header/);
    assert.deepEqual(app.config.toolGroups, {});

    for (const fields of [
        { id: "constructor", tools: [] },
        { id: "plugin:ask.ts", tools: ["ask"] },
        { id: "invalid", tools: ["mcp__private__read"] },
        { id: "invalid", tools: Array(257).fill("read") },
        { id: "invalid", tools: ["read"], system: { mail: true } },
    ]) {
        await received(await request("tool-groups", "POST", fields), 400);
    }

    const { groups } = await received(
        await request("tool-groups", "POST", {
            id: "core-coding",
            label: "Local coding",
            tools: ["read", "artifact", "artifact"],
        }),
        201,
    );
    const coding = groups.find(({ id }: { id: string }) => id === "core-coding");

    assert.equal(coding.label, "Local coding");
    assert.deepEqual(
        coding.tools,
        ["artifact", "bash", "edit", "find", "grep", "ls", "read", "write"].map((name) => ({
            name,
            available: true,
        })),
    );
    assert.deepEqual(new ConfigStore(app.dataDir).toolGroups["core-coding"]?.tools, [
        "read",
        "artifact",
    ]);
    await received(await request(path, "PUT", { tools: ["uninstalled_fixture"] }));
    const deleted = await received(await request(path, "DELETE"));

    assert.equal(
        deleted.groups.find(({ id }: { id: string }) => id === "core-coding").label,
        "Core coding",
    );
    assert.deepEqual(app.config.toolGroups, {});
});

test("empty selections, exclusions, partial saves and scoped follow-file never widen a bot", async (t) => {
    const app = await openApp(scriptedModel(), join(root, "atomic-groups"));

    t.after(() => app.close());
    app.config.editToolGroup("core-coding", {
        definition: { tools: ["desktop", "bot_create", "bot_delegate"] },
    });
    const id = await bot(
        app,
        "atomic-groups",
        "toolGroups: core-coding, core-coding\nexcludeTools: bash, edit, write, write",
    );
    const request = await api(app, t);
    const path = `bots/${id}/tools`;

    assert.deepEqual(await offered(app, id), ["find", "grep", "ls", "read"]);
    const partial = await received(
        await request(path, "POST", { mcp: ["alpha"], codemodeTools: ["read"] }),
    );

    assert.equal(partial.profileDefaults.source, "file");
    assert.deepEqual(partial.profileDefaults.toolGroups, ["core-coding"]);
    assert.deepEqual(await offered(app, id), ["find", "grep", "ls", "read"]);

    for (const selection of [
        { toolGroups: [] },
        { toolGroups: ["not-installed"] },
        { tools: [], replaceLocal: true },
    ]) {
        await received(await request(path, "POST", selection));
        const view = await received(await request(`${path}?conversationId=${id}`));

        assert.equal(view.profileDefaults.source, "file");
        assert.equal(view.thisChat.usesDefaults, false);
        assert.deepEqual(
            view.profileDefaults.missingGroups,
            "toolGroups" in selection ? selection.toolGroups : [],
        );
        assert.deepEqual(await offered(app, id), []);
    }

    const stillNarrow = await received(await request(path, "POST", { mcp: ["beta"] }));

    assert.equal(stillNarrow.profileDefaults.source, "file");
    assert.deepEqual(stillNarrow.profileDefaults.tools, []);
    assert.deepEqual(await offered(app, id), []);
    // A separate file edit is visible after Follow file; the new save did not create an override.
    const file = join(directory, "atomic-groups.md");
    const written = readFileSync(file, "utf8");

    // NS: Om's picks go under noid:, and the shared excludeTools keeps its bytes.
    assert.match(written, /^nadi: \{[^\n]* tools: \[\], toolGroups: null, excludeTools: null \}$/m);
    assert.match(written, /^excludeTools: bash, edit, write, write$/m);
    writeFileSync(file, written.replace(" tools: [],", " tools: [read],"));
    const followed = await received(await request(`${path}/follow-file`, "POST"));

    assert.equal(followed.profileDefaults.source, "file");
    assert.deepEqual(followed.mcp.grants, ["beta"]);
    assert.deepEqual(followed.configuredCodemodeTools, ["read"]);
    assert.deepEqual(await offered(app, id), ["read"]);
});

test("legacy capability saves preserve group selections and use profile defaults after reload", async (t) => {
    const app = await openApp(scriptedModel(), join(root, "legacy-group-save"));

    t.after(() => app.close());
    const id = await bot(
        app,
        "legacy-group-save",
        "tools: [artifact, write]\ntoolGroups: [core-coding]\nexcludeTools: [write]",
    );
    const request = await api(app, t);
    const path = `bots/${id}/tools`;

    const legacyToggle = async () => {
        const view = await received(await request(path));
        const tools = view.usesDefaults
            ? null
            : view.tools
                  .filter(({ on }: { on: boolean }) => on)
                  .map(({ name }: { name: string }) => name);
        const saved = await received(
            await request(path, "POST", {
                tools,
                system: { ...view.system, chatSearch: !view.system.chatSearch },
            }),
        );

        assert.equal(saved.system.chatSearch, !view.system.chatSearch);

        return saved.profileDefaults;
    };

    const file = await legacyToggle();

    assert.equal(file.source, "file");
    assert.deepEqual(file.tools, ["artifact", "write"]);
    assert.deepEqual(file.toolGroups, ["core-coding"]);
    assert.deepEqual(file.excludeTools, ["write"]);
    assert.ok((await offered(app, id)).includes("read"));
    assert.ok(!(await offered(app, id)).includes("write"));
    await received(
        await request(path, "POST", {
            tools: ["artifact"],
            toolGroups: ["research-web"],
            excludeTools: ["browser"],
        }),
    );
    const selected = await legacyToggle();

    assert.equal(selected.source, "file");
    assert.deepEqual(selected.toolGroups, ["research-web"]);
    assert.deepEqual(selected.excludeTools, ["browser"]);
    const profile = app.sessionMeta(id)!.bot!;

    await app.harness.commit(
        (tx) => app.toolPolicies.apply(tx, id, profile, { local: { tools: [] } }),
        context,
    );
    agentFile("legacy-group-save", ""); // The file's dynamic defaults are only for the reloaded chat.
    await received(await request(`c/${id}/reload`, "POST"));
    assert.ok((await offered(app, id)).includes("write"));
    const saved = await legacyToggle();

    assert.equal(saved.usesDefaults, false);
    assert.deepEqual(saved.tools, []);
    const fresh = await startProfileSession(app, owner(app), id, "after-legacy-toggle");

    assert.ok(!(await offered(app, fresh.id)).includes("write"));
});

const fixtureFile = "group-sample.ts";
const fixtureTool = "group_sample";
const plugin = `plugin:${fixtureFile}`;
const evals = "plugin:noid-evals.ts";

function writeFixture(app: App, extra: string[] = []) {
    const tools = [fixtureTool, "group_manual", ...extra];

    writeFileSync(
        join(app.dataDir, "extensions", fixtureFile),
        `
export const toolGroups = { "fresh-group": ["${fixtureTool}"] };
export const toolGroupExclude = ["group_manual"];
export default () => ({ name: "group-sample", tools: ${JSON.stringify(tools)}.map((name) => ({
    name, description: "Fixture", parameters: { type: "object" },
    execute: () => ({ content: [{ type: "text", text: "group fixture executed" }] }),
})) });
`,
    );
}

async function installFixture(app: App) {
    writeFixture(app);
    await app.setExtensionEnabled(owner(app), fixtureFile, true);
}

const groupModel = () =>
    scriptedModel((req) => {
        const { role, text } = lastText(req as never);

        return role === "user" && text.endsWith("call group fixture")
            ? fauxAssistantMessage([fauxToolCall(fixtureTool, {})], { stopReason: "toolUse" })
            : fauxAssistantMessage([fauxText(text)]);
    });

async function fresh(app: App, id: ConversationId) {
    return (await startProfileSession(app, owner(app), id, crypto.randomUUID())).id;
}

test("picker saves pin exact fixture tools or explicitly follow future members", async (t) => {
    const app = await openApp(groupModel(), join(root, "group-picker"));

    t.after(() => app.close());
    await installFixture(app);
    const pin = await bot(app, "picker-pin", "tools: [read]");
    const follow = await bot(app, "picker-follow", "tools: []");
    const restricted = await bot(app, "picker-restricted", "tools: [read]");
    const request = await api(app, t);
    const save = async (id: ConversationId, body: unknown) =>
        (await received(await request(`bots/${id}/tools`, "POST", body))).profileDefaults;
    const { groups, recommended } = await received(await request("tool-groups"));
    const row = (id: string) => recommended.find((row: { id: string }) => row.id === id);

    assert.deepEqual(row(plugin), {
        id: plugin,
        kind: "plugin",
        label: "group-sample",
        description: "Eligible local tools installed by this extension.",
        members: [{ type: "local", name: fixtureTool, available: true }],
        source: { type: "module", file: fixtureFile, status: "active" },
        selectionModes: [
            { mode: "snapshot", label: "Pin these tools" },
            { mode: "follow", label: "Always, including its changes" },
        ],
    });
    assert.ok(groups.every(({ id }: { id: string }) => !id.startsWith("plugin:")));
    assert.deepEqual((await save(pin, { snapshotToolGroups: [plugin] })).tools, [fixtureTool]);
    assert.deepEqual((await save(follow, { toolGroups: [plugin] })).followedPluginGroups, [
        { id: plugin, mode: "follow" },
    ]);
    const pinned = await fresh(app, pin);
    const followed = await fresh(app, follow);
    const denied = await fresh(app, restricted);

    await say(app, pinned, "call group fixture");
    assert.match((await modelTexts(app, pinned)).join(" "), /group fixture executed/);
    assert.deepEqual(await offered(app, denied), ["read"]);
    assert.equal((await app.toolPolicies.allows(denied, context))(fixtureTool), false);

    writeFixture(app, ["group_new"]);
    await app.loader.reload(fixtureFile);

    for (const id of [pinned, followed, await fresh(app, pin)]) {
        assert.deepEqual(await offered(app, id), [fixtureTool]);
    }

    assert.deepEqual(await offered(app, await fresh(app, follow)), ["group_new", fixtureTool]);
    const switched = await save(follow, {
        toolGroups: [plugin],
        snapshotToolGroups: [plugin],
        excludeTools: ["group_new"],
    });

    assert.deepEqual(switched.followedPluginGroups, []);
    assert.deepEqual(switched.tools, [fixtureTool]);
    assert.deepEqual((await save(pin, { followFile: true })).tools, [fixtureTool]);
    assert.deepEqual(await offered(app, pin), [fixtureTool]);
    assert.deepEqual(await offered(app, pinned), [fixtureTool]);
});

test("a permission Save with empty snapshot selectors keeps the file's local tools", async (t) => {
    const app = await openApp(scriptedModel(), join(root, "empty-picker-snapshot"));

    t.after(() => app.close());
    const id = await bot(app, "empty-picker-snapshot", "tools: [read, bash]");
    const request = await api(app, t);
    const { profileDefaults } = await received(
        await request(`bots/${id}/tools`, "POST", {
            system: { chatSearch: false },
            snapshotToolGroups: [],
        }),
    );

    assert.equal(profileDefaults.source, "file");
    assert.deepEqual(profileDefaults.tools, ["read", "bash"]);
    assert.equal(profileDefaults.system.chatSearch, false);
});

test("only generated selectors enter plugin selections, including in a guarded agent file", async (t) => {
    const app = await openApp(scriptedModel(), join(root, "picker-file"));

    t.after(() => app.close());
    await installFixture(app);
    const id = await bot(app, "picker-file", "noid: {toolGroups: []}");
    const request = await api(app, t);
    const path = `bots/${id}/tools`;

    for (const body of [
        { toolGroups: ["plugin:../sample.ts"] },
        { toolGroups: ["permission:mail"] },
        { toolGroups: ["mcp:any-server"] },
        { snapshotToolGroups: ["core-coding"] },
    ]) {
        await received(await request(path, "POST", body), 400);
    }

    // The exact same spelling is a valid native MCP grant, not a local group selection in that channel.
    const mcp = await received(await request(path, "POST", { mcp: [plugin] }));

    assert.deepEqual(mcp.profileDefaults.mcpGrants, [plugin]);
    await received(
        await request(`${path}/file`, "POST", {
            revision: mcp.profileDefaults.file.revision,
            toolGroups: [plugin],
        }),
    );
    assert.deepEqual(await offered(app, await fresh(app, id)), [fixtureTool]);
    await app.setExtensionEnabled(owner(app), fixtureFile, false);
    const { profileDefaults: disabled } = await received(await request(path));

    assert.deepEqual(disabled.followedPluginGroups, [{ id: plugin, mode: "follow" }]);
    assert.deepEqual(disabled.missingGroups, [plugin]);
    const unavailable = await received(
        await request(path, "POST", { snapshotToolGroups: [plugin], mcp: [] }),
        409,
    );

    assert.match(unavailable.error, /plugin:group-sample.ts/);
    assert.deepEqual((await received(await request(path))).profileDefaults.mcpGrants, [plugin]);
    assert.deepEqual(await offered(app, await fresh(app, id)), []);
});

test("enabled external history contributes its dedicated group, not a plugin group", async (t) => {
    const app = await openApp(scriptedModel(), join(root, "picker-external-history"));

    t.after(() => app.close());
    await app.setExtensionEnabled(owner(app), "nadi-external-history.ts", true);
    const { recommended } = await app.toolPolicies.groups(owner(app));

    assert.deepEqual(recommended.find(({ id }) => id === "external-history")?.members, [
        { type: "local", name: "external_history_read", available: true },
        { type: "local", name: "external_history_search", available: true },
    ]);
    assert.ok(!recommended.some(({ id }) => id === "plugin:noid-external-history.ts"));
});

test("enabled Samskara memory contributes to unified Memory and keeps its own samskara group", async (t) => {
    const app = await openApp(scriptedModel(), join(root, "picker-samskara"));

    t.after(() => app.close());
    await app.setExtensionEnabled(owner(app), "nadi-samskara.ts", true);
    const { recommended } = await app.toolPolicies.groups(owner(app));

    assert.deepEqual(recommended.find(({ id }) => id === "samskara")?.members, [
        { type: "local", name: "samsk_add", available: true },
        { type: "local", name: "samsk_context", available: true },
        { type: "local", name: "samsk_get", available: true },
        { type: "local", name: "samsk_health", available: true },
        { type: "local", name: "samsk_search", available: true },
        { type: "local", name: "samsk_update", available: true },
    ]);
    assert.deepEqual(recommended.find(({ id }) => id === "nadi-memory-tools")?.members, [
        { type: "local", name: "memory", available: false },
        { type: "local", name: "samsk_add", available: true },
        { type: "local", name: "samsk_context", available: true },
        { type: "local", name: "samsk_get", available: true },
        { type: "local", name: "samsk_health", available: true },
        { type: "local", name: "samsk_search", available: true },
        { type: "local", name: "samsk_update", available: true },
    ]);
    assert.ok(!recommended.some(({ id }) => /^plugin:.*samskara/.test(id)));
});

test("built-in delivery, reminders and media groups expose expected members; the retired quick-worker group is gone", async (t) => {
    const app = await openApp(scriptedModel(), join(root, "picker-new-built-ins"));

    t.after(() => app.close());
    const { groups } = await app.toolPolicies.groups(owner(app));
    const byId = new Map(groups.map((group) => [group.id, group]));

    assert.deepEqual(
        byId.get("delivery")?.tools.map(({ name }) => name),
        ["artifact", "ask", "report_feedback"],
    );
    assert.deepEqual(
        byId.get("reminders")?.tools.map(({ name }) => name),
        ["schedule"],
    );
    assert.deepEqual(
        byId.get("media")?.tools.map(({ name }) => name),
        ["transcribe", "vision_analyze"],
    );
    assert.equal(byId.get("nadi-subagent-tools"), undefined);
    assert.ok("team" in EXPLICIT_ONLY_TOOLS);
});

test("stored subagent grants and quick-worker group picks read as team, unless subagent was excluded", () => {
    assert.deepEqual(parseToolsField(["read", "subagent", "team"]), ["read", "team"]);
    assert.deepEqual(parseToolsField("subagent, bash", "codemodeTools"), ["team", "bash"]);
    assert.deepEqual(parseToolsField(["subagent", "write"], "excludeTools"), ["write"]);
    assert.deepEqual(
        parseLocalTools({ toolGroups: ["core-coding", "noid-subagent-tools"], tools: ["image"] }),
        { tools: ["image", "team"], toolGroups: ["core-coding"] },
    );
    assert.deepEqual(parseLocalTools({ toolGroups: ["nadi-subagent-tools"] }), {
        tools: ["team"],
        toolGroups: [],
    });
    assert.deepEqual(
        parseLocalTools({ toolGroups: ["nadi-subagent-tools"], excludeTools: ["subagent"] }),
        { toolGroups: [], excludeTools: [] },
    );
    // A custom group may have listed subagent (read as team): its exclusion keeps team out, unless picked by name.
    assert.deepEqual(parseLocalTools({ toolGroups: ["helpers"], excludeTools: ["subagent"] }), {
        toolGroups: ["helpers"],
        excludeTools: ["team"],
    });
    assert.deepEqual(
        parseLocalTools({ toolGroups: ["helpers"], tools: ["team"], excludeTools: ["subagent"] }),
        { tools: ["team"], toolGroups: ["helpers"], excludeTools: [] },
    );
    const overrides = { tools: ["read"], excludeTools: ["subagent"] };
    const both = { tools: ["subagent"], excludeTools: ["subagent"] };

    assert.equal(upgradeTemplateOverrides(overrides), true);
    assert.deepEqual(overrides.excludeTools, ["team"]);
    assert.equal(upgradeTemplateOverrides(both), true);
    assert.deepEqual(
        both,
        { tools: [], excludeTools: ["team"] },
        "an excluded pick grants nothing",
    );
    assert.deepEqual(parseToolGroups({ helpers: { tools: ["subagent", "read"] } }).helpers, {
        label: undefined,
        description: undefined,
        tools: ["team", "read"],
    });

    // A template override's groups inherit unset picks from its recipe: they upgrade only as they merge.
    const recipe = parseTemplatesSource(
        "templates:\n  dev:\n    description: Dev\n    toolGroups: [nadi-subagent-tools, core-coding]\n    tools: [image]\n    excludeTools: []\n    mcp: []\n    system: {mail: false, chatSearch: true, botSettings: false, sessionTools: false, desktop: false, sessionHistory: true, sessionHistoryPi: false}\n",
    ).get("dev")!;

    assert.deepEqual([recipe.toolGroups, recipe.tools], [["core-coding"], ["image", "team"]]);
    const merged = inheritedSelection(recipe, () => [], {
        toolGroups: ["nadi-subagent-tools", "reminders"],
    }).selection;

    assert.deepEqual([merged.toolGroups, merged.tools], [["reminders"], ["image", "team"]]);

    const saved = { tools: null, toolGroups: [], excludeTools: ["subagent"] };

    assert.equal(upgradeRetiredSelection(saved), true);
    assert.deepEqual(saved, { tools: null, toolGroups: [], excludeTools: [] });
});

test("a custom group that listed subagent grants team, but not where subagent was excluded", async (t) => {
    const app = await openApp(scriptedModel(), join(root, "retired-custom-group"));

    t.after(() => app.close());
    app.config.editToolGroup("helpers", {
        definition: { tools: ["subagent", "read"] },
        create: true,
    });
    // An owner definition adds to a built-in group too.
    app.config.editToolGroup("delivery", { definition: { tools: ["subagent"] }, create: true });

    const grants = async (name: string, fields: string) => {
        const allows = await app.toolPolicies.allows(await bot(app, name, fields), context);

        return { read: allows("read"), team: allows("team") };
    };

    assert.deepEqual(await grants("helpers-only", "toolGroups: [helpers]"), {
        read: true,
        team: true,
    });
    assert.deepEqual(
        await grants("helpers-excluded", "toolGroups: [helpers]\nexcludeTools: [subagent]"),
        { read: true, team: false },
    );
    assert.deepEqual(
        await grants(
            "helpers-picked",
            "toolGroups: [helpers]\ntools: [team]\nexcludeTools: [subagent]",
        ),
        { read: true, team: true },
    );
    assert.deepEqual(
        await grants("delivery-excluded", "toolGroups: [delivery]\nexcludeTools: [subagent]"),
        { read: false, team: false },
    );
});

test("picker presents Evals once and system capabilities only as permission choices", async (t) => {
    const app = await openApp(scriptedModel(), join(root, "picker-capabilities"));

    t.after(() => app.close());
    const list = async () => (await app.toolPolicies.groups(owner(app))).recommended;
    const disabled = (await list()).find(({ id }) => id === evals);

    assert.equal(disabled?.kind, "evals");
    assert.deepEqual(disabled?.source, {
        type: "module",
        file: "nadi-evals.ts",
        status: "disabled",
    });
    assert.deepEqual(disabled?.members, []);
    await app.setExtensionEnabled(owner(app), "nadi-evals.ts", true);
    const rows = await list();
    const evalRows = rows.filter(({ id }) => id === evals);

    assert.equal(evalRows.length, 1);
    assert.deepEqual(
        evalRows[0]?.members,
        ["eval_draft", "eval_get", "eval_list", "eval_report", "eval_run"].map((name) => ({
            type: "local",
            name,
            available: true,
        })),
    );
    assert.deepEqual(
        rows
            .filter(({ kind }) => kind === "permission")
            .map(({ id }) => id)
            .sort(),
        [
            "permission:botSettings",
            "permission:desktop",
            "permission:intercomDirect",
            "permission:mail",
            "permission:sessionHistory",
            "permission:sessionHistoryPi",
            "permission:sessionTools",
        ],
    );
    assert.deepEqual(rows.find(({ id }) => id === "permission:desktop")?.members, [
        { type: "system", key: "desktop", tools: ["desktop"] },
    ]);
    const local = rows.flatMap(({ members }) =>
        members.filter((m) => m.type === "local").map(({ name }) => name),
    );

    for (const name of [
        "eval_mcp",
        "computer_maintenance",
        "desktop",
        "session_read",
        "bot_delegate",
    ]) {
        assert.ok(!local.includes(name), name);
    }
});

test("only fresh owner group chats follow group changes; legacy defaults remain dynamic", async (t) => {
    const data = join(root, "frozen-groups");
    let app = await openApp(scriptedModel(), data);

    t.after(() => app.close());
    app.config.editToolGroup("fresh-group", { definition: { tools: ["read"] } });
    const grouped = await bot(app, "grouped", "toolGroups: [fresh-group]");
    const exact = await bot(app, "exact", "tools: [read]");
    const legacy = await bot(app, "legacy", "");
    const fresh = (await startProfileSession(app, owner(app), grouped, "before-enable")).id;
    const snapshot = app.sessionMeta(fresh)?.profileSession?.tools?.file;

    assert.deepEqual(snapshot?.tools, ["read"]);
    assert.equal(snapshot?.toolGroups, undefined);
    await say(app, fresh, "before enable");
    const reply = (
        await (await app.conversation(fresh)).entries({}, 10, undefined, context)
    ).items.find(({ kind }) => kind === "pi.assistant")!;

    await installFixture(app);
    const catalogue = await app.toolPolicies.groups(owner(app));
    const group = catalogue.groups.find(({ id }) => id === "fresh-group");

    assert.deepEqual(group?.extensions, [
        { file: "group-sample.ts", status: "active", tools: [fixtureTool] },
    ]);
    assert.deepEqual(
        group?.bots.map(({ conversationId, source }) => [conversationId, source]),
        [[grouped, "file"]],
    );
    const { id: fork } = await app.commands.fork(fresh, owner(app), { entryId: Number(reply.id) });

    await app.toolPolicies.syncTemplates();
    const { id: next } = await startProfileSession(app, owner(app), grouped, "after-enable");

    for (const id of [grouped, exact]) {
        assert.ok(!(await offered(app, id)).includes(fixtureTool), `chat ${id} stayed narrow`);
        assert.equal((await app.toolPolicies.allows(id, context))(fixtureTool), false);
    }

    assert.ok((await offered(app, legacy)).includes(fixtureTool));
    assert.ok((await offered(app, fresh)).includes(fixtureTool));
    assert.ok((await offered(app, fork)).includes(fixtureTool), "an owner fork follows its bot");
    assert.ok((await offered(app, next)).includes(fixtureTool));
    await app.close();
    app = await openApp(scriptedModel(), data);
    assert.ok((await offered(app, fresh)).includes(fixtureTool));
    assert.ok((await offered(app, next)).includes(fixtureTool));
    app.config.editToolGroup("fresh-group", { definition: { tools: [] } });
    await app.setExtensionEnabled(owner(app), "group-sample.ts", false);
    assert.ok(!(await offered(app, next)).includes(fixtureTool));
    await app.toolPolicies.syncTemplates();
    const { thisChat } = await app.toolPolicies.view(owner(app), grouped, next);

    assert.ok(!thisChat?.tools.some(({ name }) => name === fixtureTool));
});

test("a live chat of a Nadi-owned bot checks current group members at dispatch", async (t) => {
    const app = await openApp(scriptedModel(), join(root, "nadi-owned-groups"));

    t.after(() => app.close());
    const me = owner(app);
    const { id } = await app.bots.create(me, { name: "Nadi-owned", kind: "host", folder: work });
    const group = "nadi-owned-group";

    app.config.editToolGroup(group, { definition: { tools: ["read"] } });
    await app.toolPolicies.save(me, id, { toolGroups: [group] });
    const { id: chat } = await startProfileSession(app, me, id, "owner-group-start");

    assert.equal(await app.toolPolicies.check(chat, "read", context), undefined);
    assert.ok(await app.toolPolicies.check(chat, "write", context));
    app.config.editToolGroup(group, { definition: { tools: ["write"] } });
    assert.ok(await app.toolPolicies.check(chat, "read", context), "revoked before resync");
    assert.equal(await app.toolPolicies.check(chat, "write", context), undefined);
    await app.toolPolicies.syncTemplates();
    const names = await offered(app, chat);

    assert.ok(!names.includes("read"));
    assert.ok(names.includes("write"));
});

test("profile picks, chat exposure, live recipients, and guarded file edits are separate", async (t) => {
    const app = await openApp(scriptedModel(), join(root, "group-readback"));

    t.after(() => app.close());
    const system =
        "system: {mail: true, sessionTools: false, chatSearch: false, botSettings: false}";
    const fields =
        "toolGroups: [core-coding]\ntools: [codemode, tool_search, schedule, artifact]\nexcludeTools: [bash, write, edit]\ncodemodeTools: [artifact]\nunrelated: 'keep # this'";
    const id = await bot(app, "readback", fields, system);
    const foreign = await bot(app, "foreign-chat", "tools: []");
    const fresh = (await startProfileSession(app, owner(app), id, "readback-fresh")).id;
    const request = await api(app, t);
    const path = `bots/${id}/tools`;
    const chat = `${path}?conversationId=${fresh}`;

    await received(await request(`${path}?conversationId=${foreign}`), 404);
    const filePath = agentFile("readback", `${fields}\ndelegates: [builder]`, system);
    const view = await received(await request(chat));
    const row = (name: string) =>
        view.thisChat.tools.find((tool: { name: string }) => tool.name === name);

    assert.deepEqual(view.profileDefaults.tools, [
        "codemode",
        "tool_search",
        "schedule",
        "artifact",
    ]);
    assert.deepEqual(
        view.profileDefaults.rows.find(({ name }: { name: string }) => name === "read").provenance,
        ["via group: core-coding"],
    );
    assert.deepEqual(row("read"), {
        name: "read",
        state: "direct",
        provenance: "via group: core-coding",
    });
    assert.equal(row("artifact").state, "codemode");
    assert.equal(row("artifact").provenance, "explicit");
    assert.deepEqual(row("write"), { name: "write", state: "unavailable", provenance: "excluded" });
    assert.equal(row("schedule").state, "deferred");
    // bot_delegate comes with bot mail; the list says whom it may start work with.
    assert.deepEqual(view.delegationReadiness, {
        delegates: ["builder"],
        mail: true,
        botDelegate: "direct",
    });

    await app.bots.syncAgentFiles();
    const ready = await received(await request(chat));

    assert.equal(ready.delegationReadiness.botDelegate, "direct");
    await received(
        await request(`${path}/file`, "POST", { revision: "stale", toolGroups: [] }),
        409,
    );
    await received(
        await request(`${path}/file`, "POST", {
            revision: view.profileDefaults.file.revision,
            toolGroups: [],
            excludeTools: ["artifact"],
        }),
    );
    const source = readFileSync(filePath, "utf8");

    assert.match(source, /unrelated: 'keep # this'/);
    assert.ok(source.endsWith("\r\nKeep this body.\r\n"));
    const after = await received(await request(chat));

    assert.deepEqual(after.profileDefaults.toolGroups, []);
    assert.ok(!after.thisChat.tools.some(({ name }: { name: string }) => name === "read"));

    // Prepare a downgrade through the supported controls: re-establish a narrow explicit file selection.
    await received(
        await request(`${path}/file`, "POST", {
            revision: after.profileDefaults.file.revision,
            tools: ["read"],
            toolGroups: null,
            excludeTools: null,
        }),
    );
    const restored = await received(await request(chat));

    assert.deepEqual(restored.profileDefaults.tools, ["read"]);
    assert.equal(restored.profileDefaults.toolGroups, undefined);
    assert.equal(restored.profileDefaults.excludeTools, undefined);
    assert.ok(!restored.thisChat.tools.some(({ name }: { name: string }) => name === "artifact"));
});

test("picker reads and saves require an unscoped owner and X-Pocket on writes", async (t) => {
    const app = await openApp(scriptedModel(), join(root, "scoped-picker"));

    t.after(() => app.close());
    const request = await api(app, t);
    const guest = app.config.addUser("Guest", "guest");
    const id = await bot(app, "scoped-tool-groups", "tools: [read]");
    const scoped = app.config.addUser("Scoped owner", "owner", [String(id)]);
    const botTools = `bots/${id}/tools`;

    await received(await request(botTools));
    await received(await request("tool-groups", "GET", undefined, scoped.token), 403);
    await received(await request(botTools, "GET", undefined, scoped.token), 403);
    await received(
        await request(botTools, "POST", { toolGroups: ["plugin:ask.ts"] }, guest.token),
        403,
    );
    await received(
        await request(botTools, "POST", { toolGroups: ["plugin:ask.ts"] }, scoped.token),
        403,
    );
    await received(
        await request(
            botTools,
            "POST",
            { snapshotToolGroups: ["plugin:ask.ts"] },
            app.config.ownerToken,
            false,
        ),
        403,
    );
    assert.deepEqual(await offered(app, id), ["read"]);
});

// TG-2B tool templates. The fixture file is the documented example, so the example stays valid.
const templatesFile = join(home, ".agents", "nadi", "tool-templates.yaml");
const exampleTemplates = readFileSync(
    new URL("../../../docs/examples/tool-templates.yaml", import.meta.url),
);

test("tool templates: a legacy-only file is read-only and a dangling canonical path masks it", async (t) => {
    const app = await openApp(scriptedModel(), join(root, "legacy-tool-templates"));
    const legacy = join(home, ".agents", "noid", "tool-templates.yaml");

    t.after(() => app.close());
    t.after(() => {
        rmSync(legacy, { force: true });
        rmSync(templatesFile, { force: true });
    });
    // The test file shares a disposable HOME. Start with only the old template present.
    rmSync(templatesFile, { force: true });
    mkdirSync(join(home, ".agents", "noid"), { recursive: true });
    writeFileSync(legacy, exampleTemplates);
    const request = await api(app, t);
    const old = await received(await request("tool-templates"));

    assert.equal(old.file.state, "ok");
    assert.equal(old.legacy, true);
    await received(await request("tool-templates/dev", "DELETE", { revision: old.revision }), 409);
    assert.deepEqual(readFileSync(legacy), exampleTemplates);
    mkdirSync(join(home, ".agents", "nadi"), { recursive: true });
    symlinkSync(join(root, "missing-canonical-template"), templatesFile);
    assert.equal((await received(await request("tool-templates"))).file.state, "invalid");
});

test("tool templates: owner-only editor, CAS by revision, and a recipe edit never changes a bot", async (t) => {
    const app = await openApp(scriptedModel(), join(root, "tool-templates"));

    t.after(() => app.close());
    rmSync(templatesFile, { force: true });
    const request = await api(app, t);
    const guest = app.config.addUser("Guest", "guest");

    await received(await request("tool-templates", "GET", undefined, guest.token), 403);
    assert.equal((await received(await request("tool-templates"))).file.state, "missing");
    await received(await request("tool-templates/dev", "PUT", { revision: "x", recipe: {} }), 409);
    mkdirSync(join(home, ".agents", "nadi"), { recursive: true });
    writeFileSync(templatesFile, exampleTemplates);
    const id = await bot(app, "templated", "noid: {template: limited, tools: [read]}");
    const listed = await received(await request("tool-templates"));
    const limited = listed.templates.find((entry: { id: string }) => entry.id === "limited");

    assert.equal(listed.file.state, "ok");
    assert.equal(listed.legacy, false);
    assert.deepEqual(listed.templates.find((entry: { id: string }) => entry.id === "full").grows, [
        "allTools: true",
        "web-search",
    ]);
    assert.deepEqual(limited.bots, [{ conversationId: id, name: "templated" }]);

    const mixed = { ...limited.recipe, tools: null, toolGroups: ["core-coding"] };
    const refused = await received(
        await request("tool-templates/preview", "POST", { id: "limited", recipe: mixed }),
    );

    assert.deepEqual(
        refused.errors.map(({ field }: { field: string }) => field),
        ["tools"],
    );
    const recipe = { ...limited.recipe, tools: ["read", "bash"] };
    const preview = await received(
        await request("tool-templates/preview", "POST", { id: "limited", recipe }),
    );

    assert.deepEqual(preview.changes.tools, {
        added: ["bash"],
        removed: ["codemode", "tool_search"],
    });
    assert.equal(readFileSync(templatesFile, "utf8"), exampleTemplates.toString());
    const body = { revision: listed.revision, recipe };

    await received(
        await request("tool-templates/limited", "PUT", { ...body, revision: "stale" }),
        409,
    );
    const saved = await received(await request("tool-templates/limited", "PUT", body));
    const written = readFileSync(templatesFile, "utf8");
    const untouched = exampleTemplates.toString().split("    limited:")[0]!;

    assert.ok(written.startsWith(untouched), "other templates keep their bytes and comments");
    assert.match(written, /^ {8}tools: \[read, bash\]$/m);
    assert.deepEqual(saved.templates.find((entry: { id: string }) => entry.id === "limited").bots, [
        { conversationId: id, name: "templated" },
    ]);
    // The edit changed no bot: a fresh chat still gets only the file's own tools.
    assert.deepEqual(await offered(app, await fresh(app, id)), ["read"]);
    const removed = await received(
        await request("tool-templates/limited", "DELETE", { revision: saved.revision }),
    );

    assert.ok(!removed.templates.some((entry: { id: string }) => entry.id === "limited"));
    // S6: a non-last entry ending in an indented comment keeps the next entry's key line.
    const commented = readFileSync(templatesFile, "utf8").replace(
        "    dev-readonly:",
        "        # Dev note\n    dev-readonly:",
    );

    writeFileSync(templatesFile, commented);
    const devRecipe = removed.templates.find((entry: { id: string }) => entry.id === "dev").recipe;
    const { revision } = await received(await request("tool-templates"));

    await received(
        await request("tool-templates/dev", "PUT", { revision, recipe: { ...devRecipe, mcp: [] } }),
    );
    assert.ok(readFileSync(templatesFile, "utf8").endsWith(commented.split("# Dev note\n")[1]!));
    const view = await received(await request(`bots/${id}/tools`));

    assert.deepEqual(view.profileDefaults.template, {
        id: "limited",
        label: "limited",
        missing: true,
    });
});

test("tool templates: a Save writes exactly the previewed patch, bound to its revision", async (t) => {
    const app = await openApp(scriptedModel(), join(root, "template-apply"));

    t.after(() => app.close());
    mkdirSync(join(home, ".agents", "nadi"), { recursive: true });
    writeFileSync(templatesFile, exampleTemplates);
    const request = await api(app, t);
    // The shared tools equal the template's: F2 still copies them into noid:.
    const id = await bot(app, "applied", "tools: [codemode, read, tool_search]\nmcp: [other]");
    const path = join(directory, "applied.md");
    const toolsPath = `bots/${id}/tools`;
    const { template } = await received(await request(`${toolsPath}?template=limited`));

    assert.equal(template.previewOnly, false);
    assert.deepEqual(template.patch, {
        replaceLocal: true,
        tools: ["codemode", "read", "tool_search"],
        toolGroups: null,
        excludeTools: null,
        mcp: [],
        system: {
            mail: false,
            intercomDirect: false,
            botSettings: false,
            sessionTools: false,
            desktop: false,
            sessionHistory: false,
            sessionHistoryPi: false,
        },
    });
    assert.deepEqual(template.diff.live, { added: [], removed: ["other"] });
    const save = { ...template.patch, template: "limited", revision: template.baseRevision };
    const before = readFileSync(path, "utf8");

    await received(await request(toolsPath, "POST", { ...save, revision: "stale" }), 409);
    await received(await request(toolsPath, "POST", { ...save, revision: undefined }), 409);
    assert.equal(readFileSync(path, "utf8"), before, "a stale revision writes nothing");
    await received(await request(toolsPath, "POST", { ...save, codemodeTools: ["read"] }), 400);
    const after = await received(await request(toolsPath, "POST", save));

    assert.deepEqual(after.profileDefaults.template, {
        id: "limited",
        label: "Limited",
    });
    assert.match(
        readFileSync(path, "utf8"),
        /^nadi: \{ tools: \[ codemode, read, tool_search \], toolGroups: null, excludeTools: null, mcp: \[\]/m,
    );
    writeFileSync(
        path,
        readFileSync(path, "utf8").replace(
            "tools: [codemode, read, tool_search]\n",
            "tools: [read, bash]\n",
        ),
    );
    assert.deepEqual(await offered(app, await fresh(app, id)), ["codemode", "read", "tool_search"]);

    // Copying Full pins today's tools; only Follow grows. Just link still writes only the label.
    const full = (await received(await request(`${toolsPath}?template=full`))).template;

    assert.deepEqual(full.skipped.mcp, []);
    assert.deepEqual(full.grows, ["web-search"]);
    await received(
        await request(toolsPath, "POST", {
            ...full.patch,
            template: "full",
            revision: full.baseRevision,
        }),
    );
    assert.match(
        readFileSync(path, "utf8"),
        /^nadi: \{[^\n]*tools: \[[^\n]*background[^\n]*\], toolGroups: null, excludeTools: null/m,
    );
    assert.ok((await offered(app, await fresh(app, id))).includes("write"));
    // Full's Session tools read sessions; starting and messaging them stays the main bot's.
    const fullAllows = await app.toolPolicies.allows(id, context);

    assert.deepEqual([fullAllows("sessions"), fullAllows("session_start")], [true, false]);
    const linkOnly = readFileSync(path, "utf8");
    const { profileDefaults } = await received(await request(toolsPath));

    await received(
        await request(toolsPath, "POST", {
            template: "dev",
            revision: profileDefaults.file.revision,
        }),
    );
    assert.equal(readFileSync(path, "utf8"), linkOnly.replace("template: full", "template: dev"));

    const mixed = readFileSync(path, "utf8").replace(
        "nadi: ",
        "noid: { template: limited } # legacy\nnadi: ",
    );

    writeFileSync(path, mixed);
    const reopened = (await received(await request(toolsPath))).profileDefaults;

    assert.equal(reopened.template.id, "dev");
    const cleared = await received(
        await request(toolsPath, "POST", { template: null, revision: reopened.file.revision }),
    );

    assert.equal(cleared.profileDefaults.template, undefined);
    assert.equal((await received(await request(toolsPath))).profileDefaults.template, undefined);
    assert.equal(readFileSync(path, "utf8"), mixed.replace("template: dev", "template: null"));
});

test("tool templates: Add pins default tools when an opt-in tool is added", async (t) => {
    const app = await openApp(scriptedModel(), join(root, "template-add-defaults"));

    t.after(() => app.close());
    await app.setExtensionEnabled(owner(app), "nadi-samskara.ts", true);
    mkdirSync(join(home, ".agents", "nadi"), { recursive: true });
    writeFileSync(
        templatesFile,
        exampleTemplates
            .toString()
            .replace("tools: [read, codemode, tool_search]", "tools: [read, samsk_health]"),
    );
    const id = await bot(app, "default-add", "noid: {tools: null}");
    const request = await api(app, t);
    const path = `bots/${id}/tools`;
    const { template } = await received(await request(`${path}?template=limited&mode=add`));

    assert.deepEqual(template.diff.local, { added: ["samsk_health"], removed: [] });
    assert.deepEqual(template.diff.live, { added: [], removed: ["tools: null"] });
    const before = await offered(app, await fresh(app, id));

    await received(
        await request(path, "POST", {
            ...template.patch,
            template: "limited",
            revision: template.baseRevision,
        }),
    );
    assert.deepEqual(await offered(app, await fresh(app, id)), [...before, "samsk_health"].sort());
});

test("tool templates: linked keys are never written through, and a bad label is only a notice", async (t) => {
    const app = await openApp(scriptedModel(), join(root, "template-links"));

    t.after(() => app.close());
    mkdirSync(join(home, ".agents", "nadi"), { recursive: true });
    writeFileSync(templatesFile, exampleTemplates);
    const request = await api(app, t);
    const fields =
        'tools: [read]\nexcludeTools: [bash]\nnoid: {excludeTools: "@excludeTools", template: Not/Valid}';
    const id = await bot(app, "linked", fields);
    const path = join(directory, "linked.md");
    const toolsPath = `bots/${id}/tools`;
    const { template, profileDefaults } = await received(
        await request(`${toolsPath}?template=dev&mode=reset`),
    );

    assert.ok(
        profileDefaults.notices.includes(
            "Ignoring the tool template: it must be a tool template ID.",
        ),
    );
    assert.equal(profileDefaults.template, undefined);
    assert.deepEqual(await offered(app, await fresh(app, id)), ["read"]);
    assert.deepEqual(template.skipped.linked, ["local"]);
    assert.equal(template.patch.tools, undefined);
    const before = readFileSync(path, "utf8");
    const forced = {
        replaceLocal: true,
        tools: ["write"],
        toolGroups: null,
        excludeTools: ["read"],
        template: "dev",
        revision: template.baseRevision,
    };

    await received(await request(toolsPath, "POST", forced), 409);
    assert.equal(readFileSync(path, "utf8"), before);

    // F5: the original chat kept its older, narrower policy after a hand edit; a Save would widen it too.
    const narrow = await bot(app, "narrow", "noid: {tools: [read]}");

    agentFile("narrow", "noid: {tools: [read, bash]}");
    const { originalSession } = (
        await received(await request(`bots/${narrow}/tools?template=limited`))
    ).template;

    assert.deepEqual(originalSession, {
        differs: true,
        added: { local: ["codemode", "tool_search"], mcp: [], live: [], system: [] },
    });
    // S2: flags and standing coverage the original chat would gain are shown too.
    const full = (await received(await request(`bots/${narrow}/tools?template=full`))).template;

    assert.deepEqual(full.originalSession.added.live, ["web-search"]);
    assert.ok(full.originalSession.added.system.includes("mail"));

    // S3: a stale working folder refuses the Save before the file changes.
    const moved = await bot(app, "moved", "tools: [read]");
    const movedPath = join(directory, "moved.md");

    writeFileSync(movedPath, readFileSync(movedPath, "utf8").replace(work, root));
    const movedView = await received(await request(`bots/${moved}/tools`));
    const movedBefore = readFileSync(movedPath, "utf8");
    const link = { template: "dev", revision: movedView.profileDefaults.file.revision };

    await received(await request(`bots/${moved}/tools`, "POST", link), 409);
    assert.equal(readFileSync(movedPath, "utf8"), movedBefore);

    // S4: an aliased label is still only metadata, never an unreadable link.
    const aliased = await bot(app, "aliased", 'description: &x "@tools"\nnoid: {template: *x}');
    const aliasedView = await received(await request(`bots/${aliased}/tools`));

    assert.match(aliasedView.profileDefaults.notices.join(" "), /must be a tool template ID/);

    // S1: the patch comes from the same file bytes as baseRevision, never an older read.
    const raced = await bot(app, "raced", "noid: {tools: [read]}");
    const profile = app.sessionMeta(raced)!.bot!;
    const stale = app.bots.boundAgentFile(profile);

    agentFile("raced", "noid: {tools: [read], excludeTools: [bash]}");
    app.bots.boundAgentFile = () => stale;
    const { template: add } = await received(
        await request(`bots/${raced}/tools?template=limited&mode=add`),
    );

    assert.deepEqual(add.patch.excludeTools, ["bash"]);
});

test("3a: local tools: null + excludeTools uses defaults minus exclusions while absent-tools excludeTools stays allowlist", async (t) => {
    const app = await openApp(scriptedModel(), join(root, "defaults-except-local"));

    t.after(() => app.close());
    const request = await api(app, t);
    // Legacy allowlist file with only `excludeTools` (no `tools: null`) MUST stay empty allowlist.
    const allowlistId = await bot(app, "legacy-exclude-only", "excludeTools: [write]");
    const allowlistView = await received(await request(`bots/${allowlistId}/tools`));

    assert.equal(allowlistView.profileDefaults.usesDefaults, false);
    assert.deepEqual(await offered(app, allowlistId), []);

    // Explicit `tools: null` + `excludeTools` in agent file uses default working tools minus write.
    const exceptId = await bot(
        app,
        "defaults-except-file",
        "nadi: { tools: null, excludeTools: [write] }",
    );
    const exceptView = await received(await request(`bots/${exceptId}/tools`));

    assert.equal(exceptView.profileDefaults.usesDefaults, true);
    assert.deepEqual(exceptView.profileDefaults.excludeTools, ["write"]);
    const exceptOffered = await offered(app, exceptId);

    assert.ok(exceptOffered.includes("read"));
    assert.ok(!exceptOffered.includes("write"));

    // Direct local save with `{ replaceLocal: true, tools: null, excludeTools: ["bash"] }` persists 3a.
    const saved = await received(
        await request(`bots/${exceptId}/tools`, "POST", {
            revision: exceptView.profileDefaults.file.revision,
            replaceLocal: true,
            tools: null,
            excludeTools: ["bash"],
        }),
    );

    assert.equal(saved.profileDefaults.usesDefaults, true);
    assert.deepEqual(saved.profileDefaults.excludeTools, ["bash"]);
    const updatedOffered = await offered(app, exceptId);

    assert.ok(updatedOffered.includes("write"));
    assert.ok(!updatedOffered.includes("bash"));
});

test("a stored legacy Evals Follow selector still grants only the same tools in a fresh chat", async (t) => {
    const app = await openApp(scriptedModel(), join(root, "legacy-evals-follow"));

    t.after(() => app.close());
    const id = await bot(
        app,
        "legacy-evals-follow",
        'tools: []\ntoolGroups: ["plugin:noid-evals.ts"]',
    );
    const file = app.bots.of(id)!.file!;
    const before = readFileSync(file, "utf8");

    assert.deepEqual(await offered(app, await fresh(app, id)), []);
    await app.setExtensionEnabled(owner(app), "nadi-evals.ts", true);
    assert.deepEqual(await offered(app, await fresh(app, id)), [
        "eval_draft",
        "eval_get",
        "eval_list",
        "eval_report",
        "eval_run",
    ]);
    assert.equal(readFileSync(file, "utf8"), before);
});

test("starter templates parse cleanly, seed atomically without overwriting, and refuse legacy/symlinks", async (t) => {
    const parsed = parseTemplatesSource(STARTER_TEMPLATES_YAML);

    assert.deepEqual(
        [...parsed.keys()],
        ["full", "dev", "dev-review", "research", "assistant", "limited"],
    );
    // Working templates grant `team` (quick helpers and linked sessions); the creation default and limited roles do not.
    assert.deepEqual(
        [...parsed].filter(([, recipe]) => recipe.tools?.includes("team")).map(([id]) => id),
        ["dev", "dev-review", "research", "assistant"],
    );

    const seedHome = mkdtempSync(join(root, "seed-home-"));
    const canonical = join(seedHome, ".agents", "nadi", "tool-templates.yaml");

    t.after(() => rmSync(seedHome, { recursive: true, force: true }));
    assert.deepEqual(seedStarterTemplates(seedHome), { created: true });
    writeFileSync(canonical, `${readFileSync(canonical, "utf8")}# custom\n`);
    assert.deepEqual(seedStarterTemplates(seedHome), { created: false });
    assert.match(readFileSync(canonical, "utf8"), /# custom/);

    const legacyHome = mkdtempSync(join(root, "seed-legacy-"));

    t.after(() => rmSync(legacyHome, { recursive: true, force: true }));
    mkdirSync(join(legacyHome, ".agents", "noid"), { recursive: true });
    writeFileSync(join(legacyHome, ".agents", "noid", "tool-templates.yaml"), exampleTemplates);
    assert.deepEqual(seedStarterTemplates(legacyHome), { created: false });

    const symlinkHome = mkdtempSync(join(root, "seed-symlink-"));

    t.after(() => rmSync(symlinkHome, { recursive: true, force: true }));
    mkdirSync(join(symlinkHome, ".agents"), { recursive: true });
    symlinkSync(work, join(symlinkHome, ".agents", "nadi"));
    assert.deepEqual(seedStarterTemplates(symlinkHome), { created: false });

    const app = await openApp(scriptedModel(), join(root, "seed-api"));

    t.after(() => app.close());
    t.after(() => rmSync(templatesFile, { force: true }));
    rmSync(templatesFile, { force: true });
    const request = await api(app, t);
    const guest = app.config.addUser("Guest", "guest");

    await received(await request("tool-templates/seed", "POST", {}, guest.token), 403);
    const seeded = await received(await request("tool-templates/seed", "POST", {}));

    assert.equal(seeded.file.state, "ok");
    assert.deepEqual(
        seeded.templates.map(({ id }: { id: string }) => id),
        ["full", "dev", "dev-review", "research", "assistant", "limited"],
    );

    const legacy = join(home, ".agents", "noid", "tool-templates.yaml");

    t.after(() => rmSync(legacy, { force: true }));
    rmSync(templatesFile, { force: true });
    mkdirSync(join(home, ".agents", "noid"), { recursive: true });
    writeFileSync(legacy, exampleTemplates);
    await received(await request("tool-templates/seed", "POST", {}), 409);
    rmSync(legacy, { force: true });
    mkdirSync(join(home, ".agents", "nadi"), { recursive: true });
    writeFileSync(templatesFile, "not: [valid");
    await received(await request("tool-templates/seed", "POST", {}), 409);
});

test("old noid- group names grant the same tools, and startup renames them in saved policies", async () => {
    const data = join(root, "old-groups");
    let app = await openApp(scriptedModel(), data);

    try {
        const id = await bot(
            app,
            "old-groups",
            "tools: []\ntoolGroups: [noid-artifact-tools, mine]",
        );
        const key = app.bots.of(id)!.id;
        const groups = async () =>
            (await app.harness.snapshot(BotPoliciesDoc, context))!.bots[key]!.file!.toolGroups;

        assert.deepEqual(await groups(), ["nadi-artifact-tools", "mine"]);
        assert.deepEqual(await offered(app, await fresh(app, id)), ["artifact"]);

        await app.harness.commit(async (tx) => {
            (await tx.doc(BotPoliciesDoc)).bots[key]!.file!.toolGroups = [
                "noid-artifact-tools",
                "nadi-artifact-tools",
                "mine",
            ];
        }, context);
        await app.close();
        app = await openApp(scriptedModel(), data);

        assert.deepEqual(await groups(), ["nadi-artifact-tools", "mine"]);
        assert.deepEqual(await offered(app, await fresh(app, id)), ["artifact"]);
    } finally {
        await app.close();
    }

    // A template may share an old group's name: it keeps its own ID.
    assert.equal(groupId("noid-chat-tools"), "noid-chat-tools");
    assert.deepEqual(Object.keys(parseToolGroups({ "noid-chat-tools": { tools: ["read"] } })), [
        "nadi-chat-tools",
    ]);

    // Only group lists change: plugin selectors keep their stable names.
    const saved = {
        a: { toolGroups: ["plugin:noid-evals.ts", "noid-chat-tools"], tools: ["read"] },
    };

    assert.equal(renameSavedGroups(saved), true);
    assert.deepEqual(saved.a, {
        toolGroups: ["plugin:noid-evals.ts", "nadi-chat-tools"],
        tools: ["read"],
    });
    assert.equal(renameSavedGroups(saved), false);
});

test("groups() exposes botExtensions for Edit bot → Extensions with explicitOnly metadata", async (t) => {
    const app = await openApp(scriptedModel(), join(root, "bot-ext-cat"));

    t.after(() => app.close());
    const request = await api(app, t);
    const body = await received(await request("tool-groups"));
    const byId = new Map<
        string,
        { label: string; tools: { name: string; explicitOnly: boolean }[] }
    >(
        body.botExtensions.map(
            (entry: {
                id: string;
                label: string;
                tools: { name: string; explicitOnly: boolean }[];
            }) => [entry.id, entry],
        ),
    );

    assert.ok(byId.has("background"), "Background listed in botExtensions");
    assert.equal(byId.get("background")!.tools[0]?.explicitOnly, true);
    assert.ok(byId.has("secrets"), "Secrets listed in botExtensions");
    assert.ok(byId.has("schedules"), "Schedules listed in botExtensions");
});
