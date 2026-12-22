import assert from "node:assert/strict";
import { chmodSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { after, test, type TestContext } from "node:test";
import { AgentDoc, type ConversationId } from "@earendil-works/pi-durable";
import { createHandler } from "../../../src/server/http.ts";
import { BotPoliciesDoc, McpCatalogDoc, McpServersDoc } from "../../../src/server/storage/docs.ts";
import { liveHostDevelopment } from "../../../src/server/nadi/computer/host-cutover.ts";
import { startProfileSession } from "../../../src/server/nadi/bots/coordination/profile-sessions.ts";
import {
    inheritedSelection,
    parseTemplatesSource,
    TEMPLATES_FILE,
    type TemplateOverrides,
} from "../../../src/server/nadi/tools/tool-templates.ts";
import {
    cleanUp,
    context,
    home,
    openApp,
    owner,
    root,
    scriptedModel,
    work,
    type App,
} from "../../helpers.ts";

const templates = join(home, TEMPLATES_FILE);
const agents = join(home, ".agents", "agents");
const system = {
    mail: false,
    desktop: false,
    chatSearch: false,
    botSettings: false,
    sessionTools: false,
};
const recipe = { tools: ["read"], toolGroups: [], excludeTools: [], mcp: ["fixture:*"], system };
const seed = () => writeFileSync(templates, `templates:\n    base: ${JSON.stringify(recipe)}\n`);
const model = scriptedModel();
const allows = (app: App, id: ConversationId) => app.toolPolicies.allows(id, context);

mkdirSync(dirname(templates), { recursive: true });
mkdirSync(agents, { recursive: true });
after(cleanUp);

async function api(t: TestContext, app: App) {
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

    return async (
        path: string,
        method = "GET",
        body?: unknown,
        status = 200,
        token: string | null = app.config.ownerToken,
    ) => {
        const result = await fetch(base + path, {
            method,
            headers: {
                ...(token === null ? {} : { authorization: `Bearer ${token}` }),
                "X-Nadi": "1",
                "Content-Type": "application/json",
            },
            body: JSON.stringify(body),
        });
        const response = await result.json();

        assert.equal(result.status, status, JSON.stringify(response));

        return response;
    };
}

type Http = Awaited<ReturnType<typeof api>>;

/** Live followers can no longer be created; seed one the way an older Nadi stored it. */
async function legacyFollow(
    app: App,
    id: ConversationId,
    binding: { template: string; templateOverrides?: TemplateOverrides },
) {
    const { bot } = app.bots.list().find(({ conversationId }) => conversationId === id)!;

    await app.harness.commit(async (tx) => {
        const { bots } = await tx.doc(BotPoliciesDoc);

        bots[bot.id] = { ...bots[bot.id], ...binding, templateMode: "follow" };
    }, context);
    await app.toolPolicies.syncTemplates();
}

async function detach(http: Http, id: ConversationId, status = 200) {
    const route = `bots/${id}/tools`;
    const { revision } = await http(`${route}/template-preview`, "POST", { action: "detach" });

    return http(`${route}/template`, "POST", { action: "detach", revision }, status);
}

async function grants(app: App, id: ConversationId, names: string[]) {
    const check = await allows(app, id);

    return Object.fromEntries(names.map((name) => [name, check(name)]));
}

const conversation = (app: App, path: string) =>
    app.bots.list().find(({ bot }) => bot.file === path)!.conversationId;

test("the agent-file look runs a template pass only after a change, when asked, or within a minute", async (t) => {
    seed();
    const path = join(agents, "gate.md");
    const gate = `---\nname: Gate\nnoidFolder: ${work}\nnadi: {template: base, templateMode: follow}\n---\nWork.\n`;

    writeFileSync(path, gate);
    const app = await openApp(model, join(root, "template-gate"), undefined, { mainBot: true });

    t.after(() => (unlinkSync(path), app.close()));
    const id = conversation(app, path);
    const pass = t.mock.method(app.toolPolicies, "syncTemplates");

    const passes = async (look = () => app.bots.syncAgentFiles()) => {
        pass.mock.resetCalls();
        await look();

        return pass.mock.callCount();
    };

    const hasGrep = async () =>
        JSON.stringify((await app.harness.snapshot(AgentDoc, id, context))?.tools).includes("grep");

    const change = async (what: string, act: () => unknown) => {
        // A pass that saved something is followed by one that finds nothing more to save.
        await passes();
        await passes();
        assert.equal(await passes(), 0, "nothing changed");
        await act();
        assert.equal(await passes(), 1, what);
    };

    assert.equal(await hasGrep(), false);
    await change("templates file", () =>
        writeFileSync(
            templates,
            readFileSync(templates, "utf8").replace('"read"', '"read","grep"'),
        ),
    );
    assert.equal(await hasGrep(), true, "the pass projects the new recipe");
    await change("saved policy", () =>
        app.harness.commit(async (tx) => {
            (await tx.doc(BotPoliciesDoc)).bots.other = {};
        }, context),
    );
    await change("agent file", () => writeFileSync(path, `${gate}More.\n`));
    assert.equal(await passes(() => app.bots.resyncAgentFiles()), 1, "asked for");
    const later = Date.now() + 59_000;

    await change("a minute passed", () => t.mock.method(Date, "now", () => later));
});

test("legacy followers stay fail-closed and block recipe edits until detached; detach keeps access and the tag across restart", async (t) => {
    seed();
    const data = join(root, "template-legacy-detach");
    const path = join(agents, "work.md");
    const names = ["read", "grep", "write"];

    const legacy = `---\nname: Work\nnoidFolder: ${work}\ntools: [write]\nnadi: {template: base, templateMode: follow, templateOverrides: {mcp: [fixture]}}\n---\nWork.\n`;

    writeFileSync(path, legacy);
    const recipes = readFileSync(templates, "utf8");
    let app = await openApp(model, data, undefined, { mainBot: true });

    t.after(() => app.close());
    let http = await api(t, app);
    const workId = conversation(app, path);
    const { id: inline } = await app.bots.create(owner(app), { name: "Inline" });

    await legacyFollow(app, inline, {
        template: "base",
        templateOverrides: { tools: ["read", "grep"] },
    });
    const before = {
        work: await grants(app, workId, names),
        inline: await grants(app, inline, names),
    };

    assert.deepEqual(before.work, { read: true, grep: false, write: false });
    await app.toolPolicies.syncTemplates();
    assert.equal(readFileSync(path, "utf8"), legacy, "startup and sync never rewrite a follower");
    assert.equal(readFileSync(templates, "utf8"), recipes);
    assert.deepEqual(before.inline, { read: true, grep: true, write: false });
    const draft = { ...recipe, tools: ["read", "bash"] };
    const blocked = await http("tool-templates/preview", "POST", { id: "base", recipe: draft });

    assert.deepEqual(blocked.followers.map(({ name }: { name: string }) => name).sort(), [
        "Inline",
        "Work",
    ]);
    assert.deepEqual(blocked.candidates, []);
    const refused = await http(
        "tool-templates/base",
        "PUT",
        { revision: blocked.revision, recipe: draft },
        409,
    );

    assert.match(refused.error, /follow this template live/);
    assert.doesNotMatch(readFileSync(templates, "utf8"), /bash/);
    await http("tool-templates/base", "DELETE", { revision: blocked.revision }, 409);

    writeFileSync(templates, "templates: {}\n");
    assert.equal((await allows(app, workId))("read"), false, "a missing recipe grants nothing");
    await http(`bots/${workId}/tools/template-preview`, "POST", { action: "detach" }, 409);
    seed();
    const route = `bots/${workId}/tools`;
    const { revision } = await http(`${route}/template-preview`, "POST", { action: "detach" });

    writeFileSync(templates, `# touched\n${readFileSync(templates, "utf8")}`);
    await http(`${route}/template`, "POST", { action: "detach", revision }, 409);
    await detach(http, workId);
    await detach(http, inline);
    const file = readFileSync(path, "utf8");

    assert.match(file, /template: base/);
    assert.doesNotMatch(file, /templateMode|templateOverrides/);
    assert.deepEqual((await http(route)).profileDefaults.template, { id: "base", label: "base" });
    assert.deepEqual((await http(`bots/${inline}/tools`)).profileDefaults.template, {
        id: "base",
        label: "base",
    });
    await app.close();
    app = await openApp(model, data, undefined, { mainBot: true });
    http = await api(t, app);
    assert.deepEqual(await grants(app, workId, names), before.work);
    assert.deepEqual(await grants(app, inline, names), before.inline);
    assert.deepEqual((await http(route)).profileDefaults.mcpGrants, ["fixture"]);
    const open = await http("tool-templates/preview", "POST", { id: "base", recipe: draft });

    assert.deepEqual(open.followers, []);
    assert.deepEqual(
        open.candidates.slice(0, 2).map(({ tagged }: { tagged: boolean }) => tagged),
        [true, true],
    );
    const saved = await http("tool-templates/base", "PUT", {
        revision: open.revision,
        recipe: draft,
    });

    assert.deepEqual(saved.outcomes, []);
    assert.equal((await allows(app, inline))("bash"), false, "saving alone changes no bot");
});

test("Om detaches from a legacy follow with the bound-file CAS, keeping its access and Host identity", async (t) => {
    seed();
    const data = join(root, "om-template");
    const om = join(agents, "om.md");
    const original = `---\nmain: true\nname: Om\nnoidFolder: ${work}\nhostDevelopment: true\ntools: [read]\nnadi: {tools: "@tools", template: base, templateMode: follow, templateOverrides: {tools: [grep]}}\n---\nOriginal instructions.\n`;
    const initial = await openApp(model, data, undefined, { mainBot: true });
    const id = initial.sessionTools.mainBotSession()!;

    await initial.close();
    writeFileSync(om, original);
    const app = await openApp(model, data, undefined, {
        mainBot: true,
        hostCutoverUntil: new Date(Date.now() + 120_000).toISOString(),
    });

    t.after(() => app.close());
    const http = await api(t, app);
    const route = `bots/${id}/tools`;
    const names = ["read", "grep", "bash", "bot_update", "bot_delegate"];
    const before = await grants(app, id, names);

    assert.equal(before.grep, true);
    assert.equal(before.read, false);
    assert.equal(before.bot_delegate, true, "Om's mail is outside template control");

    // Windows deliberately does not bind previews to Unix mode bits.
    if (process.platform !== "win32") {
        // A queue worker can inherit umask 0077. Make the mode change real there too.
        chmodSync(om, 0o640);
        const { revision } = await http(`${route}/template-preview`, "POST", { action: "detach" });

        chmodSync(om, 0o600);
        await http(`${route}/template`, "POST", { action: "detach", revision }, 409);
    }

    await detach(http, id);
    assert.deepEqual(await grants(app, id, names), before);
    assert.equal(liveHostDevelopment(app, id), true);
    const file = readFileSync(om, "utf8");

    assert.match(
        file,
        /^main: true\nname: Om\nnoidFolder: .*\nhostDevelopment: true\ntools: \[read\]/m,
    );
    assert.match(file, /template: base/);
    assert.doesNotMatch(file, /templateMode|templateOverrides/);
});

test("Changes only keeps a bot's extras, Replace swaps only tool fields, unchecked bots stay, stale previews write nothing", async (t) => {
    const personal: Omit<typeof recipe, "tools" | "mcp"> & {
        tools: string[] | null;
        mcp: string[];
    } = { ...recipe, mcp: [] };
    const source = `templates:\n    personal: ${JSON.stringify(personal)}\n`;
    const coachPath = join(agents, "coach.md");
    const tutorPath = join(agents, "tutor.md");
    const tutorBytes = `---\nname: Tutor\nnoidFolder: ${work}\ntools: [read, bash]\nskills: [tutoring]\npreloadSkills: [tutoring]\n---\nTutor.\n`;

    writeFileSync(templates, source);
    writeFileSync(
        coachPath,
        `---\nname: Coach\nnoidFolder: ${work}\ntools: [read, grep]\nskills: [coaching]\nnadi: {template: personal}\n---\nCoach.\n`,
    );
    writeFileSync(tutorPath, tutorBytes);
    const app = await openApp(model, join(root, "template-apply"), undefined, { mainBot: true });

    t.after(() => app.close());
    const http = await api(t, app);
    const coach = conversation(app, coachPath);
    const tutor = conversation(app, tutorPath);
    const { id: idle } = await app.bots.create(owner(app), { name: "Idle" });

    await app.toolPolicies.save(owner(app), idle, { tools: ["read"], replaceLocal: true });

    const preview = async (draft: typeof personal) => {
        const result = await http("tool-templates/preview", "POST", {
            id: "personal",
            recipe: draft,
        });
        const card = (id: ConversationId) =>
            result.candidates.find((c: { conversationId: number }) => c.conversationId === id);
        const pick = (id: ConversationId, mode: string) => ({
            conversationId: id,
            revision: card(id).revision,
            mode,
        });

        return { result, card, pick };
    };

    const draft = { ...personal, tools: ["read", "write"] };
    const first = await preview(draft);

    assert.equal(first.result.candidates[0].conversationId, coach, "tagged bots come first");
    assert.deepEqual(first.card(coach).delta.diff.local, { added: ["write"], removed: [] });
    assert.deepEqual(first.card(coach).replace.diff.local, { added: ["write"], removed: ["grep"] });
    assert.deepEqual(first.card(tutor).replace.diff.local, { added: ["write"], removed: ["bash"] });
    writeFileSync(tutorPath, tutorBytes.replace("Tutor.\n", "Tutor, edited.\n"));
    const body = (step: typeof first, recipe: typeof personal, bots: object[]) => ({
        revision: step.result.revision,
        recipe,
        bots,
    });

    await http(
        "tool-templates/personal",
        "PUT",
        body(first, draft, [first.pick(coach, "delta"), first.pick(tutor, "replace")]),
        409,
    );
    assert.equal(readFileSync(templates, "utf8"), source, "a stale bot preview writes nothing");
    const second = await preview(draft);
    const saved = await http(
        "tool-templates/personal",
        "PUT",
        body(second, draft, [second.pick(coach, "delta"), second.pick(tutor, "replace")]),
    );

    assert.deepEqual(
        saved.outcomes.map(({ name, status }: { name: string; status: string }) => [name, status]),
        [
            ["Coach", "applied"],
            ["Tutor", "applied"],
        ],
    );
    assert.deepEqual(await grants(app, coach, ["read", "grep", "write"]), {
        read: true,
        grep: true,
        write: true,
    });
    assert.deepEqual(await grants(app, tutor, ["read", "bash", "write"]), {
        read: true,
        bash: false,
        write: true,
    });
    assert.deepEqual(await grants(app, idle, ["read", "write"]), { read: true, write: false });
    assert.match(
        readFileSync(tutorPath, "utf8"),
        new RegExp(
            `noidFolder: ${work}\\n[^]*skills: \\[tutoring\\]\\npreloadSkills: \\[tutoring\\]\\n`,
        ),
    );
    assert.match(readFileSync(coachPath, "utf8"), /^skills: \[coaching\]$/m);

    const flip = { ...draft, tools: null };
    const third = await preview(flip);

    assert.match(third.card(coach).delta.conflicts[0], /default working tools/);
    await http(
        "tool-templates/personal",
        "PUT",
        body(third, flip, [third.pick(coach, "delta")]),
        409,
    );

    const coachLegacy = (await app.toolPolicies.view(owner(app), coach)).system.chatSearch;
    const next = { ...draft, system: { ...system, chatSearch: !coachLegacy, botSettings: true } };
    const fourth = await preview(next);
    const commit = app.harness.commit.bind(app.harness);
    let calls = 0;

    app.harness.commit = (async (...args: Parameters<typeof commit>) => {
        calls += 1;

        if (calls === 2) {
            throw new Error("disk full");
        }

        return commit(...args);
    }) as typeof app.harness.commit;
    t.after(() => {
        app.harness.commit = commit;
    });
    const partial = await http(
        "tool-templates/personal",
        "PUT",
        body(fourth, next, [fourth.pick(idle, "replace"), fourth.pick(coach, "delta")]),
    );

    app.harness.commit = commit;
    assert.deepEqual(
        partial.outcomes.map(({ name, status }: { name: string; status: string }) => [
            name,
            status,
        ]),
        [
            ["Idle", "failed"],
            ["Coach", "applied"],
        ],
    );
    assert.match(partial.outcomes[0].reason, /disk full/);
    assert.match(readFileSync(templates, "utf8"), new RegExp(`chatSearch: ${!coachLegacy}`));
    assert.equal((await allows(app, idle))("write"), false, "the failed bot kept its tools");
    assert.equal((await allows(app, coach))("bot_settings"), true);
    assert.equal((await app.toolPolicies.view(owner(app), coach)).system.chatSearch, coachLegacy);
});

test("an exact MCP entry survives a template Save while its tool is missing from the catalog", async (t) => {
    const base = { ...recipe, mcp: ["fixture:listed"] };

    writeFileSync(templates, `templates:\n    base: ${JSON.stringify(base)}\n`);
    const app = await openApp(model, join(root, "template-mcp-outage"));

    t.after(() => app.close());
    const http = await api(t, app);
    const { id, bot } = await app.bots.create(owner(app), { name: "Outage" });

    await app.toolPolicies.save(owner(app), id, { tools: ["read"], replaceLocal: true, mcp: [] });
    await seedRetainedMcp(app, ["other"]);
    const draft = { ...base, tools: ["read", "write"] };
    const preview = await http("tool-templates/preview", "POST", { id: "base", recipe: draft });
    const card = preview.candidates.find(
        (c: { conversationId: number }) => c.conversationId === id,
    );

    assert.deepEqual(card.replace.stored.mcp, { added: ["fixture:listed"], removed: [] });
    assert.deepEqual(card.replace.skipped.mcp, ["fixture:listed"]);
    await http("tool-templates/base", "PUT", {
        revision: preview.revision,
        recipe: draft,
        bots: [{ conversationId: id, revision: card.revision, mode: "replace" }],
    });
    const stored = await app.harness.snapshot(BotPoliciesDoc, context);

    assert.deepEqual(stored?.bots[bot.id]?.override?.mcp, ["fixture:listed"]);
    await seedRetainedMcp(app);
    assert.equal((await allows(app, id))("mcp__fixture__listed"), true, "the tool returns");
    assert.equal((await allows(app, id))("mcp__fixture__other"), false);
});

test("Replace keeps an exact MCP deny during an outage and previews intentional removal", async (t) => {
    const blocked = ["listed", "waiting", "script"];
    const denies = blocked.map((name) => `!fixture:${name}`);
    const base = { ...recipe, mcp: ["fixture", ...denies] };

    writeFileSync(templates, `templates:\n    base: ${JSON.stringify(base)}\n`);
    const app = await openApp(model, join(root, "template-deny-outage"));

    t.after(() => app.close());
    const http = await api(t, app);
    const { id } = await app.bots.create(owner(app), { name: "Deny outage" });

    const compare = async (draft: typeof base) => {
        const preview = await http("tool-templates/preview", "POST", { id: "base", recipe: draft });
        const card = preview.candidates.find(
            (c: { conversationId: number }) => c.conversationId === id,
        );

        return { preview, card };
    };

    await seedRetainedMcp(app, ["other"]);
    const draft = { ...base, tools: ["read", "tool_search", "codemode"] };
    const { preview, card } = await compare(draft);

    await http("tool-templates/base", "PUT", {
        revision: preview.revision,
        recipe: draft,
        bots: [{ conversationId: id, revision: card.revision, mode: "replace" }],
    });
    const removal = await compare({ ...draft, mcp: ["fixture"] });

    assert.deepEqual(removal.card.replace.stored.mcp.removed, denies.toSorted());
    assert.deepEqual(removal.card.replace.diff.mcp.added, []);
    await seedRetainedMcp(app, ["other", ...blocked], { waiting: "deferred", script: "codemode" });
    const allowed = await allows(app, id);
    const agent = await (await app.conversation(id)).agent(context);
    const offered = [...agent.tools, ...agent.deferred, ...agent.callable].map(({ name }) => name);

    assert.equal(allowed("mcp__fixture__other"), true);

    for (const name of blocked.map((tool) => `mcp__fixture__${tool}`)) {
        assert.equal(allowed(name), false);
        assert.ok(!offered.includes(name), name);
    }

    const discovered = await compare({ ...draft, mcp: ["fixture"] });

    assert.deepEqual(
        discovered.card.replace.diff.mcp.added,
        blocked.map((name) => `fixture:${name}`).toSorted(),
    );
});

test("a legacy-only templates file is listed as legacy, and its followers stay closed and can't detach", async (t) => {
    const legacyFile = join(home, ".agents", "noid", "tool-templates.yaml");

    t.after(() => {
        try {
            unlinkSync(legacyFile);
        } catch {
            // already removed
        }

        seed();
    });

    try {
        unlinkSync(templates);
    } catch {
        // already absent
    }

    mkdirSync(dirname(legacyFile), { recursive: true });
    writeFileSync(legacyFile, `templates:\n    base: ${JSON.stringify(recipe)}\n`);
    const app = await openApp(model, join(root, "template-legacy-follow"));

    t.after(() => app.close());
    const http = await api(t, app);
    const listed = await http("tool-templates");

    assert.equal(listed.file.state, "ok");
    assert.equal(listed.legacy, true);
    const { id } = await app.bots.create(owner(app), { name: "Legacy Follower" });

    await legacyFollow(app, id, { template: "base" });
    assert.equal((await allows(app, id))("read"), false);
    await http(`bots/${id}/tools/template-preview`, "POST", { action: "detach" }, 409);
});

test("3a: a legacy defaults-except follower keeps default tools minus its exclusions through detach", async (t) => {
    const exceptRecipe = { tools: null, toolGroups: [], excludeTools: ["bash"], mcp: [], system };

    writeFileSync(templates, `templates:\n    auto-safe: ${JSON.stringify(exceptRecipe)}\n`);
    const file = join(agents, "defaults-except-bot.md");

    writeFileSync(
        file,
        `---\nname: Defaults Except\nnoidFolder: ${work}\ntools: [read]\nnadi: {template: auto-safe, templateMode: follow, templateOverrides: {tools: null, toolGroups: [], excludeTools: [write]}}\n---\nSafe bot.\n`,
    );
    const app = await openApp(model, join(root, "template-defaults-except"), undefined, {
        mainBot: true,
    });

    t.after(() => app.close());
    const http = await api(t, app);
    const id = conversation(app, file);
    const route = `bots/${id}/tools`;
    const recipePreview = await http("tool-templates/preview", "POST", {
        id: "auto-safe",
        recipe: exceptRecipe,
    });

    assert.deepEqual(recipePreview.errors, []);
    assert.deepEqual(await grants(app, id, ["read", "bash", "write"]), {
        read: true,
        bash: true,
        write: false,
    });
    assert.match(
        (await http(`${route}/diagnose?tool=write`)).blockers[0].reason,
        /bot[’s ]+override/i,
    );
    const fresh = await startProfileSession(app, owner(app), id, "fresh-defaults-except");

    assert.equal((await allows(app, fresh.id))("write"), false);
    await detach(http, id);
    assert.match(readFileSync(file, "utf8"), /tools: null.*excludeTools: \[ write \]/);
    assert.deepEqual(await grants(app, id, ["read", "bash", "write"]), {
        read: true,
        bash: true,
        write: false,
    });
    assert.match((await http(`${route}/diagnose?tool=write`)).blockers[0].reason, /agent file/i);
    const afterDetach = await http(route);

    assert.equal(afterDetach.profileDefaults.usesDefaults, true);
    assert.deepEqual(afterDetach.profileDefaults.excludeTools, ["write"]);
});

test("a legacy Everything installed follower grows with new local tools until detach pins them", async (t) => {
    const full = {
        ...recipe,
        allTools: true,
        toolGroups: ["core-coding"],
        excludeTools: ["write"],
    };

    writeFileSync(templates, `templates:\n    base: ${JSON.stringify(full)}\n`);
    const path = join(agents, "all-tools-follower.md");

    writeFileSync(
        path,
        `---\nname: Full Follower\nnoidFolder: ${work}\ntools: [read]\nnadi: {template: base, templateMode: follow}\n---\nFollow.\n`,
    );
    const app = await openApp(model, join(root, "template-all-tools"), undefined, {
        mainBot: true,
    });

    t.after(() => app.close());
    const http = await api(t, app);
    const id = conversation(app, path);

    assert.equal((await allows(app, id))("antigravity"), false, "not installed yet");
    const disabled = await http(`bots/${id}/tools/diagnose?tool=antigravity`);

    assert.ok(disabled.blockers.some(({ code }: { code: string }) => code === "extension_off"));
    await app.setExtensionEnabled(owner(app), "antigravity.ts", true);
    await app.bots.syncAgentFiles();
    const grant = await allows(app, id);

    assert.equal(grant("antigravity"), true, "newly installed, ungrouped opt-in");

    for (const name of ["write", "desktop", "session_read", "eval_mcp", "computer_maintenance"]) {
        assert.equal(grant(name), false, name);
    }

    const detached = await detach(http, id);

    assert.ok(detached.profileDefaults.tools.includes("antigravity"));
    assert.ok(!detached.profileDefaults.tools.includes("write"));
    assert.match(readFileSync(path, "utf8"), /tools: \[[^\n]*antigravity/);
    await app.setExtensionEnabled(owner(app), "nadi-samskara.ts", true);
    assert.equal((await allows(app, id))("samsk_health"), false, "detached bot does not grow");
});

test("diagnosis reports confirmed blockers and authorizes before lookup", async (t) => {
    const app = await openApp(model, join(root, "template-diagnosis"));

    t.after(() => app.close());
    const http = await api(t, app);
    const { id } = await app.bots.create(owner(app), { name: "Diagnosed" });
    const { id: other } = await app.bots.create(owner(app), { name: "Other" });
    const route = `bots/${id}/tools`;
    const diagnose = (tool: string) => http(`${route}/diagnose?tool=${tool}`);
    const guest = app.config.addUser("Guest", "guest");
    const scoped = app.config.addUser("Scoped", "owner", [String(id)]);

    await http("bots/999999/tools/diagnose?tool=read", "GET", undefined, 403, guest.token);
    await http(`${route}/diagnose?tool=read`, "GET", undefined, 403, scoped.token);
    await http(`${route}/diagnose?tool=read`, "GET", undefined, 401, null);
    await http(`${route}/diagnose?tool=read&conversationId=${other}`, "GET", undefined, 404);
    await http(route, "POST", { replaceLocal: true, tools: [], excludeTools: ["write"] });
    const botId = app.bots.of(id)!.id;
    const group = await app.groups.create(owner(app), {
        name: "Inspect",
        members: [botId, app.bots.of(other)!.id],
    });
    const groupPath = `groups/${group.id}/members/${botId}/capabilities`;
    const groupSummary = await http(groupPath);

    assert.equal(groupSummary.initial, true);
    assert.match(
        groupSummary.capabilities.find(({ tool }: { tool: string }) => tool === "bot_delegate")
            .reason,
        /Group/,
    );
    await http(groupPath, "GET", undefined, 403, guest.token);
    const summary = `${route}/diagnose?capabilities=1`;
    const chat = await http(summary);

    assert.equal(
        chat.capabilities.find(({ tool }: { tool: string }) => tool === "browser").status,
        "Blocked",
    );
    await http(summary, "GET", undefined, 403, guest.token);
    await http(`${summary}&conversationId=${other}`, "GET", undefined, 404);
    const antigravity = await diagnose("antigravity");

    assert.equal(antigravity.code, "extension_off");
    assert.deepEqual(
        antigravity.blockers.map(({ code }: { code: string }) => code),
        ["extension_off", "not_granted", "placement"],
    );
    assert.equal(antigravity.blockers[0].action.kind, "extensions");
    assert.match(antigravity.turnNote, /private owner turns.*delegation.*Groups/i);
    assert.match(antigravity.blockers[1].reason, /bot has its own/i);
    assert.equal((await diagnose("request_secret")).code, "not_granted");
    assert.equal((await diagnose("write")).code, "excluded");
    assert.equal((await diagnose("not_a_tool")).code, "unknown");
    await http(route, "POST", {
        replaceLocal: true,
        tools: ["request_secret", "read", "codemode", "tool_search", "schedule", "artifact"],
        codemodeTools: ["artifact"],
    });
    assert.equal((await diagnose("read")).code, "available");
    assert.deepEqual(await diagnose("request_secret"), {
        tool: "request_secret",
        code: "direct_turn_unchecked",
        reason: "Direct; turn eligibility not checked.",
        nextStep: null,
        exposure: "direct",
        turnChecked: false,
        blockers: [],
        turnNote: "This tool checks who started the turn. Try asking directly in a private chat.",
    });
    assert.equal((await diagnose("schedule")).exposure, "tool_search");
    assert.equal((await diagnose("artifact")).code, "deferred");
    assert.equal((await diagnose("artifact")).exposure, "codemode");
    assert.equal((await http(`${route}/diagnose?q=antigravity`)).tools[0].code, "extension_off");
    const guarded = ["write_dotenv", "set_env", "gate", "routine", "webhook", "background"];

    await http(route, "POST", { replaceLocal: true, tools: guarded, codemodeTools: [] });

    for (const name of guarded) {
        assert.equal((await diagnose(name)).code, "direct_turn_unchecked", name);
    }

    await app.setExtensionEnabled(owner(app), "secrets.ts", false);
    assert.equal((await diagnose("write_dotenv")).code, "extension_off");
    assert.equal((await diagnose("set_env")).code, "extension_off");
});

async function seedRetainedMcp(
    app: App,
    names = ["listed", "other"],
    toolExposure?: Record<string, "deferred" | "codemode">,
) {
    await app.setExtensionEnabled(owner(app), "nadi-mcp.ts", true);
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
                ...(toolExposure ? { toolExposure } : {}),
            },
        ];
        catalog.entries = [
            {
                generation: 1,
                discovery: { state: "discovered", checkedAt: 0 },
                tools: names.map((name) => ({
                    name,
                    description: "Fixture only",
                    inputSchema: { type: "object", properties: {} },
                    digest: name,
                })),
            },
        ];
    }, context);
    await app.mcp.syncExtensions();
}

test("malformed explicit template modes deny both inherited and pre-follow grants", async (t) => {
    seed();
    const path = join(agents, "invalid-mode.md");
    const bytes = `---\nname: Invalid mode\nnoidFolder: ${work}\nnoid: {template: base, templateMode: follow, tools: [write]}\n---\nInstructions.\n`;

    writeFileSync(path, bytes);
    const app = await openApp(model, join(root, "template-invalid-mode"), undefined, {
        mainBot: true,
    });

    t.after(() => app.close());
    const id = app.bots.list().find(({ bot }) => bot.file === path)!.conversationId;
    const { id: inline, bot } = await app.bots.create(owner(app), { name: "Invalid inline" });

    assert.ok((await allows(app, id))("read"));
    writeFileSync(path, bytes.replace("templateMode: follow", "templateMode: folow"));
    await app.toolPolicies.save(owner(app), inline, { tools: ["write"], replaceLocal: true });
    await app.harness.commit(async (tx) => {
        const { bots } = await tx.doc(BotPoliciesDoc);

        Object.assign(bots[bot.id]!, { template: "base", templateMode: null });
    }, context);

    for (const target of [id, inline]) {
        const check = await allows(app, target);

        assert.equal(check("read"), false);
        assert.equal(check("write"), false);
        assert.equal(
            (await app.toolPolicies.view(owner(app), target)).profileDefaults.template
                ?.unresolvedTemplate,
            true,
        );
    }

    // Detach never pins a closed state over the file's own fields: it waits for a readable binding.
    await assert.rejects(app.toolPolicies.previewBinding(owner(app), id, { action: "detach" }), {
        status: 409,
    });
    assert.match(readFileSync(path, "utf8"), /templateMode: folow/);
    assert.equal((await allows(app, id))("write"), false);
});

test("template reconciliation keeps original skill restrictions and preloads separate from fresh admission", async (t) => {
    seed();
    const path = join(agents, "template-skills.md");
    const bytes = `---\nname: Template skills\nnoidFolder: ${work}\nskills: [original]\npreloadSkills: [original]\nnadi: {template: base, templateMode: follow}\n---\nInstructions.\n`;

    writeFileSync(path, bytes);
    const app = await openApp(model, join(root, "template-keeps-skills"), undefined, {
        mainBot: true,
    });

    t.after(() => app.close());
    const id = app.bots.list().find(({ bot }) => bot.file === path)!.conversationId;

    await app.bots.reload(owner(app), id);
    writeFileSync(path, bytes.replaceAll("[original]", "[new-profile]"));
    writeFileSync(
        templates,
        `templates:\n    base: ${JSON.stringify({ ...recipe, tools: ["write"] })}\n`,
    );
    await app.bots.syncAgentFiles();
    assert.equal((await allows(app, id))("write"), true, "the recipe actually changed");
    assert.deepEqual(await app.toolPolicies.selectedSkills(id, context), ["original"]);
    assert.deepEqual(await app.toolPolicies.selectedSkills(id, context, "preload"), ["original"]);
    const fresh = await startProfileSession(app, owner(app), id, "new-skill-profile");

    assert.deepEqual(await app.toolPolicies.selectedSkills(fresh.id, context), ["new-profile"]);
    assert.deepEqual(await app.toolPolicies.selectedSkills(fresh.id, context, "preload"), [
        "new-profile",
    ]);
});

test("owner group mutations immediately project an opt-in tool onto a legacy follower's original chat", async (t) => {
    const grouped = { ...recipe, allTools: true };

    writeFileSync(templates, `templates:\n    base: ${JSON.stringify(grouped)}\n`);
    const app = await openApp(model, join(root, "template-owner-group"));

    t.after(() => app.close());
    await app.setExtensionEnabled(owner(app), "nadi-samskara.ts", true);
    const http = await api(t, app);
    const { id } = await app.bots.create(owner(app), { name: "Group follower" });

    const offered = async (name: string) => {
        const { tools } = (await app.agentState(id))!;

        assert.ok(Array.isArray(tools), "the original chat must have an exact projection");

        return tools.includes(name);
    };

    await legacyFollow(app, id, {
        template: "base",
        templateOverrides: { toolGroups: ["owner-extra"] },
    });
    assert.equal(await offered("read"), false, "the group-only override replaces the inventory");
    assert.equal(await offered("samsk_health"), false);
    await http("tool-groups", "POST", { id: "owner-extra", tools: ["samsk_health"] }, 201);
    assert.equal(await offered("samsk_health"), true);
    await http("tool-groups/owner-extra", "PUT", { tools: ["samsk_search"] });
    assert.equal(await offered("samsk_health"), false);
    assert.equal(await offered("samsk_search"), true);
    await http("tool-groups/owner-extra", "DELETE");
    assert.equal(await offered("samsk_search"), false);
});

test("a legacy Everything installed follower carries a valid drop-in sibling into a fresh chat", async (t) => {
    writeFileSync(
        templates,
        `templates:\n    base: ${JSON.stringify({ ...recipe, allTools: true })}\n`,
    );
    const app = await openApp(model, join(root, "template-drop-in"));

    t.after(() => app.close());
    const file = "template-drop-in.ts";
    const valid = "drop_in_good";
    const invalid = "x".repeat(129);

    writeFileSync(
        join(app.dataDir, "extensions", file),
        `
        export default () => ({ name: "template-drop-in", tools: ${JSON.stringify([valid, invalid])}.map((name) => ({
            name, description: "Fixture", parameters: { type: "object" },
            execute: () => ({ content: [{ type: "text", text: "Fixture" }] }),
        })) });
    `,
    );
    await app.setExtensionEnabled(owner(app), file, true);
    assert.ok(app.registeredTools().some(({ tool }) => tool.name === invalid));
    const { id } = await app.bots.create(owner(app), { name: "Drop-in follower" });

    await legacyFollow(app, id, { template: "base" });
    const fresh = await startProfileSession(app, owner(app), id, "fresh-after-drop-in");
    const grant = await allows(app, fresh.id);

    assert.equal(grant(valid), true, "valid sibling must be granted in the fresh chat");
    assert.equal(grant(invalid), false);
});

async function applyTemplate(
    http: Http,
    id: string,
    draft: object,
    bot: ConversationId,
    mode: string,
) {
    const preview = await http("tool-templates/preview", "POST", { id, recipe: draft });
    const card = preview.candidates.find(
        (c: { conversationId: number }) => c.conversationId === bot,
    );

    assert.deepEqual(card[mode === "delta" ? "delta" : "replace"].conflicts ?? [], []);

    return http(`tool-templates/${id}`, "PUT", {
        revision: preview.revision,
        recipe: draft,
        bots: [{ conversationId: bot, revision: card.revision, mode }],
    });
}

test("an MCP-only Changes only apply moves only MCP onto the original chat, never a drifted file's skills or bash", async (t) => {
    const personal = { ...recipe, mcp: [] };
    const path = join(agents, "drifter.md");
    const bytes = (tools: string, skills: string) =>
        `---\nname: Drifter\nnoidFolder: ${work}\ntools: [${tools}]\nskills: [${skills}]\nnadi: {template: personal}\n---\nDrifter.\n`;

    writeFileSync(templates, `templates:\n    personal: ${JSON.stringify(personal)}\n`);
    writeFileSync(path, bytes("read", "coaching"));
    const app = await openApp(model, join(root, "template-drift"), undefined, {
        mainBot: true,
    });

    t.after(() => app.close());
    const http = await api(t, app);
    const id = conversation(app, path);
    const { bot } = app.bots.list().find(({ conversationId }) => conversationId === id)!;

    await seedRetainedMcp(app);
    writeFileSync(path, bytes("read, bash", "coaching, tutoring"));
    assert.equal((await allows(app, id))("bash"), false, "the original chat ignores file drift");

    const saved = await applyTemplate(
        http,
        "personal",
        { ...personal, mcp: ["fixture:listed"] },
        id,
        "delta",
    );

    assert.equal(saved.outcomes[0].status, "applied");
    assert.deepEqual(await grants(app, id, ["mcp__fixture__listed", "read", "bash"]), {
        mcp__fixture__listed: true,
        read: true,
        bash: false,
    });
    const stored = await app.harness.snapshot(BotPoliciesDoc, context);

    assert.deepEqual((stored?.sessionFile?.[String(id)] ?? stored?.bots[bot.id])?.file?.skills, [
        "coaching",
    ]);
    assert.match(readFileSync(path, "utf8"), /fixture:listed/);
});

test("Changes only removing a file bot's last tool group writes tools: [], never default working tools", async (t) => {
    const grouped = { ...recipe, tools: [], toolGroups: ["code-read"], mcp: [] };
    const path = join(agents, "grouped.md");

    writeFileSync(templates, `templates:\n    grouped: ${JSON.stringify(grouped)}\n`);
    writeFileSync(
        path,
        `---\nname: Grouped\nnoidFolder: ${work}\nnadi: {toolGroups: [code-read]}\n---\nGrouped.\n`,
    );
    const app = await openApp(model, join(root, "template-last-group"), undefined, {
        mainBot: true,
    });

    t.after(() => app.close());
    const http = await api(t, app);
    const id = conversation(app, path);

    assert.equal((await allows(app, id))("read"), true);
    await applyTemplate(http, "grouped", { ...grouped, toolGroups: [] }, id, "delta");
    assert.match(readFileSync(path, "utf8"), /tools: \[\]/);
    assert.doesNotMatch(readFileSync(path, "utf8"), /tools: null/);
    assert.deepEqual(await grants(app, id, ["read", "bash", "write"]), {
        read: false,
        bash: false,
        write: false,
    });
});

test("Replace tools keeps an exact recipe's exclusions, so on-demand Vision stays off", async (t) => {
    const textOnly = scriptedModel();

    textOnly.getModel("faux-1")!.input = ["text"];
    const strict = { ...recipe, mcp: [], excludeTools: ["vision_analyze"] };

    writeFileSync(templates, `templates:\n    strict: ${JSON.stringify(strict)}\n`);
    const app = await openApp(textOnly, join(root, "template-vision"));

    t.after(() => app.close());
    const http = await api(t, app);

    await app.setFunctionModel(owner(app), "visionMode", "on-demand");
    const { id } = await app.bots.create(owner(app), { name: "Viewer" });

    await app.toolPolicies.save(owner(app), id, { tools: ["read"], replaceLocal: true });
    assert.equal((await allows(app, id))("vision_analyze"), true, "on-demand Vision beside read");
    await applyTemplate(http, "strict", { ...strict, tools: ["read", "grep"] }, id, "replace");
    assert.deepEqual(await grants(app, id, ["read", "grep", "vision_analyze"]), {
        read: true,
        grep: true,
        vision_analyze: false,
    });
});

test("Edit bot → Apply template never overwrites a linked shared tools list", async (t) => {
    const path = join(agents, "linked.md");
    const bytes = `---\nname: Linked\nnoidFolder: ${work}\ntools: [read, grep]\nnadi: {tools: '@tools'}\n---\nLinked.\n`;

    writeFileSync(path, bytes);
    const app = await openApp(model, join(root, "template-linked"), undefined, {
        mainBot: true,
    });

    t.after(() => app.close());
    const http = await api(t, app);
    const id = conversation(app, path);
    const route = `bots/${id}/tools`;
    const view = await http(route);
    const body = {
        replaceLocal: true,
        tools: ["read"],
        revision: view.profileDefaults.file.revision,
    };
    const refused = await http(route, "POST", { ...body, fromTemplate: true }, 409);

    assert.match(refused.error, /links tools to a shared list/);
    assert.equal(readFileSync(path, "utf8"), bytes);
    assert.equal((await allows(app, id))("grep"), true);
});

test("Kits persist skills/excludeSkills, apply them preserving preloads, and POST /api/bots/:id/clone copies full policy", async (t) => {
    const kitRecipe = {
        ...recipe,
        label: "Analyst Kit",
        description: "Research kit with pinned skills",
        skills: ["alpha-skill", "beta-skill"],
    };

    writeFileSync(templates, `templates:\n    analyst: ${JSON.stringify(kitRecipe)}\n`);
    const app = await openApp(model, join(root, "kit-and-clone"), undefined, { mainBot: true });

    t.after(() => app.close());
    const http = await api(t, app);

    // Rejects simultaneous skills + excludeSkills.
    const invalid = await http("tool-templates/preview", "POST", {
        id: "analyst",
        recipe: { ...kitRecipe, excludeSkills: ["gamma"] },
    });

    assert.ok(invalid.errors.some((e: { field: string }) => e.field === "skills"));

    // Create a no-file host bot, apply the kit with skills, then clone via POST /api/bots/:id/clone.
    const { id } = await app.bots.create(owner(app), {
        name: "Base Analyst",
        role: "Reads reports",
        kind: "host",
        folder: work,
    });

    await applyTemplate(http, "analyst", kitRecipe, id, "replace");
    const policyDoc = await app.harness.snapshot(BotPoliciesDoc, context);
    const botInfo = app.bots.list().find(({ conversationId }) => conversationId === id)!;

    assert.deepEqual(policyDoc?.bots[botInfo.bot.id]?.override?.skills, [
        "alpha-skill",
        "beta-skill",
    ]);

    const cloned = await http(`bots/${id}/clone`, "POST", { name: "Cloned Analyst" });

    assert.equal(cloned.bot.name, "Cloned Analyst");
    assert.equal(cloned.bot.kind, "host");
    const clonedDoc = await app.harness.snapshot(BotPoliciesDoc, context);

    assert.deepEqual(clonedDoc?.bots[cloned.bot.id]?.file?.skills, ["alpha-skill", "beta-skill"]);
    assert.equal((await allows(app, cloned.id))("read"), true);
});

test("a template or file override that excluded subagent never grants team, across restart", async (t) => {
    const retired = { ...recipe, toolGroups: ["nadi-subagent-tools"], tools: [], mcp: [] };
    const parsed = parseTemplatesSource(
        `templates:\n    old: ${JSON.stringify({ ...retired, excludeTools: ["subagent"] })}\n    kept: ${JSON.stringify(retired)}\n`,
    );

    assert.deepEqual(inheritedSelection(parsed.get("old")!, () => []).selection.tools, []);
    assert.deepEqual(inheritedSelection(parsed.get("kept")!, () => []).selection.tools, ["team"]);

    const crew = { ...recipe, tools: ["read", "team"], mcp: [] };

    writeFileSync(templates, `templates:\n    crew: ${JSON.stringify(crew)}\n`);

    const follower = (name: string, overrides: string) => {
        const path = join(agents, `${name}.md`);

        writeFileSync(
            path,
            `---\nname: ${name}\nnoidFolder: ${work}\ntools: [read]\nnadi: {template: crew, templateMode: follow${overrides}}\n---\nCrew.\n`,
        );

        return path;
    };

    const excluded = follower("crew-excluded", ", templateOverrides: {excludeTools: [subagent]}");
    const plain = follower("crew-plain", "");
    const data = join(root, "template-retired-exclusion");
    let app = await openApp(model, data, undefined, { mainBot: true });

    t.after(() => app.close());

    for (const restarted of [false, true]) {
        if (restarted) {
            await app.close();
            app = await openApp(model, data, undefined, { mainBot: true });
        }

        assert.deepEqual(await grants(app, conversation(app, excluded), ["read", "team"]), {
            read: true,
            team: false,
        });
        assert.deepEqual(await grants(app, conversation(app, plain), ["read", "team"]), {
            read: true,
            team: true,
        });
    }
});
