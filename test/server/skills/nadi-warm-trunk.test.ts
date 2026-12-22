import {
    cleanUp,
    context,
    fakeTab,
    home,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    until,
    work,
} from "../../helpers.ts";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { basename, dirname, join } from "node:path";
import { after, before, test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { withAbortSignal } from "@earendil-works/chord/context";
import { FileError } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { readAgentFileForEdit } from "../../../src/server/nadi/agent-files/agent-file-edit.ts";
import { startProfileSession } from "../../../src/server/nadi/bots/coordination/profile-sessions.ts";
import { createHandler } from "../../../src/server/http.ts";
import { inspectPreloadSkills } from "../../../src/server/nadi/skills/warm-trunk.ts";
import { ProjectTrustStore, type Skill } from "@earendil-works/pi-coding-agent";
import { mkdtempSync } from "node:fs";
import { limitRow } from "../../../src/server/runtime/limits.ts";

const put = (file: string, text: string) => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
};

const skill = (name: string, body: string) =>
    `---\nname: ${name}\ndescription: ${name} catalogue\n---\n${body}\n`;
const model = { provider: "loopback", modelId: "fixture" };
const section = (text: string) => text.match(/<warm_trunk>[^]*?<\/warm_trunk>/)?.[0];

before(() => {
    for (const name of ["alpha", "beta"]) {
        put(
            join(process.env.PI_CODING_AGENT_DIR!, "skills", name, "SKILL.md"),
            skill(name, `${name} body`),
        );
    }
});
after(cleanUp);

async function fixture(t: TestContext) {
    const bodies: { messages: { content: string }[] }[] = [];
    const server = createServer(async (request, response) => {
        if (request.url !== "/v1/chat/completions" || request.method !== "POST") {
            response.writeHead(404).end();

            return;
        }

        const chunks: Buffer[] = [];

        for await (const chunk of request) {
            chunks.push(chunk);
        }

        bodies.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        const reply = {
            id: "fixture",
            choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }],
        };

        response.writeHead(200, { "content-type": "text/event-stream" });
        response.end(`data: ${JSON.stringify(reply)}\n\ndata: [DONE]\n\n`);
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => {
        server.closeAllConnections();
        server.close();
    });
    const { port } = server.address() as { port: number };
    const app = await openApp(scriptedModel(), join(root, t.name), undefined, {
        configureModels: (models) =>
            models.registerProvider(model.provider, {
                baseUrl: `http://127.0.0.1:${port}/v1`,
                api: "openai-completions",
                apiKey: "fixture-only",
                models: [
                    {
                        id: model.modelId,
                        name: "Fixture",
                        input: ["text"],
                        reasoning: false,
                        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                        contextWindow: 100_000,
                        maxTokens: 4096,
                    },
                ],
            }),
    });

    t.after(() => app.close());

    const write = async (name: string, preload: string, skills = "") => {
        const file = join(home, ".agents/agents", `${name}.md`);

        put(
            file,
            `---\nname: ${name}\nmodel: ${model.provider}/${model.modelId}\nnoidFolder: ${work}\npreloadSkills: ${preload}\n${skills}---\nOriginal profile instructions.\n`,
        );
        await app.bots.syncAgentFiles();

        return app.bots.list().find(({ bot }) => bot.file === file)!.conversationId;
    };

    const prompt = async (id: Awaited<ReturnType<typeof write>>) => {
        const before = bodies.length;

        await say(app, id, "Fixture turn");
        assert.equal(bodies.length, before + 1);

        return bodies.at(-1)!.messages[0]!.content;
    };

    const fork = async (id: Awaited<ReturnType<typeof write>>) => {
        const conversation = await app.conversation(id);
        const { items } = await conversation.entries({}, 20, undefined, context);
        const reply = items.find((entry) => entry.kind === "pi.assistant")!;

        return (await app.commands.fork(id, owner(app), { entryId: Number(reply.id) })).id;
    };

    return { app, write, prompt, fork };
}

test("the loopback prompt keeps the selected preload ahead of project edits; fresh chat freezes and Follow file adopts", async (t) => {
    const { app, write, prompt, fork } = await fixture(t);
    const clock = Date.now;
    let offset = 0;

    t.mock.method(Date, "now", () => clock() + offset);
    put(join(work, "AGENTS.md"), "project before");
    const id = await write("warm-primary", "[alpha]", "skills: [alpha, beta]\n");
    const sibling = await write("warm-sibling", "[beta]");
    const { id: fresh } = await startProfileSession(app, owner(app), id, "fresh-p9");
    const first = await prompt(id);
    const preload = section(first);

    assert.match(preload ?? "", /alpha body/);
    assert.match(preload!, /Do not read their SKILL\.md again/);
    assert.doesNotMatch(preload!, /beta body/);
    // The skills list marks the preloaded skill, not the other.
    assert.match(
        first,
        /- alpha \(already preloaded above — do not re-read SKILL\.md\): alpha catalogue/,
    );
    assert.match(first, /- beta: beta catalogue/);

    for (const key of ["project_context", "environment"]) {
        assert.ok(
            first.includes(`<${key}>`) && first.indexOf(preload!) < first.indexOf(`<${key}>`),
        );
    }

    put(join(work, "AGENTS.md"), "project after");
    offset += 31_000;
    const edited = await prompt(id);

    assert.match(edited, /project after/);
    assert.equal(section(edited), preload);
    const other = await prompt(sibling);

    assert.match(section(other) ?? "", /beta body/);
    assert.doesNotMatch(other, /alpha body/);

    const child = await fork(id);

    assert.equal(section(await prompt(child)), preload);
    await write("warm-primary", "[beta]", "skills: [alpha, beta]\n");
    await app.toolPolicies.save(owner(app), id, { followFile: true });
    assert.match(section(await prompt(id)) ?? "", /beta body/);
    assert.equal(section(await prompt(fresh)), preload);
    assert.equal(section(await prompt(child)), undefined, "the fork cannot gain beta");
});

test("preload views distinguish configured and loaded, redact guest metadata and clear on a skipped prompt", async (t) => {
    const { app, write, prompt } = await fixture(t);
    const id = await write("warm-view", "[alpha]");
    const tab = fakeTab(id, owner(app));

    await app.attach(tab.client);
    t.after(() => app.detach(tab.client));
    assert.deepEqual(tab.field("preloadedSkills"), [{ name: "alpha", pending: true }]);
    await prompt(id);
    const filePath = join(process.env.PI_CODING_AGENT_DIR!, "skills/alpha/SKILL.md");
    const loaded = {
        name: "alpha",
        description: "alpha catalogue",
        filePath,
        bytes: Buffer.byteLength(skill("alpha", "alpha body")),
    };

    await until(
        () => JSON.stringify(tab.field("preloadedSkills")) === JSON.stringify([loaded]),
        "actual preload metadata",
    );
    const room = await app.openRoom(id)!;
    const guest = fakeTab(id, app.config.addUser("Guest", "guest").user);

    // Bot sessions are private. Exercise the separate projection guard without granting access to one.
    room.push(guest.client, true);
    assert.deepEqual(guest.field("preloadedSkills"), [
        { name: "alpha", description: "alpha catalogue" },
    ]);
    room.push(guest.client, false);
    assert.equal(Object.hasOwn(guest.last("view")!, "preloadedSkills"), false);

    await write("warm-view", "[alpha, missing]");
    await app.bots.reload(owner(app), id);
    assert.equal(section(await prompt(id)), undefined);
    await until(
        () =>
            Array.isArray(tab.field("preloadedSkills")) &&
            (tab.field("preloadedSkills") as unknown[]).length === 0,
        "failed batch clears preload metadata",
    );
});

async function skillSettingsHttp(t: TestContext, app: Awaited<ReturnType<typeof openApp>>) {
    const listen = { host: "127.0.0.1", port: 0 };
    const server = createServer(createHandler({ app, listen, localOwner: false, restart() {} }));

    await new Promise<void>((resolve) => server.listen(0, listen.host, resolve));
    t.after(() => {
        server.closeAllConnections();
        server.close();
    });
    const base = `http://${listen.host}:${(server.address() as { port: number }).port}`;

    return (id: number, body?: unknown, token = app.config.ownerToken, query = "") =>
        fetch(`${base}/api/bots/${id}/skills${query}`, {
            method: body === undefined ? "GET" : "POST",
            headers: {
                authorization: `Bearer ${token}`,
                "X-Pocket": "1",
                "content-type": "application/json",
            },
            body: body === undefined ? undefined : JSON.stringify(body),
        });
}

test("skill settings validate the owner and save allow/deny and preload through file CAS", async (t) => {
    const { app, write } = await fixture(t);
    const id = Number(await write("warm-edit", "[alpha]", "skills: [alpha]\n"));
    const file = join(home, ".agents/agents/warm-edit.md");
    const request = await skillSettingsHttp(t, app);
    const guest = app.config.addUser("Guest", "guest");
    const get = await request(id);
    const initial = await get.json();

    assert.equal(get.status, 200);
    assert.deepEqual(initial.skills, ["alpha"]);
    assert.ok(
        initial.available.some(({ name }: { name: string }) => name === "beta"),
        "unfiltered catalogue",
    );
    assert.equal((await request(id, undefined, guest.token)).status, 403);
    assert.equal((await request(id, initial, guest.token)).status, 403);
    const { revision } = initial;
    const excess = await request(id, {
        revision,
        skills: null,
        preloadSkills: ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "excess"],
    });

    assert.equal(excess.status, 400);
    assert.match((await excess.json()).error, /10-skill/);
    assert.equal(readFileSync(file, "utf8").includes("skills: [alpha]"), true);

    const saved = await request(id, {
        revision,
        skills: null,
        preloadSkills: ["alpha", "missing"],
    });
    const result = await saved.json();

    assert.equal(saved.status, 200);
    assert.equal(result.skills, null);
    assert.deepEqual(result.preloadCheck.failed, [
        { name: "missing", reason: "Skill not found in catalogue" },
    ]);
    assert.equal((await request(id, { revision, skills: [], preloadSkills: [] })).status, 409);
    assert.match(
        readFileSync(file, "utf8"),
        /model: loopback\/fixture[\s\S]*preloadSkills:[\s\S]*missing[\s\S]*Original profile instructions\./,
    );
    const deny = await request(id, {
        revision: result.revision,
        mode: "deny",
        excludeSkills: ["alpha", "beta"],
        preloadSkills: ["alpha"],
    });
    const denied = await deny.json();

    assert.equal(deny.status, 200);
    assert.equal(denied.mode, "deny");
    assert.deepEqual(denied.excludeSkills, ["beta"]);
    assert.equal(denied.preloadCheck.ok, true);
    // NS: the shared skills list stays; noid.skills: null keeps deny mode from falling back to it.
    assert.match(readFileSync(file, "utf8"), /^skills: \[alpha\]\nnadi: \{[^\n]*skills: null/m);
    const allowed = await request(id, {
        revision: denied.revision,
        mode: "allow",
        skills: [],
        preloadSkills: ["beta"],
    });

    assert.equal(allowed.status, 200);
    assert.deepEqual((await allowed.json()).skills, ["beta"]);
    assert.match(readFileSync(file, "utf8"), /excludeSkills: null/);
});

test("Skills reads and clears the effective preload in a Om map", async (t) => {
    const { app, write } = await fixture(t);
    const botId = await write(
        "warm-noid-map",
        "[beta]",
        "skills: alpha, beta\nnoid: {preloadSkills: [alpha]}\n",
    );
    const id = Number(botId);
    const file = join(home, ".agents/agents/warm-noid-map.md");
    const request = await skillSettingsHttp(t, app);
    const get = await request(id);
    const { revision, preloadSkills } = await get.json();

    assert.equal(get.status, 200);
    assert.deepEqual(preloadSkills, ["alpha"]);
    const response = await request(id, { revision, skills: ["alpha", "beta"], preloadSkills: [] });

    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).preloadSkills, []);
    const written = readFileSync(file, "utf8");

    assert.match(written, /^nadi: \{[^\n]*preloadSkills: \[\]/m);
    assert.match(written, /^skills: alpha, beta$/m);
    const invalid = written.replace(
        /^noid:.*$/m,
        "noid: {system: [false], preloadSkills: [alpha]}",
    );

    put(file, invalid);
    const edit = await request(id, {
        revision: readAgentFileForEdit(file).revision,
        skills: null,
        preloadSkills: ["beta"],
    });

    assert.equal((await request(id)).status, 409);
    assert.equal(edit.status, 409);
    assert.equal(readFileSync(file, "utf8"), invalid);
    assert.deepEqual(await app.toolPolicies.selectedSkills(botId, context, "preload"), ["alpha"]);
});

test("computers that are stopped are not woken by the skill editor", async (t) => {
    const docker = join(root, "skill-editor-docker");
    const called = join(root, "skill-editor-docker.log");
    const container = "skill-editor-test";

    writeFileSync(
        docker,
        `#!/bin/sh\nprintf '%s\\n' "$*" >> '${called}'\nprintf '%s\\n' '{"id":"${"a".repeat(64)}","running":false,"image":"fixture","labels":{"noid.computer":"1"},"mounts":[]}'\n`,
        { mode: 0o700 },
    );
    const app = await openApp(scriptedModel(), join(root, "stopped-skill-editor"), undefined, {
        computer: { docker, container },
    });

    t.after(() => app.close());
    const file = join(home, ".agents/agents/warm-stopped.md");

    put(file, "---\nname: warm-stopped\npreloadSkills: [alpha]\n---\nFixture\n");
    await app.bots.syncAgentFiles();
    const id = app.bots.list().find(({ bot }) => bot.file === file)!.conversationId;

    // Profile placement can inspect the bind; observe the stopped skill editor separately.
    writeFileSync(called, "");
    const request = await skillSettingsHttp(t, app);
    const response = await request(Number(id));
    const result = await response.json();

    assert.equal(response.status, 200);
    assert.equal(result.catalogueUnavailable, true);
    assert.deepEqual(result.preloadCheck.failed, [
        { name: "alpha", reason: "Skill catalogue unavailable" },
    ]);
    assert.match(readFileSync(called, "utf8"), new RegExp(`^inspect .* ${container}\\n$`));
});

function fileSkill(name: string, bytes: number): Skill {
    const baseDir = join(root, "preload-budget", name);
    const filePath = join(baseDir, "SKILL.md");

    put(filePath, skill(name, "").padEnd(bytes, "x"));

    return {
        name,
        baseDir,
        filePath,
        description: name,
        sourceInfo: { path: filePath, source: "test" } as Skill["sourceInfo"],
        disableModelInvocation: name === "disabled",
    };
}

test("preload inspection shares the exact cumulative byte limit", async () => {
    const size = limitRow("skillPreloadBytes").default / 2;
    const candidates = [
        fileSkill("first", size),
        fileSkill("exact", size),
        fileSkill("over", size + 1),
    ];
    const inspect = (name: string) =>
        inspectPreloadSkills(
            new NodeExecutionEnv({ cwd: work }),
            ["first", name],
            candidates,
            undefined,
            context,
        );
    const exact = await inspect("exact");
    const over = await inspect("over");

    assert.equal(exact.ok, true);
    assert.equal(exact.totalBytes, limitRow("skillPreloadBytes").default);
    assert.deepEqual(over.failed, [{ name: "over", reason: "Exceeds 96 KiB preload budget" }]);
});

test("CSV preloads match YAML and a malformed edit keeps the previous preload", async (t) => {
    const { app, write, prompt } = await fixture(t);
    const yaml = await write("warm-yaml", "[beta, alpha]");
    const csv = await write("warm-csv", "beta,  alpha, beta");
    const preload = section(await prompt(yaml));
    const tab = fakeTab(csv, owner(app));

    assert.match(preload ?? "", /beta body[^]*alpha body/);
    assert.equal(section(await prompt(csv)), preload);
    await app.attach(tab.client);
    t.after(() => app.detach(tab.client));
    await write("warm-csv", "alpha, , alpha");
    assert.ok(
        tab.events.some(
            ({ event, data }) =>
                event === "notice" &&
                /warm-csv\.md: preloadSkills must be/.test(String(data.message)),
        ),
    );
    assert.equal(section(await prompt(csv)), preload);
});

test("fallback is all-or-none with one owner notice; the off switch does not open a body", async (t) => {
    const { app, write, prompt, fork } = await fixture(t);
    const id = await write("warm-fallback", "[alpha, missing]");
    const tab = fakeTab(id, owner(app));

    await app.attach(tab.client);
    t.after(() => app.detach(tab.client));
    const first = await prompt(id);

    assert.match(first, /alpha catalogue/);
    assert.match(first, /Original profile instructions/);
    assert.equal(section(first), undefined);
    assert.equal(section(await prompt(id)), undefined);
    assert.equal(
        tab.events.filter(
            ({ event, data }) =>
                event === "notice" && String(data.message).includes("Skill preload"),
        ).length,
        1,
    );

    for (const skills of ["[alpha]", "alpha"]) {
        await write("warm-fallback", "alpha, beta", `skills: ${skills}\n`);
        await app.toolPolicies.save(owner(app), id, { followFile: true });
        assert.equal(
            section(await prompt(id)),
            undefined,
            `beta is disallowed by skills: ${skills}`,
        );
    }

    assert.equal(
        section(await prompt(await fork(id))),
        undefined,
        "a rejected list gives its fork no preload",
    );
    await write("warm-fallback", "[alpha]");
    await app.toolPolicies.save(owner(app), id, { followFile: true });
    assert.match(section(await prompt(id)) ?? "", /alpha body/);
    const previous = process.env.NOID_WARM_TRUNK;
    const reader = t.mock.method(app.envAt(work), "openBinaryReader", () =>
        assert.fail("preload read while off"),
    );

    process.env.NOID_WARM_TRUNK = "off";

    try {
        assert.equal(section(await prompt(id)), undefined);
        assert.equal(reader.mock.callCount(), 0);
    } finally {
        if (previous === undefined) {
            delete process.env.NOID_WARM_TRUNK;
        } else {
            process.env.NOID_WARM_TRUNK = previous;
        }
    }
});

test("the claimed environment supplies preload bytes, never the host path or agent-file sync", async (t) => {
    const { app, write, prompt } = await fixture(t);
    const id = await write("warm-computer", "[alpha]");
    const cwd = join(work, "claimed");
    const project = join(cwd, ".pi/skills/alpha/SKILL.md");
    const content = join(root, "remote-alpha.md");

    put(project, skill("alpha", "host decoy"));
    put(content, skill("alpha", "claimed bytes"));
    const env = new NodeExecutionEnv({ cwd });
    const missing = {
        ok: false as const,
        error: new FileError("not_found", "Fixture path does not exist"),
    };
    const within = (path: string) => path === cwd || path.startsWith(`${cwd}/`);
    const fileInfo = env.fileInfo.bind(env);
    const openDir = env.openDirReader.bind(env);
    const openFile = env.openBinaryReader.bind(env);

    t.mock.method(env, "fileInfo", async (...args: Parameters<typeof fileInfo>) =>
        within(args[0]) ? fileInfo(...args) : missing,
    );
    t.mock.method(env, "openDirReader", async (...args: Parameters<typeof openDir>) =>
        within(args[0]) ? openDir(...args) : missing,
    );
    t.mock.method(
        env,
        "openBinaryReader",
        async (...[path, options, ctx]: Parameters<typeof openFile>) =>
            path === project ? openFile(content, options, ctx) : missing,
    );
    const getEnvironment = t.mock.fn(() => env);
    const stop = app.provideEnvironment({
        claims: (folder) => folder === cwd,
        env: getEnvironment,
    });

    t.after(stop);
    await app.commands.configure(id, owner(app), { cwd });
    getEnvironment.mock.resetCalls();
    await write("warm-computer", "[alpha]", "description: changed fixture\n");
    assert.equal(app.sessionMeta(id)?.bot?.role, "changed fixture", "the scan reconciled the edit");
    assert.equal(getEnvironment.mock.callCount(), 0);
    const sent = await prompt(id);

    assert.ok(getEnvironment.mock.callCount() > 0, "prompt preparation used the spy");
    assert.match(section(sent) ?? "", /claimed bytes/);
    assert.doesNotMatch(sent, /host decoy|alpha body/);
});

test("preload accepts up to 10 skills and 96 KiB, and skips all when above the limit", async (t) => {
    const names = Array.from({ length: 11 }, (_, index) => `extra-${index + 1}`);
    const bigBody = "x".repeat(10 * 1024);

    for (const name of names) {
        const dir = join(process.env.PI_CODING_AGENT_DIR!, "skills", name);

        put(join(dir, "SKILL.md"), skill(name, bigBody));
        t.after(() => rmSync(dir, { recursive: true, force: true }));
    }

    const { app, write, prompt } = await fixture(t);
    const five = await write("warm-five", `[${names.slice(0, 5).join(", ")}]`);
    const fiveSection = section(await prompt(five));

    assert.match(fiveSection ?? "", /extra-1/);
    assert.match(fiveSection ?? "", /extra-5/);

    const eleven = await write("warm-eleven", `[${names.join(", ")}]`);
    const tab = fakeTab(eleven, owner(app));

    await app.attach(tab.client);
    t.after(() => app.detach(tab.client));
    assert.equal(section(await prompt(eleven)), undefined);
    assert.ok(
        tab.events.some(
            ({ event, data }) =>
                event === "notice" && String(data.message).includes("preload limits in Settings"),
        ),
    );
});

test("GET /api/bots/:id/skills includes directory categories for host and computer bots", async (t) => {
    const { app, write } = await fixture(t);
    const project = mkdtempSync(join(work, "skill-cat-proj-"));
    const agentsDir = join(home, ".agents", "skills");

    mkdirSync(join(project, ".git"), { recursive: true });
    put(join(agentsDir, "cat-top", "SKILL.md"), skill("cat-top", "top"));
    put(join(agentsDir, "shared", "cat-shared", "SKILL.md"), skill("cat-shared", "shared"));
    put(join(agentsDir, "work", "ga4", "cat-ga4", "SKILL.md"), skill("cat-ga4", "ga4"));
    put(join(project, ".agents", "skills", "cat-proj", "SKILL.md"), skill("cat-proj", "proj"));
    new ProjectTrustStore(process.env.PI_CODING_AGENT_DIR!).set(project, true);
    t.after(() => {
        rmSync(join(agentsDir, "cat-top"), { recursive: true, force: true });
        rmSync(join(agentsDir, "shared"), { recursive: true, force: true });
        rmSync(join(agentsDir, "work"), { recursive: true, force: true });
        rmSync(project, { recursive: true, force: true });
    });

    const file = join(home, ".agents/agents", "warm-categories.md");

    put(
        file,
        `---\nname: warm-categories\nmodel: ${model.provider}/${model.modelId}\nnoidFolder: ${project}\n---\nCategory fixture.\n`,
    );
    await app.bots.syncAgentFiles();
    const hostId = Number(app.bots.list().find(({ bot }) => bot.file === file)!.conversationId);
    const request = await skillSettingsHttp(t, app);
    const hostRes = await request(hostId);
    const hostJson = (await hostRes.json()) as {
        available: { name: string; category: string }[];
    };

    assert.equal(hostRes.status, 200);
    const byName = new Map(hostJson.available.map((item) => [item.name, item.category]));

    assert.equal(byName.get("cat-top"), "General");
    assert.equal(byName.get("cat-shared"), "shared");
    assert.equal(byName.get("cat-ga4"), "work/ga4");
    assert.equal(byName.get("cat-proj"), "Project");

    for (const item of hostJson.available) {
        assert.doesNotMatch(item.category, /^(~|\/home\/|\/opt\/|\/tmp\/)/);
    }

    // Computer bot: /opt/skills/shared/<skill>/SKILL.md -> "shared"
    const computerBot = await app.bots.create(owner(app), {
        name: "cat-computer",
        role: "Computer helper",
        kind: "computer",
    });
    const fakeComputerRoot = mkdtempSync(join(root, "fake-computer-skills-"));

    put(
        join(fakeComputerRoot, "opt/skills/shared/comp-shared/SKILL.md"),
        skill("comp-shared", "computer shared"),
    );
    const computerEnv = new NodeExecutionEnv({ cwd: app.cwdOf(computerBot.id) });
    const openDir = computerEnv.openDirReader.bind(computerEnv);
    const canonical = computerEnv.canonicalPath.bind(computerEnv);
    const openBinary = computerEnv.openBinaryReader.bind(computerEnv);
    const fileInfo = computerEnv.fileInfo.bind(computerEnv);

    t.mock.method(computerEnv, "openDirReader", async (p: string, ctx: typeof context) => {
        const opened = await openDir(join(fakeComputerRoot, p), ctx);

        if (!opened.ok) {
            return opened;
        }

        const dir = opened.value;

        return {
            ok: true as const,
            value: {
                close: (closeCtx: typeof context) => dir.close(closeCtx),
                next: async (size: number, nextCtx: typeof context) => {
                    const page = await dir.next(size, nextCtx);

                    if (page.ok) {
                        page.value.entries = page.value.entries.map((entry) => ({
                            ...entry,
                            path: join(p, entry.name),
                        }));
                    }

                    return page;
                },
            },
        };
    });
    t.mock.method(computerEnv, "canonicalPath", async (p: string, ctx: typeof context) => {
        const real = await canonical(join(fakeComputerRoot, p), ctx);

        return real.ok ? { ok: true as const, value: p } : real;
    });
    t.mock.method(
        computerEnv,
        "openBinaryReader",
        (p: string, options: Parameters<typeof openBinary>[1], ctx: typeof context) =>
            openBinary(join(fakeComputerRoot, p), options, ctx),
    );
    t.mock.method(computerEnv, "fileInfo", (p: string, ctx: typeof context) =>
        fileInfo(join(fakeComputerRoot, p), ctx),
    );

    t.mock.method(
        app.computer,
        "withRunningEnvironment",
        async <T>(
            _cwd: string,
            _ctx: typeof context,
            fn: (env: typeof computerEnv) => Promise<T>,
        ) => fn(computerEnv),
    );
    const compRes = await request(Number(computerBot.id));
    const compJson = (await compRes.json()) as {
        catalogueUnavailable: boolean;
        available: { name: string; category: string }[];
    };

    assert.equal(compRes.status, 200);
    assert.equal(compJson.catalogueUnavailable, false);
    assert.equal(
        compJson.available.find((item) => item.name === "comp-shared")?.category,
        "shared",
    );
    void write;
});

test("GET /api/bots/:id/tools includes instructions for file-backed and non-file bots", async (t) => {
    const { app, write } = await fixture(t);
    const fileBotId = Number(await write("warm-tools-instr", "[]"));
    const nonFileBot = await app.bots.create(owner(app), {
        name: "warm-nonfile-instr",
        role: "Direct bot",
        kind: "host",
        folder: work,
        instructions: "Direct bot instructions.",
    });
    const listen = { host: "127.0.0.1", port: 0 };
    const server = createServer(createHandler({ app, listen, localOwner: false, restart() {} }));

    await new Promise<void>((resolve) => server.listen(0, listen.host, resolve));
    t.after(() => {
        server.closeAllConnections();
        server.close();
    });
    const base = `http://${listen.host}:${(server.address() as { port: number }).port}`;

    const getTools = async (id: number) => {
        const res = await fetch(`${base}/api/bots/${id}/tools`, {
            headers: { authorization: `Bearer ${app.config.ownerToken}`, "X-Pocket": "1" },
        });

        assert.equal(res.status, 200);

        return (await res.json()) as { instructions: string };
    };

    assert.equal((await getTools(fileBotId)).instructions, "Original profile instructions.");
    assert.equal((await getTools(Number(nonFileBot.id))).instructions, "Direct bot instructions.");
});

/** Preloads whose files take `delay` to open (the last listed first, unless told), each open and close counted. */
function slowPreloads(
    sizes: Record<string, number>,
    delay = (index: number, count: number) => 5 * (count - index),
    onRead = () => {},
) {
    const names = Object.keys(sizes);
    const candidates = names.map((name) => fileSkill(name, sizes[name]!));
    const env = new NodeExecutionEnv({ cwd: work });
    const open = env.openBinaryReader.bind(env);
    const seen = { opened: 0, live: 0, closed: 0, most: 0, longest: 0 };

    env.openBinaryReader = async (path, options, ctx) => {
        seen.opened++;
        seen.most = Math.max(seen.most, ++seen.live);
        await sleep(delay(names.indexOf(basename(dirname(path))), names.length));

        const result = await open(path, options, ctx);

        if (result.ok) {
            const { read, close } = result.value;

            result.value.read = (offset, length, context) => {
                seen.longest = Math.max(seen.longest, length);
                onRead();

                return read.call(result.value, offset, length, context);
            };

            result.value.close = async (context) => {
                await close.call(result.value, context);
                seen.closed++;
                seen.live--;
            };
        } else {
            seen.live--;
        }

        return result;
    };

    return {
        seen,
        inspect: (ctx = context) => inspectPreloadSkills(env, names, candidates, undefined, ctx),
    };
}

const eight = Object.fromEntries([..."abcdefgh"].map((name) => [name, 100]));

test("preloads are read four at a time, and judged in the order they are listed", async () => {
    const max = limitRow("skillPreloadBytes").default;
    const { seen, inspect } = slowPreloads({
        first: max / 2,
        broken: 100,
        // Fits the whole budget it was read with, not what `first` leaves.
        over: max / 2 + 1,
        disabled: 100,
        rest: max / 2,
        none: 100,
    });

    rmSync(join(root, "preload-budget", "broken"), { recursive: true });
    const check = await inspect();
    const over = `Exceeds ${max / 1024} KiB preload budget`;

    assert.deepEqual(check.entries, [
        { name: "first", ok: true, bytes: max / 2 },
        { name: "broken", ok: false, reason: "Unreadable or invalid SKILL.md" },
        { name: "over", ok: false, reason: over },
        { name: "disabled", ok: false, reason: "Disabled for model invocation" },
        { name: "rest", ok: true, bytes: max / 2 },
        { name: "none", ok: false, reason: over },
    ]);
    assert.equal(check.totalBytes, max);
    // Not the missing one, nor the disabled one.
    assert.deepEqual([seen.opened, seen.live, seen.closed], [4, 0, 4]);
    assert.equal(seen.longest, max + 1);

    const many = slowPreloads(eight);

    assert.equal((await many.inspect()).ok, true);
    assert.deepEqual([many.seen.most, many.seen.closed], [4, 8]);
});

test("a stopped preload throws once every file it opened is closed, and opens no more", async () => {
    const stop = new AbortController();
    // The first one stops while the other three are still opening.
    const delay = (index: number) => 1 + 20 * index;
    const { seen, inspect } = slowPreloads(eight, delay, () => stop.abort());

    await assert.rejects(inspect(withAbortSignal(stop.signal, context)), { name: "AbortError" });
    assert.deepEqual([seen.opened, seen.live, seen.closed], [4, 0, 1]);
});
