// A paste reaches the Browser panel's page only while the screen has the focus (web/sessions/composer/browser-paste.js).
import assert from "node:assert/strict";
import { test } from "node:test";

const { screenPaste } = (await import(
    new URL("../../../web/sessions/composer/browser-paste.js", import.meta.url).href
)) as {
    screenPaste(event: unknown, screen: unknown, active: unknown): string | null;
};
const paste = (text: string) => ({ clipboardData: { getData: () => text } });

const { createInputSender, keyEventToInput } = (await import(
    new URL("../../../web/browser/input.js", import.meta.url).href
)) as {
    createInputSender(options: {
        post(events: unknown[]): Promise<void>;
        onError(message: string): void;
        hoverMs?: number;
    }): { send(event: unknown): void; dispose(): void };
    keyEventToInput(event: unknown, apple: boolean): unknown;
};

test("a paste is the page's only while the screen has the focus and the paste has text", () => {
    const screen = {};

    assert.equal(screenPaste(paste("123456"), screen, screen), "123456");
    assert.equal(screenPaste(paste("123456"), screen, {}), null);
    assert.equal(screenPaste(paste(""), screen, screen), null);
});

test("desktop keyEventToInput filters bare modifiers and dead keys, maps AltGr/Option to text", () => {
    const ev = (key: string, extra: Record<string, unknown> = {}) => ({
        key,
        isComposing: false,
        altKey: false,
        ctrlKey: false,
        metaKey: false,
        shiftKey: false,
        getModifierState: () => false,
        ...extra,
    });

    assert.equal(keyEventToInput(ev("Shift", { shiftKey: true }), false), null);
    assert.equal(keyEventToInput(ev("Dead"), false), null);
    assert.deepEqual(keyEventToInput(ev("ñ"), false), { type: "key", key: "ñ", modifiers: 0 });
    assert.deepEqual(keyEventToInput(ev("€", { ctrlKey: true, altKey: true }), false), {
        type: "text",
        text: "€",
    });
    assert.deepEqual(keyEventToInput(ev("@", { altKey: true }), true), { type: "text", text: "@" });
});

test("input sender debounces passive hover, preserves clicks after hover failure, drops after wheel failure", async () => {
    const sent: unknown[][] = [];
    const errors: string[] = [];
    const gate: { release?: () => void } = {};

    const releaseGate = () => {
        const fn = gate.release;

        gate.release = undefined;
        fn?.();
    };

    let failNext: string | undefined;

    const sender = createInputSender({
        hoverMs: 25,
        onError: (msg) => errors.push(msg),
        post: async (events) => {
            sent.push(events);

            if (failNext) {
                const msg = failNext;

                failNext = undefined;

                if (gate.release === undefined) {
                    await new Promise<void>((done) => {
                        gate.release = done;
                    });
                }

                throw new Error(msg);
            }
        },
    });

    // Sweeping passive hover is superseded by immediate down without an extra hover request.
    sender.send({ type: "mouse", action: "move", x: 10, y: 10 });
    sender.send({ type: "mouse", action: "move", x: 20, y: 20 });
    sender.send({ type: "mouse", action: "down", x: 30, y: 30, count: 1 });
    await new Promise((done) => setTimeout(done, 10));
    assert.deepEqual(sent, [[{ type: "mouse", action: "down", x: 30, y: 30, count: 1 }]]);

    // A failed passive hover preserves a click queued behind it and stays quiet.
    failNext = "busy";
    sender.send({ type: "mouse", action: "move", x: 40, y: 40 });
    await new Promise((done) => setTimeout(done, 35));
    sender.send({ type: "mouse", action: "down", x: 50, y: 50, count: 1 });
    releaseGate();
    await new Promise((done) => setTimeout(done, 10));
    assert.deepEqual(sent.slice(1), [
        [{ type: "mouse", action: "move", x: 40, y: 40 }],
        [{ type: "mouse", action: "down", x: 50, y: 50, count: 1 }],
    ]);
    assert.deepEqual(errors, []);

    // A failed wheel drops queued clicks and reports the lost click.
    failNext = "busy";
    sender.send({ type: "wheel", x: 50, y: 50, dx: 0, dy: 100 });
    sender.send({ type: "mouse", action: "down", x: 60, y: 60, count: 1 });
    releaseGate();
    await new Promise((done) => setTimeout(done, 10));
    assert.equal(sent.length, 4);
    assert.deepEqual(errors, ["busy"]);
    sender.dispose();
});

test("disposing sender mid-click drains an already-queued mouse up while dropping other queued events", async () => {
    const sent: unknown[][] = [];
    const gate: { release?: () => void } = {};
    const sender = createInputSender({
        hoverMs: 25,
        onError: () => {},
        post: async (events) => {
            sent.push(events);

            if (sent.length === 1) {
                await new Promise<void>((done) => {
                    gate.release = done;
                });
            }
        },
    });

    sender.send({ type: "mouse", action: "down", x: 10, y: 10, count: 1 });
    sender.send({ type: "key", key: "a", modifiers: 0 });
    sender.send({ type: "mouse", action: "up", x: 10, y: 10, count: 1 });
    sender.dispose();
    sender.send({ type: "mouse", action: "down", x: 20, y: 20, count: 1 });
    gate.release?.();
    await new Promise((done) => setTimeout(done, 10));
    assert.deepEqual(sent, [
        [{ type: "mouse", action: "down", x: 10, y: 10, count: 1 }],
        [{ type: "mouse", action: "up", x: 10, y: 10, count: 1 }],
    ]);
});
