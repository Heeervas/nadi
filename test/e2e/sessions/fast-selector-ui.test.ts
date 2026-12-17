import {
    type App,
    context,
    lastText,
    newSession,
    owner,
    say,
    scriptedModel,
    showSessions,
    until,
    work,
} from "../../helpers.ts";
import { setTimeout as delay } from "node:timers/promises";
import { readFileSync } from "node:fs";
import { MOUSE, openBotSheetOnceListed, real, uiFixture } from "../../ui.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import {
    createAssistantMessageEventStream,
    createProvider,
    type Context,
    type Model,
    type SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { VIEWPORTS } from "../../../src/server/browser/viewport.ts";
import { RequestSpeedDoc, SubagentsDoc } from "../../../src/server/storage/docs.ts";

const sol = { provider: "recording", modelId: "codex/gpt-6.2-sol" };
const requests: string[] = [];
const payloads: { text: string; tier: unknown; modelId: string; thinking: unknown }[] = [];
const faux = scriptedModel();

function record(model: Model<"openai-responses">, input: Context, options?: SimpleStreamOptions) {
    const { text } = lastText(input);
    const spawn = text === "Spawn a Fast disposable subagent";

    requests.push(text);
    const stream = createAssistantMessageEventStream();
    const message = spawn
        ? fauxAssistantMessage(
              [
                  fauxToolCall("team", {
                      action: "start",
                      mode: "quick",
                      name: "fast-probe",
                      message: "Disposable worker script",
                      speed: "fast",
                  }),
              ],
              { stopReason: "toolUse" },
          )
        : fauxAssistantMessage("Scripted worker reply");

    const raw: Record<string, unknown> = {
        model: model.id,
        input: [{ role: "user", content: text }],
    };

    void Promise.resolve(options?.onPayload?.(raw, model)).then((shaped) => {
        payloads.push({
            text,
            modelId: model.id,
            thinking: options?.reasoning,
            tier: ((shaped ?? raw) as typeof raw).service_tier,
        });
        stream.push({ type: "done", reason: spawn ? "toolUse" : "stop", message });
        stream.end(message);
    });

    return stream;
}

const ui = uiFixture({
    args: MOUSE,
    model: faux,
    open: {
        configureModels: (models) =>
            models.registerNativeProvider(
                createProvider({
                    id: sol.provider,
                    name: "Recording only",
                    auth: {
                        apiKey: { name: "Recording only", resolve: async () => ({ auth: {} }) },
                    },
                    models: [sol.modelId, "not-fast"].map((id) => ({
                        ...faux.getModel("faux-1")!,
                        id,
                        name: id === sol.modelId ? "Scripted Sol" : "Scripted Normal",
                        provider: sol.provider,
                        api: "openai-responses",
                        reasoning: id === sol.modelId,
                    })),
                    api: { "openai-responses": { stream: record, streamSimple: record } },
                }),
            ),
    },
});
const CHIP = ".model-chip";
const FAST = ".model-menu .model-fast";
const BADGE = `${CHIP} .model-fast-badge`;
const THINK = '.model-menu [data-part="thinking-pill"]';
const BOX = ".composer textarea";

async function solChat(app: App) {
    const id = await newSession(app);

    await app.commands.configure(id, owner(app), { model: sol, thinkingLevel: "high" });
    await ui.page.navigate(`${ui.base}/s/${id}`);
    assert.ok(await ui.page.waitFor({ selector: `${CHIP}[aria-label*="thinking high"]` }));

    return id;
}

async function command(text: string) {
    const { page } = ui;

    await page.evaluate(`document.querySelector('${BOX}').focus()`);
    await page.type(undefined, text);
    const send = ".composer .send-button:enabled";

    assert.ok(await page.waitFor({ selector: send }), `Send enabled for ${text}`);
    await page.evaluate(`document.querySelector('${send}').focus()`);
    await page.press("Space");
}

async function picker(kind = "chat") {
    await ui.page.click({ selector: CHIP });
    assert.ok(await ui.page.waitFor({ selector: FAST }), `Fast control visible in ${kind}`);
    // The app drops a second tap inside the layer transition (back.js).
    await delay(300);
}

async function waitForModelMenuToClose() {
    await until(
        () => ui.inPage<boolean>(`return JSON.stringify(!document.querySelector('.model-menu'))`),
        "model picker closed",
    );
}

async function expectBadge(on: boolean) {
    await until(
        () =>
            ui.inPage<boolean>(
                `return JSON.stringify(Boolean(document.querySelector('${BADGE}')) === ${on})`,
            ),
        `effective Fast badge ${on ? "shown" : "absent"}`,
    );
}

test(
    "Fast in a chat: 1c opens folded, shares state with /fast and never sends it to the model",
    real,
    async () => {
        const { app, page, inPage } = ui;

        await page.setViewport(VIEWPORTS.mobile);
        const id = await solChat(app);

        await page.evaluate(`(await import('/appearance/theme.js')).setPrefs({ theme: 'flexoki-light' });
        const fetchReal = window.fetch;
        window.patches = [];
        window.fetch = (input, init) => {
            if (String(input).endsWith('/configure')) window.patches.push(JSON.parse(init.body));
            return fetchReal(input, init);
        };`);
        await expectBadge(false);
        await picker();
        assert.ok(await page.waitFor({ selector: `${THINK}[aria-expanded="false"]` }));
        await page.click({ selector: THINK });
        assert.ok(await page.waitFor({ selector: ".model-menu .thinking-effort-panel" }));
        const expanded = await inPage<{
            sameRow: boolean;
            panelBelow: boolean;
            panelFullWidth: boolean;
        }>(`
            const pill = document.querySelector('${THINK}').getBoundingClientRect();
            const fast = document.querySelector('${FAST}').getBoundingClientRect();
            const panel = document.querySelector('.model-menu .thinking-effort-panel').getBoundingClientRect();
            return JSON.stringify({
                sameRow: Math.abs(pill.top - fast.top) < 8,
                panelBelow: panel.top >= fast.bottom,
                panelFullWidth: panel.width > pill.width,
            });
        `);

        assert.deepEqual(expanded, { sameRow: true, panelBelow: true, panelFullWidth: true });
        await page.click({ selector: FAST });
        assert.ok(await page.waitFor({ selector: `${FAST}[aria-pressed="true"]` }));
        await expectBadge(true);
        assert.equal((await app.agentState(id))?.thinkingLevel, "high");
        await page.click({
            selector: '.thinking-effort-panel [role="radio"][data-level="medium"]',
        });
        assert.ok(await page.waitFor({ selector: `${CHIP}[aria-label*="thinking medium"]` }));
        await expectBadge(true);
        await page.press("Escape"); // folds Thinking
        assert.ok(await page.waitFor({ selector: `${THINK}[aria-expanded="false"]` }));
        await page.press("Escape"); // closes model picker
        await until(
            () =>
                ui.inPage<boolean>("return JSON.stringify(!document.querySelector('.model-menu'))"),
            "picker closed",
        );
        await command("/fast off");
        await expectBadge(false);
        await command("/fast");
        await expectBadge(true);
        await command("/fast maybe");
        assert.ok(await page.waitFor({ text: "Use /fast, /fast on, or /fast off." }));
        assert.deepEqual(await inPage<unknown[]>("return JSON.stringify(window.patches)"), [
            { speed: "fast" },
            { thinkingLevel: "medium" },
            { speed: "normal" },
            { speed: "fast" },
        ]);
        assert.equal(requests.length, 0);
        assert.equal((await app.agentState(id))?.thinkingLevel, "medium");
        assert.equal((await app.agentState(id))?.model?.modelId, sol.modelId);
    },
);

test("Fast on unsupported non-reasoning models and failed saves", real, async () => {
    const { app, page, inPage } = ui;

    await page.setViewport(VIEWPORTS.mobile);
    const id = await solChat(app);

    await app.commands.configure(id, owner(app), { speed: "fast" });
    await expectBadge(true);
    await picker();
    await page.click({ selector: '.model-menu [role="option"][title^="recording/not-fast"]' });
    await expectBadge(false);
    await command("/fast on");
    assert.ok(await page.waitFor({ text: "This model does not support Fast." }));
    await delay(300); // The model change closes the layer at a tap.
    await picker();
    assert.ok(await page.waitFor({ selector: ".model-menu .model-fast-only" }));
    assert.ok(await page.waitFor({ text: "Fast is saved, but this model runs Normal" }));
    assert.ok(await page.waitFor({ selector: `${FAST}.on.dim[aria-pressed="true"]:enabled` }));
    const nonReasoningGap = await inPage<number>(`
            const fast = document.querySelector('${FAST}').getBoundingClientRect();
            const note = document.querySelector('.model-menu .model-fast-note').getBoundingClientRect();
            return JSON.stringify(note.top - fast.bottom);
        `);

    assert.ok(nonReasoningGap >= 4, `expected spacing above note, got ${nonReasoningGap}`);
    await page.press("Escape");
    await command("/fast off");
    await picker();
    assert.ok(
        await page.waitFor({
            selector: `${FAST}[aria-pressed="false"][aria-label^="Fast unavailable"]:disabled`,
        }),
    );
    assert.equal(
        await inPage<boolean>(
            "return JSON.stringify(Boolean(document.querySelector('.model-menu .model-fast-note')))",
        ),
        false,
    );
    await page.press("Escape");

    // A failed toggle reverts preview and reports an error toast even if the picker closes.
    await app.commands.configure(id, owner(app), { model: sol, thinkingLevel: "medium" });
    await picker();
    await page.evaluate(`
            const prevFetch = window.fetch;
            window.fetch = (input, init) => {
                if (String(input).endsWith('/configure')) {
                    window.fetch = prevFetch;
                    return Promise.resolve(new Response(JSON.stringify({ error: 'Fast save failed' }), {
                        status: 500,
                        headers: { 'content-type': 'application/json' },
                    }));
                }
                return prevFetch(input, init);
            };
        `);
    await page.click({ selector: FAST });
    await page.press("Escape");
    assert.ok(await page.waitFor({ text: "Fast save failed" }));
    await expectBadge(false);
});

test(
    "Opened linked and disposable workers have Fast independently of the global default",
    real,
    async () => {
        const { app, page, inPage } = ui;

        await page.setViewport(VIEWPORTS.desktop);
        const parent = await solChat(app);

        await say(app, parent, "Spawn a Fast disposable subagent");
        const spawned = await app.harness.snapshot(SubagentsDoc, parent, context);
        const disposable = spawned?.agents["fast-probe"]?.conversationId;

        assert.ok(disposable, "subagent tool spawned a disposable conversation");
        const worker = await app.linkedSessions.start(
            parent,
            { message: "Worker script", speed: "fast" },
            "fast-ui-worker",
        );

        await until(
            () => requests.some((text) => text.includes("Worker script")),
            `scripted worker turn ${worker.session}`,
        );

        for (const [id, kind] of [
            [worker.session, "session"],
            [disposable, "subagent"],
        ] as const) {
            await page.navigate(`${ui.base}/s/${id}`);
            await page.evaluate(
                `(await import('/appearance/theme.js')).setPrefs({ theme: 'violet' })`,
            );
            await expectBadge(true);
            assert.equal(
                await inPage<string>(`
                const { store } = await import('/sessions/stream/store.js');
                return JSON.stringify(store.state.view.conversation.kind);
            `),
                kind,
            );
            await picker(kind);
            await page.click({ selector: FAST });
            await expectBadge(false);
            await page.press("Escape");
            await command("/fast on");
            await expectBadge(true);
        }

        await page.evaluate(
            `(await import('/sessions/stream/store.js')).openSheet({ type: 'model', forDefault: true })`,
        );
        assert.ok(await page.waitFor({ selector: '.model-menu[aria-label="Default model"]' }));
        await page.click({ selector: '.model-menu [role="option"][title^="recording/codex/"]' });
        assert.ok(await page.waitFor({ selector: `${FAST}[aria-pressed=false]` }));
        await page.click({ selector: FAST });
        await until(() => app.config.defaultModel?.speed === "fast", "default Fast saved");
        await page.navigate(`${ui.base}/s/${parent}`);
        assert.ok(await page.waitFor({ selector: CHIP }));
        await expectBadge(false);
    },
);

test("Make default copies the requested speed, not later changes to the chat", real, async () => {
    const { app, page } = ui;

    await app.setDefaultModel(owner(app), { ...sol, thinkingLevel: "high", speed: "normal" });
    const id = await solChat(app);

    await command("/fast on");
    await expectBadge(true);
    assert.equal(app.config.defaultModel?.speed, "normal");
    await picker("session");
    const make = ".pop-menu-default-session button";

    assert.ok(await page.waitFor({ selector: make }));
    await page.click({ selector: make });
    await until(() => app.config.defaultModel?.speed === "fast", "copied speed");
    await page.press("Escape");
    await waitForModelMenuToClose();
    await command("/fast off");
    await expectBadge(false);
    assert.equal(app.config.defaultModel?.speed, "fast");
    assert.equal((await app.agentState(id))?.thinkingLevel, "high");
});

test(
    "Make default waits for confirmed Fast and Thinking and never promotes refused picks",
    real,
    async () => {
        const { app, page, inPage } = ui;

        await app.setDefaultModel(owner(app), { ...sol, thinkingLevel: "low", speed: "normal" });
        const id = await solChat(app);

        await picker();
        const make = ".pop-menu-default-session button";
        const medium = '.model-menu .thinking-effort-stop[data-level="medium"]';

        await page.click({ selector: THINK });
        await page.evaluate(`
        const real = window.fetch;
        window.writes = [];
        window.fetch = async (url, init) => {
            if (url === '/api/settings' && init?.method === 'POST') {
                window.writes.push(JSON.parse(init.body));
            }
            if (url === '/api/c/${id}/configure') {
                const accepted = await new Promise(resolve => { window.finishPick = resolve; });
                window.finishPick = null;
                if (!accepted) {
                    return Response.json({ error: 'Pick refused' }, { status: 409 });
                }
            }
            return real(url, init);
        };
    `);

        for (const accept of [false, true]) {
            for (const selector of [FAST, medium]) {
                await page.click({ selector });
                await until(
                    () => page.evaluate("typeof window.finishPick").then((v) => v === "function"),
                    "configure held",
                );
                assert.equal(
                    await inPage(
                        `const copy = document.querySelector('${make}');
                         copy.click();
                         return JSON.stringify(copy.disabled);`,
                    ),
                    true,
                );
                await page.evaluate(`window.finishPick(${accept})`);
                assert.ok(await page.waitFor({ selector: `${make}:enabled` }));

                if (!accept) {
                    assert.ok(await page.waitFor({ selector: ".model-menu [role=alert]" }));
                }

                assert.deepEqual(await inPage("return JSON.stringify(window.writes)"), []);
            }

            assert.ok(await page.waitFor({ selector: `${FAST}[aria-pressed=${accept}]` }));
            assert.ok(await page.waitFor({ selector: `${medium}[aria-checked=${accept}]` }));
        }

        await page.click({ selector: make });
        await until(() => app.config.defaultModel?.speed === "fast", "confirmed choices promoted");
        assert.deepEqual(app.config.defaultModel, {
            ...sol,
            speed: "fast",
            thinkingLevel: "medium",
        });
        const next = await app.commands.createInteractiveSession(owner(app), { cwd: work });

        await say(app, next.id, "After pending picks");
        assert.deepEqual(
            payloads.find((call) => call.text === "After pending picks"),
            {
                text: "After pending picks",
                modelId: sol.modelId,
                thinking: "medium",
                tier: "priority",
            },
        );
    },
);

test("Edit bot saves Normal separately from file choices; reset follows Fast", real, async () => {
    const { app, page } = ui;

    await app.setDefaultModel(owner(app), { ...sol, thinkingLevel: "high", speed: "fast" });
    const { id, file } = await app.bots.createWithFile(owner(app), {
        name: "Speed fixture",
        kind: "host",
        folder: work,
        role: "Checks defaults",
    });
    const before = readFileSync(file, "utf8");
    const source = app.sessionMeta(id)?.modelSource;
    const fast = ".bot-model-fields .model-fast";
    const save = ".bot-sheet-footer button.primary:enabled";

    const edit = async (pressed: boolean) => {
        await page.navigate(`${ui.base}/s/draft/${id}`);
        assert.ok(await page.waitFor({ selector: `${CHIP}[aria-label*="thinking high"]` }));
        await expectBadge(pressed);
        await openBotSheetOnceListed(page, Number(id));
        assert.ok(await page.waitFor({ selector: `${fast}[aria-pressed=${pressed}]:enabled` }));
    };

    await edit(true);
    await page.click({ selector: fast });
    assert.ok(await page.waitFor({ selector: save }));
    assert.equal(app.sessionMeta(id)?.bot?.defaultSpeed, undefined);
    await page.click({ selector: save });
    await until(() => app.sessionMeta(id)?.bot?.defaultSpeed === "normal", "saved explicit Normal");
    await edit(false);
    await page.click({ selector: ".bot-thinking-field .text-action" });
    assert.ok(await page.waitFor({ selector: save }));
    await page.click({ selector: save });
    await until(() => app.sessionMeta(id)?.bot?.defaultSpeed === undefined, "inherited again");
    await until(
        () =>
            page
                .evaluate("!document.querySelector('.bot-sheet')")
                .then((value) => value === "true"),
        "saved",
    );
    await expectBadge(true);
    assert.equal(readFileSync(file, "utf8"), before);
    assert.equal(app.sessionMeta(id)?.modelSource, source);
    await command("File inherits speed");
    await expectTier("File inherits speed", "priority");
    // Later draft fixtures deliberately omit speed; leave no owner override behind.
    await app.setDefaultModel(owner(app), null);
});

test(
    "resend editor keeps choices and retries a lost reply once in the same fork",
    real,
    async () => {
        const { app, page, inPage } = ui;

        await page.setViewport(VIEWPORTS.desktop);
        const id = await solChat(app);

        await say(app, id, "Source prompt");
        await app.commands.configure(id, owner(app), {
            speed: "fast",
            model: { provider: sol.provider, modelId: "not-fast" },
        });
        assert.ok(await page.waitFor({ selector: '[data-part="prompt"]' }));
        await page.click({ selector: '[data-part="prompt"]' });
        assert.ok(await page.waitFor({ text: "Edit and send again…" }));
        await delay(300);
        await page.click({ label: "Edit and send again…" });
        const editor = '[role="dialog"][aria-label="Edit and send again"]';
        const chip = `${editor} .model-chip[aria-label*="Scripted Sol"][aria-label*="thinking high"]`;
        const field = `${editor} textarea`;
        const send = `${editor} .primary:enabled`;

        assert.ok(await page.waitFor({ selector: chip, timeoutMs: 3000 }));
        assert.ok(await page.waitFor({ text: "Current Fast setting: Fast" }));
        await delay(300);
        await page.click({ selector: chip });
        assert.ok(await page.waitFor({ selector: 'input[aria-label="Filter models"]:focus' }));
        await page.press("Escape");
        assert.ok(await page.waitFor({ selector: `${chip}:focus` }));
        await delay(300);
        await page.click({ selector: `${editor} [data-part=thinking-pill]` });
        await page.click({ selector: `${editor} [data-level=medium]` });
        await page.type({ selector: field }, "RESEND-EDIT");
        await page.evaluate(`
        const original = window.fetch;
        window.resends = [];
        window.fetch = async (url, init) => {
            if (!String(url).endsWith('/resend')) return original(url,init);
            window.resends.push(init.body);
            if (window.resends.length === 1) return Response.json({error:'Not now'}, {status:409});
            const res = await original(url,init);
            if (window.resends.length === 2) throw new TypeError('reply lost');
            window.fetch = original;
            return res;
        };`);
        await page.click({ selector: send });
        assert.ok(await page.waitFor({ text: "Not now" }));
        assert.equal(
            await page.evaluate(`document.querySelector('${field}').value`),
            "RESEND-EDIT",
        );
        const before = app.sessions().length;

        await page.click({ selector: send });
        assert.ok(await page.waitFor({ text: "No confirmation." }));
        assert.ok(await page.waitFor({ selector: `${field}:disabled` }));
        await page.click({ selector: send });
        await until(
            () => inPage<boolean>(`return JSON.stringify(location.pathname !== '/s/${id}')`),
            "fork opens",
        );
        const posts = await inPage<string[]>("return JSON.stringify(window.resends)");

        assert.equal(posts.length, 3);
        assert.equal(posts[1], posts[2]);
        assert.equal(app.sessions().length, before + 1);
        await expectTier("RESEND-EDIT", "priority");
        const sent = payloads.find((p) => p.text.includes("RESEND-EDIT"))!;

        assert.equal(sent.modelId, sol.modelId);
        assert.equal(sent.thinking, "medium");
    },
);

test("Send again chooses before dispatch and a late reply cannot switch chats", real, async () => {
    const { app, page, inPage } = ui;

    await page.setViewport(VIEWPORTS.mobile);
    const other = await newSession(app);
    const id = await solChat(app);
    const text = "Resend from the first pane";

    await say(app, id, text);
    await app.commands.configure(id, owner(app), { speed: "fast" });
    const count = app.sessions().length;

    await page.evaluate(`
        const original=window.fetch;
        window.fetch=async (url,init)=>{
            if(!String(url).endsWith('/resend')) return original(url,init);
            window.fetch=original;
            const response=await original(url,init);
            return new Promise(resolve=>{ window.resumeResend=()=>resolve(response); });
        };`);
    assert.ok(await page.waitFor({ selector: "[data-part=prompt]" }));
    await page.click({ selector: "[data-part=prompt]" });
    assert.ok(await page.waitFor({ text: "Send again…" }));
    await delay(300);
    await page.click({ label: "Send again…" });
    const form = '[role=dialog][aria-label="Send again"]';
    const fast = `${form} .model-fast`;

    assert.ok(await page.waitFor({ selector: fast + "[aria-pressed=true]" }));
    await delay(300);
    await page.click({ selector: fast });
    assert.equal(app.sessions().length, count);
    await page.click({ selector: form + " .primary" });
    await until(
        () => page.evaluate("typeof window.resumeResend").then((v) => v === "function"),
        "waiting for resend response",
    );
    await page.evaluate(
        `(await import('/sessions/stream/store.js')).navigate(${other}); window.resumeResend();`,
    );
    assert.ok(await page.waitFor({ selector: BOX }));
    await until(() => payloads.filter((p) => p.text === text).length === 2, "both requests");
    const fork = app.sessions().find((s) => s.forkedFrom?.id === Number(id))!;

    assert.equal(
        (await app.harness.snapshot(RequestSpeedDoc, fork.id as typeof id, context))?.speed,
        undefined,
    );
    assert.equal((await app.harness.snapshot(RequestSpeedDoc, id, context))?.speed, "fast");
    assert.equal(await inPage<string>("return JSON.stringify(location.pathname)"), `/s/${other}`);
});

async function openDraft(theme: string) {
    const { app, page } = ui;
    const { id } = await app.bots.create(owner(app), {
        name: `Draft ${theme} ${Object.keys(app.sessionCatalogue()).length}`,
        kind: "host",
        folder: work,
    });

    app.config.defaultModel = { ...sol, thinkingLevel: "high" };
    await page.navigate(`${ui.base}/s/draft/${id}`);
    await page.evaluate(`(await import('/appearance/theme.js')).setPrefs({ theme: '${theme}' })`);
    assert.ok(
        await page.waitFor({
            selector: `${CHIP}[aria-label*="Scripted Sol"][aria-label*="thinking high"]`,
        }),
    );

    return id;
}

async function expectTier(text: string, tier: unknown) {
    await until(() => payloads.some((call) => call.text.includes(text)), `recorded ${text}`);
    assert.deepEqual(
        payloads.filter((call) => call.text.includes(text)).map((call) => call.tier),
        [tier],
    );
}

test("pre-session Fast is a draft choice and only Fast sends priority", real, async () => {
    const { app, page } = ui;

    await page.setViewport(VIEWPORTS.mobile);
    const id = await openDraft("flexoki-light");
    const before = Object.keys(app.sessionCatalogue()).length;

    await picker("pre-session");
    assert.ok(await page.waitFor({ selector: `${THINK}[aria-expanded="false"]` }));
    await page.click({ selector: FAST });
    await expectBadge(true);
    await page.press("Escape");
    await waitForModelMenuToClose();
    await page.evaluate(`document.querySelector('${CHIP}').focus()`);
    await page.press("Enter");
    assert.ok(await page.waitFor({ selector: `${FAST}[aria-pressed="true"]` }));
    await page.press("Escape");
    await waitForModelMenuToClose();
    await command("/model recording/not-fast");
    assert.ok(await page.waitFor({ selector: `${CHIP}[aria-label*="Scripted Normal"]` }));
    await expectBadge(false);
    await page.evaluate(`document.querySelector('${CHIP}').focus()`);
    await page.press("Enter");
    assert.ok(await page.waitFor({ selector: `${FAST}[aria-pressed=true]:enabled` }));
    assert.ok(await page.waitFor({ selector: ".model-fast-note" }));
    await page.evaluate(`document.querySelector('${FAST}').focus()`);
    await page.press("Space");
    assert.ok(await page.waitFor({ selector: `${FAST}[aria-pressed=false]:disabled` }));
    await page.press("Escape");
    await waitForModelMenuToClose();
    await command("/model recording/codex/gpt-6.2-sol");
    assert.ok(await page.waitFor({ selector: `${CHIP}[aria-label*="Scripted Sol"]` }));
    await command("/fast on");
    await expectBadge(true);
    assert.equal(Object.keys(app.sessionCatalogue()).length, before);
    await command("Draft Fast first payload");
    await expectTier("Draft Fast first payload", "priority");
    await page.navigate(`${ui.base}/s/draft/${id}`);
    assert.ok(await page.waitFor({ selector: `#first-bot-message` }));
    await command("/fast off");
    await command("Draft Normal first payload");
    await expectTier("Draft Normal first payload", undefined);
});

async function interruptDraftUpgrade() {
    await ui.page.evaluate(`
        window.draftCalls = [];
        const real = window.fetch;
        let attempts = 0;
        window.fetch = async (input, init) => {
            window.draftCalls.push(String(input));
            if (String(input).includes('/upload?name=refused.txt')) {
                return new Response(JSON.stringify({ error: 'Fixture file is too large' }), { status: 413 });
            }
            if (!/^\\/api\\/profile-sessions\\/\\d+$/.test(String(input)) || init?.method !== 'POST') {
                return real(input, init);
            }
            attempts++;
            if (attempts === 1) {
                return new Response(JSON.stringify({ error: 'Fixture refused start before commit' }), { status: 409 });
            }
            if (attempts === 2) {
                const response = await real(input, init);
                window.draftTarget = (await response.json()).id;
                throw new TypeError('Fixture lost create reply after commit');
            }
            await new Promise(resolve => { window.resumeDraftStart = resolve; });
            return real(input, init);
        };
    `);
}

const RETRY = ".profile-attachment-retry";
const ATTACHED_TEXT = "Draft attachment first payload";

async function dropDraftAttachment() {
    await ui.page.evaluate(`
        const transfer = new DataTransfer();
        transfer.items.add(new File(['fixture'], 'selector-fixture.txt', { type: 'text/plain' }));
        transfer.items.add(new File(['fixture'], 'refused.txt', { type: 'text/plain' }));
        const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jN1sAAAAASUVORK5CYII=';
        transfer.items.add(new File([Uint8Array.from(atob(png), char => char.charCodeAt(0))], 'preview.png', { type: 'image/png' }));
        document.querySelector('#first-bot-message').dispatchEvent(new DragEvent('drop', {
            bubbles: true, dataTransfer: transfer,
        }));
    `);

    if (!(await ui.page.waitFor({ selector: RETRY }))) {
        const diagnostic = await ui.page.evaluate(
            `JSON.stringify({ path: location.pathname, alerts: [...document.querySelectorAll('[role=alert]')].map(e=>e.textContent), calls: window.draftCalls, busy: document.querySelector('.profile-draft')?.getAttribute('aria-busy') })`,
        );

        assert.fail(diagnostic);
    }
}

async function switchWhileSaving(other: Awaited<ReturnType<typeof newSession>>, text: string) {
    const { page, inPage } = ui;

    await until(
        () =>
            inPage<boolean>(`return JSON.stringify(typeof window.resumeDraftStart === 'function')`),
        "start retry waiting to finish",
    );
    await page.evaluate(
        `(await import('/sessions/stream/store.js')).navigate(${other}); window.resumeDraftStart();`,
    );
    assert.ok(await page.waitFor({ selector: BOX }));
    const target = await inPage<Awaited<ReturnType<typeof newSession>>>(
        `return JSON.stringify(window.draftTarget)`,
    );

    await until(
        () =>
            inPage<boolean>(
                `return JSON.stringify(localStorage.getItem('pocket.draft.${target}') === ${JSON.stringify(text)})`,
            ),
        "target draft transferred",
    );
    assert.equal(await inPage<string>(`return JSON.stringify(location.pathname)`), `/s/${other}`);
    assert.equal(
        await inPage<string>(`return JSON.stringify(document.querySelector('${BOX}').value)`),
        "",
    );

    return target;
}

async function verifyRecoveredFiles(target: Awaited<ReturnType<typeof newSession>>) {
    const { page, inPage } = ui;

    assert.ok(await page.waitFor({ text: "Upload failed: Fixture file is too large" }));
    assert.ok(await page.waitFor({ selector: `${BOX}:not([readonly])` }));
    assert.ok(
        await page.waitFor({
            selector: '.composer button[aria-label="Remove selector-fixture.txt"]',
        }),
    );
    const image = '.composer .chip:has(button[aria-label="Remove preview.png"]) img[src^="blob:"]';

    await until(
        () =>
            inPage<boolean>(
                `return JSON.stringify(Boolean(document.querySelector(${JSON.stringify(image)})?.naturalWidth))`,
            ),
        "original staged image preview",
    );
    const uploads = await inPage<string[]>(
        `return JSON.stringify(window.draftCalls.filter(path => path.includes('/upload?')).sort())`,
    );

    assert.deepEqual(
        uploads,
        ["preview.png", "refused.txt", "selector-fixture.txt"].map(
            (name) => `/api/c/${target}/upload?name=${name}`,
        ),
    );
    assert.equal(
        await inPage<boolean>(
            `return JSON.stringify(Boolean(document.querySelector('button[aria-label="Remove refused.txt"]')))`,
        ),
        false,
    );
    await page.evaluate(
        `document.querySelector('.composer button[aria-label="Remove preview.png"]').focus()`,
    );
    await page.press("Space");
    await until(
        () =>
            inPage<boolean>(
                `return JSON.stringify(!document.querySelector('button[aria-label="Remove preview.png"]'))`,
            ),
        "image removed from target composer",
    );
}

async function sendRecoveredAttachment(
    target: Awaited<ReturnType<typeof newSession>>,
    text: string,
    fast: boolean,
) {
    const { page, inPage } = ui;

    await page.evaluate(`(await import('/sessions/stream/store.js')).navigate(${target})`);
    await verifyRecoveredFiles(target);
    await expectBadge(fast);
    const send = ".composer .send-button:enabled";

    assert.ok(await page.waitFor({ selector: send }));
    assert.equal(
        await inPage<string>(`return JSON.stringify(document.querySelector('${BOX}').value)`),
        text,
    );
    await page.evaluate(
        `const box = document.querySelector('${BOX}'); box.focus(); box.setSelectionRange(box.value.length, box.value.length);`,
    );
    await page.type(undefined, " edited", { append: true });
    assert.equal(
        await inPage<string>(`return JSON.stringify(document.querySelector('${BOX}').value)`),
        `${text} edited`,
    );
    await page.evaluate(`document.querySelector('${send}').focus()`);
    await page.press("Space");

    try {
        await expectTier(`${text} edited`, fast ? "priority" : undefined);
    } catch (error) {
        throw new Error(
            await page.evaluate(
                `JSON.stringify({ calls: window.draftCalls, notices: [...document.querySelectorAll('[role=alert]')].map(e=>e.textContent), path: location.pathname })`,
            ),
            { cause: error },
        );
    }
}

for (const newerEdit of [false, true]) {
    test(
        `attachment start retries after rejection and lost reply, ${newerEdit ? "keeping a newer Normal edit" : "preserving first-turn Fast"}`,
        real,
        async () => {
            const { app, page } = ui;

            await page.setViewport(VIEWPORTS.desktop);
            const anchor = await openDraft("violet");
            const text = newerEdit ? `${ATTACHED_TEXT} with newer Normal` : ATTACHED_TEXT;

            if (newerEdit) {
                await command("/thinking medium");
            }

            await command("/fast on");
            await expectBadge(true);
            await page.type({ selector: BOX }, text);
            const other = await newSession(app);
            const before = Object.keys(app.sessionCatalogue()).length;

            await interruptDraftUpgrade();
            await dropDraftAttachment();
            assert.ok(await page.waitFor({ text: "Fixture refused start before commit" }));
            assert.equal(Object.keys(app.sessionCatalogue()).length, before);
            await page.click({ selector: RETRY });
            assert.ok(await page.waitFor({ text: "Cannot reach the server" }));
            const committed = await ui.inPage<Awaited<ReturnType<typeof newSession>>>(
                `return JSON.stringify(window.draftTarget)`,
            );

            assert.equal(Object.keys(app.sessionCatalogue()).length, before + 1);
            assert.equal(
                (await app.harness.snapshot(RequestSpeedDoc, committed, context))?.speed,
                "fast",
            );

            if (newerEdit) {
                assert.equal((await app.agentState(committed))?.thinkingLevel, "medium");
                await app.commands.configure(committed, owner(app), { speed: "normal" });
            }

            await page.click({ selector: RETRY });
            const target = await switchWhileSaving(other, text);

            assert.equal(target, committed);
            await sendRecoveredAttachment(target, text, !newerEdit);
            assert.equal(Object.keys(app.sessionCatalogue()).length, before + 1);
            assert.equal(app.sessionMeta(target)?.profileSession?.anchor, Number(anchor));
        },
    );
}

test(
    "opening and saving the inactive pane’s picker leaves the active pane’s model and speed alone",
    real,
    async () => {
        const { app, page } = ui;

        await page.setViewport(VIEWPORTS.desktop);
        const inactive = await newSession(app);
        const active = await newSession(app);
        const normal = { provider: sol.provider, modelId: "not-fast" };

        await app.commands.configure(active, owner(app), { model: normal });
        await app.commands.configure(inactive, owner(app), { model: sol, thinkingLevel: "high" });
        await page.navigate(`${ui.base}/s/${active}`);
        await showSessions(page);
        const row = `.sidebar .session-row[data-id="${inactive}"]`;
        const pane = `.session-pane[data-id="${inactive}"]`;
        const activePane = `.session-pane[data-id="${active}"][data-active]`;

        assert.ok(await page.waitFor({ selector: row }));
        await page.hover({ selector: `${row} .session` });
        await page.click({ selector: `${row} .session-open-beside` });
        assert.ok(await page.waitFor({ selector: `${pane} ${CHIP}[aria-label*="thinking high"]` }));
        assert.ok(await page.waitFor({ selector: activePane }));
        await page.click({ selector: `${pane} ${CHIP}` });
        assert.ok(await page.waitFor({ selector: `${FAST}:enabled` }));
        assert.ok(await page.waitFor({ selector: THINK }));
        await page.evaluate(`document.querySelector('${FAST}').focus()`);
        await page.press("Space");
        assert.ok(await page.waitFor({ selector: `${pane} ${BADGE}` }));
        assert.equal(
            (await app.harness.snapshot(RequestSpeedDoc, inactive, context))?.speed,
            "fast",
        );
        assert.notEqual(
            (await app.harness.snapshot(RequestSpeedDoc, active, context))?.speed,
            "fast",
        );
        assert.deepEqual((await app.agentState(active))?.model, normal);
        assert.ok(await page.waitFor({ selector: activePane }));
        await page.press("Escape");
        await waitForModelMenuToClose();
    },
);

async function holdSelectorPreview(id: number, trigger: () => Promise<unknown>) {
    await ui.page.evaluate(`
        window.selectorPreviewHeld = false;
        const real = window.fetch;
        const pending = new Promise(resolve => { window.releaseSelectorPreview = resolve; });
        window.fetch = async (input, init) => {
            if (String(input) === '/api/profile-sessions/${id}/preview') {
                window.selectorPreviewHeld = true;
                await pending;
            }
            return real(input, init);
        };
    `);
    await trigger();
    await until(
        async () => (await ui.page.evaluate(`String(window.selectorPreviewHeld)`)) === "true",
        "preview held",
    );
}

test("a picker opened during preview loading updates without reopening", real, async () => {
    const { app, page } = ui;

    await page.setViewport(VIEWPORTS.desktop);
    const { id } = await app.bots.create(owner(app), {
        name: "Delayed preview",
        kind: "host",
        folder: work,
    });

    app.config.defaultModel = { ...sol, thinkingLevel: "high" };
    await page.navigate(`${ui.base}/s/${id}`);
    assert.ok(await page.waitFor({ selector: CHIP }));
    await holdSelectorPreview(id, () =>
        page.evaluate(`(await import('/sessions/stream/store.js')).openProfileDraft(${id})`),
    );
    const chip = `.profile-draft ${CHIP}`;

    assert.ok(await page.waitFor({ selector: `${chip}[aria-label="Model: Loading…"]` }));
    await page.evaluate(`document.querySelector('${chip}').focus()`);
    await page.press("Enter");
    assert.ok(await page.waitFor({ selector: ".model-menu" }));
    await page.evaluate(`window.releaseSelectorPreview()`);
    assert.ok(await page.waitFor({ selector: `${chip}[aria-label*="thinking high"]` }));
    assert.ok(await page.waitFor({ selector: THINK }));
    assert.ok(await page.waitFor({ selector: `${FAST}:enabled` }));
    await page.press("Escape");
    await waitForModelMenuToClose();
});

async function selectDefaultWhileDraftOpen(key: string) {
    const { app, page } = ui;

    await page.evaluate(
        `(await import('/sessions/stream/store.js')).openSettings('default-model')`,
    );
    const option = `.settings-dialog .model-menu [role="option"][title^="${key} ·"]`;

    assert.ok(await page.waitFor({ selector: option }));
    await page.evaluate(`document.querySelector(${JSON.stringify(option)}).click()`);
    await until(
        () => `${app.config.defaultModel?.provider}/${app.config.defaultModel?.modelId}` === key,
        "default saved by Settings",
    );
    await page.evaluate(`document.querySelector('button[aria-label="Close Settings"]').click()`);
    await until(
        () =>
            ui.inPage<boolean>(
                `return JSON.stringify(!document.querySelector('.settings-dialog'))`,
            ),
        "returned to the mounted draft",
    );
}

async function verifyDraftSelection(modelId: string, label: string, fast: boolean) {
    const { page } = ui;

    assert.ok(await page.waitFor({ selector: `${CHIP}[aria-label="Model: ${label}"]` }));
    await page.evaluate(`document.querySelector('${CHIP}').focus()`);
    await page.press("Enter");
    assert.ok(
        await page.waitFor({
            selector: `.model-menu [role="option"][aria-selected=true][title^="recording/${modelId} ·"]`,
        }),
    );
    assert.ok(await page.waitFor({ selector: `${FAST}[aria-pressed=true]:enabled` }));
    assert.equal(
        await ui.inPage<boolean>(
            `return JSON.stringify(Boolean(document.querySelector(${JSON.stringify(THINK)})))`,
        ),
        fast,
    );
    await page.press("Escape");
    await waitForModelMenuToClose();
}

test(
    "returning from Default model refreshes the draft preview and keeps explicit per-field choices",
    real,
    async () => {
        const { page } = ui;

        await page.setViewport(VIEWPORTS.desktop);
        const id = await openDraft("violet");

        await command("/fast on");
        await expectBadge(true);
        await page.type({ selector: BOX }, "Draft follows changed default");
        await holdSelectorPreview(id, () => selectDefaultWhileDraftOpen("recording/not-fast"));
        assert.equal(
            await page.evaluate(`document.querySelector('${CHIP}').getAttribute('aria-label')`),
            "Model: Loading…",
        );
        await page.evaluate(`document.querySelector('${CHIP}').focus()`);
        await page.press("Enter");
        assert.ok(
            await page.waitFor({
                selector: `.model-menu:not(:has([aria-selected=true], [data-part="thinking-pill"], .model-fast.on:not(.dim)))`,
            }),
        );
        await page.press("Escape");
        await waitForModelMenuToClose();
        await page.evaluate(`window.releaseSelectorPreview()`);
        await verifyDraftSelection("not-fast", "Scripted Normal", false);
        await page.evaluate(`document.querySelector('${BOX}').focus()`);
        await page.press("Enter");
        await expectTier("Draft follows changed default", undefined);
        const inherited = payloads.find((call) => call.text === "Draft follows changed default");

        assert.equal(inherited?.modelId, "not-fast");
        assert.equal(inherited?.thinking, undefined);

        const explicitId = await openDraft("flexoki-light");

        await command(`/model ${sol.provider}/${sol.modelId}`);
        await command("/thinking high");
        await command("/fast on");
        await holdSelectorPreview(explicitId, () =>
            selectDefaultWhileDraftOpen("recording/not-fast"),
        );
        await verifyDraftSelection(sol.modelId, "Scripted Sol, thinking high, Fast", true);
        await page.evaluate(`window.releaseSelectorPreview()`);
        await command("Draft keeps explicit Model Thinking Fast");
        await expectTier("Draft keeps explicit Model Thinking Fast", "priority");
        const explicit = payloads.find(
            (call) => call.text === "Draft keeps explicit Model Thinking Fast",
        );

        assert.equal(explicit?.modelId, sol.modelId);
        assert.equal(explicit?.thinking, "high");
    },
);

const GROUP_PICKER = '[role="dialog"][aria-label="Model"]';
const GROUP_FAST = `${GROUP_PICKER} .model-fast`;

async function openMemberPicker(chip: string) {
    // A previous tap may have opened or closed a SubSheet (280 ms input guard in back.js).
    await delay(300);
    await ui.page.click({ selector: chip });
    assert.ok(await ui.page.waitFor({ selector: GROUP_FAST }));
    await delay(300);
}

async function rejectFirstMemberSave(path: string, chip: string) {
    const { page, inPage } = ui;

    await page.evaluate(`
        const original = window.fetch;
        const patches = [];
        const reject = Promise.withResolvers();
        window.releaseMemberSave = () => reject.resolve(Response.json({ error: "Member save refused" }, { status: 409 }));
        window.memberPatches = patches;
        window.fetch = (url, init) => {
            if (url === ${JSON.stringify(path)} && init?.method === 'PUT') {
                patches.push(JSON.parse(init.body));
                if (patches.length === 1) return reject.promise;
                window.fetch = original;
            }
            return original(url, init);
        };
    `);
    await page.click({ selector: `${GROUP_FAST}[aria-pressed=false]:enabled` });
    await page.click({ selector: `${GROUP_PICKER} [data-part="thinking-pill"]` });
    await page.click({ selector: `${GROUP_PICKER} button[data-level="high"]` });
    const patches = () => inPage<unknown[]>(`return JSON.stringify(window.memberPatches)`);

    assert.deepEqual(await patches(), [{ speed: "fast" }], "only the head write is sent");

    for (let layers = 0; layers < 3; layers += 1) {
        await page.press("Escape");
    }

    assert.ok(await page.waitFor({ selector: "body:not(:has(.group-models-subsheet))" }));
    await openGroupMemberPicker(chip);
    await page.evaluate(`window.releaseMemberSave()`);
    assert.ok(await page.waitFor({ text: "Member save refused" }));
    assert.ok(await page.waitFor({ selector: `${GROUP_FAST}[aria-pressed=false]` }));
    assert.deepEqual(await patches(), [{ speed: "fast" }, { thinkingLevel: "high" }]);
}

async function checkMemberPickerFits(size: "mobile" | "desktop") {
    const { page, inPage } = ui;
    const { width, height } = VIEWPORTS[size];

    for (const [mode, theme] of Object.entries({ dark: "violet", light: "noid-light" })) {
        await page.evaluate(
            `(await import('/appearance/theme.js')).preview(${JSON.stringify(theme)})`,
        );
        await until(
            () =>
                inPage<boolean>(`
            const el = document.querySelector(${JSON.stringify(GROUP_FAST)});
            const r = el?.getBoundingClientRect();
            return JSON.stringify(document.documentElement.dataset.mode === ${JSON.stringify(mode)} &&
                innerWidth === ${width} && innerHeight === ${height} &&
                r?.width > 0 && r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight);
        `),
            `member controls fit ${size} ${mode}`,
        );
    }
}

async function openGroupMemberPicker(chip: string) {
    const { page } = ui;

    assert.ok(await page.waitFor({ selector: ".group-thread-head .group-more-btn" }));
    await page.click({ selector: ".group-thread-head .group-more-btn" });
    await page.click({ label: "Models" });
    assert.ok(await page.waitFor({ selector: chip }));
    await openMemberPicker(chip);
}

async function checkGroupPickerTabOrder() {
    const { page, inPage } = ui;
    const scope = `${GROUP_PICKER} .model-scope button:first-of-type`;
    const thinking = `${GROUP_PICKER} [data-part="thinking-pill"]`;

    assert.ok(await page.waitFor({ selector: scope }));
    await page.evaluate(
        `Array.from(document.querySelectorAll('${GROUP_PICKER} [role="option"]:enabled')).at(-1).focus()`,
    );

    for (const control of [thinking, GROUP_FAST]) {
        await page.press("Tab");
        assert.equal(
            await inPage<boolean>(
                `return JSON.stringify(document.activeElement.matches(${JSON.stringify(control)}))`,
            ),
            true,
            `Tab reaches ${control}`,
        );
    }
}

async function checkPrimaryModelRefresh(
    group: string,
    primary: Awaited<ReturnType<typeof newSession>>,
) {
    const { app, page } = ui;

    for (const modelId of ["not-fast", sol.modelId]) {
        await app.commands.configure(primary, owner(app), { model: { ...sol, modelId } });
        app.groups.notifyChanged(group);
        const selected = `${GROUP_PICKER} [role="option"][aria-selected=true][title^="recording/${modelId} ·"]`;

        assert.ok(
            await page.waitFor({ selector: selected }),
            `open picker refreshes to ${modelId}`,
        );
        const fast =
            modelId === sol.modelId ? `${GROUP_FAST}.on:not(.dim)` : `${GROUP_FAST}.on.dim`;

        assert.ok(
            await page.waitFor({ selector: fast }),
            `Fast follows ${modelId} without losing the choice`,
        );
    }
}

async function groupSelectorJourney(
    group: string,
    bot: string,
    primary: Awaited<ReturnType<typeof newSession>>,
) {
    const { page } = ui;
    const chip = `[data-bot-id="${bot}"] .model-chip`;
    const savedChip = `${chip}[aria-label*="thinking high, Fast"]`;

    await page.navigate(`${ui.base}/?group=${group}`);
    await openGroupMemberPicker(chip);
    await rejectFirstMemberSave(`/api/groups/${group}/members/${bot}/model`, chip);
    await page.click({ selector: `${GROUP_FAST}[aria-pressed=false]:enabled` });
    await page.press("Escape");
    assert.ok(await page.waitFor({ selector: savedChip }));
    await openMemberPicker(savedChip);
    await checkMemberPickerFits("mobile");
    await checkPrimaryModelRefresh(group, primary);
    await page.press("Escape");
    assert.ok(await page.waitFor({ selector: `body:not(:has(${GROUP_PICKER}))` }));
    await page.setViewport(VIEWPORTS.desktop);
    await page.navigate(`${ui.base}/?group=${group}`);
    await openGroupMemberPicker(savedChip);
    assert.ok(await page.waitFor({ selector: `${GROUP_FAST}[aria-pressed=true]` }));
    await checkMemberPickerFits("desktop");
    await checkGroupPickerTabOrder();
    await page.click({
        selector: `${GROUP_PICKER} [role="option"][title^="recording/not-fast ·"]`,
    });
    assert.ok(
        await page.waitFor({
            selector: `${chip}[aria-label*="Scripted Normal"]:not([aria-label$=", Fast"])`,
        }),
    );
    await openMemberPicker(chip);
    assert.ok(await page.waitFor({ text: "Fast is saved, but this model runs Normal." }));
    await page.click({ selector: `${GROUP_FAST}[aria-pressed=true]:enabled` });
    assert.ok(await page.waitFor({ selector: `${GROUP_FAST}[aria-pressed=false]:disabled` }));
}

test(
    "Group member picker rolls back a refused Fast without losing later Thinking",
    real,
    async () => {
        const { app, page } = ui;
        const me = owner(app);
        const a = await app.bots.create(me, { name: "Piper", kind: "host", folder: work });
        const b = await app.bots.create(me, { name: "Scout", kind: "host", folder: work });
        const bot = app.sessionMeta(a.id)!.bot!.id;
        const group = await app.groups.create(me, {
            name: "Selector",
            members: [bot, app.sessionMeta(b.id)!.bot!.id],
        });

        await app.commands.configure(a.id, me, { model: sol, thinkingLevel: "off" });
        await page.setViewport(VIEWPORTS.mobile);
        await groupSelectorJourney(group.id, bot, a.id);
    },
);
