import * as fixture from "../../helpers.ts";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { findWebKitRuntime, runWebKitScript } from "../../../scripts/validation/webkit-run.mjs";
import { createHandler } from "../../../src/server/http.ts";

const runtime = findWebKitRuntime();

after(fixture.cleanUp);

test("no WebKit runtime without a native install or Docker image", () => {
    assert.equal(
        findWebKitRuntime({
            NADI_WEBKIT_DIR: "/missing-webkit",
            NADI_WEBKIT_IMAGE: "nadi-webkit:missing-test-image",
            PLAYWRIGHT_BROWSERS_PATH: process.cwd(),
        }),
        null,
    );
});

const content = `<button>Save</button><output></output><script>
document.querySelector('output').textContent = nadiWidget.getState()?.v ?? 'empty';
document.querySelector('button').onclick = () => nadiWidget.saveState({ v: 35 });
</script>`;
const calls: Record<string, [string, object]> = {
    publish: ["artifact", { id: "bolsa", title: "Bolsa", content }],
    "post widget": [
        "radar_card",
        { op: "upsert", title: "Bolsa", renderMode: "widget", artifactId: "bolsa", pin: true },
    ],
};

async function openRadar() {
    const model = fixture.scriptedModel(
        (request) => {
            const step = calls[fixture.lastText(request as never).text];

            return step
                ? fauxAssistantMessage([fauxToolCall(step[0], step[1] as never)], {
                      stopReason: "toolUse",
                  })
                : fauxAssistantMessage("Posted.");
        },
        { pace: false },
    );
    const app = await fixture.openApp(model);

    app.config.saveOnboarding({ step: "phone", done: [], skipped: [], finished: true });

    return app;
}

test(
    "WebKit: Radar widget survives reload; phone Sessions → Radar → chat → Shelf → Sessions",
    {
        skip: runtime
            ? false
            : "no WebKit runtime (set NADI_WEBKIT_DIR or build nadi-webkit:local)",
    },
    async (t) => {
        assert.ok(runtime);
        const app = await openRadar();

        t.after(() => app.close());
        const chat = await fixture.newSession(app);

        await fixture.loadTools(app, chat, "artifact", "radar_card");
        await fixture.say(app, chat, "publish");
        await fixture.say(app, chat, "post widget");
        const host = "127.0.0.1";
        const handler = createHandler({ app, listen: { host, port: 0 }, restart: () => {} });
        const server = createServer(handler);

        t.after(() => {
            server.closeAllConnections();
            server.close();
        });
        await new Promise<void>((ready) => server.listen(0, host, ready));
        const address = server.address();

        assert.ok(address && typeof address !== "string");
        const result = await runWebKitScript(runtime, journey, {
            BASE_URL: `http://${host}:${address.port}`,
            SESSION_ID: String(chat),
            OWNER: app.config.ownerToken,
        });

        t.diagnostic(JSON.stringify(result));
    },
);

const journey = String.raw`
const assert = require('node:assert/strict');
const { webkit } = require('playwright-core');
const { BASE_URL, SESSION_ID, OWNER } = process.env;
const errors = [];
const card = '.radar-card[aria-label="Bolsa"]';
const frame = card + ' .radar-widget-frame';

async function home(browser, width, height, mobile) {
    const page = await browser.newPage({ viewport: { width, height }, isMobile: mobile, hasTouch: mobile });
    page.setDefaultTimeout(8000);
    page.on('pageerror', error => errors.push(error.message));
    await page.request.get(BASE_URL + '/login?token=' + encodeURIComponent(OWNER));
    await page.goto(BASE_URL + '/');
    return page;
}

async function desktop(browser) {
    const page = await home(browser, 1280, 800, false);
    const widget = page.locator('.home-stage ' + frame);
    await widget.waitFor();
    assert.equal(await page.locator('.splash, .fetch-logo').count(), 0);
    assert.deepEqual(await widget.evaluate(el => {
        const style = getComputedStyle(el);
        return [style.backgroundColor, style.colorScheme, style.borderWidth];
    }), ['rgba(0, 0, 0, 0)', 'light', '0px']);
    const app = widget.contentFrame();
    assert.equal(await app.locator('output').textContent(), 'empty');
    const saved = page.waitForResponse(r => r.url().endsWith('/widget-state') && r.request().method() === 'PUT');
    await app.getByText('Save').click();
    assert.ok((await saved).ok());
    await page.reload();
    const restored = await app.locator('output').textContent();
    assert.equal(restored, '35');
    return { ua: await page.evaluate(() => navigator.userAgent), restored };
}

// web/shell/back.js deliberately swallows trusted clicks for 280ms after a layer moves.
async function tapAfterMove(target) {
    await target.waitFor();
    await target.page().waitForTimeout(320);
    await target.tap();
}

async function phone(browser) {
    const page = await home(browser, 390, 844, true);
    const sessions = page.locator('.home-list .sessions');
    await sessions.waitFor();
    await page.locator('.home-list [data-part="sidebar-radar"]').tap();
    const radar = page.locator('.ext-page[data-module="nadi-radar"] .ext-page-body');
    await radar.locator(frame).waitFor();
    assert.equal(await radar.frameLocator(frame).locator('output').textContent(), '35');
    const widths = await radar.evaluate(el => [document.documentElement, el, el.querySelector('.radar-card')]
        .map(node => [node.scrollWidth, node.clientWidth]));
    for (const [scroll, client] of widths) {
        assert.ok(scroll <= client + 2, JSON.stringify(widths));
    }
    await tapAfterMove(radar.locator(card + ' [data-kind="open-session"]'));
    await page.waitForURL(BASE_URL + '/s/' + SESSION_ID);
    await tapAfterMove(page.locator('.topbar [title="Session shelf"]'));
    await tapAfterMove(page.locator('#shelf-tab-cards'));
    await page.locator('#shelf-panel ' + frame).waitFor();
    await tapAfterMove(page.locator('.shelf-tile[role="dialog"] [aria-label="Close"]'));
    await page.locator('.shelf-tile').waitFor({ state: 'detached' });
    await tapAfterMove(page.locator('.topbar-back'));
    await sessions.waitFor();
    return widths;
}

(async () => {
    const browser = await webkit.launch({ headless: true });
    try {
        const result = await desktop(browser);
        const widths = await phone(browser);
        assert.deepEqual(errors, []);
        console.log(JSON.stringify({ ...result, widths, errors }));
    } finally {
        await browser.close();
    }
})().catch(error => { console.error(error, errors); process.exitCode = 1; });
`;
