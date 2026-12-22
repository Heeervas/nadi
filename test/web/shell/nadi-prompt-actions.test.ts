// Server and real-Chromium UI tests for predefined prompts and the main-bot command.
import { home, owner, root, say, scriptedModel, until } from "../../helpers.ts";
import { real, uiFixture } from "../../ui.ts";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { before, test } from "node:test";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { createHandler } from "../../../src/server/http.ts";
import { loadPredefinedPrompts } from "../../../src/server/models/functions/prompts.ts";

test("loadPredefinedPrompts loads built-ins, honors user overrides, and blocks symlink escapes", () => {
    const sandbox = mkdtempSync(join(tmpdir(), "nadi-prompts-unit-"));
    const outside = mkdtempSync(join(tmpdir(), "nadi-prompts-outside-"));

    try {
        const userPrompts = join(sandbox, ".agents", "prompts");
        const userLegacyPromptDir = join(userPrompts, "noid");

        mkdirSync(userLegacyPromptDir, { recursive: true });
        writeFileSync(
            join(userPrompts, "custom-plain.md"),
            "Review open PRs and summarize blockers.\n",
            "utf8",
        );
        writeFileSync(
            join(userLegacyPromptDir, "samskara-trim-verbose.md"),
            "---\nlabel: Custom trim\nsurface: memory\nbot: noid\n---\nCustom trim body ${cardLimit:-80}.\n",
            "utf8",
        );
        writeFileSync(
            join(outside, "secret.md"),
            "---\nlabel: Secret\n---\nDo not read.\n",
            "utf8",
        );
        symlinkSync(join(outside, "secret.md"), join(userPrompts, "escape.md"));
        writeFileSync(join(userPrompts, "huge.md"), "x".repeat(70 * 1024), "utf8");

        const loaded = loadPredefinedPrompts({ home: sandbox });
        const trim = loaded.find((p) => p.id === "samskara-trim-verbose");
        const audit = loaded.find((p) => p.id === "samskara-audit-deprecated");
        const plain = loaded.find((p) => p.id === "custom-plain");

        assert.ok(trim, "built-in overridden by user prompt in the legacy directory");
        assert.equal(trim.label, "Custom trim");
        assert.equal(trim.source, "user");
        assert.deepEqual(trim.surfaces, ["memory"]);
        assert.equal(trim.bot, "main", "legacy role is read but not echoed");
        assert.ok(audit, "non-overridden built-in remains available");
        assert.equal(audit.source, "builtin");
        const upgrade16 = loaded.find((p) => p.id === "upgrade-0.16");
        const upgrade17 = loaded.find((p) => p.id === "upgrade-0.17");

        assert.deepEqual(upgrade16?.surfaces, ["updates"]);
        assert.equal(upgrade16?.bot, "main");
        assert.deepEqual(upgrade17?.surfaces, ["updates"]);
        assert.equal(upgrade17?.bot, "main");
        assert.ok(plain, "plain Pi markdown prompt loads without custom frontmatter");
        assert.equal(plain.label, "Custom plain");
        assert.equal(
            loaded.some((p) => p.id === "escape"),
            false,
            "symlink escaping ~/.agents/prompts is ignored",
        );
        assert.equal(
            loaded.some((p) => p.id === "huge"),
            false,
            "oversized prompt file is ignored",
        );

        const canonical = join(userPrompts, "nadi");

        mkdirSync(canonical);
        writeFileSync(join(canonical, `${trim.id}.md`), "Canonical override.\n");
        assert.equal(
            loadPredefinedPrompts({ home: sandbox }).find((item) => item.id === trim.id)?.template,
            "Canonical override.",
        );

        for (const item of loaded) {
            assert.equal("path" in item, false, "no raw host path field in payload");
        }
    } finally {
        rmSync(sandbox, { recursive: true, force: true });
        rmSync(outside, { recursive: true, force: true });
    }
});

process.env.HOME = home;

const ui = uiFixture({
    model: scriptedModel(() => fauxAssistantMessage([fauxText("ok")])),
    dataDir: join(root, "prompt-actions-ui-data"),
});

before(async () => {
    const agentsDir = join(home, ".agents", "agents");

    mkdirSync(agentsDir, { recursive: true });
    writeFileSync(
        join(agentsDir, "builder.md"),
        "---\nname: Builder\ndescription: Builder bot\ntools: [read]\n---\n\nBuild.\n",
        "utf8",
    );
    const prompts = join(home, ".agents", "prompts");

    mkdirSync(prompts, { recursive: true });
    writeFileSync(
        join(prompts, "missing-bot.md"),
        "---\nlabel: Missing target fixture\nbot: Former name\n---\nDo not launch a plain chat.\n",
    );
    await ui.ready;
    ui.app.config.defaultModel = { provider: "faux", modelId: "faux-1", thinkingLevel: "off" };
    ui.app.config.lastModel = { provider: "faux", modelId: "faux-1", thinkingLevel: "off" };
    const mainBotId = await ui.app.bots.ensureMainBot();

    await ui.app.bots.syncAgentFiles();
    const builderBot = ui.app.bots.list().find(({ bot }) => bot.name === "Builder")!;

    await ui.app.commands.configure(mainBotId, owner(ui.app), {
        model: { provider: "faux", modelId: "faux-1" },
        thinkingLevel: "off",
    });
    await ui.app.commands.configure(builderBot.conversationId, owner(ui.app), {
        model: { provider: "faux", modelId: "faux-1" },
        thinkingLevel: "off",
    });
});

test("GET /api/prompt-actions is owner-only with Cache-Control: no-store", async (t) => {
    const ownerAuth = ui.app.config.addUser("OwnerTest", "owner");
    const guest = ui.app.config.addUser("Guest", "guest");
    const authServer = createServer(
        createHandler({
            app: ui.app,
            localOwner: false,
            listen: { host: "127.0.0.1", port: 0 },
            restart: () => {},
        }),
    );

    t.after(() => authServer.close());
    await new Promise<void>((resolve) => authServer.listen(0, "127.0.0.1", resolve));
    const port = (authServer.address() as { port: number }).port;
    const ownerRes = await fetch(`http://127.0.0.1:${port}/api/prompt-actions`, {
        headers: { "X-Pocket": "1", Authorization: `Bearer ${ownerAuth.token}` },
    });

    assert.equal(ownerRes.status, 200);
    assert.equal(ownerRes.headers.get("cache-control"), "no-store");
    const ownerJson = (await ownerRes.json()) as { prompts: Array<{ id: string }> };

    assert.ok(Array.isArray(ownerJson.prompts));
    assert.ok(ownerJson.prompts.some((p) => p.id === "samskara-trim-verbose"));

    const guestRes = await fetch(`http://127.0.0.1:${port}/api/prompt-actions`, {
        headers: { "X-Pocket": "1", Authorization: `Bearer ${guest.token}` },
    });

    assert.equal(guestRes.status, 403);
});

test(
    "/om yields to an existing prompt or command; /noid still targets the main-bot action",
    real,
    async () => {
        const main = ui.app.bots.list().find(({ bot }) => bot.main === true)!;

        await ui.page.navigate(`${ui.base}/s/${main.conversationId}`);
        await until(
            () => ui.inPage<boolean>(`JSON.stringify(document.querySelector('textarea') !== null)`),
            "main chat ready",
        );
        await ui.inPage(`(() => {
        void (async () => {
        const { store } = await import('/sessions/stream/store.js');
        const { parseCommand, parseTemplate } = await import('/sessions/composer/commands.js');
        const original = { templates: store.state.templates, server: store.state.server };
        try {
            store.set({ templates: { conversationId: store.state.conversationId, cwd: store.state.view.agent?.cwd, list: [] } });
            const normal = parseCommand('/om hello')?.command.name;
            store.set({ templates: { ...store.state.templates, list: [{ name: 'om', description: 'Owner prompt' }] } });
            const prompt = parseCommand('/om') === null && !!parseTemplate('/om');
            const old = parseCommand('/noid hello');
            store.set({ templates: { ...store.state.templates, list: [] }, server: { ...original.server, extensionCommands: [{ name: 'om', id: 'existing' }] } });
            window.nh14CommandProbe = [normal, prompt, old?.command.name, old?.arg, parseCommand('/om')?.command.id];
        } finally {
            store.set(original);
        }
        })().catch(error => { window.nh14CommandProbe = String(error); });
        return JSON.stringify(true);
    })()`);
        await until(
            () => ui.inPage<boolean>(`JSON.stringify(window.nh14CommandProbe !== undefined)`),
            "command probe to finish",
        );
        assert.deepEqual(await ui.inPage(`JSON.stringify(window.nh14CommandProbe)`), [
            "om",
            true,
            "om",
            "hello",
            "existing",
        ]);
    },
);

test(
    "Places button works on desktop & mobile, and prompts work for the main bot (bot.main=true) and fresh bot sessions",
    real,
    async () => {
        const mainBot = ui.app.bots.list().find(({ bot }) => bot.main === true)!;
        const builderBot = ui.app.bots.list().find(({ bot }) => bot.name === "Builder")!;

        assert.ok(mainBot, "real the main bot bot exists");
        await ui.app.setExtensionEnabled(owner(ui.app), "nadi-samskara.ts", true);
        ui.app.config.setSamskaraCardTokenLimit(65);
        await say(ui.app, mainBot.conversationId, "Warm up the main bot");
        await say(ui.app, builderBot.conversationId, "Warm Builder");

        // 1. Desktop, 1280×800: from Builder, pick an Om prompt in Places to prefill a fresh chat.
        await ui.page.setViewport({ width: 1280, height: 800, scale: 1, mobile: false });
        await ui.page.navigate(`${ui.base}/s/${builderBot.conversationId}`);
        await until(
            async () =>
                await ui.inPage<boolean>(
                    `(() => { const el = document.querySelector('.composer-row .places-button'); return Boolean(el && getComputedStyle(el).display !== 'none'); })()`,
                ),
            "places button visible on desktop",
        );
        await ui.inPage(
            `(() => { document.querySelector('.composer-row .places-button')?.click(); return true; })()`,
        );
        await until(
            async () =>
                await ui.inPage<boolean>(
                    `Boolean([...document.querySelectorAll('.places-sheet .list-item')].find((b) => b.textContent?.includes('Prompts')))`,
                ),
            "Prompts row shown in PlacesSheet",
        );
        await ui.inPage(`(() => {
            [...document.querySelectorAll('.places-sheet .list-item')].find((b) => b.textContent?.includes('Prompts'))?.click();
            return true;
        })()`);
        await until(
            async () =>
                await ui.inPage<boolean>(
                    `Boolean([...document.querySelectorAll('.prompt-action-row')].find((b) => b.textContent?.includes('Audit & prune stale cards')))`,
                ),
            "PromptActions SubSheet lists starter prompts",
        );
        const before = Object.keys(ui.app.sessionCatalogue());
        const missingPrompt = `Array.from(document.querySelectorAll('.prompt-action-row')).find(row => row.textContent.includes('Missing target fixture'))`;

        assert.match(
            await ui.inPage<string>(`JSON.stringify((${missingPrompt}).textContent)`),
            /Bot unavailable/,
        );
        await ui.inPage(`((${missingPrompt}).click(), true)`);
        await until(
            () =>
                ui.inPage<boolean>(
                    `document.querySelector('.prompt-actions-body [role="alert"]')?.textContent.includes('Target bot not found') ?? false`,
                ),
            "missing target is refused",
        );
        assert.deepEqual(Object.keys(ui.app.sessionCatalogue()), before);
        assert.equal(
            await ui.inPage<string>(`JSON.stringify(location.pathname)`),
            `/s/${builderBot.conversationId}`,
        );

        await ui.inPage(`(() => {
            [...document.querySelectorAll('.prompt-action-row')].find((b) => b.textContent?.includes('Audit & prune stale cards'))?.click();
            return true;
        })()`);

        const inFreshOm = async () => {
            const id = (await ui.inPage<number>(
                `Number(location.pathname.split('/').pop())`,
            )) as typeof mainBot.conversationId;

            return (
                ui.app.sessionMeta(id)?.profileSession?.anchor === Number(mainBot.conversationId)
            );
        };

        await until(
            async () =>
                (await inFreshOm()) &&
                (await ui.inPage<boolean>(
                    `(document.querySelector('textarea')?.value ?? '').includes('Audit my Samskara memory stores')`,
                )),
            "navigated from Builder to a fresh Om chat with the draft prefilled",
        );

        // 2. Mobile, 390×844: pick a Memory prompt from Infinite Om; it pre-fills another chat without sending.
        await ui.page.navigate(`${ui.base}/s/${mainBot.conversationId}`);
        await ui.page.setViewport({ width: 390, height: 844, scale: 2, mobile: true });
        await ui.inPage(
            `(() => { document.querySelector('[aria-label="Menu"]')?.click(); return true; })()`,
        );
        await until(
            async () =>
                await ui.inPage<boolean>(
                    `Boolean([...document.querySelectorAll('.sheet button')].find((b) => b.textContent?.trim().startsWith('Memory')))`,
                ),
            "Memory menu row visible",
        );
        await ui.inPage(`(() => {
            [...document.querySelectorAll('.sheet button')].find((b) => b.textContent?.trim().startsWith('Memory'))?.click();
            return true;
        })()`);
        await until(
            async () =>
                await ui.inPage<boolean>(
                    `Boolean(document.querySelector('[aria-label="Memory prompts"]'))`,
                ),
            "Memory prompts button visible in Samskara health strip",
        );
        await ui.inPage(
            `(() => { document.querySelector('[aria-label="Memory prompts"]')?.click(); return true; })()`,
        );
        await until(
            async () =>
                await ui.inPage<boolean>(
                    `Boolean([...document.querySelectorAll('.prompt-action-row')].find((b) => b.textContent?.includes('Trim verbose Samskara cards')))`,
                ),
            "Memory prompt actions loaded",
        );
        await ui.inPage(`(() => {
            [...document.querySelectorAll('.prompt-action-row')].find((b) => b.textContent?.includes('Trim verbose Samskara cards'))?.click();
            return true;
        })()`);
        await until(
            async () =>
                (await inFreshOm()) &&
                (await ui.inPage<boolean>(
                    `(document.querySelector('textarea')?.value ?? '').includes('65 tokens')`,
                )),
            "another Om composer filled with interpolated cardTokenLimit",
        );
        assert.equal(
            await ui.inPage<boolean>(`Boolean(document.querySelector('.sheet, .bot-subsheet'))`),
            false,
            "all sheets closed after launching prompt draft",
        );
        assert.equal(
            await ui.inPage<number>(`document.querySelectorAll('.msg.user').length`),
            0,
            "prompt draft is NOT auto-sent",
        );

        // 3. Picking non-main bot Builder spawns a fresh Builder session with draft prefilled.
        await ui.inPage(
            `(() => { document.querySelector('.composer-row .places-button')?.click(); return true; })()`,
        );
        await until(
            async () =>
                await ui.inPage<boolean>(
                    `Boolean([...document.querySelectorAll('.places-sheet .list-item')].find((b) => b.textContent?.includes('Prompts')))`,
                ),
            "PlacesSheet Prompts reopened",
        );
        await ui.inPage(`(() => {
            [...document.querySelectorAll('.places-sheet .list-item')].find((b) => b.textContent?.includes('Prompts'))?.click();
            return true;
        })()`);
        await until(
            async () =>
                await ui.inPage<boolean>(`Boolean(document.querySelector('#prompt-actions-bot'))`),
            "target bot selector rendered",
        );
        await ui.inPage(`(() => {
            const sel = document.querySelector('#prompt-actions-bot');
            sel.value = ${JSON.stringify(String(builderBot.conversationId))};
            sel.dispatchEvent(new Event('change', { bubbles: true }));
            return true;
        })()`);
        await until(
            async () =>
                await ui.inPage<boolean>(
                    `Boolean([...document.querySelectorAll('.prompt-action-row')].find((b) => b.textContent?.includes('Audit & prune stale cards') && b.textContent?.includes('Builder')))`,
                ),
            "target bot switched to Builder",
        );
        await ui.inPage(`(() => {
            [...document.querySelectorAll('.prompt-action-row')].find((b) => b.textContent?.includes('Audit & prune stale cards'))?.click();
            return true;
        })()`);
        await until(async () => {
            const path = await ui.inPage<string>(`JSON.stringify(location.pathname)`);

            return (
                path !== `/s/${mainBot.conversationId}` &&
                path !== `/s/${builderBot.conversationId}` &&
                (await ui.inPage<boolean>(
                    `(document.querySelector('textarea')?.value ?? '').includes('Audit my Samskara memory stores')`,
                ))
            );
        }, "spawned fresh Builder profile session with prefilled draft");
        assert.equal(
            await ui.inPage<number>(`document.querySelectorAll('.msg.user').length`),
            0,
            "fresh Builder session draft is NOT auto-sent",
        );
    },
);
