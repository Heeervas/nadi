import { type App, context, newSession, owner, showSessions, until, work } from "../../helpers.ts";
import { navigateOk, real, signInAs, uiFixture, MOUSE } from "../../ui.ts";
import assert from "node:assert/strict";
import { before, test } from "node:test";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { BrowserPage } from "../../../src/server/browser/page.ts";
import { parseKeys } from "../../../src/server/browser/keys.ts";
import { VIEWPORTS } from "../../../src/server/browser/viewport.ts";
import { ApprovalRulesDoc } from "../../../src/server/nadi/tools/approvals.ts";

const BOX = ".composer textarea";

const ui = uiFixture({ args: MOUSE });
const { inPage } = ui;
let app: App;
let page: BrowserPage;
let base = "";
let one: ConversationId;
let two: ConversationId;

/**
 * A key as `page.press` sends it, without the wait for a page load that `press` makes after it (about 150 ms each):
 * what each key does is waited for where it is checked.
 */
async function key(combo: string): Promise<void> {
    const { key: name, modifiers } = parseKeys(combo);

    await page.input([{ type: "key", key: name, modifiers }]);
}

/** The session `id` open with its message box, a few frames on: by then the box has the focus if it takes it. */
async function opened(id: ConversationId): Promise<void> {
    await until(
        async () =>
            await inPage<boolean>(`
                const { store } = await import("/sessions/stream/store.js");

                return JSON.stringify(
                    location.pathname === "/s/${Number(id)}" &&
                        store.state.view.conversation?.id === ${Number(id)} &&
                        document.querySelector(${JSON.stringify(BOX)}) !== null,
                );
            `),
        `session ${id} open`,
    );
    await page.evaluate(`
        for (let frame = 0; frame < 6; frame++) {
            await new Promise((resolve) => requestAnimationFrame(resolve));
        }
    `);
}

/** The session list, loaded afresh at the desktop size. */
async function home(): Promise<void> {
    await page.setViewport(VIEWPORTS.desktop);
    await page.navigate(`${base}/`);
    await showSessions(page);
    await until(
        async () =>
            await inPage<boolean>(
                `return JSON.stringify(document.querySelector('.session-row[data-id="${Number(one)}"]') !== null)`,
            ),
        "the session list",
        20_000,
    );
}

before(async () => {
    await ui.ready;

    if (real.skip) {
        return;
    }

    ({ app, page, base } = ui);
    one = await newSession(app);
    two = await newSession(app);
});

test(
    "recall uses this session for arrows and search, and Down restores the draft",
    real,
    async () => {
        await page.setViewport(VIEWPORTS.desktop);

        for (const [id, text] of [
            [one, "recall A marker"],
            [two, "recall B marker"],
        ] as const) {
            await page.navigate(`${base}/s/${Number(id)}`);
            await opened(id);
            await page.type({ selector: BOX }, text);
            await key("Enter");
            await until(
                () =>
                    inPage<boolean>(
                        `return JSON.stringify(document.querySelector('${BOX}').value === '')`,
                    ),
                "message sent",
            );
        }

        await page.navigate(`${base}/s/${Number(one)}`);
        await opened(one);
        await page.type({ selector: BOX }, "draft");
        await key("Home");
        await key("ArrowUp");
        const value = () =>
            inPage<string>(`return JSON.stringify(document.querySelector('${BOX}').value)`);

        assert.equal(await value(), "recall A marker");
        await key("ArrowDown");
        assert.equal(await value(), "draft");
        await page.type({ selector: BOX }, "recall");
        await key("Control+R");
        await until(
            () =>
                inPage<boolean>(
                    `return JSON.stringify(document.querySelector('.history-options') !== null)`,
                ),
            "recall search open",
        );
        assert.deepEqual(
            await inPage<string[]>(
                `return JSON.stringify([...document.querySelectorAll('.history-options [role="option"]')].map(each => each.textContent.trim()))`,
            ),
            ["recall A marker"],
        );
        await key("Escape");
    },
);

test(
    "Tab completes a command that takes no text, without running it (pi-pocket 7bf896a9)",
    real,
    async () => {
        await home();
        await page.navigate(`${base}/s/${Number(one)}`);
        await opened(one);
        await page.type({ selector: BOX }, "/clea");
        await until(
            () =>
                inPage<boolean>(
                    `return JSON.stringify(document.querySelector('.commands [role="option"]') !== null)`,
                ),
            "suggestions shown",
        );
        await page.press("Tab");
        await page.evaluate(`
        for (let frame = 0; frame < 10; frame++) {
            await new Promise((resolve) => requestAnimationFrame(resolve));
        }
    `);
        assert.equal(
            await inPage<string>(`return JSON.stringify(document.querySelector('${BOX}').value)`),
            "/clear",
        );
    },
);

test("a held Up stops at the start of a draft (pi-pocket 7bf896a9)", real, async () => {
    await home();
    await page.navigate(`${base}/s/${Number(one)}`);
    await opened(one);
    await page.type({ selector: BOX }, "held draft");
    await page.press("Home");
    await page.evaluate(`
        document.querySelector(${JSON.stringify(BOX)}).dispatchEvent(
            new KeyboardEvent("keydown", { key: "ArrowUp", repeat: true, bubbles: true, cancelable: true }),
        );
    `);
    await page.evaluate(`await new Promise((resolve) => requestAnimationFrame(resolve));`);
    assert.equal(
        await inPage<string>(`return JSON.stringify(document.querySelector('${BOX}').value)`),
        "held draft",
    );
});

test("words typed while a message sends stay in the box (rakazo 11aaeeb52)", real, async () => {
    await page.setViewport(VIEWPORTS.desktop);
    await page.navigate(`${base}/s/${Number(two)}`);
    await opened(two);
    // Release the answer only after the person types on.
    await holdSend();
    await page.type({ selector: BOX }, "slow send marker");
    await key("Enter");
    await page.type({ selector: BOX }, " and more", { append: true });
    await page.evaluate(`window.__release()`);
    await until(() => inPage<boolean>(`return JSON.stringify(window.__done)`), "send ended");
    await frames();
    assert.equal(await boxValue(), "and more");
});

/** Hold the answer to the next message send until `window.__release()`; `lose`: it reaches the server, its answer does not. */
async function holdSend(lose = false): Promise<void> {
    await page.evaluate(`
        const { actions } = await import("/sessions/stream/store.js");
        const submit = actions.submit;

        window.__sent = [];
        window.__done = false;
        let release;
        const held = new Promise((resolve) => (release = resolve));

        window.__release = release;
        actions.submit = async (...args) => {
            window.__sent.push(args[4]);
            actions.submit = submit;
            // A slow network: the request goes now, its answer comes when released.
            const going = submit(...args);

            try {
                await held;
                const answer = await going;

                if (${lose}) {
                    throw new Error("The answer was lost.");
                }

                return answer;
            } finally {
                window.__done = true;
            }
        };
    `);
}

const boxValue = () =>
    inPage<string>(`return JSON.stringify(document.querySelector('${BOX}')?.value ?? null)`);

/** Frames the page draws: enough for what a finished send does, which is promises and one render. */
async function frames(n = 4): Promise<void> {
    await page.evaluate(`
        for (let frame = 0; frame < ${n}; frame++) {
            await new Promise((resolve) => requestAnimationFrame(resolve));
        }
    `);
}

/** How many of the person's messages in `id` hold `marker`. */
async function messagesWith(id: ConversationId, marker: string): Promise<number> {
    const entries = await app.transcripts.allEntries(id, true);

    return entries.filter(
        (entry) => entry.kind === "user" && JSON.stringify(entry).includes(marker),
    ).length;
}

test(
    "words put in while a message sends follow the sent ones, which leave without their end spaces (pi-pocket 6043bfd0)",
    real,
    async () => {
        await page.setViewport(VIEWPORTS.desktop);
        await page.navigate(`${base}/s/${Number(two)}`);
        await opened(two);
        await holdSend();
        await page.type({ selector: BOX }, "end space marker ");
        await key("Enter");
        await page.evaluate(`
        const { insertIntoComposer } = await import("/sessions/stream/store.js");

        insertIntoComposer("> quoted");
    `);
        await until(
            async () => (await boxValue()) === "end space marker\n\n> quoted",
            "the insert",
        );
        await page.evaluate(`window.__release()`);
        await until(() => inPage<boolean>(`return JSON.stringify(window.__done)`), "send ended");
        await frames();
        assert.equal(await boxValue(), "> quoted");
    },
);

test(
    "a message whose answer was lost goes once when sent again (pi-pocket de882e72)",
    real,
    async () => {
        await page.setViewport(VIEWPORTS.desktop);
        await page.navigate(`${base}/s/${Number(one)}`);
        await opened(one);
        await holdSend(true);
        await page.type({ selector: BOX }, "lost answer marker");
        await key("Enter");
        await page.evaluate(`window.__release()`);
        await until(() => inPage<boolean>(`return JSON.stringify(window.__done)`), "send ended");
        await frames();
        assert.equal(
            await boxValue(),
            "lost answer marker",
            "the words stay: it may not have gone",
        );

        // Sent again, with the same request id: the server gives back the first send.
        const first = await inPage<string[]>(`return JSON.stringify(window.__sent)`);

        await holdSend();
        await key("Enter");
        await page.evaluate(`window.__release()`);
        await until(() => inPage<boolean>(`return JSON.stringify(window.__done)`), "sent again");
        await until(async () => (await boxValue()) === "", "the box empties");
        assert.deepEqual(await inPage<string[]>(`return JSON.stringify(window.__sent)`), first);
        await app.harness.waitForIdle(context);
        await until(
            async () => (await messagesWith(one, "lost answer marker")) >= 1,
            "the message",
        );
        assert.equal(await messagesWith(one, "lost answer marker"), 1, "one message, not two");
    },
);

test(
    "a session left and come back to while its message sends waits for it, and keeps its files (pi-pocket f5d693ee, rakazo c13a8ea50)",
    real,
    async () => {
        await page.setViewport(VIEWPORTS.desktop);
        await page.navigate(`${base}/s/${Number(one)}`);
        await opened(one);
        await holdSend();
        await page.type({ selector: BOX }, "switch marker");
        await key("Enter");

        // Away to two, a draft there; a file added in one before coming back stays.
        await page.evaluate(`
        const { navigate } = await import("/sessions/stream/store.js");

        navigate(${Number(two)});
    `);
        await opened(two);
        await page.type({ selector: BOX }, "two's draft");
        await page.evaluate(`
        const { navigate } = await import("/sessions/stream/store.js");

        navigate(${Number(one)});
    `);
        await opened(one);
        assert.equal(await boxValue(), "switch marker", "still on its way");
        assert.equal(
            await inPage<boolean>(
                `return JSON.stringify(document.querySelector('.composer button[aria-label="Send"]')?.disabled ?? true)`,
            ),
            true,
            "Send waits for it",
        );
        await page.evaluate(`
        const { insertIntoComposer } = await import("/sessions/stream/store.js");

        insertIntoComposer("", [new File(["kept"], "kept.txt", { type: "text/plain" })]);
    `);
        await until(
            () =>
                inPage<boolean>(
                    `return JSON.stringify(document.querySelector('.composer .chip-name')?.textContent === "kept.txt")`,
                ),
            "the file",
        );
        await page.evaluate(`
        const { navigate } = await import("/sessions/stream/store.js");

        navigate(${Number(two)});
    `);
        await opened(two);
        await page.evaluate(`window.__release()`);
        await until(() => inPage<boolean>(`return JSON.stringify(window.__done)`), "send ended");
        await frames();
        assert.equal(await boxValue(), "two's draft", "the other session's draft is its own");
        await page.evaluate(`
        const { navigate } = await import("/sessions/stream/store.js");

        navigate(${Number(one)});
    `);
        await opened(one);
        assert.equal(await boxValue(), "", "the words that went left");
        assert.equal(
            await inPage<string>(
                `return JSON.stringify(document.querySelector('.composer .chip-name')?.textContent ?? null)`,
            ),
            "kept.txt",
            "the file added meanwhile stays",
        );
        await until(async () => (await messagesWith(one, "switch marker")) >= 1, "the message");
        assert.equal(await messagesWith(one, "switch marker"), 1);
    },
);

test("signing out forgets the unsent words (pi-pocket 62d89658)", real, async () => {
    await page.setViewport(VIEWPORTS.desktop);
    await page.navigate(`${base}/s/${Number(two)}`);
    await opened(two);
    await page.type({ selector: BOX }, " secret draft", { append: true });
    assert.notEqual(
        await inPage<string | null>(
            `return JSON.stringify(localStorage.getItem("pocket.draft.${Number(two)}"))`,
        ),
        null,
    );
    await page.evaluate(`
        const { signOut } = await import("/sessions/stream/store.js");

        await signOut();
    `);
    await until(
        async () =>
            await inPage<boolean>(
                `return JSON.stringify(location.pathname === "/" && document.readyState === "complete" && Object.keys(localStorage).every((key) => !/^pocket\\.(?:draft|pastes|sendRequest)\\./.test(key)))`,
            ).catch(() => false),
        "signed out and drafts forgotten",
    );
    await signInAs(page, base, app.config.ownerToken);
});

test(
    "a resize drag let go outside the page ends at the next move (pi-pocket 71f52db6)",
    real,
    async () => {
        await home();
        const at = await inPage<{ x: number; y: number }>(`
        const box = document.querySelector(".splitter").getBoundingClientRect();

        return JSON.stringify({ x: box.left + box.width / 2, y: box.top + box.height / 2 });
    `);
        const resizing = () =>
            inPage<boolean>(
                `return JSON.stringify(document.documentElement.classList.contains("resizing"))`,
            );

        await page.input([
            { type: "mouse", action: "down", ...at },
            { type: "mouse", action: "move", x: at.x + 30, y: at.y, pressed: true },
        ]);
        assert.equal(await resizing(), true, "dragging");
        // No button down on this move: it was let go where the page did not hear it.
        await page.input([{ type: "mouse", action: "move", x: at.x + 40, y: at.y }]);
        assert.equal(await resizing(), false, "the drag ended");
    },
);

test(
    "an Enter that ends a composed word (Chinese, Japanese, Korean input) does not save the field (rakazo 771f7f45e)",
    real,
    async () => {
        await page.setViewport(VIEWPORTS.desktop);
        await page.navigate(`${base}/s/${Number(one)}`);
        await opened(one);
        await page.evaluate(`
        const { openSheet } = await import("/sessions/stream/store.js");

        openSheet({ type: "rename" });
    `);
        const field = ".sheet-body .field input";

        assert.ok(await page.waitFor({ selector: field }));
        await page.type({ selector: field }, "ime title");
        const enter = (composing: boolean) =>
            page.evaluate(`
            document.querySelector('${field}').dispatchEvent(
                new KeyboardEvent("keydown", { key: "Enter", bubbles: true, isComposing: ${composing} }),
            );
            await new Promise((resolve) => setTimeout(resolve, 100));
        `);
        const open = () =>
            inPage<boolean>(`return JSON.stringify(document.querySelector('${field}') !== null)`);

        await enter(true);
        assert.equal(await open(), true, "still choosing the word");
        assert.notEqual(app.sessionMeta(one)?.title, "ime title");
        await page.evaluate(`
            const { actions } = await import("/sessions/stream/store.js");
            const update = actions.updateSession;
            actions.updateSession = (...args) => new Promise(resolve => {
                window.finishRename = () => resolve(update(...args));
            });
        `);
        await enter(false);
        assert.ok(await page.waitFor({ selector: `${field}:disabled` }));
        assert.ok(await page.waitFor({ selector: ".rename-chip:disabled" }));
        await page.evaluate("window.finishRename()");
        await until(async () => !(await open()), "saved and closed");
        assert.equal(app.sessionMeta(one)?.title, "ime title");
    },
);

test(
    "Safari's Enter that picks a composed word (keyCode 229, isComposing false) does not send the message box",
    real,
    async () => {
        await page.setViewport(VIEWPORTS.desktop);
        await page.navigate(`${base}/s/${Number(one)}`);
        await opened(one);
        await page.type({ selector: BOX }, "half typed 日本");
        // Safari ends the composition before its keydown: only keyCode 229 says the Enter was the input method's.
        await page.evaluate(`
            const event = new KeyboardEvent("keydown", {
                key: "Enter",
                bubbles: true,
                cancelable: true,
                isComposing: false,
            });

            Object.defineProperty(event, "keyCode", { get: () => 229 });
            document.querySelector(${JSON.stringify(BOX)}).dispatchEvent(event);
            await new Promise((resolve) => setTimeout(resolve, 100));
        `);
        const value = () =>
            inPage<string>(
                `return JSON.stringify(document.querySelector(${JSON.stringify(BOX)}).value)`,
            );

        assert.equal(await value(), "half typed 日本", "still choosing the word");
        await key("Enter");
        await until(async () => (await value()) === "", "sent by the next Enter");
    },
);

/**
 * Hold the answer to the next `!` command until `window.__release()`, counting every one asked in `window.__shells`;
 * `fail`: the server refuses it.
 */
async function holdShell(fail = false): Promise<void> {
    await page.evaluate(`
        const real = window.__realFetch ?? window.fetch;

        window.__realFetch = real;
        window.__shells = 0;
        window.__done = false;
        window.fetch = (url, init) => {
            if (!String(url).includes("/shell") || ++window.__shells > 1) {
                return real(url, init);
            }

            return new Promise((resolve) => {
                window.__release = () => {
                    window.__done = true;
                    resolve(${fail} ? new Response("Refused.", { status: 500 }) : real(url, init));
                };
            });
        };
    `);
}

/** A `!` command typed and sent in session `one`, then that session left for `two` and come back to while it starts. */
async function shellAcrossSwitch(command: string, fail = false): Promise<void> {
    await page.setViewport(VIEWPORTS.desktop);
    await page.navigate(`${base}/s/${Number(one)}`);
    await opened(one);
    await holdShell(fail);
    await page.type({ selector: BOX }, command);
    await key("Enter");
    await until(
        () => inPage<boolean>(`return JSON.stringify(typeof window.__release === "function")`),
        "the command asked",
    );

    for (const id of [two, one]) {
        await page.evaluate(`
            const { navigate } = await import("/sessions/stream/store.js");

            navigate(${Number(id)});
        `);
        await opened(id);
    }

    await page.evaluate(`window.__release()`);
    await until(() => inPage<boolean>(`return JSON.stringify(window.__done)`), "its answer");
    await frames();
}

test(
    "a ! command that went while its session was left and come back to leaves the box, and Enter does not run it again",
    real,
    async () => {
        await shellAcrossSwitch("!echo switched marker");
        await until(async () => (await boxValue()) === "", "the box empties");
        assert.equal(
            await inPage<string | null>(
                `return JSON.stringify(localStorage.getItem("pocket.draft.${Number(one)}"))`,
            ),
            null,
            "the draft is gone too",
        );
        await page.click({ selector: BOX });
        await key("Enter");
        await frames();
        assert.equal(await inPage<number>(`return JSON.stringify(window.__shells)`), 1, "run once");
        await page.evaluate(`window.fetch = window.__realFetch`);
    },
);

test(
    "a ! command that failed while its session was left and come back to stays in the box",
    real,
    async () => {
        await shellAcrossSwitch("!echo refused marker", true);
        assert.equal(await boxValue(), "!echo refused marker");
        await page.evaluate(`window.fetch = window.__realFetch`);
    },
);

test(
    "an unsaved notes edit comes back after closing the panel and a reload, until it is saved (pi-pocket 30a8ad8c)",
    real,
    async () => {
        await page.setViewport(VIEWPORTS.desktop);
        await page.navigate(`${base}/s/${Number(one)}`);
        await opened(one);
        const NOTES = "textarea.notes";

        const openNotes = async () => {
            await page.evaluate(`
            const { closeSheet, openSheet, store } = await import("/sessions/stream/store.js");

            store.set((state) => ({ server: { ...state.server, collab: 2 } }));
            closeSheet();
            openSheet({ type: "chat", tab: "notes" });
        `);
            await until(
                () =>
                    inPage<boolean>(
                        `return JSON.stringify(document.querySelector('${NOTES}') !== null)`,
                    ),
                "the notes",
            );
        };

        const notesValue = () =>
            inPage<string>(`return JSON.stringify(document.querySelector('${NOTES}').value)`);

        await openNotes();
        await page.type({ selector: NOTES }, "plan marker");
        await page.evaluate(`
        const { closeSheet } = await import("/sessions/stream/store.js");

        closeSheet();
    `);
        await openNotes();
        assert.equal(await notesValue(), "plan marker", "back after closing the panel");

        await page.navigate(`${base}/s/${Number(one)}`);
        await opened(one);
        await openNotes();
        assert.equal(await notesValue(), "plan marker", "back after a reload");

        await page.evaluate(`
        [...document.querySelectorAll(".people-content button")].find((each) => each.textContent.trim() === "Save").click();
    `);
        await until(
            () =>
                inPage<boolean>(
                    `return JSON.stringify(localStorage.getItem("pocket.notesDraft.${Number(one)}") === null)`,
                ),
            "the kept edit dropped once saved",
        );
        assert.equal(await notesValue(), "plan marker", "the saved notes");
        await page.evaluate(`
        const { closeSheet } = await import("/sessions/stream/store.js");

        closeSheet();
    `);
        await until(
            async () =>
                (await inPage<boolean>(
                    `return JSON.stringify((history.state?.pocket?.layers ?? 0) === 0)`,
                )) === true,
            "sheet history settled",
        );
    },
);

test(
    "phone Settings and the bot sheet do not offer the retired approval controls",
    real,
    async () => {
        const made = await app.bots.create(owner(app), {
            name: "Trusted",
            role: "Builds",
            kind: "host",
            folder: work,
        });
        const bot = app.bots.of(made.id)!;

        await app.harness.commit(async (tx) => {
            (await tx.doc(ApprovalRulesDoc)).rules.push(
                { bot: bot.id, tool: "write", at: Date.now(), by: owner(app).id },
                { bot: bot.id, tool: "bash", at: Date.now(), by: owner(app).id },
            );
        }, context);
        await page.setViewport(VIEWPORTS.mobile);
        await navigateOk(page, `${base}/s/${Number(made.id)}`);
        await opened(made.id);
        await page.evaluate(`
        const { openSheet } = await import("/sessions/stream/store.js");

        openSheet({ type: "bot", id: ${Number(made.id)} });
    `);
        await until(
            () =>
                inPage<boolean>(
                    `return JSON.stringify(Boolean(document.querySelector('.bot-sheet')))`,
                ),
            "the bot sheet",
        );
        assert.equal(
            await inPage<number>(
                `return JSON.stringify(document.querySelectorAll('[data-part="allowed-tools"]').length)`,
            ),
            0,
        );
        await page.evaluate(`
            const { closeSheet, openSettings } = await import("/sessions/stream/store.js");
            closeSheet();
            openSettings();
        `);
        await until(
            () =>
                inPage<boolean>(
                    `return JSON.stringify(Boolean(document.querySelector('.settings-dialog')))`,
                ),
            "Settings",
        );
        assert.doesNotMatch(
            await inPage<string>(
                `return JSON.stringify(document.querySelector('.settings-dialog').textContent)`,
            ),
            /Auto review/,
        );
    },
);

test("side chat keeps newer text and quote when a send returns", real, async () => {
    await page.navigate(`${base}/s/${Number(one)}`);
    await opened(one);
    await page.evaluate(`
        const { store, openSheet, actions } = await import('/sessions/stream/store.js');
        actions.chat = () => new Promise(resolve => { window.sent = resolve; });
        store.set({ chatQuote: { text: 'first' } });
        openSheet({ type: 'chat' });
    `);
    const selector = ".chat-compose textarea";

    assert.ok(await page.waitFor({ selector }));
    await page.type({ selector }, "first message");
    await page.click({ selector: ".chat-compose .send" });
    await page.type({ selector }, "next message");
    await page.evaluate(`
        const { store } = await import('/sessions/stream/store.js');
        store.set({ chatQuote: { text: 'second' } });
        window.sent();
    `);
    assert.ok(await page.waitFor({ selector: ".chat-compose .send:enabled" }));
    assert.deepEqual(
        await inPage(`return JSON.stringify([document.querySelector('${selector}').value,
        document.querySelector('.quote-draft .quote-text').textContent]);`),
        ["next message", "second"],
    );
});

test("Find retries a failed active context instead of reporting no matches", real, async () => {
    await page.navigate(`${base}/s/${Number(one)}`);
    await opened(one);
    await page.evaluate(`
        const { store, actionsFor, openSheet } = await import('/sessions/stream/store.js');
        const actions = actionsFor(store.state.conversationId);
        const {view} = store.state;
        store.set({view:{...view,order:[1,2],entries:new Map([[2,{id:2,kind:'user',text:'latest'}]])}});
        actions.context = async () => {
            actions.context = async () => [{id:1,kind:'user',text:'needle'}];
            throw Error('offline');
        };
        openSheet({type:'find',query:'needle'});
    `);
    const selector = '.sheet [role="alert"] button';

    assert.ok(await page.waitFor({ selector }));
    assert.doesNotMatch(
        await page.evaluate(`document.querySelector('.sheet').innerText`),
        /oldest history|Nothing here/,
    );
    await page.click({ selector });
    assert.ok(await page.waitFor({ selector: ".find-result" }));
});
