// A solo owner reaches Pinned & notes from the conversation menu; with company, the menu keeps its one Chat row.
import assert from "node:assert/strict";
import { test } from "node:test";
import { VIEWPORTS } from "../../../src/server/browser/viewport.ts";
import { newSession, until } from "../../helpers.ts";
import { real, uiFixture } from "../../ui.ts";

const ui = uiFixture();
const see = (condition: string, label: string) =>
    until(() => ui.inPage<boolean>(`return JSON.stringify(Boolean(${condition}));`), label, 15_000);
const rows = `JSON.stringify([...document.querySelectorAll('.act-menu .pop-row')].map((row) => row.textContent))`;

async function openMenu(id: number) {
    await ui.page.navigate(`${ui.base}/s/${id}`);
    await see(`document.querySelector('.topbar [aria-label="Menu"]')`, "the menu button");
    await ui.page.evaluate(`document.querySelector('.topbar [aria-label="Menu"]').click()`);
    await see("document.querySelector('.act-menu')", "the menu");

    return JSON.parse(await ui.page.evaluate(rows)) as string[];
}

test(
    "alone, the menu opens Pinned on both layouts; with a guest, the Chat row stays alone",
    real,
    async () => {
        await ui.ready;
        const id = await newSession(ui.app);

        for (const viewport of [VIEWPORTS.desktop, VIEWPORTS.mobile]) {
            await ui.page.setViewport(viewport);
            const solo = await openMenu(id);

            assert.equal(solo.filter((row) => row.includes("Pinned & notes")).length, 1);
            assert.ok(!solo.some((row) => row.includes("Chat with people here")));
            await ui.page.evaluate(
                `[...document.querySelectorAll('.act-menu .pop-row')].find((row) => row.textContent.includes('Pinned & notes')).click()`,
            );
            await see(
                `document.querySelector('.people-content .tabs button.on')?.textContent.startsWith('Pinned')`,
                "Pinned tab",
            );
            assert.equal(
                await ui.page.evaluate(`Boolean(document.activeElement?.closest('.chat-compose'))`),
                "false",
            );
        }

        ui.app.config.addUser("Guest", "guest");
        await ui.page.setViewport(VIEWPORTS.desktop);
        const company = await openMenu(id);

        assert.equal(company.filter((row) => row.includes("Chat with people here")).length, 1);
        assert.ok(!company.some((row) => row.includes("Pinned & notes")));
    },
);
