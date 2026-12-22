import assert from "node:assert/strict";
import { test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { VIEWPORTS } from "../../../src/server/browser/viewport.ts";
import {
    lastText,
    loadTools,
    newSession,
    owner,
    say,
    scriptedModel,
    showSessions,
    until,
} from "../../helpers.ts";
import { MOUSE, real, uiFixture } from "../../ui.ts";

const WIDGET = `<div style="height:60px;border-radius:12px;background:#234">Live</div>`;
const CALLS: Record<string, [string, object]> = {
    publish: [
        "radar_card",
        { op: "upsert", category: "status", title: "Deploy", summary: "Build ready" },
    ],
    review: ["radar_card", { op: "upsert", category: "status", title: "Review" }],
    "publish art": ["artifact", { id: "live", title: "Live", content: WIDGET }],
    "post widget": [
        "radar_card",
        {
            op: "upsert",
            category: "dashboard",
            title: "Live",
            renderMode: "widget",
            artifactId: "live",
        },
    ],
};
const ui = uiFixture({
    args: MOUSE,
    model: scriptedModel((request) => {
        const { role, text } = lastText(request as never);
        const step = role === "user" ? CALLS[text] : undefined;

        return step
            ? fauxAssistantMessage([fauxToolCall(step[0], step[1] as never)], {
                  stopReason: "toolUse",
              })
            : fauxAssistantMessage("Release checklist");
    }),
});
const see = (condition: string) =>
    until(
        () => ui.inPage<boolean>(`return JSON.stringify(Boolean(${condition}));`),
        condition,
        10_000,
    );
const find = (selector: string) => `document.querySelector('${selector}')`;

const click = async (selector: string) => {
    await see(find(selector));
    await ui.page.evaluate(`${find(selector)}.click()`);
};

const button = '[title="Session shelf"]';
const shelf = `.topbar ${button}`;
const tile = find('[data-part="shelf-panel"]');
const closed = `!${tile} && !${find(".artifact-panel")} && !history.state?.pocket?.layers`;
const selected = (name: string) => find(`#shelf-tab-${name}[aria-selected="true"]`);
const layer = "history.state?.pocket?.layers === 1";
const panel = find("#shelf-panel");
const notes = find("#shelf-panel textarea.notes");
const tab = (name: string) => click(`#shelf-tab-${name}`);

const deploy = '#shelf-panel .radar-card[aria-label="Deploy"]';
const pin = `[...document.querySelectorAll('button.answer-tool')].find(el => el.textContent.trim() === 'Pin')`;

async function resizeShelf() {
    const handle = ".shelf-tile .splitter.at-left";

    await see(`${find(handle)}?.offsetHeight > 0 && !${tile}.getAnimations().length`);
    const { x, y } = await ui.page.locate({ selector: handle });
    const width = await ui.inPage<number>(`return JSON.stringify(${tile}.offsetWidth);`);

    await ui.page.input([
        { type: "mouse", action: "down", x, y },
        { type: "mouse", action: "move", x: x + 44, y, pressed: true },
        { type: "mouse", action: "up", x: x + 44, y },
    ]);
    await see(`${tile}.offsetWidth < ${width - 30} &&
        Math.abs(${tile}.offsetWidth - parseFloat(document.documentElement.style.getPropertyValue('--shelf-w'))) <= 1`);
}

async function chatBesideShelf() {
    const box = ".composer textarea";

    await see(`${find(`${shelf}.on[aria-pressed="true"]`)} && !${tile}.hasAttribute("role")`);
    await resizeShelf();
    await showSessions(ui.page);
    const width = await ui.inPage<number>(`return JSON.stringify(${tile}.offsetWidth);`);

    await ui.page.evaluate(`${find(".shelf-tile .splitter")}.focus()`);
    await ui.page.press("End");
    await see(`${tile}.offsetWidth > ${width} && ${tile}.getBoundingClientRect().right <= innerWidth &&
        document.documentElement.dataset.focus === "shelf-panel"`);
    await ui.page.press("Enter");
    await see(`${find(box)}.getBoundingClientRect().right <= ${tile}.getBoundingClientRect().left`);
    await ui.page.type({ selector: box }, "review");
    await see(`${find(box)}.value === "review"`);
    await ui.page.click({ selector: 'button[aria-label="Send"]' });
    await see(find('#shelf-panel .radar-card[aria-label="Review"]'));
}

async function viewerHandoff(id: number, mobile: boolean) {
    const source = mobile ? "artifacts" : "cards";
    const open = mobile ? ".artifact-card" : '[data-kind="open-artifact"]';
    const frame = find(`.artifact-panel iframe[src*="/a/${id}/live/1"]`);

    if (mobile) {
        await tab(source);
    }

    await click(`#shelf-panel ${open}`);
    await see(`!${tile} && ${frame}`);
    await click('.artifact-panel [aria-label="Back to shelf"]');
    await see(
        `${selected(source)} && !${find(".artifact-panel")} && location.pathname === "/s/${id}"`,
    );
    await click(`#shelf-panel ${open}`);
    await see(`!${tile} && ${frame} && ${layer}`);

    if (mobile) {
        await ui.page.evaluate("history.back()");
    } else {
        await click('.artifact-panel [aria-label="Close"]');
        await see(closed);
        await click(shelf);
        await click(`#shelf-panel ${open}`);
        await see(`!${tile} && ${frame} && ${layer}`);
        await ui.page.press("Escape");
        await see(closed);
        await click(shelf);
        await click(`#shelf-panel ${open}`);
        await see(frame);
        await ui.page.press("Alt+E");
        await see(`${find(".files-tile")} && ${closed}`);
        await click(shelf);
        await see(`${selected(source)} && !${find(".files-tile")}`);
        await ui.page.press("Alt+E");
        await see(`${find(".files-tile")} && !${tile}`);
        await ui.page.press("Alt+E");
        await see(`!${find(".files-tile")}`);
    }

    await see(`${closed} && location.pathname === "/s/${id}"`);
}

/** Back from Artifacts, Cards shows its cards at once: no loader, and the panel keeps its height. */
const switchesAtOnce = () =>
    ui.inPage<boolean>(`document.querySelector('#shelf-tab-cards').click();
        await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
        const panel = document.querySelector('#shelf-panel');
        return JSON.stringify(Boolean(panel.querySelector('.radar-card') && !panel.querySelector('.loader') && panel.offsetHeight >= 220));`);

test(
    "shelf Cards draws the chat's live cards and widgets on desktop and phone; pin persists across reload",
    real,
    async () => {
        await ui.ready;
        const id = await newSession(ui.app);

        await loadTools(ui.app, id, "radar_card", "artifact");
        await say(ui.app, id, "publish");
        await say(ui.app, id, "publish art");
        await say(ui.app, id, "post widget");

        for (const viewport of [VIEWPORTS.desktop, VIEWPORTS.mobile]) {
            const [before, after] = viewport.mobile ? ["Unpin", "Pin"] : ["Pin", "Unpin"];

            await ui.page.setViewport(viewport);
            await ui.page.navigate(`${ui.base}/s/${id}`);
            await see(find(shelf));
            const requests =
                "performance.getEntriesByName(location.origin + '/api/x/nadi-radar/cards').length";

            await see(`${requests} > 0`);
            await ui.page.click({ selector: shelf });

            if (viewport.mobile) {
                await see(
                    `${notes} && ${layer} && ${find('.shelf-tile[role="dialog"][aria-modal="true"]')}?.contains(document.activeElement)`,
                );
                await tab("cards");
            }

            await see(selected("cards"));
            await see(
                `${panel}?.querySelector('${deploy.slice(13)}')?.textContent.includes('Build ready')`,
            );
            await see(
                `${panel}.querySelector('.radar-card[data-widget="true"] .radar-widget[data-state="ready"] .radar-widget-frame')`,
            );
            await see(find(`${deploy} [data-kind="pin"][aria-label="${before}"]`));
            await click(`${deploy} [data-kind="pin"]`);
            await see(find(`${deploy} [data-kind="pin"][aria-label="${after}"]`));

            if (!viewport.mobile) {
                await chatBesideShelf();
            }

            await tab("artifacts");
            await see(find("#shelf-panel .artifact-card"));
            const beforeCards = Number(await ui.page.evaluate(requests));

            assert.equal(await switchesAtOnce(), true);
            await see(`${requests} > ${beforeCards}`);
            await viewerHandoff(id, viewport.mobile);
            await click(shelf);
            await tab("pins");
            await see(`${panel}.textContent.includes('Nothing pinned')`);
            await tab("notes");
            await see(notes);
        }

        // With no extension to draw them (safe mode), Cards says so.
        await ui.page.navigate(`${ui.base}/s/${id}?noext=1`);
        await click(shelf);
        await tab("cards");
        await see(`${panel}.textContent.includes('Radar cards are unavailable.')`);
        await tab("notes");
        await see(notes);
        await ui.page.navigate(`${ui.base}/s/${id}?noext=0`);
    },
);

test("live pins, remembered tab, mobile jump and swipe, and explicit Artifacts", real, async () => {
    const id = await newSession(ui.app);

    await say(ui.app, id, "checklist");
    await ui.page.setViewport(VIEWPORTS.desktop);
    await ui.page.navigate(`${ui.base}/s/${id}`);
    await click(shelf);
    await tab("pins");
    await see(`${panel}.textContent.includes('Nothing pinned')`);
    await see(pin);
    await ui.page.evaluate(`${pin}.click()`);
    await see(`${panel}.textContent.includes('Release checklist')`);
    // Desktop pin jump highlights the message without closing the docked Shelf; Escape in the composer leaves it docked.
    await click("#shelf-panel .pin-main");
    await see(
        `${tile} && ${find(".transcript .flash")}?.textContent.includes("Release checklist")`,
    );
    await ui.page.evaluate(`document.querySelector(".composer textarea")?.focus()`);
    await ui.page.press("Escape");
    await see(tile);
    await ui.page.evaluate(`document.querySelector("#shelf-panel .pin-main")?.focus()`);
    await ui.page.press("Escape");
    await see(closed);
    await ui.page.setViewport(VIEWPORTS.mobile);
    await ui.page.navigate(`${ui.base}/s/${id}`);
    await see(find(shelf));
    await ui.page.click({ selector: shelf });
    await see(`${selected("pins")} && ${layer}`);
    await click("#shelf-panel .pin-main");
    await see(
        `${closed} && ${find(".transcript .flash")}?.textContent.includes("Release checklist")`,
    );
    await click(shelf);
    await see(`${selected("pins")} && ${layer}`);
    await ui.page.evaluate(`
        const target = ${panel};
        const touch = clientX => new Touch({ target, identifier: 1, clientX, clientY: 210 });
        target.dispatchEvent(new TouchEvent("touchstart", { bubbles: true, touches: [touch(60)] }));
        target.dispatchEvent(new TouchEvent("touchmove", { bubbles: true, touches: [touch(300)] }));
        target.dispatchEvent(new TouchEvent("touchend", { bubbles: true, changedTouches: [touch(300)] }));`);
    await see(`${closed} && location.pathname === "/s/${id}"`);
    await click(shelf);
    await see(`${selected("pins")} && ${layer}`);
    await ui.page.press("Escape");
    await see(closed);
    await click('.topbar [aria-label="Menu"]');
    await click('.act-menu [data-row="artifacts"]');
    await see(`${selected("artifacts")} && ${layer}`);
    await ui.page.evaluate("history.back()");
    await see(`${closed} && location.pathname === "/s/${id}"`);
});

test(
    "inactive pane opens its own pins and notes, writes survive reload and spare its neighbor",
    real,
    async () => {
        await ui.ready;
        const a = await newSession(ui.app);
        const b = await newSession(ui.app);

        await say(ui.app, a, "checklist");
        await ui.app.collab.saveNotes(a, owner(ui.app), "alpha", 0);
        await ui.app.collab.saveNotes(b, owner(ui.app), "beta", 0);
        await ui.page.setViewport(VIEWPORTS.desktop);
        await ui.page.navigate(`${ui.base}/s/${a}`);
        await see(pin);
        await ui.page.evaluate(`${pin}.click()`);
        await see(find(`${shelf} .badge`));
        await showSessions(ui.page);
        const row = `.sidebar .session-row[data-id="${b}"]`;

        await ui.page.hover({ selector: `${row} .session` });
        await click(`${row} [aria-label="Open to the side"]`);
        const inactive = (id: number) => `.session-pane[data-room="${id}"] ${button}`;

        await click(`.session-pane[data-id="${b}"] .session-pane-title`);
        await see(find(`.session-pane[data-active][data-id="${b}"]`));
        await see(find(inactive(a)));
        await ui.page.click({ selector: inactive(a) });
        await see(find(`.session-pane[data-active][data-id="${a}"] ${button}.on`));
        await see(
            `getComputedStyle(${tile}).position === "fixed" && getComputedStyle(${tile}).zIndex === "18"`,
        );
        await resizeShelf();
        await see(`innerWidth - ${tile}.getBoundingClientRect().right <= 12 &&
            [...document.querySelectorAll(".session-pane")].filter(el => el.offsetWidth > 0).length === 2`);
        await tab("pins");
        await see(`${panel}.textContent.includes('Release checklist')`);
        await click('#shelf-panel [aria-label="Unpin"]');
        await see(`${panel}.textContent.includes('Nothing pinned')`);
        await tab("notes");
        await see(`${notes}?.value === 'alpha'`);
        await ui.page.evaluate(
            `${notes}.value='edited'; ${notes}.dispatchEvent(new Event('input',{bubbles:true}))`,
        );
        await click("#shelf-panel .primary:enabled");
        await see(
            `!${panel}.textContent.includes('unsaved changes') && ${notes}.value === 'edited'`,
        );
        await ui.page.navigate(`${ui.base}/s/${a}`);
        await click(`.session-pane[data-id="${a}"] ${button}`);
        await tab("pins");
        await see(`${panel}.textContent.includes('Nothing pinned')`);
        await tab("notes");
        await see(`${notes}?.value === 'edited'`);
        await ui.page.press("Escape");
        await click(inactive(b));
        await tab("notes");
        await see(`${notes}?.value === 'beta'`);
        await ui.page.press("Escape");
        await see(closed);
        await ui.page.setViewport(VIEWPORTS.tablet);
        const collapsed = `.session-pane-tabs ${button}`;

        await see(`${find(collapsed)}?.offsetWidth > 0`);
        await ui.page.click({ selector: collapsed });
        await see(`${notes}?.value === "beta" && ${tile}.role === "dialog"`);
    },
);

test("People keeps shared pins and notes; Group postings have no session tabs", real, async () => {
    await ui.ready;
    ui.app.config.addUser("Guest", "guest");
    const id = await newSession(ui.app);

    await ui.page.setViewport(VIEWPORTS.mobile);
    await ui.page.navigate(`${ui.base}/s/${id}`);
    await click('.topbar [aria-label="Menu"]');
    const rows = `[...document.querySelectorAll('.act-menu .pop-row')]`;
    const people = `${rows}.filter(row => row.textContent.includes('Chat with people here'))`;

    await see(`${people}.length === 1`);
    assert.equal(
        await ui.page.evaluate(`${rows}.some(row => row.textContent.includes('Pinned & notes'))`),
        "false",
    );
    await ui.page.evaluate(`${people}[0].click()`);
    await click(".people-content .tabs button:nth-child(2)");
    await see(`document.querySelector('.people-content').textContent.includes('Nothing pinned')`);
    await click(".people-content .tabs button:nth-child(3)");
    await see(find(".people-content textarea.notes"));
    await ui.page
        .evaluate(`(await import('/sessions/stream/store.js')).openSheet({type:'artifacts', title:'Studio · Artifacts',
        artifacts:[{roomId:${id}, id:'report', title:'Report', versions:[{version:1}]}]})`);
    await see(find(".artifact-card"));
    assert.equal(await ui.page.evaluate(`!!${panel}`), "false");
});
