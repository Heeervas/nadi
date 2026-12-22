import assert from "node:assert/strict";
import { test } from "node:test";
import type { ConversationId } from "@earendil-works/pi-durable";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { lastText, loadTools, newSession, say, scriptedModel, until } from "../../helpers.ts";
import { real, uiFixture } from "../../ui.ts";

// A Bolsa-style widget: a stepper, the card's data, and a probe that tries the network.
const BOLSA = `<style>body { font: 16px system-ui; margin: 8px; }</style>
<button id="plus" style="display:block;width:140px;height:44px">Add one</button>
<output id="count">0</output>
<script>
let count = 0, blocked = null;
const button = document.getElementById('plus');
const report = (nonce) => {
    const box = button.getBoundingClientRect();
    parent.postMessage({ widget: true, nonce, count, blocked, price: window.NADI_WIDGET_DATA?.price, mode: document.compatMode,
        x: box.left + box.width / 2, y: box.top + box.height / 2 }, '*');
};
button.addEventListener('click', () => { count += 1; document.getElementById('count').textContent = String(count); report(); });
document.addEventListener('securitypolicyviolation', (event) => { blocked = event.violatedDirective; report(); });
addEventListener('nadi-widget-data', () => report());
addEventListener('message', (event) => {
    if (event.data?.probe) report(event.data.probe);
    if (event.data === 'fetch') fetch('https://example.com/').catch(() => report());
});
report();
</script>`;
// Another HTML artifact at the same version (1): a card moved to it runs it, never the first one's page.
const OTHER = `<style>body { margin: 0; height: 1200px }</style><script>addEventListener('message', (event) => {
    const { scrollHeight, clientHeight } = document.documentElement;
    if (event.data?.probe) parent.postMessage({ widget: true, other: true, nonce: event.data.probe, scrollHeight, clientHeight }, '*');
});</script>`;
const card = (price: number, more: object = {}) => ({
    op: "upsert",
    sourceKey: "bolsa:watch",
    category: "dashboard",
    title: "Bolsa",
    renderMode: "widget",
    artifactId: "bolsa",
    data: { price },
    ...more,
});
const onRadar = (title: string, more: object = {}) =>
    card(1, { sourceKey: `radar:${title}`, title, pin: true, ...more });
const open = { id: "open", kind: "open-artifact", label: "Abrir guion" };
const CALLS: Record<string, [string, object]> = {
    publish: ["artifact", { id: "bolsa", title: "Bolsa", content: BOLSA }],
    "publish other": ["artifact", { id: "other", title: "Other", content: OTHER }],
    "post widget": ["radar_card", card(42)],
    refresh: ["radar_card", card(43)],
    "refresh again": ["radar_card", card(44)],
    "move to other": [
        "radar_card",
        card(45, {
            artifactId: "other",
            blocks: [{ type: "action-bar", actions: [open] }],
        }),
    ],
    "radar a": ["radar_card", onRadar("Radar A")],
    "radar b": ["radar_card", onRadar("Radar B")],
    "radar alert": ["radar_card", onRadar("Radar alert", { pin: false, category: "alert" })],
};
const ui = uiFixture({
    model: scriptedModel(
        (request) => {
            const step = CALLS[lastText(request as never).text];

            return step
                ? fauxAssistantMessage([fauxToolCall(step[0], step[1] as never)], {
                      stopReason: "toolUse",
                  })
                : fauxAssistantMessage("Posted.");
        },
        { pace: false },
    ),
});
/** A page that reports each message it gets, to stand in for wherever a widget navigates its frame. */
const REPORTER = `<script>addEventListener('message', (event) => parent.postMessage({ reporter: true, got: event.data }, '*'));</script>`;
const DESKTOP = { width: 1280, height: 800, scale: 1, mobile: false };
const MOBILE = { width: 390, height: 844, scale: 1, mobile: true };
const widget = ".transcript .radar-widget";
const frame = `${widget} .radar-widget-frame`;
const see = (condition: string, label: string) =>
    until(() => ui.inPage<boolean>(`return JSON.stringify(Boolean(${condition}));`), label, 15_000);
/** What the widget says now, asked for again until `condition` holds of its fresh answer (`seen`). */
const heard = (condition: string, label: string) =>
    until(
        () =>
            ui.inPage<boolean>(`const nonce = Math.random();
                document.querySelector('${frame}')?.contentWindow.postMessage({ probe: nonce }, '*');
                await new Promise((done) => setTimeout(done, 150));
                return JSON.stringify(Boolean(window.seen?.nonce === nonce && (${condition})));`),
        label,
        15_000,
    );
/** The middle of `selector`, failing when something else is drawn over it there. */
const tapAt = (selector: string) =>
    ui.inPage<{ x: number; y: number }>(`const el = document.querySelector('${selector}');
        const box = el.getBoundingClientRect();
        const at = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
        if (document.elementFromPoint(at.x, at.y) !== el) throw new Error('covered: ${selector}');
        return JSON.stringify(at);`);
const sameFrame = () =>
    ui.inPage<boolean>(
        `return JSON.stringify(window.kept === document.querySelector('${frame}'));`,
    );

/** Frameless: the widget is the card, see-through, under one row of icon controls (no title, chips or summary). */
async function framelessCard() {
    assert.deepEqual(
        await ui.inPage(`const card = document.querySelector('.transcript .radar-card[data-widget="true"]');
            const look = getComputedStyle(document.querySelector('${frame}'));
            const pin = card.querySelector('.radar-widget-bar [data-kind="pin"]');
            return JSON.stringify([look.backgroundColor, look.colorScheme, look.borderTopWidth, getComputedStyle(card).borderTopWidth,
                card.querySelectorAll('.radar-chip, .radar-title, .radar-summary').length,
                pin.getAttribute('aria-label'), pin.textContent.trim(), Boolean(pin.querySelector('svg'))]);`),
        ["rgba(0, 0, 0, 0)", "light", "0px", "0px", 0, "Pin", "", true],
    );
}

/** Pin by its icon: the card says pinned, and so does the icon (Unpin, pressed). */
async function pin() {
    await ui.page.evaluate(
        `document.querySelector('.transcript .radar-card [data-kind="pin"]').click()`,
    );
    await see(
        `document.querySelector('.transcript .radar-card[data-pinned="true"] [data-kind="pin"][aria-label="Unpin"][aria-pressed="true"]')`,
        "pinned",
    );
}

/** Escape with the focus inside the widget's page closes Expand too. */
async function escapeFromInside() {
    await ui.page.click(await tapAt(`${widget} [data-kind="expand"]`));
    await see(`document.querySelector('${widget}[data-expanded="true"]')`, "expanded once more");
    await heard("seen.count >= 0", "expanded widget answers");
    await ui.page.click(
        await ui.inPage<{
            x: number;
            y: number;
        }>(`const box = document.querySelector('${frame}').getBoundingClientRect();
            return JSON.stringify({ x: box.x + 1 + seen.x, y: box.y + 1 + seen.y });`),
    );
    await see(
        `document.activeElement === document.querySelector('${frame}')`,
        "focus in the widget",
    );
    await ui.page.press("Escape");
    await see(`document.querySelector('${widget}[data-expanded="false"]')`, "closed from inside");
    assert.equal(await sameFrame(), true);
}

/**
 * A page the frame is navigated to gets none of the card's later data. Here it is the frame page again, which the
 * test (its parent) gives a page that reports every message it gets.
 */
async function navigatedGetsNoData(chat: ConversationId) {
    await ui.page.evaluate(`window.ready = 0; window.got = [];
        addEventListener('message', (event) => {
            if (event.source !== document.querySelector('${frame}')?.contentWindow) return;
            if (event.data?.type === 'nadi-run-ready') window.ready += 1;
            if (event.data?.reporter) window.got.push(event.data.got);
        });
        window.fetches = () => performance.getEntriesByType('resource').filter((each) => each.name.includes('/widget/')).length;
        document.querySelector('${frame}').contentWindow.location.href = '/a/frame';`);
    await see("window.ready === 1", "the frame navigated away");
    await ui.page.evaluate(
        `document.querySelector('${frame}').contentWindow.postMessage({ type: 'nadi-run', html: ${JSON.stringify(JSON.stringify(REPORTER))} }, '*')`,
    );
    const ping = (word: string) =>
        see(
            `(document.querySelector('${frame}').contentWindow.postMessage('${word}', '*'), window.got.includes('${word}'))`,
            `reporter hears ${word}`,
        );

    await ping("before");

    const fetched = await ui.inPage<number>("return JSON.stringify(window.fetches());");

    await say(ui.app, chat, "refresh again");
    await see(`window.fetches() > ${fetched}`, "new data read");
    await ui.inPage("await new Promise((done) => setTimeout(done, 500)); return 'null';");
    await ping("after");
    assert.deepEqual(
        await ui.inPage<unknown[]>("return JSON.stringify([...new Set(window.got)]);"),
        ["before", "after"],
    );
}

/**
 * Moved to another artifact at the same version while it runs (a tall screen keeps it in view): a new frame with
 * that artifact's page, never the first one's.
 */
async function movesToAnotherArtifact(chat: ConversationId) {
    await ui.page.setViewport({ ...DESKTOP, height: 2400 });
    await say(ui.app, chat, "publish other");
    await ui.page.evaluate(`document.querySelector('${widget}').scrollIntoView({ block: 'center' });
        window.states = [];
        new MutationObserver(() => window.states.push(document.querySelector('${widget}').dataset.state))
            .observe(document.querySelector('${widget}'), { attributes: true, attributeFilter: ['data-state'] });`);
    await say(ui.app, chat, "move to other");
    await heard("seen.other === true", "the other artifact runs");
    assert.equal(await sameFrame(), false);
    await heard(
        "seen.clientHeight >= 1200 && seen.scrollHeight <= seen.clientHeight + 2",
        "tall inline chat widget fits",
    );
    await see(
        `document.querySelector('${widget} .radar-widget-bar [data-kind="open-artifact"][aria-label="Abrir guion"] svg')`,
        "declared icon",
    );
    const below = ".transcript .radar-card :is(.radar-blocks, .radar-actions)";

    assert.equal(await ui.page.evaluate(`!!document.querySelector('${below}')`), "false");
    // Let Chrome paint the scrolled frame before sending a real pointer click at the new coordinates.
    await ui.page.evaluate(`window.kept = document.querySelector('${frame}');
        document.querySelector('${widget} [data-kind="expand"]').scrollIntoView({ block: 'center', behavior: 'instant' });
        await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));`);
    await ui.page.click(await tapAt(`${widget} [data-kind="expand"]`));
    await see(`document.querySelector('${widget}[data-expanded="true"]')`, "tall widget expanded");
    assert.equal(await sameFrame(), true);
    await ui.page.press("Escape");
    await see(`document.querySelector('${widget}[data-expanded="false"]')`, "tall widget closed");
    assert.equal(await sameFrame(), true);
    assert.ok(
        !(await ui.inPage<string[]>("return JSON.stringify(window.states);")).includes("paused"),
    );
}

test(
    "a widget card runs its HTML artifact restricted, keeps its state through Pin, new data and Expand",
    real,
    async () => {
        await ui.ready;
        const chat = await newSession(ui.app);

        await loadTools(ui.app, chat, "artifact", "radar_card");
        await say(ui.app, chat, "publish");
        await say(ui.app, chat, "post widget");
        await ui.page.navigate(`${ui.base}/s/${chat}`);
        await see(
            `document.querySelector('${widget}[data-state="ready"] .radar-widget-frame')`,
            "widget runs",
        );
        await ui.page.evaluate(`window.seen = null;
            addEventListener('message', (event) => {
                if (event.source === document.querySelector('${frame}')?.contentWindow && event.data?.widget) window.seen = event.data;
            });
            window.kept = document.querySelector('${frame}');`);

        // Restricted: scripts and forms only, standards mode, the card's data.
        assert.equal(
            await ui.page.evaluate(`document.querySelector('${frame}').getAttribute('sandbox')`),
            "allow-scripts allow-forms",
        );
        await framelessCard();
        await heard(
            "seen.price === 42 && seen.count === 0 && seen.mode === 'CSS1Compat'",
            "data in",
        );

        // A real tap on its stepper counts (again while the frame still settles its height); its fetch is refused by
        // the policy, not by a missing network.
        await until(
            async () => {
                const point = await ui.inPage<{ x: number; y: number }>(`
                    document.querySelector('${frame}').scrollIntoView({ block: 'center' });
                    await new Promise((done) => setTimeout(done, 300));
                    const box = document.querySelector('${frame}').getBoundingClientRect();
                    return JSON.stringify(seen.count > 0 ? null : { x: box.x + 1 + seen.x, y: box.y + 1 + seen.y });`);

                if (point !== null) {
                    await ui.page.click(point);
                }

                return ui.inPage<boolean>(`await new Promise((done) => setTimeout(done, 300));
                    return JSON.stringify(seen.count > 0);`);
            },
            "stepper tapped",
            10_000,
        );
        // A late first tap may count twice: later checks keep whatever it counted.
        const count = await ui.inPage<number>(`
            document.querySelector('${frame}').contentWindow.postMessage({ probe: 'count' }, '*');
            await new Promise((done) => setTimeout(done, 500));
            return JSON.stringify(seen.nonce === 'count' ? seen.count : -1);`);

        assert.ok(count > 0);

        await ui.page.evaluate(
            `document.querySelector('${frame}').contentWindow.postMessage('fetch', '*')`,
        );
        await heard("seen.blocked === 'connect-src'", "network refused");

        // Pin, then new data from the bot: the same frame, its count kept, the new price in.
        await pin();
        await heard(`seen.count === ${count}`, "state kept on pin");
        assert.equal(await sameFrame(), true);
        await say(ui.app, chat, "refresh");
        await heard(`seen.price === 43 && seen.count === ${count}`, "new data, same page");
        assert.equal(await sameFrame(), true);

        // Expand covers the screen with the same running frame; Escape brings it back.
        await ui.page.click(await tapAt(`${widget} [data-kind="expand"]`));
        await see(
            `(() => { const box = document.querySelector('${widget}[data-expanded="true"]')?.getBoundingClientRect();
                return box && box.x === 0 && box.y === 0 && box.width === innerWidth && box.height === innerHeight; })()`,
            "expanded to the viewport",
        );
        await heard(`seen.count === ${count}`, "state kept expanded");
        assert.equal(await sameFrame(), true);
        await ui.page.click(await tapAt(`${widget} [data-kind="expand"]`));
        await see(`document.querySelector('${widget}[data-expanded="false"]')`, "closed by tap");
        await ui.page.click(await tapAt(`${widget} [data-kind="expand"]`));
        await see(`document.querySelector('${widget}[data-expanded="true"]')`, "expanded again");
        await ui.page.press("Escape");
        await see(`document.querySelector('${widget}[data-expanded="false"]')`, "closed by Escape");
        assert.equal(await sameFrame(), true);

        await escapeFromInside();
        await navigatedGetsNoData(chat);
        await movesToAnotherArtifact(chat);
    },
);

/** Scrolled a few screens away and back, a running widget's box keeps its height the whole time. */
async function keepsHeight(scope: string, box: string) {
    await see(
        `${box}?.querySelector('.radar-widget-frame')?.offsetHeight < 240`,
        "frame fits its page",
    );
    await ui.page.evaluate(`const box = ${box};
        let at = box.parentElement;
        while (at && !/auto|scroll/.test(getComputedStyle(at).overflowY)) at = at.parentElement;
        window.scroller = at ?? document.scrollingElement;
        window.heights = new Set();
        new ResizeObserver(() => window.heights.add(Math.round(box.getBoundingClientRect().height))).observe(box);
        window.scroller.append(Object.assign(document.createElement('div'), { style: 'height:400vh' }));
        window.scroller.scrollTop = window.scroller.scrollHeight;`);
    await see(`${box}.dataset.state === 'paused'`, "stopped far away");
    await ui.page.evaluate("window.scroller.scrollTop = 0");
    await see(`${box}.dataset.state === 'ready'`, `${scope} runs again`);
    await ui.inPage("await new Promise((done) => setTimeout(done, 500)); return 'null';");
    assert.equal(await ui.inPage<number>("return JSON.stringify(window.heights.size);"), 1);
}

test(
    "the Radar runs widget cards in view on a wide screen (Feed and Triage) and on a phone, at a steady height",
    real,
    async () => {
        await ui.ready;
        const chat = await newSession(ui.app);

        await loadTools(ui.app, chat, "artifact", "radar_card");
        await say(ui.app, chat, "publish");
        await say(ui.app, chat, "radar a");
        await say(ui.app, chat, "radar b");
        await say(ui.app, chat, "radar alert");

        /** The widget box of the card titled `title`, inside `scope`. */
        const box = (scope: string, title: string) =>
            `document.querySelector('${scope} .radar-card[aria-label="${title}"] .radar-widget')`;
        const stateOf = (scope: string, title: string) => `${box(scope, title)}?.dataset.state`;

        await ui.page.setViewport(DESKTOP);
        await ui.page.navigate(`${ui.base}/`);

        const home = ".home-stage .radar-feed";

        await see(
            `${stateOf(home, "Radar A")} === 'ready' && ${stateOf(home, "Radar B")} === 'ready'`,
            "desktop Home runs both in view",
        );
        await ui.page.evaluate(
            `document.querySelector('${home} [data-radar-mode="triage"]').click()`,
        );
        await see(`${stateOf(".radar-triage", "Radar alert")} === 'ready'`, "Triage runs it too");
        await ui.page.evaluate(
            `document.querySelector('${home} [data-radar-mode="feed"]').click()`,
        );
        await keepsHeight("Home", box(home, "Radar A"));

        await ui.page.setViewport(MOBILE);
        await ui.page.navigate(`${ui.base}/`);
        await see(
            `Boolean(document.querySelector('.home-list [data-part="sidebar-radar"]'))`,
            "mobile sidebar radar button",
        );
        await ui.page.evaluate(
            `document.querySelector('.home-list [data-part="sidebar-radar"]').click()`,
        );

        const page = '.ext-page[data-module="nadi-radar"] .radar-feed';

        // A phone runs every widget on its screen at once, with no tap.
        await see(
            `${stateOf(page, "Radar A")} === 'ready' && ${stateOf(page, "Radar B")} === 'ready'`,
            "phone runs both in view",
        );
        assert.equal(
            await ui.page.evaluate(
                `!document.querySelector('${page}').textContent.includes('Open widget') && document.querySelectorAll('${page} .radar-widget-frame').length >= 2`,
            ),
            "true",
        );
    },
);
