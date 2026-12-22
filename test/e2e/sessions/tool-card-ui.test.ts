import assert from "node:assert/strict";
import { test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import {
    lastText,
    loadTools,
    newSession,
    owner,
    say,
    scriptedModel,
    until,
} from "../../helpers.ts";
import { real, uiFixture } from "../../ui.ts";

const CARD = {
    op: "upsert",
    sourceKey: "ci:deploy",
    category: "decision",
    title: "Ship the release?",
    artifactId: "deploy-log",
    blocks: [
        { type: "header", title: "Release 1.4", badge: "ready", tone: "ok" },
        { type: "key-value", rows: [{ label: "Branch", value: "main", mono: true }] },
        { type: "kpi-row", items: [{ label: "Tests", value: "412", delta: "+3", tone: "ok" }] },
        {
            type: "action-bar",
            actions: [
                { id: "pin", label: "Pin it", kind: "pin" },
                { id: "chat", label: "See chat", kind: "open-session" },
                { id: "log", label: "Open log", kind: "open-artifact" },
            ],
        },
        { type: "checklist", items: [{ id: "notes", label: "Release notes", done: false }] },
        { type: "draft", title: "Release note", text: `Hello team,\n${"ship it. ".repeat(40)}` },
    ],
};
const LARGE_CARD = {
    op: "upsert",
    sourceKey: "ci:large",
    category: "dashboard",
    surface: "receipt",
    title: "Oversized dashboard",
    blocks: [
        { type: "header", title: "Oversized dashboard", badge: "big", tone: "info" },
        {
            type: "key-value",
            rows: Array.from({ length: 16 }, (_, i) => ({
                label: `Row ${i + 1}`,
                value: `v${i + 1}-${"x".repeat(260)}`,
            })),
        },
    ],
};
const ui = uiFixture({
    model: scriptedModel(
        (request) => {
            const text = lastText(request as never).text;

            if (text === "post card") {
                return fauxAssistantMessage([fauxToolCall("radar_card", CARD as never)], {
                    stopReason: "toolUse",
                });
            }

            if (text === "post large") {
                return fauxAssistantMessage([fauxToolCall("radar_card", LARGE_CARD as never)], {
                    stopReason: "toolUse",
                });
            }

            return fauxAssistantMessage("Posted.");
        },
        { pace: false },
    ),
});
const card = ".transcript .radar-card";
const head = `${card} .radar-card-head`;
const log = `${head} [data-kind="open-artifact"]`;
const see = (condition: string, label: string) =>
    until(() => ui.inPage<boolean>(`return JSON.stringify(Boolean(${condition}));`), label, 15_000);
const click = (selector: string) =>
    ui.page.evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);

async function checkAndPin() {
    // The stored checklist is block 4, not 3: the hidden bar must not shift the mutation target.
    await see(`!document.querySelector('${card} .radar-checklist input').disabled`, "hydrated");
    const pin = `${head} [data-kind="pin"]`;

    const duplicate = `${card} :is(.radar-blocks > .radar-actions, [data-kind="open-session"])`;
    const pinIcon = `${pin}[aria-label="Pin it"][aria-pressed="false"] svg`;
    const logIcon = `${log}[aria-label="Open log"][title="Open log"] svg`;

    assert.equal(await ui.page.evaluate(`!!document.querySelector('${duplicate}')`), "false");
    await see(`document.querySelector('${pinIcon}')`, "pin icon");
    await see(`document.querySelector('${logIcon}')`, "log icon");
    await click(`${card} .radar-checklist input`);
    await see(`document.querySelector('${card} .radar-check[data-done="true"]')`, "checked");
    await click(pin);
    await see(
        `document.querySelector('${pin}[aria-label="Unpin"][aria-pressed="true"]')`,
        "pinned with Unpin label",
    );
}

test(
    "a radar_card call shows its card outside the folded calls, live across a reload, and goes with its module",
    real,
    async () => {
        await ui.ready;
        const chat = await newSession(ui.app);

        await loadTools(ui.app, chat, "radar_card");
        await say(ui.app, chat, "post card");
        await ui.page.navigate(`${ui.base}/s/${chat}`);
        await see(`document.querySelector('${card}')`, "the card");

        // Outside the folded group, right after it, with five visible blocks and standard actions only in the head.
        assert.equal(
            await ui.inPage<string>(
                `const card = document.querySelector('${card}'); return JSON.stringify([
                Boolean(card.closest('.activity')),
                card.previousElementSibling?.matches('.activity') ?? false,
                ['.radar-header', '.radar-kv', '.radar-kpis', '.radar-checklist', '.radar-draft']
                    .filter((part) => card.querySelector(part)).length,
                card.querySelector('.radar-header .radar-badge').textContent,
                card.dataset.surface,
            ].join());`,
            ),
            "false,true,5,ready,default",
        );

        await checkAndPin();

        // The draft opens and folds, and copies its whole text with feedback.
        const draft = `${card} .radar-draft`;

        await see(`document.querySelector('${draft}[data-open="false"]')`, "folded draft");
        await click(`${draft} .radar-actions button:not([data-kind])`);
        await see(
            `document.querySelector('${draft}[data-open="true"] .radar-draft-text').textContent.endsWith('ship it. ')`,
            "open draft",
        );
        await ui.page.evaluate(`
            window.__copied = null;
            Object.defineProperty(navigator, "clipboard", {
                configurable: true,
                value: { writeText: async (text) => { window.__copied = text; } },
            });
        `);
        await click(`${draft} [data-kind="copy"]`);
        await see(
            `document.querySelector('${draft} [data-kind="copy"]').textContent === 'Copied' && window.__copied.startsWith('Hello team,')`,
            "copied",
        );
        await click(`${draft} .radar-actions button:not([data-kind])`);
        await see(`document.querySelector('${draft}[data-open="false"]')`, "folded again");

        // open-artifact runs: it opens the card's artifact viewer in the chat that published it.
        await click(log);
        await see(
            `JSON.stringify((({ id, conversationId }) => [id, conversationId])((await import('/sessions/stream/store.js')).store.state.sheet?.target ?? {})) === '["deploy-log",${chat}]'`,
            "artifact viewer",
        );

        // An oversized card (>4,000 chars JSON) still survives projection truncation and hydrates on reload.
        assert.ok(JSON.stringify(LARGE_CARD).length > 4000);
        await say(ui.app, chat, "post large");
        await ui.page.navigate(`${ui.base}/s/${chat}`);
        await see(
            `document.querySelector('${card}[data-pinned="true"] .radar-check[data-done="true"] input:checked')`,
            "pinned and checked after a reload",
        );
        await see(
            `[...document.querySelectorAll('${card}')].some((el) => el.querySelector('.radar-title')?.textContent === 'Oversized dashboard' && el.dataset.surface === 'receipt' && getComputedStyle(el.querySelector('.radar-kv')).borderTopStyle === 'dashed' && el.querySelectorAll('.radar-kv dt').length === 16)`,
            "oversized receipt card hydrated after reload",
        );

        // Turning the module off takes the card away and leaves the call's row.
        await ui.app.setExtensionEnabled(owner(ui.app), "nadi-radar.ts", false);
        await see(
            `!document.querySelector('${card}') && document.querySelector('.transcript .activity') && !document.querySelector('.transcript .error-box')`,
            "the plain row stays",
        );
        await ui.app.setExtensionEnabled(owner(ui.app), "nadi-radar.ts", true);
        await see(`document.querySelector('${card}')`, "the card again");
    },
);
