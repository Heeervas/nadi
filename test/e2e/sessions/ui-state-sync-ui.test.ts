import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { before, test } from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import type { BrowserPage } from "../../../src/server/browser/page.ts";
import { newSession, root, scriptedModel, until } from "../../helpers.ts";
import { navigateOk, real, signInAs, uiFixture } from "../../ui.ts";

const ui = uiFixture({
    model: scriptedModel(() => fauxAssistantMessage("Got it."), { pace: false }),
});

let pageB: BrowserPage;
let sessionId: number;

const inPage = async <T>(page: BrowserPage, script: string): Promise<T> =>
    JSON.parse(await page.evaluate(script));

const see = (page: BrowserPage, expr: string, label: string) =>
    until(() => inPage<boolean>(page, `return JSON.stringify(Boolean(${expr}));`), label, 15_000);

const setComposerValue = (page: BrowserPage, value: string) =>
    page.evaluate(`(() => {
        const el = document.querySelector(".composer textarea");
        const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
        set.call(el, ${JSON.stringify(value)});
        el.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);

function makeDirtyRepo(): string {
    const dir = mkdtempSync(join(root, "diff-repo-"));
    const git = (...args: string[]) =>
        execFileSync("git", args, {
            cwd: dir,
            env: {
                ...process.env,
                GIT_AUTHOR_NAME: "Test",
                GIT_AUTHOR_EMAIL: "test@example.com",
                GIT_COMMITTER_NAME: "Test",
                GIT_COMMITTER_EMAIL: "test@example.com",
            },
            stdio: "ignore",
        });

    git("init");
    writeFileSync(join(dir, "hello.txt"), "line 1\nline 2\n");
    writeFileSync(join(dir, "other.txt"), "alpha\nbeta\n");
    git("add", "hello.txt", "other.txt");
    git("commit", "-m", "initial");
    writeFileSync(join(dir, "hello.txt"), "line 1\nline 2 changed\n");
    writeFileSync(join(dir, "other.txt"), "alpha\nbeta changed\n");

    return dir;
}

async function verifyDraftAndMultiTabSync(url: string): Promise<void> {
    await navigateOk(ui.page, url);
    await navigateOk(pageB, url);
    await see(ui.page, `document.querySelector(".composer textarea")`, "Device A composer");
    await see(pageB, `document.querySelector(".composer textarea")`, "Device B composer");

    // Mount a same-origin sibling frame sharing Device A's localStorage & cookies (B5 multi-tab test).
    await ui.page.evaluate(`(() => {
        const f = document.createElement("iframe");
        f.id = "sibling-tab";
        f.src = ${JSON.stringify(url)};
        f.style.cssText = "position:fixed;width:400px;height:300px;opacity:0;pointer-events:none";
        document.body.appendChild(f);
    })()`);
    await see(
        ui.page,
        `document.querySelector("#sibling-tab")?.contentDocument?.querySelector(".composer textarea")`,
        "Same-browser sibling tab composer",
    );

    // 1. Typing on Device A syncs live to Device B and sibling tab, and survives Device B storage clear + reload.
    await setComposerValue(ui.page, "draft from PC");
    await see(
        pageB,
        `document.querySelector(".composer textarea")?.value === "draft from PC"`,
        "Device B receives live draft",
    );
    await see(
        ui.page,
        `document.querySelector("#sibling-tab")?.contentDocument?.querySelector(".composer textarea")?.value === "draft from PC"`,
        "Same-browser sibling tab receives live draft",
    );

    await pageB.evaluate(`localStorage.clear()`);
    await navigateOk(pageB, url);
    await see(
        pageB,
        `document.querySelector(".composer textarea")?.value === "draft from PC"`,
        "Device B hydrates draft after localStorage clear + reload",
    );

    // 2. Sending on Device A clears BOTH Device B AND same-browser sibling tab (B5), and never resurrects on reload.
    await ui.page.click({ selector: '.composer button[aria-label="Send"]' });
    await see(
        ui.page,
        `document.querySelector(".composer textarea")?.value === ""`,
        "Device A draft cleared after send",
    );
    await see(
        pageB,
        `document.querySelector(".composer textarea")?.value === ""`,
        "Device B draft cleared live after Device A send",
    );
    await see(
        ui.page,
        `document.querySelector("#sibling-tab")?.contentDocument?.querySelector(".composer textarea")?.value === ""`,
        "Same-browser sibling tab cleared live after Tab A send",
    );

    await ui.page.evaluate(`document.querySelector("#sibling-tab")?.remove()`);
    await navigateOk(pageB, url);
    await see(
        pageB,
        `document.querySelector(".composer textarea")`,
        "Device B reloaded after send",
    );
    assert.equal(
        await inPage<string>(
            pageB,
            `return JSON.stringify(document.querySelector(".composer textarea")?.value ?? "");`,
        ),
        "",
    );
}

const openChanges = `(async () => {
    const { store } = await import("/sessions/stream/store.js");
    store.set({ filesOpen: true, filesTab: "changes" });
})()`;
const boxA = `.dr-file[data-path="hello.txt"] input[aria-label="Viewed"]`;
const boxB = `.dr-file[data-path="other.txt"] input[aria-label="Viewed"]`;
const clickBox = (page: BrowserPage, selector: string) =>
    page.evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);

async function verifyDiffViewedSync(url: string): Promise<void> {
    await ui.page.evaluate(openChanges);
    await pageB.evaluate(openChanges);
    await see(
        ui.page,
        `document.querySelector('.dr-file[data-path="hello.txt"] .dv-table')`,
        "Device A hello.txt diff",
    );
    await see(
        ui.page,
        `document.querySelector('.dr-file[data-path="other.txt"] .dv-table')`,
        "Device A other.txt diff",
    );
    await see(
        pageB,
        `document.querySelector('.dr-file[data-path="hello.txt"] .dv-table')`,
        "Device B hello.txt diff",
    );
    await see(
        pageB,
        `document.querySelector('.dr-file[data-path="other.txt"] .dv-table')`,
        "Device B other.txt diff",
    );

    // B2: Device A marks hello.txt while Device B marks other.txt concurrently -> BOTH marks survive on both devices.
    await Promise.all([clickBox(ui.page, boxA), clickBox(pageB, boxB)]);
    await see(
        pageB,
        `document.querySelector(${JSON.stringify(boxA)})?.checked === true`,
        "B sees hello.txt",
    );
    await see(
        pageB,
        `document.querySelector(${JSON.stringify(boxB)})?.checked === true`,
        "B keeps other.txt",
    );
    await see(
        ui.page,
        `document.querySelector(${JSON.stringify(boxB)})?.checked === true`,
        "A sees other.txt",
    );

    // Clear localStorage on Device B, reload, open Changes -> both marks hydrate from server.
    await pageB.evaluate(`localStorage.clear()`);
    await navigateOk(pageB, url);
    await see(pageB, `document.querySelector(".composer textarea")`, "Device B reloaded");
    await pageB.evaluate(openChanges);
    await see(
        pageB,
        `document.querySelector(${JSON.stringify(boxA)})?.checked === true`,
        "B hydrates hello.txt",
    );
    await see(
        pageB,
        `document.querySelector(${JSON.stringify(boxB)})?.checked === true`,
        "B hydrates other.txt",
    );
}

async function verifyDiffViewedClear(url: string): Promise<void> {
    await clickBox(ui.page, boxA);
    await clickBox(ui.page, boxB);
    await see(
        pageB,
        `document.querySelector(${JSON.stringify(boxA)})?.checked === false`,
        "B unchecks hello.txt",
    );
    await see(
        pageB,
        `document.querySelector(${JSON.stringify(boxB)})?.checked === false`,
        "B unchecks other.txt",
    );
    await navigateOk(pageB, url);
    await see(
        pageB,
        `document.querySelector(".composer textarea")`,
        "Device B reloaded after clear",
    );
    await pageB.evaluate(openChanges);
    await see(
        pageB,
        `document.querySelector(${JSON.stringify(boxA)})`,
        "B hello.txt after clear reload",
    );
    assert.equal(
        await inPage<boolean>(
            pageB,
            `return JSON.stringify(Boolean(document.querySelector(${JSON.stringify(boxA)})?.checked || document.querySelector(${JSON.stringify(boxB)})?.checked));`,
        ),
        false,
    );
}

before(async () => {
    await ui.ready;

    if (real.skip) {
        return;
    }

    sessionId = await newSession(ui.app, makeDirtyRepo());
    pageB = await ui.browsers.open(2);
    await signInAs(pageB, ui.base, ui.app.config.ownerToken);
});

test(
    "composer drafts (cross-device & multi-tab) and concurrent diff viewed marks sync cleanly",
    real,
    async () => {
        const url = `${ui.base}/s/${sessionId}`;

        await verifyDraftAndMultiTabSync(url);
        await verifyDiffViewedSync(url);
        await verifyDiffViewedClear(url);
    },
);
