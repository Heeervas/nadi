// Extensions' browser modules in a real Chromium: what they add shows in the app (the rail, a page in the conversation's
// place), hears its module's events, fails alone, and goes when turned off.
import { type App, newSession, owner, root, until } from "../../helpers.ts";
import { openBotSheetOnceListed, real, uiFixture } from "../../ui.ts";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { before, test } from "node:test";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { BrowserPage } from "../../../src/server/browser/page.ts";
import type { ExtensionWeb } from "../../../src/server/extension-runtime/host.ts";
import type { Nadi } from "../../../types/nadi.d.ts";
import { nadiVersion } from "../../../src/server/runtime/versions.ts";

const DESKTOP = { width: 1440, height: 900, scale: 1, mobile: false };
const dropIns = join(root, "data", "extensions");
const seen = globalThis as unknown as {
    meterWeb?: ExtensionWeb;
    meterNote?: { bot: string; text: string };
};

/** Canonical API members: checked against the public type and the object from a real module load. */
const POCKET_MEMBERS: Record<keyof Nadi, true> = {
    version: true,
    nadiVersion: true,
    module: true,
    title: true,
    h: true,
    html: true,
    Fragment: true,
    useState: true,
    useEffect: true,
    useLayoutEffect: true,
    useRef: true,
    useMemo: true,
    useCallback: true,
    useReducer: true,
    Icon: true,
    Spinner: true,
    Loader: true,
    Markdown: true,
    Switch: true,
    SwitchLine: true,
    ChipPick: true,
    ChipSet: true,
    InfoTip: true,
    Tabs: true,
    tabPanelId: true,
    SubSheet: true,
    PromptActions: true,
    me: true,
    conversationId: true,
    openConversation: true,
    prefillComposer: true,
    openArtifact: true,
    api: true,
    on: true,
    notify: true,
    rail: true,
    menu: true,
    launcher: true,
    page: true,
    sheet: true,
    botSection: true,
    settingsPage: true,
    memoryPanel: true,
    sessionCards: true,
    fence: true,
    mathInline: true,
    toolCall: true,
    toolCard: true,
    openPage: true,
    closePage: true,
    openSheet: true,
    closeSheet: true,
    style: true,
    onDispose: true,
};

/** The owner's meter: a route, events, and a browser module with a rail button and a page. */
const METER = `/** Meter: a reading on a page of its own. */
export default function (_host, web) {
	let reading = 41;
	web.route("GET", "reading", () => ({ reading: ++reading }));
	web.route("POST", "note", (request) => {
		if (request.body.text === "fail") {
			throw new Error("the meter refused the note");
		}

		globalThis.meterNote = request.body;

		return { ok: true };
	});
	web.client("meter.js");
	globalThis.meterWeb = web;
}
`;

const METER_JS = `export const pocketApi = 1;

export default function (pocket) {
	const { html, useEffect, useState } = pocket;

	function checkAliases({ nadi, pocket: legacy }) {
		if (legacy !== nadi || nadi !== pocket) {
			throw new Error("Nadi and the deprecated prop must point to the same API");
		}
	}
	function Meter(props) {
		checkAliases(props);
		const [reading, setReading] = useState(null);

		useEffect(() => {
			pocket.api("reading").then((answer) => setReading(answer.reading));

			return pocket.on("reading", (value) => setReading(value));
		}, []);

		return html\`<p class="meter">Reading: \${reading ?? "…"}</p>
            <output class="meter-params">\${JSON.stringify(props.params)}</output>\`;
	}

	const Compat = (props) => {
		checkAliases(props);
		return html\`<p class="compat-prop">same API</p>\`;
	};
	pocket.page({ id: "meter", title: "Meter", component: Meter });
	pocket.sheet({ id: "compat", title: "Compatibility", component: Compat });
	pocket.settingsPage({ id: "compat", label: "Compatibility", component: Compat });
	pocket.memoryPanel({ id: "compat", label: "Compatibility", renderConversation: Compat, renderSettings: Compat });
	pocket.botSection({
		id: "meter-note",
		title: "Meter note",
		component(props) {
			checkAliases(props);
			const { bot, onSave } = props;
			const [text, setText] = useState("");

			return html\`<input
				aria-label="Meter note"
				value=\${text}
				onInput=\${(event) => {
					const value = event.currentTarget.value;

					setText(value);
					onSave(value ? () => pocket.api("note", { bot: bot.id, text: value }) : null);
				}}
			/>\`;
		},
	});
	const rail = pocket.rail({ id: "meter", title: "Meter", icon: "pulse", page: "meter" });
	// The tests reach this version's pocket, and its rail button, through these.
	globalThis.meterExtensionApi = pocket;
	globalThis.meterRail = rail;
}
`;

const ui = uiFixture();
let app: App;
let page: BrowserPage;
let base = "";
let session: ConversationId;

const { inPage } = ui;

/**
 * Wait for the page's own finite animations (sheets rising, the page fading in), so clicks land where they aim. Not
 * the notices': their countdown runs for seconds. No tap has moved anything here, so `back.js` holds none back.
 */
async function settled(): Promise<void> {
    await until(
        async () =>
            await inPage<boolean>(
                `return JSON.stringify(document.getAnimations().every((each) => each.effect?.getComputedTiming().endTime === Infinity || each.playState !== "running" || each.effect?.target?.closest?.(".notices")))`,
            ),
        "animations to finish",
    );
}

/**
 * After a tap that opened or closed a layer: `back.js` lets go of a tap that lands within its `SETTLING_MS` (280 ms)
 * of something moving, so the next click waits that out.
 */
async function afterTap(): Promise<void> {
    await settled();
    await new Promise((resolve) => setTimeout(resolve, 300));
}

const has = (selector: string) =>
    inPage<boolean>(
        `return JSON.stringify(document.querySelector(${JSON.stringify(selector)}) !== null)`,
    );

const text = (selector: string) =>
    inPage<string>(
        `return JSON.stringify(document.querySelector(${JSON.stringify(selector)})?.textContent.trim() ?? "")`,
    );

const notices = () =>
    inPage<string[]>(
        `return JSON.stringify([...document.querySelectorAll(".notice")].map((each) => each.textContent.trim()))`,
    );

/** Run `script` in the page with the meter's `pocket` (the version loaded now) and `html`; what it returns. */
const withMeter = <T>(script: string) =>
    inPage<T>(`const pocket = globalThis.meterExtensionApi; const { html } = pocket; ${script}`);

/** How this tab's copy of a module's browser module stands, as the Extensions sheet reads it. */
const stateOf = (module: string) =>
    inPage<unknown>(
        `return JSON.stringify((await import("/extensions/extension-ui.js")).browserModuleState(${JSON.stringify(module)}) ?? null)`,
    );

/** Time, in the page, from now until the meter stops, kept as `globalThis.meterTook`. */
const timeTheStop = () =>
    inPage<null>(`
        const { store } = await import("/sessions/stream/store.js");
        const { browserModuleState } = await import("/extensions/extension-ui.js");
        const started = performance.now();
        const stop = store.subscribe(() => {
            if (browserModuleState("meter")?.status === "failed") {
                globalThis.meterTook = performance.now() - started;
                stop();
            }
        });

        globalThis.meterTook = null;

        return "null";
    `);

// The drop-ins are on disk before the fixture's app starts.
{
    mkdirSync(dropIns, { recursive: true });
    writeFileSync(join(dropIns, "meter.ts"), METER);
    writeFileSync(join(dropIns, "meter.js"), METER_JS);
    // A second module, for everyone who sees every session, from a folder.
    writeFileSync(
        join(dropIns, "shared.ts"),
        `/** Shared: a rail button for everyone. */\nexport default (_host, web) => { web.client("shared", { access: "view" }); };\n`,
    );
    mkdirSync(join(dropIns, "shared"));
    writeFileSync(
        join(dropIns, "shared", "index.js"),
        `export const nadiApi = 1;
export default (pocket) => {
	pocket.rail({ id: "hi", title: "Shared", run: () => pocket.notify("info", "hi from shared") });
};
`,
    );
    // Fails while it sets up: the app goes on without it.
    writeFileSync(
        join(dropIns, "broken.ts"),
        `/** Broken: a browser module that throws. */\nexport default (_host, web) => { web.client("broken.js"); };\n`,
    );
    writeFileSync(
        join(dropIns, "broken.js"),
        `export default (pocket) => {
	pocket.rail({ id: "x", title: "Broken", run() {} });
	throw new Error("broken on purpose");
};
`,
    );
}

before(async () => {
    await ui.ready;

    if (real.skip) {
        return;
    }

    ({ app, page, base } = ui);

    // Broken is turned on in its own test: its notice would cover the top bar's buttons in the others.
    for (const file of ["meter.ts", "shared.ts"]) {
        await app.setExtensionEnabled(owner(app), file, true);
    }

    session = await newSession(app);
    await page.setViewport(DESKTOP);
});

const rail = (title: string) => `.sidebar .rail-ext[title="${title}"]`;

test(
    "a browser module's rail button opens its page, which calls its route and hears its events",
    real,
    async () => {
        await page.navigate(`${base}/s/${session}`);
        await until(() => has(rail("Meter")), "the meter's rail button");
        assert.deepEqual(
            await withMeter<string[]>(`return JSON.stringify(Object.keys(pocket).sort())`),
            Object.keys(POCKET_MEMBERS).sort(),
            "the browser object has the members of Nadi in types/nadi.d.ts",
        );
        await settled();
        await page.click({ selector: rail("Meter") });
        await until(
            async () => (await text(".ext-page .meter")) === "Reading: 42",
            "the reading from its route",
        );
        const aliasOrder = await withMeter<string[]>(`
            const style = document.createElement("style");
            style.textContent = "@layer pocket {.meter { --compat-layer: legacy; }} @layer nadi {.meter { --compat-layer: canonical; }}";
            document.head.append(style);
            try {
                const read = () => getComputedStyle(document.querySelector(".meter")).getPropertyValue("--compat-layer").trim();
                const legacy = read();
                style.textContent += "@layer palette {.meter { --compat-layer: palette; }}";
                const palette = read();
                style.textContent += "@layer theme {.meter { --compat-layer: theme; }}";
                return JSON.stringify([legacy, palette, read()]);
            } finally {
                style.remove();
            }
        `);

        assert.deepEqual(aliasOrder, ["legacy", "palette", "theme"]);
        assert.deepEqual(
            await withMeter<string[]>(
                `return JSON.stringify([pocket.nadiVersion, "pocketVersion" in pocket])`,
            ),
            [nadiVersion(), false],
        );
        assert.deepEqual(
            await withMeter<string[]>(`
                const { store } = await import("/sessions/stream/store.js");
                const saved = store.state.server;
                const versions = [];
                try {
                    for (const payload of [
                        { pocketVersion: "old-server" },
                        { nadiVersion: "current", pocketVersion: "old-server" },
                        { nadiVersion: "current" },
                        {},
                        null,
                    ]) {
                        store.state.server = payload;
                        versions.push(String(pocket.nadiVersion));
                    }
                } finally {
                    store.state.server = saved;
                }
                return JSON.stringify(versions);
            `),
            ["old-server", "current", "current", "undefined", "undefined"],
        );
        seen.meterWeb!.send("reading", 7);
        await until(
            async () => (await text(".ext-page .meter")) === "Reading: 7",
            "the reading the server sent",
        );
        await withMeter(`pocket.openConversation("${session}"); return "null"`);
        await until(
            async () => (await has(".composer")) && !(await has(".ext-page")),
            "normal conversation navigation",
        );
    },
);

test(
    "extension page links switch a mounted page, sanitize the URL and honor Back",
    real,
    async () => {
        await page.navigate(`${base}/s/${session}`);
        await until(() => has(rail("Meter")), "meter is ready");

        const expectTarget = async (target: object) => {
            await until(
                async () => (await text(".meter-params")) === JSON.stringify(target),
                "mounted page target",
            );
            assert.deepEqual(
                await inPage(
                    `return JSON.stringify(Object.fromEntries(new URLSearchParams(location.search)))`,
                ),
                {
                    ext: "meter",
                    page: "meter",
                    ...target,
                },
            );
        };

        await withMeter(
            `pocket.openPage("meter", { runId: "run-a", focusCase: 2, tab: "runs" }); return "null"`,
        );
        await expectTarget({ runId: "run-a", focusCase: "2", tab: "runs" });
        await withMeter(`window.meterBefore = document.querySelector(".meter"); pocket.openPage("meter", {
        runId: "run-b", tab: "raw prompt with spaces", privatePrompt: "secret", focusCase: { text: "private" },
    }); return "null"`);
        await expectTarget({ runId: "run-b" });
        assert.equal(
            await inPage(
                `return JSON.stringify(window.meterBefore === document.querySelector(".meter"))`,
            ),
            true,
        );

        await inPage(`history.back(); return "null"`);
        await expectTarget({ runId: "run-a", focusCase: "2", tab: "runs" });
        await inPage(`history.back(); return "null"`);
        await until(async () => !(await has(".ext-page")), "back to conversation");
    },
);

test(
    "sheet, Settings and Memory components get the same API through both prop names",
    real,
    async () => {
        assert.deepEqual(
            await withMeter<string[]>(`
            const { Fragment, h, render } = await import('preact');
            const ext = await import('/extensions/extension-ui.js');
            const settings = ext.extensionSettingsPages().find(page => page.id.endsWith(':compat'));
            const panel = ext.extensionMemoryPanels().find(each => each.spec.id === 'compat');
            const host = document.createElement('div');
            document.body.append(host);
            try {
                render(h(Fragment, null,
                    h(ext.ExtensionSheet, { sheet: { module: pocket.module, sheetId: 'compat' } }),
                    h(settings.page, settings.props),
                    h(ext.ExtensionMemoryPanel, { panel, mode: 'conversation' }),
                    h(ext.ExtensionMemoryPanel, { panel, mode: 'settings' }),
                ), host);
                return JSON.stringify([...host.querySelectorAll('.compat-prop')].map(node => node.textContent));
            } finally {
                render(null, host);
                host.remove();
            }
        `),
            ["same API", "same API", "same API", "same API"],
        );
    },
);

test(
    "a bot section saves with Edit bot's Save, and a failed one keeps the sheet open",
    real,
    async () => {
        const bot = await app.bots.create(owner(app), {
            name: "Meter Bot",
            kind: "host",
            folder: root,
        });

        const open = async () => {
            await openBotSheetOnceListed(page, Number(bot.id));
            await until(() => has("#bot-tab-extensions"), "the bot sheet's tabs");
            await settled();
            await page.click({ selector: "#bot-tab-extensions" });
            await until(() => has('[data-part="ext-settings-btn"]'), "the meter settings button");
            await page.click({ selector: '[data-part="ext-settings-btn"]' });
            await until(() => has('section[aria-label="Meter note"] input'), "the meter's section");
        };

        const save = async (note: string) => {
            await page.type({ label: "Meter note" }, note);
            await until(
                () => has(".bot-sheet .sheet-actions .button.primary:enabled"),
                "Save to enable",
            );
            await page.click({ selector: ".bot-sheet .sheet-actions .button.primary" });
        };

        await page.navigate(`${base}/s/${bot.id}`);
        await open();
        await save("fail");
        await until(
            async () =>
                (await notices()).some((each) => each.includes("the meter refused the note")),
            "the section's failure",
        );
        assert.equal(await has(".bot-sheet"), true, "the sheet stays open");

        await page.type({ label: "Meter note" }, "calibrated");
        await page.click({ selector: ".bot-sheet .sheet-actions .button.primary" });
        await until(() => seen.meterNote?.text === "calibrated", "the section's save");
        assert.equal(seen.meterNote?.bot, bot.bot!.id);
        await until(async () => !(await has(".bot-sheet")), "the sheet to close");
    },
);

test(
    "a partial Save that saves no-file instructions and fails an extension keeps the new instructions",
    real,
    async () => {
        const bot = await app.bots.create(owner(app), {
            name: "Partial Inst Bot",
            kind: "host",
            folder: root,
            instructions: "Initial instructions.",
        });

        await page.navigate(`${base}/s/${bot.id}`);
        await openBotSheetOnceListed(page, Number(bot.id));
        await until(() => has("#bot-tab-extensions"), "the bot sheet's tabs");
        await afterTap();

        // Edit instructions on the no-file bot.
        await page.click({ selector: '[data-part="bot-instructions-row"] button' });
        await until(() => has(".bot-instructions-editor"), "the instructions editor");
        await afterTap();
        await page.type({ selector: ".bot-instructions-editor" }, "Updated instructions.");
        await page.click({ selector: ".bot-subsheet .bot-sheet-footer button.primary" });
        await until(async () => !(await has(".bot-subsheet")), "the instructions editor closed");
        await afterTap();

        // Also edit the Meter note extension to fail on first Save.
        await page.click({ selector: "#bot-tab-extensions" });
        await until(() => has('[data-part="ext-settings-btn"]'), "the meter settings button");
        await page.click({ selector: '[data-part="ext-settings-btn"]' });
        await until(() => has('section[aria-label="Meter note"] input'), "the meter's section");
        await page.type({ label: "Meter note" }, "fail");
        await until(
            () => has(".bot-sheet .sheet-actions .button.primary:enabled"),
            "Save to enable",
        );
        await page.click({ selector: ".bot-sheet .sheet-actions .button.primary" });
        await until(
            async () =>
                (await notices()).some((each) => each.includes("the meter refused the note")),
            "the section's failure",
        );
        assert.equal(await has(".bot-sheet"), true, "the sheet stays open");

        // Reopen Instructions: must show the newly saved instructions, not stale pre-save text.
        await page.click({ selector: '[data-part="bot-instructions-row"] button' });
        await until(() => has(".bot-instructions-editor"), "reopened instructions editor");
        await afterTap();
        assert.equal(
            await inPage<string>(
                `return JSON.stringify(document.querySelector(".bot-instructions-editor")?.value ?? null)`,
            ),
            "Updated instructions.",
        );
        await page.click({ selector: ".bot-subsheet .bot-sheet-footer button:not(.primary)" });
        await until(async () => !(await has(".bot-subsheet")), "closed reopened instructions");
        await afterTap();

        // Fix the extension note and Save again: must not overwrite newly saved instructions.
        await page.type({ label: "Meter note" }, "calibrated");
        await page.click({ selector: ".bot-sheet .sheet-actions .button.primary" });
        await until(() => seen.meterNote?.text === "calibrated", "the section's retry save");
        await until(async () => !(await has(".bot-sheet")), "the sheet to close");
        assert.equal((await app.agentState(bot.id))?.instructions, "Updated instructions.");
    },
);

test("a browser module that fails says so, and the rest of the app goes on", real, async () => {
    await app.setExtensionEnabled(owner(app), "broken.ts", true);
    await page.navigate(`${base}/s/${session}`);
    await until(
        async () =>
            (await notices()).some((each) =>
                each.includes("broken failed to load in this browser: broken on purpose"),
            ),
        "the failure's notice",
    );
    // The failure's notice can come before the session's view and sidebar are drawn.
    await until(() => has(".composer"), "the session's message box");
    await until(() => has(rail("Meter")), "Meter's rail button");
    assert.equal(await has(rail("Broken")), false, "Broken's rail button is gone");
    await app.setExtensionEnabled(owner(app), "broken.ts", false);
    writeFileSync(
        join(dropIns, "broken.js"),
        `export const pocketApi = 1, nadiApi = 42;
        export default (nadi) => nadi.rail({ id: "x", title: "Broken", run() {} });`,
    );
    await app.setExtensionEnabled(owner(app), "broken.ts", true);
    await page.navigate(`${base}/s/${session}`);
    await until(
        async () => (await notices()).some((each) => each.includes("it needs version 42")),
        "unsupported API notice",
    );
    assert.equal(await has(rail("Broken")), false);
    await app.setExtensionEnabled(owner(app), "broken.ts", false);
});

test(
    "an endless loop of microtasks that calls pocket is stopped in about a second",
    real,
    async () => {
        await page.navigate(`${base}/s/${session}`);
        await until(() => has(rail("Meter")), "the meter's rail button");
        await timeTheStop();
        // Each turn of the loop after an await. The page answers again only once the loop ends.
        await withMeter<null>(`
            globalThis.spinEnded = null;
            (async () => {
                let count = 0;

                try {
                    for (;;) {
                        await Promise.resolve();
                        globalThis.meterRail.update({ badge: (++count % 50) + 1 });
                    }
                } catch (error) {
                    globalThis.spinEnded = error.message;
                }
            })();

            return "null";
        `);
        await until(
            () => inPage<boolean>(`return JSON.stringify(globalThis.spinEnded !== null)`),
            "the loop ended",
        );
        assert.deepEqual(await stateOf("meter"), {
            status: "failed",
            error: "it redraws without end",
        });

        const took = await inPage<number | null>(`return JSON.stringify(globalThis.meterTook)`);

        assert.ok(typeof took === "number" && took < 2000, `stopped after ${took} ms`);
    },
);

test("safe mode: ?noext=1 loads no browser modules in the tab, across a reload", real, async () => {
    try {
        await page.navigate(`${base}/s/${session}?noext=1`);
        await until(() => has(".composer"), "the conversation");
        await until(
            async () =>
                (await notices()).some((each) =>
                    each.includes("Extensions' browser parts are off in this tab"),
                ),
            "the notice",
        );
        assert.equal(await has(".rail-ext"), false);

        // A reload in the same tab keeps it.
        await page.navigate(`${base}/s/${session}`);
        await until(() => has(".composer"), "the conversation again");
        // The tab has heard of the meter and holds it off: the buttons it would add are not coming.
        await until(
            async () =>
                JSON.stringify(await stateOf("meter")) ===
                JSON.stringify({ status: "off", error: null }),
            "the meter held off",
        );
        assert.equal(await has(".rail-ext"), false);
    } finally {
        await inPage<null>(`sessionStorage.removeItem("pocket.noext"); return "null"`);
    }
});

test("Lancet Guard stays on until its inline confirmation is accepted", real, async () => {
    await app.setExtensionEnabled(owner(app), "guard.ts", true);
    await page.navigate(`${base}/s/${session}`);
    await until(() => has(".composer"), "the conversation");
    await inPage(
        `(await import("/sessions/stream/store.js")).openSheet({ type: "extensions" }); return "null";`,
    );
    await until(() => has('.switch[aria-label="Lancet Guard: on"]'), "the guard switch");
    await settled();
    await inPage(
        `document.querySelector('.switch[aria-label="Lancet Guard: on"]').focus(); return "null";`,
    );
    await page.press("Space");
    await until(() => has(".guard-confirm"), "the inline confirmation");
    assert.equal(await has('.switch[aria-label="Lancet Guard: on"]'), true);
    await page.press("Enter");
    await until(async () => !(await has(".guard-confirm")), "Keep it on cancels");
    assert.equal(await has('.switch[aria-label="Lancet Guard: on"]'), true);
    await page.press("Space");
    await until(() => has(".guard-confirm"), "the confirmation to accept");
    await page.press("Tab");
    await page.press("Enter");
    await until(
        () => has('.switch[aria-label="Lancet Guard: off"]:focus'),
        "guard off and focus restored",
    );
});

test(
    "Markdown extension points render, update, and remove their registrations",
    real,
    async (t) => {
        t.after(() => app.setExtensionEnabled(owner(app), "diagrams.ts", true));
        // Exercise the test renderer, not the built-in renderer that normally takes precedence.
        await app.setExtensionEnabled(owner(app), "diagrams.ts", false);
        await page.navigate(`${base}/s/${session}`);
        await until(() => has(rail("Meter")), "the meter's browser module");

        const before = await inPage<{ revision: number; math: boolean }>(`
        const markdown = await import("/sessions/transcript/format/markdown-ext.js");
        return JSON.stringify({ revision: markdown.markdownRevision(), math: markdown.mathOn() });
    `);
        const invalid = await withMeter<string>(`
        try {
            pocket.fence({ id: "bad-fence", langs: [], component: () => null });
            return JSON.stringify("accepted");
        } catch (error) {
            return JSON.stringify(error.message);
        }
    `);

        assert.match(invalid, /langs is a non-empty list/);
        await withMeter(`
        globalThis.fenceHandle = pocket.fence({
            id: "test-fence",
            langs: ["PI-TEST"],
            component: ({ source, lang, streaming }) =>
                pocket.h("output", {
                    class: "fence-probe",
                    "data-source": source.trim(),
                    "data-lang": lang,
                    "data-streaming": String(streaming),
                }),
        });
        globalThis.mathHandle = pocket.mathInline({
            id: "test-math",
            mount(element, source, display) {
                element.classList.add("math-probe");
                element.dataset.source = source;
                element.dataset.display = String(display);
                element.textContent = "mounted";
            },
        });
        return "null";
    `);

        const afterAdd = await inPage<number>(`
        return JSON.stringify((await import("/sessions/transcript/format/markdown-ext.js")).markdownRevision());
    `);

        assert.ok(
            afterAdd > before.revision,
            "adding Markdown renderers changes the Markdown revision",
        );

        const rendered = await withMeter<{
            source: string | undefined;
            lang: string | undefined;
            streaming: string | undefined;
            mathParsed: boolean;
            mathMounted: boolean;
            mathCustom: boolean;
        }>(`
        const { render } = await import("preact");
        const host = globalThis.markdownTestHost ??= document.createElement("div");
        const fence = String.fromCharCode(96).repeat(3);
        const newline = String.fromCharCode(10);
        const text = [fence + "Pi-Test", "fence-body", fence, "", "$x+y$"].join(newline);
        document.body.append(host);
        render(pocket.h(pocket.Markdown, { text }), host);
        await new Promise((resolve) => setTimeout(resolve, 20));
        const block = host.querySelector("output.fence-probe");
        const math = host.querySelector('code[data-part="inline-math"]');

        return JSON.stringify({
            source: block?.dataset.source,
            lang: block?.dataset.lang,
            streaming: block?.dataset.streaming,
            mathParsed: math !== null,
            mathMounted: math?.hasAttribute("data-mounted") ?? false,
            mathCustom: math?.classList.contains("math-probe") ?? false,
        });
    `);

        assert.deepEqual(rendered, {
            source: "fence-body",
            lang: "Pi-Test",
            streaming: "false",
            mathParsed: true,
            mathMounted: true,
            mathCustom: true,
        });

        const updated = await withMeter<string>(`
        globalThis.mathHandle.update({
            mount(element, source) {
                element.classList.add("math-updated");
                element.dataset.source = source;
            },
        });
        const { render } = await import("preact");
        const fence = String.fromCharCode(96).repeat(3);
        const newline = String.fromCharCode(10);
        const text = [fence + "Pi-Test", "fence-body", fence, "", "$x+y$"].join(newline);
        render(pocket.h(pocket.Markdown, { text }), globalThis.markdownTestHost);
        await new Promise((resolve) => setTimeout(resolve, 20));
        const updated = globalThis.markdownTestHost.querySelector(".math-updated");

        return JSON.stringify(updated?.dataset.source ?? null);
    `);

        assert.equal(updated, "x+y", "an updated math renderer remounts existing Markdown");

        await withMeter(`
        globalThis.fenceHandle.remove();
        globalThis.mathHandle.remove();
        return "null";
    `);
        const afterRemove = await inPage<number>(`
        return JSON.stringify((await import("/sessions/transcript/format/markdown-ext.js")).markdownRevision());
    `);

        assert.ok(
            afterRemove > afterAdd,
            "removing Markdown renderers changes the Markdown revision",
        );

        const fallback = await withMeter<{
            customFence: boolean;
            defaultFence: string | undefined;
            math: boolean;
            mathMounted: boolean;
        }>(`
        const { render } = await import("preact");
        const host = globalThis.markdownTestHost;
        const fence = String.fromCharCode(96).repeat(3);
        const newline = String.fromCharCode(10);
        const text = [fence + "Pi-Test", "fence-body", fence, "", "$x+y$"].join(newline);
        render(pocket.h(pocket.Markdown, { text }), host);
        await new Promise((resolve) => setTimeout(resolve, 20));
        const math = host.querySelector('code[data-part="inline-math"]');

        return JSON.stringify({
            customFence: host.querySelector("output.fence-probe") !== null,
            defaultFence: host.querySelector('pre[data-lang="Pi-Test"] code')?.textContent,
            math: (await import("/sessions/transcript/format/markdown-ext.js")).mathOn(),
            mathMounted: math?.hasAttribute("data-mounted") ?? false,
        });
    `);

        assert.deepEqual(fallback, {
            customFence: false,
            defaultFence: "fence-body",
            math: before.math,
            mathMounted: before.math,
        });
        await withMeter(`
        globalThis.markdownTestHost.remove();
        delete globalThis.markdownTestHost;
        return "null";
    `);
    },
);

test(
    "a fence renderer that throws shows its source, and the rest of the reply renders",
    real,
    async () => {
        await page.navigate(`${base}/s/${session}`);
        await until(() => has(rail("Meter")), "the meter's browser module");

        const shown = await withMeter<{
            error: boolean;
            source: string | undefined;
            after: boolean;
        }>(`
        const handle = pocket.fence({
            id: "throwing-fence",
            langs: ["throw-test"],
            component: () => {
                throw new Error("bad source");
            },
        });
        const { render } = await import("preact");
        const host = document.createElement("div");
        const fence = String.fromCharCode(96).repeat(3);
        const text = [fence + "throw-test", "the source", fence, "", "after the fence"].join(
            String.fromCharCode(10),
        );
        document.body.append(host);
        render(pocket.h(pocket.Markdown, { text }), host);
        await new Promise((resolve) => setTimeout(resolve, 20));
        const result = {
            error: /bad source/.test(host.querySelector(".error-box")?.textContent ?? ""),
            source: host.querySelector("pre code")?.textContent,
            after: (host.textContent ?? "").includes("after the fence"),
        };
        render(null, host);
        host.remove();
        handle.remove();

        return JSON.stringify(result);
    `);

        assert.deepEqual(shown, { error: true, source: "the source", after: true });
    },
);

test("turning the module off takes away its button and closes its page", real, async () => {
    await page.navigate(`${base}/s/${session}`);
    await until(() => has(rail("Meter")), "the meter's rail button");

    const mathBefore = await inPage<boolean>(`
        return JSON.stringify((await import("/sessions/transcript/format/markdown-ext.js")).mathOn());
    `);

    await withMeter(`
        pocket.fence({
            id: "unload-fence",
            langs: ["unload-test"],
            component: () => pocket.h("output", { class: "unload-fence" }),
        });
        pocket.mathInline({
            id: "unload-math",
            mount(element) {
                element.classList.add("unload-math");
            },
        });
        return "null";
    `);
    const rendered = await withMeter<{ registered: boolean; custom: boolean }>(`
        const { render } = await import("preact");
        const host = globalThis.markdownUnloadHost ??= document.createElement("div");
        const fence = String.fromCharCode(96).repeat(3);
        const text = [fence + "unload-test", "value", fence].join(String.fromCharCode(10));
        document.body.append(host);
        render(pocket.h(pocket.Markdown, { text }), host);
        await new Promise((resolve) => setTimeout(resolve, 20));
        return JSON.stringify({
            registered: (await import("/sessions/transcript/format/markdown-ext.js")).fenceFor("unload-test") !== undefined,
            custom: host.querySelector("output.unload-fence") !== null,
        });
    `);

    assert.deepEqual(rendered, { registered: true, custom: true });
    await settled();
    await page.click({ selector: rail("Meter") });
    await until(() => has(".ext-page .meter"), "the page");
    await app.setExtensionEnabled(owner(app), "meter.ts", false);
    await until(
        async () => !(await has(".ext-page")) && !(await has(rail("Meter"))),
        "the page and button gone",
    );
    const removed = await inPage<{
        registered: boolean;
        custom: boolean;
        fallback: string | undefined;
        math: boolean;
    }>(`
        const { h, render } = await import("preact");
        const { Markdown } = await import("/shell/ui.js");
        const host = globalThis.markdownUnloadHost;
        const fence = String.fromCharCode(96).repeat(3);
        const text = [fence + "unload-test", "value", fence].join(String.fromCharCode(10));
        render(h(Markdown, { text }), host);
        await new Promise((resolve) => setTimeout(resolve, 20));
        const markdown = await import("/sessions/transcript/format/markdown-ext.js");

        return JSON.stringify({
            registered: markdown.fenceFor("unload-test") !== undefined,
            custom: host.querySelector("output.unload-fence") !== null,
            fallback: host.querySelector('pre[data-lang="unload-test"] code')?.textContent,
            math: markdown.mathOn(),
        });
    `);

    assert.deepEqual(removed, {
        registered: false,
        custom: false,
        fallback: "value",
        math: mathBefore,
    });
    assert.equal(await has(rail("Shared")), true);
    await inPage(`
        globalThis.markdownUnloadHost.remove();
        delete globalThis.markdownUnloadHost;
        return "null";
    `);
});
