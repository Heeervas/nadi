import assert from "node:assert/strict";
import { test } from "node:test";
import type { ConversationId } from "@earendil-works/pi-durable";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { WidgetStateDoc } from "../../../src/server/extensions/nadi-radar/widget-state.ts";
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
import { real, uiFixture } from "../../ui.ts";

// A Bolsa-style widget driven by the test: it saves, proposes, and reports what it holds.
const BOLSA = `<p style="margin:8px">Bolsa</p><script>
const tell = (extra) => parent.postMessage({ widget: true, state: nadiWidget.getState(),
    fg: getComputedStyle(document.documentElement).getPropertyValue('--nadi-fg').trim(), ...extra }, '*');
addEventListener('message', (event) => {
    if (event.data?.save) nadiWidget.saveState(event.data.save);
    if (event.data?.propose) nadiWidget.proposeAction(event.data.propose);
    if (event.data?.probe) tell({ nonce: event.data.probe });
});
</script>`;
const CALLS: Record<string, [string, object]> = {
    publish: ["artifact", { id: "bolsa", title: "Bolsa", content: BOLSA }],
    "post widget": [
        "radar_card",
        { op: "upsert", title: "Bolsa", renderMode: "widget", artifactId: "bolsa", pin: true },
    ],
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
const DESKTOP = { width: 1280, height: 800, scale: 1, mobile: false };
const MOBILE = { width: 390, height: 844, scale: 1, mobile: true };
const BOX = ".composer textarea";
const see = (condition: string, label: string) =>
    until(() => ui.inPage<boolean>(`return JSON.stringify(Boolean(${condition}));`), label, 15_000);
/** What the widget in `scope` holds now, asked again until `condition` holds of its answer (`seen`). */
const heard = (scope: string, condition: string, label: string) =>
    until(
        () =>
            ui.inPage<boolean>(`const nonce = Math.random();
                window.seen = null;
                onmessage = (event) => { if (event.data?.widget) window.seen = event.data; };
                document.querySelector('${scope} .radar-widget-frame')?.contentWindow.postMessage({ probe: nonce }, '*');
                await new Promise((done) => setTimeout(done, 150));
                return JSON.stringify(Boolean(window.seen?.nonce === nonce && (${condition})));`),
        label,
        15_000,
    );
const tell = (scope: string, message: object) =>
    ui.page.evaluate(
        `document.querySelector('${scope} .radar-widget-frame').contentWindow.postMessage(${JSON.stringify(message)}, '*')`,
    );

/** Saved meanwhile elsewhere with a DIFFERENT value: stale save is refused; Reload restores that newer value. */
async function refusedWhenStale(inChat: string) {
    await ui.app.harness.commit(async (tx) => {
        const entry = Object.values((await tx.doc(WidgetStateDoc)).states)[0]!;

        entry.rev += 1;
        entry.value = { v: 77, c: 15 };
    }, context);
    await tell(inChat, { save: { v: 99 } });
    await see(`document.querySelector('${inChat} [data-note="conflict"]')`, "conflict said");
    await ui.page.evaluate(
        `document.querySelector('${inChat} [data-note="conflict"] button').click()`,
    );
    await heard(inChat, "seen.state?.v === 77", "reloaded with the different newer value");
}

/** Two live copies (transcript + Session Shelf) track independent revisions: editing stale copy gets 409. */
async function simultaneousShelfAndTranscript(inChat: string) {
    const shelf = "#shelf-panel";

    await ui.page.click({ selector: '.topbar [title="Session shelf"]' });
    await see(`document.querySelector('#shelf-tab-cards')`, "shelf cards tab");
    await ui.page.evaluate(`document.querySelector('#shelf-tab-cards').click()`);
    await heard(shelf, "seen.state?.v === 77", "shelf copy runs with v=77");

    await tell(shelf, { save: { v: 88, c: 15 } });
    await until(
        async () =>
            (
                Object.values((await ui.app.harness.snapshot(WidgetStateDoc, context))!.states)[0]
                    ?.value as { v?: number }
            )?.v === 88,
        "shelf saved v=88",
    );

    // Stale transcript copy never saw v=88; its edit must hit 409 rather than overwriting Shelf's state.
    await tell(inChat, { save: { v: 99 } });
    await see(`document.querySelector('${inChat} [data-note="conflict"]')`, "transcript 409");
    assert.equal(
        (
            Object.values((await ui.app.harness.snapshot(WidgetStateDoc, context))!.states)[0]
                ?.value as { v?: number }
        )?.v,
        88,
    );
    await ui.page.evaluate(
        `document.querySelector('${inChat} [data-note="conflict"] button').click()`,
    );
    await heard(inChat, "seen.state?.v === 88", "transcript reloaded to shelf value");
    await ui.page.click({ selector: '.shelf-tile[role="dialog"] [aria-label="Close"]' });
    await see(`!document.querySelector('.shelf-tile')`, "Shelf dismissed by its own close button");

    await ui.page.evaluate(`document.querySelector('.topbar [title="Session shelf"]').click()`);
    await heard(shelf, "seen.state?.v === 88", "reopened Shelf runs with saved state");
    await tell(shelf, { propose: "Review portfolio" });
    const insert = `${shelf} .radar-widget-propose button.primary`;

    await see(`document.querySelector('${insert}')`, "Shelf widget asks to insert");
    await ui.page.click({ selector: insert });
    await see(
        `!document.querySelector('.shelf-tile') && document.querySelector('${BOX}')?.value === 'Review portfolio'`,
        "Insert uncovers the mobile composer with the proposed draft",
    );
}

/** Cancel drops a proposal, keeps the same running page, and an open proposal ignores later ones until resolved. */
async function cancelKeepsPage(radar: string) {
    await ui.page.evaluate(`window.kept = document.querySelector('${radar} .radar-widget-frame')`);
    await tell(radar, { propose: "Not this one" });
    await see(`document.querySelector('${radar} .radar-widget-propose')`, "first proposal");
    await tell(radar, { propose: "Should be ignored" });
    await ui.inPage("await new Promise((done) => setTimeout(done, 150)); return 'null';");
    assert.equal(
        await ui.page.evaluate(
            `document.querySelector('${radar} .radar-widget-proposal').textContent`,
        ),
        "Not this one",
    );
    await ui.page.evaluate(
        `[...document.querySelectorAll('${radar} .radar-widget-propose button')].find((b) => b.textContent.trim() === 'Cancel').click()`,
    );
    await see(`!document.querySelector('${radar} .radar-widget-propose')`, "cancelled");
    await heard(radar, "seen.state?.v === 88", "same page still runs");
    assert.equal(
        await ui.page.evaluate(
            `window.kept === document.querySelector('${radar} .radar-widget-frame')`,
        ),
        "true",
    );
}

/** Command-prefix neutralization through the composer: existing `!`/`/` drafts AND in-flight send remainingDraft. */
async function commandNeutralizationThroughComposer() {
    const cmdChat = await newSession(ui.app);

    await ui.page.navigate(`${ui.base}/s/${cmdChat}`);
    await see(`document.querySelector('${BOX}')`, "cmdChat composer ready");

    // Case A: existing `!` draft + ordinary proposal -> neutralized, Send submits ordinary message, never shell.
    await ui.page.type({ selector: BOX }, "!echo pwned");
    await ui.page.evaluate(`import('/sessions/stream/store.js').then((store) =>
        store.prefillComposer(${cmdChat}, 'Imputa 35 min'))`);
    await see(
        `document.querySelector('${BOX}')?.value === '> !echo pwned\\nImputa 35 min'`,
        "existing ! draft neutralized",
    );
    await ui.page.click({ selector: 'button[aria-label="Send"]' });
    await see(`document.querySelector('${BOX}')?.value === ''`, "sent as ordinary message");
    const entries = await ui.app.transcripts.allEntries(cmdChat, true);

    assert.ok(
        entries.some((e) => e.kind === "user" && JSON.stringify(e).includes("> !echo pwned")),
        "sent as quoted user message",
    );

    // Case A (slash): existing `/reset` draft + ordinary proposal -> neutralized.
    await ui.page.type({ selector: BOX }, "/reset");
    await ui.page.evaluate(`import('/sessions/stream/store.js').then((store) =>
        store.prefillComposer(${cmdChat}, 'Imputa 35 min'))`);
    await see(
        `document.querySelector('${BOX}')?.value === '> /reset\\nImputa 35 min'`,
        "existing / draft neutralized",
    );
    await ui.page.evaluate(
        `import('/sessions/stream/store.js').then((s) => s.drafts.set(${cmdChat}, ''))`,
    );
    await ui.page.navigate(`${ui.base}/s/${cmdChat}`);
    await see(`document.querySelector('${BOX}')?.value === ''`, "cleared for case B");

    // Case B: inserting `/reset` while an earlier send awaits ack leaves `> /reset` after remainingDraft strips prefix.
    await ui.page.evaluate(`const orig = window.fetch.bind(window);
        window.releaseSend = null;
        window.fetch = (input, init) => {
            const url = typeof input === 'string' ? input : input.url;
            if (url.includes('/api/c/${cmdChat}/submit')) {
                return new Promise((resolve) => { window.releaseSend = () => resolve(orig(input, init)); });
            }
            return orig(input, init);
        };`);
    await ui.page.type({ selector: BOX }, "First message");
    await ui.page.click({ selector: 'button[aria-label="Send"]' });
    await see(`typeof window.releaseSend === 'function'`, "send in flight");
    await ui.page.evaluate(`import('/sessions/stream/store.js').then((store) =>
        store.prefillComposer(${cmdChat}, '/reset'))`);
    await see(
        `document.querySelector('${BOX}')?.value === 'First message\\n> /reset'`,
        "prefilled while awaiting ack",
    );
    await ui.page.evaluate(`window.releaseSend()`);
    await see(
        `document.querySelector('${BOX}')?.value === '> /reset'`,
        "remainingDraft kept proposal quoted",
    );
}

/** Malformed/empty 200 state reply shows Retry instead of booting empty; Retry boots cleanly. */
async function malformedStateShowsRetry(
    chat: ConversationId,
    other: ConversationId,
    inChat: string,
) {
    await ui.page.navigate(`${ui.base}/s/${chat}`);
    await heard(inChat, "seen.state?.v === 88", "baseline loaded");
    await ui.page.evaluate(`const orig = window.fetch.bind(window);
        window.restoreFetch = () => { window.fetch = orig; };
        let once = true;
        window.fetch = (input, init) => {
            const url = typeof input === 'string' ? input : input.url;
            if (once && url.includes('/widget-state')) {
                once = false;
                return Promise.resolve(new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }));
            }
            return orig(input, init);
        };`);
    // Navigate to an empty chat (no widgets) and back under the same window.fetch.
    await ui.page.evaluate(`import('/sessions/stream/store.js').then((s) => s.navigate(${other}))`);
    await see(`location.pathname === '/s/${other}'`, "left chat");
    await ui.page.evaluate(`import('/sessions/stream/store.js').then((s) => s.navigate(${chat}))`);
    await see(
        `document.querySelector('${inChat} .radar-widget[data-state="unavailable"] .radar-widget-face button')`,
        "malformed state shows Retry instead of booting empty",
    );
    assert.equal(
        await ui.page.evaluate(`Boolean(document.querySelector('${inChat} .radar-widget-frame'))`),
        "false",
    );
    await ui.page.evaluate(
        `document.querySelector('${inChat} .radar-widget[data-state="unavailable"] .radar-widget-face button').click()`,
    );
    await heard(inChat, "seen.state?.v === 88", "Retry boots with real saved state");
    await ui.page.evaluate(`window.restoreFetch?.()`);
}

/** Mobile expanded 4,000-char proposal scrolls independently while keeping Insert and Cancel visible. */
async function longProposalStaysScrollable(inChat: string) {
    await ui.page.evaluate(
        `document.querySelector('${inChat} .radar-widget [data-kind="expand"]').click()`,
    );
    await see(
        `document.querySelector('${inChat} .radar-widget[data-expanded="true"]')`,
        "expanded",
    );
    await tell(inChat, { propose: "Linea larga ".repeat(330) });
    await see(`document.querySelector('${inChat} .radar-widget-propose')`, "long proposal shown");
    assert.deepEqual(
        await ui.inPage(`const p = document.querySelector('${inChat} .radar-widget-proposal');
            const buttons = [...document.querySelectorAll('${inChat} .radar-widget-propose button')];
            return JSON.stringify([p.scrollHeight > p.clientHeight, buttons.every((b) => b.getBoundingClientRect().bottom <= innerHeight)]);`),
        [true, true],
    );
    await ui.page.evaluate(
        `[...document.querySelectorAll('${inChat} .radar-widget-propose button')].find((b) => b.textContent.trim() === 'Cancel').click()`,
    );
    await ui.page.evaluate(
        `document.querySelector('${inChat} .radar-widget [data-kind="expand"]').click()`,
    );
}

/** Real desktop split-pane: Radar mounted beside another chat; destination chat keeps its existing draft. */
async function desktopSplitPaneProposal(chat: ConversationId, other: ConversationId) {
    await ui.page.setViewport(DESKTOP);
    await ui.page.navigate(`${ui.base}/s/${chat}`);
    await see(`document.querySelector('${BOX}')`, "destination chat ready");
    await ui.page.type({ selector: BOX }, "Existing note");

    await ui.page.navigate(`${ui.base}/s/${other}`);
    await see(`document.querySelector('${BOX}')`, "other chat ready");
    await ui.page.type({ selector: BOX }, "Keep me");
    await ui.page.evaluate(
        `import('/sessions/panes/panes.js').then((p) => p.openPageBeside('nadi-radar', 'radar'))`,
    );
    await see(`document.querySelector('.conversation-panes[data-count="2"]')`, "two split panes");
    const radar = '.ext-page[data-module="nadi-radar"] .radar-card[aria-label="Bolsa"]';

    await heard(radar, "seen.state?.v === 88", "runs in split-pane Radar");
    await cancelKeepsPage(radar);
    await tell(radar, { propose: "Imputa 35 min Valladolid" });
    await see(
        `document.querySelector('${radar} .radar-widget-propose')?.textContent.includes('Bolsa chat')`,
        "asked",
    );
    await ui.page.evaluate(
        `[...document.querySelectorAll('${radar} .radar-widget-propose button')].find((b) => b.textContent.trim() === 'Insert in chat').click()`,
    );
    await see(
        `location.pathname === '/s/${chat}' && document.querySelector('${BOX}')?.value === 'Existing note\\nImputa 35 min Valladolid'`,
        "appended to existing destination draft",
    );
    await ui.inPage("await new Promise((done) => setTimeout(done, 500)); return 'null';");
    const sent = (await ui.app.transcripts.allEntries(chat, true)).filter(
        (entry) => entry.kind === "user" && JSON.stringify(entry).includes("Imputa"),
    );

    assert.equal(sent.length, 0, "never sent");
    assert.equal(
        await ui.page.evaluate(`localStorage.getItem('pocket.draft.${other}')`),
        "Keep me",
    );
}

test(
    "a widget's saved inputs come back after a reload, isolate copies, and its proposed message goes safely into its own chat's box, unsent",
    real,
    async function radarWidgetBridgeUi() {
        await ui.ready;
        const chat = await newSession(ui.app);
        const other = await newSession(ui.app);

        await ui.app.commands.updateSession(chat, owner(ui.app), { title: "Bolsa chat" });
        await loadTools(ui.app, chat, "artifact", "radar_card");
        await say(ui.app, chat, "publish");
        await say(ui.app, chat, "post widget");
        await ui.page.setViewport(MOBILE);

        const inChat = ".transcript";

        await ui.page.navigate(`${ui.base}/s/${chat}`);
        await heard(inChat, "seen.state === null && seen.fg !== ''", "widget runs, nothing saved");
        await tell(inChat, { save: { v: 35, c: 15 } });
        await until(
            async () =>
                (await ui.app.harness.snapshot(WidgetStateDoc, context))?.states !== undefined &&
                Object.values((await ui.app.harness.snapshot(WidgetStateDoc, context))!.states)
                    .length === 1,
            "saved on the server",
        );
        await ui.page.navigate(`${ui.base}/s/${chat}`);
        await heard(
            inChat,
            "seen.state?.v === 35 && seen.state?.c === 15",
            "restored after reload",
        );
        assert.deepEqual(
            await ui.inPage(`const look = getComputedStyle(document.querySelector('${inChat} .radar-widget-frame'));
                return JSON.stringify([look.backgroundColor, look.colorScheme]);`),
            ["rgba(0, 0, 0, 0)", "light"],
        );

        await refusedWhenStale(inChat);
        await simultaneousShelfAndTranscript(inChat);
        await longProposalStaysScrollable(inChat);
        await desktopSplitPaneProposal(chat, other);
        await malformedStateShowsRetry(chat, other, inChat);
        await commandNeutralizationThroughComposer();
    },
);
