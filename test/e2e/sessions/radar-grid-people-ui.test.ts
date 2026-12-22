import assert from "node:assert/strict";
import { before, beforeEach, test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { RadarDoc } from "../../../src/server/extensions/nadi-radar.ts";
import { upsertCard } from "../../../src/server/extensions/nadi-radar/cards.ts";
import {
    context,
    lastText,
    loadTools,
    newSession,
    say,
    scriptedModel,
    until,
} from "../../helpers.ts";
import { MOUSE, real, signInAs, uiFixture } from "../../ui.ts";

const tall = `<!doctype html><style>
    body { margin: 0; height: 1100px }
    @media (min-width: 700px) { body { height: 460px } }
</style><body><script>
    addEventListener('message', ({ data }) => {
        if (data !== 'measure') return;
        const root = document.documentElement;
        window.scrollTo(0, 100);
        parent.postMessage({ height: root.clientHeight, scroll: root.scrollHeight,
            overflow: root.scrollWidth - root.clientWidth, y: scrollY }, '*');
    });
</script>`;
const ui = uiFixture({
    args: MOUSE,
    model: scriptedModel(
        (request) =>
            lastText(request as never).role === "user"
                ? fauxAssistantMessage(
                      [
                          fauxToolCall("artifact", { id: "bolsa", title: "Bolsa", content: tall }),
                          fauxToolCall("artifact", {
                              id: "all-six",
                              title: "All six",
                              content: "<p>Six</p>",
                          }),
                          fauxToolCall("artifact", {
                              id: "counter",
                              title: "Counter",
                              content: `<style>.box{padding:12px 12px 12.6px;margin:0 0 14px;border-radius:12px}</style><div class="box"><button>Counter</button><div id="extra"></div></div><script>addEventListener('message', e => { if(e.data==='probe') parent.postMessage('running','*'); if(e.data==='grow') document.getElementById('extra').style.height='180.4px'; if(e.data==='fit') { const r=document.documentElement; parent.postMessage({ fit: true, height: r.clientHeight, scroll: r.scrollHeight }, '*'); } })</script>`,
                          }),
                      ],
                      { stopReason: "toolUse" },
                  )
                : fauxAssistantMessage("Done."),
        { pace: false },
    ),
});
const desktop = { width: 1280, height: 800, scale: 1, mobile: false };
const mobile = { width: 390, height: 844, scale: 1, mobile: true };
const see = (condition: string, label: string) =>
    until(() => ui.inPage<boolean>(`return JSON.stringify(Boolean(${condition}));`), label, 15000);
const find = (selector: string) => `document.querySelector('${selector}')`;

const click = async (selector: string) => {
    await see(
        `${find(selector)} && ${find(selector)}.getAttribute('aria-disabled') !== 'true'`,
        selector,
    );
    await ui.page.evaluate(`${find(selector)}.click()`);
};

const widget = '.radar-grid [data-card-id="counter"]';
const privateCard = '.radar-grid [data-card-id="private"]';
const dashboard = '.radar-grid [data-card-id="bolsa"]';
const resize = '[data-part="radar-resize-btn"]';
const grip = '[data-part="radar-drag-handle"]';
const resizeHidden = `[...document.querySelectorAll('.radar-grid ${resize}, [data-part="radar-resize-handle"]')].every(el => !el.getClientRects().length)`;
let room: number;

before(async () => {
    await ui.ready;

    if (real.skip) {
        return;
    }

    const id = await newSession(ui.app);

    room = Number(id);
    await loadTools(ui.app, id, "artifact");
    await say(ui.app, id, "publish");
    await ui.app.harness.commit(async (tx) => {
        const doc = await tx.doc(RadarDoc);
        const by = { sessionId: room };
        const now = Date.now();

        upsertCard(
            doc,
            {
                title: "Private dashboard",
                pin: true,
                blocks: [
                    {
                        type: "action-bar",
                        actions: [
                            { id: "pin", kind: "pin", label: "Pin" },
                            { id: "run", kind: "custom", label: "Run" },
                        ],
                    },
                ],
            },
            by,
            "private",
            now - 1000,
        );
        upsertCard(
            doc,
            {
                title: "Bolsa",
                renderMode: "widget",
                artifactId: "bolsa",
                blocks: [
                    {
                        type: "action-bar",
                        actions: [
                            { id: "keep", kind: "pin", label: "Pin" },
                            { id: "hide", kind: "dismiss", label: "Ocultar" },
                            { id: "source", kind: "open-artifact", label: "Ver bolsa" },
                            {
                                id: "all",
                                kind: "open-artifact",
                                label: "Ver las seis juntas",
                                payload: "all-six",
                            },
                            { id: "chat", kind: "open-session", label: "Ir al chat" },
                        ],
                    },
                ],
            },
            by,
            "bolsa",
            now + 1000,
        );
        upsertCard(
            doc,
            {
                title: "Counter",
                summary: "Release checks",
                pin: true,
                renderMode: "widget",
                artifactId: "counter",
                blocks: [{ type: "key-value", rows: [{ label: "Stage", value: "Ready" }] }],
            },
            by,
            "counter",
            now,
        );
    }, context);
});

beforeEach(async () => {
    if (real.skip) {
        return;
    }

    await ui.app.harness.commit(async (tx) => {
        const doc = await tx.doc(RadarDoc);

        doc.cards.bolsa!.pinned = false;

        // Phone-only positions leave all three desktop slots implicit.
        for (const [order, key] of ["counter", "private", "bolsa"].entries()) {
            Object.assign(doc.cards[key]!, { layout: { order } });
        }
    }, context);
});

async function openDashboard(rightmost = false) {
    await ui.app.harness.commit(async (tx) => {
        const { cards } = await tx.doc(RadarDoc);

        cards.bolsa!.pinned = true;

        if (rightmost) {
            cards.counter!.layout = { row: 0, col: 0 };
            cards.private!.layout = { row: 0, col: 1 };
            cards.bolsa!.layout = { row: 0, col: 2 };
        }
    }, context);
    await ui.page.setViewport(desktop);
    await ui.page.navigate(`${ui.base}/`);
    await see(find(bar), "widget tools");
}

const centre = (selector: string) =>
    ui.inPage<{ x: number; y: number }>(`const el=${find(selector)};
    const {left,top,width,height}=el.getBoundingClientRect();
    const x=left+width/2, y=top+height/2;
    if (document.elementFromPoint(x,y)!==el) throw new Error('Covered: ${selector}');
    return JSON.stringify({x,y});`);

const at = (card: string, col: number, row: number, w = 1) =>
    `(tile => tile && getComputedStyle(tile).gridColumn === '${col + 1} / span ${w}' && getComputedStyle(tile).gridRowStart === '${row + 1}')(${find(card)}?.parentElement)`;

async function measure(condition: string, label: string) {
    await ui.page.evaluate("window.size = null");
    await see(`(window.running.postMessage('measure','*'), window.size && (${condition}))`, label);
}

const fitted = "size.scroll <= size.height + 2 && size.overflow <= 2 && size.y === 0";
const bar = `${dashboard} .radar-widget-bar`;

test("Feed promotes bot controls by destination, keeping custom actions below", real, async () => {
    await openDashboard();
    assert.deepEqual(
        await ui.inPage(`return JSON.stringify([...${find(bar)}.querySelectorAll('button[data-kind]:not([data-kind="expand"])')]
        .map(btn => [btn.dataset.kind, btn.title, btn.getAttribute('aria-label') === btn.title && !!btn.querySelector('svg')]));`),
        [
            ["pin", "Unpin", true],
            ["open-artifact", "Ver bolsa", true],
            ["open-artifact", "Ver las seis juntas", true],
            ["open-session", "Ir al chat", true],
            ["dismiss", "Ocultar", true],
        ],
    );
    assert.equal(
        await ui.page.evaluate(
            `!!${find(dashboard)}.querySelector('.radar-actions, .radar-blocks')`,
        ),
        "false",
    );
    assert.equal(
        await ui.page.evaluate(`${find(privateCard)}.querySelector('.radar-actions').textContent`),
        "Run",
    );
    await click(`${bar} [title="Ver las seis juntas"]`);
    await see(
        `(await import('/sessions/stream/store.js')).store.state.sheet?.target?.id === 'all-six'`,
        "other artifact opens",
    );
});

async function dragEdge(card: string, direction: number) {
    const handle = await centre(`${card} + [data-part="radar-resize-handle"]`);
    const pitch = await ui.inPage<number>(
        `return JSON.stringify((${find(".radar-grid")}.getBoundingClientRect().width + 12) / 3);`,
    );
    const dest = { ...handle, x: handle.x + direction * pitch };

    await ui.page.input([
        { type: "mouse", action: "down", ...handle },
        { type: "mouse", action: "move", pressed: true, ...dest },
    ]);
    await see(
        `${find(".radar-resize-preview")}?.style.gridColumnEnd === 'span 2'`,
        "live two-column preview",
    );
    await ui.page.input([{ type: "mouse", action: "up", ...dest }]);
}

test(
    "one-column widget fits, expands with scrolling, then resizes without moving implicit neighbours or reloading",
    real,
    async () => {
        await openDashboard();
        const peer = await ui.browsers.open(4);

        await signInAs(peer, ui.base, ui.app.config.ownerToken);
        await peer.setViewport(desktop);
        await peer.navigate(`${ui.base}/`);
        await until(
            async () => (await peer.evaluate(at(dashboard, 0, 0))) === "true",
            "peer starts at one column",
        );
        const frame = find(`${dashboard} iframe`);

        await see(frame, "live dashboard");
        await ui.page.evaluate(`window.running = ${frame}.contentWindow;
        addEventListener('message', e => { if (e.source === running && e.data?.scroll) window.size = e.data });`);
        await measure(`size.height > 900 && ${fitted}`, "fits at one column");
        await ui.page.evaluate(`${frame}.addEventListener('load', () => window.reloaded = true)`);
        await ui.page.setViewport({ ...desktop, height: 360 });
        await click(`${bar} [aria-label="Expand"]`);
        await measure("size.scroll > size.height && size.y > 0", "expanded frame scrolls");
        assert.equal(
            await ui.page.evaluate(`${find(bar + " " + resize)}.getClientRects().length`),
            "0",
        );
        await click(`${bar} [aria-label="Close"]`);
        await ui.page.setViewport(desktop);
        await measure(`size.height > 900 && ${fitted}`, "close restores fit");
        await dragEdge(dashboard, 1);
        const two = [at(dashboard, 0, 0, 2), at(widget, 0, 1), at(privateCard, 2, 0)].join(" && ");

        await see(two, "A widens, B moves, C stays");
        await until(async () => (await peer.evaluate(two)) === "true", "live resize in second tab");
        assert.equal(
            await ui.page.evaluate(`running === ${frame}.contentWindow && !window.reloaded`),
            "true",
        );
        await click(`${bar} ${resize}`);
        await see(at(dashboard, 0, 0, 3), "full width");
        await measure(`size.height < 600 && ${fitted}`, "shrinks at three columns");
        assert.equal(
            await ui.page.evaluate(`running === ${frame}.contentWindow && !window.reloaded`),
            "true",
        );
        await ui.page.navigate(`${ui.base}/`);
        await see(
            [at(dashboard, 0, 0, 3), at(widget, 0, 1), at(privateCard, 1, 1)].join(" && "),
            "exact placement restored",
        );
        const saved = (await ui.app.harness.snapshot(RadarDoc, context))!.cards;

        assert.deepEqual(
            [saved.counter, saved.private, saved.bolsa].map((card) => card?.layout?.order),
            [0, 1, 2],
        );
    },
);

test("rightmost card widens left and Shift+arrows work on both controls", real, async () => {
    await openDashboard(true);

    const key = async (control: string, key: string, shiftKey = false) => {
        await see(
            `${find(`${bar} ${control}`)}?.getAttribute('aria-disabled') !== 'true'`,
            `ready ${control}`,
        );
        await ui.page.evaluate(
            `${find(`${bar} ${control}`)}.dispatchEvent(new KeyboardEvent('keydown', { key: '${key}', shiftKey: ${shiftKey} }))`,
        );
    };

    await see(at(dashboard, 2, 0), "right column");
    await dragEdge(dashboard, -1);
    await see(at(dashboard, 1, 0, 2), "widen left");
    await key(resize, "ArrowRight", true);
    await see(at(dashboard, 0, 0, 3), "grow from button");
    await key(grip, "ArrowDown");
    await see(
        [at(dashboard, 0, 1, 3), at(privateCard, 0, 2), at(widget, 1, 2)].join(" && "),
        "wide move displaces two cards in column order",
    );
    await key(grip, "ArrowLeft", true);
    await see(at(dashboard, 0, 1, 2), "shrink from grip");
    await click(`${bar} ${resize}`);
    await see(at(dashboard, 0, 1, 3), "width button grows");
    await click(`${bar} ${resize}`);
    await see(at(dashboard, 0, 1), "width button cycles");
});

test(
    "host grip moves a live widget into a blank desktop slot without restarting it, then reload restores the hole",
    real,
    async () => {
        await ui.page.setViewport(desktop);
        await ui.page.navigate(`${ui.base}/`);
        const peer = await ui.browsers.open(3);

        await signInAs(peer, ui.base, ui.app.config.ownerToken);
        await peer.setViewport(desktop);
        await peer.navigate(`${ui.base}/`);
        await until(
            async () => (await peer.evaluate(`!!${find(widget)}`)) === "true",
            "second owner's tab",
        );
        const frame = find(`${widget} iframe`);

        await see(frame, "running widget");
        await ui.page.evaluate(`window.running=${frame}.contentWindow;
            addEventListener('message',e=>{ if(e.source===window.running && e.data==='running') window.ready=true; });`);
        await see(
            `(window.running.postMessage('probe','*'), window.ready)`,
            "widget script active",
        );
        await ui.page.evaluate(`${frame}.addEventListener('load',()=>window.reloaded=true)`);
        const other = `getComputedStyle(${find(privateCard)}.parentElement)`;
        const anchor = await ui.page.evaluate(`${other}.gridArea`);
        const handle = await centre(`${widget} .radar-widget-bar ${grip}`);

        await ui.page.input([{ type: "mouse", action: "down", ...handle }]);
        const cell = '[data-radar-cell="5"]';

        await see(find(cell), "drop cells");
        const dest = await centre(cell);

        await ui.page.input([
            { type: "mouse", action: "move", pressed: true, ...dest },
            { type: "mouse", action: "up", ...dest },
        ]);
        const tile = `${find(widget)}?.parentElement`;
        const placed = `${tile} && getComputedStyle(${tile}).gridColumnStart==='3' && getComputedStyle(${tile}).gridRowStart==='2'`;

        await see(placed, "third column, blank first row");
        await until(
            async () => (await peer.evaluate(placed)) === "true",
            "live placement in second tab",
        );
        assert.equal(
            await ui.page.evaluate(`window.running===${frame}.contentWindow && !window.reloaded`),
            "true",
        );
        await ui.page.navigate(`${ui.base}/`);
        await see(placed, "placement restored");
        assert.equal(await ui.page.evaluate(`${other}.gridArea`), anchor);
    },
);

async function openMobile() {
    await ui.page.setViewport(mobile);
    await ui.page.navigate(`${ui.base}/`);
    await click('.home-list [data-part="sidebar-radar"]');
    await see(find(privateCard), "phone grid");
}

test(
    "390px move down persists independently of the desktop grid and move up reverses it",
    real,
    async () => {
        await openMobile();
        assert.equal(await ui.page.evaluate(resizeHidden), "true");
        const below = `${find(widget)}.getBoundingClientRect().top > ${find(privateCard)}.getBoundingClientRect().top`;

        await click(`${widget} [aria-label="Move down"]`);
        await see(below, "moved down");
        await openMobile();
        await see(below, "mobile order restored");
        await click(`${widget} [aria-label="Move up"]`);
        await see(`!(${below})`, "moved up");
    },
);

test(
    "unplaced 1-col card aligns beside w=2, shrink pulls cards up, and dynamic subpixel widget fits without scroll",
    real,
    async () => {
        await ui.app.harness.commit(async (tx) => {
            const { cards } = await tx.doc(RadarDoc);

            cards.bolsa!.pinned = true;
            cards.bolsa!.layout = { col: 0, row: 0, w: 2, order: 0 };
            cards.counter!.pinned = true;
            Object.assign(cards.counter!, { layout: { order: 1 } });
            cards.private!.pinned = false;
        }, context);
        await ui.page.setViewport(desktop);
        await ui.page.navigate(`${ui.base}/`);
        await see([at(dashboard, 0, 0, 2), at(widget, 2, 0, 1)].join(" && "), "w=1 beside w=2");
        const frame = find(`${widget} iframe`);

        await see(frame, "counter widget frame");
        await ui.page
            .evaluate(`window.counterFit = null; window.counterWin = ${frame}.contentWindow;
            addEventListener('message', e => { if (e.source === window.counterWin && e.data?.fit) window.counterFit = e.data; });`);
        const checkFit = (minHeight: number, label: string) =>
            see(
                `(window.counterWin.postMessage('fit','*'), window.counterFit && window.counterFit.height >= ${minHeight} && window.counterFit.scroll <= window.counterFit.height)`,
                label,
            );

        await checkFit(48, "subpixel + collapsed margin fits without scrollbar");
        await ui.page.evaluate(
            `window.counterFit = null; window.counterWin.postMessage('grow','*')`,
        );
        await checkFit(220, "dynamic body growth fits without scrollbar");
        await click(`${bar} ${resize}`);
        await see(
            [at(dashboard, 0, 0, 3), at(widget, 0, 1, 1)].join(" && "),
            "w=3 pushes to row 1",
        );
        await click(`${bar} ${resize}`);
        await see([at(dashboard, 0, 0, 1), at(widget, 1, 0, 1)].join(" && "), "w=1 pulls card up");
        await click(`${bar} ${resize}`);
        await see([at(dashboard, 0, 0, 2), at(widget, 2, 0, 1)].join(" && "), "w=2 keeps beside");
        await ui.app.harness.commit(async (tx) => {
            (await tx.doc(RadarDoc)).cards.private!.pinned = true;
        }, context);
    },
);

test(
    "owner shares from Feed; invited guest sees only the read-only snapshot in People → Pinned",
    real,
    async () => {
        const guest = ui.app.config.addUser("Guest", "guest", [String(room)]);

        await openMobile();
        await click(`${widget} [aria-label="Share in People"]`);
        await see(find(`${widget} [aria-label="Shared"]`), "sharing confirmed");
        ui.page = await ui.browsers.open(2);
        await signInAs(ui.page, ui.base, guest.token);
        await ui.page.setViewport(mobile);
        await ui.page.navigate(`${ui.base}/s/${room}`);
        await click('.topbar [aria-label="Menu"]');
        const people = `[...document.querySelectorAll('.act-menu .pop-row')].find(row=>row.textContent.includes('Chat with people here'))`;

        await see(people, "People");
        await ui.page.evaluate(`${people}.click()`);
        await click(".people-content .tabs button:nth-child(2)");
        const list = find(".people-content .pin-list");

        await see(`${list}?.textContent.includes('Stage: Ready')`, "declarative block");
        const text = await ui.page.evaluate(`${list}.textContent`);

        assert.match(text, /Shared cards.*updated.*Counter.*Release checks/s);
        assert.doesNotMatch(text, /Private dashboard/);
        assert.equal(await ui.page.evaluate(`!!${list}.querySelector('iframe,button')`), "false");
    },
);
