// Pi's prompt templates as slash commands: where they load from, how arguments fill them, and sending one.
import {
    type App,
    cleanUp,
    context,
    newSession,
    openApp,
    owner,
    scriptedModel,
    root,
    say,
    work,
} from "../../../helpers.ts";
import { contextFolderWithoutGit } from "../../../context-folder.ts";
import assert from "node:assert/strict";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { createHandler } from "../../../../src/server/http.ts";
import type { ConversationId, PromptInput } from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import type { NadiHost } from "../../../../src/server/extension-runtime/host.ts";
import createPrompt from "../../../../src/server/extensions/prompt.ts";

let app: App;
let prompt = "";

before(async () => {
    mkdirSync(join(process.env.PI_CODING_AGENT_DIR!, "prompts"), { recursive: true });
    writeFileSync(
        join(process.env.PI_CODING_AGENT_DIR!, "prompts", "fix.md"),
        "---\ndescription: Fix an issue\n---\nFix issue $1. Keep the change small.",
    );
    mkdirSync(join(work, ".pi", "prompts"), { recursive: true });
    writeFileSync(join(work, ".pi", "prompts", "tidy.md"), "Tidy up $@");
    writeFileSync(join(process.env.PI_CODING_AGENT_DIR!, "AGENTS.md"), "pi-global-marker");
    app = await openApp(
        scriptedModel((request) => {
            prompt = JSON.stringify(request);

            return fauxAssistantMessage([fauxText("ok")]);
        }),
    );
});

after(async () => {
    await app?.close();
    cleanUp();
});

test("a session offers its folder's templates, and sending one sends it filled in", async () => {
    const id = await newSession(app);

    assert.deepEqual(
        app.promptTemplates(id).map((template) => template.name),
        ["fix", "tidy"],
    );
    const { submissionId } = await app.commands.submit(id, owner(app), {
        text: "/fix 42",
        requestId: "t1",
    });

    await (await app.harness.submission(submissionId, context))!.wait(context);
    const page = await (await app.harness.conversation(id, context))!.entries(
        {},
        10,
        undefined,
        context,
    );
    const sent = page.items.find((entry) => entry.kind === "pi.user");

    assert.match(JSON.stringify(sent?.model), /Fix issue 42\. Keep the change small\./);
});

for (const boundary of ["git-directory", "git-file", "workspace", "none"] as const) {
    test(`Host prompt uses only project context at ${boundary}`, async (t) => {
        // The workspace case also opens the same folder without a bot workspace.
        const needsNoGit = boundary === "none" || boundary === "workspace";
        const parent = needsNoGit ? contextFolderWithoutGit() : join(root, `context-${boundary}`);

        if (needsNoGit) {
            t.after(() => rmSync(parent, { recursive: true, force: true }));
        }

        const workspace = join(parent, "workspace");
        const project = join(workspace, "project");
        const cwd = join(project, "child");

        mkdirSync(cwd, { recursive: true });
        writeFileSync(join(parent, "AGENTS.md"), "parent-marker");
        writeFileSync(join(workspace, "AGENTS.md"), "workspace-marker");
        writeFileSync(join(project, "AGENTS.md"), "project-marker");
        writeFileSync(join(cwd, "AGENTS.md"), "child-marker");

        if (boundary === "git-directory") {
            mkdirSync(join(project, ".git"));
        } else if (boundary === "git-file") {
            writeFileSync(join(project, ".git"), "gitdir: worktree");
        }

        let id;

        if (boundary === "workspace") {
            ({ id } = await app.bots.create(owner(app), {
                name: "Context Bot",
                kind: "host",
                folder: workspace,
            }));
            await app.bots.update(owner(app), id, { workspacePath: workspace });
            await app.commands.configure(id, owner(app), {
                cwd,
                model: { provider: "faux", modelId: "faux-1" },
            });
        } else {
            id = await newSession(app, cwd);
        }

        await say(app, id, "Check project context");
        assert.match(prompt, /child-marker/);
        assert.doesNotMatch(prompt, /parent-marker|pi-global-marker/);
        assert.equal(prompt.includes("workspace-marker"), boundary === "workspace");
        assert.equal(prompt.includes("project-marker"), boundary !== "none");

        if (boundary === "workspace") {
            assert.match(
                prompt,
                /local venv, uv run --with <package>, or npm install in the project/,
            );
            assert.match(
                prompt,
                /Before saying Nadi cannot do something, check your available tools and help; never invent UI controls\./,
            );
            assert.doesNotMatch(prompt, /noid-app-publishing/);
            await say(app, await newSession(app, cwd), "Same directory, no bot workspace");
            assert.match(prompt, /child-marker/);
            assert.doesNotMatch(prompt, /workspace-marker|project-marker/);
        }
    });
}

test("the owner can inspect current prompt sources; other callers cannot", async (t) => {
    const cwd = join(work, "sources");

    mkdirSync(cwd);
    mkdirSync(join(work, ".git"));
    writeFileSync(join(work, "AGENTS.md"), "repo root");
    writeFileSync(join(cwd, "AGENTS.override.md"), "project override");
    t.after(() => rmSync(join(work, ".git"), { recursive: true }));
    const id = await newSession(app, cwd);
    const guest = app.config.addUser("Prompt guest", "guest", [String(id)]);
    const server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );

    t.after(() => {
        server.closeAllConnections();
        server.close();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };
    const get = (session: number, token?: string) =>
        fetch(`http://127.0.0.1:${port}/api/sessions/${session}/prompt-sources`, {
            headers: token === undefined ? {} : { authorization: `Bearer ${token}` },
        });
    const result = await get(Number(id), app.config.ownerToken);

    assert.equal(result.status, 200);
    assert.equal(result.headers.get("cache-control"), "no-store");
    assert.deepEqual(await result.json(), {
        bot: null,
        placement: "host",
        cwd,
        stopRoot: work,
        contextFiles: [join(work, "AGENTS.md"), join(cwd, "AGENTS.override.md")],
        skillCount: app.skills(cwd).filter((skill) => !skill.disableModelInvocation).length,
        agentDirContextIgnored: true,
    });
    assert.equal((await get(Number(id), guest.token)).status, 403);
    assert.equal((await get(Number(id))).status, 401);
    assert.equal((await get(99999, app.config.ownerToken)).status, 404);

    const remoteCwd = "/home/nadi/bots/prompt-check";
    const stopped = await newSession(app, remoteCwd);

    t.mock.method(app.computer, "withRunningEnvironment", async (folder: string) => {
        assert.equal(folder, remoteCwd);

        return undefined;
    });
    const wakingEnv = t.mock.method(app.computer, "env", () => assert.fail("wake-capable env"));

    assert.equal((await get(Number(stopped), app.config.ownerToken)).status, 503);
    assert.equal(wakingEnv.mock.callCount(), 0);
});

test("the Pi agent directory is still ordinary project context when it is cwd", async () => {
    await say(app, await newSession(app, process.env.PI_CODING_AGENT_DIR!), "Use this directory");
    assert.match(prompt, /pi-global-marker/);
});

test("a looping Host context symlink does not hide the next valid context file", async () => {
    const cwd = join(work, "context-loop");
    const loop = join(cwd, "AGENTS.override.md");

    mkdirSync(cwd);
    symlinkSync(loop, loop);
    writeFileSync(join(cwd, "AGENTS.md"), "fallback-context-marker");
    await say(app, await newSession(app, cwd), "Check context fallback");
    assert.match(prompt, /fallback-context-marker/);
});

test("eval prompt uses the trial identity and its own copy of project context", async (t) => {
    const forbidden = t.mock.fn(() => assert.fail("live prompt resource consulted"));
    let runtime: { today: string; zone: string; sharedPromptCache: boolean } | undefined;
    const extension = createPrompt({
        trialRuntime: () => runtime,
        sharedPromptCache: () => (runtime ? forbidden() : false),
        cwdOf: () => "eval://prompt/1",
        onHost: () => false,
        trialBotContext: () => ({ name: "Trial Botanist", role: "Study trees" }),
        botOf: forbidden,
        isLinkedSession: forbidden,
        computerResources: forbidden,
        computerSharedFolder: forbidden,
        promptWorkspace: forbidden,
        promptHome: forbidden,
        skills: forbidden,
        skillFolders: forbidden,
        selectedSkills: forbidden,
        setPreloadedSkills: forbidden,
        essentialsSummary: forbidden,
    } as unknown as NadiHost);
    const cwd = "/home/nadi/work";
    const input = (id: number, text: string) =>
        ({
            conversationId: id as ConversationId,
            agent: { sections: [], tools: [{ name: "bash" }], callable: [] },
            env: {
                cwd,
                id: "same-env-id",
                canonicalPath: async () => ({ ok: true, value: cwd }),
                fileInfo: async (path: string) => ({
                    ok: true,
                    value: path === `${cwd}/AGENTS.md` ? { kind: "file" } : undefined,
                }),
                readTextFile: async () => ({ ok: true, value: text }),
            } as unknown as ExecutionEnv,
        }) as unknown as PromptInput;
    const render = (key: string, value: PromptInput) =>
        extension.sections!.find((item) => item.key === key)!.render(value, context);
    const first = input(101, "workspace one");
    const second = input(102, "workspace two");

    assert.match((await render("preamble", first))!, /Trial Botanist.*Study trees/);
    assert.match((await render("project_context", first))!, /workspace one/);
    assert.equal(await render("skills", first), undefined);
    assert.equal(await render("warm_trunk", first), undefined);
    assert.match((await render("project_context", second))!, /workspace two/);
    runtime = { today: "2031-02-03", zone: "Asia/Tokyo", sharedPromptCache: true };
    const dated = input(103, "dated");

    Object.assign(dated.agent, { sections: [{ key: "guidelines" }] });
    assert.match(
        (await render("environment", dated))!,
        /Today: 2031-02-03\nTime zone: Asia\/Tokyo/,
    );
    const workplace = (await render("workplace", dated))!;

    assert.match(workplace, /Your home there is \/home\/nadi/);
    assert.match(
        workplace,
        /For owner-requested app publishing on Computer, read noid-app-publishing first\. Never run Docker, edit Caddy, publish Host ports, or join a network\./,
    );
    assert.equal(forbidden.mock.callCount(), 0);
});

test("a split prompt waits for the shared folder once, in the section that names it", async () => {
    let waits = 0;
    const cwd = "/home/nadi/bots/fern";
    const { sections } = createPrompt({
        sharedPromptCache: () => true,
        cwdOf: () => cwd,
        onHost: () => false,
        botOf: () => ({ name: "Fern", role: "Study trees" }),
        computerSharedFolder: async () => (waits++, "/shared/fixture"),
    } as unknown as NadiHost);
    const input = {
        conversationId: 1,
        agent: { sections: [{ key: "guidelines" }], model: { provider: "openai-codex" } },
        env: { cwd },
    } as unknown as PromptInput;
    const render = (key: string) => sections!.find((s) => s.key === key)!.render(input, context);

    assert.doesNotMatch((await render("preamble"))!, /shared/);
    assert.equal(waits, 0);
    assert.match((await render("workplace"))!, /\/shared\/fixture/);
    assert.equal(waits, 1);
});

for (const [target, cwd] of [
    ["host", "/fixture"],
    ["computer", "/home/nadi/fixture"],
]) {
    test(`Essentials projects only the usable ${target} environment, never an isolated Eval`, async () => {
        const envSection = createPrompt({
            cwdOf: () => cwd,
            onHost: () => target === "host",
            hasConversationEnv: (id: number) => id === 2,
            essentialsSummary: (_id: number, _cwd: string, place: string) =>
                `Runtime tools: ${place} fixture`,
        } as unknown as NadiHost).sections!.find(({ key }) => key === "environment")!;
        const render = (tools: string[], folder = cwd, id = 1) =>
            envSection.render(
                {
                    conversationId: id,
                    agent: { tools: tools.map((name) => ({ name })), callable: [{ name: "bash" }] },
                    env: { cwd: folder },
                } as unknown as PromptInput,
                context,
            );

        assert.ok((await render(["bash"]))?.includes(`Runtime tools: ${target} fixture\nToday:`));
        assert.doesNotMatch(
            (await render(["read"]))!,
            /Runtime tools/,
            "an unexposed callable does not grant bash",
        );
        assert.doesNotMatch((await render(["bash"], "/unavailable"))!, /Runtime tools/);
        assert.doesNotMatch(
            (await render(["bash"], cwd, 2))!,
            /Runtime tools/,
            "a leased Eval can have a normal-looking cwd and bash",
        );
    });
}
