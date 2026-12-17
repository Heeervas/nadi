import {
    cleanUp,
    context,
    lastText,
    openApp,
    owner,
    root,
    scriptedModel,
    until,
    work,
} from "../../helpers.ts";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import type { ConversationId, TaskId } from "@earendil-works/pi-durable";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { Browsers } from "../../../src/server/browser.ts";
import { Chromium } from "../../../src/server/browser/cdp.ts";
import { findBrowser } from "../../../src/server/browser/discovery.ts";
import type { BrowserPage } from "../../../src/server/browser/page.ts";
import { VIEWPORTS } from "../../../src/server/browser/viewport.ts";
import { createHandler } from "../../../src/server/http.ts";
import { ArtifactBodyDoc, ArtifactsDoc } from "../../../src/server/storage/docs.ts";

after(cleanUp);

function controls(page: BrowserPage) {
    const read = async <T>(expr: string): Promise<T> =>
        JSON.parse(await page.evaluate(`return JSON.stringify(${expr});`));
    const wait = (expr: string) => until(() => read<boolean>(expr), expr);

    const tap = async (selector: string) => {
        const find = `Array.from(document.querySelectorAll(${JSON.stringify(selector)})).find(el => el.checkVisibility({ visibilityProperty: true }) && !el.closest('[inert]'))`;

        await wait(`Boolean(${find})`);
        await page.evaluate(`const el = ${find}; el.focus(); el.click();`);
    };

    return { read, wait, tap };
}

function makeBrowsers(name: string, tabs = true, flags: string[] = []) {
    const executable = findBrowser();

    return new Browsers({
        dataDir: join(root, name),
        remote:
            executable === undefined
                ? undefined
                : {
                      claims: () => true,
                      launch: () =>
                          Chromium.launch(executable, join(root, `${name}-profile`), flags),
                      tabs,
                  },
    });
}

test("bot home portada, folders, pinned cards, bot flight, Om draft, and motion settings", async (t) => {
    const model = scriptedModel((request) => {
        const { text } = lastText(request as never);

        return fauxAssistantMessage([fauxText(`reply: ${text}`)]);
    });
    const app = await openApp(model, join(root, "bot-home-ui"), undefined, { mainBot: true });
    const chrome = makeBrowsers("bot-home-ui-browser", false);
    const listen = { host: "127.0.0.1", port: 0 };
    const server = createServer(createHandler({ app, listen, localOwner: false, restart() {} }));

    t.after(async () => {
        await chrome.closeAll({ final: true });
        server.closeAllConnections();
        server.close();
        await app.close();
    });
    await new Promise<void>((resolve) => server.listen(0, listen.host, resolve));
    const base = `http://${listen.host}:${(server.address() as { port: number }).port}`;
    const user = owner(app);

    app.config.defaultModel = { provider: "faux", modelId: "faux-1", thinkingLevel: "off" };
    app.config.lastModel = { provider: "faux", modelId: "faux-1", thinkingLevel: "off" };
    const { id: anchor } = await app.bots.create(user, {
        name: "Work",
        kind: "host",
        folder: work,
    });
    const omAnchor = app.bots.list().find(({ bot }) => bot.main)!.conversationId;

    await app.commands.configure(omAnchor, user, {
        model: { provider: "faux", modelId: "faux-1" },
        thinkingLevel: "off",
    });

    // Seed two child sessions: one with a deliverable artifact and one with plain conversation turns.
    const apiHeaders = {
        "content-type": "application/json",
        authorization: `Bearer ${app.config.ownerToken}`,
        "X-Pocket": "1",
    };
    const artRes = await fetch(`${base}/api/profile-sessions/${anchor}/submit`, {
        method: "POST",
        headers: apiHeaders,
        body: JSON.stringify({ attempt: "seed-art", text: "Build release brief" }),
    });

    assert.equal(artRes.status, 200);
    const artChild = ((await artRes.json()) as { id: number }).id as ConversationId;

    const chatRes = await fetch(`${base}/api/profile-sessions/${anchor}/submit`, {
        method: "POST",
        headers: apiHeaders,
        body: JSON.stringify({ attempt: "seed-chat", text: "Check weekly metrics" }),
    });

    assert.equal(chatRes.status, 200);
    const chatChild = ((await chatRes.json()) as { id: number }).id as ConversationId;

    await until(
        () =>
            !app.sessions(user).find((s) => s.id === artChild)?.busy &&
            !app.sessions(user).find((s) => s.id === chatChild)?.busy,
        "seed turns done",
    );
    await app.commands.updateSession(artChild, user, { title: "Release brief" });
    await app.commands.updateSession(chatChild, user, { title: "Weekly metrics" });

    await app.harness.commit(async (tx) => {
        const artifacts = await tx.doc(ArtifactsDoc, artChild);

        artifacts.items["brief-1"] = {
            title: "Q3 Release Brief",
            type: "markdown",
            versions: [
                {
                    version: 2,
                    taskId: "t-brief" as unknown as TaskId,
                    size: 180,
                    createdAt: Date.now(),
                },
            ],
        };
        await tx.doc(ArtifactBodyDoc, artChild, "brief-1@2", { content: "# Q3 Release Brief" });
    }, context);

    const page = await chrome.open(1);
    const { read, wait, tap } = controls(page);

    await page.setViewport(VIEWPORTS.desktop);
    await page.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
    await page.navigate(`${base}/s/draft/${anchor}`);

    // 1. Portada chrome: no topbar-face duplicate, single perched Face above composer, Infinite session first in Pinned.
    await wait(
        `Boolean(document.querySelector('[data-part="bot-home-pinned"] .bw-card.is-infinite'))`,
    );
    assert.equal(await read(`Boolean(document.querySelector('.topbar .topbar-face'))`), false);
    assert.equal(
        await read(
            `Boolean(document.querySelector('[data-part="profile-draft-perch"] .nadi-face'))`,
        ),
        true,
    );
    assert.match(
        await read<string>(
            `document.querySelector('.bw-card.is-infinite .bw-card-title').textContent`,
        ),
        /Infinite session/,
    );
    assert.equal(
        await read(
            `Boolean(document.querySelector('[data-part="bot-home-infinite-spotlight"] .bw-infinite-excerpt'))`,
        ),
        true,
    );
    // The Infinite session alone is a pinned session to show all of.
    assert.equal(
        await read<string>(
            `document.querySelector('[data-part="bot-home-show-all-pinned"]')?.textContent.trim()`,
        ),
        "Show pinned session",
    );

    // 2. Collapsible Recent (#10) + bulk Edit/Archive (#6) in Bot Home Recent before pinning.
    await wait(
        `document.querySelectorAll('[data-part="bot-home-recents"] .bw-recent-row').length === 2`,
    );
    assert.equal(
        await read(
            `document.querySelector('[data-part="bot-home-recent-toggle"]')?.getAttribute('aria-expanded')`,
        ),
        "true",
    );
    await tap(`[data-part="bot-home-recent-toggle"]`);
    await wait(
        `!document.querySelector('[data-part="bot-home-recents"]') && localStorage.getItem('nadi.botHomeRecentCollapsed') === '1'`,
    );
    await tap(`[data-part="bot-home-recent-toggle"]`);
    await wait(
        `document.querySelectorAll('[data-part="bot-home-recents"] .bw-recent-row').length === 2 && localStorage.getItem('nadi.botHomeRecentCollapsed') === '0'`,
    );
    await tap(`[data-part="bot-home-recent-edit"]`);
    await wait(
        `document.querySelectorAll('[data-part="bot-home-recents"] [data-part="bulk-check"]').length === 2 && Boolean(document.querySelector('[data-part="bulk-select-bar"]'))`,
    );
    await tap(`[data-part="bulk-select-bar"] .bulk-select-all`);
    await wait(
        `document.querySelector('[data-part="bulk-select-bar"] .bulk-select-archive')?.textContent.trim() === 'Archive (2)'`,
    );
    await tap(`[data-part="bulk-select-bar"] .bulk-select-archive`);
    await wait(`!document.querySelector('[data-part="bot-home-recents"]')`);
    await tap(`.notice.acts`);
    await wait(
        `document.querySelectorAll('[data-part="bot-home-recents"] .bw-recent-row').length === 2`,
    );

    // Pin both sessions via Recents row pin button; verify deliverable-first vs PeekLine fallback.
    await tap(`.bw-recent-row[data-session-id="${artChild}"] button[aria-label="Pin on bot home"]`);
    await wait(
        `Boolean(document.querySelector('[data-part="bot-home-pinned"] .bw-card[data-session-id="${artChild}"] .bw-artifact-preview'))`,
    );
    assert.match(
        await read<string>(
            `document.querySelector('.bw-card[data-session-id="${artChild}"] .bw-artifact-title').textContent`,
        ),
        /Q3 Release Brief/,
    );

    await tap(
        `.bw-recent-row[data-session-id="${chatChild}"] button[aria-label="Pin on bot home"]`,
    );
    await wait(
        `Boolean(document.querySelector('[data-part="bot-home-pinned"] .bw-card[data-session-id="${chatChild}"] .bw-peek-lines .peek-line'))`,
    );
    // Show all counts the Infinite session with the two pins (its sheet: lineage-ui.test.ts).
    await wait(
        `document.querySelector('[data-part="bot-home-show-all-pinned"]')?.textContent.trim() === 'Show all 3 pinned'`,
    );

    // 3. Create Drive-style folder card, assign session via Preview sheet, enter folder, Escape exits, persists on reload.
    await tap(`button.text-action`);
    await wait(`Boolean(document.querySelector('.bw-folder-new input'))`);
    await page.evaluate(`document.querySelector('.bw-folder-new input').focus()`);
    await page.type(undefined, "Trimestre");
    await tap(`.bw-folder-new button[type="submit"]`);
    await wait(
        `document.querySelector('.bw-folder-card .bw-folder-name')?.textContent === 'Trimestre'`,
    );

    await tap(`.bw-card[data-session-id="${artChild}"] button[aria-label^="Preview "]`);
    await wait(`Boolean(document.querySelector('#bw-preview-folder'))`);
    await page.evaluate(`
        const sel = document.querySelector('#bw-preview-folder');
        sel.value = sel.options[1].value;
        sel.dispatchEvent(new Event('change', { bubbles: true }));
    `);
    await tap(`.bot-subsheet button[aria-label="Close"]`);
    await wait(
        `!document.querySelector('.bot-subsheet') && (history.state?.pocket?.layers ?? 0) === 0`,
    );
    await wait(
        `document.querySelector('.bw-folder-card .bw-folder-count')?.textContent.trim() === '1'`,
    );

    // Enter folder, verify filtered content, Escape returns to root.
    await page.click({ selector: ".bw-folder-card" });
    await wait(
        `document.querySelector('[data-part="bot-home-breadcrumb"]')?.textContent.includes('Trimestre')`,
    );
    assert.equal(
        await read(`Boolean(document.querySelector('.bw-card[data-session-id="${artChild}"]'))`),
        true,
    );
    assert.equal(
        await read(`Boolean(document.querySelector('.bw-card[data-session-id="${chatChild}"]'))`),
        false,
    );
    await page.press("Escape");
    await wait(
        `!document.querySelector('[data-part="bot-home-breadcrumb"]') && Boolean(document.querySelector('.bw-folder-card'))`,
    );

    // The pinned artifact opens the displayed version without navigating away from Bot Home.
    await tap(`.bw-card[data-session-id="${artChild}"] button[aria-label^="Preview "]`);
    await wait(
        `document.querySelector('.bw-sheet-artifact .bw-artifact-ver')?.textContent === 'v2'`,
    );
    await tap(`.bw-sheet-artifact button`);
    await wait(
        `document.querySelector('.artifact-panel iframe')?.getAttribute('src')?.split('?')[0] === '/a/${artChild}/brief-1/2'`,
    );
    await tap(`.artifact-panel button[aria-label="Close"]`);
    await wait(
        `!document.querySelector('.artifact-panel') && location.pathname === '/s/draft/${anchor}'`,
    );

    // Reload verifies server persistence.
    await page.reload();
    await wait(
        `document.querySelector('.bw-folder-card .bw-folder-name')?.textContent === 'Trimestre'`,
    );
    await wait(`Boolean(document.querySelector('.bw-card[data-session-id="${artChild}"]'))`);

    // 3b. Portada overflow menu (Move to folder + Rename), inline Archive + Undo, Preview Archive, and Infinite guard.
    assert.equal(
        await read(
            `Boolean(document.querySelector('.bw-card.is-infinite .sa-more, .bw-card.is-infinite [aria-label^="Archive"]'))`,
        ),
        false,
    );
    await tap(`.bw-card[data-session-id="${chatChild}"] .sa-more`);
    await wait(`Boolean(document.querySelector('.sb-menu[role="menu"]'))`);
    // Desktop overflow menu hides mobile-only folded items (Preview / Pin stay inline only).
    assert.deepEqual(
        await read<string[]>(
            `[...document.querySelectorAll('.sb-menu [role="menuitem"]')].filter((el) => el.checkVisibility()).map((el) => el.textContent.trim())`,
        ),
        ["Rename", "Copy link"],
    );
    await page.evaluate(`
        [...document.querySelectorAll('.sb-menu [role="menuitemradio"]')]
            .find((el) => el.textContent.trim() === 'Trimestre')
            .click();
    `);
    await wait(
        `document.querySelector('.bw-folder-card .bw-folder-count')?.textContent.trim() === '2'`,
    );
    // Keyboard ArrowDown inside open menu and Escape restoring trigger focus.
    await page.evaluate(
        `document.querySelector('.bw-card[data-session-id="${chatChild}"] .sa-more').focus()`,
    );
    await page.press("Enter");
    await wait(`Boolean(document.querySelector('.sb-menu[role="menu"]'))`);
    await page.press("ArrowDown");
    await wait(`Boolean(document.activeElement?.closest('.sb-menu[role="menu"]'))`);
    await page.press("Escape");
    await wait(
        `!document.querySelector('.sb-menu[role="menu"]') && document.activeElement === document.querySelector('.bw-card[data-session-id="${chatChild}"] .sa-more')`,
    );
    await tap(`.bw-card[data-session-id="${chatChild}"] .sa-more`);
    await wait(`Boolean(document.querySelector('.sb-menu[role="menu"]'))`);
    await page.evaluate(`
        [...document.querySelectorAll('.sb-menu [role="menuitem"]')]
            .find((el) => el.textContent.trim() === 'Rename')
            .click();
    `);
    await wait(`Boolean(document.querySelector('.sheet-host:not(.leaving) input'))`);
    await page.evaluate(`
        const input = document.querySelector('.sheet-host:not(.leaving) input');
        input.value = 'Weekly metrics v2';
        input.dispatchEvent(new Event('input', { bubbles: true }));
    `);
    await tap(`.sheet-host:not(.leaving) .button.primary`);
    await wait(
        `document.querySelector('.bw-card[data-session-id="${chatChild}"] .bw-card-title')?.textContent.trim() === 'Weekly metrics v2'`,
    );
    await tap(`.bw-card[data-session-id="${chatChild}"] button[aria-label^="Archive "]`);
    await wait(`!document.querySelector('.bw-card[data-session-id="${chatChild}"]')`);
    await wait(
        `document.querySelector('.bw-folder-card .bw-folder-count')?.textContent.trim() === '1'`,
    );
    await tap(`.notice.acts`);
    await wait(`Boolean(document.querySelector('.bw-card[data-session-id="${chatChild}"]'))`);
    await wait(
        `document.querySelector('.bw-folder-card .bw-folder-count')?.textContent.trim() === '2'`,
    );
    await tap(`.bw-card[data-session-id="${chatChild}"] button[aria-label^="Preview "]`);
    await wait(`Boolean(document.querySelector('.bot-subsheet'))`);
    await page.evaluate(`
        [...document.querySelectorAll('.bot-subsheet .sheet-actions button')]
            .find((el) => el.textContent.trim() === 'Archive')
            .click();
    `);
    await wait(
        `!document.querySelector('.bot-subsheet') && !document.querySelector('.bw-card[data-session-id="${chatChild}"]')`,
    );
    await tap(`.notice.acts`);
    await wait(`Boolean(document.querySelector('.bw-card[data-session-id="${chatChild}"]'))`);

    // 3c. ProfileSessionsSheet ("All N sessions") reflects the unified Bot Home + sidebar pin immediately and round-trips unpin -> pin.
    await tap(`.topbar button[aria-label="Work sessions"]`);
    await wait(`Boolean(document.querySelector('.profile-sessions-sheet .profile-chat-actions'))`);
    await wait(
        `document.querySelector('.profile-sessions-sheet .profile-chat-actions button[aria-label="Unpin Release brief"]')?.getAttribute('aria-pressed') === 'true'`,
    );
    await tap(
        `.profile-sessions-sheet .profile-chat-actions button[aria-label="Unpin Release brief"]`,
    );
    await wait(
        `document.querySelector('.profile-sessions-sheet .profile-chat-actions button[aria-label="Pin Release brief"]')?.getAttribute('aria-pressed') === 'false'`,
    );
    await tap(
        `.profile-sessions-sheet .profile-chat-actions button[aria-label="Pin Release brief"]`,
    );
    await wait(
        `document.querySelector('.profile-sessions-sheet .profile-chat-actions button[aria-label="Unpin Release brief"]')?.getAttribute('aria-pressed') === 'true'`,
    );
    assert.equal(
        await read<boolean>(
            `Object.values((await import('/sessions/stream/store.js')).store.state.sidebarLayout?.pinnedSessions ?? {}).some((ids) => ids.includes(${artChild}))`,
        ),
        true,
    );
    // Bulk Edit in ProfileSessionsSheet (#6): selecting pinned session requires inline confirmation.
    await tap(`[data-part="profile-sessions-edit"]`);
    await wait(
        `document.querySelectorAll('.profile-sessions-sheet [data-part="bulk-check"]').length >= 2`,
    );
    await tap(`.profile-sessions-sheet .profile-chat-select[data-session-id="${artChild}"]`);
    await wait(
        `document.querySelector('.profile-sessions-sheet .bulk-select-archive')?.textContent.trim() === 'Archive (1)'`,
    );
    await tap(`.profile-sessions-sheet .bulk-select-archive`);
    await wait(
        `Boolean(document.querySelector('.profile-sessions-sheet [role="alertdialog"]')?.textContent.includes('pinned'))`,
    );
    await tap(`.profile-sessions-sheet .bulk-select-cancel`);
    await tap(`.profile-sessions-sheet .bulk-select-done`);
    await wait(`!document.querySelector('.profile-sessions-sheet [data-part="bulk-select-bar"]')`);
    await tap(`.profile-sessions-sheet button[aria-label="Close"]`);
    await wait(`!document.querySelector('.profile-sessions-sheet')`);

    // Bulk Edit in All Sessions (#6) + UX-4a rules (groupRoom excluded, busy/pinned confirm).
    await tap(`[data-part="pane-tabs"] button[aria-label="Sessions"]`);
    await wait(`Boolean(document.querySelector('[data-part="sessions-edit-toggle"]'))`);
    await tap(`[data-part="sessions-edit-toggle"]`);
    await wait(`Boolean(document.querySelector('[data-part="bulk-select-bar"]'))`);
    assert.deepEqual(
        await read(`(await import('/sessions/list/session-actions.js')).analyzeBulkArchive(
            [
                { id: 1, groupRoom: { groupId: 'g1' } },
                { id: 2, bot: { id: 'om', main: true } },
                { id: 3, busy: true },
                { id: 4 },
            ],
            { isPinnedFn: (s) => s.id === 4 },
        )`),
        { ids: [3, 4], activeCount: 1, pinnedCount: 1, needsConfirm: true },
    );
    await tap(`[data-part="bulk-select-bar"] .bulk-select-done`);
    await wait(`!document.querySelector('[data-part="bulk-select-bar"]')`);
    await tap(`[data-part="pane-tabs"] button[aria-label="Bots"]`);

    // The hop is over: header face back, traveller gone, and its face detached from the shared renderer.
    const landed = `Boolean(document.querySelector('.topbar .topbar-face')) && !document.documentElement.dataset.botLanding && !document.querySelector('.bot-flight-overlay')`;
    const countHops = `window.__hops = 0; new MutationObserver((records) => { window.__hops += records.flatMap((r) => [...r.addedNodes]).filter((n) => n.classList?.contains('bot-flight-overlay')).length; }).observe(document.body, { childList: true });`;
    const leakedFaces = `(await import('/faces/robot/renderer.js')).atlasStats().attached - document.querySelectorAll('.nadi-face-robot canvas').length`;

    // 4. Mobile 390x844 layout check: Preview & Pin fold into ⋯ while Archive stays inline; Escape closes menu cleanly.
    await page.setViewport(VIEWPORTS.mobile);
    await wait(`document.documentElement.scrollWidth <= window.innerWidth + 1`);
    assert.deepEqual(
        await read<{ preview: boolean; pin: boolean; archive: boolean; more: boolean }>(`{
            preview: document.querySelector('.bw-card[data-session-id="${artChild}"] button[aria-label^="Preview "]').checkVisibility(),
            pin: document.querySelector('.bw-card[data-session-id="${artChild}"] button[aria-label="Unpin from bot home"]').checkVisibility(),
            archive: document.querySelector('.bw-card[data-session-id="${artChild}"] button[aria-label^="Archive "]').checkVisibility(),
            more: document.querySelector('.bw-card[data-session-id="${artChild}"] .sa-more').checkVisibility(),
        }`),
        { preview: false, pin: false, archive: true, more: true },
    );
    await tap(`.bw-card[data-session-id="${artChild}"] .sa-more`);
    await wait(`Boolean(document.querySelector('.sb-menu[role="menu"]'))`);
    assert.deepEqual(
        await read<string[]>(
            `[...document.querySelectorAll('.sb-menu [role="menuitem"]')].filter((el) => el.checkVisibility()).map((el) => el.textContent.trim())`,
        ),
        ["Preview", "Unpin from bot home", "Rename", "Copy link"],
    );
    // Phone system Back (useBack) dismisses ⋯ without leaving Bot Home.
    await wait(`(history.state?.pocket?.layers ?? 0) === 1`);
    await page.evaluate(`history.back()`);
    await wait(
        `!document.querySelector('.sb-menu[role="menu"]') && location.pathname === '/s/draft/${anchor}'`,
    );
    await tap(`.bw-card.is-infinite`);
    await wait(`location.pathname === '/s/${anchor}'`);
    await wait(landed);

    // 5. Submit from ordinary portada: flight finishes cleanly and topbar-face is never left hidden.
    await page.setViewport(VIEWPORTS.desktop);
    await page.navigate(`${base}/s/draft/${anchor}`);
    await wait(`document.querySelector('#first-bot-message')?.readOnly === false`);
    await page.evaluate(`document.querySelector('#first-bot-message').focus()`);
    await page.type(undefined, "Launch with flight");
    await page.evaluate(countHops);
    // The page change is held back for a moment: the composer takes no input in that gap (no second send).
    await page.evaluate(
        `document.startViewTransition = (change) => { setTimeout(change, 130); return { ready: Promise.resolve(), finished: Promise.resolve(), skipTransition() {} }; };
        document.querySelector('[data-part="profile-draft"] button[type="submit"]').click();
        while (!document.querySelector('.bot-flight-overlay')) await new Promise((r) => setTimeout(r, 2));
        window.__gap = { inert: document.querySelector('.profile-draft-wrap')?.inert, draft: location.pathname.startsWith('/s/draft/') };`,
    );
    assert.deepEqual(await read(`window.__gap`), { inert: true, draft: true });
    await wait(`/^\\/s\\/\\d+$/.test(location.pathname) && location.pathname !== '/s/${anchor}'`);
    await wait(landed);

    assert.equal(await read(`window.__hops`), 1);
    await wait(`${leakedFaces} === 0`);

    await checkTabbedFlight(page, base, anchor, artChild, leakedFaces);
    await checkOmPortada(page, app, base, omAnchor);

    // 7. Settings -> Appearance motion gardening: Motion + Special animations + Bot launch animation.
    await page.evaluate(`(await import('/sessions/stream/store.js')).openSettings('appearance')`);
    await wait(`Boolean(document.querySelector('.settings-motion-group'))`);
    const groupText = await read<string>(
        `document.querySelector('.settings-motion-group').textContent`,
    );

    assert.match(groupText, /Motion and animations/);
    assert.match(groupText, /Special animations/);
    assert.match(groupText, /Bot launch animation/);

    // Switch Motion to Reduced -> Bot launch becomes disabled and html[data-bot-launch="off"].
    await tap(`.settings-motion-group [aria-label="Motion"] button:nth-child(3)`);
    await wait(`document.documentElement.dataset.botLaunch === 'off'`);
    assert.equal(
        await read(
            `document.querySelector('.settings-motion-group [aria-label="Bot launch animation"] button').disabled`,
        ),
        true,
    );

    const errors = page.logs().filter(({ level }) => level === "error");

    assert.deepEqual(errors, []);
});

async function openAppearanceFixture(t: TestContext, name: string, flags: string[] = []) {
    const app = await openApp(scriptedModel(), join(root, name), undefined, {
        mainBot: true,
    });
    const chrome = makeBrowsers(`${name}-browser`, false, flags);
    const listen = { host: "127.0.0.1", port: 0 };
    const server = createServer(createHandler({ app, listen, localOwner: true, restart() {} }));

    t.after(async () => {
        await chrome.closeAll({ final: true });
        server.closeAllConnections();
        server.close();
        await app.close();
    });
    await new Promise<void>((resolve) => server.listen(0, listen.host, resolve));
    const port = (server.address() as { port: number }).port;
    const om = app.bots.list().find(({ bot }) => bot.main)!.conversationId;
    const page = await chrome.open(1);

    await page.setViewport(VIEWPORTS.desktop);

    return { app, page, om, url: `http://${listen.host}:${port}/s/${om}` };
}

test("robot pose and gesture previews stay local and respect motion settings", async (t) => {
    const { page, url } = await openAppearanceFixture(t, "look-preview");
    const { read, wait, tap } = controls(page);

    await page.navigate(url);
    const panel = `.look-panel:not(.leaving)`;
    const preview = `document.querySelector('${panel} .look-stage-face .nadi-face')`;
    const pose = `${preview}.dataset.state`;
    const primary = `document.querySelector('${panel} .button.primary')`;
    const stage = `document.querySelector('${panel} .look-stage-face canvas')`;
    const realFace = `document.querySelector('.topbar .topbar-face .nadi-face').dataset.state`;

    const pickPose = async (value: string) => {
        await page.evaluate(`const select = document.querySelector('${panel} select');
            select.value = ${JSON.stringify(value)}; select.dispatchEvent(new Event('change', { bubbles: true }));`);
        await wait(`${pose} === ${JSON.stringify(value)}`);
    };

    const settings = (prefs: object) =>
        page.evaluate(`(await import('/appearance/theme.js')).setPrefs(${JSON.stringify(prefs)})`);

    await tap(".look-topbar-button");
    await tap(`${panel} .chip-set-cat-toggle`);
    const initial = await read(realFace);

    for (const state of ["working", "waiting", "done", "error", "asleep", "idle"]) {
        await pickPose(state);
    }

    await pickPose("working");
    await tap(`${panel} [aria-label="Gestures"] button:nth-child(3)`);
    await wait(`${pose} === 'idle'`);
    await tap(`${panel} [aria-label="Om gestures"] button:nth-child(2)`);
    await wait(`${pose} === 'working'`);
    await tap(`${panel} [aria-label="Om gestures"] button:last-child`);
    await wait(`${pose} === 'done'`);
    assert.equal(await read(`${primary}.disabled`), true);
    assert.equal(await read(realFace), initial);

    await settings({ specialAnimations: false });
    const button = (label: string) =>
        `Array.from(document.querySelectorAll('${panel} .look-preview-actions button')).find(el => el.textContent.trim() === '${label}')`;

    await wait(
        `${button("Dizzy")}.disabled && !${button("Boop")}.disabled && ${button("Burst")}.disabled`,
    );
    await settings({ motion: "reduced" });
    await wait(`${button("Boop")}.disabled`);
    await pickPose("waiting");
    await page.evaluate(`document.querySelector('${panel} .look-scroll').scrollTop = 0`);
    await wait(`${preview}.style.getPropertyValue('--ring') === 'rgb(255,184,64)'`);
    const angle = `${stage}.toDataURL()`;

    await page.evaluate(`window.originalAngle = ${angle}`);
    await tap(`${panel} [aria-label="Rotate left"]`);
    await wait(`${angle} !== window.originalAngle`);
    await page.evaluate(`window.turnedAngle = ${angle}`);
    await tap(`${panel} .look-angle-reset`);
    await wait(`${angle} !== window.turnedAngle && ${pose} === 'waiting' && ${primary}.disabled`);
    await tap(`${panel} [aria-label="Close appearance"]`);
    await tap(".look-topbar-button");
    await wait(`${pose} === 'idle'`);
    assert.equal(
        await read(
            `document.querySelector('${panel} .chip-set-cat-toggle').getAttribute('aria-expanded')`,
        ),
        "false",
    );
});

test("Classic eyes redraw without WebGL, survive reopening and edits, and Randomize stays a draft", async (t) => {
    const { app, page, om, url } = await openAppearanceFixture(t, "look-dice", ["--disable-webgl"]);
    const stored = () => app.sessionMeta(om)?.bot;

    await app.bots.update(owner(app), om, {
        avatar: { style: "classic", accessory: "om", animated: false },
    });
    const { read, tap, wait } = controls(page);
    const panel = `.look-panel:not(.leaving)`;
    const query = (selector: string) => `document.querySelector('${panel} ${selector}')`;
    const activeEyes = query('[aria-label="Eyes"] button[aria-pressed="true"]');
    const canvas = query(".look-stage-face canvas");
    const customize = `${panel} [role="tab"]:last-child`;

    const save = async () => {
        await tap(`${panel} .button.primary:not(:disabled)`);
        await wait(`!document.querySelector('${panel}')`);
    };

    await page.navigate(url);
    assert.equal(
        await read(`document.createElement('canvas').getContext('webgl2') === null`),
        true,
    );
    await tap(".look-topbar-button");
    await tap(customize);
    await wait(
        `${canvas}.getContext('2d').getImageData(0,0,${canvas}.width,${canvas}.height).data.some(Boolean)`,
    );
    assert.equal(await read(`${activeEyes}.textContent.trim()`), "Bars");
    await page.evaluate(`window.bars = ${canvas}.toDataURL()`);
    await tap(`${panel} [aria-label="Eyes"] button:last-child`);
    await wait(`${activeEyes}.textContent.trim() === 'Dots'`);
    await wait(`${canvas}.toDataURL() !== window.bars`);
    await save();
    assert.equal(stored()?.avatar?.eyes, "dots");

    await tap(".look-topbar-button");
    await tap(customize);
    assert.equal(await read(`${activeEyes}.textContent.trim()`), "Dots");
    await tap(`${panel} [role="tab"]:first-child`);
    await tap(`${panel} [role="switch"][aria-label="Animated"]`);
    await tap(`${panel} [data-style="terminal"]`);
    await tap(customize);
    assert.equal(await read(`!${query('[aria-label="Eyes"]')}`), true);
    await save();
    assert.deepEqual(stored()?.avatar, {
        style: "terminal",
        shell: "color",
        accessory: "om",
        eyes: "dots",
        animated: true,
    });

    const before = structuredClone(stored());
    const color = `${query('[aria-label="Custom color"]')}.value`;
    const randomize = `Array.from(document.querySelectorAll('${panel} button')).find(el => el.textContent.trim() === 'Randomize')`;

    await tap(".look-topbar-button");

    for (let i = 0; i < 3; i += 1) {
        const previous = await read(color);

        await page.evaluate(`const original = Math.random;
            try { Math.random = () => 0; ${randomize}.click(); }
            finally { Math.random = original; }`);
        await wait(`${color} !== ${JSON.stringify(previous)}`);
    }

    assert.deepEqual(stored(), before);
    const rolledColor = await read(color);

    await save();
    assert.equal(stored()?.color, rolledColor);
    assert.deepEqual(stored()?.avatar, {
        style: "classic",
        shell: "color",
        accessory: "om",
        eyes: "bars",
        animated: true,
    });
});

async function checkTabbedFlight(
    page: BrowserPage,
    base: string,
    anchor: ConversationId,
    target: ConversationId,
    leakedFaces: string,
) {
    const { read, tap, wait } = controls(page);

    const expectJump = async (faceSelector: string) => {
        await page.navigate(`${base}/s/draft/${anchor}`);
        await tap(`.bw-card[data-session-id="${target}"]`);
        await wait(
            `(document.querySelector('.bot-flight-overlay')?.getAnimations().length ?? 0) > 0`,
        );
        assert.equal(
            await read(
                `getComputedStyle(document.querySelector(${JSON.stringify(faceSelector)})).opacity`,
            ),
            "0",
        );
        await wait(
            `!document.documentElement.dataset.botLanding && !document.querySelector('.bot-flight-overlay')`,
        );
        assert.equal(
            await read(
                `getComputedStyle(document.querySelector(${JSON.stringify(faceSelector)})).opacity`,
            ),
            "1",
        );
        await wait(`${leakedFaces} === 0`);
    };

    // Mobile carousel (2+ open tabs): hops into active slide's face.
    await page.setViewport(VIEWPORTS.mobile);
    await expectJump(
        `.topbar.has-carousel .chat-slide.current[data-id="${target}"] .chat-tab-face`,
    );

    // Desktop split panes: hops into active pane's selected tab face.
    await page.setViewport(VIEWPORTS.desktop);
    await page.evaluate(`(await import('/sessions/panes/panes.js')).openBeside(${anchor})`);
    await wait(`document.querySelectorAll('.session-pane').length === 2`);
    await expectJump(
        `.session-pane[data-active][data-id="${target}"] .pane-tab-item.selected[data-tab-id="${target}"] .pane-head-face`,
    );

    // Narrow desktop split panes (<848px container): faceless .session-pane-tabs aborts without jumping or hanging.
    await page.setViewport({ ...VIEWPORTS.desktop, width: 800, height: 800 });
    await page.navigate(`${base}/s/draft/${anchor}`);
    await page.evaluate(`window.__jumped = false; const a = Element.prototype.animate; Element.prototype.animate = function (...args) {
        if (this.classList?.contains('bot-flight-overlay')) window.__jumped = true;
        return a.apply(this, args);
    };`);
    await tap(`.bw-card.is-infinite`);
    await wait(
        `location.pathname === '/s/${anchor}' && (document.querySelector('.session-pane-tabs')?.getBoundingClientRect().height ?? 0) > 0`,
    );
    await wait(
        `!document.documentElement.dataset.botLanding && !document.querySelector('.bot-flight-overlay')`,
    );
    assert.equal(await read(`window.__jumped`), false);
    await page.evaluate(
        `localStorage.removeItem('nadi.panes.v2'); localStorage.removeItem('nadi.panes.v1');`,
    );
}

async function checkOmPortada(
    page: BrowserPage,
    app: Awaited<ReturnType<typeof openApp>>,
    base: string,
    anchor: ConversationId,
) {
    const { read, tap, wait } = controls(page);
    const before = await app.transcripts.allEntries(anchor, false);

    await page.setViewport(VIEWPORTS.mobile);
    await page.evaluate(`(await import('/appearance/theme.js')).setPrefs({ omOpensDraft: true })`);

    const openFromHero = async () => {
        await page.navigate(`${base}/`);
        await tap('[role="tab"][aria-label="Bots"]');
        await tap(".bot-main");
        await wait(`location.pathname === '/s/draft/${anchor}'`);
    };

    await openFromHero();
    await tap(".bw-card.is-infinite");
    await wait(`location.pathname === '/s/${anchor}'`);
    await openFromHero();
    const sessionsBefore = Object.keys(app.sessionCatalogue()).length;

    await tap(".profile-draft .model-chip");
    await wait(`Boolean(document.querySelector('.model-menu'))`);
    assert.equal(
        await read(`location.pathname`),
        `/s/draft/${anchor}`,
        "opening model picker in pre-session stays on draft",
    );
    assert.equal(
        Object.keys(app.sessionCatalogue()).length,
        sessionsBefore,
        "opening model picker in pre-session creates no empty session",
    );
    await tap(".model-menu .pop-menu-row");
    await wait(`!document.querySelector('.model-menu')`);
    assert.equal(
        await read(`location.pathname`),
        `/s/draft/${anchor}`,
        "picking model in pre-session stays on draft without creating a session",
    );
    assert.equal(Object.keys(app.sessionCatalogue()).length, sessionsBefore);
    await page.type({ selector: "#first-bot-message" }, "Hello Om from portada");
    await tap('[data-part="profile-draft"] button[type="submit"]:enabled');
    await wait(`/^\\/s\\/\\d+$/.test(location.pathname) && location.pathname !== '/s/${anchor}'`);
    const id = (await read<number>(`Number(location.pathname.split('/').pop())`)) as ConversationId;

    assert.equal(app.sessionMeta(id)?.profileSession?.anchor, Number(anchor));
    assert.deepEqual(await app.transcripts.allEntries(anchor, false), before);
}
