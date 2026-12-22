import assert from "node:assert/strict";
import { before, test } from "node:test";
import type { ConversationId } from "@earendil-works/pi-durable";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { RadarDoc } from "../../../src/server/extensions/nadi-radar.ts";
import { upsertCard } from "../../../src/server/extensions/nadi-radar/cards.ts";
import {
    context,
    lastText,
    loadTools,
    newSession,
    owner,
    say,
    scriptedModel,
    until,
} from "../../helpers.ts";
import { MOUSE, real, uiFixture } from "../../ui.ts";

const CARDS: Record<string, Record<string, unknown>> = {
    "seed inbox": {
        op: "upsert",
        sourceKey: "home:decision",
        category: "decision",
        title: "Approve release?",
        blocks: [{ type: "header", title: "Approve release?", badge: "urgent", tone: "warn" }],
    },
    "seed pinned": {
        op: "upsert",
        sourceKey: "home:dashboard",
        category: "dashboard",
        title: "Deploy status",
        pin: true,
        blocks: [{ type: "kpi-row", items: [{ label: "Uptime", value: "99.9%", tone: "ok" }] }],
    },
    "seed ref": {
        op: "upsert",
        sourceKey: "home:ref",
        category: "info",
        title: "Quiet reference",
        blocks: [{ type: "key-value", rows: [{ label: "Note", value: "Not pinned" }] }],
    },
};
const ui = uiFixture({
    args: MOUSE,
    model: scriptedModel(
        (request) => {
            const payload = CARDS[lastText(request as never).text];

            return payload
                ? fauxAssistantMessage([fauxToolCall("radar_card", payload as never)], {
                      stopReason: "toolUse",
                  })
                : fauxAssistantMessage("Done.");
        },
        { pace: false },
    ),
});
const DESKTOP = { width: 1280, height: 800, scale: 1, mobile: false };
const MOBILE = { width: 390, height: 844, scale: 1, mobile: true };
const see = (condition: string, label: string) =>
    until(() => ui.inPage<boolean>(`return JSON.stringify(Boolean(${condition}));`), label, 15_000);
const click = (selector: string) =>
    ui.page.evaluate(`document.querySelector(${JSON.stringify(selector)}).click(); return "ok"`);

let chat: ConversationId;

before(async () => {
    await ui.ready;

    if (real.skip) {
        return;
    }

    chat = await newSession(ui.app);
    await loadTools(ui.app, chat, "radar_card");
    await say(ui.app, chat, "seed pinned");
    await say(ui.app, chat, "seed ref");
});

const filterShows = (key: string, titles: string) =>
    see(
        `document.querySelector('[data-radar-filter="${key}"][aria-pressed="true"]') &&
        [...document.querySelectorAll('.radar-feed .radar-card')].map(el =>
            el.closest('[data-radar-section]').dataset.radarSection + ':' + el.querySelector('.radar-title').textContent
        ).join() === '${titles}'`,
        key,
    );

async function homeFilters() {
    await filterShows("pinned", "pinned:Deploy status");
    await click('.radar-card-head [data-kind="pin"]');
    await filterShows("inbox", "inbox:Approve release?");
    // Explicitly choosing the automatic fallback must stick when a pin arrives over SSE.
    await click('[data-radar-filter="inbox"]');
    await say(ui.app, chat, "seed pinned");
    await see(
        `document.querySelector('[data-radar-filter="pinned"] .radar-filter-count')?.textContent === '1'`,
        "pin arrived",
    );
    await filterShows("inbox", "inbox:Approve release?");
    await click('[data-radar-filter="all"]');
    await filterShows("all", "inbox:Approve release?,pinned:Deploy status");
    await click('[data-radar-filter="pinned"]');
    await filterShows("pinned", "pinned:Deploy status");
}

test(
    "desktop Home renders Radar Feed via collection fetches, toggles Triage, dismisses, and survives reload",
    real,
    async () => {
        await say(ui.app, chat, "seed inbox");
        await ui.page.setViewport(DESKTOP);
        await ui.page.navigate(`${ui.base}/`);
        await see(`document.querySelector('.home-stage .radar-feed[data-state="ready"]')`, "ready");

        // Collection only (initial load, ready mount and stream hello; no per-card N+1 fetches), no Splash, Pinned first even with a pending decision.
        const initial = await ui.inPage<{
            splash: boolean;
            allText: string;
            badge: string;
            radarLeft: boolean;
            listGets: number;
            itemGets: number;
        }>(`
            const urls = performance.getEntriesByType("resource").map((entry) => entry.name);
            const radarBtn = document.querySelector('.sidebar .sidebar-head [data-part="sidebar-radar"]');
            const tabs = document.querySelector('.sidebar .sidebar-head .pane-tabs');
            return JSON.stringify({
                splash: Boolean(document.querySelector(".splash, .fetch-logo")),
                allText: document.querySelector(".radar-feed").textContent,
                badge: radarBtn?.querySelector('[data-part="sidebar-radar-badge"]')?.textContent ?? "",
                radarLeft: Boolean(radarBtn && tabs && radarBtn.getBoundingClientRect().left < tabs.getBoundingClientRect().left),
                listGets: urls.filter((url) => /\\/api\\/x\\/nadi-radar\\/cards(?:\\?|$)/.test(url)).length,
                itemGets: urls.filter((url) => /\\/api\\/x\\/nadi-radar\\/cards\\/[^/?]+$/.test(url)).length,
            });
        `);

        assert.equal(initial.splash, false);
        assert.equal(initial.allText.includes("Quiet reference"), false);
        assert.equal(initial.badge, "1");
        assert.equal(initial.radarLeft, true);
        assert.ok(initial.listGets >= 1 && initial.listGets <= 3);
        assert.equal(initial.itemGets, 0);

        await homeFilters();

        // Session top bar has zero Radar button; rail-brand returns to Desktop Home Radar.
        await ui.page.navigate(`${ui.base}/s/${chat}`);
        await see(`document.querySelector('.topbar')`, "topbar");
        assert.equal(
            await ui.inPage<boolean>(
                `return JSON.stringify(Boolean(document.querySelector('.topbar [data-part="sidebar-radar"]')));`,
            ),
            false,
        );
        await click(".sidebar .rail-brand");
        await see(`document.querySelector('.home-stage .radar-feed[data-state="ready"]')`, "home");

        // Switch to 1-by-1 Triage, dismiss the inbox card, verify celebration state and reload persistence.
        await click('[data-radar-mode="triage"]');
        await see(
            `document.querySelector('[data-radar-triage-counter]')?.textContent.trim() === '1 / 1'`,
            "triage 1 / 1",
        );
        await see(
            `document.querySelector('.radar-triage-top .radar-card-head [data-kind="open-session"] svg')`,
            "triage card tools",
        );
        await click('[data-triage-action="dismiss"]');
        await see(
            `document.querySelector('[data-radar-triage-empty]')?.textContent.includes('Todo al día')`,
            "triage empty",
        );

        await ui.page.navigate(`${ui.base}/`);
        await see(
            `document.querySelector('.home-stage .radar-feed[data-state="ready"]')`,
            "reloaded",
        );
        await click('[data-radar-filter="all"]');
        await filterShows("all", "pinned:Deploy status");
        await click('[data-radar-filter="dismissed"]');
        await see(
            `document.querySelector('[data-radar-section="dismissed"] .radar-title')?.textContent === 'Approve release?'`,
            "dismissed filter",
        );
    },
);

test(
    "mobile 390px opens on Sessions, taps sidebar header icon for Radar, and Back returns to Sessions",
    real,
    async () => {
        await ui.page.setViewport(MOBILE);
        await ui.page.navigate(`${ui.base}/`);
        await see(
            `document.querySelector('.home-list [data-part="sidebar-radar"]')`,
            "mobile header",
        );

        const mobileHome = await ui.inPage<{
            overflow: boolean;
            homeStage: boolean;
            targetW: number;
            targetH: number;
        }>(`
            const rect = document.querySelector('.home-list [data-part="sidebar-radar"]').getBoundingClientRect();
            return JSON.stringify({
                overflow: document.documentElement.scrollWidth > window.innerWidth,
                homeStage: Boolean(document.querySelector(".home-stage")),
                targetW: Math.round(rect.width),
                targetH: Math.round(rect.height),
            });
        `);

        assert.equal(mobileHome.overflow, false);
        assert.equal(mobileHome.homeStage, false);
        assert.ok(mobileHome.targetW >= 44 && mobileHome.targetH >= 44);

        await click('.home-list [data-part="sidebar-radar"]');
        await see(
            `document.querySelector('.ext-page[data-module="nadi-radar"] .radar-feed[data-state="ready"]')`,
            "mobile radar page",
        );
        const radarMetrics = await ui.inPage<{ overflow: boolean; overscroll: string }>(`
            const body = document.querySelector('.ext-page[data-module="nadi-radar"] .ext-page-body');
            return JSON.stringify({
                overflow: document.documentElement.scrollWidth > window.innerWidth,
                overscroll: getComputedStyle(body).overscrollBehaviorY,
            });
        `);

        assert.equal(radarMetrics.overflow, false);
        assert.equal(radarMetrics.overscroll, "contain");

        await see(`(history.state?.pocket?.layers ?? 0) > 0`, "back layer");
        await ui.page.evaluate(`history.back(); return "ok"`);
        await see(
            `document.querySelector('.home-list .sessions') && !document.querySelector('.ext-page[data-module="nadi-radar"]')`,
            "back to sessions",
        );
    },
);

test(
    "disabling nadi-radar.ts shows a clean Desktop Home fallback without crashing",
    real,
    async () => {
        const me = owner(ui.app);

        await ui.page.setViewport(DESKTOP);
        await ui.app.setExtensionEnabled(me, "nadi-radar.ts", false);
        await ui.page.navigate(`${ui.base}/`);
        await see(
            `document.querySelector('.home-stage [data-part="home-fallback"] [data-part="home-actions"] button') && !document.querySelector('.error-box') && !document.querySelector('[data-part="sidebar-radar"]')`,
            "clean fallback",
        );

        await ui.app.setExtensionEnabled(me, "nadi-radar.ts", true);
        await see(
            `document.querySelector('.home-stage .radar-feed[data-state="ready"]')`,
            "restored",
        );
    },
);

test(
    "Radar reconnect reconciles missed cards without flashing or undoing a resize",
    real,
    async () => {
        await ui.page.setViewport(DESKTOP);
        await ui.page.navigate(`${ui.base}/`);
        await filterShows("pinned", "pinned:Deploy status");
        // Commit without sending the card event, like a write during a stream outage.
        await ui.app.harness.commit(async (tx) => {
            upsertCard(
                await tx.doc(RadarDoc),
                { role: "inbox", title: "Missed decision" },
                { sessionId: Number(chat) },
                "missed",
                Date.now(),
            );
        }, context);
        await ui.page.evaluate(`
        const fetchCards = window.fetch.bind(window);
        window.loads = 0;
        window.fetch = async (input, init) => {
            if (!String(input.url ?? input).endsWith('/api/x/nadi-radar/cards')) return fetchCards(input, init);
            if (++window.loads > 1) throw new Error('offline');
            const stale = await fetchCards(input, init);
            await new Promise(resolve => { window.release = resolve; });
            return stale;
        };
        dispatchEvent(new CustomEvent('nadi:stream-hello'));
        return 'ok';`);
        await see(`window.release`, "snapshot held");
        assert.equal(
            await ui.page.evaluate(`document.querySelector('.radar-feed').dataset.state`),
            "ready",
        );
        await ui.page.evaluate(`document.dispatchEvent(new Event('visibilitychange'));
        dispatchEvent(new CustomEvent('nadi:stream-hello')); return 'ok'`);
        await click('[data-part="radar-resize-btn"]');
        const resized = `document.querySelector('.radar-tile')?.style.getPropertyValue('--column').includes('span 2')`;

        await see(resized, "layout saved during silent refresh");
        assert.equal(await ui.page.evaluate("window.loads"), "1", "no overlap");
        await ui.page.evaluate("window.release(); return 'ok'");
        await see(
            `window.loads === 2 && document.querySelector('[data-radar-filter="inbox"] .radar-filter-count')?.textContent === '1'`,
            "Inbox (1) after failed coalesced refresh",
        );
        await see(resized, "stale layout ignored");
        await filterShows("pinned", "pinned:Deploy status");
        await click('[data-radar-filter="inbox"]');
        await filterShows("inbox", "inbox:Missed decision");
        await click('[data-radar-mode="triage"]');
        await see(
            `document.querySelector('[data-radar-triage-counter]')?.textContent.trim() === '1 / 1' && document.querySelector('.radar-triage-top .radar-title')?.textContent === 'Missed decision'`,
            "Triage 1 / 1",
        );
    },
);
