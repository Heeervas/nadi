// Settings → Bots through the real page and routes: one Save changes several bots' agent files and Om's chat, a row's
// chip changes its bot alone, a bot that fails keeps its edit with the server's reason, a bot sheet opened over a dirty
// page leaves the draft and refreshes the rest, and the Auto-equip button starts Auto-equip once.
import { context, home, openApp, owner, root, scriptedModel, until, work } from "../../helpers.ts";
import { real, uiFixture } from "../../ui.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { before, test } from "node:test";
import type { ConversationId } from "@earendil-works/pi-durable";
import type {
    ClassifyRequest,
    ClassifyResult,
} from "../../../src/server/nadi/function-models/classify.ts";
import { TurnsDoc } from "../../../src/server/storage/docs.ts";

const model = scriptedModel();

Object.assign(model.getModel("faux-2")!, { reasoning: true });
const agents = join(home, ".agents", "agents");

const data = join(root, "settings-bots");

mkdirSync(agents, { recursive: true });
// Om moves onto its own agent file, as every install has it now.
await (await openApp(model, data, undefined, { mainBot: true })).close();
writeFileSync(
    join(agents, "om.md"),
    `---\nname: Om\nmain: true\nnadiFolder: ${work}\n---\nMain.\n`,
);
const ui = uiFixture({
    model,
    dataDir: data,
    open: { mainBot: true, hostCutoverUntil: new Date(Date.now() + 600_000).toISOString() },
});
const ids: Record<string, ConversationId> = {};
const files: Record<string, string> = {};
const skip = real.skip || (spawnSync("getfattr", ["--version"]).status !== 0 && "needs getfattr");

before(async () => {
    await ui.ready;

    if (real.skip) {
        return;
    }

    for (const name of ["ada", "bea"]) {
        files[name] = join(agents, `${name}.md`);
        writeFileSync(
            files[name],
            `---\nname: ${name}\nnoidFolder: ${work}\nmodel: faux/faux-1\n---\nFixture.\n`,
        );
    }

    await ui.app.bots.syncAgentFiles();

    for (const { conversationId, bot } of ui.app.bots.list()) {
        ids[bot.main === true ? "om" : bot.name] = conversationId;
    }

    ui.app.config.setFunctionModel("classifyModel", "fake/classifier");
    ui.app.classifier.classify = async (request: ClassifyRequest) =>
        ({
            status: "answered",
            model: "fake/classifier",
            answers: {},
            refused: [],
        }) as ClassifyResult;
    await ui.page.setViewport({ width: 1280, height: 800, scale: 1, mobile: false });
    await ui.page.navigate(`${ui.base}/`);
    await openBots();
});

const run = (script: string) => ui.page.evaluate(script);
const text = (selector: string) =>
    ui.inPage<string>(
        `return JSON.stringify(document.querySelector(${JSON.stringify(selector)})?.textContent ?? "")`,
    );
const row = (name: string) => `.bots-row[data-bot-id="${ids[name]}"]`;
const click = (selector: string) =>
    run(`document.querySelector(${JSON.stringify(selector)}).click()`);
const store = `(await import("/sessions/stream/store.js"))`;

async function openBots() {
    await run(`${store}.openSettings("bots")`);
    assert.ok(await ui.page.waitFor({ selector: row("om") }));
}

/** Open a chip's picker, then pick a model, or a thinking level in it (the picker stays open for Thinking). */
async function pick(
    chip: string,
    { modelKey, thinking }: { modelKey?: string; thinking?: string },
) {
    await click(chip);
    assert.ok(await ui.page.waitFor({ selector: ".bot-model-subsheet" }));

    if (modelKey) {
        await click(
            `.bot-model-subsheet .list-item[title^="${modelKey} "], .bot-model-subsheet .list-item[title="${modelKey}"]`,
        );
        await until(async () => !(await text(".bot-model-subsheet")), "the picker to close");
    }

    if (thinking) {
        await click(".bot-model-subsheet .bot-thinking-pill");
        await click(`.bot-model-subsheet .thinking-effort-stop[data-level="${thinking}"]`);
        await run(`document.querySelector('.bot-model-subsheet [aria-label="Close"]')?.click()`);
        await until(async () => !(await text(".bot-model-subsheet")), "the picker to close");
    }
}

async function save(words = "Saved") {
    await click(".settings-savebar .button.primary");
    await until(async () => (await text(".settings-savebar")).includes(words), words);
}

const nadiLine = (name: string) => readFileSync(files[name]!, "utf8").match(/^nadi: .*$/m)?.[0];

test(
    "one Save sets Model and Thinking on every ticked bot, Om included; a row's chip changes its bot alone",
    { skip },
    async () => {
        await click('.bots-bar input[aria-label="Select all"]');
        await click(".bots-bar .model-chip");
        assert.ok(await ui.page.waitFor({ selector: ".bot-model-subsheet" }));
        assert.match(await text(".bot-model-subsheet"), /faux-2/);
        // Om is ticked with others: the default is offered, for them.
        assert.match(await text(".bot-model-subsheet"), /Use default model/);
        await run(`document.querySelector('.bot-model-subsheet [aria-label="Close"]').click()`);
        await pick(".bots-bar .model-chip", { modelKey: "faux/faux-2" });
        await pick(".bots-bar .model-chip", { thinking: "high" });
        assert.match(await text(row("ada")), /faux-1 → faux-2 · high/);
        await save();
        assert.equal(nadiLine("ada"), "nadi: { model: faux/faux-2, thinking: high }");
        assert.equal(nadiLine("bea"), "nadi: { model: faux/faux-2, thinking: high }");
        const om = await ui.app.agentState(ids.om!);

        assert.deepEqual([om?.model?.modelId, om?.thinkingLevel], ["faux-2", "high"]);

        // Reopened, the page reads the saved values; a row's chip then changes that bot only.
        await run(`${store}.closeSettings()`);
        await openBots();
        assert.match(
            await ui.inPage<string>(
                `return JSON.stringify(document.querySelector('${row("ada")} .model-chip').ariaLabel)`,
            ),
            /faux-2.*thinking high/i,
        );
        await pick(`${row("ada")} .model-chip`, { thinking: "medium" });
        await save();
        assert.equal(nadiLine("ada"), "nadi: { model: faux/faux-2, thinking: medium }");
        assert.equal(nadiLine("bea"), "nadi: { model: faux/faux-2, thinking: high }");

        // Ada and Om back to the default Thinking and speed: Ada follows it, Om has none and keeps its own.
        const settings = `JSON.stringify((await ${store}.api("bots/settings")).bots.map((b) => [b.id, b.thinking.value, b.speed]))`;

        await run(
            `${store}.api("bots/settings", { changes: [{ id: ${ids.ada}, patch: { speed: "normal" } }] })`,
        );
        await run(`${store}.closeSettings()`);
        await openBots();
        await click(`${row("ada")} .bot-check input`);
        await click(`${row("om")} .bot-check input`);
        await click(".bots-bar .model-chip");
        await click(".bot-model-subsheet .bot-thinking-pill");
        await click(".bot-model-subsheet .bot-thinking-reset-btn");
        await click(".bot-model-subsheet .label-info .text-action");
        assert.match(
            await text(row("ada")),
            /faux-2 · medium → faux-2 · default thinking · default speed/,
        );
        await run(`document.querySelector('.bot-model-subsheet [aria-label="Close"]').click()`);
        await save();
        assert.equal(nadiLine("ada"), "nadi: { model: faux/faux-2, thinking: null }");
        assert.deepEqual(
            JSON.parse(await run(settings)).filter(([id]: [number]) => id !== ids.bea),
            [
                [ids.om, "high", "normal"],
                [ids.ada, null, null],
            ],
        );
    },
);

test(
    "More → Selected sets one recipient on every ticked bot and keeps their others",
    { skip },
    async () => {
        // More → Selected over two lists: the shared recipient is on, one only Ada has is partial; a tap adds it to both.
        await run(`${store}.api("bots/settings", { changes: [
        { id: ${ids.ada}, patch: { delegates: ["cy", "x1"] } },
        { id: ${ids.bea}, patch: { delegates: ["cy", "x2"] } }] })`);
        await run(`${store}.closeSettings()`);
        await openBots();
        await click(`${row("ada")} .bot-check input`);
        await click(`${row("bea")} .bot-check input`);
        await click(".bots-bar > .button.small");
        const chip = (name: string) => `.bot-recipient-chips .chip[data-key="${name}"]`;
        const pressed = (name: string) =>
            run(`document.querySelector('${chip(name)}').getAttribute("aria-pressed")`);

        assert.ok(await ui.page.waitFor({ selector: chip("cy") }));
        assert.deepEqual([await pressed("cy"), await pressed("x1")], ["true", "mixed"]);
        await click(chip("x1"));
        assert.equal(await pressed("x1"), "true");
        await run(`document.querySelector('.bot-subsheet-overlay [aria-label="Close"]').click()`);
        await save();
        assert.match(readFileSync(files.bea!, "utf8"), /delegates:\n {2}- cy\n {2}- x1\n {2}- x2/);
        assert.match(readFileSync(files.ada!, "utf8"), /delegates:\n {2}- cy\n {2}- x1\n---/);
        await run(`${store}.closeSettings()`);
        await openBots();
        await click(`${row("ada")} .bot-check input`);
        await click(`${row("bea")} .bot-check input`);
        await click(".bots-bar > .button.small");
        assert.ok(await ui.page.waitFor({ selector: chip("x2") }));
        assert.deepEqual([await pressed("x1"), await pressed("x2")], ["true", "mixed"]);
        await run(`document.querySelector('.bot-subsheet-overlay [aria-label="Close"]').click()`);

        // Ada (Selected) with Om (All): More shows nothing lit; Selected only shows the chips; a tap gives Om a list.
        await click(`${row("bea")} .bot-check input`);
        await click(`${row("om")} .bot-check input`);
        await click(".bots-bar > .button.small");
        const more = ".bot-subsheet-overlay";

        assert.ok(await ui.page.waitFor({ selector: `${more} .segmented` }));
        assert.equal(await text(`${more} .segmented .on`), "");
        await run(
            `[...document.querySelectorAll("${more} .segmented button")].find((b) => b.textContent.trim() === "Selected").click()`,
        );
        assert.ok(await ui.page.waitFor({ selector: chip("x1") }));
        assert.equal(await text(".settings-savebar"), "");
        assert.equal(await pressed("x1"), "mixed");
        await click(chip("x1"));
        await run(`document.querySelector('${more} [aria-label="Close"]').click()`);
        await save();
        assert.match(readFileSync(join(agents, "om.md"), "utf8"), /delegates:\n {2}- x1\n/);
        assert.match(readFileSync(files.ada!, "utf8"), /delegates:\n {2}- cy\n {2}- x1\n---/);
        assert.doesNotMatch(await text(row("om")), /delegates/);
    },
);

test(
    "More → Proactivity model sets and clears on Om and file bots without touching ordinary model",
    { skip },
    async () => {
        const proOf = (name: string) => ui.app.sessionMeta(ids[name]!)?.bot?.proactivity;

        await run(`${store}.closeSettings()`);
        await openBots();
        await click(`${row("ada")} .bot-check input`);
        await click(`${row("om")} .bot-check input`);
        await click(".bots-bar > .button.small");
        const trigger = '.bot-subsheet-overlay .bot-model-trigger[aria-label="Proactivity model"]';

        assert.ok(await ui.page.waitFor({ selector: trigger }));
        await click(trigger);
        assert.ok(await ui.page.waitFor({ selector: ".bot-model-subsheet" }));
        await click('.bot-model-subsheet .list-item[title^="faux/faux-2"]');
        await until(async () => !(await text(".bot-model-subsheet")), "picker closed");
        // Reopen to stage Proactivity thinking on both Om and Ada without touching ordinary model.
        await click(trigger);
        assert.ok(await ui.page.waitFor({ selector: ".bot-model-subsheet .bot-thinking-pill" }));
        await click(".bot-model-subsheet .bot-thinking-pill");
        await click('.bot-model-subsheet .thinking-effort-stop[data-level="high"]');
        await run(`document.querySelector('.bot-model-subsheet [aria-label="Close"]').click()`);
        await until(async () => !(await text(".bot-model-subsheet")), "picker closed");
        await run(`document.querySelector('.bot-subsheet-overlay [aria-label="Close"]').click()`);
        assert.match(await text(row("ada")), /proactivity model global model → faux-2/);
        assert.match(await text(row("ada")), /proactivity thinking global → high/);
        assert.match(await text(row("om")), /proactivity thinking global → high/);
        await save();
        assert.deepEqual([proOf("om")?.model, proOf("om")?.thinking], ["faux/faux-2", "high"]);
        assert.deepEqual([proOf("ada")?.model, proOf("ada")?.thinking], ["faux/faux-2", "high"]);
        assert.equal(nadiLine("ada"), "nadi: { model: faux/faux-2, thinking: null }");

        // Heterogeneous Mixed reset (Om on reasoning faux-2 + high, Bea on non-reasoning faux-1 + null) + proactivitySpeed stage/clear.
        await ui.app.setFunctionModel(owner(ui.app), "proactivitySpeed", "fast");
        await ui.app.attention.botProactivity(owner(ui.app), ids.bea!, { model: "faux/faux-1" });
        await run(`${store}.closeSettings()`);
        await openBots();
        await click(`${row("om")} .bot-check input`);
        await click(`${row("bea")} .bot-check input`);
        await click(".bots-bar > .button.small");
        assert.match(await text(trigger), /Mixed/);
        await click(trigger);
        assert.ok(await ui.page.waitFor({ selector: ".bot-model-subsheet .bot-thinking-pill" }));
        await click(".bot-model-subsheet .bot-thinking-pill");
        await click(".bot-model-subsheet .bot-thinking-reset-btn");
        await click(".bot-model-subsheet .model-fast");
        await run(
            `[...document.querySelectorAll('.bot-model-subsheet [role="option"]')].find((el) => el.textContent.includes("Use global Proactivity model")).click()`,
        );
        await until(async () => !(await text(".bot-model-subsheet")), "picker closed");
        await run(`document.querySelector('.bot-subsheet-overlay [aria-label="Close"]').click()`);
        assert.match(await text(row("om")), /proactivity model faux-2 → global model/);
        assert.match(await text(row("om")), /proactivity thinking high → global/);
        assert.match(await text(row("om")), /proactivity speed global → normal/);
        const disambiguated = await ui.inPage<string>(`
            const { proactivityModelLine } = await import("/shell/sheets/settings-bots-page.js");
            return JSON.stringify(proactivityModelLine(
                "spartan-route/codex/gpt-6.3-astra-412kcontext",
                "openai/gpt-6.3-astra",
            ));
        `);

        assert.equal(
            disambiguated,
            "proactivity model spartan-route/codex/gpt-6.3-astra-412kcontext → openai/gpt-6.3-astra",
        );
        await save();
        assert.deepEqual(
            [proOf("om")?.model, proOf("om")?.thinking, proOf("om")?.speed],
            [undefined, undefined, "normal"],
        );
        // Clear explicit proactivitySpeed back to global fallback via "Use global speed".
        await click(".bots-bar > .button.small");
        await click(trigger);
        await run(
            `[...document.querySelectorAll('.bot-model-subsheet .text-action')].find((el) => el.textContent.includes("Use global speed")).click()`,
        );
        await run(`document.querySelector('.bot-model-subsheet [aria-label="Close"]').click()`);
        await run(`document.querySelector('.bot-subsheet-overlay [aria-label="Close"]').click()`);
        assert.match(await text(row("om")), /proactivity speed normal → global/);
        await save();
        assert.equal(proOf("om")?.speed, undefined);
        await ui.app.setFunctionModel(owner(ui.app), "proactivitySpeed", null);
    },
);

test(
    "bots that fail keep their edit and reason; Save from the leave dialog stays",
    { skip },
    async () => {
        const guest = ui.app.config.addUser("Guest", "guest");

        // Bea's and Om's main chats are driven by a guest: the server refuses their Model and Thinking.
        for (const id of [ids.bea!, ids.om!]) {
            await ui.app.harness.commit(async (tx) => {
                Object.assign(await tx.doc(TurnsDoc, id), {
                    on: true,
                    driver: guest.user.id,
                    asks: [],
                });
            }, context);
        }

        await click('.bots-bar input[aria-label="Select all"]');
        await pick(".bots-bar .model-chip", { thinking: "low" });
        await save("2 changes not saved");
        assert.equal(nadiLine("ada"), "nadi: { model: faux/faux-2, thinking: low }");
        assert.equal(nadiLine("bea"), "nadi: { model: faux/faux-2, thinking: high }");
        assert.match(await text(`${row("bea")} .error`), /Guest is driving/);
        assert.match(await text(`${row("om")} .error`), /Guest is driving/);
        assert.equal(await text(`${row("ada")} .error`), "");

        // Leaving asks; its Save fails again, so the page stays.
        await run(`${store}.openSettings("appearance")`);
        const dialog = '[role="dialog"][aria-label="Save changes to Bots?"]';

        assert.ok(await ui.page.waitFor({ selector: dialog }));
        await run(
            `[...document.querySelectorAll('${dialog} .button')].find((b) => b.textContent.trim() === "Save").click()`,
        );
        await until(async () => !(await text(dialog)), "the dialog to close");
        assert.equal(await run(`${store}.store.state.settings.page`), "bots");
        assert.match(await text(".settings-savebar"), /2 changes not saved/);

        // A bot's sheet over the dirty page: the draft stays, and a clean field changed meanwhile shows fresh.
        await click(`${row("ada")} [aria-label="Open ada"]`);
        assert.ok(await ui.page.waitFor({ selector: ".bot-sheet" }));
        await ui.app.attention.botProactivity(owner(ui.app), ids.ada!, {
            pulse: true,
            trust: "autonomous",
        });
        await run(`${store}.store.set({ sheet: null })`);
        await until(
            async () => (await text(`${row("ada")} .bots-row-level`)).includes("High"),
            "the fresh level",
        );
        assert.match(await text(`${row("bea")} .error`), /Guest is driving/);
        assert.match(await text(".settings-savebar"), /changes/);

        // Bea, ticked alone with her edit, is retired from her sheet: her tick and edit go with her row.
        while ((await text(".bots-count")) !== "0 selected") {
            await click('.bots-bar input[aria-label="Select all"]');
        }

        await click(`${row("bea")} .bot-check input`);
        await click(`${row("bea")} [aria-label="Open bea"]`);
        assert.ok(await ui.page.waitFor({ selector: ".bot-sheet" }));
        await ui.app.bots.setRetired(owner(ui.app), ids.bea!, true);
        await run(`${store}.store.set({ sheet: null })`);
        await until(async () => !(await text(row("bea"))), "Bea's row to go");
        assert.equal(await text(".bots-count"), "0 selected");
        assert.equal(
            await run(`String(document.querySelector(".bots-bar .model-chip").disabled)`),
            "true",
        );
        // Only Om's edit is left, and it still fails.
        await save("1 change not saved");
    },
);

test("Auto-equip opens the bot's sheet and starts once", { skip }, async () => {
    await run(`window.recommends = 0; const f = window.fetch; window.fetch = (u, o) => {
        if (String(u).endsWith("/recommend")) window.recommends += 1; return f(u, o); }`);
    await click(`${row("ada")} [aria-label="Auto-equip ada"]`);
    assert.ok(await ui.page.waitFor({ selector: '[data-part="auto-equip"]' }));
    await until(
        async () => (await run("String(window.recommends)")) === "1",
        "one Auto-equip request",
    );
    await click("#bot-tab-skills");
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(await run("String(window.recommends)"), "1");
});
