import { until } from "../../helpers.ts";
import { real, uiFixture } from "../../ui.ts";
import assert from "node:assert/strict";
import { test } from "node:test";

const ui = uiFixture();
const timeout = 'input[data-setting="visionTimeoutSec"]';
const bar = ".settings-savebar";

const exists = (selector: string) =>
    ui.inPage<boolean>(
        `return JSON.stringify(!!document.querySelector(${JSON.stringify(selector)}))`,
    );
const text = (selector: string) =>
    ui.inPage<string>(
        `return JSON.stringify(document.querySelector(${JSON.stringify(selector)})?.textContent ?? "")`,
    );
const typeTimeout = (value: string) =>
    ui.page.evaluate(`
        const input = document.querySelector(${JSON.stringify(timeout)});
        input.value = ${JSON.stringify(value)};
        input.dispatchEvent(new Event("input", { bubbles: true }));
    `);

test(
    "A Settings page keeps its changes for one Save, and asks before they are left",
    real,
    async () => {
        await ui.ready;
        await ui.page.navigate(`${ui.base}/`);
        await ui.page.evaluate(`
            window.__raf = window.requestAnimationFrame;
            window.__queuedFrames = [];
            window.requestAnimationFrame = (cb) => {
                window.__queuedFrames.push(cb);
                return window.__queuedFrames.length;
            };
            (await import("/sessions/stream/store.js")).openSettings("function-models");
        `);
        assert.ok(await ui.page.waitFor({ selector: timeout }));
        assert.equal(await exists(bar), false);

        // A value outside its range is refused on the page: the field says so and Go to focuses it.
        await typeTimeout("4");
        assert.match(await text(bar), /Unsaved changes/);
        await ui.page.evaluate(`document.querySelector("${bar} .button.primary").click()`);
        await until(
            async () => (await text(bar)).includes("1 change not saved"),
            "the failed save",
        );
        assert.match(await text(".settings-page .error"), /5 to 120/);
        await ui.page.evaluate(`document.querySelector("${bar} .text-action").click()`);
        // Release post-paint frames queued while Settings opened: mount focus must not steal from Go to.
        await ui.page.evaluate(`
            window.requestAnimationFrame = window.__raf;
            for (const cb of window.__queuedFrames.splice(0)) cb(performance.now());
        `);
        assert.equal(
            await ui.inPage<boolean>(
                `return JSON.stringify(document.activeElement.matches(${JSON.stringify(timeout)}))`,
            ),
            true,
        );

        // Leaving (here by the Settings shortcut) asks first; nothing is saved until Save.
        await typeTimeout("45");
        await ui.page.evaluate(
            `[...document.querySelectorAll('[aria-label="When vision fails"] [role="radio"]')].find((b) => b.textContent.includes("failed")).click()`,
        );
        await ui.page.evaluate(
            `window.__posts = []; const f = window.fetch; window.fetch = (u, o) => { if (String(u).endsWith("/api/settings") && o?.method === "POST") window.__posts.push(o.body); return f(u, o); }`,
        );
        assert.equal(ui.app.config.functionModels.visionTimeoutSec, undefined);
        await ui.page.evaluate(
            `document.dispatchEvent(new KeyboardEvent("keydown", { key: ",", ctrlKey: true, bubbles: true }))`,
        );
        const dialog = '[role="dialog"][aria-label="Save changes to Images?"]';

        assert.ok(await ui.page.waitFor({ selector: dialog }));
        assert.equal(ui.app.config.functionModels.visionTimeoutSec, undefined);
        await ui.page.evaluate(
            `[...document.querySelectorAll(${JSON.stringify(`${dialog} .button`)})].find((b) => b.textContent.trim() === "Save").click()`,
        );
        await until(
            () => ui.app.config.functionModels.visionTimeoutSec === 45,
            "the saved timeout",
        );
        const posts = await ui.inPage<string[]>(`return JSON.stringify(window.__posts)`);

        assert.equal(posts.length, 1, "one request for the whole page");
        assert.deepEqual(JSON.parse(posts[0]!), { visionTimeoutSec: 45, visionFallback: "none" });
        await until(
            async () => !(await exists(dialog)) && !(await exists(timeout)),
            "Settings to leave the page",
        );
        assert.equal(
            await ui.inPage<boolean>(
                `return JSON.stringify((await import("/sessions/stream/store.js")).store.state.settings.page === null)`,
            ),
            true,
        );
    },
);
