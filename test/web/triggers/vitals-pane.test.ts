// Vitals sidebar tab + Bot Home Vitals shortcut card (`web/triggers/vitals-pane.js`):
// 4th owner-only tab, Pulse now with live loading, Open session, restored tab, and Bot Home card with Last pulse.
import assert from "node:assert/strict";
import { before, test } from "node:test";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { PulseLogDoc } from "../../../src/server/triggers/pulse-log.ts";
import { context, owner, scriptedModel, until, work } from "../../helpers.ts";
import { MOUSE, real, uiFixture } from "../../ui.ts";

const model = scriptedModel(() => fauxAssistantMessage([fauxText("[PULSE_QUIET] all calm")]));
const ui = uiFixture({ model, args: MOUSE });

const VISIBLE = `[...document.querySelectorAll('[data-part="vitals"]')].find((el) => el.offsetParent !== null)`;
const vitalsState = () =>
    ui.inPage<{
        head: string;
        rows: string[];
        open: boolean;
        pulse: boolean;
        busy: boolean;
        footerGone: boolean;
    } | null>(`
        const pane = ${VISIBLE};
        if (!pane) return JSON.stringify(null);
        const row = pane.querySelector('[data-part="vitals-row"]');
        const open = row?.querySelector('button[aria-label$="pulse session"]');
        const pulse = row?.querySelector('button[aria-label^="Pulse "]');
        return JSON.stringify({
            head: pane.querySelector('[data-part="vitals-title"]').textContent.trim(),
            rows: [...pane.querySelectorAll('[data-part="vitals-row"]')].map((el) => el.textContent.replace(/\\s+/g, " ").trim()),
            open: Boolean(open && !open.disabled),
            pulse: Boolean(pulse && !pulse.disabled),
            busy: pulse?.getAttribute("aria-busy") === "true",
            footerGone: document.querySelector('.routines-pane [data-part="vitals"]') === null,
        });
    `);

async function openVitalsTab(width: number, height: number, mobile: boolean) {
    await ui.page.setViewport({ width, height, scale: mobile ? 2 : 1, mobile });
    await ui.page.navigate(`${ui.base}/`);
    await until(
        async () =>
            await ui.inPage<boolean>(`
                const { store } = await import("/sessions/stream/store.js");
                if (!store.state.sessionsLoaded) return JSON.stringify(false);
                const tab = document.querySelector('[data-part="pane-tabs"] button[aria-label="Vitals"]');
                if (!tab) return JSON.stringify(false);
                tab.click();
                return JSON.stringify(${VISIBLE} !== undefined);
            `),
        "Vitals pane tab",
        20_000,
    );
    const fits = await ui.inPage<boolean>(`
        const head = document.querySelector('[data-part="sidebar-head"]');
        return JSON.stringify(Boolean(head) && head.scrollWidth <= head.clientWidth + 1);
    `);

    assert.equal(fits, true, `sidebar header fits without overflow at ${width}px`);
    await until(
        async () => (await vitalsState())?.head === "Vitals1 active",
        "vitals head counts active bots",
    );
}

async function verifyBotHomeVitals(pulseyId: number, sleepyId: number) {
    await ui.inPage(`
        const { openProfileDraft } = await import("/sessions/stream/store.js");
        openProfileDraft(${pulseyId});
        return "true";
    `);
    await until(
        async () =>
            await ui.inPage<boolean>(`
                const card = document.querySelector('[data-part="bot-home-vitals"]');
                return JSON.stringify(Boolean(card && /Last pulse:.*all calm/.test(card.textContent)));
            `),
        "Bot Home shows Vitals card with Last pulse summary",
    );
    const heights = await ui.inPage<{ inf: number; vitals: number }>(`
        const inf = document.querySelector('[data-part="bot-home-infinite-spotlight"]').getBoundingClientRect().height;
        const vitals = document.querySelector('[data-part="bot-home-vitals"]').getBoundingClientRect().height;
        return JSON.stringify({ inf, vitals });
    `);

    assert.ok(
        heights.vitals >= 40 && heights.vitals <= 44 && heights.vitals < heights.inf,
        `slim Vitals bar (${heights.vitals}px) stays compact under Infinite (${heights.inf}px)`,
    );
    await ui.inPage(`
        const { openProfileDraft } = await import("/sessions/stream/store.js");
        openProfileDraft(${sleepyId});
        return "true";
    `);
    await until(
        async () =>
            await ui.inPage<boolean>(`
                return JSON.stringify(document.querySelector('[data-part="bot-home-infinite-spotlight"]')?.getAttribute("data-session-id") === "${sleepyId}");
            `),
        "Sleepy Bot Home loaded",
    );
    const sleepyHasVitals = await ui.inPage<boolean>(
        `return JSON.stringify(document.querySelector('[data-part="bot-home-vitals"]') !== null);`,
    );

    assert.equal(
        sleepyHasVitals,
        false,
        "Off bot with no pulse history has no Bot Home Vitals card",
    );
}

async function verifySidebarPulseShortcut(botId: string) {
    await ui.inPage(
        `${VISIBLE}.querySelector('[data-part="vitals-row"] [data-part="pulse-sidebar-pin"]').click(); return "true";`,
    );
    await ui.inPage(
        `document.querySelector('[data-part="pane-tabs"] button[aria-label="Bots"]').click(); return "true";`,
    );
    await until(
        async () =>
            await ui.inPage<boolean>(`
                return JSON.stringify(document.querySelector('[data-part="sidebar-pulse-row"][data-bot="${botId}"]') !== null);
            `),
        "Pulse shortcut row appears under Pulse-only bot in Bots sidebar",
    );
    await ui.inPage(
        `document.querySelector('[data-part="sidebar-pulse-row"][data-bot="${botId}"] [data-part="sidebar-pulse-unpin"]').click(); return "true";`,
    );
    await until(
        async () =>
            await ui.inPage<boolean>(`
                return JSON.stringify(document.querySelector('[data-part="sidebar-pulse-row"][data-bot="${botId}"]') === null);
            `),
        "Pulse shortcut row unpins cleanly from Bots sidebar",
    );
}

before(async () => {
    await ui.ready;
});

test("Vitals costs, Edit-only averages and card hover", real, async () => {
    await ui.page.navigate(`${ui.base}/`);
    const loaded = `(await import('/sessions/stream/store.js')).store.state.sessionsLoaded`;

    await until(async () => (await ui.page.evaluate(loaded)) === "true", "owner ready");
    const result = await ui.inPage(`
        const { h, render } = await import('preact');
        const { BotProactivity } = await import('/bots/settings/bot-proactivity.js');
        const { VitalsPane, BotVitalsCard } = await import('/triggers/vitals-pane.js');
        const root = document.body.appendChild(document.createElement('div'));
        root.style.cssText = 'position:fixed;inset:0 auto auto 0;width:312px;z-index:9999';
        const bots = [
            {
                botId: 'other',
                cost: { last: 1.2 },
                pulseChatId: 1,
                coolingTopics: [{ topic: 'billing.check', unanswered: 2, until: Date.now() + 3_600_000 }],
            },
            { botId: 'new', cost: { last: null, todayCount: 0, today: 0, week: 0, avg: null }, pulseChatId: null },
            { botId: 'one', cost: { last: 0.01, todayCount: 3, today: 0.02, week: 0.03, avg: 0.0075 }, pulseChatId: 2 },
        ].map(bot => ({ ...bot, name: bot.botId, level: 'medium' }));
        const original = window.fetch;
        let calls = 0;
        window.fetch = async (path, init) => {
            if (path !== '/api/proactivity/vitals') return original(path, init);
            calls++;
            return Response.json({ bots });
        };
        const edit = (id, compact = false) => h(BotProactivity, { owner: true, bot: { id }, compact, value: {} });
        const paint = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        render([edit('one', true), edit(undefined)], root);
        await paint();
        const inactive = calls;
        render(edit('one'), root);
        await paint();
        const active = calls;
        render([edit('one'), ...bots.map(({ botId }) => h(BotVitalsCard, { botId })), h(VitalsPane)], root);
        await paint();
        window.fetch = original;
        const texts = part => [...root.querySelectorAll('[data-part="' + part + '"]')].map(el => el.textContent.trim());
        return JSON.stringify({ inactive, active, avg: texts('bot-proactivity-cost'),
            tab: texts('vitals-cost'), home: texts('bot-home-vitals-cost'), cooling: texts('vitals-cooling') });
    `);

    assert.deepEqual(result, {
        inactive: 0,
        active: 1,
        avg: ["≈ <$0.01 per pulse"],
        tab: ["Last $1.20", "Today $0.02 · 7d $0.03"],
        home: ["· $1.20", "· 3 today · $0.02"],
        cooling: ["Cooling down: billing.check"],
    });

    for (const id of ["new", "one"]) {
        const selector = `.bw-vitals-bar[data-bot="${id}"]`;
        const card = `document.querySelector('${selector}')`;
        const background = `getComputedStyle(${card}).background`;
        const expected = await ui.page.evaluate(`
            const probe = ${card}.cloneNode();
            ${card}.after(probe);
            if (${id === "one"}) probe.style.background = 'color-mix(in srgb, var(--accent) 9%, var(--card))';
            const color = getComputedStyle(probe).background;
            probe.remove();
            return color;
        `);

        await ui.page.hover({ selector });
        assert.equal(await ui.page.evaluate(background), expected);
    }
});

test(
    "Vitals 4th tab + Bot Home Vitals card: Pulse now, Last pulse summary, Open archived pulse session, restored tab",
    real,
    async function vitalsJourney() {
        const { app } = ui;

        app.config.lastModel = { provider: "faux", modelId: "faux-1", thinkingLevel: "off" };
        const bot = await app.bots.create(owner(app), {
            name: "Pulsey",
            kind: "host",
            folder: work,
        });

        await app.attention.botProactivity(owner(app), bot.id, {
            pulse: true,
            trust: "balanced",
        });
        const sleepy = await app.bots.create(owner(app), {
            name: "Sleepy",
            kind: "host",
            folder: work,
        });

        await openVitalsTab(1280, 800, false);
        await openVitalsTab(390, 844, true);
        await openVitalsTab(320, 700, true);
        await openVitalsTab(1280, 800, false);

        const beforePulse = await vitalsState();

        assert.equal(beforePulse!.footerGone, true, "VitalsFooter removed from RoutinesPane");
        assert.match(beforePulse!.rows[0]!, /^Pulsey\s*Medium\s*No pulse yet/);
        assert.equal(beforePulse!.open, false, "no pulse session yet");
        assert.equal(beforePulse!.pulse, true);

        await ui.inPage(
            `${VISIBLE}.querySelector('[data-part="vitals-row"] button[aria-label^="Pulse "]').click(); return "true";`,
        );
        await until(
            async () => /Quiet/.test((await vitalsState())?.rows[0] ?? ""),
            "pulse outcome shown",
            20_000,
        );
        await until(async () => (await vitalsState())?.open === true, "Open session enabled");
        assert.match((await vitalsState())!.rows[0]!, /all calm/);

        const pulses = await app.harness.snapshot(PulseLogDoc, context);
        const botId = app.bots.of(bot.id)!.id;
        const chat = Number(pulses?.bots[botId]?.pulseChatId);

        await verifyBotHomeVitals(Number(bot.id), Number(sleepy.id));

        // Opening the archived Pulse session from Vitals works and keeps the Vitals tab restored across reload.
        await ui.inPage(
            `${VISIBLE}.querySelector('[data-part="vitals-row"] button[aria-label$="pulse session"]').click(); return "true";`,
        );
        await until(
            async () =>
                await ui.inPage<boolean>(`
                    const { store } = await import("/sessions/stream/store.js");
                    return JSON.stringify(store.state.conversationId === ${chat});
                `),
            "the pulse session opened",
        );
        await ui.page.navigate(`${ui.base}/s/${chat}`);
        await until(
            async () =>
                await ui.inPage<boolean>(`
                    const { store } = await import("/sessions/stream/store.js");
                    return JSON.stringify(store.state.sessionsLoaded && ${VISIBLE} !== undefined);
                `),
            "restored Vitals tab survives reload",
        );

        await verifySidebarPulseShortcut(botId);
    },
);
