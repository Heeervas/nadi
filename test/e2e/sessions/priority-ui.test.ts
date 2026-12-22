// The session list's Priority tab in a dedicated headless browser: sessions by what they ask of you, calls answered in
// their rows, failures dismissed, and sessions marked read.
import {
    type App,
    context,
    lastText,
    newSession,
    owner,
    scriptedModel,
    showSessions,
    until,
    work,
} from "../../helpers.ts";
import { real, uiFixture, MOUSE } from "../../ui.ts";
import assert from "node:assert/strict";
import { before, test } from "node:test";
import type { FauxResponseStep } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { BrowserPage } from "../../../src/server/browser/page.ts";
import type { ApprovalAnswer } from "../../../src/server/extension-runtime/host.ts";
import { DelegationsDoc } from "../../../src/server/nadi/bots/coordination/delegations.ts";
import { SessionsDoc } from "../../../src/server/storage/docs.ts";

const DESKTOP = { width: 1440, height: 900, scale: 1, mobile: false };

/** "fail now" ends the run in an error that is not a wait for a limit; the rest is echoed. */
const route: FauxResponseStep = (request) => {
    const { role, text } = lastText(request as never);

    return role === "user" && text.endsWith("fail now")
        ? fauxAssistantMessage([], {
              stopReason: "error",
              errorMessage: "Invalid request: unsupported parameter",
          })
        : fauxAssistantMessage([fauxText(`echo: ${text}`)]);
};

const ui = uiFixture({ model: scriptedModel(route), args: MOUSE });
const { inPage } = ui;
let app: App;
let page: BrowserPage;
let base = "";
let calls = 0;

before(async () => {
    await ui.ready;

    if (real.skip) {
        return;
    }

    ({ app, page, base } = ui);
    await page.setViewport(DESKTOP);
    await page.navigate(`${base}/`);
    await showSessions(page);
    await until(
        async () =>
            await inPage<boolean>(
                `return JSON.stringify(document.querySelector(".sidebar .session-tabs") !== null)`,
            ),
        "the session list",
        20_000,
    );
});

function ask(
    id: ConversationId,
    subject: string,
    createdAt: number,
    key = `priority-ui-${++calls}`,
): Promise<ApprovalAnswer> {
    return app.approvals.request(
        {
            id: key,
            conversationId: id,
            taskId: ++calls as never,
            callId: `call-${calls}`,
            tool: "bash",
            subject,
            reason: "Publishes to a package registry",
            createdAt,
        },
        context,
    );
}

const group = (name: string) => `.sidebar [data-group="${name}"]`;
const rowIn = (name: string, id: ConversationId) => `${group(name)} .session-row[data-id="${id}"]`;

const exists = (selector: string) =>
    inPage<boolean>(
        `return JSON.stringify(document.querySelector(${JSON.stringify(selector)}) !== null)`,
    );

const click = (selector: string) =>
    page.evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);

const text = (selector: string) =>
    inPage<string | null>(
        `return JSON.stringify(document.querySelector(${JSON.stringify(selector)})?.textContent.trim() ?? null)`,
    );

/** Two frames on: what the page drew for a change already made. */
const drawn = () =>
    page.evaluate(
        `await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))`,
    );
const present = (selector: string, what: string) => until(() => exists(selector), what);

const gone = (selector: string, what: string) => until(async () => !(await exists(selector)), what);

const idsIn = (name: string) =>
    inPage<number[]>(
        `return JSON.stringify([...document.querySelectorAll(${JSON.stringify(`${group(name)} .session-row`)})].map((row) => Number(row.dataset.id)))`,
    );

test(
    "a browser that kept no choice starts on Recent, with Priority first and Archived an icon",
    real,
    async () => {
        const tabs = await inPage<{ name: string; label: string | null; selected: boolean }[]>(`
            return JSON.stringify([...document.querySelectorAll(".sidebar .session-tabs [role=tab]")].map((tab) => ({
                name: tab.dataset.tab,
                label: tab.getAttribute("aria-label"),
                selected: tab.getAttribute("aria-selected") === "true",
            })));
        `);

        assert.deepEqual(
            tabs.map((tab) => tab.name),
            ["priority", "recent", "folders", "archived"],
        );
        assert.equal(tabs.find((tab) => tab.selected)?.name, "recent");
        assert.equal(tabs.find((tab) => tab.name === "archived")?.label, "Archived");
    },
);

async function submitAutomated(id: ConversationId, text: string, key: string): Promise<void> {
    await app.commands.submit(id, owner(app), { text, requestId: key }, "delegation");
    await until(() => !app.isBusy(id) && app.endedAt(id) !== undefined, `${key} finished`);
}

function rowSignals(id: ConversationId) {
    return inPage<{ bold: boolean; state: string | null; peek: boolean }>(`
        const { peekTiles } = await import("/shell/peeks.js");
        const row = document.querySelector('.sidebar .session-row[data-id="${id}"]');
        return JSON.stringify({
            bold: row?.classList.contains("unseen") ?? false,
            state: row?.dataset.state ?? null,
            peek: peekTiles().some((s) => s.id === ${id}),
        });
    `);
}

test(
    "delegations stay quiet when automated, surface unread on human reply or manual mark",
    real,
    async () => {
        const origin = await newSession(app);
        const [autoChild, humanChild, failChild] = await Promise.all([
            newSession(app),
            newSession(app),
            newSession(app),
        ]);
        const nested = `.sidebar .session-row[data-id="${origin}"] ~ .session-row[data-id="${autoChild}"] .session-branches`;

        const originFold = `.sidebar .session-row[data-id="${origin}"] [data-part="session-fold"]`;

        await app.harness.commit(async (tx) => {
            (await tx.doc(DelegationsDoc)).chats = Object.fromEntries(
                [autoChild, humanChild, failChild].map((id) => [
                    String(id),
                    { source: Number(origin) },
                ]),
            );
        }, context);
        await present(originFold, "origin shows folded pill for 3 idle delegations in Recent");
        assert.equal(await exists(nested), false, "idle delegations start folded in Recent");
        await click(originFold);
        await present(nested, "expanding origin reveals delegated rows in Recent");
        await click('.sidebar .session-tabs [data-tab="folders"]');
        await present(nested, "expanded origin keeps delegated rows under it in Folders");
        await click(originFold);
        await gone(nested, "refolding origin hides idle delegations in Folders");
        await click('.sidebar .session-tabs [data-tab="priority"]');

        await submitAutomated(autoChild, "auto brief", "delegation-1");
        await until(
            () =>
                inPage<boolean>(`
                    const { store } = await import("/sessions/stream/store.js");
                    return JSON.stringify(store.state.sessions.find((s) => s.id === ${autoChild})?.endedAt !== undefined);
                `),
            "automated delegation endedAt reached browser",
        );
        await drawn();
        assert.equal(await exists(group("ready")), false, "automated delegation makes no Ready");
        assert.deepEqual(await rowSignals(autoChild), { bold: false, state: "idle", peek: false });

        await app.commands.submit(humanChild, owner(app), { text: "follow up", requestId: "hu-1" });
        await app.commands.submit(origin, owner(app), { text: "plain chat", requestId: "pl-1" });
        await present(rowIn("ready", humanChild), "human-replied delegation enters Ready");
        await present(rowIn("ready", origin), "ordinary chat enters Ready");
        assert.deepEqual(await rowSignals(humanChild), { bold: true, state: "done", peek: true });

        await page.evaluate(`
            const { setUnread, openSheet } = await import("/sessions/stream/store.js");
            setUnread(${humanChild}, true);
            openSheet({ type: "session", id: ${humanChild} });
        `);
        await present(".sheet-list button", "touch session sheet");
        await page.evaluate(
            `[...document.querySelectorAll('.sheet-list button')].find((b) => b.textContent.includes("Mark read")).click()`,
        );
        await gone(rowIn("ready", humanChild), "touch Mark read clears both unread signals");

        await page.evaluate(
            `(await import("/sessions/stream/store.js")).setUnread(${autoChild}, true)`,
        );
        await present(rowIn("ready", autoChild), "manual unread delegation enters Ready");
        await click(`${group("ready")} [data-part="session-group-action"]`);
        await gone(group("ready"), "Mark all read clears origin and manual delegation");

        await submitAutomated(failChild, "fail now", "delegation-2");
        await present(rowIn("needs", failChild), "failed automated delegation enters Needs you");
        await click(`${rowIn("needs", failChild)} [data-part="session-dismiss"]`);
        await gone(rowIn("needs", failChild), "dismissed failed automated delegation");
    },
);

test("a routine's chat shows in Recent above the chat it handed work to", real, async () => {
    const origin = await newSession(app);
    const child = await newSession(app);
    const originRow = `.sidebar .session-row[data-id="${origin}"]`;

    await click('.sidebar .session-tabs [data-tab="recent"]');
    await app.harness.commit(async (tx) => {
        (await tx.doc(SessionsDoc)).items[String(origin)]!.routine = "tree-parent";
    }, context);
    await gone(originRow, "a routine's chat is listed in Routines");
    await app.harness.commit(async (tx) => {
        (await tx.doc(DelegationsDoc)).chats = { [String(child)]: { source: Number(origin) } };
    }, context);
    await present(
        `${originRow} [data-part="session-fold"]`,
        "routine chat shows folded child pill",
    );
    await click(`${originRow} [data-part="session-fold"]`);
    await present(
        `${originRow} ~ .session-row[data-id="${child}"] .session-branches`,
        "expanding routine chat shows the chat it handed work to under it",
    );
});

async function seedPendingReview(
    source: ConversationId,
    target: ConversationId,
    ids: string[],
): Promise<void> {
    await app.harness.commit(async (tx) => {
        const doc = await tx.doc(DelegationsDoc);

        doc.chats = { ...(doc.chats ?? {}), [String(target)]: { source: Number(source) } };

        for (const id of ids) {
            doc.items[id] = {
                source,
                route: { target, bot: "builder", name: "Builder", cwd: work, place: "host" },
                owner: owner(app).id,
                input: "review-input" as never,
                tool: "review-task" as never,
                watch: "review-watch" as never,
                brief: "Check the draft",
                deadline: Date.now(),
                outcome: "Needs review",
            };
        }
    }, context);
}

test(
    "Result in chat: integrated in Lineage and sidebar child/fold, persisted on server",
    real,
    async () => {
        const origin = await newSession(app);
        const target = await newSession(app);
        const originRow = `.sidebar .session-row[data-id="${origin}"]`;
        const targetRow = `.sidebar .session-row[data-id="${target}"]`;
        const childBadge = `${targetRow} [data-part="session-result-badge"]`;
        const foldBadge = `${originRow} [data-part="session-fold-result"]`;
        const stripBadge = '[data-part="lineage-result-badge"]';
        const opened = (id: ConversationId) =>
            until(
                () => inPage<boolean>(`return JSON.stringify(location.pathname === "/s/${id}")`),
                `chat ${id} is open`,
            );

        await app.commands.updateSession(target, owner(app), { title: "Check the draft" });
        await click('.sidebar .session-tabs [data-tab="recent"]');
        await present(`${originRow} > .session`, "the origin");
        await click(`${originRow} > .session`);
        await opened(origin);
        await seedPendingReview(origin, target, ["review-one", "review-two"]);

        await present(childBadge, "result badge on delegated child row");
        await present(stripBadge, "result badge in Lineage strip");
        assert.equal(await exists('[data-part="delegation-review"]'), false);
        assert.equal(await text(childBadge), "Result in chat");
        assert.equal(await text(stripBadge), "1 result in chat");

        const otherOrigin = await newSession(app);

        await present(`.sidebar .session-row[data-id="${otherOrigin}"] > .session`, "other");
        await click(`.sidebar .session-row[data-id="${otherOrigin}"] > .session`);
        await opened(otherOrigin);
        await click(`${originRow} [data-part="session-fold"]`);
        await present(foldBadge, "inline pill on folded parent");
        assert.equal(await text(foldBadge), "1 result");
        await click(`${originRow} [data-part="session-fold"]`);
        await gone(foldBadge, "unfolded parent hides fold pill");
        await click(`${targetRow} > .session`);
        await opened(target);
        await gone(childBadge, "opening target clears sidebar badge");

        const other = await newSession(app);

        await app.commands.updateSession(other, owner(app), { title: "Second draft" });
        await click(`${originRow} > .session`);
        await opened(origin);
        await seedPendingReview(origin, other, ["review-three"]);
        await present(stripBadge, "new result in Lineage strip");
        await click('[data-part="lineage-strip"]');
        await present('[data-part="lineage-row-result"]', "badge inside Lineage popover");
        await click('[data-part="lineage-result-dismiss"]');
        await gone(stripBadge, "dismissed from Lineage");
        await present('[data-part="lineage-review-toast"]', "undo toast appears");
        await click('[data-part="lineage-review-undo"]');
        await present(stripBadge, "undo restores result badge");

        const doc = await app.harness.snapshot(DelegationsDoc, context);

        assert.ok(doc!.items["review-one"]!.reviewSeenAt !== undefined);
        assert.ok(doc!.items["review-two"]!.reviewSeenAt !== undefined);
        assert.equal(doc!.items["review-three"]!.reviewSeenAt, undefined);
    },
);

test("Priority's Quiet is a tree; a child that needs you leaves it", real, async () => {
    const origin = await newSession(app);
    const children = [await newSession(app), await newSession(app)];
    const nested = (id: ConversationId) =>
        `${rowIn("quiet", origin)} ~ .session-row[data-id="${id}"] .session-branches`;

    await app.harness.commit(async (tx) => {
        (await tx.doc(DelegationsDoc)).chats = Object.fromEntries(
            children.map((id) => [String(id), { source: Number(origin) }]),
        );
    }, context);
    await click('.sidebar .session-tabs [data-tab="priority"]');
    await present(group("quiet"), "Quiet");

    if (await exists(`${group("quiet")}.closed`)) {
        await click(`${group("quiet")} [data-part="session-group-head"]`);
    }

    await present(nested(children[0]!), "a quiet child under its origin");
    await present(nested(children[1]!), "the other quiet child");
    const answer = ask(children[0]!, "npm publish", 9_000);

    await present(rowIn("needs", children[0]!), "the child that asks, in Needs you");
    await gone(nested(children[0]!), "it left the tree");
    assert.ok(await exists(nested(children[1]!)));
    await click(`${rowIn("needs", children[0]!)} [data-review]`);
    await click(`${rowIn("needs", children[0]!)} [data-part="session-deny"]`);
    await answer;
    await click(`${group("quiet")} [data-part="session-group-head"]`);
    await present(`${group("quiet")}.closed`, "Quiet folded again, as the next test expects");
});

test("the lineage bar shows a chat handed work twice once", real, async () => {
    const origin = await newSession(app);
    const target = await newSession(app);
    const pop = '[data-part="lineage-popover"]';

    await app.harness.commit(async (tx) => {
        const data = await tx.doc(DelegationsDoc);

        data.chats = { [String(target)]: { source: Number(origin) } };

        for (const id of ["again-one", "again-two"]) {
            data.items[id] = {
                source: origin,
                route: { target, bot: "builder", name: "Builder", cwd: work, place: "host" },
                owner: owner(app).id,
                input: `${id}-input` as never,
                tool: `${id}-task` as never,
                watch: `${id}-watch` as never,
                brief: "Again",
                deadline: Date.now(),
                outcome: "Completed",
            };
        }
    }, context);
    await page.evaluate(`(await import("/sessions/stream/store.js")).navigate(${origin})`);
    await present('[data-part="lineage-strip"]', "the lineage strip");
    await click('[data-part="lineage-strip"]');
    await present(`${pop} [data-session-id="${target}"]`, "the chat handed work");
    assert.equal(
        await inPage<number>(
            `return JSON.stringify(document.querySelectorAll('${pop} [data-session-id="${target}"]').length)`,
        ),
        1,
    );
    assert.equal(
        await exists(`${pop} .lineage-node-reused`),
        false,
        "no reused tag on the one node",
    );
});

test("calls wait in Needs you, oldest first, and are answered in their rows", real, async () => {
    const short = await newSession(app);
    const long = await newSession(app);
    const quiet = await newSession(app);
    const shortAnswer = ask(short, "npm publish --tag beta", 1_000);
    const longAnswer = ask(long, `echo ${"a very long command ".repeat(10)}`, 2_000);

    await until(async () => (await text(".sidebar .rail-count.attn")) === "2", "the rail's count");
    await click('.sidebar .session-tabs [data-tab="priority"]');
    await present(group("needs"), "Needs you");
    assert.deepEqual(await idsIn("needs"), [Number(short), Number(long)]);
    assert.equal(await text('.sidebar [data-tab="priority"] .tab-count'), "2");
    assert.equal(
        await inPage<string>(
            `return JSON.stringify(document.querySelector(${JSON.stringify(group("quiet"))}).classList.contains("closed") ? "folded" : "open")`,
        ),
        "folded",
        "Quiet starts folded",
    );
    assert.ok(await exists(rowIn("quiet", quiet)));

    await click(`${rowIn("needs", short)} [data-review]`);
    await present(`${rowIn("needs", short)} .need-ask`, "the call");
    assert.match(
        (await text(`${rowIn("needs", short)} .need-command`)) ?? "",
        /npm publish --tag beta/,
    );
    assert.ok(await exists(`${rowIn("needs", short)} [data-part="session-allow"]`));
    await click(`${rowIn("needs", short)} [data-part="session-allow"]`);
    assert.deepEqual(await shortAnswer, { allow: true, by: owner(app).name });

    await present(`${rowIn("needs", long)} .need-ask`, "the next call");
    assert.equal(await exists(`${rowIn("needs", long)} [data-part="session-allow"]`), false);
    assert.ok(await exists(`${rowIn("needs", long)} [data-part="session-ask-open"]`));
    await until(
        () =>
            inPage<boolean>(
                `return JSON.stringify(document.activeElement?.dataset.review === ${JSON.stringify(String(long))})`,
            ),
        "the focus on its Review",
    );
    await click(`${rowIn("needs", long)} [data-part="session-deny"]`);
    assert.equal((await longAnswer).allow, false);

    await present(".sidebar .priority-clear", "the empty line");
    assert.equal(await text(".sidebar .priority-clear"), "Nothing needs you");
    await gone(".sidebar .rail-count.attn", "the rail's count");
});

test(
    "a bot's call shows in Needs you, says which bot asks, and is answered there",
    real,
    async () => {
        const { id, bot } = await app.bots.create(owner(app), {
            name: "Builder",
            kind: "host",
            folder: work,
        });
        // A host bot's write, as Om's approvals ask it (`noid:` ids are the bot's).
        const answer = ask(id, "npm run build", 5_000, `noid:priority-ui-${++calls}`);

        await click('.sidebar .session-tabs [data-tab="priority"]');
        await present(`${rowIn("needs", id)} [data-review]`, "the bot's row in Needs you");
        await click(`${rowIn("needs", id)} [data-review]`);
        await present(`${rowIn("needs", id)} .need-ask`, "the call");
        assert.match(
            (await text(`${rowIn("needs", id)} [data-part="session-ask-reason"]`)) ?? "",
            new RegExp(`^${bot.name} asks`),
        );
        await click(`${rowIn("needs", id)} [data-part="session-allow"]`);
        assert.deepEqual(await answer, { allow: true, by: owner(app).name });
        // A bot that needs nothing is in the Bots list, not here.
        await gone(rowIn("needs", id), "the bot's row, gone from Priority");
    },
);

test("a failed run is dismissed from its row, and goes quiet", real, async () => {
    const id = await newSession(app);

    await app.commands.submit(id, owner(app), { text: "fail now", requestId: "priority-fail" });
    await present(
        `${rowIn("needs", id)} [data-part="session-dismiss"]`,
        "the failure in Needs you",
    );
    assert.match(
        await inPage<string>(
            `return JSON.stringify(document.querySelector(${JSON.stringify(`${rowIn("needs", id)} [data-part="session-dismiss"]`)}).title)`,
        ),
        /^Dismiss: Run failed: Invalid request/,
    );
    await click(`${rowIn("needs", id)} [data-part="session-dismiss"]`);
    await gone(rowIn("needs", id), "the row, out of Needs you");
    assert.ok(await exists(rowIn("quiet", id)), "it is quiet");
});

test(
    "the open session stays in its group while it is read, and moves when another opens",
    real,
    async () => {
        const mine = await newSession(app);
        const other = await newSession(app);

        await page.evaluate(`
            const { setUnread } = await import("/sessions/stream/store.js");

            setUnread(${Number(mine)}, true);
        `);
        await present(rowIn("ready", mine), "the session to read");
        await click(`${rowIn("ready", mine)} > .session`);
        await until(
            async () =>
                (await inPage<string>(`return JSON.stringify(location.pathname)`)) === `/s/${mine}`,
            "the session open",
        );
        // Opening it read it: the page has dropped its mark, which would move the row were it not held.
        await until(
            () =>
                inPage<boolean>(
                    `return JSON.stringify(!(await import("/sessions/stream/store.js")).isUnread(${Number(mine)}))`,
                ),
            "its mark dropped",
        );
        await drawn();
        assert.ok(await exists(rowIn("ready", mine)), "still in Ready to read while open");
        await page.evaluate(`
            const { navigate } = await import("/sessions/stream/store.js");

            navigate(${Number(other)});
        `);
        await present(rowIn("quiet", mine), "Quiet, once another is open");
        assert.equal(await exists(rowIn("ready", mine)), false);
    },
);

test("a row answers only the call it shows, not one that took its place", real, async () => {
    const id = await newSession(app);
    const answer = ask(id, "npm publish --tag next", 3_000);
    const allow = `${rowIn("needs", id)} [data-part="session-allow"]`;

    await click('.sidebar .session-tabs [data-tab="priority"]');
    await present(`${rowIn("needs", id)} [data-review]`, "its Review");
    await click(`${rowIn("needs", id)} [data-review]`);
    await present(allow, "its Allow");
    // The list hears of another call in its place before the row draws again: the tap answers neither.
    await page.evaluate(`
        const { store } = await import("/sessions/stream/store.js");
        const button = document.querySelector(${JSON.stringify(allow)});

        store.set((state) => ({
            sessions: state.sessions.map((session) =>
                session.id === ${Number(id)}
                    ? { ...session, approval: { ...session.approval, id: "priority-ui-in-its-place" } }
                    : session,
            ),
        }));
        button.click();
    `);
    await until(
        () =>
            inPage<boolean>(`
                const { store } = await import("/sessions/stream/store.js");

                return JSON.stringify(store.state.notices.some((each) => /answered elsewhere/.test(each.message)));
            `),
        "the notice that it was not answered",
    );

    const waiting = app.approvals.all().find((each) => each.conversationId === id);

    assert.ok(waiting, "the call it showed still waits");
    app.approvals.answer(waiting.id, { allow: false, by: "test" });
    assert.equal((await answer).allow, false);
});

test("Undo after Mark all read leaves a session read since as it is", real, async () => {
    const first = await newSession(app);
    const second = await newSession(app);

    await click('.sidebar .session-tabs [data-tab="priority"]');
    await page.evaluate(`
        const { setUnread } = await import("/sessions/stream/store.js");

        setUnread(${Number(first)}, true);
        setUnread(${Number(second)}, true);
    `);
    await present(rowIn("ready", first), "the first to read");
    await present(rowIn("ready", second), "the second to read");
    await click(`${group("ready")} [data-part="session-group-action"]`);
    await gone(rowIn("ready", first), "the first, read");
    await gone(rowIn("ready", second), "the second, read");
    // The second is looked at again later (in another tab, say): Undo must not make it unread.
    await new Promise((resolve) => setTimeout(resolve, 20));
    await page.evaluate(`
        const { markSeen } = await import("/sessions/list/seen.js");
        const { store } = await import("/sessions/stream/store.js");

        markSeen(${Number(second)});
        store.state.notices.findLast((each) => /^Marked \\d+ read/.test(each.message)).action();
    `);
    await present(rowIn("ready", first), "the first, to read again");
    await drawn();
    assert.equal(await exists(rowIn("ready", second)), false, "the second stays read");
});

test(
    "eval approvals summarize frozen inputs and keep their exact JSON available",
    real,
    async () => {
        const id = await newSession(app);
        const json = JSON.stringify(
            {
                name: "compare-answers",
                subject: "Compare answer styles",
                base: { model: "faux/faux-1", thinking: "off", mcp: ["sample/read"] },
                arms: [
                    { name: "control", overrides: {}, baseline: true },
                    { name: "variant", overrides: { thinking: "medium" } },
                ],
                cases: [
                    {
                        name: "explain",
                        task: "Explain the sample",
                        start: { files: ["sample.md"] },
                    },
                ],
                trials: 2,
                concurrency: 2,
                network: "deny",
            },
            null,
            2,
        );
        const pending = app.approvals.request(
            {
                id: "eval-approval-ui",
                conversationId: id,
                taskId: ++calls as never,
                callId: "eval-call",
                tool: "eval_run",
                ownerOnly: true,
                subject: `Run eval "compare-answers"\n${json}`,
                reason: "Run a frozen eval preview.",
                createdAt: Date.now(),
            },
            context,
        );

        await page.navigate(`${base}/s/${id}`);
        await present(".approval", "eval approval");
        const visible = await inPage<string>(
            'return JSON.stringify(document.querySelector(".approval").innerText)',
        );

        assert.match(visible, /Task · explain\s+Explain the sample/);
        assert.match(visible, /faux\/faux-1 \(inherited\)[\s\S]*medium \(explicit\)/);
        assert.match(visible, /Runs: 2 \(2 arms × 1 case\)/);
        assert.match(visible, /Concurrency: 2 · Network: deny/);
        assert.match(visible, /MCP: sample\/read[\s\S]*Starting files: sample\.md/);
        assert.equal(await exists(".approval details[open]"), false);
        assert.equal(await text(".approval summary"), "View exact JSON");
        await click(".approval summary");
        assert.equal(await text(".approval details[open] pre"), json);
        await click(".approval button.deny");
        assert.equal((await pending).allow, false);
    },
);

test("an open session that gets a call and has it answered leaves Needs you", real, async () => {
    const id = await newSession(app);

    await click('.sidebar .session-tabs [data-tab="priority"]');
    await app.commands.submit(id, owner(app), { text: "fail now", requestId: "priority-held" });
    await present(`${rowIn("needs", id)} [data-part="session-dismiss"]`, "the failure");
    await page.evaluate(`
        const { navigate } = await import("/sessions/stream/store.js");

        navigate(${Number(id)});
    `);
    await until(
        () =>
            inPage<boolean>(
                `return JSON.stringify((await import("/sessions/stream/store.js")).store.state.conversationId === ${Number(id)})`,
            ),
        "the session open",
    );
    await drawn();
    assert.ok(await exists(rowIn("needs", id)), "still in Needs you while open");

    const answer = ask(id, "npm run build", 4_000);

    await present(`${rowIn("needs", id)} [data-review]`, "its Review");

    const waiting = app.approvals.all().find((each) => each.conversationId === id);

    assert.ok(waiting);
    app.approvals.answer(waiting.id, { allow: false, by: "test" });
    await answer;
    await gone(rowIn("needs", id), "the row, out of Needs you");
});

test(
    "a session whose linked sessions work is in Working, and its square says so (pi-pocket 71416647)",
    real,
    async () => {
        const lead = await newSession(app);
        const member = await newSession(app);
        const deeper = await newSession(app);

        await click('.sidebar .session-tabs [data-tab="priority"]');
        await present(`.sidebar .session-row[data-id="${lead}"]`, "the lead's row");
        // The list as the server sends it while a teammate two links down works: the lead waits for their reports.
        await page.evaluate(`
        const { store } = await import("/sessions/stream/store.js");

        store.set((state) => ({
            sessions: state.sessions.map((session) =>
                session.id === ${Number(member)}
                    ? { ...session, linkedFrom: { id: ${Number(lead)} } }
                    : session.id === ${Number(deeper)}
                      ? { ...session, linkedFrom: { id: ${Number(member)} }, busy: true }
                      : session,
            ),
        }));
    `);
        await present(rowIn("working", lead), "the lead in Working");
        assert.equal(
            await inPage<string | null>(
                `return JSON.stringify(document.querySelector('${rowIn("working", lead)} [data-part="session-mark"]')?.getAttribute("aria-label") ?? null)`,
            ),
            "Its linked sessions are working",
        );
        assert.ok(await exists(rowIn("working", member)), "the one between too");
    },
);
