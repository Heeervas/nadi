import {
    cleanUp,
    context,
    home,
    openApp,
    owner,
    root,
    scriptedModel,
    until,
    work,
} from "../../helpers.ts";
import { openBotSheetOnceListed, signInAs } from "../../ui.ts";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, before, test, type TestContext } from "node:test";
import { Browsers } from "../../../src/server/browser.ts";
import { findBrowser } from "../../../src/server/browser/discovery.ts";
import type { BrowserPage } from "../../../src/server/browser/page.ts";
import { createHandler } from "../../../src/server/http.ts";
import { BotPoliciesDoc } from "../../../src/server/storage/docs.ts";
import { agentFrontmatter } from "../../../src/server/nadi/agent-files/agent-files.ts";

const chromium = findBrowser();
const browserOnly = {
    skip: !chromium && "No Chromium browser installed for UI tests",
};

const model = scriptedModel(() => {
    throw new Error("Tool groups UI test must not call a model");
});

Object.assign(model.getModel("faux-2")!, { reasoning: true });

let browsers: Browsers;

before(() => {
    if (chromium) {
        browsers = new Browsers({
            dataDir: join(root, "chrome"),
            executable: chromium,
            timings: { waitForPollMs: 25 },
            load: async () => undefined,
            save: () => {},
        });
    }
});

after(async () => {
    try {
        await browsers?.closeAll({ final: true });
    } finally {
        cleanUp();
    }
});

// Reduced motion skips CSS transitions, not back.js's 280 ms guard between separate taps.
const waitPastTapGuard = () => new Promise((resolve) => setTimeout(resolve, 300));

async function waitForSheet(page: BrowserPage, selector: string) {
    assert.ok(await page.waitFor({ selector }), `opened ${selector}`);
    await waitPastTapGuard();
}

async function uiFixture(
    t: TestContext,
    name: string,
    options: { mainBot?: boolean; hostCutoverUntil?: string } = {},
) {
    t.after(() => browsers.close(1));
    const app = await openApp(model, join(root, name), undefined, options);
    const handler = createHandler({
        app,
        listen: { host: "127.0.0.1", port: 0 },
        restart: () => {},
    });

    t.after(() => app.close());
    const server = createServer((req, res) => {
        void handler(req, res);
    });

    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => {
        server.closeAllConnections();
        server.close();
    });
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const page = await browsers.open(1);

    await page.setViewport({ width: 390, height: 844, scale: 1, mobile: true });
    await signInAs(page, url, app.config.ownerToken);

    return { app, url, page };
}

test(
    "Settings → Tool groups: owner creates, edits, and deletes a custom group in mobile Chromium",
    browserOnly,
    async (t) => {
        const { page } = await uiFixture(t, "tg-settings-ui");

        await page.evaluate(
            `(await import("/sessions/stream/store.js")).openSettings("ext:nadi-tools-ui:tools", "groups")`,
        );
        assert.ok(
            await page.waitFor({ selector: '.settings-page[data-page="ext:nadi-tools-ui:tools"]' }),
        );
        assert.ok(await page.waitFor({ text: "Core coding" }));

        await page.click({ label: "New group" });
        await page.type({ label: "Group ID" }, "pilot-kit");
        await page.type({ label: "Group label" }, "Pilot kit");
        await page.type({ label: "Group description" }, "Shared pilot tools");
        await page.type({ label: "Group tools" }, "read, edit");
        await page.click({ label: "Create group" });

        assert.ok(await page.waitFor({ text: "Pilot kit" }));
        assert.ok(await page.waitFor({ text: "Shared pilot tools" }));

        await page.click({ selector: '[data-group-id="pilot-kit"] button' });
        await page.type({ label: "Group tools" }, ", write");
        await page.click({ label: "Save group" });
        assert.ok(await page.waitFor({ text: "write" }));

        await page.click({ selector: '[data-group-id="pilot-kit"] button.danger' });
        assert.ok(await page.waitFor({ text: "Removed custom definition" }));
        const remaining = await page.evaluate(
            `document.querySelector('[data-group-id="pilot-kit"]') !== null`,
        );

        assert.equal(remaining, "false");
    },
);

test(
    "Fresh session header opens Bot Tools for that fresh chat, and reloaded original preserves profile MCP override",
    browserOnly,
    async (t) => {
        const { app, url, page } = await uiFixture(t, "tg-fresh-ui");
        const folder = join(home, ".agents", "agents");
        const workFile = join(folder, "work-fresh-ui.md");

        mkdirSync(folder, { recursive: true });
        writeFileSync(
            workFile,
            `---\nname: Work Fresh\nnoidFolder: ${work}\ntoolGroups: [core-coding]\nmcp: [file-srv]\n---\nFresh.\n`,
        );

        const me = owner(app);
        const workBot = await app.bots.create(
            me,
            { name: "Work Fresh", kind: "host", folder: work },
            workFile,
            { toolGroups: ["core-coding"], mcp: ["file-srv"] },
        );

        // Seed an old MCP override, then reload the original to file without clearing it.
        await app.harness.commit(
            (tx) =>
                app.toolPolicies.apply(tx, workBot.id, workBot.bot, {
                    override: { mcp: ["owner-srv"] },
                }),
            context,
        );
        const headers = {
            authorization: `Bearer ${app.config.ownerToken}`,
            "x-pocket": "1",
            "content-type": "application/json",
        };
        const reloaded = await fetch(`${url}/api/c/${Number(workBot.id)}/reload`, {
            method: "POST",
            headers,
            body: "{}",
        });

        assert.equal(reloaded.status, 200);

        // Create a real fresh session of Work Fresh and navigate to it.
        const created = await fetch(`${url}/api/profile-sessions/${Number(workBot.id)}`, {
            method: "POST",
            headers,
            body: JSON.stringify({ requestId: "fresh-ui-1" }),
        });

        assert.equal(created.status, 200);
        const body = (await created.json()) as { id?: number; conversationId?: number };
        const freshId = body.id ?? body.conversationId;

        assert.equal(typeof freshId, "number");

        await page.navigate(`${url}/s/${freshId}`);
        // Open Edit Bot via the actual topbar face button on the fresh session!
        assert.ok(await page.waitFor({ selector: '.topbar-face[aria-label="Edit Work Fresh"]' }));
        await page.click({ selector: '.topbar-face[aria-label="Edit Work Fresh"]' });
        await waitForSheet(page, ".bot-sheet");
        await page.click({ selector: "#bot-tab-manage" });
        await page.click({ selector: ".bot-manage-row .info-tip-button" });
        assert.ok(await page.waitFor({ selector: '.bot-manage-row [role="tooltip"]' }));
        assert.match(
            String(
                await page.evaluate(
                    `document.querySelector('.bot-manage-row [role="tooltip"]').textContent`,
                ),
            ),
            new RegExp(`Chat #${freshId} `),
        );

        await page.click({ selector: "#bot-tab-tools" });
        await openAdvanced(page);
        // Profile defaults MCP editor must reflect owner-srv (saved override), NOT file-srv from reloaded original!
        const mcpValue = await page.evaluate(
            `document.querySelector('section[aria-label="MCP tools"] textarea').value`,
        );

        assert.equal(mcpValue, "owner-srv");
    },
);

function seedSkills(names: string[]) {
    for (const name of names) {
        const dir = join(home, ".agents", "skills", name);

        mkdirSync(dir, { recursive: true });
        writeFileSync(
            join(dir, "SKILL.md"),
            `---\nname: ${name}\ndescription: Fixture ${name}\n---\nBody for ${name}.\n`,
        );
    }
}

async function openBotSheet(page: BrowserPage, id: number) {
    await openBotSheetOnceListed(page, id);
    await waitForSheet(page, ".bot-sheet");
    await openAdvanced(page);
}

const advanced = '[data-part="bot-tools-advanced"]';
const toolSwitch = (name: string) => `[data-tool-grant="${name}"] [role="switch"]`;
const familySwitch = (id: string) => `[data-tool-family="${id}"] [role="switch"]`;

async function expandFamily(page: BrowserPage, id: string) {
    const head = `[data-tool-family="${id}"] .bot-tool-family-toggle`;

    assert.ok(await page.waitFor({ selector: head }));
    await page.evaluate(`(() => {
        const btn = document.querySelector(${JSON.stringify(head)});
        if (btn?.getAttribute("aria-expanded") === "false") btn.click();
    })()`);
}

async function openAdvanced(page: BrowserPage) {
    assert.ok(await page.waitFor({ selector: advanced }));
    const closed = `${advanced}[aria-expanded="false"]`;

    if ((await page.evaluate(`Boolean(document.querySelector('${closed}'))`)) === "true") {
        await page.evaluate(`document.querySelector('${closed}').click()`);
    }
}

async function waitClosed(page: BrowserPage) {
    await until(
        async () =>
            (await page.evaluate(`document.querySelector('.bot-sheet') === null`)) === "true",
        "bot sheet closed",
    );
}

test(
    "UI-4 U2b: One Save writes tools, deny skills and model, keeps untouched MCP/capabilities, and preserves untouched deny",
    browserOnly,
    async (t) => {
        seedSkills(["alpha-skill", "beta-skill"]);
        const { app, url, page } = await uiFixture(t, "u2b-one-save");
        const folder = join(home, ".agents", "agents");
        const file = join(folder, "u2b-one.md");

        mkdirSync(folder, { recursive: true });
        writeFileSync(
            file,
            `---\nname: One Save Bot\nnoidFolder: ${work}\ntools: [read]\nmcp: ["studio-hub:web_search"]\nnoid: {system: {mail: false}}\n---\nOne Save.\n`,
        );

        const me = owner(app);
        const created = await app.bots.create(
            me,
            { name: "One Save Bot", kind: "host", folder: work },
            file,
            { tools: ["read"], mcp: ["studio-hub:web_search"], system: { mail: false } },
        );

        await page.navigate(`${url}/s/${Number(created.id)}`);
        await openBotSheet(page, Number(created.id));
        assert.ok(await page.waitFor({ text: "Profile defaults: agent file" }));

        // 1. Edit Tools, Skills (deny mode), and Model in one Save.
        await page.click({ selector: familySwitch("local:research-web") });
        await page.click({ selector: "#bot-tab-skills" });
        assert.ok(await page.waitFor({ selector: '.skill-form [role="radiogroup"]' }));
        await page.click({ selector: '.skill-form [role="radiogroup"] button:nth-child(3)' });
        assert.ok(await page.waitFor({ text: "Excluded skills" }));
        await page.click({ selector: 'button.chip.pick[data-key="beta-skill"]' });
        assert.ok(
            await page.waitFor({ selector: '[data-part="bot-model"] .bot-model-trigger:enabled' }),
        );
        await page.click({ selector: '[data-part="bot-model"] .bot-model-trigger' });
        await waitForSheet(page, ".bot-subsheet");
        await page.press("Escape");
        await until(
            async () =>
                (await page.evaluate(`document.querySelector('.bot-subsheet') === null`)) ===
                "true",
            "Escape closed model sub-picker",
        );
        assert.equal(
            await page.evaluate(`document.querySelector('.bot-sheet') !== null`),
            "true",
            "Escape from sub-picker kept BotSheet open",
        );
        await waitPastTapGuard();
        await page.click({ selector: '[data-part="bot-model"] .bot-model-trigger' });
        await waitForSheet(page, ".bot-subsheet");
        await page.type({ selector: '.bot-subsheet input[type="search"]' }, "vision");
        await page.press("Enter");
        await until(
            async () =>
                (await page.evaluate(`document.querySelector('.bot-subsheet') === null`)) ===
                "true",
            "Enter on matching search picked model and closed sub-picker",
        );
        assert.match(
            String(
                await page.evaluate(
                    `document.querySelector('[data-part="bot-model"] .bot-model-trigger')?.textContent`,
                ),
            ),
            /faux\/faux-vision/,
        );

        // No-match search + Enter keeps sub-picker open and preserves staged model.
        await new Promise((resolve) => setTimeout(resolve, 350));
        await page.click({ selector: '[data-part="bot-model"] .bot-model-trigger' });
        await waitForSheet(page, ".bot-subsheet");
        await page.type({ selector: '.bot-subsheet input[type="search"]' }, "no-such-model-xyz");
        await page.press("Enter");
        assert.ok(await page.waitFor({ text: "No model matches" }));
        assert.equal(
            await page.evaluate(`document.querySelector('.bot-subsheet') !== null`),
            "true",
            "Enter on no-match search keeps model sub-picker open",
        );
        await page.type({ selector: '.bot-subsheet input[type="search"]' }, "");
        await page.evaluate(`
            [...document.querySelectorAll('.bot-subsheet [role="option"]')]
                .find((el) => el.textContent.includes('faux/faux-2'))
                .click();
        `);
        await until(
            async () =>
                (await page.evaluate(`document.querySelector('.bot-subsheet') === null`)) ===
                "true",
            "picking model closed sub-picker",
        );
        await new Promise((resolve) => setTimeout(resolve, 350));
        await page.click({ selector: '[data-part="bot-model"] .bot-thinking-pill' });
        const mediumStop = '[data-part="thinking-effort-panel"] button[aria-label="medium"]';

        assert.ok(await page.waitFor({ selector: `${mediumStop}:enabled` }));
        await page.click({ selector: mediumStop });
        assert.ok(await page.waitFor({ selector: `${mediumStop}[aria-checked="true"]` }));
        await page.click({ selector: ".bot-sheet-footer button.primary" });
        await waitClosed(page);

        const fm1 = agentFrontmatter(readFileSync(file, "utf8")).frontmatter;
        const view1 = await app.toolPolicies.view(me, created.id);
        const skills1 = await app.bots.skillSettings(me, created.id);

        assert.equal((fm1.nadi as { model?: string } | undefined)?.model, "faux/faux-2");
        assert.equal((fm1.nadi as { thinking?: string } | undefined)?.thinking, "medium");
        assert.deepEqual(fm1.noid, { system: { mail: false } });
        assert.ok(view1.profileDefaults?.tools?.includes("browser"));
        assert.deepEqual(view1.profileDefaults?.mcpGrants, ["studio-hub:web_search"]);
        assert.equal(view1.profileDefaults?.system?.mail, false);
        assert.equal(skills1.mode, "deny");
        assert.deepEqual(skills1.excludeSkills, ["beta-skill"]);

        // 2. Saving Tools alone without touching Skills keeps deny mode intact.
        await openBotSheet(page, Number(created.id));
        assert.ok(await page.waitFor({ selector: familySwitch("local:core-coding") }));
        await page.click({ selector: familySwitch("local:core-coding") });
        await page.click({ selector: ".bot-sheet-footer button.primary" });
        await waitClosed(page);

        const skills2 = await app.bots.skillSettings(me, created.id);

        assert.equal(skills2.mode, "deny");
        assert.deepEqual(skills2.excludeSkills, ["beta-skill"]);
        assert.equal((await app.toolPolicies.allows(created.id, context))("bash"), true);
    },
);

test(
    "UI-4 U2b: blocked hand-edited preload blocks Skills Save until resolved, while Tools-only Save succeeds",
    browserOnly,
    async (t) => {
        seedSkills(["alpha-skill", "beta-skill"]);
        const { app, url, page } = await uiFixture(t, "u2b-blocked-preload");
        const folder = join(home, ".agents", "agents");
        const file = join(folder, "u2b-blocked.md");

        mkdirSync(folder, { recursive: true });
        writeFileSync(
            file,
            `---\nname: Blocked Preload\nnoidFolder: ${work}\ntools: [read]\nskills: [alpha-skill]\nnoid: {preloadSkills: [beta-skill]}\n---\nBlocked.\n`,
        );

        const me = owner(app);
        const created = await app.bots.create(
            me,
            { name: "Blocked Preload", kind: "host", folder: work },
            file,
            { tools: ["read"] },
        );

        await page.navigate(`${url}/s/${Number(created.id)}`);
        await openBotSheet(page, Number(created.id));

        // Open Skills to verify warning, then save Tools alone without touching Skills.
        await page.click({ selector: "#bot-tab-skills" });
        assert.ok(await page.waitFor({ selector: ".bot-skill-blocked" }));
        await page.click({ selector: "#bot-tab-tools" });
        assert.ok(await page.waitFor({ selector: familySwitch("local:research-web") }));
        await page.click({ selector: familySwitch("local:research-web") });
        await page.click({ selector: ".bot-sheet-footer button.primary" });
        await waitClosed(page);

        assert.ok(
            (await app.toolPolicies.view(me, created.id)).profileDefaults?.tools?.includes(
                "browser",
            ),
        );
        assert.deepEqual((await app.bots.skillSettings(me, created.id)).preloadSkills, [
            "beta-skill",
        ]);

        // Reopen, edit Skills without resolving beta-skill: Save stays disabled until resolved.
        await openBotSheet(page, Number(created.id));
        await page.click({ selector: "#bot-tab-skills" });
        assert.ok(await page.waitFor({ selector: ".bot-skill-blocked" }));
        await page.click({ selector: 'button.chip.pick[data-key="alpha-skill"]' });
        const saveDisabled = await page.evaluate(
            `document.querySelector('.bot-sheet-footer button.primary').disabled`,
        );

        assert.equal(saveDisabled, "true");
        await page.click({ selector: "#bot-tab-tools" });
        await page.click({ label: "Go to Preload skills" });
        await until(
            async () =>
                (await page.evaluate(`document.activeElement?.textContent.trim()`)) === "Allow",
            "Save feedback opened Skills and focused the blocked preload",
        );
        await page.click({ selector: ".bot-skill-blocked-item button:last-child" });
        await page.click({ selector: 'button.chip.pick[data-key="alpha-skill"]' });
        await page.click({ selector: ".bot-sheet-footer button.primary" });
        await waitClosed(page);
        assert.deepEqual((await app.bots.skillSettings(me, created.id)).preloadSkills, []);
    },
);

test(
    "Extensions Hub keeps extension tools out of Tools, supports 1-by-1 tool switches + settings icon, and saves",
    browserOnly,
    async (t) => {
        const { app, url, page } = await uiFixture(t, "u2b-ext-hub");
        const me = owner(app);

        await app.setExtensionEnabled(me, "nadi-evals.ts", true);
        const folder = join(home, ".agents", "agents");
        const file = join(folder, "u2b-ext.md");

        mkdirSync(folder, { recursive: true });
        writeFileSync(
            file,
            `---\nname: Ext Bot\nnoidFolder: ${work}\ntools: [read]\nnoid: {toolGroups: [missing-custom-group]}\n---\nExt.\n`,
        );

        const created = await app.bots.create(
            me,
            { name: "Ext Bot", kind: "host", folder: work },
            file,
            { tools: ["read"], toolGroups: ["missing-custom-group"] },
        );

        await page.navigate(`${url}/s/${Number(created.id)}`);
        await openBotSheet(page, Number(created.id));

        // Saved tool groups in Advanced allow targeted revocation of live/missing group IDs.
        const missingChip = 'button[data-saved-group="missing-custom-group"]';

        assert.ok(await page.waitFor({ selector: missingChip }));
        await page.click({ selector: missingChip });
        assert.equal(
            await page.evaluate(`document.querySelector('${missingChip}') !== null`),
            "false",
        );

        // Extension tools are NOT in Tools tab.
        assert.equal(
            await page.evaluate(
                `document.querySelector('[data-tool-family="plugin:noid-evals.ts"]') !== null`,
            ),
            "false",
        );

        // Open Extensions Hub: Evals has master switch + Tools SVG (no chevron).
        await page.click({ selector: "#bot-tab-extensions" });
        const evalsMaster = 'button[role="switch"][aria-label="Enable Evals"]';
        const evalsToolsBtn = 'button[data-part="ext-tools-btn"][aria-label^="Evals tools"]';

        assert.ok(await page.waitFor({ selector: evalsMaster }));
        assert.ok(await page.waitFor({ selector: evalsToolsBtn }));
        await page.click({ selector: evalsMaster });
        assert.ok(await page.waitFor({ selector: `${evalsMaster}[aria-checked="true"]` }));

        // Open 1-by-1 tools subpanel and turn off eval_run -> partial state.
        await page.click({ selector: evalsToolsBtn });
        assert.ok(await page.waitFor({ selector: toolSwitch("eval_run") }));
        await page.click({ selector: toolSwitch("eval_run") });
        assert.equal(
            await page.evaluate(
                `document.querySelector(${JSON.stringify(evalsToolsBtn)})?.classList.contains("partial")`,
            ),
            "true",
        );

        await page.click({ selector: ".bot-sheet-footer button.primary" });
        await waitClosed(page);

        const allows = await app.toolPolicies.allows(created.id, context);

        assert.equal(allows("eval_run"), false);
        assert.equal(allows("eval_list"), true);
        assert.deepEqual(
            (await app.toolPolicies.view(me, created.id)).profileDefaults?.toolGroups ?? [],
            [],
        );
    },
);

test(
    "UI-4 U2b: stale revision 409 keeps edits open and Discard edits and reload reads the updated file",
    browserOnly,
    async (t) => {
        const { app, url, page } = await uiFixture(t, "u2b-stale-rev");
        const me = owner(app);
        const folder = join(home, ".agents", "agents");
        const file = join(folder, "u2b-stale.md");

        mkdirSync(folder, { recursive: true });
        writeFileSync(
            file,
            `---\nname: Stale Bot\nnoidFolder: ${work}\ntools: [read]\n---\nStale.\n`,
        );

        const created = await app.bots.create(
            me,
            { name: "Stale Bot", kind: "host", folder: work },
            file,
            { tools: ["read"] },
        );

        await page.navigate(`${url}/s/${Number(created.id)}`);
        await openBotSheet(page, Number(created.id));
        assert.ok(await page.waitFor({ selector: familySwitch("local:core-coding") }));
        await page.click({ selector: familySwitch("local:core-coding") });

        // Externally update file before Save.
        writeFileSync(
            file,
            `---\nname: Stale Bot\nnoidFolder: ${work}\ntools: [read, edit]\n---\nStale updated.\n`,
        );
        await page.click({ selector: ".bot-sheet-footer button.primary" });
        assert.ok(await page.waitFor({ text: "Discard edits and reload" }));
        // Sheet stays open with unsaved Core coding still on.
        assert.equal(
            await page.evaluate(
                `document.querySelector(${JSON.stringify(familySwitch("local:core-coding"))})?.getAttribute('aria-checked')`,
            ),
            "true",
        );

        await page.click({ label: "Discard edits and reload" });
        await until(
            async () =>
                (await page.evaluate(
                    `document.querySelector(${JSON.stringify(familySwitch("local:core-coding"))})?.getAttribute('aria-checked')`,
                )) === "false",
            "discarding and reloading dropped stale edit",
        );
        await expandFamily(page, "local:core-coding");
        assert.equal(
            await page.evaluate(
                `document.querySelector('${toolSwitch("edit")}')?.getAttribute('aria-checked')`,
            ),
            "true",
        );
    },
);

test(
    "UI-4 U2b: delayed or failed tools load blocks core Save while basics Save stays independent",
    browserOnly,
    async (t) => {
        seedSkills(["alpha-skill"]);
        const { app, url, page } = await uiFixture(t, "u2b-f1-missing-source");
        const me = owner(app);
        const folder = join(home, ".agents", "agents");
        const file = join(folder, "u2b-f1.md");

        mkdirSync(folder, { recursive: true });
        writeFileSync(file, `---\nname: F1 Bot\nnoidFolder: ${work}\ntools: [read]\n---\nF1.\n`);

        const created = await app.bots.create(
            me,
            { name: "F1 Bot", kind: "host", folder: work },
            file,
            { tools: ["read"] },
        );

        await page.navigate(`${url}/s/${Number(created.id)}`);
        await page.evaluate(`
            const origFetch = window.fetch.bind(window);
            window.fetch = (input, init) => {
                const target = typeof input === "string" ? input : input.url;
                if (target.includes("/api/bots/${Number(created.id)}/tools") && (!init || !init.method || init.method === "GET")) {
                    return new Promise((_, reject) => {
                        window.__failTools = () => reject(new Error("tools unavailable"));
                    });
                }
                return origFetch(input, init);
            };
        `);

        await openBotSheetOnceListed(page, Number(created.id));
        await waitForSheet(page, ".bot-sheet");

        // Basics-only edit still enables Save while tools load is pending.
        await page.evaluate(`
            const input = document.querySelector('input[aria-label="Workspace path"]');
            input.value = ${JSON.stringify(home)};
            input.dispatchEvent(new Event('input', { bubbles: true }));
        `);
        assert.equal(
            await page.evaluate(
                `document.querySelector('.bot-sheet-footer button.primary').disabled`,
            ),
            "false",
        );
        await page.evaluate(`
            const input = document.querySelector('input[aria-label="Workspace path"]');
            input.value = ${JSON.stringify(work)};
            input.dispatchEvent(new Event('input', { bubbles: true }));
        `);

        // Edit Skills while tools source is null: Save stays disabled.
        await page.click({ selector: "#bot-tab-skills" });
        assert.ok(await page.waitFor({ selector: '.skill-form [role="radiogroup"]' }));
        await page.click({ selector: '.skill-form [role="radiogroup"] button:nth-child(2)' });
        assert.ok(await page.waitFor({ selector: 'button.chip.pick[data-key="alpha-skill"]' }));
        await page.click({ selector: 'button.chip.pick[data-key="alpha-skill"]' });
        assert.equal(
            await page.evaluate(
                `document.querySelector('.bot-sheet-footer button.primary').disabled`,
            ),
            "true",
        );

        await page.evaluate(`window.__failTools()`);
        await page.click({ selector: "#bot-tab-tools" });
        assert.ok(await page.waitFor({ text: "tools unavailable" }));
        assert.equal(
            await page.evaluate(
                `document.querySelector('.bot-sheet-footer button.primary').disabled`,
            ),
            "true",
        );
    },
);

test(
    "UI-4 U2c: pending Save disables fieldset and retrying failed extension Save does not re-POST tools",
    browserOnly,
    async (t) => {
        const { app, url, page } = await uiFixture(t, "u2b-f3-fieldset-retry");
        const me = owner(app);

        await app.setExtensionEnabled(me, "nadi-evals.ts", true);
        await app.setExtensionEnabled(me, "nadi-external-history.ts", true);
        const folder = join(home, ".agents", "agents");
        const file = join(folder, "u2b-f3.md");

        mkdirSync(folder, { recursive: true });
        writeFileSync(file, `---\nname: F3 Bot\nnoidFolder: ${work}\ntools: [read]\n---\nF3.\n`);

        const created = await app.bots.create(
            me,
            { name: "F3 Bot", kind: "host", folder: work },
            file,
            { tools: ["read"] },
        );

        await page.navigate(`${url}/s/${Number(created.id)}`);
        await page.evaluate(`
            const origFetch = window.fetch.bind(window);
            let extPutCount = 0;
            window.__toolPosts = [];
            window.fetch = async (input, init) => {
                const target = typeof input === "string" ? input : input.url;
                const method = (init?.method ?? "GET").toUpperCase();
                if (target.includes("/api/x/nadi-external-history") && target.endsWith("/sources") && method === "GET") {
                    return new Response(JSON.stringify({
                        sources: [{ id: "src-1", label: "Src 1", harness: "claude", pathDigest: "d1", enabled: true }],
                    }), { status: 200, headers: { "content-type": "application/json" } });
                }
                if (target.includes("/api/x/nadi-external-history") && target.endsWith("/grants")) {
                    if (method === "GET") {
                        return new Response(JSON.stringify({ grants: [] }), {
                            status: 200,
                            headers: { "content-type": "application/json" },
                        });
                    }
                    if (method === "PUT") {
                        extPutCount += 1;
                        if (extPutCount === 1) {
                            return new Response(JSON.stringify({ error: "ext failed" }), {
                                status: 500,
                                headers: { "content-type": "application/json" },
                            });
                        }
                        return new Response(JSON.stringify({ grants: [{ sourceId: "src-1", pathDigest: "d1" }] }), {
                            status: 200,
                            headers: { "content-type": "application/json" },
                        });
                    }
                }
                if (target.includes("/api/bots/${Number(created.id)}/tools") && method === "POST") {
                    window.__toolPosts.push(JSON.parse(String(init.body)));
                    if (window.__holdToolsPost) {
                        await new Promise((resolve) => {
                            window.__releaseToolsPost = resolve;
                        });
                    }
                }
                return origFetch(input, init);
            };
        `);

        await until(
            async () =>
                (await page.evaluate(
                    `(await import("/extensions/extension-ui.js")).hasBotSections()`,
                )) === "true",
            "extension botSection loaded",
        );
        await openBotSheet(page, Number(created.id));
        await page.click({ selector: "#bot-tab-extensions" });
        const evalsMaster = 'button[role="switch"][aria-label="Enable Evals"]';

        assert.ok(await page.waitFor({ selector: evalsMaster }));
        await page.click({ selector: evalsMaster });
        const histSettings =
            'button[data-part="ext-settings-btn"][aria-label="External history settings"]';

        assert.ok(await page.waitFor({ selector: histSettings }));
        await page.click({ selector: histSettings });
        assert.ok(await page.waitFor({ selector: 'button.chip.pick[data-key="src-1"]' }));
        await page.click({ selector: 'button.chip.pick[data-key="src-1"]' });

        await page.evaluate(`window.__holdToolsPost = true`);
        await page.click({ selector: ".bot-sheet-footer button.primary" });
        await until(
            async () => (await page.evaluate(`window.__toolPosts.length`)) === "1",
            "core tools POST pending",
        );

        assert.equal(
            await page.evaluate(`document.querySelector('fieldset.bot-sheet-fieldset').disabled`),
            "true",
        );
        assert.equal(
            await page.evaluate(
                `document.querySelector('fieldset.bot-sheet-fieldset button[data-key="src-1"]').matches(':disabled')`,
            ),
            "true",
        );

        await page.evaluate(`window.__holdToolsPost = false; window.__releaseToolsPost();`);
        assert.ok(await page.waitFor({ text: "Still pending: External history" }));

        // Retry extension Save: must NOT replay POST /tools.
        await page.click({ selector: ".bot-sheet-footer button.primary" });
        await waitClosed(page);
        assert.equal(await page.evaluate(`window.__toolPosts.length`), "1");
        assert.ok(
            JSON.parse(await page.evaluate(`JSON.stringify(window.__toolPosts[0].tools)`)).includes(
                "eval_run",
            ),
        );
    },
);

test(
    "UI-4 U2b: off-catalogue active preload appears in Allowed skills when switching to Only these and None clears it",
    browserOnly,
    async (t) => {
        seedSkills(["alpha-skill"]);
        const { app, url, page } = await uiFixture(t, "u2b-f4-off-catalogue-preload");
        const me = owner(app);
        const folder = join(home, ".agents", "agents");
        const file = join(folder, "u2b-f4.md");

        mkdirSync(folder, { recursive: true });
        writeFileSync(
            file,
            `---\nname: F4 Bot\nnoidFolder: ${work}\ntools: [read]\nnoid: {preloadSkills: [offline-preload]}\n---\nF4.\n`,
        );

        const created = await app.bots.create(
            me,
            { name: "F4 Bot", kind: "host", folder: work },
            file,
            { tools: ["read"] },
        );

        await page.navigate(`${url}/s/${Number(created.id)}`);
        await openBotSheet(page, Number(created.id));
        await page.click({ selector: "#bot-tab-skills" });
        assert.ok(await page.waitFor({ selector: '.skill-form [role="radiogroup"]' }));
        await page.click({ selector: '.skill-form [role="radiogroup"] button:nth-child(2)' });
        assert.ok(await page.waitFor({ text: "Allowed skills" }));

        const inAllowed = await page.evaluate(`
            const set = [...document.querySelectorAll('fieldset.chip-set')]
                .find((el) => el.querySelector('.chip-set-title')?.textContent === 'Allowed skills');
            return set?.querySelector('button.chip.pick[data-key="offline-preload"]')?.getAttribute('aria-pressed') ?? null;
        `);

        assert.equal(inAllowed, "true");

        await page.click({ selector: 'button[aria-label="Pick no Allowed skills"]' });
        const afterClear = JSON.parse(
            await page.evaluate(`
                const sets = [...document.querySelectorAll('fieldset.chip-set')];
                const allowed = sets.find((el) => el.querySelector('.chip-set-title')?.textContent === 'Allowed skills');
                const preload = sets.find((el) => el.querySelector('.chip-set-title')?.textContent === 'Preload skills');
                return JSON.stringify({
                    allowedChip: allowed?.querySelector('button.chip.pick[data-key="offline-preload"]') !== null,
                    preloadChip: preload?.querySelector('button.chip.pick[data-key="offline-preload"]') !== null,
                });
            `),
        );

        assert.deepEqual(afterClear, { allowedChip: false, preloadChip: false });
        await page.click({ selector: ".bot-sheet-footer button.primary" });
        await waitClosed(page);
        assert.deepEqual((await app.bots.skillSettings(me, created.id)).preloadSkills, []);
    },
);

function seedCategorizedSkill(relDir: string, name: string) {
    const dir = join(home, ".agents", "skills", relDir);

    mkdirSync(dir, { recursive: true });
    writeFileSync(
        join(dir, "SKILL.md"),
        `---\nname: ${name}\ndescription: Fixture ${name}\n---\nBody for ${name}.\n`,
    );
}

test(
    "UI-4 U2c: skills group by directory category with per-category All/None, filter auto-expand, and no top-level Preload All",
    browserOnly,
    async (t) => {
        const skillsRoot = join(home, ".agents", "skills");

        for (const old of ["alpha-skill", "beta-skill", "top-skill", "shared", "work"]) {
            rmSync(join(skillsRoot, old), { recursive: true, force: true });
        }

        seedCategorizedSkill("top-skill", "top-skill");
        seedCategorizedSkill("shared/alpha-skill", "alpha-skill");
        seedCategorizedSkill("work/beta-skill", "beta-skill");

        for (let i = 1; i <= 9; i += 1) {
            seedCategorizedSkill(`work/work-${i}`, `work-${i}`);
        }

        t.after(() => {
            for (const dir of ["top-skill", "shared", "work"]) {
                rmSync(join(skillsRoot, dir), { recursive: true, force: true });
            }
        });

        const { app, url, page } = await uiFixture(t, "u2c-skill-categories");
        const me = owner(app);
        const folder = join(home, ".agents", "agents");
        const file = join(folder, "u2c-skills.md");

        mkdirSync(folder, { recursive: true });
        writeFileSync(
            file,
            `---\nname: Skill Cats\nnoidFolder: ${work}\ntools: [read]\n---\nSkills.\n`,
        );

        const created = await app.bots.create(
            me,
            { name: "Skill Cats", kind: "host", folder: work },
            file,
            { tools: ["read"] },
        );

        await page.navigate(`${url}/s/${Number(created.id)}`);
        await openBotSheet(page, Number(created.id));
        await page.click({ selector: "#bot-tab-skills" });
        assert.ok(await page.waitFor({ selector: '.skill-form [role="radiogroup"]' }));

        // Preload omits top-level All while keeping category-level All.
        assert.equal(
            await page.evaluate(
                `document.querySelector('button[aria-label="Pick all Preload skills"]') !== null`,
            ),
            "false",
        );
        assert.equal(
            await page.evaluate(
                `document.querySelector('button[aria-label="Pick all General Preload skills"]') !== null`,
            ),
            "true",
        );

        // In All skills mode, toggling a folder switch off auto-flips to All except these and Reset to All restores preloads.
        await page.click({ selector: 'button[aria-label="Pick all shared Preload skills"]' });
        await page.click({ selector: 'button[role="switch"][aria-label="Toggle all in shared"]' });
        assert.ok(await page.waitFor({ selector: ".bot-skill-flip-banner" }));
        await page.click({ label: "Reset to All" });
        assert.equal(
            await page.evaluate(`document.querySelector('.bot-skill-flip-banner') !== null`),
            "false",
        );
        assert.equal(
            await page.evaluate(`
                const preload = [...document.querySelectorAll('fieldset.chip-set')]
                    .find((el) => el.querySelector('.chip-set-title')?.textContent === 'Preload skills');
                const shared = [...preload.querySelectorAll('.chip-set-cat-toggle')]
                    .find((btn) => btn.querySelector('.chip-set-cat-name')?.textContent.trim() === 'shared');
                return shared?.querySelector('.chip-set-count')?.textContent.trim();
            `),
            "1/1",
        );
        await page.click({ selector: 'button[aria-label="Pick no shared Preload skills"]' });

        // Switch to Only these: verify General, shared, work category headers and per-category Switch.
        await page.click({ selector: '.skill-form [role="radiogroup"] button:nth-child(2)' });
        assert.ok(await page.waitFor({ selector: 'input[aria-label="Filter Allowed skills"]' }));

        const headers = JSON.parse(
            await page.evaluate(`
                const allowed = [...document.querySelectorAll('fieldset.chip-set')]
                    .find((el) => el.querySelector('.chip-set-title')?.textContent === 'Allowed skills');
                return JSON.stringify([...allowed.querySelectorAll('.chip-set-cat-toggle')].map((btn) => ({
                    name: btn.querySelector('.chip-set-cat-name')?.textContent.trim(),
                    expanded: btn.getAttribute('aria-expanded'),
                })));
            `),
        );

        assert.deepEqual(headers, [
            { name: "General", expanded: "true" },
            { name: "Built-in", expanded: "false" },
            { name: "shared", expanded: "false" },
            { name: "work", expanded: "false" },
        ]);

        await page.click({ selector: 'button[role="switch"][aria-label="Toggle all in shared"]' });
        assert.equal(
            await page.evaluate(`
                const allowed = [...document.querySelectorAll('fieldset.chip-set')]
                    .find((el) => el.querySelector('.chip-set-title')?.textContent === 'Allowed skills');
                const shared = [...allowed.querySelectorAll('.chip-set-cat-toggle')]
                    .find((btn) => btn.querySelector('.chip-set-cat-name')?.textContent.trim() === 'shared');
                return shared?.querySelector('.chip-set-count')?.textContent.trim();
            `),
            "1/1",
        );
        await page.click({ selector: 'button[role="switch"][aria-label="Toggle all in shared"]' });
        assert.equal(
            await page.evaluate(`
                const allowed = [...document.querySelectorAll('fieldset.chip-set')]
                    .find((el) => el.querySelector('.chip-set-title')?.textContent === 'Allowed skills');
                const shared = [...allowed.querySelectorAll('.chip-set-cat-toggle')]
                    .find((btn) => btn.querySelector('.chip-set-cat-name')?.textContent.trim() === 'shared');
                return shared?.querySelector('.chip-set-count')?.textContent.trim();
            `),
            "0/1",
        );

        // Filtering auto-expands matching collapsed categories (shared -> alpha-skill, work -> beta-skill).
        await page.type({ selector: 'input[aria-label="Filter Allowed skills"]' }, "skill");
        assert.ok(await page.waitFor({ selector: 'button.chip.pick[data-key="beta-skill"]' }));
        assert.equal(
            await page.evaluate(`
                const allowed = [...document.querySelectorAll('fieldset.chip-set')]
                    .find((el) => el.querySelector('.chip-set-title')?.textContent === 'Allowed skills');
                const work = [...allowed.querySelectorAll('.chip-set-cat-toggle')]
                    .find((btn) => btn.querySelector('.chip-set-cat-name')?.textContent.trim() === 'work');
                return work?.getAttribute('aria-expanded');
            `),
            "true",
        );
    },
);

test(
    "UI-4 U2c: instructions viewer renders preview and instructions text from fresh session with Escape safety, and no-file bot edits save",
    browserOnly,
    async (t) => {
        const { app, url, page } = await uiFixture(t, "u2c-instructions");
        const me = owner(app);
        const folder = join(home, ".agents", "agents");
        const file = join(folder, "u2c-inst.md");

        mkdirSync(folder, { recursive: true });
        writeFileSync(
            file,
            `---\nname: Inst Bot\nnoidFolder: ${work}\ntools: [read]\n---\n# Heading\n\nBody **bold** with [notes](notes.md) and \`src/index.ts\`.\n`,
        );

        const fileBot = await app.bots.create(
            me,
            { name: "Inst Bot", kind: "host", folder: work },
            file,
            { tools: ["read"] },
        );
        const noFileBot = await app.bots.create(me, {
            name: "No File Bot",
            kind: "host",
            folder: work,
            instructions: "Initial no-file.",
        });

        const createdFresh = await fetch(`${url}/api/profile-sessions/${Number(fileBot.id)}`, {
            method: "POST",
            headers: {
                authorization: `Bearer ${app.config.ownerToken}`,
                "x-pocket": "1",
                "content-type": "application/json",
            },
            body: JSON.stringify({ requestId: "u2c-inst-fresh" }),
        });

        assert.equal(createdFresh.status, 200);
        const freshBody = (await createdFresh.json()) as { id?: number; conversationId?: number };
        const freshId = freshBody.id ?? freshBody.conversationId;

        await page.navigate(`${url}/s/${freshId}`);
        await openBotSheet(page, Number(fileBot.id));
        assert.ok(await page.waitFor({ selector: familySwitch("local:research-web") }));
        await page.click({ selector: familySwitch("local:research-web") });
        await page.click({ selector: '[data-part="bot-instructions-row"] button' });
        await waitForSheet(page, ".bot-subsheet");
        assert.ok(await page.waitFor({ selector: ".bot-instructions-preview-body strong" }));
        assert.equal(
            await page.evaluate(
                `document.querySelector('.bot-instructions-preview-body strong')?.textContent.trim()`,
            ),
            "bold",
        );
        assert.equal(
            await page.evaluate(
                `document.querySelector('.bot-instructions-preview-body .md')?.getAttribute('data-md-static')`,
            ),
            "true",
        );
        assert.equal(
            await page.evaluate(
                `document.querySelector('.bot-instructions-preview-body code[data-path]') === null`,
            ),
            "true",
            "static instructions preview omits interactive data-path on inline code",
        );

        const routeBeforeLink = await page.evaluate(`location.pathname`);

        await page.click({ selector: '.bot-instructions-preview-body a[data-path="notes.md"]' });
        await page.evaluate(`
            const inlineCode = [...document.querySelectorAll('.bot-instructions-preview-body code')]
                .find((el) => el.textContent === 'src/index.ts');
            inlineCode.click();
            inlineCode.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        `);
        assert.equal(await page.evaluate(`location.pathname`), routeBeforeLink);
        assert.equal(
            await page.evaluate(`document.querySelector('.bot-instructions-subsheet') !== null`),
            "true",
            "clicking file references in static instructions preview keeps instructions modal open",
        );
        assert.equal(
            await page.evaluate(`document.querySelector('.bot-sheet') !== null`),
            "true",
            "clicking file references in static instructions preview keeps Edit Bot open",
        );

        await page.evaluate(`
            [...document.querySelectorAll('.bot-subsheet [role="tab"]')]
                .find((el) => el.textContent.trim() === 'Instructions text')
                .click();
        `);
        assert.ok(await page.waitFor({ selector: ".bot-instructions-source" }));
        assert.match(
            String(
                await page.evaluate(
                    `document.querySelector('.bot-instructions-source')?.textContent`,
                ),
            ),
            /# Heading[\s\S]*\*\*bold\*\*/,
        );

        await page.press("Escape");
        await until(
            async () =>
                (await page.evaluate(`document.querySelector('.bot-subsheet') === null`)) ===
                "true",
            "Escape closed instructions viewer",
        );
        assert.equal(
            await page.evaluate(`document.querySelector('.bot-sheet') !== null`),
            "true",
            "BotSheet remains open after Escape from instructions viewer",
        );
        assert.equal(
            await page.evaluate(
                `document.querySelector(${JSON.stringify(familySwitch("local:research-web"))}).getAttribute('aria-checked')`,
            ),
            "true",
        );

        // No-file bot: edit instructions in .bot-instructions-editor, click Done, and Save.
        await page.navigate(`${url}/s/${Number(noFileBot.id)}`);
        await openBotSheet(page, Number(noFileBot.id));
        assert.ok(await page.waitFor({ text: "Profile defaults: Nadi" }));
        await page.click({ selector: '[data-part="bot-instructions-row"] button' });
        await waitForSheet(page, ".bot-subsheet");
        assert.ok(await page.waitFor({ selector: ".bot-instructions-editor" }));
        await page.type({ selector: ".bot-instructions-editor" }, "Updated no-file instructions.");
        await page.click({ selector: ".bot-subsheet .bot-sheet-footer button.primary" });
        await until(
            async () =>
                (await page.evaluate(`document.querySelector('.bot-subsheet') === null`)) ===
                "true",
            "Done closed instructions editor",
        );
        // Wait past back.js's 280ms double-tap guard after Done closes the subsheet.
        await new Promise((resolve) => setTimeout(resolve, 350));
        assert.ok(await page.waitFor({ selector: ".bot-sheet-footer button.primary:enabled" }));
        await page.click({ selector: ".bot-sheet-footer button.primary" });
        await waitClosed(page);
        assert.equal(
            (await app.agentState(noFileBot.id))?.instructions,
            "Updated no-file instructions.",
        );
    },
);

test("legacy owner-store wire values keep the tool Save recheck", browserOnly, async (t) => {
    const { app, url, page } = await uiFixture(t, "legacy-tool-source");
    const me = owner(app);
    const { id } = await app.bots.create(me, { name: "No File Bot", kind: "host", folder: work });

    await page.navigate(`${url}/s/${Number(id)}`);
    await page.evaluate(`
        const realFetch = window.fetch.bind(window);
        window.ownerStoreReads = 0;
        window.fetch = async (input, init) => {
            const response = await realFetch(input, init);
            if (!response.ok || !response.url.includes('/api/bots/${Number(id)}/tools')) return response;
            if (!init?.method || init.method === 'GET') window.ownerStoreReads++;
            const view = await response.json();
            if (view.source === 'nadi') view.source = 'noid';
            if (view.profileDefaults?.source === 'nadi') view.profileDefaults.source = 'noid';
            return new Response(JSON.stringify(view), {status: response.status, headers: response.headers});
        };
    `);
    await openBotSheet(page, Number(id));
    await page.click({ selector: "#bot-tab-tools" });
    await openAdvanced(page);
    const defaults = 'button[role="switch"][aria-label="Default working tools"]';
    const research = familySwitch("local:research-web");

    assert.ok(await page.waitFor({ selector: defaults }));
    await page.click({ selector: defaults });
    assert.ok(await page.waitFor({ selector: research }));
    await page.click({ selector: research });
    const readsBeforeSave = Number(await page.evaluate("window.ownerStoreReads"));

    await page.click({ selector: ".bot-sheet-footer button.primary" });
    await waitClosed(page);
    assert.ok(readsBeforeSave > 0);
    assert.ok(Number(await page.evaluate("window.ownerStoreReads")) > readsBeforeSave);
    assert.ok((await app.toolPolicies.view(me, id)).profileDefaults?.tools?.includes("browser"));
});

// TG-2B-U: templates in Edit bot → Tools and in Settings. Bodies sent are recorded in the page.
const templatesFile = join(home, ".agents", "nadi", "tool-templates.yaml");
const offFlags =
    "{mail: false, chatSearch: false, botSettings: false, sessionTools: false, desktop: false}";

function seedTemplates() {
    mkdirSync(join(home, ".agents", "nadi"), { recursive: true });
    writeFileSync(
        templatesFile,
        `templates:\n    dev: {label: Dev, toolGroups: [core-coding], tools: [], mcp: [], system: ${offFlags}}\n    lite: {label: Lite, tools: [read], mcp: [], system: ${offFlags}}\n`,
    );
}

async function recordPosts(page: BrowserPage, delayed: string) {
    await page.evaluate(`
        window.posts = [];
        const real = window.fetch;
        window.fetch = async (url, init) => {
            if (init?.method === "POST" || init?.method === "PUT" || init?.method === "DELETE") {
                window.posts.push({ url: String(url), body: init.body ? JSON.parse(init.body) : null });
            }
            if (String(url).includes(${JSON.stringify(delayed)}) || String(init?.body ?? "").includes(${JSON.stringify(delayed)})) {
                await new Promise((r) => setTimeout(r, 400));
            }
            return real(url, init);
        };
    `);
}

test(
    "Edit bot: Om's legacy live follow is fail-closed until it detaches from its card, keeping its access",
    browserOnly,
    async (t) => {
        const omFile = join(home, ".agents", "agents", "om.md");
        const dataDir = join(root, "tpl-follow-om-ui");
        const initial = await openApp(model, dataDir, undefined, { mainBot: true });

        await initial.close();
        mkdirSync(join(home, ".agents", "agents"), { recursive: true });
        seedTemplates();
        writeFileSync(
            omFile,
            `---\nmain: true\nname: Om\nnoidFolder: ${work}\nhostDevelopment: true\ntools: [read]\nnadi: {template: dev, templateMode: follow}\n---\nOm instructions.\n`,
        );
        const { app, url, page } = await uiFixture(t, "tpl-follow-om-ui", {
            mainBot: true,
            hostCutoverUntil: new Date(Date.now() + 120_000).toISOString(),
        });
        const omId = app.sessionTools.mainBotSession()!;
        const allows = () => app.toolPolicies.allows(omId, context);

        assert.equal((await allows())("bash"), true);
        writeFileSync(templatesFile, "templates: [broken");
        await page.navigate(`${url}/s/${Number(omId)}`);
        await openBotSheet(page, Number(omId));
        assert.ok(await page.waitFor({ selector: '[data-part="unresolved-template-banner"]' }));
        assert.ok(await page.waitFor({ selector: '[data-action="detach"]:disabled' }));
        await expandFamily(page, "local:code-read");
        assert.ok(await page.waitFor({ selector: `${toolSwitch("read")}:disabled` }));
        assert.equal((await allows())("bash"), false, "an unreadable recipe grants nothing");
        seedTemplates();
        await page.press("Escape");
        await waitPastTapGuard();
        await openBotSheet(page, Number(omId));
        assert.ok(await page.waitFor({ selector: '[data-action="detach"]:enabled' }));
        await page.click({ selector: '[data-action="detach"]' });
        assert.ok(await page.waitFor({ text: "Detach preview" }));
        await page.click({ selector: '[data-action="confirm-detach"]' });
        await expandFamily(page, "local:code-read");
        assert.ok(await page.waitFor({ selector: `${toolSwitch("read")}:enabled` }));
        assert.equal((await allows())("bash"), true);
        assert.doesNotMatch(readFileSync(omFile, "utf8"), /templateMode/);
        assert.match(readFileSync(omFile, "utf8"), /template: dev/);
    },
);

test(
    "Settings → Tool templates: followers block Save until detached; checked bots get Changes only or Replace",
    browserOnly,
    async (t) => {
        seedTemplates();
        const { app, page } = await uiFixture(t, "tpl-apply-ui");
        const me = owner(app);
        const { id: follower, bot } = await app.bots.create(me, {
            name: "Old Follower",
            kind: "host",
            folder: work,
        });
        const { id: coach } = await app.bots.create(me, {
            name: "Coach",
            kind: "host",
            folder: work,
        });
        const card = (id: typeof coach) => `[data-apply-bot="${Number(id)}"]`;
        const saveButton = '[data-part="save-template"]';

        await app.toolPolicies.save(me, coach, {
            replaceLocal: true,
            tools: ["grep"],
            toolGroups: ["core-coding"],
            system: { botSettings: false },
            mcp: ["fixture", "!fixture:unlisted"],
        });
        await app.harness.commit(async (tx) => {
            const { bots } = await tx.doc(BotPoliciesDoc);

            bots[bot.id] = { ...bots[bot.id], template: "dev", templateMode: "follow" };
        }, context);
        await app.toolPolicies.syncTemplates();
        await page.evaluate(
            `(await import("/sessions/stream/store.js")).openSettings("ext:nadi-tools-ui:tools", "templates")`,
        );
        assert.ok(await page.waitFor({ text: "Still following live: Old Follower" }));
        await page.click({ selector: '[data-template-id="dev"] .tg-card-head button' });
        assert.ok(await page.waitFor({ text: "Delete template" }));
        await page.click({ label: "Delete template" });
        assert.ok(await page.waitFor({ selector: '[data-part="delete-blocked-followers"]' }));
        await page.press("Escape");
        await new Promise((resolve) => setTimeout(resolve, 350));
        await page.evaluate(`
            [...document.querySelectorAll('.tg-editor-section-head')]
                .find((el) => el.textContent.includes('Capabilities')).click();
        `);
        await page.click({ selector: 'button[role="switch"][aria-label="Change own settings"]' });
        await page.click({ label: "Preview" });
        assert.ok(await page.waitFor({ selector: '[data-part="legacy-followers"]' }));
        assert.ok(await page.waitFor({ selector: `${saveButton}:disabled` }));
        await page.click({ selector: `[data-legacy-follower="${Number(follower)}"] button` });
        assert.ok(await page.waitFor({ selector: card(coach) }));
        assert.equal(
            await page.evaluate(`document.querySelector('${saveButton}').textContent.trim()`),
            "Save template only",
        );
        assert.match(
            await page.evaluate(`document.querySelector('${card(coach)}').innerText`),
            /Change own settings/,
        );
        await checkReplacePreview(page, card(coach));
        await page.click({ label: "Changes only" });
        assert.equal(
            await page.evaluate(`document.querySelector('${saveButton}').textContent.trim()`),
            "Save & apply to 1 bot",
        );
        await app.toolPolicies.save(me, coach, { replaceLocal: true, tools: ["grep", "ls"] });
        await page.click({ selector: saveButton });
        assert.ok(await page.waitFor({ text: "A bot changed since the preview" }));
        await page.click({ label: "Refresh preview" });
        assert.ok(await page.waitFor({ selector: `${saveButton}:enabled` }));
        await page.click({ selector: saveButton });
        assert.ok(await page.waitFor({ text: "applied to Coach" }));
        const coachNow = await app.toolPolicies.allows(coach, context);

        assert.equal(coachNow("bot_settings"), true);
        assert.equal(
            coachNow("chat_search"),
            true,
            "Changes only keeps the bot's other capabilities",
        );
        assert.equal(
            (await app.toolPolicies.allows(follower, context))("bot_settings"),
            false,
            "unchecked bots never change",
        );
    },
);

async function checkReplacePreview(page: BrowserPage, card: string) {
    await page.click({ selector: `${card} input[type="checkbox"]` });
    await page.click({ label: "Replace tools" });
    const denyWarning = await page.evaluate(
        `Array.from(document.querySelectorAll('${card} .widens')).map((row) => row.innerText).join(" ")`,
    );

    assert.match(denyWarning, /Stops excluding MCP tools[\s\S]*fixture:unlisted/);
    assert.doesNotMatch(
        await page.evaluate(`document.querySelector('${card}').innerText`),
        /Chat search|chatSearch/i,
    );
}

test(
    "TOOLS-UX-2: Why isn't this available? diagnoses extension_off, not_granted, excluded, and unknown",
    browserOnly,
    async (t) => {
        const { app, url, page } = await uiFixture(t, "tpl-diagnose-ui");

        await page.setViewport({ width: 1280, height: 800, scale: 1, mobile: false });
        await page.evaluate(
            `(await import("/appearance/theme.js")).setPrefs({ theme: "noid-light" })`,
        );
        const { id } = await app.bots.create(owner(app), {
            name: "Diag Bot",
            kind: "host",
            folder: work,
        });

        await app.toolPolicies.save(owner(app), id, {
            replaceLocal: true,
            tools: ["read"],
            excludeTools: ["write"],
        });
        await page.navigate(`${url}/s/${Number(id)}`);
        await openBotSheet(page, Number(id));
        assert.ok(await page.waitFor({ selector: '[data-part="diagnose-trigger"]' }));
        await page.click({ selector: '[data-part="diagnose-trigger"]' });
        await waitForSheet(page, ".tg-diagnose-subsheet");
        await page.click({ label: "Capabilities in this room" });
        assert.ok(
            await page.waitFor({
                selector: 'html[data-mode="light"] [data-part="room-capabilities"]',
            }),
        );
        await page.click({ label: "Capabilities in this room" });

        const searchDiagnose = async (term: string, expectedToolSelector: string) => {
            await page.evaluate(`
                const input = document.querySelector('.tg-diagnose-subsheet input[type="search"]');
                input.value = ${JSON.stringify(term)};
                input.dispatchEvent(new Event('input', { bubbles: true }));
            `);
            assert.ok(await page.waitFor({ selector: expectedToolSelector }));

            return page.evaluate(
                `document.querySelector(${JSON.stringify(expectedToolSelector)}).innerText`,
            );
        };

        const agText = await searchDiagnose("antigravity", '[data-diag-tool="antigravity"]');

        assert.match(agText, /^Extension is off[\s\S]*antigravity/);
        assert.match(agText, /Extension .* is off\.[\s\S]*Open Extensions/);

        const reqText = await searchDiagnose("request_secret", '[data-diag-tool="request_secret"]');

        assert.match(reqText, /^Not granted[\s\S]*request_secret/);

        const writeText = await searchDiagnose("write", '[data-diag-tool="write"]');

        assert.match(writeText, /^Explicitly excluded[\s\S]*write/);

        const unknownText = await searchDiagnose("no_such_tool", '[data-diag-tool="no_such_tool"]');

        assert.match(unknownText, /^Not recognized[\s\S]*no_such_tool/);
    },
);

test(
    "Settings → Tool templates: Preview, then Save; a 409 keeps the draft",
    browserOnly,
    async (t) => {
        const { page } = await uiFixture(t, "tpl-settings-ui");

        seedTemplates();
        await page.evaluate(
            `(await import("/sessions/stream/store.js")).openSettings("ext:nadi-tools-ui:tools", "templates")`,
        );
        assert.ok(await page.waitFor({ selector: '[data-template-id="lite"] button' }));
        await page.click({ selector: '[data-template-id="lite"] button' });
        await page.type({ label: "Template description" }, "Read only");
        await recordPosts(page, "tool-templates/preview");
        await page.click({ label: "Preview" });
        // The draft cannot change while its preview is in flight.
        assert.equal(
            await page.evaluate(`document.querySelector("fieldset.tg-form").disabled`),
            "true",
        );
        assert.ok(await page.waitFor({ text: "Only the template changes" }));
        // Another writer changed the file: Save gets a 409, the draft stays, and a new Preview saves it.
        writeFileSync(templatesFile, `${readFileSync(templatesFile, "utf8")}# hand edit\n`);
        await page.click({ label: "Save template only" });
        assert.ok(await page.waitFor({ text: "templates file changed" }));
        await page.click({ label: "Preview" });
        assert.ok(await page.waitFor({ selector: ".tg-form button.primary:enabled" }));
        await page.click({ label: "Save template only" });
        assert.ok(await page.waitFor({ text: "Read only" }));
        assert.match(readFileSync(templatesFile, "utf8"), /description: Read only/);
    },
);

test(
    "Settings → Tool templates: missing file offers Create starter templates button",
    browserOnly,
    async (t) => {
        const { page } = await uiFixture(t, "tpl-seed-ui");

        rmSync(templatesFile, { force: true });
        t.after(() => rmSync(templatesFile, { force: true }));
        await page.evaluate(
            `(await import("/sessions/stream/store.js")).openSettings("ext:nadi-tools-ui:tools", "templates")`,
        );
        assert.ok(await page.waitFor({ text: "Create starter templates" }));
        await page.click({ label: "Create starter templates" });
        assert.ok(await page.waitFor({ selector: '[data-template-id="assistant"]' }));
        assert.ok(await page.waitFor({ selector: '[data-template-id="dev-review"]' }));
    },
);

test(
    "Issue #7 + 3a: default-tools exclusions, then Apply template copies a template once",
    browserOnly,
    async (t) => {
        const { app, url, page } = await uiFixture(t, "tpl-a2-ui");
        const { id } = await app.bots.create(owner(app), {
            name: "Auto Bot",
            kind: "host",
            folder: work,
        });

        seedTemplates();
        await page.navigate(`${url}/s/${Number(id)}`);
        await openBotSheet(page, Number(id));

        // 1. Default working tools ON still allows excluding specific tools (3a).
        assert.ok(
            await page.waitFor({
                selector:
                    'button[role="switch"][aria-label="Default working tools"][aria-checked="true"]',
            }),
        );
        await expandFamily(page, "local:core-coding");
        await page.click({ selector: toolSwitch("bash") });
        await page.click({ selector: ".bot-sheet-footer button.primary" });
        await waitClosed(page);
        assert.equal((await app.toolPolicies.allows(id, context))("read"), true);
        assert.equal((await app.toolPolicies.allows(id, context))("bash"), false);
        const view3a = await app.toolPolicies.view(owner(app), id);

        assert.equal(view3a.profileDefaults.usesDefaults, true);
        assert.deepEqual(view3a.profileDefaults.excludeTools, ["bash"]);

        // 2. Apply template copies Dev's exact picks into the draft; Save writes them and nothing follows Dev.
        await openBotSheet(page, Number(id));
        await page.select({ selector: 'select[aria-label="Apply template"]' }, "dev");
        await expandFamily(page, "local:core-coding");
        assert.ok(await page.waitFor({ selector: `${toolSwitch("bash")}[aria-checked="true"]` }));
        const save = app.toolPolicies.save.bind(app.toolPolicies);
        const sent: unknown[] = [];

        app.toolPolicies.save = (user, botId, body) => (sent.push(body), save(user, botId, body));
        await page.click({ selector: ".bot-sheet-footer button.primary" });
        await waitClosed(page);
        app.toolPolicies.save = save;
        // The marker makes the server refuse linked shared keys and move only these fields.
        assert.equal((sent[0] as { fromTemplate?: boolean }).fromTemplate, true);
        assert.equal((await app.toolPolicies.allows(id, context))("bash"), true);
        assert.equal(
            (await app.toolPolicies.view(owner(app), id)).profileDefaults.template,
            undefined,
        );
    },
);

test(
    "Tools settings can pick an ungrouped opt-in or set Everything installed",
    browserOnly,
    async (t) => {
        const { app, url, page } = await uiFixture(t, "tpl-all-tools-ui");
        const { id } = await app.bots.create(owner(app), { name: "Inventory Bot" });

        seedTemplates();
        await page.navigate(`${url}/s/${Number(id)}`);
        await openBotSheet(page, Number(id));
        await page.click({ selector: "#bot-tab-extensions" });
        const bgMaster = 'button[role="switch"][aria-label="Enable Background"]';

        assert.ok(await page.waitFor({ selector: `${bgMaster}[aria-checked="false"]` }));
        await page.navigate(`${url}/s/${Number(id)}`);
        await page.evaluate(
            `(await import("/sessions/stream/store.js")).openSettings("ext:nadi-tools-ui:tools", "templates")`,
        );
        const lite = '.tg-settings-row[data-template-id="lite"]';

        assert.ok(await page.waitFor({ selector: `${lite} button` }));
        await page.click({ selector: `${lite} button` });
        assert.ok(await page.waitFor({ selector: ".tg-editor-section-head" }));
        await page.click({ selector: ".tg-editor-section-head" });
        await page.click({ label: "Edit Tools" });
        const optIn = 'button.chip.pick[data-key="background"]';

        assert.ok(await page.waitFor({ selector: `${optIn} .chip-note` }));
        assert.equal(
            await page.evaluate(`document.querySelector('${optIn} .chip-note').textContent`),
            "opt-in",
        );

        for (const name of ["classify", "skill_sort_dry_run"]) {
            const selector = `button.chip.pick[data-key="${name}"] .chip-note`;

            assert.equal(
                await page.evaluate(`document.querySelector('${selector}').textContent`),
                "not in built-in groups",
            );
        }

        await page.click({ selector: optIn });
        assert.ok(await page.waitFor({ selector: `${optIn}[aria-pressed="true"]` }));
        await page.click({ selector: '[role="switch"][aria-label="Everything installed"]' });
        await page.click({ label: "Preview" });
        assert.ok(await page.waitFor({ selector: ".tg-form button.primary:enabled" }));
        await page.click({ label: "Save template only" });
        assert.ok(await page.waitFor({ selector: `${lite} .tg-spec-lines` }));
        assert.match(
            await page.evaluate(`document.querySelector('${lite} .tg-spec-lines').innerText`),
            /Everything installed \(grows\)/,
        );
        assert.match(readFileSync(templatesFile, "utf8"), /allTools: true/);
    },
);

test("Edit bot asks before discarding through each sheet close path", browserOnly, async (t) => {
    const { app, url, page } = await uiFixture(t, "bot-dirty-close");
    const bot = await app.bots.create(owner(app), {
        name: "Draft Bot",
        kind: "host",
        folder: work,
    });

    await page.navigate(`${url}/s/${Number(bot.id)}`);
    await openBotSheet(page, Number(bot.id));
    await page.evaluate(`window.discardPrompts = 0;
        window.confirm = () => { window.discardPrompts++; return false; };`);
    await page.click({ selector: ".bot-sheet-footer .sheet-actions button:first-child" });
    await waitClosed(page);
    assert.equal(await page.evaluate("window.discardPrompts"), "0");

    await openBotSheet(page, Number(bot.id));
    await expandFamily(page, "local:code-read");
    const read = toolSwitch("read");

    assert.ok(await page.waitFor({ selector: read }));
    const before = (await app.toolPolicies.view(owner(app), bot.id)).profileDefaults;
    const checked = () =>
        page.evaluate(`document.querySelector('${read}').getAttribute('aria-checked')`);
    const saved = await checked();
    const staged = saved === "true" ? "false" : "true";

    await page.click({ selector: read });
    assert.ok(await page.waitFor({ selector: `${read}[aria-checked="${staged}"]` }));
    assert.deepEqual((await app.toolPolicies.view(owner(app), bot.id)).profileDefaults, before);
    const closePaths = [
        `document.querySelector('.bot-sheet-footer .sheet-actions button:first-child').click()`,
        `document.querySelector('.bot-sheet [aria-label="Close"]').click()`,
        "Escape",
        `document.querySelector('.bot-sheet').parentElement.dispatchEvent(new MouseEvent('mousedown', { button: 0 }))`,
        `{
            const grip = document.querySelector('.bot-sheet .grip');
            const touch = (clientY) => new Touch({ target: grip, identifier: 1, clientX: 100, clientY });
            grip.dispatchEvent(new TouchEvent('touchstart', { bubbles: true, touches: [touch(140)] }));
            grip.dispatchEvent(new TouchEvent('touchmove', { bubbles: true, cancelable: true, touches: [touch(500)] }));
            grip.dispatchEvent(new TouchEvent('touchend', { bubbles: true, changedTouches: [touch(500)] }));
        }`,
        `history.back()`,
    ];

    for (const [index, close] of closePaths.entries()) {
        if (close === "Escape") {
            await page.press(close);
        } else {
            await page.evaluate(close);
        }

        await until(
            async () => (await page.evaluate("window.discardPrompts")) === String(index + 1),
            `discard prompt ${index + 1}`,
        );
        assert.equal(await checked(), staged);
    }

    await page.evaluate(`window.confirm = () => true; history.back();`);
    await waitClosed(page);
    assert.equal(await page.evaluate("location.pathname"), `/s/${Number(bot.id)}`);
    assert.deepEqual((await app.toolPolicies.view(owner(app), bot.id)).profileDefaults, before);
});

test(
    "Edit bot reports a partial Save and retries only the pending write",
    browserOnly,
    async (t) => {
        const { app, url, page } = await uiFixture(t, "bot-partial-save");
        const dir = join(home, ".agents", "agents");
        const file = join(dir, "partial.md");

        mkdirSync(dir, { recursive: true });
        writeFileSync(
            file,
            `---\nname: Partial Bot\nnoidFolder: ${work}\ntools: [read]\n---\nPartial.\n`,
        );
        const bot = await app.bots.create(
            owner(app),
            { name: "Partial Bot", kind: "host", folder: work },
            file,
            { tools: ["read"] },
        );

        await page.navigate(`${url}/s/${Number(bot.id)}`);
        await openBotSheet(page, Number(bot.id));
        await page.type({ label: "Workspace path" }, join(work, "not-there"));
        await page.click({ selector: familySwitch("local:research-web") });
        await page.click({ selector: ".bot-sheet-footer button.primary" });
        assert.ok(await page.waitFor({ text: "Saved: Profile defaults" }));
        assert.ok(await page.waitFor({ text: "Still pending: Bot details" }));
        assert.match(readFileSync(file, "utf8"), /browser/);
        await page.click({ label: "Go to Workspace path" });
        await until(
            async () =>
                (await page.evaluate('document.activeElement?.getAttribute("aria-label")')) ===
                "Workspace path",
            "focused the failed field",
        );

        // If Save replays the policy write, the now-stale file revision will fail the retry.
        const updated = `${readFileSync(file, "utf8")}\nEdited on disk.\n`;

        writeFileSync(file, updated);
        const fixed = join(work, "fixed-workspace");

        mkdirSync(fixed, { recursive: true });
        await page.type({ label: "Workspace path" }, fixed);
        await page.click({ selector: ".bot-sheet-footer button.primary" });
        await waitClosed(page);
        assert.equal(
            app.bots.list().find(({ bot: profile }) => profile.id === bot.bot.id)?.bot
                .workspacePath,
            fixed,
        );
        assert.equal(readFileSync(file, "utf8"), updated);
    },
);

test(
    "Group capabilities open an owner-only readout with existing bot tools navigation",
    browserOnly,
    async (t) => {
        const { app, page } = await uiFixture(t, "group-capability-summary-ui");

        await page.evaluate(`(await import("/appearance/theme.js")).setPrefs({ theme: "noid" })`);
        const me = owner(app);
        const a = await app.bots.create(me, { name: "Summary A", kind: "host", folder: work });
        const b = await app.bots.create(me, { name: "Summary B", kind: "host", folder: work });
        const group = await app.groups.create(me, {
            name: "Summary room",
            members: [a.bot.id, b.bot.id],
        });

        await until(
            async () =>
                (await page.evaluate(
                    `const sessions = (await import("/sessions/stream/store.js")).store.state.sessions;
                    return String([${Number(a.id)}, ${Number(b.id)}].every((id) => sessions.some((each) => each.id === id && each.bot !== undefined)));`,
                )) === "true",
            "group bots listed in store",
        );
        await page.evaluate(
            `(await import("/sessions/stream/store.js")).openTool("groups", ${JSON.stringify({ groupId: group.id })})`,
        );
        const menu = 'button[aria-label="Group options"]';

        assert.ok(await page.waitFor({ selector: menu }));
        await page.click({ selector: menu });
        assert.ok(
            await page.waitFor({
                selector: '[role="menuitem"]',
                text: "Capabilities in this room",
            }),
        );
        await page.click({ label: "Capabilities in this room" });
        const list = 'html[data-mode="dark"] [data-part="room-capabilities"]';

        assert.ok(await page.waitFor({ selector: list }));
        assert.match(
            await page.evaluate(`document.querySelector('${list}').innerText`),
            /Bot delegation[\s\S]*own live tasks by receipt only. No direct mail/,
        );
        await waitPastTapGuard();
        await page.click({ label: "Edit bot tools" });
        assert.ok(await page.waitFor({ text: "Edit Summary A" }));
    },
);
