// The Schedules sheet marks the schedules of an archived session, and archiving says what keeps running.
import { context, newSession, owner, scriptedModel, until } from "../../helpers.ts";
import { real, uiFixture } from "../../ui.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { VIEWPORTS } from "../../../src/server/browser/viewport.ts";
import { ScheduleDoc } from "../../../src/server/storage/docs.ts";

const ui = uiFixture({ model: scriptedModel(() => fauxAssistantMessage([fauxText("done")])) });
const { inPage } = ui;

test("a schedule of an archived session is marked in the Schedules sheet", real, async () => {
    const { app, base, page } = ui;
    const id = await newSession(app);

    await app.commands.schedule(id, owner(app), { when: "every 20m ping", zone: "UTC" });
    await app.commands.updateSession(id, owner(app), { archived: true });
    await page.setViewport(VIEWPORTS.desktop);
    await page.navigate(`${base}/s/${id}`);
    await until(
        async () =>
            await inPage<boolean>(`
                const { store, openSheet } = await import("/sessions/stream/store.js");
                if (store.state.sessions.length === 0) return JSON.stringify(false);
                openSheet({ type: "schedules" });
                return JSON.stringify(document.querySelector(".schedule") !== null);
            `),
        "the sheet",
        20_000,
    );
    assert.match(
        await inPage<string>(
            `return JSON.stringify(document.querySelector(".schedule").textContent)`,
        ),
        /session archived/,
    );
});

test("the sheet reports gate and refresh failures without losing run history", real, async () => {
    const { app, base, page } = ui;
    const id = await newSession(app);
    const repeat = await app.commands.schedule(id, owner(app), { when: "every 20m ping" });

    await page.navigate(`${base}/s/${id}`);
    await until(
        async () =>
            await inPage<boolean>(`
                const { actions, openSheet, store } = await import("/sessions/stream/store.js");
                if (!store.state.view.schedules.some(s => s.id === "${repeat.id}")) {
                    return JSON.stringify(false);
                }
                const fail = async () => { throw new Error("offline"); };
                let loaded = false;
                actions.gates = fail;
                actions.scheduleRuns = async () => {
                    if (loaded) { return fail(); }
                    loaded = true;
                    return { runs: { "${repeat.id}": [{ at: Date.now(), status: "done" }] } };
                };
                actions.runSchedule = async () => ({});
                openSheet({ type: "schedules" });
                return JSON.stringify(true);
            `),
        "open schedules",
    );
    await until(
        async () =>
            await inPage<boolean>(`
            if (!document.querySelector(".schedule-run")) { return JSON.stringify(false); }
            document.querySelector(".schedule-actions button").click();
            return JSON.stringify(true);
        `),
        "refresh after Run now",
    );
    await until(
        async () =>
            await inPage<boolean>(`
            const errors = [...document.querySelectorAll('[role="alert"]')].map(e => e.textContent).join(" ");
            return JSON.stringify(/gate/i.test(errors) && /run history/i.test(errors));
        `),
        "both load failures",
    );
    assert.match(
        await inPage<string>(`
            return JSON.stringify(document.querySelector(".schedule-run")?.textContent ?? "");
        `),
        /done/,
    );
});

test("archiving a session with a repeating schedule says it keeps running", real, async () => {
    const { app, base, page } = ui;
    const id = await newSession(app);

    await app.commands.schedule(id, owner(app), { when: "every 30m pong", zone: "UTC" });
    await page.navigate(`${base}/`);
    await until(
        async () =>
            await inPage<boolean>(`
                const { store } = await import("/sessions/stream/store.js");
                return JSON.stringify(store.state.sessions.some((each) => each.id === ${JSON.stringify(id)}));
            `),
        "the session listed",
        20_000,
    );
    const notices = await inPage<string[]>(`
        const { store } = await import("/sessions/stream/store.js");
        const { setArchived } = await import("/sessions/list/sessions.js");
        await setArchived([${JSON.stringify(id)}], true);
        return JSON.stringify(store.state.notices.map((notice) => notice.message));
    `);

    assert.ok(
        notices.some((message) => /keeps 1 repeating schedule running/.test(message)),
        notices.join(" | "),
    );
});

test("the Schedules sheet says how often a repeat skipped its time", real, async () => {
    const { app, base, page } = ui;
    const id = await newSession(app);
    const repeat = await app.commands.schedule(id, owner(app), {
        when: "every 20m skipping",
        zone: "UTC",
    });

    // As the scheduler leaves it after two times whose last message still waited in the queue.
    await app.harness.commit(async (tx) => {
        const item = (await tx.doc(ScheduleDoc, id)).items[repeat.id]!;

        item.skipped = 2;
        item.skippedAt = Date.now();
    }, context);
    await page.setViewport(VIEWPORTS.desktop);
    await page.navigate(`${base}/s/${id}`);
    await until(
        async () =>
            await inPage<boolean>(`
                const { store, openSheet } = await import("/sessions/stream/store.js");
                if (store.state.sessions.length === 0) {
                    return JSON.stringify(false);
                }

                openSheet({ type: "schedules" });
                return JSON.stringify(document.querySelector('[data-part="schedule-skipped"]') !== null);
            `),
        "the skips",
        20_000,
    );
    assert.match(
        await inPage<string>(
            `return JSON.stringify(document.querySelector('[data-part="schedule-skipped"]').textContent)`,
        ),
        /Skipped 2 times, last .*: its last message still waits in the queue/,
    );
    await app.harness.commit(async (tx) => {
        const item = (await tx.doc(ScheduleDoc, id)).items[repeat.id]!;

        item.skipped = 3;
        item.skipReason = "this session reached its $1.00 spend limit";
    }, context);
    await until(
        () =>
            inPage<boolean>(`
            const line = document.querySelector('[data-part="schedule-skipped"]').textContent;
            return JSON.stringify(line.includes("Skipped 3 times") && line.includes("$1.00 spend limit"));
        `),
        "the latest spend skip to replace the queue reason",
    );
});

test(
    "Run now and Run early reuse only uncertain requests for the same occurrence",
    real,
    async () => {
        const id = await newSession(ui.app);

        await ui.page.navigate(`${ui.base}/s/${id}`);
        assert.ok(await ui.page.waitFor({ selector: ".composer textarea" }));
        const keys = await inPage<string[]>(`
        const { actions } = await import('/sessions/stream/store.js');
        const keys = [], statuses = [503,200,409,200,503,200,200];
        const original = window.fetch;
        window.fetch = async (url,init) => {
            if (!url.includes('/schedules/example/run')) { return original(url,init); }
            keys.push(init.headers['Idempotency-Key']);
            return Response.json({}, {status:statuses.shift()});
        };
        const now = () => actions.runSchedule('example');
        const early = at => actions.runRoutineEarly(${id},'example',at);
        await now().catch(() => {});
        await actions.runScheduleIn(${id},'example');
        await now().catch(() => {});
        await now();
        await early(123).catch(() => {});
        await early(456);
        await early(123);
        window.fetch = original;
        return JSON.stringify(keys);
    `);

        assert.equal(keys.length, 7);
        assert.ok(keys.every(Boolean));
        assert.equal(keys[0], keys[1]);
        assert.equal(keys[4], keys[6]);
        assert.equal(new Set(keys).size, 5);
    },
);
