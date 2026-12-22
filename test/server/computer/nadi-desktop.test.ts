// Om's desktop: one display, one mouse. A bot holds the lease while it acts, another is told to wait, the owner
// always gets it, it ends with a release or two minutes after its holder last acted; and each action is the xdotool
// command it says, with its arguments checked.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { ConversationId, ToolExecutionApi } from "@earendil-works/pi-durable";
import type { User } from "../../../src/server/runtime/config.ts";
import {
    commandFor,
    Desktop,
    DesktopLease,
    LEASE_MS,
    MAX_HOLD_MS,
} from "../../../src/server/nadi/computer/access/desktop.ts";

test("one holder at a time; the owner wins; it ends with a release or when it runs out", () => {
    let now = 0;
    const lease = new DesktopLease(() => now);
    const scout = { id: "1", name: "Scout" };
    const scribe = { id: "2", name: "Scribe" };
    const holder = () => lease.holder?.name;

    assert.deepEqual(lease.take(scout), { ok: true });
    assert.deepEqual(lease.take(scout), { ok: true }, "its own, again");
    assert.equal((lease.take(scribe) as { holder: { name: string } }).holder.name, "Scout");

    lease.release(scribe);
    assert.equal(holder(), "Scout", "only its holder lets it go");
    lease.release(scout);
    assert.deepEqual(lease.take(scribe), { ok: true });

    now += LEASE_MS + 1;
    assert.equal(holder(), undefined, "two minutes without acting");
    assert.deepEqual(lease.take(scout), { ok: true });

    assert.deepEqual(lease.take({ id: "owner:o", name: "Owner" }, true), { ok: true });
    assert.equal(holder(), "Owner", "the owner takes it from a bot");
    assert.equal((lease.take(scout) as { ok: boolean }).ok, false);
});

test("a bot keeping it ten minutes in a row gives way to one that waits; the owner's never does", () => {
    let now = 0;
    const lease = new DesktopLease(() => now);
    const scout = { id: "1", name: "Scout" };
    const scribe = { id: "2", name: "Scribe" };

    lease.take(scout);

    // Scout acts every minute: its lease never runs out, but after ten minutes another may have it.
    for (let minute = 1; minute < 10; minute++) {
        now = minute * 60_000;
        lease.take(scout);
        assert.equal((lease.take(scribe) as { ok: boolean }).ok, false);
    }

    now = MAX_HOLD_MS;
    assert.deepEqual(lease.take(scribe), { ok: true });

    // The owner's lease is never taken by a bot, however long the owner keeps acting.
    for (let minute = 0; minute <= 20; minute++) {
        now += 60_000;
        lease.take({ id: "owner:o", name: "Owner" }, true);
    }

    assert.equal((lease.take(scout) as { ok: boolean }).ok, false);
});

test("each action is its xdotool command, and arguments that do not fit are refused", () => {
    assert.equal(commandFor({ action: "screenshot" }), undefined);
    assert.equal(commandFor({ action: "snapshot" }), undefined);
    // A click first raises and focuses the window under it: the desktop has no window manager to.
    assert.deepEqual(commandFor({ action: "click", x: 10.4, y: 20 })!.slice(3), [
        "point",
        "10",
        "20",
        "click",
        "1",
    ]);
    assert.match(
        commandFor({ action: "click", x: 1, y: 1 })![2]!,
        /windowraise "\$id" windowfocus "\$id"/,
    );
    assert.deepEqual(commandFor({ action: "scroll", x: 1, y: 1, dy: -3 })!.slice(-2), ["3", "4"]);
    assert.deepEqual(commandFor({ action: "key", keys: "ctrl+s Enter" }), [
        "xdotool",
        "key",
        "--",
        "ctrl+s",
        "Return",
    ]);
    // Web key names become xdotool's: it would skip an unknown one and still exit 0.
    assert.deepEqual(commandFor({ action: "key", keys: "PageDown ctrl+ArrowLeft pgup del" }), [
        "xdotool",
        "key",
        "--",
        "Page_Down",
        "ctrl+Left",
        "Page_Up",
        "Delete",
    ]);
    // Typed text is one argument after `--`: it cannot become an option or a second command.
    assert.deepEqual(commandFor({ action: "type", text: "--help; rm -rf ~" }), [
        "xdotool",
        "type",
        "--delay",
        "12",
        "--",
        "--help; rm -rf ~",
    ]);
    assert.deepEqual(commandFor({ action: "open", command: "xterm -e top" })!.slice(-1), [
        "xterm -e top",
    ]);
    assert.match(
        commandFor({ action: "open", command: "xterm" })![2]!,
        /\/tmp\/nadi\/dbus-session/,
        "open sources the shared session bus and AT-SPI env",
    );

    for (const [input, problem] of [
        [{ action: "click", x: 1280, y: 1 }, /x must be a number from 0 to 1279/],
        [{ action: "type", text: "x".repeat(1001) }, /up to 1000 characters/],
        // xdotool runs its own commands named after keys: none may be.
        [{ action: "key", keys: "Return exec sh -c id" }, /not a key/],
        [{ action: "key", keys: "windowkill" }, /not a key/],
        [{ action: "key", keys: "ctrl+$(id)" }, /not a key/],
        [{ action: "click", x: "1", y: 1 }, /x must be a number/],
        [{ action: "scroll", x: 1, y: 1, dy: 0 }, /dy must be/],
        [{ action: "type", text: "" }, /type needs text/],
        [{ action: "fly" }, /action is one of/],
    ] as const) {
        assert.throws(() => commandFor(input as Record<string, unknown>), problem);
    }
});

test("desktop describes its last-resort use and each parameter", () => {
    const desktop = new Desktop({ computer: { onStop: () => {} } } as never);
    const tool = desktop.extension.tools!.find(({ name }) => name === "desktop")!;
    const { properties } = tool.parameters as Record<
        "properties",
        Record<string, { description?: string }>
    >;

    assert.match(tool.description, /native GUI.*CLI tools, connectors, and the structured browser/);
    assert.equal(Object.keys(properties).length, 11);

    for (const field of [
        "action",
        "ref",
        "x",
        "y",
        "to_x",
        "to_y",
        "dy",
        "text",
        "keys",
        "command",
        "obsId",
    ]) {
        assert.ok(properties[field]?.description?.trim(), `${field} is documented`);
    }
});

test("only the owner watches or takes over the desktop", async () => {
    const desktop = new Desktop({ computer: { onStop: () => {} } } as never);
    const guest = { id: "g", name: "Guest", role: "guest" } as User;

    await assert.rejects(desktop.view(guest), { status: 403 });
    await assert.rejects(desktop.act(guest, { action: "click", x: 1, y: 1 }), { status: 403 });
});

test("the computer stopping frees the desktop; a lesson picked up after a restart holds it again", async () => {
    let stopped = () => {};

    const lesson = {
        name: "Stamp",
        goal: "x",
        folder: "/home/noid/.agents/skills/stamp",
        by: "o",
        startedAt: 0,
        start: "/home/noid/.cache/noid-lessons/a.png",
        steps: [],
    };
    const app = {
        computer: {
            onStop: (listener: () => void) => {
                stopped = listener;
            },
        },
        harness: {
            commit: async () => undefined,
            snapshot: async () => ({ lesson }),
        },
        config: { userById: () => ({ id: "o", name: "Owner", role: "owner" }) },
    };
    const desktop = new Desktop(app as never);
    const holder = () => desktop.lease.holder?.name;

    desktop.lease.take({ id: "1", name: "Scout" });
    stopped();
    assert.equal(holder(), undefined, "its programs are gone, and so is its hold");

    await desktop.restore();
    assert.equal(desktop.teaching.lesson?.name, "Stamp");
    assert.equal(holder(), "Owner", "the owner holds it for the lesson again");
    assert.equal((desktop.lease.take({ id: "1", name: "Scout" }) as { ok: boolean }).ok, false);
});

test("programs carry their holder: the others' close when it changes hands, and the holder's when it gives it back", async () => {
    const calls: string[][] = [];
    const env = {
        exec: async (argv: string[]) => {
            calls.push(argv);

            return { ok: true, value: { exitCode: 0 } };
        },
    };
    const desktop = new Desktop({
        computer: { onStop: () => {}, env: () => env },
        computerCamofox: { closeManual: async () => {} },
    } as never);
    const owner = { id: "o", name: "Owner", role: "owner" } as User;
    const closes = () => calls.filter((argv) => argv[3] === "close").map((argv) => argv.slice(4));

    desktop.lease.take({ id: "1", name: "Scout" });
    await desktop.act(owner, { action: "open", command: "xterm" });
    assert.deepEqual(closes(), [["except", "owner:o"]], "Scout's programs close");
    assert.deepEqual(calls.find((argv) => argv.includes("open"))!.slice(-2), ["xterm", "owner:o"]);

    await desktop.act(owner, { action: "click", x: 1, y: 1 });
    assert.equal(closes().length, 1, "still the owner's: nothing closes");

    desktop.lease.clear();
    assert.equal(desktop.ownerProgramsOpen, true, "owner's xterm outlives the input lease");
    await desktop.act(owner, { action: "release" });
    assert.deepEqual(closes().at(-1), ["only", "owner:o"]);
    assert.equal(desktop.lease.holder, undefined);
    assert.equal(desktop.ownerProgramsOpen, false);
});

test("a hold put back is the one there was, to its end", () => {
    let now = 0;
    const lease = new DesktopLease(() => now);
    const owner = { id: "owner:o", name: "Owner" };

    lease.take(owner, true);
    const before = lease.holder;

    lease.take(owner, true, 60 * 60_000);
    lease.restore(before);
    assert.equal(lease.holder?.until, before?.until);
    now = before!.until;
    assert.equal(lease.holder, undefined, "it ends when it would have");
    lease.restore(undefined);
    assert.equal(lease.holder, undefined);
});

type DesktopFixture = {
    desktop: Desktop;
    run: (
        args: Record<string, unknown>,
        id?: number,
        ctx?: Context,
    ) => Promise<{
        output: readonly { type: string; text?: string; data?: string }[];
        isError?: boolean;
    }>;
    setWindow: (id: string, title: string) => void;
    setFailInput: (msg: string | undefined) => void;
    setFailShot: (msg: string | undefined) => void;
    setFailProbe: (msg: string | undefined) => void;
    setOnShot: (fn: (() => void) | undefined) => void;
    setOnProbe: (fn: (() => Promise<void> | void) | undefined) => void;
    inputCalls: string[][];
    triggerStop: () => void;
};

type FixtureState = {
    activeWindow: { id: string; title: string };
    failInput?: string;
    failShot?: string;
    failProbe?: string;
    onShot?: () => void;
    onProbe?: () => Promise<void> | void;
    inputCalls: string[][];
};

function makeDesktopEnv(state: FixtureState) {
    return {
        exec: async (argv: string[], opts?: { onOutput?: (text: string) => void }) => {
            const joined = argv.join(" ");

            if (
                joined.includes("command -v xdotool") ||
                (joined.includes("NADI_DESKTOP_HOLDER=") && argv[3] === "close")
            ) {
                return { ok: true, value: { exitCode: 0 } };
            }

            if (joined.includes("xdotool getactivewindow")) {
                await state.onProbe?.();

                if (state.failProbe !== undefined) {
                    return { ok: false, error: new Error(state.failProbe) };
                }

                const { id, title } = state.activeWindow;

                opts?.onOutput?.(id === "" ? "" : `${id}\n${title}`);

                return { ok: true, value: { exitCode: 0 } };
            }

            if (argv.includes("scrot")) {
                state.onShot?.();

                return state.failShot !== undefined
                    ? { ok: false, error: new Error(state.failShot) }
                    : { ok: true, value: { exitCode: 0 } };
            }

            state.inputCalls.push(argv);

            return state.failInput !== undefined
                ? { ok: false, error: new Error(state.failInput) }
                : { ok: true, value: { exitCode: 0 } };
        },
        readBinaryFile: async () => ({ ok: true, value: Buffer.from("png-bytes") }),
        remove: async () => ({ ok: true, value: undefined }),
    };
}

function desktopFixture(): DesktopFixture {
    const state: FixtureState = { activeWindow: { id: "1001", title: "Editor" }, inputCalls: [] };

    let onStop = () => {};

    const env = makeDesktopEnv(state);
    const app = {
        computer: {
            onStop: (fn: () => void) => void (onStop = fn),
            env: () => env,
            use: async <T>(_label: string, work: () => Promise<T>) => work(),
        },
        computerCamofox: { closeManual: async () => undefined },
        bots: { of: (id: ConversationId) => ({ name: Number(id) === 1 ? "Scout" : "Scribe" }) },
        onHost: () => false,
        rootOf: (id: ConversationId) => id,
        now: () => Date.now(),
    };
    const desktop = new Desktop(app as never);
    const tool = desktop.extension.tools!.find(({ name }) => name === "desktop")!;

    return {
        desktop,
        run: (args, id = 1, ctx = BACKGROUND_CONTEXT) =>
            tool.execute(
                args as never,
                { conversationId: id as ConversationId, env } as unknown as ToolExecutionApi,
                ctx,
            ) as never,
        setWindow: (id, title) => void (state.activeWindow = { id, title }),
        setFailInput: (msg) => void (state.failInput = msg),
        setFailShot: (msg) => void (state.failShot = msg),
        setFailProbe: (msg) => void (state.failProbe = msg),
        setOnShot: (fn) => void (state.onShot = fn),
        setOnProbe: (fn) => void (state.onProbe = fn),
        inputCalls: state.inputCalls,
        triggerStop: () => onStop(),
    };
}

const desktopText = (res: { output: readonly { type: string; text?: string }[] }) =>
    res.output
        .filter((b) => b.type === "text")
        .map((b) => b.text ?? "")
        .join("\n");

const desktopObsId = (text: string) => /Observation: (d\d+)/.exec(text)?.[1];

test("desktop screenshot takes no lease and preserves initial observation for first click", async () => {
    const fx = desktopFixture();
    const holder = () => fx.desktop.lease.holder;
    const shot = await fx.run({ action: "screenshot" });
    const obs1 = desktopObsId(desktopText(shot));

    assert.equal(holder(), undefined, "screenshot acquires no lease");
    assert.ok(obs1, "screenshot emits Observation: d<n>");

    const clicked = await fx.run({ action: "click", x: 50, y: 60 });

    assert.equal(clicked.isError, undefined);
    assert.equal(holder()?.id, "1");
    assert.equal(fx.inputCalls.length, 1);

    // Non-destructive move without obsId does not false-positive when window changes; with obsId it validates.
    fx.setWindow("2002", "Popup");
    assert.equal((await fx.run({ action: "move", x: 10, y: 10 })).isError, undefined);
    assert.equal((await fx.run({ action: "move", x: 10, y: 10, obsId: obs1 })).isError, true);
});

test("desktop queued type -> key Return delivers zero input after window change; explicit obsId still live-checks", async () => {
    const fx = desktopFixture();
    const obs1 = desktopObsId(desktopText(await fx.run({ action: "screenshot" })))!;

    // Window changes before queued actions run.
    fx.setWindow("2002", "Different App");

    // Even matching explicit obs1 must fail live window validation.
    const first = await fx.run({ action: "type", text: "secret", obsId: obs1 });
    const firstText = desktopText(first);
    const obs2 = desktopObsId(firstText);

    assert.equal(first.isError, true);
    assert.match(firstText, /active window changed.*No input was sent/);
    assert.ok(obs2 && obs2 !== obs1);
    assert.ok(
        first.output.some((b) => b.type === "image"),
        "reconciliation includes screenshot",
    );

    // Already-queued key Return without obs2 is blocked with zero xdotool input.
    const queued = await fx.run({ action: "key", keys: "Return" });

    assert.equal(queued.isError, true);
    assert.match(desktopText(queued), new RegExp(`Observation: ${obs2}`));
    assert.equal(fx.inputCalls.length, 0, "zero xdotool input reached Different App");

    // Positive control: explicit obs2 on unchanged Different App succeeds.
    const ok = await fx.run({ action: "key", keys: "Return", obsId: obs2 });

    assert.equal(ok.isError, undefined);
    assert.equal(fx.inputCalls.length, 1);
});

test("desktop open -> type, handoff/release/stop invalidation, and failure reconciliation", async () => {
    const fx = desktopFixture();

    await fx.run({ action: "screenshot" });
    await fx.run({ action: "open", command: "xterm" });
    fx.setWindow("3003", "xterm");
    // open cleared prior window expectation, so typing into newly opened xterm succeeds.
    assert.equal((await fx.run({ action: "type", text: "ls" })).isError, undefined);

    // Genuine handoff to owner invalidates bot's observation.
    const obsBeforeOwner = desktopObsId(desktopText(await fx.run({ action: "screenshot" })))!;
    const ownerUser = { id: "o", name: "Owner", role: "owner" } as User;

    await fx.desktop.act(ownerUser, { action: "click", x: 5, y: 5 });
    await fx.desktop.act(ownerUser, { action: "release" });
    const afterHandoff = await fx.run({ action: "click", x: 10, y: 10, obsId: obsBeforeOwner });

    assert.equal(afterHandoff.isError, true);
    assert.match(desktopText(afterHandoff), /not current/);

    // Release and computer stop invalidate observations.
    const obsBeforeRelease = desktopObsId(desktopText(await fx.run({ action: "screenshot" })))!;

    await fx.run({ action: "release" });
    assert.equal(
        (await fx.run({ action: "click", x: 1, y: 1, obsId: obsBeforeRelease })).isError,
        true,
    );

    const obsBeforeStop = desktopObsId(desktopText(await fx.run({ action: "screenshot" })))!;

    fx.triggerStop();
    assert.equal(
        (await fx.run({ action: "click", x: 1, y: 1, obsId: obsBeforeStop })).isError,
        true,
    );

    // Mutating dispatch failure -> bounded reconciliation with needsAck obsId.
    await fx.run({ action: "screenshot" });
    fx.setFailInput("xdotool crashed");
    const failed = await fx.run({ action: "click", x: 20, y: 20 });

    assert.equal(failed.isError, true);
    assert.match(desktopText(failed), /Input delivery is uncertain/);
    assert.ok(desktopObsId(desktopText(failed)));

    // Failed reconciliation -> no actionable obsId.
    fx.setFailShot("scrot timed out");
    const reconFail = await fx.run({
        action: "click",
        x: 20,
        y: 20,
        obsId: desktopObsId(desktopText(failed)),
    });

    assert.equal(reconFail.isError, true);
    assert.equal(desktopObsId(desktopText(reconFail)), undefined);
    assert.match(desktopText(reconFail), /no fresh observation was issued/);
});

test("desktop screenshot fails closed on window drift or probe error, and aborts on owner takeover during probe", async () => {
    const fx = desktopFixture();

    // 1. Window changes during scrot -> fails closed, no obsId, blocks blind click.
    fx.setOnShot(() => fx.setWindow("2002", "Popup"));
    const drifted = await fx.run({ action: "screenshot" });

    assert.equal(drifted.isError, true);
    assert.equal(desktopObsId(desktopText(drifted)), undefined);
    assert.match(desktopText(drifted), /Active window changed during screenshot capture/);
    fx.setOnShot(undefined);
    assert.equal((await fx.run({ action: "click", x: 5, y: 5 })).isError, true);
    assert.equal(fx.inputCalls.length, 0);

    // 2. X11 probe failure during screenshot -> fails closed (no unguarded screenshot).
    fx.setFailProbe("X11 unavailable");
    const probeFail = await fx.run({ action: "screenshot" });

    assert.equal(probeFail.isError, true);
    assert.equal(desktopObsId(desktopText(probeFail)), undefined);
    fx.setFailProbe(undefined);

    // 3. Owner takes lease during bot's async window probe -> zero xdotool input dispatched.
    assert.equal((await fx.run({ action: "screenshot" })).isError, undefined);
    fx.setOnProbe(() => {
        fx.desktop.lease.take({ id: "owner:o", name: "Owner" }, true);
    });
    const stolen = await fx.run({ action: "type", text: "oops" });

    fx.setOnProbe(undefined);
    assert.equal(stolen.isError, true);
    assert.match(desktopText(stolen), /Another holder took the desktop.*No input was sent/);
    assert.equal(fx.inputCalls.length, 0);
});
