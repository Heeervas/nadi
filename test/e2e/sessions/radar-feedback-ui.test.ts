import assert from "node:assert/strict";
import { before, test } from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { RadarDoc } from "../../../src/server/extensions/nadi-radar.ts";
import { upsertCard } from "../../../src/server/extensions/nadi-radar/cards.ts";
import { PulseLogDoc } from "../../../src/server/triggers/pulse-log.ts";
import { context, scriptedModel, until } from "../../helpers.ts";
import { MOUSE, real, uiFixture } from "../../ui.ts";

const ui = uiFixture({
    args: MOUSE,
    model: scriptedModel(() => fauxAssistantMessage("Done."), { pace: false }),
});
const DESKTOP = { width: 1280, height: 800, scale: 1, mobile: false };
const MOBILE = { width: 390, height: 844, scale: 1, mobile: true };
const see = (condition: string, label: string) =>
    until(() => ui.inPage<boolean>(`return JSON.stringify(Boolean(${condition}));`), label, 15_000);
const card = (id: string) => `.radar-feed [data-card-id="${id}"]`;
const tap = (id: string, action: string) =>
    ui.page.evaluate(
        `document.querySelector('${card(id)} [data-feedback="${action}"]').click(); return "ok"`,
    );
const inbox = (ids: string) =>
    see(
        `[...document.querySelectorAll('[data-radar-section="inbox"] .radar-card')].map(el => el.dataset.cardId).sort().join() === '${ids}'`,
        `inbox ${ids}`,
    );

before(async () => {
    await ui.ready;

    if (real.skip) {
        return;
    }

    await ui.app.harness.commit(async (tx) => {
        const doc = await tx.doc(RadarDoc);
        const by = { botId: "buzz", bot: "Buzz", sessionId: 1 };

        for (const [id, topic] of [
            ["fb-useful", "billing.check"],
            ["fb-later", "weekly-digest"],
            ["fb-stop", "marketing.trends"],
            ["fb-keep", "plane.deadlines"],
        ]) {
            upsertCard(
                doc,
                { role: "inbox", category: "alert", title: `Card ${id}`, topic },
                by,
                id!,
                Date.now(),
            );
        }
    }, context);
});

test(
    "Inbox bot cards take Useful, Not today and Stop these from crisp SVG buttons",
    real,
    async () => {
        await ui.page.setViewport(DESKTOP);
        await ui.page.navigate(`${ui.base}/`);
        await inbox("fb-keep,fb-later,fb-stop,fb-useful");
        await see(
            `[...document.querySelectorAll('${card("fb-keep")} .radar-feedback-btn')].map(b => b.querySelector('svg path') && b.textContent).join() === 'Useful,Not today,Stop these'`,
            "three SVG buttons",
        );

        await tap("fb-useful", "useful");
        await see(
            `document.querySelector('${card("fb-useful")} [data-feedback="useful"]').getAttribute('aria-pressed') === 'true'`,
            "useful pressed",
        );
        await tap("fb-later", "not-today");
        await tap("fb-stop", "stop-these");
        await inbox("fb-keep,fb-useful");

        const bot = (await ui.app.harness.snapshot(PulseLogDoc, context))!.bots.buzz!;

        assert.deepEqual(bot.mutedTopics, ["marketing.trends"]);
        assert.deepEqual(Object.keys(bot.snoozedUntil ?? {}), ["weekly-digest"]);
        assert.deepEqual(
            bot.feedback?.map(({ reaction }) => reaction),
            ["useful", "not_today", "stop_these"],
        );

        await ui.page.evaluate(
            `document.querySelector('[data-radar-filter="dismissed"]').click(); return "ok"`,
        );
        await see(
            `document.querySelector('[data-radar-section="dismissed"] [data-card-id="fb-stop"]')`,
            "dismissed",
        );
    },
);

test("the feedback row fits a 390×844 phone in light and dark", real, async () => {
    await ui.page.setViewport(MOBILE);
    await ui.page.navigate(`${ui.base}/`);
    await ui.page.evaluate(
        `document.querySelector('.home-list [data-part="sidebar-radar"]').click(); return "ok"`,
    );
    await inbox("fb-keep,fb-useful");

    for (const [mode, theme] of Object.entries({ dark: "violet", light: "noid-light" })) {
        await ui.page.evaluate(
            `(await import('/appearance/theme.js')).preview(${JSON.stringify(theme)})`,
        );
        await see(`document.documentElement.dataset.mode === '${mode}'`, mode);
        const fit = await ui.inPage<{
            overflow: boolean;
            fits: boolean;
            tall: boolean;
            picked: string;
        }>(`
            const box = document.querySelector('${card("fb-useful")}').getBoundingClientRect();
            const buttons = [...document.querySelectorAll('${card("fb-useful")} .radar-feedback-btn')];
            const rects = buttons.map((b) => b.getBoundingClientRect());
            const picked = buttons.find((b) => b.getAttribute('aria-pressed') === 'true');
            return JSON.stringify({
                overflow: document.documentElement.scrollWidth > innerWidth,
                fits: rects.every((r) => r.left >= box.left && r.right <= box.right) &&
                    buttons.every((b) => b.querySelector('span').scrollWidth <= b.querySelector('span').clientWidth),
                tall: rects.every((r) => r.height >= 44),
                picked: picked.dataset.feedback + ':' + (getComputedStyle(picked).backgroundColor !== 'rgba(0, 0, 0, 0)'),
            });
        `);

        assert.deepEqual(
            fit,
            { overflow: false, fits: true, tall: true, picked: "useful:true" },
            mode,
        );
    }
});
