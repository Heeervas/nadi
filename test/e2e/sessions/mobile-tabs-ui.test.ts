import { lastText, newSession, owner, say, scriptedModel, until } from "../../helpers.ts";
import { real, uiFixture } from "../../ui.ts";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import { VIEWPORTS } from "../../../src/server/browser/viewport.ts";

const finish = Promise.withResolvers<void>();
const finishAfterClose = Promise.withResolvers<void>();
const heldReplies = new Map([
    ["Hold this reply", finish.promise],
    ["Keep running after close", finishAfterClose.promise],
]);
const ui = uiFixture({
    model: scriptedModel(
        async (request) => {
            const { text } = lastText(request as never);

            await heldReplies.get(text);

            return fauxAssistantMessage([fauxText(`echo: ${text}`)]);
        },
        { pace: false },
    ),
});
const row = 'nav[aria-label="Open chats"]';
const tab = (id: ConversationId) => `${row} [data-id="${id}"]`;
const close = 'button[aria-label^="Close tab:"]';
// Like the other UI fixtures, activate the rendered button without the double-tap guard on fast route changes.
const tap = (selector: string) =>
    ui.page.evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
const storedTabs = () => ui.inPage<number[]>('return localStorage.getItem("nadi.tabs.v1");');

async function openChat(id: ConversationId) {
    await ui.page.evaluate(`(await import("/sessions/stream/store.js")).navigate(${id})`);
    await until(
        async () =>
            (await ui.page.evaluate(
                `location.pathname === "/s/${id}" && !!document.querySelector(".composer textarea")`,
            )) === "true",
        `chat ${id} with a composer`,
    );
}

const top = () =>
    ui.inPage<number>('return JSON.stringify(document.querySelector(".scroller").scrollTop);');

async function captureThemes() {
    const path = process.env.NADI_MOBILE_TABS_CAPTURES;

    if (path === undefined) {
        return;
    }

    for (const theme of ["violet", "flexoki-light"]) {
        await ui.page.evaluate(
            `(await import("/appearance/theme.js")).setPrefs({ theme: "${theme}" });`,
        );
        await until(
            async () =>
                (await ui.page.evaluate(
                    `document.documentElement.dataset.colors === "${theme}"`,
                )) === "true",
            theme,
        );
        const shot = await ui.page.screenshot();

        writeFileSync(join(path, `${theme}-390.jpg`), Buffer.from(shot.data, "base64"));
    }
}

async function checkRun(a: ConversationId, b: ConversationId) {
    const { app, page } = ui;
    const working = say(app, b, "Hold this reply");

    try {
        assert.ok(await page.waitFor({ selector: `${tab(b)} [aria-label="Working"]` }));
    } finally {
        finish.resolve();
        await working;
    }

    assert.ok(await page.waitFor({ selector: `${tab(b)} [aria-label="Unread"]` }));
    // While B is unread, capture the layout with both an active face and an inactive card.
    await captureThemes();
    await tap(`${tab(b)} button`);
    assert.ok(await page.waitFor({ text: "echo: Hold this reply" }));
    await tap(`${tab(a)} button`);
    assert.ok(await page.waitFor({ selector: `${tab(b)} button` }));
    assert.equal(
        await page.evaluate(`Boolean(document.querySelector('${tab(b)} [aria-label="Unread"]'))`),
        "false",
    );
}

async function checkCapacity(
    a: ConversationId,
    b: ConversationId,
    c: ConversationId,
    d: ConversationId,
    e: ConversationId,
) {
    const { app, page, base } = ui;

    await openChat(c);
    await openChat(d);
    await tap(`${tab(b)} button`);
    await openChat(e);
    assert.deepEqual(await storedTabs(), [e, b, d, c], "A fell out, not recently reopened B");
    assert.equal(await page.evaluate(`document.querySelectorAll('${row} [data-id]').length`), "4");
    assert.equal(await page.evaluate(`Boolean(document.querySelector('${tab(a)}'))`), "false");

    await page.navigate(`${base}/s/${e}`);
    assert.ok(await page.waitFor({ selector: tab(b) }), "tabs survive reload");
    await page.setViewport(VIEWPORTS.desktop);
    await until(
        async () => (await page.evaluate(`!document.querySelector('${row}')`)) === "true",
        "desktop has no tab row",
    );
    await page.setViewport(VIEWPORTS.mobile);

    const finishing = say(app, e, "Keep running after close");

    try {
        assert.ok(await page.waitFor({ selector: ".live-line" }));
        assert.ok(await page.waitFor({ selector: `${tab(e)} ${close}` }));
        await tap(`${row} ${close}`);
    } finally {
        finishAfterClose.resolve();
        await finishing;
    }

    for (const id of [b, d]) {
        assert.ok(await page.waitFor({ selector: `${tab(id)} ${close}` }));
        await tap(`${row} ${close}`);
    }

    assert.deepEqual(await storedTabs(), [c]);
    assert.equal(
        await page.evaluate(`location.pathname === "/s/${c}" && !document.querySelector('${row}')`),
        "true",
    );
    assert.ok(await page.waitFor({ selector: ".composer textarea" }));
    await openChat(e);
    assert.ok(await page.waitFor({ selector: tab(e) }), "closed chat still opens normally");
    assert.ok(
        await page.waitFor({ text: "echo: Keep running after close" }),
        "closing did not stop the run",
    );
    await app.commands.updateSession(c, owner(app), { archived: true });
    await until(async () => (await storedTabs()).length === 1, "archived chat left the set");
    assert.deepEqual(await storedTabs(), [e]);
}

async function checkShortChatScroll(chat: ConversationId) {
    await ui.page.navigate(`${ui.base}/s/${chat}`);
    assert.ok(await ui.page.waitFor({ selector: ".scroller > .transcript" }));
    const scrollLock = await ui.inPage<{
        bodyOverflow: string;
        htmlOverscroll: string;
        overflows: boolean;
        jumpUp: boolean;
    }>(`
        const scroller = document.querySelector(".scroller");
        return JSON.stringify({
            bodyOverflow: getComputedStyle(document.body).overflowY,
            htmlOverscroll: getComputedStyle(document.documentElement).overscrollBehaviorY,
            overflows: scroller.scrollHeight > scroller.clientHeight,
            jumpUp: scroller.parentElement.hasAttribute("data-jump-up"),
        });
    `);

    assert.deepEqual(scrollLock, {
        bodyOverflow: "hidden",
        htmlOverscroll: "none",
        overflows: true,
        jumpUp: false,
    });
}

test(
    "mobile chat tabs switch drafts and earlier scroll, signal background work, and close without archiving",
    real,
    async () => {
        await ui.ready;
        const { app, page } = ui;
        const fresh = () => newSession(app);
        const [a, b, c, d, e] = await Promise.all([fresh(), fresh(), fresh(), fresh(), fresh()]);

        await app.commands.updateSession(a, owner(app), { title: "Planning desk" });
        await app.commands.updateSession(b, owner(app), { title: "Research and production notes" });

        for (let i = 1; i <= 36; i++) {
            await say(app, a, `Planning note ${i}.`);
        }

        await page.setViewport(VIEWPORTS.mobile);
        await openChat(a);
        assert.equal(await page.evaluate(`window.innerWidth`), "390");
        assert.ok(await page.waitFor({ text: "Planning note 36." }));
        assert.equal(
            await page.evaluate(
                `document.querySelector(".transcript").textContent.includes("Planning note 1.")`,
            ),
            "false",
        );
        await page.click({ selector: ".transcript .divider button.link" });
        assert.ok(await page.waitFor({ text: "Planning note 1." }));
        const scrollTop = await ui.inPage<number>(`
            const scroller = document.querySelector(".scroller");
            scroller.scrollTop = 320;
            return JSON.stringify(scroller.scrollTop);
        `);

        assert.equal(scrollTop, 320);
        await page.evaluate(`
            const draft = document.querySelector(".composer textarea");
            draft.value = "Keep this draft";
            draft.dispatchEvent(new Event("input", { bubbles: true }));
        `);
        await openChat(b);
        assert.equal(
            await page.evaluate(`document.querySelectorAll('${row} [data-id]').length`),
            "2",
        );
        assert.equal(
            await page.evaluate(
                `!document.querySelector('.topbar .title-main') && Boolean(document.querySelector('.chat-carousel-dots .chat-carousel-dot.on')) && Boolean(document.querySelector('.chat-carousel-wrap > .chat-carousel')) && getComputedStyle(document.querySelector('.chat-carousel')).maskImage === 'none'`,
            ),
            "true",
            "carousel replaces duplicate topbar title, renders dot indicator, and avoids mask-image on scroller",
        );
        await page.evaluate(`
            const track = document.querySelector('${row}');
            const slide = document.querySelector('${tab(a)}');
            track.scrollLeft = slide.offsetLeft;
            track.dispatchEvent(new Event('scroll'));
        `);
        await new Promise((resolve) => setTimeout(resolve, 180));
        assert.equal(
            await page.evaluate(`location.pathname`),
            `/s/${b}`,
            "horizontal scroll browses tabs freely without auto-switching",
        );
        await tap(`${tab(a)} button`);
        assert.ok(await page.waitFor({ text: "Planning note 1." }), "earlier window is restored");
        assert.ok(Math.abs((await top()) - scrollTop) < 3, "same reading position, not the bottom");
        assert.equal(
            await page.evaluate('document.querySelector(".composer textarea").value'),
            "Keep this draft",
        );
        await checkRun(a, b);
        await checkCapacity(a, b, c, d, e);
        await checkShortChatScroll(c);
    },
);
