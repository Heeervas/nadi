import assert from "node:assert/strict";
import { test } from "node:test";
import { owner, scriptedModel, until, work } from "../../helpers.ts";
import { real, uiFixture } from "../../ui.ts";

const model = scriptedModel();

Object.assign(model.getModel("faux-1")!, { input: ["text"] });
Object.assign(model.getModel("faux-2")!, { input: ["text"], reasoning: true });
Object.assign(model.getModel("faux-native")!, {
    input: ["text"],
    api: "openai-responses",
    id: "codex/gpt-5.4",
    name: "Faux Fast",
    reasoning: true,
});
const ui = uiFixture({ model });

const click = (selector: string) =>
    ui.page.evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
const setVal = (selector: string, value: string) =>
    ui.page.evaluate(`
        const el = document.querySelector(${JSON.stringify(selector)});
        el.value = ${JSON.stringify(value)};
        el.dispatchEvent(new Event("input", { bubbles: true }));
    `);

/** Four sections, each led by an icon; subagent pushes start off; no superseded label is left. */
async function assertSections() {
    const sections = await ui.inPage<Record<string, unknown>>(`
        const titles = [...document.querySelectorAll(".notifications-sheet .group-title.icon-title")];
        return JSON.stringify({
            titles: titles.map((t) => t.textContent.trim()),
            icons: titles.filter((t) => t.querySelector("svg.icon")).length,
            subagent: document.querySelector('.notifications-sheet [aria-label="Finished work"]').getAttribute("aria-checked"),
            old: /Daily cap|Quiet hours|Evening digest|Unasked alerts/.test(document.querySelector(".notifications-sheet").textContent),
        });
    `);

    assert.deepEqual(sections, {
        titles: ["Direct chats", "Subagents & Delegations", "Routines & Failures", "Noise filter"],
        icons: 4,
        subagent: "false",
        old: false,
    });
}

test(
    "Settings → Notifications shows four sections, subagents off by default, and the Noise filter saves",
    real,
    async function notificationSectionsAndNoiseFilter() {
        await ui.ready;
        await ui.page.navigate(`${ui.base}/`);
        await ui.page.evaluate(
            `(await import("/sessions/stream/store.js")).openSettings("notifications")`,
        );
        assert.ok(
            await ui.page.waitFor({ selector: '.noise-filter input[data-setting="dailyCap"]' }),
        );
        await assertSections();
        await setVal('.noise-filter input[data-setting="dailyCap"]', "99");
        await ui.page.evaluate(
            `document.querySelector(".notifications-sheet .settings-savebar .button.primary").click()`,
        );
        await until(
            () =>
                ui.inPage<boolean>(
                    `return JSON.stringify(/0 to 50/.test(document.querySelector(".noise-filter .error")?.textContent ?? ""))`,
                ),
            "field error shown for dailyCap",
        );
        await setVal('.noise-filter input[data-setting="dailyCap"]', "5");
        await setVal('.noise-filter input[data-setting="quietHours.start"]', "23:00");
        await setVal('.noise-filter input[data-setting="quietHours.end"]', "07:30");
        await setVal('.noise-filter input[data-setting="eveningDigest.time"]', "19:30");
        await ui.page.evaluate(`
            document.querySelector('.noise-filter [aria-label="Do not disturb"]').click();
            document.dispatchEvent(new KeyboardEvent("keydown", { key: ",", ctrlKey: true, bubbles: true }));
        `);
        const leaveDialog = '[role="dialog"][aria-label="Save changes to Notifications?"]';

        assert.ok(await ui.page.waitFor({ selector: leaveDialog }), "dirty leave asks first");
        assert.equal((await ui.app.attention.settings(owner(ui.app))).settings.dailyCap, 3);
        await ui.page.evaluate(
            `[...document.querySelectorAll(${JSON.stringify(`${leaveDialog} .button`)})].find((b) => b.textContent.trim() === "Save").click()`,
        );
        await until(
            async () => (await ui.app.attention.settings(owner(ui.app))).settings.dailyCap === 5,
            "attention settings persisted",
        );

        await ui.page.navigate(`${ui.base}/`);
        await ui.page.evaluate(
            `(await import("/sessions/stream/store.js")).openSettings("notifications")`,
        );
        assert.ok(
            await ui.page.waitFor({ selector: '.noise-filter input[data-setting="dailyCap"]' }),
        );
        const saved = await ui.inPage<Record<string, string | null>>(`
            const q = (s) => document.querySelector(s);
            return JSON.stringify({
                cap: q('.noise-filter input[data-setting="dailyCap"]').value,
                qStart: q('.noise-filter input[data-setting="quietHours.start"]').value,
                qEnd: q('.noise-filter input[data-setting="quietHours.end"]').value,
                qOn: q('.noise-filter [aria-label="Do not disturb"]').getAttribute("aria-checked"),
                digest: q('.noise-filter input[data-setting="eveningDigest.time"]').value,
            });
        `);

        assert.deepEqual(saved, {
            cap: "5",
            qStart: "23:00",
            qEnd: "07:30",
            qOn: "true",
            digest: "19:30",
        });
    },
);

test(
    "Edit bot places Proactivity above Instructions, shows Off by default with no Test mode switch, and persists a level",
    real,
    async function botProactivityLevel() {
        await ui.ready;
        const bot = await ui.app.bots.create(owner(ui.app), {
            name: "PulseBot",
            kind: "host",
            folder: work,
        });

        // A trust stored by the old picker, without `pulse`, still shows Off.
        await ui.app.attention.botProactivity(owner(ui.app), bot.id, { trust: "autonomous" });
        await ui.page.navigate(`${ui.base}/`);
        await ui.page.evaluate(
            `(await import("/sessions/stream/store.js")).openSheet({ type: "bot", id: ${Number(bot.id)} })`,
        );
        assert.ok(await ui.page.waitFor({ selector: ".bot-proactivity" }));

        const above = await ui.inPage<boolean>(`
            const p = document.querySelector(".bot-proactivity");
            const instr = [...document.querySelectorAll(".bot-sheet .label")].find((el) => el.textContent.trim() === "Instructions");
            return JSON.stringify(Boolean(p && instr && (p.compareDocumentPosition(instr) & Node.DOCUMENT_POSITION_FOLLOWING)));
        `);

        assert.equal(above, true, "Proactivity row sits above Instructions");
        const fresh = await ui.inPage<Record<string, unknown>>(`
            const buttons = [...document.querySelectorAll('.bot-proactivity [role="group"] button')];
            return JSON.stringify({
                levels: buttons.map((b) => b.textContent.trim()),
                on: document.querySelector('.bot-proactivity [role="group"] button.on')?.textContent?.trim(),
                icons: buttons.filter((b) => b.querySelector("svg.icon")).length,
                switches: document.querySelectorAll(".bot-proactivity .switch-line").length,
            });
        `);

        assert.deepEqual(fresh, {
            levels: ["Off", "Low", "Medium", "High"],
            on: "Off",
            icons: 4,
            switches: 0,
        });

        await ui.page.evaluate(`
            [...document.querySelectorAll('.bot-proactivity [role="group"] button')]
                .find((b) => b.textContent.trim() === "High").click();
        `);
        await until(
            () =>
                ui.inPage<boolean>(
                    `return JSON.stringify(document.querySelector('.bot-proactivity [role="group"] button.on')?.textContent?.trim() === "High")`,
                ),
            "High picked",
        );
        await ui.page.evaluate(`
            window.__botConfirms = [];
            window.confirm = (q) => (window.__botConfirms.push(q), false);
            document.querySelector(".bot-sheet [aria-label='Close']").click();
        `);
        const confirms = await ui.inPage<string[]>(`return JSON.stringify(window.__botConfirms)`);

        assert.equal(confirms.length, 1, "dirty bot edit asks confirmation");
        await ui.page.evaluate(`
            [...document.querySelectorAll(".bot-sheet .button.primary")]
                .find((b) => /Save/i.test(b.textContent)).click();
        `);
        await until(
            () => ui.app.sessionMeta(bot.id)?.bot?.proactivity?.pulse === true,
            "bot proactivity saved",
        );

        await ui.page.navigate(`${ui.base}/`);
        await ui.page.evaluate(
            `(await import("/sessions/stream/store.js")).openSheet({ type: "bot", id: ${Number(bot.id)} })`,
        );
        assert.ok(await ui.page.waitFor({ selector: ".bot-proactivity" }));
        const saved = await ui.inPage<{ level: string }>(`
            return JSON.stringify({
                level: document.querySelector('.bot-proactivity [role="group"] button.on')?.textContent?.trim(),
            });
        `);

        assert.deepEqual(saved, { level: "High" });
        assert.deepEqual(ui.app.sessionMeta(bot.id)?.bot?.proactivity, {
            trust: "autonomous",
            pulse: true,
        });
    },
);

const hasEl = (selector: string) =>
    ui.inPage<boolean>(
        `return JSON.stringify(!!document.querySelector(${JSON.stringify(selector)}))`,
    );

const clickText = (selector: string, match: string) =>
    ui.page.evaluate(
        `[...document.querySelectorAll(${JSON.stringify(selector)})].find((el) => el.textContent.includes(${JSON.stringify(match)})).click()`,
    );

async function pickSubsheetThinking(level: string) {
    assert.ok(await ui.page.waitFor({ selector: ".bot-model-subsheet .bot-thinking-pill" }));
    await click(".bot-model-subsheet .bot-thinking-pill");
    await click(`.bot-model-subsheet .thinking-effort-stop[data-level="${level}"]`);
}

async function openBotProactivity(botId: unknown) {
    await ui.page.navigate(`${ui.base}/`);
    await ui.page.evaluate(
        `(await import("/sessions/stream/store.js")).openSheet({ type: "bot", id: ${Number(botId)} })`,
    );
    assert.ok(await ui.page.waitFor({ selector: ".bot-proactivity-model .bot-model-trigger" }));
}

const saveBotSheet = () => clickText(".bot-sheet .button.primary", "Save");

test("Edit bot → Proactivity model picks and clears a per-bot override", real, async () => {
    await ui.ready;
    const bot = await ui.app.bots.create(owner(ui.app), {
        name: "ProModelBot",
        kind: "host",
        folder: work,
    });
    const pro = () => ui.app.sessionMeta(bot.id)?.bot?.proactivity;

    await openBotProactivity(bot.id);
    const saveFieldTarget = await ui.inPage<string>(`
        const { BOT_SAVE_FIELDS } = await import("/bots/settings/bot-sheet-shell.js");
        return JSON.stringify(document.querySelector(BOT_SAVE_FIELDS.model.selector)?.getAttribute("aria-label") ?? "");
    `);

    assert.equal(
        saveFieldTarget,
        "Model",
        "Go to Model targets ordinary bot model, not Proactivity",
    );
    await click(".bot-proactivity-model .bot-model-trigger");
    assert.ok(await ui.page.waitFor({ selector: ".bot-model-subsheet" }));
    assert.match(
        await ui.inPage<string>(
            `return JSON.stringify(document.querySelector(".bot-model-subsheet")?.textContent ?? "")`,
        ),
        /Use global Proactivity model/,
    );
    await click('.bot-model-subsheet .list-item[title^="faux/faux-2"]');
    await until(async () => !(await hasEl(".bot-model-subsheet")), "model pick closes subsheet");
    await ui.app.setFunctionModel(owner(ui.app), "proactivitySpeed", "fast");
    await until(
        () =>
            ui.inPage<boolean>(
                `return JSON.stringify((await import("/sessions/stream/store.js")).store.state.server?.proactivitySpeed === "fast")`,
            ),
        "global proactivitySpeed pushed",
    );
    await click(".bot-proactivity-model .bot-model-trigger");
    await pickSubsheetThinking("high");
    await click(".bot-model-subsheet .model-fast");
    await click('.bot-model-subsheet [aria-label="Close"]');
    assert.equal(await hasEl(".bot-proactivity-model .model-fast-badge"), false);
    await saveBotSheet();
    await until(
        () =>
            pro()?.model === "faux/faux-2" &&
            pro()?.thinking === "high" &&
            pro()?.speed === "normal",
        "per-bot proactivity model, thinking and explicit normal saved",
    );

    // Clearing ONLY Proactivity model preserves explicit proactivityThinking (MAJOR 1).
    await openBotProactivity(bot.id);
    await click(".bot-proactivity-model .bot-model-trigger");
    assert.ok(await ui.page.waitFor({ selector: ".bot-model-subsheet" }));
    await clickText('.bot-model-subsheet [role="option"]', "Use global Proactivity model");
    await saveBotSheet();
    await until(
        () => pro()?.model === undefined && pro()?.thinking === "high" && pro()?.speed === "normal",
        "clearing Proactivity model preserves explicit thinking and speed",
    );
    await openBotProactivity(bot.id);
    await click(".bot-proactivity-model .bot-model-trigger");
    assert.ok(await ui.page.waitFor({ selector: ".bot-model-subsheet .bot-thinking-pill" }));
    await click(".bot-model-subsheet .bot-thinking-pill");
    await click(".bot-model-subsheet .bot-thinking-reset-btn");
    await clickText(".bot-model-subsheet .text-action", "Use global speed");
    await click('.bot-model-subsheet [aria-label="Close"]');
    await saveBotSheet();
    await until(
        () =>
            pro()?.model === undefined &&
            pro()?.thinking === undefined &&
            pro()?.speed === undefined,
        "per-bot proactivity overrides cleared",
    );
    await ui.app.setFunctionModel(owner(ui.app), "proactivitySpeed", null);
});

test(
    "Settings → Task models uses BotModelPickerModal with custom defaultLabel search",
    real,
    async () => {
        await ui.ready;
        await ui.page.navigate(`${ui.base}/`);
        await ui.page.evaluate(
            `(await import("/sessions/stream/store.js")).openSettings("task-models")`,
        );
        assert.ok(await ui.page.waitFor({ selector: 'button[data-setting="proactivityModel"]' }));
        const row = await ui.inPage<Record<string, unknown>>(`
            const title = [...document.querySelectorAll(".settings-row-title")].find((t) => t.textContent.trim() === "Proactivity model");
            return JSON.stringify({
                icon: Boolean(title?.querySelector("svg.icon")),
                advice: /light model is enough.*semi-capable model/.test(title?.closest(".settings-row")?.textContent ?? ""),
                noInputs: ["titleModel", "compactionModel", "proactivityModel"].every((k) => !document.querySelector('input[data-setting="' + k + '"]')),
                noLegacySummarySelect: !document.querySelector('select[data-setting="compactionThinking"]') && ![...document.querySelectorAll(".settings-row-title")].some((t) => /Summary reasoning/.test(t.textContent)),
            });
        `);

        assert.deepEqual(row, {
            icon: true,
            advice: true,
            noInputs: true,
            noLegacySummarySelect: true,
        });
        await click('button[data-setting="titleModel"]');
        assert.ok(await ui.page.waitFor({ selector: ".bot-model-subsheet" }));
        await ui.page.type({ selector: '.bot-model-subsheet input[type="search"]' }, "Off");
        const offMatch = await ui.inPage<{ options: string[]; noMatchNote: boolean }>(`
            return JSON.stringify({
                options: [...document.querySelectorAll('.bot-model-subsheet [role="option"]')].map((el) => el.textContent.trim()),
                noMatchNote: (document.querySelector('.bot-model-subsheet')?.textContent ?? "").includes("No model matches"),
            });
        `);

        assert.deepEqual(offMatch, { options: ["Off"], noMatchNote: false });
        await click('.bot-model-subsheet [role="option"]');
        assert.equal(await hasEl(".settings-savebar"), false, "picking Off when blank stays clean");

        // Summary model: Thinking inside picker even when model is blank; no Fast toggle.
        await click('button[data-setting="compactionModel"]');
        await pickSubsheetThinking("medium");
        assert.equal(await hasEl(".bot-model-subsheet .model-fast"), false, "Summary has no Fast");
        await click('.bot-model-subsheet [aria-label="Close"]');

        // Proactivity model: Fast bolt hidden on inherited blank model, shown on confirmed Fast model, hidden on unsupported.
        const fastBolt = 'button[data-setting="proactivityModel"] .model-fast-badge';

        await click('button[data-setting="proactivityModel"]');
        await pickSubsheetThinking("low");
        await click(".bot-model-subsheet .model-fast");
        await click('.bot-model-subsheet [aria-label="Close"]');
        assert.equal(await hasEl(fastBolt), false, "inherited blank model omits Fast bolt");
        await click('button[data-setting="proactivityModel"]');
        await click('.bot-model-subsheet .list-item[title^="faux/codex/gpt-5.4"]');
        assert.equal(await hasEl(fastBolt), true, "confirmed Fast model shows Fast bolt");
        await click('button[data-setting="proactivityModel"]');
        await click('.bot-model-subsheet .list-item[title^="faux/faux-2"]');
        assert.equal(await hasEl(fastBolt), false, "unsupported model omits Fast bolt");
        await click(".settings-savebar .button.primary");
        const fn = () => ui.app.config.functionModels;

        await until(
            () =>
                fn().compactionThinking === "medium" &&
                fn().proactivityModel === "faux/faux-2" &&
                fn().proactivityThinking === "low" &&
                fn().proactivitySpeed === "fast",
            "global Summary thinking and Proactivity model/thinking/speed saved",
        );
    },
);

test(
    "Settings → Images → Vision model filters strictly to image-capable models",
    real,
    async () => {
        await ui.ready;
        await ui.page.navigate(`${ui.base}/`);
        await ui.page.evaluate(
            `(await import("/sessions/stream/store.js")).openSettings("function-models")`,
        );
        assert.ok(await ui.page.waitFor({ selector: 'button[data-setting="visionModel"]' }));
        await click('button[data-setting="visionModel"]');
        assert.ok(await ui.page.waitFor({ selector: ".bot-model-subsheet" }));
        const visionOptions = await ui.inPage<string[]>(`
            return JSON.stringify(
                [...document.querySelectorAll('.bot-model-subsheet [role="option"]')].map((el) => el.getAttribute("title") || el.textContent.trim())
            );
        `);

        assert.equal(visionOptions[0], "Use bot’s model");
        assert.ok(visionOptions.some((t) => t.startsWith("faux/faux-vision")));
        assert.equal(
            visionOptions.some((t) => t.startsWith("faux/faux-1") || t.startsWith("faux/faux-2")),
            false,
            "non-image models excluded from Vision picker",
        );
        await click('.bot-model-subsheet .list-item[title^="faux/faux-vision"]');
        await click(".settings-savebar .button.primary");
        await until(
            () => ui.app.config.functionModels.visionModel === "faux/faux-vision",
            "visionModel saved",
        );
    },
);
