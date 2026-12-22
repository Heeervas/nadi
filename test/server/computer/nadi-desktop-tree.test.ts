import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { ConversationId, ToolExecutionApi } from "@earendil-works/pi-durable";
import type { ExecutionEnv, ShellOutputInfo } from "@earendil-works/pi-durable/env";
import { Desktop } from "../../../src/server/nadi/computer/access/desktop.ts";
import {
    DESKTOP_TREE_HELPER,
    DesktopTree,
    MAX_TREE_STDERR_BYTES,
    MAX_TREE_STDOUT_BYTES,
    OLDER_IMAGE_SNAPSHOT_MESSAGE,
    runTreeHelper,
    type DesktopTreeNode,
} from "../../../src/server/nadi/computer/access/desktop-tree.ts";

const PY_HELPER = fileURLToPath(new URL("../../../computer/desktop-tree.py", import.meta.url));
const textOf = (res: { output: readonly { type: string; text?: string }[] }) =>
    res.output
        .filter((b) => b.type === "text")
        .map((b) => b.text ?? "")
        .join("\n");
const obsIdOf = (text: string) => /Observation: (d\d+)/.exec(text)?.[1];
const refFor = (text: string, label: string) =>
    new RegExp(`\\[(d\\d+)\\][^\\n]*"${label}"`).exec(text)?.[1];

const sampleNodes = (): DesktopTreeNode[] => [
    {
        ref: "d1",
        role: "push button",
        name: "Save",
        appName: "editor",
        windowTitle: "Editor",
        x11WindowId: "1001",
        states: [],
        editable: false,
        x: 100,
        y: 200,
        w: 80,
        h: 30,
        path: "0/0/1",
        objectId: ":1.1|/org/a11y/1",
    },
    {
        ref: "d2",
        role: "entry",
        name: "File name",
        appName: "editor",
        windowTitle: "Editor",
        x11WindowId: "1001",
        states: ["editable"],
        editable: true,
        x: 200,
        y: 250,
        w: 220,
        h: 28,
        path: "0/0/2",
        objectId: ":1.1|/org/a11y/2",
    },
    {
        ref: "d3",
        role: "password text",
        name: "Vault Password",
        appName: "editor",
        windowTitle: "Editor",
        x11WindowId: "1001",
        states: ["editable"],
        editable: true,
        x: 200,
        y: 300,
        w: 220,
        h: 28,
        path: "0/0/3",
        objectId: ":1.1|/org/a11y/3",
    },
    {
        ref: "d4",
        role: "push button",
        name: "Disabled",
        appName: "editor",
        windowTitle: "Editor",
        x11WindowId: "1001",
        states: ["disabled"],
        editable: false,
        x: 320,
        y: 200,
        w: 80,
        h: 30,
        path: "0/0/4",
        objectId: ":1.1|/org/a11y/4",
    },
];

type FakeState = {
    helperInstalled: boolean;
    helperProbes: number;
    activeWindow: { id: string; title: string };
    nodes: DesktopTreeNode[];
    locateReply: Record<string, unknown>;
    focusReply: Record<string, unknown>;
    inputCalls: string[][];
    helperCalls: string[][];
    onSnap?: () => void;
    onProbe?: () => Promise<void> | void;
    onClick?: () => void;
    onFocusCheck?: () => void;
};

type ExecOpts = { onOutput?: (text: string, ctx?: Context, info?: ShellOutputInfo) => void };

function replyDesktopTree(state: FakeState, sub: string[], opts?: ExecOpts, ctx?: Context) {
    state.helperCalls.push(sub);

    if (sub[0] === "snapshot") {
        state.onSnap?.();
        opts?.onOutput?.("atspi diagnostic noise\n", ctx, { stream: "stderr" });
        opts?.onOutput?.(
            JSON.stringify({
                ok: true,
                activeWindow: {
                    windowId: state.activeWindow.id,
                    windowTitle: state.activeWindow.title,
                },
                windows: [
                    {
                        windowId: state.activeWindow.id,
                        title: state.activeWindow.title,
                        appName: "editor",
                        active: true,
                    },
                ],
                nodes: state.nodes,
                visited: 42,
                truncated: false,
            }),
            ctx,
            { stream: "stdout" },
        );

        return { ok: true, value: { exitCode: 0 } };
    }

    if (sub[0] === "locate") {
        opts?.onOutput?.(JSON.stringify(state.locateReply), ctx, { stream: "stdout" });

        return { ok: true, value: { exitCode: 0 } };
    }

    state.onFocusCheck?.();
    opts?.onOutput?.(JSON.stringify(state.focusReply), ctx, { stream: "stdout" });

    return { ok: true, value: { exitCode: 0 } };
}

function makeFakeEnv(state: FakeState) {
    const execDesktop = async (argv: string[], opts?: ExecOpts, ctx?: Context) => {
        const joined = argv.join(" ");

        if (
            joined.includes("command -v xdotool") ||
            argv[3] === "close" ||
            argv.includes("scrot")
        ) {
            return { ok: true, value: { exitCode: 0 } };
        }

        if (argv[0] === "test" && argv[2] === DESKTOP_TREE_HELPER) {
            state.helperProbes++;

            return { ok: true, value: { exitCode: state.helperInstalled ? 0 : 1 } };
        }

        if (joined.includes("xdotool getactivewindow")) {
            await state.onProbe?.();
            const { id, title } = state.activeWindow;

            opts?.onOutput?.(id ? `${id}\n${title}` : "", ctx, { stream: "stdout" });

            return { ok: true, value: { exitCode: 0 } };
        }

        if (argv[3] === "desktop-tree") {
            return replyDesktopTree(state, argv.slice(4), opts, ctx);
        }

        state.inputCalls.push(argv);

        if (argv.includes("point")) {
            state.onClick?.();
        }

        return { ok: true, value: { exitCode: 0 } };
    };

    return {
        exec: execDesktop,
        readBinaryFile: async () => ({ ok: true, value: Buffer.from("png") }),
        remove: async () => ({ ok: true, value: undefined }),
    };
}

function makeFixture() {
    const state: FakeState = {
        helperInstalled: true,
        helperProbes: 0,
        activeWindow: { id: "1001", title: "Editor" },
        nodes: sampleNodes(),
        locateReply: { ok: true, x: 140, y: 215, windowId: "1001", focused: false },
        focusReply: { ok: true, focused: true },
        inputCalls: [],
        helperCalls: [],
    };

    let onStop = () => {};

    const env = makeFakeEnv(state);
    const app = {
        computer: {
            onStop: (fn: () => void) => void (onStop = fn),
            env: () => env,
            use: async <T>(_label: string, work: () => Promise<T>) => work(),
        },
        computerCamofox: { closeManual: async () => undefined },
        bots: { of: () => ({ name: "Scout" }) },
        onHost: () => false,
        rootOf: (id: ConversationId) => id,
        now: () => Date.now(),
    };
    const desktop = new Desktop(app as never);
    const tool = desktop.extension.tools!.find(({ name }) => name === "desktop")!;

    return {
        state,
        desktop,
        triggerStop: () => onStop(),
        run: (args: Record<string, unknown>, id = 1, ctx = BACKGROUND_CONTEXT) =>
            tool.execute(
                args as never,
                { conversationId: id as ConversationId, env } as unknown as ToolExecutionApi,
                ctx,
            ) as Promise<{
                output: readonly { type: string; text?: string; data?: string }[];
                isError?: boolean;
            }>,
    };
}

test("runTreeHelper collects >2 KB JSON stdout, caps stderr by UTF-8 bytes, and honors 128 KiB stdout & abort", async () => {
    const seenArgs: string[][] = [];
    const bigPayload = JSON.stringify({
        ok: true,
        nodes: Array.from({ length: 60 }, (_, i) => ({
            ref: `d${i + 1}`,
            name: `Button ${i + 1} ${"x".repeat(40)}`,
        })),
    });

    assert.ok(bigPayload.length > 3_000, "payload exceeds onDisplay 2 KB limit");
    const env = {
        exec: async (argv: string[], opts?: ExecOpts, ctx?: Context) => {
            seenArgs.push(argv);
            opts?.onOutput?.("warning: atk bridge noisy stderr\n", ctx, { stream: "stderr" });
            opts?.onOutput?.(bigPayload.slice(0, 1500), ctx, { stream: "stdout" });
            opts?.onOutput?.("more stderr\n", ctx, { stream: "stderr" });
            opts?.onOutput?.(bigPayload.slice(1500), ctx, { stream: "stdout" });

            return { ok: true, value: { exitCode: 0 } };
        },
    } as unknown as ExecutionEnv;
    const parsed = await runTreeHelper<{ ok: boolean; nodes: unknown[] }>(
        env,
        ["snapshot"],
        BACKGROUND_CONTEXT,
    );

    assert.equal(parsed.ok, true);
    assert.equal(parsed.nodes.length, 60);
    assert.match(seenArgs[0]![2]!, /\/tmp\/nadi\/dbus-session/);

    // Multi-byte UTF-8 stderr is capped by bytes (<= 2048), not characters.
    const utf8ErrEnv = {
        exec: async (_argv: string[], opts?: ExecOpts, ctx?: Context) => {
            opts?.onOutput?.("漢".repeat(1500), ctx, { stream: "stderr" });

            return { ok: true, value: { exitCode: 1 } };
        },
    } as unknown as ExecutionEnv;

    await assert.rejects(
        runTreeHelper(utf8ErrEnv, ["snapshot"], BACKGROUND_CONTEXT),
        (err: Error) => Buffer.byteLength(err.message, "utf8") <= MAX_TREE_STDERR_BYTES,
    );

    // Exceeding 128 KiB stdout cap rejects cleanly.
    const hugeEnv = {
        exec: async (_argv: string[], opts?: ExecOpts, ctx?: Context) => {
            opts?.onOutput?.("a".repeat(MAX_TREE_STDOUT_BYTES + 16), ctx, { stream: "stdout" });

            return { ok: true, value: { exitCode: 0 } };
        },
    } as unknown as ExecutionEnv;

    await assert.rejects(
        runTreeHelper(hugeEnv, ["snapshot"], BACKGROUND_CONTEXT),
        /exceeded 131072 bytes/,
    );

    const ac = new AbortController();

    ac.abort(new Error("cancelled"));
    await assert.rejects(
        runTreeHelper(env, ["snapshot"], { ...BACKGROUND_CONTEXT, abortSignal: ac.signal }),
        /cancelled/,
    );
});

test("DesktopTree.isAvailable bounds stalled probes and honors per-caller cancellation", async () => {
    const tree = new DesktopTree();
    let calls = 0;
    const stalledEnv = {
        exec: (_argv: string[], _opts?: ExecOpts, ctx?: Context) =>
            new Promise((resolve) => {
                calls++;
                ctx?.abortSignal?.addEventListener("abort", () =>
                    resolve({ ok: false, error: new Error("probe timed out") }),
                );
            }),
    } as unknown as ExecutionEnv;

    const ac2 = new AbortController();
    const p1 = tree.isAvailable(stalledEnv, BACKGROUND_CONTEXT, 120);
    const p2 = tree.isAvailable(
        stalledEnv,
        { ...BACKGROUND_CONTEXT, abortSignal: ac2.signal },
        120,
    );

    ac2.abort(new Error("caller2 cancelled"));
    await assert.rejects(p2, /caller2 cancelled/);
    await assert.rejects(p1, /timed out/i);
    assert.equal(calls, 1, "shared probe invoked once");

    // Failed probe cleared cache so subsequent healthy check succeeds.
    const healthyEnv = {
        exec: async () => ({ ok: true, value: { exitCode: 0 } }),
    } as unknown as ExecutionEnv;

    assert.equal(await tree.isAvailable(healthyEnv, BACKGROUND_CONTEXT), true);
});

test("snapshot gives accurate older-image upgrade guidance, caches probe, and resets on computer stop", async () => {
    const fx = makeFixture();

    fx.state.helperInstalled = false;
    const first = await fx.run({ action: "snapshot" });
    const text = textOf(first);

    assert.equal(first.isError, true);
    assert.equal(text, OLDER_IMAGE_SNAPSHOT_MESSAGE);
    assert.match(text, /pending Computer image update/i);
    assert.match(text, /Settings -> Computer/);
    assert.match(text, /screenshot/i);
    assert.doesNotMatch(text, /\bRecreate computer\b/i);
    assert.equal(fx.state.helperProbes, 1);

    await fx.run({ action: "snapshot" });
    assert.equal(fx.state.helperProbes, 1);

    fx.triggerStop();
    fx.state.helperInstalled = true;
    const afterRestart = await fx.run({ action: "snapshot" });

    assert.equal(afterRestart.isError, undefined);
    assert.equal(fx.state.helperProbes, 2);
    assert.ok(obsIdOf(textOf(afterRestart)));
});

test("snapshot preserves refs on unchanged snapshots, never reassigns old refs on changed snapshots, and blocks concurrent obs swap", async () => {
    const fx = makeFixture();
    const s1 = textOf(await fx.run({ action: "snapshot" }));
    const s2 = textOf(await fx.run({ action: "snapshot" }));

    assert.equal(
        s1.replace(/Observation: d\d+$/, ""),
        s2.replace(/Observation: d\d+$/, ""),
        "identical snapshots keep identical refs for repeat-guard stability",
    );
    const saveRef = refFor(s1, "Save")!;

    // Remove Save and put Delete in slot 0: new snapshot allocates monotonic refs, never reusing saveRef.
    fx.state.nodes = [
        {
            ...sampleNodes()[0]!,
            name: "Delete",
            objectId: ":1.1|/org/a11y/99",
        },
    ];
    const s3 = textOf(await fx.run({ action: "snapshot" }));
    const deleteRef = refFor(s3, "Delete")!;

    assert.notEqual(deleteRef, saveRef, "changed snapshot never reassigns prior ref");
    const staleClick = await fx.run({ action: "click", ref: saveRef });

    assert.equal(staleClick.isError, true);
    assert.match(textOf(staleClick), /Unknown or stale desktop ref.*No input was sent/);
    assert.equal(fx.state.inputCalls.length, 0);

    // Concurrent observation refresh during foreground probe rejects before dispatch (even with matching obsId).
    const s4 = textOf(await fx.run({ action: "snapshot" }));
    const obs4 = obsIdOf(s4)!;
    let swapped = false;

    fx.state.onProbe = async () => {
        if (!swapped) {
            swapped = true;
            await fx.run({ action: "snapshot" });
        }
    };

    const concurrent = await fx.run({ action: "click", x: 10, y: 20, obsId: obs4 });

    fx.state.onProbe = undefined;
    assert.equal(concurrent.isError, true);
    assert.match(textOf(concurrent), /observation changed concurrently.*No input was sent/i);
    assert.equal(fx.state.inputCalls.length, 0);
});

test("ref pointer actions succeed on fresh locate and reject stale/covered/disabled/ambiguous refs with zero input", async () => {
    const fx = makeFixture();
    const snapText = textOf(await fx.run({ action: "snapshot" }));
    const saveRef = refFor(snapText, "Save")!;

    assert.equal(fx.desktop.lease.holder, undefined, "snapshot takes no lease");
    assert.match(snapText, /\[d3\] password text "Vault Password" \[editable\] \(value redacted\)/);

    for (const action of ["click", "double_click", "right_click", "move"] as const) {
        assert.equal((await fx.run({ action, ref: saveRef })).isError, undefined, action);
    }

    assert.equal(fx.state.inputCalls.length, 4);
    assert.deepEqual(fx.state.inputCalls[0]!.slice(-5), ["point", "140", "215", "click", "1"]);
    assert.deepEqual(fx.state.inputCalls[3]!.slice(-3), ["mousemove", "140", "215"]);

    await assert.rejects(
        fx.run({ action: "click", ref: saveRef, x: 10, y: 20 }),
        /either ref or x\/y/,
    );
    await assert.rejects(
        fx.run({ action: "drag", ref: saveRef, to_x: 10, to_y: 20 }),
        /only supported for/,
    );

    fx.state.inputCalls.length = 0;
    fx.state.locateReply = {
        ok: false,
        stale: true,
        reason: "target control is covered by window 2002 (Modal)",
    };
    const covered = await fx.run({ action: "click", ref: saveRef });

    assert.equal(covered.isError, true);
    assert.match(textOf(covered), /covered by window 2002.*No input was sent/);
    assert.equal(fx.state.inputCalls.length, 0);

    // Queued follow-up click without acknowledging new obsId is blocked with zero input.
    fx.state.locateReply = { ok: true, x: 140, y: 215, windowId: "1001", focused: false };
    assert.equal((await fx.run({ action: "click", ref: saveRef })).isError, true);
    assert.equal(fx.state.inputCalls.length, 0);

    // Screenshot clears snapshot refs.
    await fx.run({ action: "screenshot" });
    const unknown = await fx.run({ action: "click", ref: saveRef });

    assert.equal(unknown.isError, true);
    assert.match(textOf(unknown), /Unknown or stale desktop ref.*No input was sent/);
    assert.equal(fx.state.inputCalls.length, 0);
});

test("type(ref) validates text before clicking, enforces editable & focus-check, and reports post-click takeover accurately", async () => {
    const fx = makeFixture();
    const s1 = textOf(await fx.run({ action: "snapshot" }));
    const saveRef = refFor(s1, "Save")!;
    const fileRef = refFor(s1, "File name")!;

    await assert.rejects(fx.run({ action: "type", ref: fileRef, text: "" }), /type needs text/);
    await assert.rejects(
        fx.run({ action: "type", ref: fileRef, text: "a".repeat(1001) }),
        /up to 1000/,
    );
    assert.equal(fx.state.inputCalls.length, 0);
    assert.equal(fx.state.helperCalls.filter((c) => c[0] === "locate").length, 0);

    const nonEdit = await fx.run({ action: "type", ref: saveRef, text: "hello" });

    assert.equal(nonEdit.isError, true);
    assert.match(textOf(nonEdit), /not editable.*No input was sent/);
    assert.equal(fx.state.inputCalls.length, 0);

    const s2 = textOf(await fx.run({ action: "snapshot" }));
    const fileRef2 = refFor(s2, "File name")!;

    fx.state.locateReply = { ok: true, x: 310, y: 264, windowId: "1001", focused: false };
    fx.state.focusReply = { ok: true, focused: true };
    const typed = await fx.run({ action: "type", ref: fileRef2, text: "report.txt" });

    assert.equal(typed.isError, undefined);
    assert.equal(fx.state.inputCalls.length, 2);
    assert.deepEqual(fx.state.inputCalls[0]!.slice(-5), ["point", "310", "264", "click", "1"]);
    assert.deepEqual(fx.state.inputCalls[1]!.slice(-5), [
        "type",
        "--delay",
        "12",
        "--",
        "report.txt",
    ]);

    // Focus-check failure stops BEFORE typing.
    fx.state.inputCalls.length = 0;
    fx.state.focusReply = {
        ok: false,
        focused: false,
        reason: "element did not receive keyboard focus",
    };
    const noFocus = await fx.run({ action: "type", ref: fileRef2, text: "secret" });

    assert.equal(noFocus.isError, true);
    assert.match(textOf(noFocus), /focus check failed.*No text was typed/);
    assert.equal(fx.state.inputCalls.length, 1);

    // Owner takeover AFTER click reports click occurred and typing was withheld (not "No input was sent").
    const s3 = textOf(await fx.run({ action: "snapshot" }));
    const fileRef3 = refFor(s3, "File name")!;

    fx.state.inputCalls.length = 0;
    fx.state.focusReply = { ok: true, focused: true };

    fx.state.onFocusCheck = () => {
        fx.desktop.lease.take({ id: "owner:o", name: "Owner" }, true);
    };

    const stolen = await fx.run({ action: "type", ref: fileRef3, text: "should-not-type" });

    fx.state.onFocusCheck = undefined;
    assert.equal(stolen.isError, true);
    assert.match(textOf(stolen), /after the preliminary click.*typing was withheld/i);
    assert.doesNotMatch(textOf(stolen), /No input was sent/);
    assert.equal(fx.state.inputCalls.length, 1);
});

test("desktop-tree.py fixes: topmost-first override hit-test + signed geometry, ambiguous windows, object identity, and STATE_EDITABLE", () => {
    const pyCheck = `
import importlib.util, types
spec = importlib.util.spec_from_file_location("dt", ${JSON.stringify(PY_HELPER)})
dt = importlib.util.module_from_spec(spec); spec.loader.exec_module(dt)

# 1. Override-redirect hit-test: xwininfo -root -children is topmost-first; signed geometry +-10+-5 parses; fails closed when empty.
def make_runner(root_children, children_map, wininfo_map):
    def fake(argv, timeout=2.0):
        if argv == ["xwininfo", "-root", "-children"]: return root_children
        if argv[:3] == ["xwininfo", "-children", "-id"]: return children_map.get(argv[3], "")
        if argv[:2] == ["xwininfo", "-id"]: return wininfo_map.get(argv[2], "")
        return ""
    return fake

popup_above = "  0x200 \\"Popup\\": (\\"p\\" \\"P\\") 200x100+-10+-5 +-10+-5\\n  0x100 \\"Frame\\": () 800x600+0+0 +0+0\\n"
popup_below = "  0x100 \\"Frame\\": () 800x600+0+0 +0+0\\n  0x200 \\"Popup\\": (\\"p\\" \\"P\\") 200x100+-10+-5 +-10+-5\\n"
cmap = {"0x100": "0x101 \\"App\\"", "0x200": "0 children."}
wmap = {
    "0x200": "Map State: IsViewable\\nOverride Redirect State: yes\\nAbsolute upper-left X: -10\\nAbsolute upper-left Y: -5\\nWidth: 200\\nHeight: 100\\n",
}
dt.run_cmd = make_runner(popup_above, cmap, wmap)
assert dt.x11_override_check(50, 50, str(0x101))[0] is False, "popup above target must reject"
dt.run_cmd = make_runner(popup_below, cmap, wmap)
assert dt.x11_override_check(50, 50, str(0x101))[0] is True, "popup below target must allow"
dt.run_cmd = make_runner("", cmap, wmap)
assert dt.x11_override_check(50, 50, str(0x101))[0] is False, "empty xwininfo must fail closed"

# 2. Ambiguous same-PID same-title windows reject (None) & known PID never falls back to unrelated PID.
pya = types.SimpleNamespace(STATE_SHOWING=1, STATE_VISIBLE=2, STATE_SENSITIVE=3, STATE_ENABLED=4, STATE_EDITABLE=5, STATE_FOCUSED=6, STATE_CHECKED=7, STATE_SELECTED=8, STATE_EXPANDED=9, STATE_ACTIVE=10, DESKTOP_COORDS=0)
class FakeWin:
    def __init__(self, pid, name): self._pid, self.name = pid, name
    def get_process_id(self): return self._pid
    def getState(self): return types.SimpleNamespace(getStates=lambda: [pya.STATE_SHOWING, pya.STATE_VISIBLE])
    def queryComponent(self): return types.SimpleNamespace(getExtents=lambda _: types.SimpleNamespace(x=0, y=0, width=800, height=600))
stack = [
    {"windowId": "10", "pid": 42, "title": "Same", "x": 0, "y": 0, "w": 800, "h": 600},
    {"windowId": "11", "pid": 42, "title": "Same", "x": 0, "y": 0, "w": 800, "h": 600},
]
assert dt.match_x11(FakeWin(42, "Same"), 42, stack, "10", pya) is None, "tied same-PID same-title must reject"
assert dt.match_x11(FakeWin(999, "Same"), 999, stack, "10", pya) is None, "known PID must not match unrelated PID"

# 3. Object identity catches shifted sibling with identical role & name.
class FakeNode:
    def __init__(self, path, bus, role="push button", name="Apply", states=None):
        self.path, self.app, self._role, self.name, self._st = path, types.SimpleNamespace(bus_name=bus), role, name, (states or [])
    def getRoleName(self): return self._role
    def getState(self): return types.SimpleNamespace(getStates=lambda: self._st)
n1 = FakeNode("/a/1", ":1.1")
n2 = FakeNode("/a/2", ":1.1")
ns = types.SimpleNamespace(role="push button", name="Apply", object_id=dt.node_object_id(n1))
assert dt.verify_identity(n1, ns) is None
assert dt.verify_identity(n2, ns) is not None, "shifted sibling with different objectId must reject"
assert dt.verify_identity(n1, types.SimpleNamespace(role="push button", name="Apply", object_id="")) is not None

# 4. Positive STATE_EDITABLE required (read-only entry without STATE_EDITABLE is not editable).
_, ro_edit = dt.state_summary({pya.STATE_SENSITIVE, pya.STATE_ENABLED}, pya)
_, rw_edit = dt.state_summary({pya.STATE_SENSITIVE, pya.STATE_ENABLED, pya.STATE_EDITABLE}, pya)
assert ro_edit is False and rw_edit is True
print("PY_UNIT_OK")
`;
    const out = execFileSync("python3", ["-B", "-c", pyCheck], { encoding: "utf8" });

    assert.match(out, /PY_UNIT_OK/);
});
