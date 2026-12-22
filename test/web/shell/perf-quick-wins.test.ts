// Regression tests for PR 1 (`pr/perf-web-quick-wins`): VIEWS rooms guard, HTML-fence gate & markdownCache char cap,
// notify.js boot import isolation, themeTokens cache, and Radar LiveCard shared-store reuse & reconnect dedupe.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { before, test } from "node:test";
import { loadTools, newSession, until } from "../../helpers.ts";
import { MOUSE, real, uiFixture } from "../../ui.ts";

const WEB = resolve(import.meta.dirname, "../../../web");
const ui = uiFixture({ args: MOUSE });

function staticImports(entry: string) {
    const seen = new Set<string>();
    const queue = [resolve(WEB, entry)];

    for (const file of queue) {
        if (!seen.has(file)) {
            seen.add(file);

            for (const m of readFileSync(file, "utf8").matchAll(
                /^\s*import\s+[^"'\n]*from\s+["'](\.[^"']+)["']/gm,
            )) {
                queue.push(resolve(dirname(file), m[1]!));
            }
        }
    }

    return [...seen].map((file) => file.slice(WEB.length + 1).replace(/\\/g, "/"));
}

test("notify.js boot import graph stays free of bot-sheet-shell/bot-tools", () => {
    const graph = staticImports("triggers/notify.js");

    assert.equal(graph.includes("bots/settings/bot-sheet-shell.js"), false);
    assert.equal(graph.includes("bots/settings/bot-tools.js"), false);
    assert.equal(graph.includes("triggers/notify-sheet.js"), false);
    assert.match(
        readFileSync(resolve(WEB, "extensions/sheets.js"), "utf8"),
        /\.\.\/triggers\/notify-sheet\.js/,
    );
});

const BROWSER_CHECKS = `
const { h, render } = await import('preact');
const { marked } = await import('marked');
const { store } = await import('/sessions/stream/store.js');
const { apartFromViews, Markdown } = await import('/shell/ui.js');
const { themeTokens } = await import('/sessions/transcript/run-frame.js');
const radarUrl = performance.getEntriesByType('resource').find(r => r.name.includes('/x/nadi-radar/') && r.name.endsWith('/index.js')).name;
const { default: registerRadar } = await import(radarUrl);
const root = document.body.appendChild(document.createElement('div'));
const paint = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
let renders = 0, lexCalls = 0, parseCalls = 0, cs = 0;
const Guarded = apartFromViews(() => (renders++, h('span', null, renders)));
render(h(Guarded), root); const base = renders;
store.set((s) => ({ rooms: { ...s.rooms, 999: { live: { busy: true } } } }));
render(h(Guarded), root); const afterRooms = renders;
store.set((s) => ({ sessions: [...s.sessions] }));
render(h(Guarded), root); const afterSessions = renders;
const origLexer = marked.lexer, origParse = marked.parse, origCs = window.getComputedStyle;
marked.lexer = (...a) => (lexCalls++, origLexer.apply(marked, a));
render(h(Markdown, { text: '\`\`\`js\\nconst a = 1;\\n\`\`\`', cache: false }), root); const lJs = lexCalls;
render(h(Markdown, { text: '\`\`\`html\\n<div>hi</div>\\n\`\`\`', cache: true }), root); const lHtml = lexCalls - lJs;
render(h(Markdown, { text: '\`\`\`\\n<!doctype html><html></html>\\n\`\`\`', cache: true }), root); const lDoc = lexCalls - lJs - lHtml;
marked.lexer = origLexer;
marked.parse = (...a) => (parseCalls++, origParse.apply(marked, a));
const big = (k) => k + ' ' + 'a'.repeat(1_500_000);
for (let i = 0; i <= 5; i++) render(h(Markdown, { text: big('m' + i), cache: true }), root);
const before = parseCalls; render(h(Markdown, { text: big('m0'), cache: true }), root);
const cacheEvicted = parseCalls === before + 1; marked.parse = origParse;
window.getComputedStyle = (...a) => (cs++, origCs.apply(window, a));
document.dispatchEvent(new Event('nadi:theme'));
const t1 = themeTokens(), c1 = cs, t2 = themeTokens(), c2 = cs;
document.dispatchEvent(new Event('nadi:theme'));
const t3 = themeTokens(), c3 = cs; window.getComputedStyle = origCs;
const calls = [], disposers = []; let cardRender = null;
const c1Card = { id: 'c-1', title: 'Alpha', status: 'active', role: 'inbox', category: 'alert', rev: 1, updatedAt: 100, blocks: [] };
registerRadar({
    api: async (p) => (calls.push(p), p === 'cards' ? { cards: [c1Card] } : { card: { ...c1Card, id: 'c-missing' } }),
    style() {}, on() {}, page() {}, sessionCards() {}, toolCall() {}, openConversation() {},
    onDispose: (fn) => disposers.push(fn), toolCard: (def) => { cardRender = def.render; },
});
await paint();
const beforeRec = calls.filter(p => p === 'cards').length;
document.dispatchEvent(new Event('visibilitychange')); window.dispatchEvent(new Event('nadi:stream-hello'));
await new Promise(r => setTimeout(r, 200));
const recGets = calls.filter(p => p === 'cards').length - beforeRec;
render(cardRender({ result: { details: { action: 'created', cardId: 'c-1', title: 'Alpha' } }, conversationId: 1 }), root);
await paint(); const cachedGets = calls.filter(p => p === 'cards/c-1').length;
render(cardRender({ result: { details: { action: 'created', cardId: 'c-missing', title: 'Missing' } }, conversationId: 1 }), root);
await paint(); const missingGets = calls.filter(p => p === 'cards/c-missing').length;
render(null, root); root.remove(); disposers.forEach(fn => fn());
return JSON.stringify({
    views: [afterRooms === base, afterSessions === base + 1], lex: [lJs, lHtml, lDoc], cacheEvicted,
    tokens: [c1 > 0 && t1 === t2 ? 1 : 0, c2 === c1 ? 1 : 0, c3 > c2 && t3 === t1 ? 1 : 0],
    radar: [recGets, cachedGets, missingGets],
});`;

before(async () => {
    await ui.ready;

    if (!real.skip) {
        await loadTools(ui.app, await newSession(ui.app), "radar_card");
    }
});

test(
    "perf web quick wins: VIEWS, HTML gate, cache cap, themeTokens, Radar reuse",
    real,
    async function perfWebQuickWins() {
        await ui.page.navigate(`${ui.base}/`);
        await until(
            async () =>
                (await ui.page.evaluate(
                    `(await import('/sessions/stream/store.js')).store.state.sessionsLoaded && performance.getEntriesByType('resource').some(r => r.name.includes('/x/nadi-radar/') && r.name.endsWith('/index.js'))`,
                )) === "true",
            "owner & radar ready",
        );
        assert.deepEqual(await ui.inPage<Record<string, unknown>>(BROWSER_CHECKS), {
            views: [true, true],
            lex: [0, 1, 1],
            cacheEvicted: true,
            tokens: [1, 1, 1],
            radar: [1, 0, 1],
        });
    },
);
