// Session-row actions in a dedicated headless browser, with isolated app data and a scripted model.
import { type App, newSession, owner, root, showSessions, until } from "../../helpers.ts";
import { real, uiFixture, MOUSE } from "../../ui.ts";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { before, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { BrowserPage } from "../../../src/server/browser/page.ts";
import { VIEWPORTS } from "../../../src/server/browser/viewport.ts";
import { SessionsDoc } from "../../../src/server/storage/docs.ts";

const DESKTOP = { width: 1440, height: 900, scale: 1, mobile: false };

const ui = uiFixture({ args: MOUSE });
const { inPage } = ui;
let app: App;
let page: BrowserPage;
let base = "";
let active: ConversationId;
let folderSessions: ConversationId[];
const longFolder = "a-directory-with-a-name-long-enough-to-ellipsis-in-the-session-sidebar";

let list = ".sidebar";
const row = (id: ConversationId) => `${list} .session-row[data-id="${id}"]`;
const headerCount = () =>
    inPage<string>(
        `return JSON.stringify(document.querySelector('[data-part="session-list-title"] .sessions-count')?.textContent?.trim() ?? "")`,
    );
const hasNode = (s: string) =>
    inPage<boolean>(`return JSON.stringify(document.querySelector(${JSON.stringify(s)}) !== null)`);

/** A tab's name is its words, or its label where it is an icon (Archived), and without Priority's count. */
const nameOf = `
    const nameOf = (tab) => tab.getAttribute("data-tab") === "archived" ? "Archived" : tab.firstChild.textContent.trim();
`;

async function selectTab(name: "Priority" | "Recent" | "Folders" | "Archived"): Promise<void> {
    const index = await inPage<number>(`
        ${nameOf}
        const tabs = [...document.querySelectorAll(${JSON.stringify(`${list} .session-tabs [role="tab"]`)})];
        return JSON.stringify(tabs.findIndex((tab) => nameOf(tab) === ${JSON.stringify(name)}));
    `);

    assert.ok(index >= 0, `${name} tab exists in the current list`);
    await page.click({ selector: `${list} .session-tabs [role="tab"]:nth-of-type(${index + 1})` });
    await until(
        async () =>
            await inPage<boolean>(`
                ${nameOf}
                const tab = document.querySelector(${JSON.stringify(`${list} .session-tabs [aria-selected="true"]`)});
                return JSON.stringify(tab !== null && nameOf(tab) === ${JSON.stringify(name)});
            `),
        `${name} tab selected`,
    );
}

async function fresh(mobile = false): Promise<void> {
    list = mobile ? ".home-list" : ".sidebar";
    await page.setViewport(mobile ? VIEWPORTS.mobile : DESKTOP);
    await page.navigate(`${base}/`);
    await showSessions(page);
    await until(
        async () =>
            await inPage<boolean>(
                `return JSON.stringify(document.querySelector(${JSON.stringify(row(active))}) !== null)`,
            ),
        "the session list",
        20_000,
    );
    await selectTab("Recent");
    await page.hover({ x: 1, y: 1 });
    // Touch is what the rows' code tells apart. Chromium 141 forgets the launch flag's mouse once a page's touch
    // emulation is set, as every page's is, so the desktop can say (hover: none) too: only touch is (pointer: coarse).
    assert.equal(
        await inPage<boolean>(`return JSON.stringify(matchMedia("(pointer: coarse)").matches)`),
        mobile,
        "a mouse on the desktop, touch on the phone",
    );
}

before(async () => {
    await ui.ready;

    if (real.skip) {
        return;
    }

    ({ app, page, base } = ui);
    active = await newSession(app);
    const cwd = join(root, longFolder);

    mkdirSync(cwd);
    folderSessions = [await newSession(app, cwd)];
});

type Touched = {
    sheet: string | null;
    path: string;
    layers: number;
    pinned: number[];
};

const touched = () =>
    inPage<Touched>(`
        const { store } = await import("/sessions/stream/store.js");

        return JSON.stringify({
            sheet: store.state.sheet?.type ?? null,
            path: location.pathname,
            layers: history.state?.pocket?.layers ?? 0,
            pinned: store.state.pinned,
        });
    `);

/** Wait until what a finger left is as `expected` says, in the fields it names. */
async function settled(expected: Partial<Touched>, what: string): Promise<Touched> {
    let last: Touched | undefined;

    try {
        await until(async () => {
            last = await touched();

            return Object.entries(expected).every(([key, value]) =>
                Array.isArray(value)
                    ? JSON.stringify(last![key as keyof Touched]) === JSON.stringify(value)
                    : last![key as keyof Touched] === value,
            );
        }, what);
    } catch {
        assert.fail(`${what}: ${JSON.stringify(last)}`);
    }

    return last!;
}

/**
 * A finger on a row: down, held `ms` (moving `dy` on the way), and lifted, with the click a lift makes where it lifts,
 * on whatever is there by then.
 */
const finger = (id: ConversationId, { ms, dy = 0 }: { ms: number; dy?: number }) =>
    inPage(`
        const button = document.querySelector(${JSON.stringify(`${row(id)} > .session`)});
        const box = button.getBoundingClientRect();
        const x = box.x + box.width / 2;
        const y = box.y + box.height / 2;
        const fire = (type, at = y) =>
            button.dispatchEvent(
                new PointerEvent(type, {
                    bubbles: true,
                    cancelable: true,
                    pointerId: 7,
                    pointerType: "touch",
                    isPrimary: true,
                    button: type === "pointermove" ? -1 : 0,
                    clientX: x,
                    clientY: at,
                }),
            );
        const wait = (time) => new Promise((resolve) => setTimeout(resolve, time));

        fire("pointerdown");
        await wait(Math.min(250, ${ms} / 2));

        if (${dy} !== 0) {
            fire("pointermove", y + ${dy});
        }

        await wait(${ms} - Math.min(250, ${ms} / 2));
        fire("pointerup", y + ${dy});
        for (const type of ["mousedown", "mouseup", "click"]) {
            document
                .elementFromPoint(x, y + ${dy})
                .dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, detail: 1, clientX: x, clientY: y + ${dy} }));
        }

        return JSON.stringify({ });
    `);

/** A finger held this long (ms) has outlasted the row's press (`PRESS_MS`, 450 in `web/sessions/list/sessions.js`). */
const HELD = 520;

/** Two frames on: what the page drew for a change already made. */
const drawn = () =>
    page.evaluate(
        `await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))`,
    );

/** Tap one of the open sheet's items by its label. */
async function choose(label: string): Promise<void> {
    await page.evaluate(`
        [...document.querySelectorAll(".sheet-host:not(.leaving) .list-item")]
            .find((each) => each.firstElementChild.textContent.trim() === ${JSON.stringify(label)})
            .click();
    `);
}

test(
    "touch screens: a finger held on a row opens its actions, a tap still opens it, and a scroll is not a press",
    real,
    async () => {
        await fresh(true);
        assert.equal(
            await inPage<string>(
                `return JSON.stringify(getComputedStyle(document.querySelector(${JSON.stringify(`${row(active)} .session-actions`)})).display)`,
            ),
            "none",
            "touch screens hide inline session actions and use long-press instead",
        );

        // The lift's mousedown must not close the sheet before its click is caught.
        await finger(active, { ms: HELD });
        await settled(
            {
                sheet: "session",
                path: "/",
            },
            "the row's actions, open",
        );
        await drawn();
        await settled({ sheet: "session", path: "/", layers: 1 }, "still open after the lift");
        await choose("Pin to the top");
        await settled({ sheet: null, pinned: [Number(active)] }, "pinned, and the sheet closed");
        await finger(active, { ms: HELD });
        await settled({ sheet: "session" }, "the pinned row offers Unpin");
        await choose("Unpin from the top");
        await settled({ sheet: null, pinned: [] }, "unpinned");

        // A finger that moves is scrolling or dragging: no press, no actions.
        await finger(active, { ms: HELD, dy: 30 });
        await drawn();
        await settled({ sheet: null, path: "/" }, "no actions after a scroll");

        // Long-press sheet offers Rename (generalized by sheet.id) and does not label Pin "this browser".
        await finger(active, { ms: HELD });
        await settled({ sheet: "session" }, "actions open for rename");
        assert.equal(
            await inPage<boolean>(`
                const pin = [...document.querySelectorAll(".sheet-host:not(.leaving) .list-item")]
                    .find((each) => each.firstElementChild.textContent.trim() === "Pin to the top");
                return JSON.stringify(pin.textContent.includes("this browser"));
            `),
            false,
            "Pin is server-synced, not browser-local",
        );
        await choose("Rename");
        await settled({ sheet: "rename" }, "rename sheet opened from long-press");
        await page.evaluate(`
            const input = document.querySelector(".sheet-host:not(.leaving) input");
            input.value = "Renamed from sheet";
            input.dispatchEvent(new Event("input", { bubbles: true }));
        `);
        await drawn();
        await page.evaluate(
            `document.querySelector(".sheet-host:not(.leaving) .button.primary").click();`,
        );
        await settled({ sheet: null }, "rename submitted");
        await until(
            async () =>
                await inPage<boolean>(
                    `return JSON.stringify(document.querySelector(${JSON.stringify(`${row(active)} .session-title`)})?.textContent.trim() === "Renamed from sheet")`,
                ),
            "renamed title shown in list",
        );

        // A quick tap opens the session, as it always has.
        await finger(active, { ms: 80 });
        await settled({ sheet: null, path: `/s/${active}` }, "the session, opened by a tap");
    },
);

/**
 * A finger held on a row, and what the page there lets be selected meanwhile: the actions sheet rises under the
 * finger, and its own text is what Android's long press would otherwise take. Back is the sheet text's `user-select`
 * and whether its `selectstart` is stopped, while the finger is held and again after the lift.
 */
const heldSelection = (id: ConversationId) =>
    inPage<{ held: string; stopped: boolean; after: string; free: boolean }>(`
        const button = document.querySelector(${JSON.stringify(`${row(id)} > .session`)});
        const box = button.getBoundingClientRect();
        const at = {
            pointerId: 7,
            pointerType: "touch",
            isPrimary: true,
            button: 0,
            clientX: box.x + box.width / 2,
            clientY: box.y + box.height / 2,
        };
        const fire = (type) =>
            button.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, ...at }));
        const wait = (time) => new Promise((resolve) => setTimeout(resolve, time));
        // A selection starting on the sheet's own text, the way Android's long press makes one: true when stopped.
        const start = (word) => {
            const each = new Event("selectstart", { bubbles: true, cancelable: true });
            word.dispatchEvent(each);
            return each.defaultPrevented;
        };

        const until = async (done) => {
            for (let tries = 0; tries < 300 && !done(); tries++) {
                await wait(10);
            }
        };
        const heading = () => document.querySelector(".sheet-host:not(.leaving) .sheet-head h2");

        fire("pointerdown");
        await until(heading);
        const word = heading();
        const held = { held: getComputedStyle(word).userSelect, stopped: start(word) };
        fire("pointerup");
        await until(() => getComputedStyle(word).userSelect !== "none");
        return JSON.stringify({ ...held, after: getComputedStyle(word).userSelect, free: !start(word) });
    `);

test(
    "a finger held on a row selects nothing, and the lift gives selection back",
    real,
    async () => {
        await fresh(true);
        assert.equal(
            await inPage<string>(
                `return JSON.stringify(getComputedStyle(document.querySelector(${JSON.stringify(`${row(active)} .session-actions`)})).display)`,
            ),
            "none",
            "touch screens hide inline session actions and use long-press instead",
        );

        const { held, stopped, after, free } = await heldSelection(active);

        assert.equal(held, "none", "the held finger leaves the page nothing to select");
        assert.equal(stopped, true, "and stops a selection the sheet's own text would start");
        assert.notEqual(after, "none", "the lift does not leave the page unselectable");
        assert.equal(free, true, "the sheet's text is selectable again");
    },
);

/** What this browser marked unread, and which rows show it. */
const marks = () =>
    inPage<{ stored: number[]; dots: number[] }>(`
        const rows = [...document.querySelectorAll(${JSON.stringify(`${list} .session-row`)})];

        return JSON.stringify({
            stored: JSON.parse(localStorage.getItem("nadi.unread") ?? "[]"),
            dots: rows.filter((each) => each.querySelector(".unread-dot")).map((each) => Number(each.dataset.id)),
        });
    `);

async function marked(ids: ConversationId[], what: string): Promise<void> {
    const want = JSON.stringify({
        stored: ids.map(Number),
        dots: ids.map(Number),
    });
    let last = "";

    try {
        await until(async () => (last = JSON.stringify(await marks())) === want, what);
    } catch {
        assert.fail(`${what}: ${last}`);
    }
}

test("a session marked unread shows it until it is opened", real, async () => {
    const [one] = folderSessions as [ConversationId];
    const click = (selector: string) =>
        page.evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);

    await fresh();
    assert.deepEqual(
        await inPage<{ position: string; restDisplay: string }>(`(() => {
            const el = document.querySelector(${JSON.stringify(`${row(one)} .session-actions`)});
            const s = getComputedStyle(el);
            return JSON.stringify({ position: s.position, restDisplay: s.display });
        })()`),
        { position: "static", restDisplay: "none" },
        "session row actions sit in-flow and stay hidden at rest on desktop",
    );
    await page.hover({ selector: row(one) });
    await until(
        async () =>
            (await inPage<string>(
                `return JSON.stringify(getComputedStyle(document.querySelector(${JSON.stringify(`${row(one)} .session-actions`)})).display)`,
            )) !== "none",
        "session actions reveal on desktop hover",
    );
    await page.hover({ x: 1, y: 1 });
    await click(`${row(one)} [aria-label="Mark unread"]`);
    await marked([one], "marked: stored, a dot, and a bold title");
    await click(`${row(one)} [aria-label="Mark read"]`);
    await marked([], "read again from the row");

    // A tap on the row opens it.
    await click(`${row(one)} [aria-label="Mark unread"]`);
    await marked([one], "marked again");
    await click(`${row(one)} > .session`);
    await until(async () => (await touched()).path === `/s/${one}`, "opened");
    await marked([], "opening it read it");
});

test(
    "a fold hides linked sessions at once, from the list and the numbers, but never above the open one",
    real,
    async () => {
        const parent = await newSession(app);
        const kids = [await newSession(app), await newSession(app)];

        // Started by the parent, as a linked session is (`team`).
        await app.harness.commit(async (tx) => {
            const sessions = (await tx.doc(SessionsDoc)).items;

            for (const kid of kids) {
                sessions[String(kid)]!.linkedFrom = { id: Number(parent) };
            }
        }, BACKGROUND_CONTEXT);

        const shown = async () =>
            await inPage<{
                kids: number;
                expanded: string | null;
                numbered: number;
                rows: number;
            }>(`
            const fold = document.querySelector(${JSON.stringify(`${row(parent)} .session-fold`)});
            return JSON.stringify({
                kids: ${JSON.stringify(kids.map((kid) => row(kid)))}.filter((each) => document.querySelector(each)).length,
                expanded: fold?.getAttribute("aria-expanded") ?? null,
                numbered: document.querySelectorAll(${JSON.stringify(`${list} .session-num`)}).length,
                rows: document.querySelectorAll(${JSON.stringify(`${list} .session-row`)}).length,
            });
        `);
        const click = (selector: string) =>
            page.evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);

        await fresh();
        await until(
            async () => (await shown()).expanded === "false" && (await shown()).kids === 0,
            "linked sessions start folded by default under their parent",
        );
        const initial = await shown();

        assert.equal(
            initial.numbered,
            Math.min(9, initial.rows),
            "default-folded linked sessions do not consume workspace numbers",
        );

        // Hovering a linked parent reveals actions inline on row 1 without wrapping to a second line.
        const restHeight = await inPage<number>(
            `return JSON.stringify(Math.round(document.querySelector(${JSON.stringify(row(parent))}).getBoundingClientRect().height))`,
        );

        await page.hover({ selector: row(parent) });
        await until(
            async () =>
                (await inPage<string>(
                    `return JSON.stringify(getComputedStyle(document.querySelector(${JSON.stringify(`${row(parent)} .session-actions`)})).display)`,
                )) !== "none",
            "linked parent actions visible on hover",
        );
        const hoverHeight = await inPage<number>(
            `return JSON.stringify(Math.round(document.querySelector(${JSON.stringify(row(parent))}).getBoundingClientRect().height))`,
        );

        assert.equal(hoverHeight, restHeight, "linked parent row stays single-line on hover");
        await page.hover({ x: 1, y: 1 });

        // Unfolding reveals them in the list and numbers; refolding hides them again.
        await click(`${row(parent)} .session-fold`);
        await until(async () => (await shown()).kids === 2, "unfolding shows them");
        const expanded = await shown();

        assert.equal(expanded.expanded, "true");
        assert.equal(
            expanded.numbered,
            Math.min(9, expanded.rows),
            "the numbers follow the rows that show",
        );
        await click(`${row(parent)} .session-fold`);
        await until(async () => (await shown()).kids === 0, "refolding hides them again");

        // Open one of them: its parent's fold opens, and its button is off.
        await page.navigate(`${base}/s/${kids[0]}`);
        await until(async () => (await shown()).kids === 2, "the open session's family shows");
        assert.equal(
            await inPage<boolean>(
                `return JSON.stringify(document.querySelector(${JSON.stringify(`${row(parent)} .session-fold`)}).disabled)`,
            ),
            true,
        );

        // Back home, the fold returns to default folded, and unfolding shows them.
        await fresh();
        await until(async () => (await shown()).kids === 0, "folded again away from it");
        await click(`${row(parent)} .session-fold`);
        await until(async () => (await shown()).kids === 2, "unfolded");
    },
);

test(
    "orphan idle delegations stay hidden from Recent and workspaceOrder while sessionOrder keeps them",
    real,
    async () => {
        const goneParent = await newSession(app);
        const orphan = await newSession(app);

        await fresh();
        const before = await headerCount();

        await app.harness.commit(async (tx) => {
            const items = (await tx.doc(SessionsDoc)).items;

            items[String(goneParent)]!.archived = true;
            items[String(orphan)]!.linkedFrom = { id: Number(goneParent) };
        }, BACKGROUND_CONTEXT);
        await until(
            () =>
                inPage<boolean>(`
                    const { store } = await import("/sessions/stream/store.js");
                    return JSON.stringify(store.state.sessions.some((s) => s.id === ${orphan} && s.linkedFrom?.id === ${goneParent}));
                `),
            "orphan delegation reached browser",
        );
        const check = await inPage<{
            dom: boolean;
            ws: boolean;
            search: boolean;
            botsInWs: boolean;
        }>(
            `
            const { store, workspaceOrder, sessionOrder } = await import("/sessions/stream/store.js");
            const wsIds = new Set(workspaceOrder().map((s) => s.id));
            return JSON.stringify({
                dom: document.querySelector(${JSON.stringify(row(orphan))}) !== null,
                ws: wsIds.has(${orphan}),
                search: sessionOrder().some((s) => s.id === ${orphan}),
                botsInWs: store.state.sessions
                    .filter((s) => !s.archived && s.bot !== undefined)
                    .every((s) => wsIds.has(s.id)),
            });
        `,
        );

        assert.deepEqual(check, { dom: false, ws: false, search: true, botsInWs: true });
        assert.notEqual(
            await headerCount(),
            before,
            "archiving parent updates SESSIONS N without counting orphan",
        );
    },
);

test(
    "attention merges local and remote on hello, streams undo and coalesces new looks",
    real,
    async () => {
        const user = owner(app);
        const at = Date.now() - 500;

        await fresh();
        await app.userAttention.update(user, { sessions: { 910: at }, groups: { work: at } });
        const observe = () =>
            inPage<number[]>(`
        const { state } = (await import("/sessions/stream/store.js")).store;
        return JSON.stringify([state.peekSeen[910] ?? 0, state.groupSeen.work, Number(localStorage.getItem("nadi.peekSeen.910"))]);
    `);

        await until(async () => (await observe())[0] === at, "remote look on the live page");
        assert.deepEqual(await observe(), [at, at, at]);
        await page.evaluate(
            `localStorage.setItem("nadi.peekSeen.910", "${at + 1}"); localStorage.removeItem("nadi.groupSeen.work")`,
        );
        await fresh();
        const saved = async () => (await app.userAttention.hello(user)).seen!;

        await until(
            async () => (await saved()).sessions[910] === at + 1,
            "newer local look seeded",
        );
        assert.deepEqual(await observe(), [at + 1, at, at + 1]);
        await app.userAttention.update(user, { restore: { 910: 0 } });
        await until(async () => (await observe())[0] === 0, "remote undo");
        assert.deepEqual(await observe(), [0, at, 0]);
        await inPage(`
        const { markSeen, restoreSeen, markGroupSeen } = await import("/sessions/list/seen.js");
        markSeen(910);
        restoreSeen({910: ${at - 100}});
        markGroupSeen("work", ${at + 10});
        return JSON.stringify(true);
    `);
        await until(
            async () => (await saved()).groups.work === at + 10,
            "local group look persisted",
        );
        assert.equal((await saved()).sessions[910], at - 100);
    },
);

test("the Pinned group lists sessions in the order they were pinned", real, async () => {
    const click = (selector: string) =>
        page.evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
    const ids = () =>
        inPage<string[]>(
            `return JSON.stringify([...document.querySelectorAll(${JSON.stringify(`${list} .session-row`)})].map((each) => each.dataset.id))`,
        );

    await fresh();
    const [upper, lower] = (await ids()).slice(0, 2) as [string, string];

    assert.ok(lower !== undefined, "two sessions in the list");
    // Pinned bottom first: the group keeps that order, not the list's.
    await click(`${row(lower as unknown as ConversationId)} [aria-label="Pin"]`);
    await click(`${row(upper as unknown as ConversationId)} [aria-label="Pin"]`);
    await until(
        async () => (await ids()).slice(0, 2).join() === [lower, upper].join(),
        "pin order",
    );

    await click(`${row(lower as unknown as ConversationId)} [aria-label="Unpin"]`);
    await click(`${row(upper as unknown as ConversationId)} [aria-label="Unpin"]`);
    await until(async () => (await ids()).slice(0, 2).join() !== [lower, upper].join(), "unpinned");
});

test("Infinite bots: Recent/Folders yes, Rename/Priority no", real, async () => {
    await fresh();
    const recentBefore = Number(await headerCount());

    await selectTab("Priority");
    const priorityBefore = await headerCount();

    await selectTab("Recent");
    const { id } = await app.bots.create(owner(app), { name: "Buzz", role: "Helper" });

    await until(() => hasNode(`${row(id)}.is-infinite-row`), "Infinite row in Recent");
    assert.equal(Number(await headerCount()), recentBefore + 1);
    assert.equal(await hasNode(`${row(id)} [aria-label="Rename"]`), false);
    await selectTab("Folders");
    await until(() => hasNode(`${row(id)}.is-infinite-row`), "Infinite row in Folders");
    await selectTab("Priority");
    assert.deepEqual([await hasNode(row(id)), await headerCount()], [false, priorityBefore]);
});
