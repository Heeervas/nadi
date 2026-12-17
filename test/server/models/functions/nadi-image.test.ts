import {
    cleanUp,
    context,
    lastText,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    until,
    type App,
} from "../../../helpers.ts";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync, symlinkSync, truncateSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import { type FauxResponseStep } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import type { ClientEntry } from "../../../../src/server/sessions/records/projection.ts";
import { createHandler } from "../../../../src/server/http.ts";
import { ownRequest } from "../../../../src/server/sessions/submissions/requests.ts";
import { NOTE_ENTRY } from "../../../../src/server/sessions/records/entry-format.ts";
import { seedTemplates } from "../../../../src/server/nadi/tools/tool-templates.ts";
import { startProfileSession } from "../../../../src/server/nadi/bots/coordination/profile-sessions.ts";

after(cleanUp);

const PNG = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAIAAAASFvFNAAAAEElEQVQI12P8zwAFTDAGAwATKQEDO7FpHgAAAABJRU5ErkJggg==",
    "base64",
);
const ATTACHED = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
    "base64",
);
const KEY = "fixture-provider-key";
const MODULE = "nadi-image.ts";

async function listen(t: TestContext, server: Server) {
    await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
    t.after(() => {
        server.closeAllConnections();
        server.close();
    });

    return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

function fakeModel(
    request: Parameters<Extract<FauxResponseStep, (...args: never[]) => unknown>>[0],
) {
    const { role, text } = lastText(request);
    const scripted = role === "user" && /\bIMAGE (\{[^\n]*\})/.exec(text)?.[1];

    if (role === "user" && text.startsWith("SCRIPT ")) {
        return fauxAssistantMessage([fauxToolCall("codemode", { code: text.slice(7) })], {
            stopReason: "toolUse",
        });
    }

    if (role === "user" && text.includes("START-IMAGE-WORKER")) {
        return fauxAssistantMessage(
            [
                fauxToolCall("team", {
                    action: "start",
                    mode: "quick",
                    name: "Artist",
                    message: 'IMAGE {"prompt":"worker image"}',
                }),
            ],
            { stopReason: "toolUse" },
        );
    }

    if (role === "user" && text.includes("GROUP-PAINT")) {
        return fauxAssistantMessage([fauxToolCall("image", { prompt: "group image" })], {
            stopReason: "toolUse",
        });
    }

    if (!scripted) {
        return fauxAssistantMessage("Done.");
    }

    const input = JSON.parse(scripted) as { prompt: string; sources?: string[] };

    if (input.sources?.[0] === "attachment") {
        input.sources = [/^- (.+) \(.*image\/png, /m.exec(text)?.[1] ?? "missing attachment"];
    }

    return fauxAssistantMessage([fauxToolCall("image", input)], { stopReason: "toolUse" });
}

async function providerFixture(t: TestContext) {
    const calls: {
        path?: string;
        key?: string;
        body: Record<string, unknown>;
        references: number[];
    }[] = [];
    const server = createServer(async (req, res) => {
        const request = new Response(req as unknown as BodyInit, {
            headers: { "content-type": req.headers["content-type"] ?? "" },
        });

        if (req.url === "/picture") {
            calls.push({ path: req.url, key: req.headers.authorization, body: {}, references: [] });
            res.end(ATTACHED);

            return;
        }

        const form = req.headers["content-type"]?.startsWith("multipart/")
            ? await request.formData()
            : undefined;
        const references = (form?.getAll("image[]") ?? []).map((part) =>
            part instanceof File ? part.size : -1,
        );

        form?.delete("image[]");
        const body = form
            ? Object.fromEntries(form)
            : ((await request.json()) as Record<string, unknown>);

        calls.push({
            path: req.url,
            key: req.headers.authorization,
            body,
            references,
        });

        if (req.url === "/api/v1/chat/completions") {
            res.end(
                JSON.stringify({
                    choices: [
                        {
                            error: {
                                code: "bad_model",
                                message: `Choose another model (${req.headers.authorization?.slice(7)})`,
                            },
                        },
                    ],
                }),
            );
        } else if (body.prompt === "provider failure") {
            res.writeHead(422).end(
                JSON.stringify({
                    error: { code: "bad_model", message: `Choose another model (${KEY})` },
                }),
            );
        } else if (body.prompt === "image URL") {
            res.end(JSON.stringify({ data: [{ url: `http://${req.headers.host}/picture` }] }));
        } else {
            res.end(JSON.stringify({ data: [{ b64_json: PNG.toString("base64") }] }));
        }
    });
    const url = await listen(t, server);

    return { url, calls };
}

async function fixture(t: TestContext) {
    const { url, calls } = await providerFixture(t);
    const model = scriptedModel(fakeModel);
    const data = join(root, crypto.randomUUID());
    let clockOffset = 0;
    const open = () =>
        openApp(model, data, () => Date.now() + clockOffset, {
            configureModels(models) {
                models.registerProvider("fixture", {
                    baseUrl: `${url}/api/v1/`,
                    api: "openai-completions",
                    apiKey: KEY,
                    models: [
                        {
                            id: "chat-only",
                            name: "Chat only",
                            input: ["text"],
                            reasoning: false,
                            contextWindow: 16_384,
                            maxTokens: 4_096,
                            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                        },
                        {
                            type: "image",
                            id: "fixture-image",
                            name: "Fixture image",
                            api: "openai-images",
                            input: ["text", "image"],
                            output: ["image"],
                            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                        },
                    ],
                });
            },
        });
    let app = await open();

    await app.setFunctionModel(owner(app), "imageModel", "fixture/fixture-image");
    app.config.lastModel = { provider: "faux", modelId: "faux-1", thinkingLevel: "off" };
    t.after(async () => app.close());

    return {
        get app() {
            return app;
        },
        calls,
        url,
        async reopen(advanceMs = 0) {
            await app.close();
            clockOffset += advanceMs;
            app = await open();
        },
    };
}

async function bot(app: App, kind: "host" | "computer" = "host") {
    const folder = join(root, crypto.randomUUID());

    mkdirSync(folder);
    const { id } = await app.bots.create(owner(app), {
        name: `Painter ${crypto.randomUUID().slice(0, 8)}`,
        kind,
        folder,
    });

    return { id, folder };
}

const images = async (app: App, id: ConversationId) =>
    (await app.transcripts.allEntries(id, false)).filter(
        (entry) => entry.kind === "generatedImage",
    );
const results = async (app: App, id: ConversationId) =>
    (await app.transcripts.allEntries(id, false)).filter(
        (entry): entry is Extract<ClientEntry, { kind: "toolResult" }> =>
            entry.kind === "toolResult" && entry.name === "image",
    );
const offered = async (app: App, id: ConversationId) =>
    (await (await app.conversation(id)).agent(context)).tools.some(({ name }) => name === "image");
const ask = (app: App, id: ConversationId, prompt: string, ...sources: string[]) =>
    say(app, id, `IMAGE ${JSON.stringify({ prompt, sources })}`);

async function imageGrant(app: App, id: ConversationId) {
    await app.toolPolicies.save(owner(app), id, { tools: ["image", "team"] });
}

async function checkImageEndpoint(
    t: TestContext,
    app: App,
    id: ConversationId,
    ungranted: ConversationId,
    entryId: number,
) {
    const base = await listen(
        t,
        createServer(
            createHandler({
                app,
                listen: { host: "127.0.0.1", port: 0 },
                localOwner: false,
                restart() {},
            }),
        ),
    );
    const fetchEntry = (chat: ConversationId) =>
        fetch(`${base}/api/c/${chat}/image/${entryId}/0`, {
            headers: { authorization: `Bearer ${app.config.ownerToken}` },
        });
    const served = await fetchEntry(id);

    assert.equal(served.headers.get("content-type"), "image/png");
    assert.deepEqual(Buffer.from(await served.arrayBuffer()), PNG);
    assert.equal((await fetchEntry(ungranted)).status, 404);
}

test("Everything installed grants image, but switching the image model Off hides it", async (t) => {
    const { app } = await fixture(t);
    const { id } = await bot(app);

    await seedTemplates(app);

    for (const recipe of ["full", "dev", "assistant", "dev-review", "research", "limited"]) {
        const { template } = await app.toolPolicies.view(owner(app), id, undefined, {
            id: recipe,
            mode: null,
        });

        assert.ok(template && "patch" in template && Array.isArray(template.patch?.tools));
        assert.equal(
            template.patch.tools.includes("image"),
            ["full", "dev", "assistant"].includes(recipe),
            recipe,
        );
    }

    assert.equal(await offered(app, id), false, "default working tools omit image");
    const { template } = await app.toolPolicies.view(owner(app), id, undefined, {
        id: "full",
        mode: null,
    });

    assert.ok(template && "patch" in template && template.patch);
    await app.toolPolicies.save(owner(app), id, template.patch);
    assert.equal(await offered(app, id), true);
    await app.setFunctionModel(owner(app), "imageModel", null);
    assert.equal(await offered(app, id), false);
    await app.setFunctionModel(owner(app), "imageModel", "fixture/fixture-image");
    assert.equal(await offered(app, id), true, "Off did not erase the bot's grant");
});

test("the chosen bot generates, publishes, and edits its images after reopening", async (t) => {
    const trial = await fixture(t);
    const { app, calls } = trial;
    const { id, folder } = await bot(app);
    const { id: ungranted } = await bot(app);
    const { id: frozen } = await startProfileSession(app, owner(app), id, "before-grant", {
        origin: "delegation",
    });

    assert.equal(app.loader.enabled(MODULE), true);
    assert.equal(await offered(app, id), false, "installation alone isn't a grant");
    await imageGrant(app, id);
    assert.equal(await offered(app, id), true);
    assert.equal(await offered(app, ungranted), false);
    assert.equal(await offered(app, frozen), false);

    await ask(app, id, "a mountain at noon");
    const [image] = await images(app, id);

    assert.ok(image);
    assert.deepEqual(readFileSync(join(folder, image.file)), PNG);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], {
        path: "/api/v1/images/generations",
        key: `Bearer ${KEY}`,
        body: { model: "fixture-image", prompt: "a mountain at noon" },
        references: [],
    });
    await checkImageEndpoint(t, app, id, ungranted, image.id);

    await app.harness.commit(async (tx) => {
        for (let i = 0; i < 205; i++) {
            await tx.appendEntry(id, { kind: NOTE_ENTRY, data: { text: "history" } });
        }
    }, context);
    await say(app, id, "a later message");
    const forkPoint = (await app.transcripts.allEntries(id, false)).findLast(
        (entry) => entry.kind === "assistant",
    )!;

    await ask(app, id, "image URL");
    assert.equal(calls[2]?.key, undefined, "a download must not inherit credentials");
    assert.deepEqual(
        (await app.transcripts.entryImage(id, (await images(app, id))[1]!.id, 0))?.data,
        ATTACHED,
    );
    const fork = await app.commands.fork(id, owner(app), { entryId: forkPoint.id });

    await trial.reopen();
    await ask(trial.app, fork.id, "now at night", "last");
    const edit = calls[3];

    assert.equal(edit?.path, "/api/v1/images/edits");
    assert.equal(edit?.key, `Bearer ${KEY}`);
    const { image: source, ...fields } = edit!.body;

    assert.deepEqual(fields, { model: "fixture-image", prompt: "now at night" });
    assert.ok(source instanceof File);
    assert.deepEqual(Buffer.from(await source.arrayBuffer()), PNG);
    const photo = `image-${crypto.randomUUID()}.png`;
    const photoBytes = 4 * 1024 * 1024;
    const path = join(folder, photo);

    // Reuse a sparse fixture: check the actual multipart sizes without making 16 extra in-memory copies.
    writeFileSync(path, ATTACHED);
    truncateSync(path, photoBytes);
    await ask(
        trial.app,
        id,
        "edit full-size references",
        ...Array.from({ length: 16 }, () => photo),
    );
    assert.deepEqual(
        calls[4]?.references,
        Array.from({ length: 16 }, () => photoBytes),
    );

    await ask(trial.app, id, "too many", ...Array.from({ length: 17 }, () => "last"));
    assert.equal(calls.length, 5);
    assert.equal((await results(trial.app, id)).at(-1)?.isError, true);
});

test("a Computer bot edits its own chat attachment but cannot borrow another chat's upload", async (t) => {
    const { app, calls } = await fixture(t);
    const { id, folder } = await bot(app, "computer");

    assert.equal(app.onHost(id), false);
    const logical = app.cwdOf(id);
    const env = new NodeExecutionEnv({ cwd: folder });
    const mapPath = (path: string) =>
        path.startsWith(`${logical}/`) ? join(folder, path.slice(logical.length + 1)) : path;
    const createDir = env.createDir.bind(env);
    const writeFile = env.writeFile.bind(env);

    t.mock.method(env, "createDir", (...[path, opts, ctx]: Parameters<typeof createDir>) =>
        createDir(mapPath(path), opts, ctx),
    );
    t.mock.method(env, "writeFile", (...[path, bytes, ctx]: Parameters<typeof writeFile>) =>
        writeFile(mapPath(path), bytes, ctx),
    );
    t.mock.method(app.computer, "env", () => env);

    await app.setExtensionEnabled(owner(app), MODULE, true);
    await imageGrant(app, id);
    const { id: other } = await bot(app);
    const outside = join(app.workspace.uploadDirectory(other), "other-shot.png");
    const path = join(app.workspace.uploadDirectory(id), "input-shot.png");

    writeFileSync(outside, ATTACHED);
    writeFileSync(path, ATTACHED);

    await ask(app, id, "use wrong chat's file", outside);
    assert.equal(calls.length, 0);
    assert.match((await results(app, id)).at(-1)!.text, /attached to this chat/);
    await say(
        app,
        id,
        'IMAGE {"prompt":"make it a portrait","sources":["attachment"],"shape":"portrait","quality":"high"}',
        [{ path, name: "shot.png", mime: "image/png", size: ATTACHED.length }],
    );
    const [call] = calls;

    assert.equal(calls.length, 1);
    assert.equal(call?.path, "/api/v1/images/edits");
    assert.equal(call?.body.size, "1024x1536");
    assert.equal(call?.body.quality, "high");
    const source = call!.body.image;

    assert.ok(source instanceof File);
    assert.deepEqual(Buffer.from(await source.arrayBuffer()), ATTACHED);
    const [image] = await images(app, id);

    assert.ok(image);
    assert.deepEqual(readFileSync(join(folder, image.file)), PNG);
    assert.deepEqual((await app.transcripts.entryImage(id, image.id, 0))?.data, PNG);

    // Replacing a published file with a link must not make its transcript URL disclose other bytes.
    const output = join(folder, image.file);
    const alternate = join(folder, "unpublished.png");

    writeFileSync(output, ATTACHED);
    assert.equal(await app.transcripts.entryImage(id, image.id, 0), undefined);
    writeFileSync(alternate, PNG);
    const link = join(folder, "image-12345678-4321-4321-4321-123456789abc.png");

    symlinkSync(alternate, link);
    await ask(app, id, "use link", link.split("/").at(-1)!);
    assert.equal(calls.length, 1);
});

test("a guest cannot spend, but an owner routine and subagent can", async (t) => {
    const trial = await fixture(t);
    const { app, calls } = trial;
    const { id } = await bot(app);

    await app.setExtensionEnabled(owner(app), MODULE, true);
    await imageGrant(app, id);
    const guest = app.config.addUser("Guest", "guest", [String(id)]).user;
    // Bot anchors aren't shareable through HTTP; exercise a guest input already admitted to a granted bot.
    const room = await app.conversation(id);
    const submitted = await room.submit(
        {
            type: "input",
            content: 'IMAGE {"prompt":"guest image"}',
            requestId: ownRequest(guest.id, "guest-image"),
        },
        context,
    );

    await submitted.wait(context);
    assert.equal(calls.length, 0);
    await app.commands.schedule(id, owner(app), {
        when: 'in 1m IMAGE {"prompt":"routine image"}',
        zone: "UTC",
    });
    await trial.reopen(120_000);
    await until(() => calls[0]?.body.prompt === "routine image", "routine image");
    const { id: parent } = await bot(trial.app);

    await imageGrant(trial.app, parent);
    await say(trial.app, parent, "START-IMAGE-WORKER");
    await until(() => calls.some(({ body }) => body.prompt === "worker image"), "worker image");
});

test("an owner Group shows the granted bot's published image", async (t) => {
    const { app, calls } = await fixture(t);
    const { id } = await bot(app);
    const other = await bot(app);
    const botId = (id: ConversationId) => app.sessionMeta(id)!.bot!.id;

    await app.setExtensionEnabled(owner(app), MODULE, true);
    await imageGrant(app, id);
    const group = await app.groups.create(owner(app), {
        name: "Artists",
        members: [botId(id), botId(other.id)],
    });

    await app.groups.send(owner(app), group.id, {
        text: `@${app.sessionMeta(id)!.bot!.name} GROUP-PAINT`,
        targets: [botId(id)],
    });
    await until(
        async () =>
            (await app.groups.get(owner(app), group.id)).messages.some(
                ({ activity }) => activity?.images?.length,
            ),
        "group image",
    );
    assert.deepEqual(
        calls.map(({ body }) => body.prompt),
        ["group image"],
    );
});

for (const revoke of ["grant", "extension"]) {
    test(`revoking the ${revoke} during provider preparation prevents dispatch`, async (t) => {
        const { app, calls } = await fixture(t);
        const { id } = await bot(app);

        await app.setExtensionEnabled(owner(app), MODULE, true);
        await imageGrant(app, id);
        let chat = id;

        if (revoke === "grant") {
            ({ id: chat } = await startProfileSession(app, owner(app), id, "before-revocation", {
                origin: "delegation",
            }));
        }

        const preparing = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const getAuth = app.models.getAuth.bind(app.models);

        t.mock.method(app.models, "getAuth", async (model: Parameters<typeof getAuth>[0]) => {
            if (typeof model !== "string" && model.type === "image") {
                preparing.resolve();
                await release.promise;
            }

            return getAuth(model);
        });
        const running = ask(app, chat, "before revocation");

        await preparing.promise;

        try {
            if (revoke === "grant") {
                await app.toolPolicies.save(owner(app), id, { tools: [] });
            } else {
                await app.setExtensionEnabled(owner(app), MODULE, false);
            }
        } finally {
            release.resolve();
        }

        await running;
        assert.equal(calls.length, 0);
        assert.equal((await results(app, chat)).at(-1)?.isError, true);
    });
}

test("provider errors retain their code and message without the key", async (t) => {
    const { app, calls } = await fixture(t);
    const { id } = await bot(app);

    await app.setExtensionEnabled(owner(app), MODULE, true);
    await imageGrant(app, id);
    await ask(app, id, "provider failure");
    const result = (await results(app, id)).at(-1)!;

    assert.equal(result.isError, true);
    assert.match(result.text ?? "", /HTTP 422.*bad_model.*Choose another model.*redacted/);
    assert.ok(!result.text.includes(KEY));
    assert.equal(calls.length, 1);
});

test("OpenRouter's nested HTTP 200 error cannot expose the outbound key in the transcript", async (t) => {
    const { app, calls, url } = await fixture(t);

    app.models.registerProvider("openrouter", {
        baseUrl: `${url}/api/v1`,
        apiKey: "fixture-configured-key",
        headers: { authorization: `Bearer ${KEY}` },
    });
    const model = app.models
        .getModelsOfType("image", "openrouter")
        .find(({ api }) => api === "openrouter-chat-images");

    assert.ok(model);
    assert.equal(model.baseUrl, `${url}/api/v1`);
    const { id } = await bot(app);

    await app.setFunctionModel(owner(app), "imageModel", `openrouter/${model.id}`);
    await app.setExtensionEnabled(owner(app), MODULE, true);
    await imageGrant(app, id);
    await ask(app, id, "provider failure");
    const result = (await results(app, id)).at(-1)!;

    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.key, `Bearer ${KEY}`);
    assert.equal(result.isError, true);
    assert.doesNotMatch(result.text, /fixture-provider-key/);
    assert.match(result.text, /bad_model.*Choose another model.*\[redacted\]/);
});

test("a nested Codemode call publishes to the same chat without exposing image directly", async (t) => {
    const { app, calls } = await fixture(t);
    const { id } = await bot(app);

    await app.setExtensionEnabled(owner(app), MODULE, true);
    await app.toolPolicies.save(owner(app), id, {
        tools: ["codemode", "image"],
        codemodeTools: ["image"],
    });
    assert.equal(await offered(app, id), false);
    await say(app, id, 'SCRIPT return await tools.image({ prompt: "a drawing from Codemode" });');
    assert.equal(calls.length, 1);
    assert.equal((await images(app, id)).length, 1);
});
