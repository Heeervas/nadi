import assert from "node:assert/strict";
import { before, test } from "node:test";
import type { ConversationId } from "@earendil-works/pi-durable";
import { newSession, owner, until } from "../../helpers.ts";
import { MOUSE, real, uiFixture } from "../../ui.ts";

const ui = uiFixture({ args: MOUSE });
const DESKTOP = { width: 1280, height: 800, scale: 1, mobile: false };
const PAGE_TARGET = "page:nadi-apps:apps";
const pane = (id: number | string) => `.session-pane[data-id="${id}"]`;
const see = async (selector: string) => assert.ok(await ui.page.waitFor({ selector }), selector);
const evaluate = (code: string) => ui.page.evaluate(code);
const wait = (code: string, label: string) =>
    until(async () => (await evaluate(code)) === "true", label);
const tap = (selector: string) =>
    evaluate(`document.querySelector(${JSON.stringify(selector)}).click(); return "ok"`);

let chat: ConversationId;

before(async () => {
    await ui.ready;

    if (real.skip) {
        return;
    }

    const me = owner(ui.app);

    await ui.app.setExtensionEnabled(me, "nadi-apps.ts", true);
    chat = await newSession(ui.app);
    await ui.app.commands.updateSession(chat, me, { title: "Work chat" });
});

test(
    "docking an extension page renders beside chat, preserves focus without hijacking Escape, and honors Back dirty-form veto on /?page=",
    real,
    async () => {
        await ui.page.setViewport(DESKTOP);
        await ui.page.navigate(`${ui.base}/s/${chat}`);
        await see(".pane .composer textarea");
        await see('.rail-ext[title="Apps"]');

        // Open full-screen extension page and dock it via generic "Open to the side".
        await tap('.rail-ext[title="Apps"]');
        await see('.ext-page[data-module="nadi-apps"] .board-head');
        await tap('.ext-page[data-module="nadi-apps"] [aria-label="Open to the side"]');

        await see(`${pane(chat)}[data-active="true"] .composer textarea`);
        await see(`${pane(PAGE_TARGET)} .ext-page-pane[data-module="nadi-apps"]`);
        await wait(
            `!document.querySelector('${pane(PAGE_TARGET)} .board-head') && document.querySelector('${pane(PAGE_TARGET)} .pane-head-name')?.textContent === 'Apps'`,
            "docked page uses pane header without duplicate board head",
        );

        // Escape must not close or hijack the docked extension page.
        await ui.page.press("Escape");
        await wait(
            `Boolean(document.querySelector('${pane(chat)}') && document.querySelector('${pane(PAGE_TARGET)}'))`,
            "Escape keeps both panes open while chat is focused",
        );

        // Focusing the docked page pane moves the focus ring without hijacking Escape.
        await tap(`${pane(PAGE_TARGET)} .pane-head-tab`);
        await see(`${pane(PAGE_TARGET)}[data-active="true"]`);
        await wait(
            `location.search === '?page=nadi-apps:apps' && !document.querySelector('${pane(chat)}[data-active="true"]')`,
            "focus ring and route follow docked page pane",
        );
        await ui.page.press("Escape");
        await wait(
            `Boolean(document.querySelector('${pane(PAGE_TARGET)}[data-active="true"]'))`,
            "Escape does not close docked page pane when focused",
        );

        // Reload ON /?page=... keeps both panes and honors Back dirty-form veto + clean Home navigation.
        await ui.page.navigate(`${ui.base}/?page=nadi-apps:apps`);
        await see(
            `${pane(PAGE_TARGET)}[data-active="true"] .ext-page-pane[data-module="nadi-apps"]`,
        );
        await tap(`${pane(PAGE_TARGET)} .pane-head-tab`);
        await evaluate(
            `(await import("/sessions/stream/store.js")).openSettings("function-models"); return "ok"`,
        );
        await see('input[data-setting="visionTimeoutSec"]');
        await evaluate(`
            const input = document.querySelector('input[data-setting="visionTimeoutSec"]');
            input.value = "45";
            input.dispatchEvent(new Event("input", { bubbles: true }));
            return "ok";
        `);
        await see(".settings-savebar");
        await wait(`(history.state?.pocket?.layers ?? 0) > 0`, "Settings back layer recorded");
        await evaluate(`history.back(); return "ok"`);
        const leave = '[role="dialog"][aria-label="Save changes to Images?"]';

        await see(leave);
        assert.equal(await evaluate(`location.search`), "?page=nadi-apps:apps");
        await evaluate(
            `[...document.querySelectorAll(${JSON.stringify(`${leave} .button`)})].find((b) => b.textContent.trim() === "Discard").click(); return "ok"`,
        );
        await wait(
            `!document.querySelector('.settings-overlay') && location.search === '?page=nadi-apps:apps'`,
            "discarding closes Settings and keeps /?page= route",
        );
        await evaluate(`(await import("/sessions/stream/store.js")).navigate(null); return "ok"`);
        await wait(
            `location.pathname === '/' && location.search === ''`,
            "navigating Home clears /?page= from URL",
        );
    },
);

test(
    "persisted docked page survives reload, shows disabled-extension fallback, and closes cleanly",
    real,
    async () => {
        const me = owner(ui.app);

        await ui.page.setViewport(DESKTOP);
        await ui.page.navigate(`${ui.base}/s/${chat}`);
        await see(`${pane(chat)}[data-active="true"] .composer textarea`);
        await see(`${pane(PAGE_TARGET)} .ext-page-pane[data-module="nadi-apps"]`);

        await ui.app.setExtensionEnabled(me, "nadi-apps.ts", false);
        await see(`${pane(PAGE_TARGET)} .ext-page-fallback button`);
        await ui.page.navigate(`${ui.base}/s/${chat}`);
        await see(`${pane(PAGE_TARGET)} .ext-page-fallback button`);
        await wait(
            `document.querySelector('${pane(PAGE_TARGET)} .ext-page-fallback')?.textContent.includes('This extension is off.')`,
            "persisted disabled extension shows clean fallback",
        );

        await tap(`${pane(PAGE_TARGET)} .ext-page-fallback button`);
        await wait(
            `!document.querySelector('${pane(PAGE_TARGET)}') && !document.querySelector('.pane-mosaic') && Boolean(document.querySelector('.pane .composer textarea'))`,
            "Close pane restores single-pane chat",
        );
        const saved = await ui.inPage<{ version: number; root: { tabs: unknown[] } }>(
            'return localStorage.getItem("nadi.panes.v2")',
        );

        assert.deepEqual(saved?.root.tabs, [chat]);
    },
);

test(
    "beside launcher (Ctrl+Shift+O) docks any registered extension page and header close restores single pane",
    real,
    async () => {
        const me = owner(ui.app);

        await ui.app.setExtensionEnabled(me, "nadi-apps.ts", true);
        await ui.page.setViewport(DESKTOP);
        await ui.page.navigate(`${ui.base}/s/${chat}`);
        await see('.rail-ext[title="Apps"]');

        await ui.page.press("Control+Shift+O");
        await see(".launcher input:focus");
        await ui.page.type({ selector: ".launcher input" }, "@Apps");
        await see(".launcher-item");
        await ui.page.press("Enter");
        await see(`${pane(PAGE_TARGET)} .ext-page-pane[data-module="nadi-apps"]`);

        await tap(`${pane(PAGE_TARGET)} [aria-label="Close pane: Apps"]`);
        await wait(
            `!document.querySelector('${pane(PAGE_TARGET)}') && !document.querySelector('.pane-mosaic')`,
            "header close restores single pane",
        );
    },
);
