// Browser verification: Bot Home mobile-first portada (Infinite bar, pinned rail, AllPinnedSheet with the Infinite
// session, stationary ForkPill), and the docked lineage bar of chats and Groups (under the top bar, zero scroll shift,
// depth guides, Escape focus restore, live states, Stop) with the quiet task receipts it leaves in the transcript.
import {
    cleanUp,
    context,
    lastText,
    newSession,
    owner,
    say,
    scriptedModel,
    until,
    work,
} from "../../helpers.ts";
import { real, uiFixture, MOUSE } from "../../ui.ts";
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { ConversationId } from "@earendil-works/pi-durable";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { BrowserPage } from "../../../src/server/browser/page.ts";
import { VIEWPORTS } from "../../../src/server/browser/viewport.ts";
import { BotWorkspaceDoc } from "../../../src/server/storage/docs.ts";

after(cleanUp);

const DESKTOP = { width: 1280, height: 860, scale: 1, mobile: false };

const route = (request: unknown) => {
    const { role, text } = lastText(request as never);

    // A hand-off asked in a 1:1 chat: its call leaves a receipt in the transcript.
    if (role === "user" && text === "delegate the check") {
        return fauxAssistantMessage([fauxToolCall("bot_delegate", { brief: "Check it." })], {
            stopReason: "toolUse",
        });
    }

    return fauxAssistantMessage([fauxText(`ack: ${text}`)]);
};

const ui = uiFixture({ model: scriptedModel(route), args: MOUSE });
const { inPage } = ui;
let page: BrowserPage;
let base = "";

before(async () => {
    await ui.ready;

    if (real.skip) {
        return;
    }

    ({ page, base } = ui);
    ui.app.config.lastModel = { provider: "faux", modelId: "faux-1", thinkingLevel: "off" };
});

async function forkLast(source: ConversationId): Promise<number> {
    const reply = (await ui.app.transcripts.allEntries(source, false)).findLast(
        ({ kind }) => kind === "assistant",
    );

    assert.ok(reply !== undefined, "source session has an assistant reply");
    const created = await ui.app.commands.fork(source, owner(ui.app), { entryId: reply.id });

    return created.id;
}

async function startChild(anchor: ConversationId, requestId: string): Promise<number> {
    await page.navigate(`${base}/`);

    const json = await inPage<{ status: number; id?: number }>(`
        const res = await fetch(${JSON.stringify(`/api/profile-sessions/${anchor}`)}, {
            method: "POST",
            headers: { "content-type": "application/json", "x-nadi": "1" },
            body: JSON.stringify({ requestId: ${JSON.stringify(requestId)} }),
        });
        const data = await res.json();
        return JSON.stringify({ status: res.status, id: data.id });
    `);

    assert.equal(json.status, 200);
    assert.ok(typeof json.id === "number");

    return json.id;
}

test(
    "Bot Home portada renders 44px Infinite bar, peekable rail on 390px, AllPinnedSheet, and stationary ForkPill",
    real,
    async () => {
        const bot = await ui.app.bots.create(owner(ui.app), {
            name: "Scout",
            kind: "host",
            folder: work,
            role: "Checks sessions",
        });
        const anchor = bot.id as unknown as ConversationId;
        const p1 = await startChild(anchor, "p1");
        const p2 = await startChild(anchor, "p2");
        const parentId = await startChild(anchor, "r1");

        await ui.app.commands.updateSession(p1 as unknown as ConversationId, owner(ui.app), {
            title: "🟠 First pinned brief",
        });
        await ui.app.commands.updateSession(p2 as unknown as ConversationId, owner(ui.app), {
            title: "Second pinned brief",
        });
        await ui.app.commands.updateSession(parentId as unknown as ConversationId, owner(ui.app), {
            title: "Parent thread",
        });
        await say(ui.app, parentId as unknown as ConversationId, "Seed parent turn");
        const forkId = await forkLast(parentId as unknown as ConversationId);

        await ui.app.commands.updateSession(forkId as unknown as ConversationId, owner(ui.app), {
            title: "Forked branch",
        });
        await ui.app.harness.commit(async (tx) => {
            (await tx.doc(BotWorkspaceDoc, anchor)).pinnedSessionIds = [p1, p2];
        }, context);

        await page.setViewport(VIEWPORTS.mobile);
        await page.navigate(`${base}/s/draft/${anchor}`);
        await until(
            () =>
                inPage<boolean>(
                    `return JSON.stringify(document.querySelector('[data-part="bot-home-pinned-rail"]') !== null && document.querySelector('[data-part="bot-home-show-all-pinned"]') !== null)`,
                ),
            "Bot Home pinned rail and Show all button",
        );

        const mobileMetrics = await inPage<{
            infHeight: number;
            card1Right: number;
            card2Left: number;
            card2Right: number;
            railRight: number;
            p1Text: string;
        }>(`
            const inf = document.querySelector('.bw-infinite-bar');
            const rail = document.querySelector('[data-part="bot-home-pinned-rail"]');
            const cards = rail.querySelectorAll('.bw-pill-card');
            const rRail = rail.getBoundingClientRect();
            const r1 = cards[0].getBoundingClientRect();
            const r2 = cards[1].getBoundingClientRect();
            return JSON.stringify({
                infHeight: Math.round(inf.getBoundingClientRect().height),
                card1Right: Math.round(r1.right),
                card2Left: Math.round(r2.left),
                card2Right: Math.round(r2.right),
                railRight: Math.round(rRail.right),
                p1Text: cards[0].querySelector('.bw-card-title')?.textContent.trim() ?? "",
            });
        `);

        assert.ok(mobileMetrics.infHeight >= 56 && mobileMetrics.infHeight <= 140);
        assert.ok(
            mobileMetrics.card2Left < mobileMetrics.railRight &&
                mobileMetrics.card2Right > mobileMetrics.railRight,
            "second pinned card visibly peeks inside the 390px rail",
        );
        assert.equal(mobileMetrics.p1Text, "First pinned brief");

        // Open AllPinnedSheet via wide Show all button: the Infinite session counts and comes first.
        assert.equal(
            await inPage<string>(
                `return JSON.stringify(document.querySelector('[data-part="bot-home-show-all-pinned"]').textContent.trim())`,
            ),
            "Show all 3 pinned",
        );
        await page.click({ selector: '[data-part="bot-home-show-all-pinned"]' });
        await until(
            () =>
                inPage<boolean>(
                    `return JSON.stringify(document.querySelector('[data-part="bot-home-all-pinned"]') !== null)`,
                ),
            "AllPinnedSheet opens",
        );
        const sheet = await inPage<{ first: string; rows: number; unpin: boolean }>(`
            const rows = [...document.querySelectorAll('[data-part="bot-home-all-pinned"] .bw-all-pinned-row')];
            return JSON.stringify({
                first: rows[0]?.textContent.replace(/\\s+/g, " ").trim() ?? "",
                rows: rows.length,
                unpin: rows[0]?.querySelector('[aria-label^="Unpin"]') !== null,
            });
        `);

        assert.ok(sheet.first.startsWith("Infinite session"), `first row: ${sheet.first}`);
        assert.equal(sheet.rows, 3);
        assert.equal(sheet.unpin, false, "the Infinite session cannot be unpinned");
        // Its filter finds it too.
        await page.evaluate(`
            const box = document.querySelector('[data-part="bot-home-all-pinned"] input[type="search"]');
            box.value = "infin";
            box.dispatchEvent(new Event("input", { bubbles: true }));
            1
        `);
        await until(
            () =>
                inPage<boolean>(
                    `return JSON.stringify(document.querySelectorAll('[data-part="bot-home-all-pinned"] .bw-all-pinned-row').length === 1 && document.querySelector('[data-part="bot-home-all-pinned-infinite"]') !== null)`,
                ),
            "filter keeps only the Infinite session",
        );
        await page.press("Escape");
        await until(
            () =>
                inPage<boolean>(
                    `return JSON.stringify(document.querySelector('[data-part="bot-home-all-pinned"]') === null)`,
                ),
            "AllPinnedSheet closes on Escape",
        );

        // Desktop: hover recent parent row and confirm ForkPill stays stationary & clickable.
        await page.setViewport(DESKTOP);
        await until(
            () =>
                inPage<boolean>(
                    `return JSON.stringify(document.querySelector('.bw-recent-row[data-session-id="${parentId}"] [data-part="fork-pill"]') !== null)`,
                ),
            "recent parent shows ForkPill",
        );
        const beforePos = await inPage<{ left: number; top: number; rowHeight: number }>(`
            const pill = document.querySelector('.bw-recent-row[data-session-id="${parentId}"] [data-part="fork-pill"]').getBoundingClientRect();
            const row = document.querySelector('.bw-recent-row[data-session-id="${parentId}"]').getBoundingClientRect();
            return JSON.stringify({ left: Math.round(pill.left), top: Math.round(pill.top), rowHeight: Math.round(row.height) });
        `);

        await page.hover({ selector: `.bw-recent-row[data-session-id="${parentId}"]` });
        const afterPos = await inPage<{ left: number; top: number; rowHeight: number }>(`
            const pill = document.querySelector('.bw-recent-row[data-session-id="${parentId}"] [data-part="fork-pill"]').getBoundingClientRect();
            const row = document.querySelector('.bw-recent-row[data-session-id="${parentId}"]').getBoundingClientRect();
            return JSON.stringify({ left: Math.round(pill.left), top: Math.round(pill.top), rowHeight: Math.round(row.height) });
        `);

        assert.deepEqual(afterPos, beforePos, "ForkPill never shifts X, Y, or row height on hover");
        assert.ok(beforePos.rowHeight <= 42, "recent row stays strictly 1-line");
        await page.click({
            selector: `.bw-recent-row[data-session-id="${parentId}"] [data-part="fork-pill"]`,
        });
        await until(
            () =>
                inPage<boolean>(
                    `return JSON.stringify(document.querySelector('[data-part="fork-twig"][data-session-id="${forkId}"]') !== null)`,
                ),
            "ForkPill unfolds nested fork twig",
        );
    },
);

test(
    "Chat lineage prelude opens anchored floating popover with zero scroll shift, depth guides, and Escape focus restore",
    real,
    async () => {
        const rootId = await newSession(ui.app);

        await say(ui.app, rootId, "Root message");
        const childId = (await forkLast(rootId)) as unknown as ConversationId;

        await say(ui.app, childId, "Child message");
        const grandId = (await forkLast(childId)) as unknown as ConversationId;

        for (let turn = 0; turn < 8; turn++) {
            await say(ui.app, grandId, `Long turn ${turn} ${"words to scroll ".repeat(40)}`);
        }

        await page.setViewport(DESKTOP);
        await page.navigate(`${base}/s/${grandId}`);
        await until(
            () =>
                inPage<boolean>(
                    `return JSON.stringify(document.querySelector('[data-part="lineage-strip"]') !== null)`,
                ),
            "lineage prelude strip appears",
        );

        // Docked under the top bar, outside the scroller, lined up with the conversation's column; scrolling leaves it.
        const docked = async () =>
            inPage<{ inScroller: boolean; above: boolean; top: number; delta: number }>(`
                const row = document.querySelector('.lineage-strip-row').getBoundingClientRect();
                const scroller = document.querySelector('main.scroller');
                const column = document.querySelector('.transcript');
                const style = getComputedStyle(column);
                const content = column.getBoundingClientRect().left + parseFloat(style.paddingLeft);
                return JSON.stringify({
                    inScroller: scroller.contains(document.querySelector('[data-part="lineage-strip"]')),
                    above: row.bottom <= scroller.getBoundingClientRect().top + 1,
                    top: Math.round(row.top),
                    delta: Math.abs(row.left - content),
                });
            `);
        const placed = await docked();

        assert.equal(placed.inScroller, false, "the bar is not in the conversation's scroller");
        assert.equal(placed.above, true, "the bar sits above the conversation");
        assert.ok(placed.delta <= 2, `strip lines up with the column (${placed.delta}px)`);
        await page.evaluate(
            `const s = document.querySelector('main.scroller'); s.scrollTop = Math.floor(s.scrollHeight / 3); 1`,
        );
        assert.equal((await docked()).top, placed.top, "scrolling the conversation leaves the bar");

        const scrollBefore = await inPage<number>(
            `return JSON.stringify(document.querySelector('main.scroller')?.scrollTop ?? 0)`,
        );

        assert.ok(scrollBefore > 0, "the conversation is scrolled");

        await page.click({ selector: '[data-part="lineage-strip"]' });
        await until(
            () =>
                inPage<boolean>(
                    `return JSON.stringify(document.querySelector('[data-part="lineage-popover"]') !== null)`,
                ),
            "floating lineage popover opens",
        );

        const info = await inPage<{
            scrollAfter: number;
            depths: number[];
            indents: number[];
            duplicateBreadcrumbs: number;
            widthDelta: number;
            unreadWeight: string;
            currentBg: string;
        }>(`
            const nodes = [...document.querySelectorAll('[data-part="lineage-node"]')];
            const pop = document.querySelector('[data-part="lineage-popover"]').getBoundingClientRect();
            const strip = document.querySelector('.lineage-strip-row').getBoundingClientRect();
            const root = document.querySelector('[data-part="lineage-node"][data-session-id="${rootId}"] .lineage-node-title');
            return JSON.stringify({
                scrollAfter: document.querySelector('main.scroller')?.scrollTop ?? 0,
                depths: nodes.map((n) => Number(n.dataset.depth)),
                indents: nodes.map((n) => parseFloat(getComputedStyle(n.closest('.lineage-row')).paddingLeft)),
                duplicateBreadcrumbs: document.querySelectorAll('.transcript > .breadcrumb').length,
                widthDelta: Math.abs(pop.width - strip.width) + Math.abs(pop.left - strip.left),
                unreadWeight: getComputedStyle(root).fontWeight,
                currentBg: getComputedStyle(document.querySelector('.lineage-row-box.is-current')).backgroundColor,
            });
        `);

        assert.ok(info.widthDelta <= 2, `popover as wide as the strip (${info.widthDelta}px)`);
        assert.equal(info.unreadWeight, "600", "an unread session's title is bold");
        assert.notEqual(info.currentBg, "rgba(0, 0, 0, 0)", "the current row is filled");

        assert.equal(info.scrollAfter, scrollBefore, "opening popover never shifts chat scroll");
        assert.equal(
            info.duplicateBreadcrumbs,
            0,
            "no duplicate Forked-from breadcrumb beside Lineage",
        );
        assert.deepEqual(info.depths, [0, 1, 2]);
        assert.ok(info.indents[1]! > info.indents[0]! && info.indents[2]! > info.indents[1]!);

        // Escape closes popover and restores focus to the strip button.
        await page.press("Escape");
        await until(
            () =>
                inPage<boolean>(
                    `return JSON.stringify(document.querySelector('[data-part="lineage-popover"]') === null && document.activeElement === document.querySelector('[data-part="lineage-strip"]'))`,
                ),
            "Escape closes popover and restores focus",
        );

        // The strip is its head: a second tap closes it, focus on the strip.
        await page.evaluate(`document.querySelector('[data-part="lineage-strip"]').click()`);
        await page.click({ selector: '[data-part="lineage-strip"]' });
        await until(
            () =>
                inPage<boolean>(
                    `return JSON.stringify(document.querySelector('[data-part="lineage-popover"]') === null && document.activeElement === document.querySelector('[data-part="lineage-strip"]'))`,
                ),
            "the strip closes popover and keeps focus",
        );

        // At phone size the strip still lines up with the column.
        await page.setViewport(VIEWPORTS.mobile);
        await until(
            async () => (await docked()).delta <= 2,
            "strip lines up with the column at 390px",
        );

        // Re-open and click root node to navigate.
        await page.evaluate(`document.querySelector('[data-part="lineage-strip"]').click()`);
        await until(
            () =>
                inPage<boolean>(
                    `return JSON.stringify(document.querySelector('[data-part="lineage-node"][data-session-id="${rootId}"]') !== null)`,
                ),
            "root node visible in popover",
        );
        await page.evaluate(
            `document.querySelector('[data-part="lineage-node"][data-session-id="${rootId}"]').click()`,
        );
        await until(
            () => inPage<boolean>(`return JSON.stringify(location.pathname === '/s/${rootId}')`),
            "clicking lineage node navigates to target session",
        );
    },
);

test(
    "lineage rows that are no chat (Group root, unavailable target) never navigate to /s/undefined",
    real,
    async () => {
        const rootId = await newSession(ui.app);

        await say(ui.app, rootId, "Root message");
        const childId = await forkLast(rootId);

        await page.setViewport(DESKTOP);
        await page.navigate(`${base}/s/${childId}`);
        await until(
            () =>
                inPage<boolean>(
                    `return JSON.stringify(document.querySelector('[data-part="lineage-strip"]') !== null)`,
                ),
            "lineage prelude strip appears",
        );
        // The server's newer shape: a synthetic Group root and a receipt whose chat is gone, neither with an `id`.
        const tree = {
            currentId: childId,
            root: {
                nodeKey: "group:g-1",
                groupId: "g-1",
                title: "Delivery",
                edge: "group",
                state: "idle",
                children: [
                    {
                        id: childId,
                        nodeKey: `session:${childId}`,
                        edge: "fork",
                        state: "idle",
                        children: [],
                    },
                    {
                        nodeKey: "delegation:rec-gone",
                        delegationId: "rec-gone",
                        botName: "Worker",
                        edge: "delegation",
                        state: "working",
                        unavailable: true,
                        children: [],
                    },
                ],
            },
            counts: {
                forks: 1,
                linked: 0,
                delegations: 1,
                subagents: 0,
                waiting: 0,
                working: 1,
                failed: 0,
            },
        };

        await page.evaluate(`
        const real = window.fetch;
        window.fetch = (input, init) =>
            String(input).endsWith("/lineage")
                ? Promise.resolve(new Response(${JSON.stringify(JSON.stringify(tree))}, { status: 200 }))
                : real(input, init);
        1
    `);
        await page.click({ selector: '[data-part="lineage-strip"]' });
        await until(
            () =>
                inPage<boolean>(
                    `return JSON.stringify(document.querySelectorAll('[data-part="lineage-popover"] [data-part="lineage-node"]').length === 3)`,
                ),
            "the popover shows the synthetic tree",
        );
        const clicked = await inPage<{
            disabled: boolean[];
            ids: (string | null)[];
            path: string;
        }>(`
        const rows = [...document.querySelectorAll('[data-part="lineage-node"]')].filter(
            (row) => !row.hasAttribute("data-session-id"),
        );
        for (const row of rows) row.click();
        await new Promise((resolve) => setTimeout(resolve, 200));
        return JSON.stringify({
            disabled: rows.map((row) => row.disabled),
            ids: rows.map((row) => row.getAttribute("data-session-id")),
            path: location.pathname,
        });
    `);

        assert.deepEqual(clicked, {
            disabled: [true, true],
            ids: [null, null],
            path: `/s/${childId}`,
        });
    },
);

/** Answer `/lineage` GETs with `tree` and record POSTs, in the page. */
async function stubLineage(tree: unknown, match = "/lineage") {
    await page.evaluate(`
        window.__posts = [];
        window.__lineageReads = 0;
        const real = window.__realFetch ?? window.fetch;
        window.__realFetch = real;
        window.fetch = (input, init) => {
            const url = String(input);
            if (init?.method === "POST" && url.endsWith("/stop")) {
                window.__posts.push(url);
                return Promise.resolve(new Response("{}", { status: 200 }));
            }
            if (url.endsWith(${JSON.stringify(match)})) {
                window.__lineageReads += 1;
                return Promise.resolve(new Response(${JSON.stringify(JSON.stringify(tree))}, { status: 200 }));
            }
            return real(input, init);
        };
        1
    `);
}

const counts = (working: number, waiting: number, failed: number, delegations: number) => ({
    forks: 0,
    linked: 0,
    delegations,
    subagents: 0,
    waiting,
    working,
    failed,
});

test(
    "the docked bar shows working, waiting and failed at once; Stop on an open delegation posts and looks again",
    real,
    async () => {
        const id = await newSession(ui.app);

        await page.setViewport(DESKTOP);
        await page.navigate(`${base}/s/${id}`);
        await until(
            () =>
                inPage<boolean>(
                    `return JSON.stringify(document.querySelector('.composer textarea') !== null)`,
                ),
            "the session",
        );
        const delegation = (n: number, state: string, extra: object = {}) => ({
            id: 990_000 + n,
            nodeKey: `delegation:rec-${n}`,
            delegationId: `rec-${n}`,
            botName: `Bot ${n}`,
            title: `Task ${n}`,
            edge: "delegation",
            state,
            children: [],
            ...extra,
        });

        await stubLineage({
            currentId: id,
            root: {
                id,
                nodeKey: `session:${id}`,
                edge: "root",
                state: "idle",
                children: [
                    delegation(1, "working", {
                        stopPath: "delegations/rec-1/stop",
                        preview: "Check the launch copy",
                    }),
                    delegation(2, "waiting"),
                    delegation(3, "failed"),
                ],
            },
            // Work past the tree's caps keeps its Stop.
            overflowActive: [delegation(4, "working", { stopPath: "delegations/rec-4/stop" })],
            overflowTruncated: true,
            counts: counts(2, 1, 1, 4),
        });
        await page.evaluate(`
            const { store } = await import("/sessions/stream/store.js");
            store.set((state) => ({ sessionsRevision: state.sessionsRevision + 1 }));
            1
        `);
        await until(
            () =>
                inPage<boolean>(
                    `return JSON.stringify(document.querySelector('[data-part="lineage-strip"]') !== null)`,
                ),
            "the strip",
        );
        const strip = await inPage<{ text: string; waiting: boolean; failed: boolean }>(`
            const strip = document.querySelector('[data-part="lineage-strip"]');
            return JSON.stringify({
                text: strip.textContent.replace(/\\s+/g, " ").trim(),
                waiting: strip.querySelector('.sk-badge.is-waiting') !== null,
                failed: strip.querySelector('.sk-badge.is-failed') !== null,
            });
        `);

        assert.match(strip.text, /4 delegations/);
        assert.match(strip.text, /2 working/);
        assert.ok(strip.waiting && strip.failed, `both badges: ${strip.text}`);
        assert.match(strip.text, /1 needs you.*1 failed/);

        await page.click({ selector: '[data-part="lineage-strip"]' });
        await until(
            () =>
                inPage<boolean>(
                    `return JSON.stringify(document.querySelectorAll('.lineage-tree [data-part="lineage-stop"]').length === 2)`,
                ),
            "Stop shows only on the open delegations, the one past the caps too",
        );
        assert.deepEqual(
            await inPage<{ label: string; rows: string[]; note: boolean }>(`
                const section = document.querySelector('.lineage-overflow');
                return JSON.stringify({
                    label: section.querySelector('.lineage-section-label').textContent.trim(),
                    rows: [...section.querySelectorAll('[data-node-key]')].map((row) => row.dataset.nodeKey),
                    note: section.textContent.includes("More work is running"),
                });
            `),
            { label: "Active beyond tree", rows: ["delegation:rec-4"], note: true },
        );
        assert.equal(
            await inPage<string>(
                `return JSON.stringify(document.querySelector('[data-node-key="delegation:rec-1"] .lineage-node-sub').textContent.trim())`,
            ),
            "Check the launch copy",
        );
        const reads = await inPage<number>(`return JSON.stringify(window.__lineageReads)`);

        await page.click({
            selector: '[data-node-key="delegation:rec-1"] [data-part="lineage-stop"]',
        });
        await until(
            () =>
                inPage<boolean>(
                    `return JSON.stringify(window.__posts.length === 1 && window.__posts[0].endsWith("/api/delegations/rec-1/stop") && window.__lineageReads > ${reads} && location.pathname === "/s/${id}")`,
                ),
            "Stop posts to the receipt's stop path and looks again, staying here",
        );
    },
);

test("a chat's open bar follows a new fork live, without reopening", real, async () => {
    const rootId = await newSession(ui.app);

    await say(ui.app, rootId, "Root message");
    const first = await forkLast(rootId);

    await page.setViewport(DESKTOP);
    await page.navigate(`${base}/s/${rootId}`);
    await until(
        () =>
            inPage<boolean>(
                `return JSON.stringify(document.querySelector('[data-part="lineage-strip"]') !== null)`,
            ),
        "the strip",
    );
    await page.click({ selector: '[data-part="lineage-strip"]' });
    await until(
        () =>
            inPage<boolean>(
                `return JSON.stringify(document.querySelector('[data-part="lineage-node"][data-session-id="${first}"]') !== null)`,
            ),
        "the first fork's row",
    );
    // Another tab (here: the server) forks it again: the open popover shows the new one.
    const second = await forkLast(rootId);

    await until(
        () =>
            inPage<boolean>(
                `return JSON.stringify(document.querySelector('[data-part="lineage-popover"] [data-part="lineage-node"][data-session-id="${second}"]') !== null)`,
            ),
        "the new fork appears in the open popover",
        15_000,
    );
});

test(
    "a Group's docked bar nests multi-hop work with Stop; its receipts are quiet lines with only the server's preview",
    real,
    async () => {
        const me = owner(ui.app);
        const builder = await ui.app.bots.create(me, {
            name: "Lin Builder",
            kind: "host",
            folder: work,
        });
        const helper = await ui.app.bots.create(me, {
            name: "Lin Helper",
            kind: "host",
            folder: work,
        });
        const group = await ui.app.groups.create(me, {
            name: "Lineage room",
            members: [builder.bot.id, helper.bot.id],
        });
        const secret = "SENSITIVE_BRIEF_TOKEN_93";
        const tree = {
            groupId: group.id,
            root: {
                nodeKey: `group:${group.id}`,
                groupId: group.id,
                title: "Lineage room",
                edge: "group",
                state: "working",
                children: [
                    {
                        id: 991_001,
                        nodeKey: "delegation:g-1",
                        delegationId: "g-1",
                        botName: "Lin Helper",
                        title: "First hop",
                        edge: "delegation",
                        state: "working",
                        stopPath: `groups/${group.id}/tasks/g-1/stop`,
                        children: [
                            {
                                id: 991_002,
                                nodeKey: "delegation:g-2",
                                delegationId: "g-2",
                                botName: "Lin Builder",
                                title: "Second hop",
                                edge: "delegation",
                                state: "working",
                                stopPath: `groups/${group.id}/tasks/g-2/stop`,
                                children: [],
                            },
                        ],
                    },
                    {
                        nodeKey: "host:h-1",
                        title: "Host run",
                        edge: "host",
                        state: "idle",
                        children: [],
                    },
                ],
            },
            counts: counts(2, 0, 0, 2),
        };

        await page.setViewport(DESKTOP);
        await page.navigate(`${base}/s/${await newSession(ui.app)}`);
        // The real endpoint answers this owner with the Group's own root; the shapes below stand in for its work.
        assert.deepEqual(
            await inPage<{ status: number; groupId?: string; edge?: string }>(`
                const res = await fetch("/api/groups/${group.id}/lineage", { headers: { "x-nadi": "1" } });
                const data = await res.json();
                return JSON.stringify({ status: res.status, groupId: data.groupId, edge: data.root?.edge });
            `),
            { status: 200, groupId: group.id, edge: "group" },
        );
        await stubLineage(tree);
        // The thread's own read gains two receipts: one with the server's preview, one without (its brief is never shown).
        await page.evaluate(`
            const before = window.fetch;
            window.fetch = async (input, init) => {
                const response = await before(input, init);
                if (!String(input).endsWith("/api/groups/${group.id}") || init?.method === "POST") {
                    return response;
                }
                const data = await response.json();
                const at = Date.now();
                data.tasks = [
                    { id: "g-1", kind: "bot", name: "Lin Helper", state: "Running", place: "Host", folder: "/work", at, target: 991001, preview: "Draft the launch notes" },
                    { id: "g-3", kind: "bot", name: "Lin Builder", state: "Returned", place: "Computer", folder: "/work", at: at + 1, brief: "${secret}", args: { brief: "${secret}" } },
                ];
                return new Response(JSON.stringify(data), { status: 200 });
            };
            (await import('/sessions/stream/store.js')).openTool('groups', { groupId: ${JSON.stringify(group.id)} });
            1
        `);
        await until(
            () =>
                inPage<boolean>(
                    `return JSON.stringify(document.querySelector('.group-thread [data-part="lineage-strip"]') !== null && document.querySelectorAll('.task-receipt').length === 2)`,
                ),
            "the Group's bar and its receipts",
        );
        const placed = await inPage<{ order: string[]; strip: string }>(`
            const thread = document.querySelector('.group-thread');
            return JSON.stringify({
                order: [...thread.children].map((child) => child.className.split(" ")[0]),
                strip: thread.querySelector('[data-part="lineage-strip"]').textContent.replace(/\\s+/g, " ").trim(),
            });
        `);
        const head = placed.order.indexOf("group-thread-head");

        assert.deepEqual(placed.order.slice(head, head + 3), [
            "group-thread-head",
            "lineage-dock",
            "group-messages",
        ]);
        assert.match(placed.strip, /2 delegations.*2 working/);

        const receipts = await inPage<{ previews: string[]; stops: number; leaked: boolean }>(`
            return JSON.stringify({
                previews: [...document.querySelectorAll('.task-receipt-preview')].map((p) => p.textContent.trim()),
                stops: [...document.querySelectorAll('.task-receipt button')].filter((b) => /stop/i.test(b.textContent)).length,
                leaked: document.body.textContent.includes("${secret}"),
            });
        `);

        assert.deepEqual(receipts, {
            previews: ["Draft the launch notes"],
            stops: 0,
            leaked: false,
        });

        await page.click({ selector: '.group-thread [data-part="lineage-strip"]' });
        await until(
            () =>
                inPage<boolean>(
                    `return JSON.stringify(document.querySelectorAll('.group-thread [data-part="lineage-node"]').length === 4)`,
                ),
            "the Group's tree",
        );
        assert.deepEqual(
            await inPage<number[]>(
                `return JSON.stringify([...document.querySelectorAll('.group-thread [data-part="lineage-node"]')].map((n) => Number(n.dataset.depth)))`,
            ),
            [0, 1, 2, 1],
        );
        // The Host run has no Stop; each hop has its own.
        assert.equal(
            await inPage<number>(
                `return JSON.stringify(document.querySelectorAll('.group-thread [data-part="lineage-stop"]').length)`,
            ),
            2,
        );
        await page.click({
            selector: '[data-node-key="delegation:g-2"] [data-part="lineage-stop"]',
        });
        await until(
            () =>
                inPage<boolean>(
                    `return JSON.stringify(window.__posts.length === 1 && window.__posts[0].endsWith("/api/groups/${group.id}/tasks/g-2/stop"))`,
                ),
            "the nested hop's Stop posts to its own task",
        );
    },
);

test(
    "a chat's own hand-offs missing from its lineage show, with Stop only where the server gave one",
    real,
    async () => {
        const id = await newSession(ui.app);

        await page.setViewport(DESKTOP);
        await page.navigate(`${base}/s/${id}`);
        await until(
            () =>
                inPage<boolean>(
                    `return JSON.stringify(document.querySelector('.composer textarea') !== null)`,
                ),
            "the session",
        );
        // A lineage with no receipts (an owner limited to some sessions gets none), and the chat's own receipts as its view
        // has them: one the tree already holds, one still `Running` (it may be done and awaiting delivery: never a Stop the
        // server did not give), and one carrying the server's own stop path.
        await stubLineage({
            currentId: id,
            root: {
                id,
                nodeKey: `session:${id}`,
                edge: "root",
                state: "idle",
                children: [
                    {
                        id: 992_001,
                        nodeKey: "delegation:rec-a",
                        delegationId: "rec-a",
                        botName: "Kept",
                        edge: "delegation",
                        state: "idle",
                        children: [],
                    },
                ],
            },
            counts: counts(0, 0, 0, 1),
        });
        await page.evaluate(`
        const { store } = await import("/sessions/stream/store.js");
        const row = (id, target, name, state, status, extra = {}) => ({ id, target, name, state, status, place: "Host", folder: "/work", at: Date.now(), ...extra });
        store.set((state) => ({
            sessionsRevision: state.sessionsRevision + 1,
            view: { ...state.view, delegations: [
                row("rec-b", 992002, "Scoped", "Running", "Running"),
                row("rec-c", 992003, "Granted", "Running", "Running", { stopPath: "delegations/rec-c/stop" }),
                row("rec-a", 992001, "Kept", "Returned", "Done"),
            ] },
        }));
        1
    `);
        await until(
            () =>
                inPage<boolean>(
                    `return JSON.stringify(/3 delegations/.test(document.querySelector('[data-part="lineage-strip"]')?.textContent ?? ""))`,
                ),
            "every receipt counted once",
        );
        await page.click({ selector: '[data-part="lineage-strip"]' });
        await until(
            () =>
                inPage<boolean>(
                    `return JSON.stringify(document.querySelectorAll('[data-node-key="delegation:rec-a"]').length === 1 && document.querySelector('[data-node-key="delegation:rec-b"]') !== null)`,
                ),
            "the receipts missing from the tree show; the one it holds shows once",
        );
        assert.deepEqual(
            await inPage<string[]>(
                `return JSON.stringify([...document.querySelectorAll('[data-part="lineage-stop"]')].map((stop) => stop.closest('[data-node-key]').dataset.nodeKey))`,
            ),
            ["delegation:rec-c"],
        );
        await page.click({
            selector: '[data-node-key="delegation:rec-c"] [data-part="lineage-stop"]',
        });
        await until(
            () =>
                inPage<boolean>(
                    `return JSON.stringify(window.__posts.length === 1 && window.__posts[0].endsWith("/api/delegations/rec-c/stop"))`,
                ),
            "its Stop posts to the server's path",
        );
    },
);

test(
    "a Group's bar comes back by itself after a failed lineage read, with Stop; lost access clears it for good",
    real,
    async () => {
        const me = owner(ui.app);
        const first = await ui.app.bots.create(me, {
            name: "Re Helper",
            kind: "host",
            folder: work,
        });
        const second = await ui.app.bots.create(me, {
            name: "Re Builder",
            kind: "host",
            folder: work,
        });
        const group = await ui.app.groups.create(me, {
            name: "Retry room",
            members: [first.bot.id, second.bot.id],
        });
        const tree = {
            groupId: group.id,
            root: {
                nodeKey: `group:${group.id}`,
                groupId: group.id,
                title: "Retry room",
                edge: "group",
                state: "working",
                children: [
                    {
                        id: 994_001,
                        nodeKey: "delegation:r-1",
                        delegationId: "r-1",
                        botName: "Re Helper",
                        edge: "delegation",
                        state: "working",
                        stopPath: `groups/${group.id}/tasks/r-1/stop`,
                        children: [],
                    },
                ],
            },
            counts: counts(1, 0, 0, 1),
        };

        await page.setViewport(DESKTOP);
        await page.navigate(`${base}/s/${await newSession(ui.app)}`);
        // `/lineage` answers `window.__lineageFail` while it is set; the thread's own read gains a running task.
        await page.evaluate(`
            window.__lineageReads = 0;
            window.__lineageFail = 500;
            const real = window.fetch;
            window.fetch = async (input, init) => {
                const url = String(input);
                if (url.endsWith("/lineage")) {
                    window.__lineageReads += 1;
                    return window.__lineageFail
                        ? new Response("{}", { status: window.__lineageFail })
                        : new Response(${JSON.stringify(JSON.stringify(tree))}, { status: 200 });
                }
                const response = await real(input, init);
                if (!url.endsWith("/api/groups/${group.id}") || init?.method === "POST") {
                    return response;
                }
                const data = await response.json();
                data.tasks = [{ id: "r-1", kind: "bot", name: "Re Helper", state: "Running", place: "Host", folder: "/work", at: Date.now(), target: 994001 }];
                return new Response(JSON.stringify(data), { status: 200 });
            };
            (await import('/sessions/stream/store.js')).openTool('groups', { groupId: ${JSON.stringify(group.id)} });
            1
        `);
        await until(
            () =>
                inPage<boolean>(
                    `return JSON.stringify(document.querySelector('.group-thread [data-part="lineage-retry"]') !== null && /Lineage unavailable/.test(document.querySelector('.group-thread .lineage-strip.is-unavailable')?.textContent ?? "") && document.querySelector('.group-thread [data-part="lineage-strip"]') === null)`,
                ),
            "a failed read leaves a quiet Retry, not nothing",
        );
        // The server is back: the bar returns on its own, with no event and no tap.
        await page.evaluate(`window.__lineageFail = 0; 1`);
        await until(
            () =>
                inPage<boolean>(
                    `return JSON.stringify(document.querySelector('.group-thread [data-part="lineage-strip"]') !== null && document.querySelector('.group-thread [data-part="lineage-retry"]') === null)`,
                ),
            "the bar comes back by itself",
            10_000,
        );
        await page.click({ selector: '.group-thread [data-part="lineage-strip"]' });
        await until(
            () =>
                inPage<boolean>(
                    `return JSON.stringify(document.querySelector('[data-node-key="delegation:r-1"] [data-part="lineage-stop"]') !== null)`,
                ),
            "its task's Stop is back",
        );
        // Access gone (403): the bar goes, with no Retry and no more reads.
        await page.evaluate(`window.__lineageFail = 403; 1`);
        await page.click({ selector: '.group-thread [data-part="lineage-strip"]' });
        await until(
            () =>
                inPage<boolean>(
                    `return JSON.stringify(document.querySelector('.group-thread [data-part="lineage-strip"]') === null && document.querySelector('.group-thread [data-part="lineage-retry"]') === null)`,
                ),
            "403 clears the bar",
        );
        const reads = await inPage<number>(`return JSON.stringify(window.__lineageReads)`);

        await new Promise((resolve) => setTimeout(resolve, 2_500));
        assert.equal(await inPage<number>(`return JSON.stringify(window.__lineageReads)`), reads);
    },
);

test("a busy subagent nested under a hand-off ticks its elapsed time", real, async () => {
    const id = await newSession(ui.app);

    await page.setViewport(DESKTOP);
    await page.navigate(`${base}/s/${id}`);
    await until(
        () =>
            inPage<boolean>(
                `return JSON.stringify(document.querySelector('.composer textarea') !== null)`,
            ),
        "the session",
    );
    await stubLineage({
        currentId: id,
        root: {
            id,
            nodeKey: `session:${id}`,
            edge: "root",
            state: "idle",
            children: [
                {
                    id: 995_001,
                    nodeKey: "delegation:rec-n",
                    delegationId: "rec-n",
                    botName: "Nester",
                    edge: "delegation",
                    state: "idle",
                    children: [
                        {
                            id: 995_002,
                            nodeKey: "subagent:995002",
                            edge: "subagent",
                            title: "nested",
                            state: "working",
                            subagent: { busy: true, askedAt: Date.now() - 5_000 },
                            children: [],
                        },
                    ],
                },
            ],
        },
        counts: counts(1, 0, 0, 1),
    });
    await page.evaluate(`
        const { store } = await import("/sessions/stream/store.js");
        store.set((state) => ({ sessionsRevision: state.sessionsRevision + 1 }));
        1
    `);
    await until(
        () =>
            inPage<boolean>(
                `return JSON.stringify(/1 working/.test(document.querySelector('[data-part="lineage-strip"]')?.textContent ?? ""))`,
            ),
        "the strip with the nested work",
    );
    await page.click({ selector: '[data-part="lineage-strip"]' });
    const when = () =>
        inPage<string | null>(
            `return JSON.stringify(document.querySelector('[data-node-key="subagent:995002"] .lineage-node-when')?.textContent.trim() ?? null)`,
        );

    await until(async () => (await when()) !== null, "the nested row's elapsed time");
    // Each second its own: an unrelated draw now and then would show one change, not three.
    const shown = new Set<string | null>();

    for (let at = 0; at < 14; at += 1) {
        shown.add(await when());
        await new Promise((resolve) => setTimeout(resolve, 250));
    }

    assert.ok(shown.size >= 3, `it ticks: ${[...shown].join(", ")}`);
});

test(
    "the docked bar lists work going on first, then the newest, at every level",
    real,
    async () => {
        const id = await newSession(ui.app);

        await page.setViewport(DESKTOP);
        await page.navigate(`${base}/s/${id}`);
        await until(
            () =>
                inPage<boolean>(
                    `return JSON.stringify(document.querySelector('.composer textarea') !== null)`,
                ),
            "the session",
        );
        const handOff = (
            key: string,
            nodeId: number,
            updatedAt: number,
            children: unknown[] = [],
        ) => ({
            id: nodeId,
            nodeKey: `delegation:${key}`,
            delegationId: key,
            botName: key,
            edge: "delegation",
            state: "idle",
            updatedAt,
            children,
        });
        const agent = (nodeId: number, askedAt: number) => ({
            id: nodeId,
            nodeKey: `subagent:${nodeId}`,
            edge: "subagent",
            title: `agent ${nodeId}`,
            state: "working",
            subagent: { busy: true, askedAt },
            children: [],
        });

        // In the server's old order: oldest first, the subagents after the hand-offs.
        await stubLineage({
            currentId: id,
            root: {
                id,
                nodeKey: `session:${id}`,
                edge: "root",
                state: "idle",
                children: [
                    handOff("rec-old", 996_001, 100),
                    handOff("rec-new", 996_002, 300, [
                        handOff("rec-new-a", 996_003, 310),
                        agent(996_004, 50),
                    ]),
                    agent(996_005, 200),
                ],
            },
            counts: counts(2, 0, 0, 3),
        });
        await page.evaluate(`
        const { store } = await import("/sessions/stream/store.js");
        store.set((state) => ({ sessionsRevision: state.sessionsRevision + 1 }));
        1
    `);
        await until(
            () =>
                inPage<boolean>(
                    `return JSON.stringify(/2 working/.test(document.querySelector('[data-part="lineage-strip"]')?.textContent ?? ""))`,
                ),
            "the strip",
        );
        await page.click({ selector: '[data-part="lineage-strip"]' });
        await until(
            () =>
                inPage<boolean>(
                    `return JSON.stringify(document.querySelectorAll('.lineage-tree [data-node-key^="delegation:"]').length === 3)`,
                ),
            "the tree",
        );
        assert.deepEqual(
            await inPage<string[]>(`
            return JSON.stringify([...document.querySelectorAll('.lineage-tree [data-node-key]')]
                .map((row) => row.dataset.nodeKey)
                .filter((key) => !key.startsWith("session:")));
        `),
            [
                "subagent:996005",
                "delegation:rec-new",
                "subagent:996004",
                "delegation:rec-new-a",
                "delegation:rec-old",
            ],
        );
    },
);

test("a 1:1 hand-off's receipt says it went to a bot, and where", real, async () => {
    const id = await newSession(ui.app);

    await say(ui.app, id, "delegate the check");
    await page.setViewport(DESKTOP);
    await page.navigate(`${base}/s/${id}`);
    await until(
        () =>
            inPage<boolean>(
                `return JSON.stringify([...(await import("/sessions/stream/store.js")).store.state.view.entries.values()].some((entry) => entry.kind === "toolResult"))`,
            ),
        "the call's result",
    );
    // A real hand-off needs a second bot: its result names the receipt, as the server's does, and the view holds the row.
    await page.evaluate(`
        const { store } = await import("/sessions/stream/store.js");
        const view = store.state.view;
        const entries = new Map(view.entries);
        for (const [key, entry] of entries) {
            if (entry.kind === "toolResult") entries.set(key, { ...entry, text: "Started delegation-77." });
        }
        store.set({ view: { ...view, entries, delegations: [{ id: "delegation-77", target: 996001, name: "Worker", state: "Running", status: "Running", place: "Host", folder: "/work", at: Date.now() }] } });
        1
    `);
    await until(
        () =>
            inPage<boolean>(
                `return JSON.stringify(document.querySelector('.task-receipt') !== null)`,
            ),
        "the receipt",
    );
    assert.match(
        await inPage<string>(
            `return JSON.stringify(document.querySelector('.task-receipt').textContent.replace(/\\s+/g, " "))`,
        ),
        /^RunningWorkerBot · Host\/work/,
    );
});

function hostRunTree(id: number) {
    return {
        currentId: id,
        root: {
            id,
            nodeKey: `session:${id}`,
            title: "Owner chat",
            edge: "root",
            state: "idle",
            children: [
                {
                    nodeKey: `host:${id}:000001`,
                    title: "Om · 000001",
                    edge: "host",
                    state: "working",
                    taskState: "Running",
                    place: "Host",
                    folder: "/work",
                    hostSessionId: id,
                    hostRunId: "000001",
                    children: [],
                },
            ],
        },
        counts: { ...counts(0, 0, 0, 1), hosts: 1 },
    };
}

test(
    "1:1 lineage shows non-Group Host run without inline Stop and opens viewer on click",
    real,
    async () => {
        const id = await newSession(ui.app);
        const me = owner(ui.app);

        await ui.app.setExtensionEnabled(me, "antigravity.ts", true);

        try {
            await page.setViewport(DESKTOP);
            await page.navigate(`${base}/s/${id}`);
            await until(
                () =>
                    inPage<boolean>(
                        `return JSON.stringify((await import("/extensions/agy-links.js")).agyViewer())`,
                    ),
                "antigravity viewer loaded",
            );
            await stubLineage(hostRunTree(Number(id)));
            await page.evaluate(
                `(await import("/sessions/stream/store.js")).store.set({ sessionsRevision: Date.now() }); 1`,
            );
            await until(
                () =>
                    inPage<boolean>(
                        `return JSON.stringify(document.querySelector('[data-part="lineage-strip"]') !== null)`,
                    ),
                "lineage strip with Host run",
            );
            const stripText = await inPage<string>(
                `return JSON.stringify(document.querySelector('[data-part="lineage-strip"]').textContent.replace(/\\s+/g, " ").trim())`,
            );

            assert.match(stripText, /1 Host run.*1 working/);
            await page.click({ selector: '[data-part="lineage-strip"]' });
            await until(
                () =>
                    inPage<boolean>(
                        `return JSON.stringify(document.querySelector('[data-node-key="host:${id}:000001"]') !== null)`,
                    ),
                "host row unfolded",
            );
            assert.equal(
                await inPage<number>(
                    `return JSON.stringify(document.querySelectorAll('[data-part="lineage-stop"]').length)`,
                ),
                0,
            );
            await page.click({
                selector: `[data-node-key="host:${id}:000001"] [data-part="lineage-node"]`,
            });
            await until(
                () =>
                    inPage<boolean>(
                        `const s = (await import("/sessions/stream/store.js")).store.state.sheet; return JSON.stringify(s?.module === "antigravity" && s?.sheetId === "run" && s?.props?.id === "000001")`,
                    ),
                "antigravity run viewer opened",
            );
        } finally {
            await ui.app.setExtensionEnabled(me, "antigravity.ts", false);
        }
    },
);

function reusedHostReceiptsTree(id: number) {
    const target = 992_001;
    const now = Date.now();

    return {
        currentId: id,
        root: {
            id,
            nodeKey: `session:${id}`,
            title: "Owner chat",
            edge: "root",
            state: "idle",
            children: [
                {
                    id: target,
                    nodeKey: "delegation:rec-host-2",
                    delegationId: "rec-host-2",
                    botName: "Builder",
                    title: "Reused chat",
                    edge: "delegation",
                    state: "working",
                    taskState: "Running",
                    preview: "Second brief",
                    at: now,
                    children: [
                        {
                            nodeKey: `host:${target}:000002`,
                            title: "Builder · 000002",
                            edge: "host",
                            state: "working",
                            taskState: "Running",
                            place: "Host",
                            folder: "/work",
                            hostSessionId: target,
                            hostRunId: "000002",
                            at: now,
                            children: [],
                        },
                    ],
                },
                {
                    id: target,
                    nodeKey: "delegation:rec-host-1",
                    delegationId: "rec-host-1",
                    botName: "Builder",
                    title: "Reused chat",
                    edge: "delegation",
                    state: "idle",
                    taskState: "Returned",
                    preview: "First brief",
                    reusedTarget: true,
                    at: now - 10_000,
                    children: [
                        {
                            nodeKey: `host:${target}:000001`,
                            title: "Builder · 000001",
                            edge: "host",
                            state: "idle",
                            taskState: "Returned",
                            place: "Host",
                            folder: "/work",
                            hostSessionId: target,
                            hostRunId: "000001",
                            at: now - 10_000,
                            children: [],
                        },
                    ],
                },
            ],
        },
        counts: { ...counts(2, 0, 0, 1), hosts: 2 },
    };
}

test(
    "reused delegation target keeps separate receipt rows when receipts have distinct Host runs",
    real,
    async () => {
        const id = await newSession(ui.app);

        await page.setViewport(DESKTOP);
        await page.navigate(`${base}/s/${id}`);
        await until(
            () =>
                inPage<boolean>(
                    `return JSON.stringify(document.querySelector('.composer textarea') !== null)`,
                ),
            "session ready",
        );
        await stubLineage(reusedHostReceiptsTree(Number(id)));
        await page.evaluate(
            `(await import("/sessions/stream/store.js")).store.set({ sessionsRevision: Date.now() }); 1`,
        );
        await until(
            () =>
                inPage<boolean>(
                    `return JSON.stringify(document.querySelector('[data-part="lineage-strip"]') !== null)`,
                ),
            "lineage strip ready",
        );
        await page.click({ selector: '[data-part="lineage-strip"]' });
        await until(
            () =>
                inPage<boolean>(
                    `return JSON.stringify(document.querySelectorAll('.lineage-tree [data-node-key]').length === 5)`,
                ),
            "both receipts and their Host runs rendered",
        );
        assert.deepEqual(
            await inPage<Array<[string, number]>>(`
                return JSON.stringify([...document.querySelectorAll('.lineage-tree [data-node-key]')].map((row) => [
                    row.dataset.nodeKey,
                    Number(row.querySelector('[data-part="lineage-node"]').dataset.depth),
                ]));
            `),
            [
                [`session:${id}`, 0],
                ["delegation:rec-host-2", 1],
                ["host:992001:000002", 2],
                ["delegation:rec-host-1", 1],
                ["host:992001:000001", 2],
            ],
        );
    },
);

function clutteredLineageTree(rootId: number, currentId: number) {
    const now = Date.now();
    const settled = Array.from({ length: 8 }, (_, idx) => ({
        id: 995_000 + idx,
        nodeKey: `delegation:settled-${idx}`,
        delegationId: `settled-${idx}`,
        botName: "Worker",
        title: `Settled ${idx + 1}`,
        edge: "delegation",
        state: "idle",
        taskState: "Returned",
        at: now - (idx + 1) * 10_000,
        children: [],
    }));

    return {
        currentId,
        root: {
            id: rootId,
            nodeKey: `session:${rootId}`,
            title: "Owner chat",
            edge: "root",
            state: "idle",
            children: [
                ...settled,
                {
                    id: 995_200,
                    nodeKey: "delegation:active-work",
                    delegationId: "active-work",
                    botName: "Worker",
                    title: "Active work",
                    edge: "delegation",
                    state: "working",
                    taskState: "Running",
                    at: now - 500_000,
                    children: [],
                },
                {
                    id: 995_201,
                    nodeKey: "delegation:review-me",
                    delegationId: "review-me",
                    botName: "Worker",
                    title: "Needs review",
                    edge: "delegation",
                    state: "idle",
                    taskState: "Returned",
                    reviewPending: true,
                    at: now - 600_000,
                    children: [],
                },
                // Duplicate linked + delegation targeting currentId should fold into one node preserving currentId.
                {
                    id: currentId,
                    nodeKey: `linked:${currentId}`,
                    title: "Current linked",
                    edge: "linked",
                    state: "idle",
                    at: now - 700_000,
                    children: [],
                },
                {
                    id: currentId,
                    nodeKey: "delegation:current-dup",
                    delegationId: "current-dup",
                    botName: "Worker",
                    title: "Current delegation",
                    edge: "delegation",
                    state: "idle",
                    taskState: "Returned",
                    at: now - 650_000,
                    children: [],
                },
            ],
        },
        counts: { delegations: 11, linked: 1, forks: 0, subagents: 0, hosts: 0 },
    };
}

async function openClutteredPopover(
    rootId: number,
    currentId: number,
    tree: Record<string, unknown> = clutteredLineageTree(rootId, currentId),
) {
    await page.navigate(`${base}/s/${currentId}`);
    await until(
        () =>
            inPage<boolean>(
                `return JSON.stringify(document.querySelector('.composer textarea') !== null)`,
            ),
        "session ready",
    );
    await stubLineage(tree);
    await page.evaluate(
        `(await import("/sessions/stream/store.js")).store.set({ sessionsRevision: Date.now() }); 1`,
    );
    await until(
        () =>
            inPage<boolean>(
                `return JSON.stringify(document.querySelector('[data-part="lineage-strip"]') !== null)`,
            ),
        "cluttered strip ready",
    );
    await page.click({ selector: '[data-part="lineage-strip"]' });
    await until(
        () =>
            inPage<boolean>(
                `return JSON.stringify(document.querySelector('[data-part="lineage-completed-toggle"]') !== null)`,
            ),
        "completed toggle shown",
    );
}

test(
    "lineage bar pins active/review/spine + 5 newest settled siblings, folds linked+delegation duplicates, and toggles +N completed cleanly on mobile",
    real,
    async () => {
        const rootId = Number(await newSession(ui.app));
        const currentId = Number(await newSession(ui.app));
        const otherId = Number(await newSession(ui.app));

        await page.setViewport(VIEWPORTS.mobile);
        await openClutteredPopover(rootId, currentId);

        const collapsed = await inPage<{
            keys: string[];
            toggleText: string;
            overflow: boolean;
            currentMarked: boolean;
        }>(`
            const keys = [...document.querySelectorAll('.lineage-tree [data-node-key]')].map((el) => el.dataset.nodeKey);
            const toggleText = document.querySelector('[data-part="lineage-completed-toggle"]').textContent.trim();
            const pop = document.querySelector('[data-part="lineage-popover"]');
            const overflow = pop.scrollWidth > pop.clientWidth + 1;
            const currentMarked = document.querySelector('[data-node-key="delegation:current-dup"] [aria-current="page"]') !== null;
            return JSON.stringify({ keys, toggleText, overflow, currentMarked });
        `);

        assert.equal(collapsed.toggleText, "+3 completed");
        assert.equal(collapsed.overflow, false);
        assert.equal(collapsed.currentMarked, true);
        assert.ok(!collapsed.keys.includes(`linked:${currentId}`));
        assert.ok(collapsed.keys.includes("delegation:active-work"));
        assert.ok(collapsed.keys.includes("delegation:review-me"));
        assert.ok(collapsed.keys.includes("delegation:settled-0"));
        assert.ok(collapsed.keys.includes("delegation:settled-4"));
        assert.ok(!collapsed.keys.includes("delegation:settled-5"));

        await page.click({ selector: '[data-part="lineage-completed-toggle"]' });
        await until(
            () =>
                inPage<boolean>(
                    `return JSON.stringify(document.querySelector('[data-node-key="delegation:settled-7"]') !== null)`,
                ),
            "older settled expanded",
        );
        assert.equal(
            await inPage<string>(
                `return JSON.stringify(document.querySelector('[data-part="lineage-completed-toggle"]').textContent.trim())`,
            ),
            "Hide completed",
        );

        await openClutteredPopover(rootId, otherId);
        assert.equal(
            await inPage<string>(
                `return JSON.stringify(document.querySelector('[data-part="lineage-completed-toggle"]').textContent.trim())`,
            ),
            "+3 completed",
        );
    },
);

function unreadSettledTree(
    rootId: number,
    currentId: number,
    unreadOlderId: number,
    unreadGrandId: number,
) {
    const now = Date.now();
    const del = (key: string, id: number, at: number, extra: Record<string, unknown> = {}) => ({
        id,
        nodeKey: `delegation:${key}`,
        delegationId: key,
        botName: "Worker",
        title: key,
        edge: "delegation",
        state: "idle",
        at,
        children: [],
        ...extra,
    });
    const link = (id: number, at: number) => ({
        id,
        nodeKey: `linked:${id}`,
        title: `Linked ${id}`,
        edge: "linked",
        state: "idle",
        at,
        children: [],
    });

    return {
        currentId,
        root: {
            id: rootId,
            nodeKey: `session:${rootId}`,
            title: "Owner chat",
            edge: "root",
            state: "idle",
            children: [
                ...Array.from({ length: 5 }, (_, i) =>
                    del(`recent-${i}`, 996_000 + i, now + (5 - i) * 10_000),
                ),
                link(unreadOlderId, now - 200_000),
                del("settled-parent", 996_100, now - 250_000, {
                    children: [link(unreadGrandId, now - 260_000)],
                }),
                del("pin-working", 996_201, now - 300_000, { state: "working" }),
                del("pin-waiting", 996_202, now - 310_000, { state: "waiting" }),
                del("pin-failed", 996_203, now - 320_000, { state: "failed" }),
                del("pin-review", 996_204, now - 330_000, { reviewPending: true }),
                link(currentId, now - 340_000),
            ],
        },
        counts: { delegations: 10, linked: 3, forks: 0, subagents: 0, hosts: 0 },
    };
}

test(
    "settled unread children fold into +N completed while spine, active, failed, and review stay pinned",
    real,
    async () => {
        const rootId = Number(await newSession(ui.app));
        const currentId = Number(await newSession(ui.app));
        const unreadOlderId = await newSession(ui.app);
        const unreadGrandId = await newSession(ui.app);

        await say(ui.app, unreadOlderId, "Unread older child finished");
        await say(ui.app, unreadGrandId, "Unread grandchild finished");
        await page.setViewport(VIEWPORTS.mobile);
        await openClutteredPopover(
            rootId,
            currentId,
            unreadSettledTree(rootId, currentId, Number(unreadOlderId), Number(unreadGrandId)),
        );

        const collapsed = await inPage<{ keys: string[]; toggleText: string }>(`
            return JSON.stringify({
                keys: [...document.querySelectorAll('.lineage-tree [data-node-key]')].map((el) => el.dataset.nodeKey),
                toggleText: document.querySelector('[data-part="lineage-completed-toggle"]').textContent.trim(),
            });
        `);

        assert.equal(collapsed.toggleText, "+2 completed");
        assert.ok(!collapsed.keys.includes(`linked:${unreadOlderId}`));
        assert.ok(!collapsed.keys.includes("delegation:settled-parent"));

        for (const pinnedKey of [
            `linked:${currentId}`,
            "delegation:pin-working",
            "delegation:pin-waiting",
            "delegation:pin-failed",
            "delegation:pin-review",
        ]) {
            assert.ok(collapsed.keys.includes(pinnedKey), `${pinnedKey} stays pinned`);
        }

        await page.click({ selector: '[data-part="lineage-completed-toggle"]' });
        await until(
            () =>
                inPage<boolean>(
                    `return JSON.stringify(document.querySelector('[data-node-key="linked:${unreadOlderId}"] .lineage-row-box.is-unread') !== null && document.querySelector('[data-node-key="linked:${unreadGrandId}"] .lineage-row-box.is-unread') !== null)`,
                ),
            "folded unread children revealed with unread styling",
        );
    },
);

function unifiedTreeFixture(rootId: number, activeWtId: number, releasedWtId: number) {
    return {
        currentId: rootId,
        root: {
            id: rootId,
            nodeKey: `session:${rootId}`,
            title: "Lead chat",
            edge: "root",
            state: "idle",
            children: [
                {
                    id: 997_001,
                    nodeKey: "subagent:997001",
                    botId: "scout",
                    botName: "Scout",
                    title: "scout-1",
                    edge: "subagent",
                    state: "working",
                    place: "Computer",
                    folder: "/workspace/nadi",
                    cost: 0.05,
                    memory: "read",
                    subagent: {
                        name: "scout-1",
                        busy: true,
                        asked: "Scan routes",
                        askedAt: Date.now() - 4000,
                    },
                    children: [],
                },
                {
                    id: activeWtId,
                    nodeKey: `session:${activeWtId}`,
                    title: "Build tree UX",
                    botId: "scout",
                    botName: "Scout",
                    workerName: "Patch one",
                    memory: "none",
                    edge: "linked",
                    state: "idle",
                    children: [],
                },
                {
                    id: releasedWtId,
                    nodeKey: `session:${releasedWtId}`,
                    title: "Old worktree",
                    edge: "linked",
                    state: "idle",
                    children: [],
                },
                {
                    id: 997_004,
                    nodeKey: "delegation:rec-bot-1",
                    delegationId: "rec-bot-1",
                    botName: "Reviewer",
                    title: "Audit diff",
                    edge: "delegation",
                    state: "idle",
                    place: "Host",
                    folder: "/work/nadi",
                    cost: 0.08,
                    permissions: ["read", "grep"],
                    preview: "Review unified tree",
                    children: [],
                },
            ],
        },
        counts: {
            forks: 0,
            linked: 2,
            delegations: 1,
            subagents: 1,
            hosts: 0,
            waiting: 0,
            working: 1,
            failed: 0,
        },
    };
}

async function setupUnifiedTree(rootId: number, activeWtId: number, releasedWtId: number) {
    await page.setViewport(DESKTOP);
    await page.navigate(`${base}/s/${rootId}`);
    await until(
        () =>
            inPage<boolean>(
                `return JSON.stringify(document.querySelector('.composer textarea') !== null)`,
            ),
        "lead session ready",
    );
    await stubLineage(unifiedTreeFixture(rootId, activeWtId, releasedWtId));
    await page.evaluate(`
        const prev = window.fetch;
        window.__actions = [];
        window.fetch = (input, init) => {
            const url = String(input);
            if (init?.method === "POST" && (/\\/(submit|worktree|abort)$/).test(url)) {
                window.__actions.push({ url, body: init.body ? JSON.parse(init.body) : {} });
                return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));
            }
            return prev(input, init);
        };
        const { store } = await import("/sessions/stream/store.js");
        const extra = [
            { id: 997005, bot: {id:"scout", name:"Scout", kind:"host"}, updatedAt: Date.now() },
            {
                id: ${activeWtId},
                title: "Build tree UX",
                cwd: "/work/nadi",
                updatedAt: Date.now(),
                placement: { env: "host", folder: "/work/nadi" },
                linkedFrom: { id: ${rootId}, role: "builder" },
                worktree: { branch: "feat/unified-tree", source: "/work/nadi" },
                workerBot: {id:"scout", name:"Scout"},
                spent: 0.42,
            },
            {
                id: ${releasedWtId},
                title: "Old worktree",
                cwd: "/work/nadi",
                updatedAt: Date.now() - 1000,
                placement: { env: "host", folder: "/work/nadi" },
                linkedFrom: { id: ${rootId} },
                worktree: { branch: "feat/old", source: "/work/nadi", release: "released" },
            },
        ];
        store.set((s) => ({ sessions: [...s.sessions, ...extra], sessionsRevision: s.sessionsRevision + 1 }));
        1
    `);
    await until(
        () =>
            inPage<boolean>(
                `return JSON.stringify(document.querySelector('[data-part="lineage-strip"]') !== null)`,
            ),
        "unified strip ready",
    );
    await page.click({ selector: '[data-part="lineage-strip"]' });
    await until(
        () =>
            inPage<boolean>(
                `return JSON.stringify(document.querySelector('[data-node-key="session:${activeWtId}"]') !== null)`,
            ),
        "unified popover open",
    );
}

async function verifyUnifiedInteractions(activeWtId: number) {
    await page.click({
        selector: '[data-node-key="delegation:rec-bot-1"] [data-part="lineage-details-toggle"]',
    });
    await until(
        () =>
            inPage<boolean>(
                `return JSON.stringify(document.querySelector('[data-node-key="delegation:rec-bot-1"] [data-part="lineage-drawer"]') !== null)`,
            ),
        "bot drawer expanded",
    );
    const drawerText = await inPage<string>(
        `return JSON.stringify(document.querySelector('[data-node-key="delegation:rec-bot-1"] [data-part="lineage-drawer"]').textContent.replace(/\\s+/g, " ").trim())`,
    );

    assert.match(drawerText, /Permissions.*read, grep/);
    assert.match(drawerText, /Cost.*\$0\.08/);

    await page.click({
        selector: `[data-node-key="session:${activeWtId}"] [data-part="lineage-reply"]`,
    });
    await until(
        () =>
            inPage<boolean>(
                `return JSON.stringify(document.querySelector('[data-part="lineage-reply-bar"] input') !== null)`,
            ),
        "reply bar open",
    );
    await page.evaluate(`
        const input = document.querySelector('[data-part="lineage-reply-bar"] input');
        input.value = "Looks good, ship tests";
        input.dispatchEvent(new Event("input", { bubbles: true }));
        1
    `);
    await page.click({ selector: '[data-part="lineage-reply-bar"] button[type="submit"]' });
    await until(
        () =>
            inPage<boolean>(
                `return JSON.stringify(window.__actions.some((a) => a.url.endsWith("/api/c/${activeWtId}/submit") && a.body.text === "Looks good, ship tests"))`,
            ),
        "reply posted to c/:id/submit",
    );

    await page.click({
        selector: `[data-node-key="session:${activeWtId}"] [data-part="lineage-accept"]`,
    });
    await until(
        () =>
            inPage<boolean>(
                `return JSON.stringify(window.__actions.some((a) => a.url.endsWith("/api/c/${activeWtId}/worktree") && a.body.remove === true))`,
            ),
        "accept posted to c/:id/worktree",
    );

    await page.setViewport(VIEWPORTS.mobile);
    await page.click({
        selector: `[data-node-key="session:${activeWtId}"] [data-part="lineage-details-toggle"]`,
    });
    await until(
        () =>
            inPage<boolean>(
                `return JSON.stringify(document.querySelector('[data-node-key="session:${activeWtId}"] [data-part="lineage-drawer-accept"]') !== null)`,
            ),
        "mobile drawer shows Accept worktree",
    );
    const mobileOverflow = await inPage<boolean>(`
        const pop = document.querySelector('[data-part="lineage-popover"]');
        return JSON.stringify(pop.scrollWidth > pop.clientWidth + 1);
    `);

    assert.equal(mobileOverflow, false, "no horizontal overflow at 390px");
    const details = await inPage<string>(
        `return JSON.stringify(document.querySelector('[data-node-key="session:${activeWtId}"] [data-part="lineage-drawer"]').textContent)`,
    );

    assert.match(details, /Role\s*builder/);
    assert.match(details, /Memory\s*Off/);
    assert.match(details, /Profile\s*Scout/);
}

test(
    "unified delegated tree shows Quick/Session/Bot, env, branch, cost, read-only badge, expandable details, reply and accept",
    real,
    async () => {
        const rootId = Number(await newSession(ui.app));
        const activeWtId = 997_002;
        const releasedWtId = 997_003;

        await setupUnifiedTree(rootId, activeWtId, releasedWtId);

        const summary = await inPage<{
            edges: string[];
            faces: number;
            title: string;
            ctxActive: string;
            costActive: string;
            readOnly: string | null;
            releasedCanReply: boolean;
            releasedCanAccept: boolean;
            drawerAtRest: number;
        }>(`
            const edges = [...document.querySelectorAll('.lineage-tree .lineage-node-edge')].map((el) => el.textContent.trim());
            const activeRow = document.querySelector('[data-node-key="session:${activeWtId}"]');
            const relRow = document.querySelector('[data-node-key="session:${releasedWtId}"]');
            return JSON.stringify({
                edges,
                faces: document.querySelectorAll('.lineage-node .nadi-face[aria-label="Scout"]').length,
                title: activeRow.querySelector('.lineage-node-title').textContent.trim(),
                ctxActive: activeRow.querySelector('[data-part="lineage-node-context"]')?.textContent.replace(/\\s+/g, " ").trim() ?? "",
                costActive: activeRow.querySelector('[data-part="lineage-node-cost"]')?.textContent.trim() ?? "",
                readOnly: relRow.querySelector('[data-part="lineage-node-readonly"]')?.textContent.trim() ?? null,
                releasedCanReply: relRow.querySelector('[data-part="lineage-reply"]') !== null,
                releasedCanAccept: relRow.querySelector('[data-part="lineage-accept"]') !== null,
                drawerAtRest: document.querySelectorAll('[data-part="lineage-drawer"]').length,
            });
        `);

        assert.ok(summary.edges.includes("Quick · Scout"));
        assert.ok(summary.edges.includes("Session · Scout"));
        assert.equal(summary.faces, 2);
        assert.equal(summary.title, "Patch one");
        assert.ok(summary.edges.includes("Bot · Reviewer"));
        assert.match(summary.ctxActive, /Host.*⎇ feat\/unified-tree/);
        assert.equal(summary.costActive, "$0.42");
        assert.equal(summary.readOnly, "Read-only");
        assert.equal(summary.releasedCanReply, false);
        assert.equal(summary.releasedCanAccept, false);
        assert.equal(summary.drawerAtRest, 0);

        await verifyUnifiedInteractions(activeWtId);
    },
);
