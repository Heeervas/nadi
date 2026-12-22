import { setTimeout as sleep } from "node:timers/promises";
import { detectCodeRow, focusCodeBeforeSubmit, typeCode } from "../../browser/code-fields.ts";
import { KEYS, parseKeys } from "../../browser/keys.ts";
import {
    LOCATE_SCRIPT,
    PURCHASE_SCRIPT,
    SELECT_ALL_SCRIPT,
    SELECT_OPTION_SCRIPT,
    snapshotScript,
} from "../../browser/page-scripts.ts";
import { clamp } from "../../browser/viewport.ts";

const expression = (script, ...args) =>
    `(${script})(${args.map((value) => JSON.stringify(value)).join(",")})`;
const checkedExpression = (script, ...args) =>
    `(async () => { try { return { ok: true, value: await (${expression(script, ...args)}) }; } catch (e) { return { ok: false, error: e instanceof Error ? e.message : String(e) }; } })()`;
const size = (page) => page.evaluate(() => ({ width: innerWidth, height: innerHeight }));

export class ControlRejected extends Error {}

const MODIFIER_ONLY = new Set([
    "Shift",
    "Control",
    "Alt",
    "Meta",
    "AltGraph",
    "CapsLock",
    "Dead",
    "Process",
    "Unidentified",
]);
const POINTER_TYPES = new Set(["click", "mouse", "wheel"]);
const ASCII_PRINTABLE = /^[\x21-\x7e]$/;
/** Last pointer coordinates dispatched per page, avoiding redundant humanized moves. */
const pointerPos = new WeakMap();

async function evalChecked(page, script, ...args) {
    const res = await page.evaluate(checkedExpression(script, ...args));

    if (!res?.ok) {
        throw new ControlRejected(String(res?.error ?? "Control rejected."));
    }

    return res.value;
}

async function locate(page, target, enabled = false) {
    if (Number.isFinite(target.x) && Number.isFinite(target.y)) {
        return { x: target.x, y: target.y, label: `the point ${target.x},${target.y}` };
    }

    const point = await evalChecked(page, LOCATE_SCRIPT, target);

    if (enabled && point.disabled) {
        throw new ControlRejected("The control is disabled; nothing was pressed.");
    }

    return point;
}

function press(page, key, modifiers) {
    const held = ["Alt", "Control", "Meta", "Shift"].filter(
        (_, bit) => (modifiers & (1 << bit)) !== 0,
    );
    const actual = key === " " ? "Space" : key;

    return page.keyboard.press([...held.filter((part) => part !== actual), actual].join("+"));
}

async function movePointer(page, x, y, mark, eventKind) {
    const last = pointerPos.get(page);

    if (last?.x === x && last?.y === y) {
        return;
    }

    mark("mouse-move", eventKind);
    await page.mouse.move(x, y);
    pointerPos.set(page, { x, y });
}

function pointerKind(event) {
    if (event.type === "wheel") {
        return "mouse-wheel";
    }

    if (event.action === "up") {
        return "mouse-up";
    }

    if (event.action === "down") {
        return "mouse-down";
    }

    return "mouse-move";
}

async function pointer(page, event, width, height, signal, mark) {
    const x = clamp(Number(event.x) || 0, 0, width);
    const y = clamp(Number(event.y) || 0, 0, height);
    const button = event.button === "right" || event.button === "middle" ? event.button : "left";
    const clickCount = clamp(Math.round(Number(event.count) || 1), 1, 3);

    if (event.type === "click") {
        mark("mouse-click", "mouse-click");
        await page.mouse.click(x, y, { button, clickCount });
        pointerPos.set(page, { x, y });

        return;
    }

    const kind = pointerKind(event);

    await movePointer(page, x, y, mark, kind);
    signal?.throwIfAborted();

    if (event.type === "wheel") {
        mark("mouse-wheel", kind);

        return page.mouse.wheel(
            clamp(Number(event.dx) || 0, -5000, 5000),
            clamp(Number(event.dy) || 0, -5000, 5000),
        );
    }

    if (event.action === "up") {
        mark("mouse-up", kind);
        await page.mouse.up({ button, clickCount });
    } else if (event.action === "down") {
        mark("mouse-down", kind);
        await page.mouse.down({ button, clickCount });
    }
}

const isPassiveMove = (event) =>
    event?.type === "mouse" && event.action === "move" && event.pressed !== true;

function compactInputEvents(events) {
    const out = [];

    for (const event of events.slice(0, 200)) {
        const last = out.at(-1);

        if (isPassiveMove(event) && isPassiveMove(last)) {
            out[out.length - 1] = event;
            continue;
        }

        if (
            isPassiveMove(last) &&
            (event?.type === "click" ||
                event?.type === "wheel" ||
                (event?.type === "mouse" && event.action === "down"))
        ) {
            out.pop();
        }

        out.push(event);
    }

    return out;
}

async function dispatchKey(page, event, mark) {
    const key = String(event.key ?? "");

    if (key === "" || MODIFIER_ONLY.has(key)) {
        return;
    }

    const modifiers = Number(event.modifiers) & 15;
    const singleChar = [...key].length === 1;

    if (singleChar && (modifiers & 7) === 0 && key !== " ") {
        if (!ASCII_PRINTABLE.test(key)) {
            mark("keyboard-insert", "key");
            await page.keyboard.insertText(key);

            return;
        }

        // `event.key` already holds the layout-resolved character (e.g. Spanish Shift+7 = "/", Shift+0 = "=").
        // Pass modifiers=0 so Playwright does not re-apply US Shift on top and turn "/" into "?".
        mark("keyboard-press", "key");

        try {
            await press(page, key, 0);
        } catch (error) {
            if (/Unknown key/i.test(String(error))) {
                mark("keyboard-insert", "key");
                await page.keyboard.insertText(key);

                return;
            }

            throw error;
        }

        return;
    }

    if (singleChar || Object.hasOwn(KEYS, key)) {
        mark("keyboard-press", "key");
        await press(page, key, modifiers);
    }
}

const noop = () => {};

async function input(page, { events, signal, mark = noop }, chat) {
    const batch = compactInputEvents(events);
    const hasPointer = batch.some((event) => POINTER_TYPES.has(event?.type));
    let bounds = chat?.viewport;

    if (hasPointer && !bounds) {
        mark("size");
        bounds = await size(page);
    }

    for (const event of batch) {
        signal?.throwIfAborted();

        if (event?.type === "key") {
            await dispatchKey(page, event, mark);
        } else if (event?.type === "text") {
            mark("keyboard-insert", "text");
            await page.keyboard.insertText(String(event.text ?? "").slice(0, 10_000));
        } else if (POINTER_TYPES.has(event?.type)) {
            await pointer(page, event, bounds.width, bounds.height, signal, mark);
        }
    }
}

async function resize(page, { width, height }) {
    const allowed = [width, height].every((n) => Number.isInteger(n) && n >= 240 && n <= 3840);

    if (!allowed) {
        throw new Error("Invalid viewport size");
    }

    await page.setViewportSize({ width, height });
    const observed = await size(page);

    if (observed.width !== width || observed.height !== height) {
        throw new Error("The resize did not take effect; the browser was not restarted.");
    }
}

async function purchase(page, { target, key }) {
    const at = target && key === undefined ? await locate(page, target) : target;

    return page.evaluate(expression(PURCHASE_SCRIPT, at ?? null, key ?? false));
}

async function click(page, { target }) {
    const point = await locate(page, target, true);
    const before = page.url();

    await page.mouse.click(point.x, point.y);
    pointerPos.set(page, { x: point.x, y: point.y });

    return { label: point.label, covered: point.covered, navigated: page.url() !== before };
}

async function typeSplitCode(page, evaluate, row, { label, text, append, submit, signal }) {
    let navigated = false;

    const onFrame = (frame) => {
        navigated ||= frame === page.mainFrame();
    };

    page.on("framenavigated", onFrame);

    try {
        const io = {
            evaluate,
            press: (key) => {
                signal.throwIfAborted();

                return press(page, key, 0);
            },
            navigated: () => navigated,
            checkStopped: () => signal.throwIfAborted(),
        };
        const submitted = await typeCode(io, text, label, row, !append, submit);

        if (submit && !submitted) {
            await focusCodeBeforeSubmit(evaluate, row);
            await io.press("Enter");
        }

        return submitted;
    } finally {
        page.off("framenavigated", onFrame);
    }
}

async function typePlain(page, { label, text, append, submit, signal, changed }) {
    if (!append) {
        const selected = await page.evaluate(SELECT_ALL_SCRIPT);

        if (selected === "keys") {
            signal.throwIfAborted();
            await page.keyboard.press("ControlOrMeta+a");
        }

        if (text === "" && (selected === "selected" || selected === "keys")) {
            signal.throwIfAborted();
            await page.keyboard.press("Backspace");
        }
    }

    const focused = await page.evaluateHandle(() => document.activeElement);

    try {
        if (text !== "") {
            signal.throwIfAborted();
            await page.keyboard.insertText(text);
        }

        if (await changed()) {
            return submit
                ? {
                      label,
                      pageSubmitted: false,
                      interrupted: "typing navigated the page before submitting",
                  }
                : { label, pageSubmitted: false };
        }

        const stillFocused = await focused
            .evaluate((node) => node === document.activeElement)
            .catch(() => false);

        if (submit && stillFocused) {
            signal.throwIfAborted();
            await page.keyboard.press("Enter");
        }

        return { label, pageSubmitted: !stillFocused };
    } finally {
        await focused.dispose();
    }
}

async function type(page, { target, text, append, submit, signal }) {
    const initialUrl = page.url();
    const initialOrigin = await page.evaluate(() => performance.timeOrigin).catch(() => null);
    const point = target === undefined ? undefined : await locate(page, target, true);

    signal.throwIfAborted();
    let navigated = false;

    const onNav = (frame) => {
        navigated ||= frame === page.mainFrame();
    };

    page.on("framenavigated", onNav);

    const changed = async () => {
        if (page.url() !== initialUrl) {
            return true;
        }

        const state = await page
            .evaluate(() => ({ href: location.href, origin: performance.timeOrigin }))
            .catch(() => null);

        if (state === null) {
            return navigated || page.url() !== initialUrl;
        }

        return (
            state.href !== initialUrl ||
            (initialOrigin !== null && state.origin !== initialOrigin) ||
            page.url() !== initialUrl
        );
    };

    try {
        const label = point?.label ?? "the focused field";

        if (point !== undefined) {
            await page.mouse.click(point.x, point.y);
            pointerPos.set(page, { x: point.x, y: point.y });

            if (await changed()) {
                return {
                    label,
                    pageSubmitted: false,
                    interrupted: "clicking the target navigated the page before typing",
                };
            }
        }

        const evaluate = (source) => page.evaluate(source);
        const row = await detectCodeRow(evaluate, text, point !== undefined);

        signal.throwIfAborted();

        if (point !== undefined && (await changed())) {
            return {
                label,
                pageSubmitted: false,
                interrupted: "clicking the target navigated the page before typing",
            };
        }

        if (row.box) {
            return {
                label,
                pageSubmitted: await typeSplitCode(page, evaluate, row, {
                    label,
                    text,
                    append,
                    submit,
                    signal,
                }),
            };
        }

        return await typePlain(page, { label, text, append, submit, signal, changed });
    } finally {
        page.off("framenavigated", onNav);
    }
}

async function navigate(page, { url, timeoutMs, wait }, chat) {
    const before = chat.downloadSeq;

    try {
        const result = await page.goto(url, {
            timeout: clamp(timeoutMs ?? 30_000, 100, 60_000),
            waitUntil: wait === false ? "commit" : "domcontentloaded",
        });

        return { status: result?.status() };
    } catch (error) {
        if (/download|NS_BINDING_ABORTED/.test(String(error))) {
            // Firefox can reject goto just before delivering the download event.
            await sleep(100);

            if (chat.downloadSeq !== before) {
                return { download: true };
            }
        }

        return error.name === "TimeoutError"
            ? { slow: true }
            : { error: "The page could not be opened" };
    }
}

async function evaluate(page, { script }) {
    const runInPage = async (source) => {
        const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
        let run;

        try {
            run = new AsyncFunction(`return (${source})`);
        } catch {
            run = new AsyncFunction(source);
        }

        const value = await run();

        return typeof value === "string"
            ? value.slice(0, 60_000)
            : (JSON.stringify(value) ?? "undefined").slice(0, 60_000);
    };

    return page.evaluate(`mw: ${expression(runInPage.toString(), script)}`);
}

export const actions = {
    resize,
    purchase,
    click,
    type,
    input,
    navigate,
    evaluate,
    press: (page, { combo }) => {
        const { key, modifiers } = parseKeys(combo);

        return press(page, key, modifiers);
    },
    hover: async (page, { target }) => {
        const point = await locate(page, target);

        await movePointer(page, point.x, point.y);

        return point.label;
    },
    select: (page, { target, value }) => evalChecked(page, SELECT_OPTION_SCRIPT, target, value),
    scroll: async (page, { target, dy }) => {
        if (target?.ref || target?.selector || target?.label) {
            return (await locate(page, target)).label;
        }

        const { width, height } = await size(page);
        const amount = dy ?? Math.round(height * 0.8);

        await movePointer(page, target?.x ?? width / 2, target?.y ?? height / 2);
        await page.mouse.wheel(0, amount);
        await sleep(150);

        return `${amount >= 0 ? "down" : "up"} ${Math.abs(amount)}px`;
    },
    stop: (page) => page.evaluate(() => window.stop()),
    reload: (page, { wait }) =>
        page
            .reload({ waitUntil: wait === false ? "commit" : "domcontentloaded", timeout: 30_000 })
            .then(() => null),
    go: async (page, { delta, wait }) => {
        const options = {
            waitUntil: wait === false ? "commit" : "domcontentloaded",
            timeout: 5000,
        };
        const before = page.url();
        const response = delta === -1 ? await page.goBack(options) : await page.goForward(options);

        return response !== null || page.url() !== before;
    },
    // A caller that names no length gets the default of the `browserSnapshotChars` limit.
    snapshot: (page, { maxChars = 64_000 }) => page.evaluate(snapshotScript(maxChars)),
    visible: (page, { text, selector }) =>
        page.evaluate(
            ({ text, selector }) => {
                if (selector !== undefined) {
                    return (document.querySelector(selector)?.getClientRects().length ?? 0) > 0;
                }

                return (document.body?.innerText ?? "").toLowerCase().includes(text.toLowerCase());
            },
            { text, selector },
        ),
};
