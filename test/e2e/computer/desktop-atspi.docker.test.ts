// Isolated real-image AT-SPI2 desktop smoke test. Opt in with NADI_TEST_DOCKER=docker.
// Uses dockerFixture (guardedDocker) so it never touches the live Computer container or ~/.nadi.
import assert from "node:assert/strict";
import { after, test, type TestContext } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId, ToolExecutionApi } from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { Computer } from "../../../src/server/nadi/computer/computer.ts";
import { Desktop } from "../../../src/server/nadi/computer/access/desktop.ts";
import {
    runTreeHelper,
    type DesktopTreeNode,
    type DesktopTreeSnapshot,
} from "../../../src/server/nadi/computer/access/desktop-tree.ts";
import { dockerFixture, dockerTestEnabled } from "../../computer-docker-fixture.ts";
import { cleanUp, root, until } from "../../helpers.ts";

const enabled = dockerTestEnabled();
const fixture = dockerFixture("nadi-atspi-smoke", root);
const { name, options, docker } = fixture;

type ToolReply = {
    output: readonly { type: string; text?: string; data?: string }[];
    isError?: boolean;
};
type RunTool = (args: Record<string, unknown>) => Promise<ToolReply>;

const textOf = (res: ToolReply) =>
    res.output
        .filter((b) => b.type === "text")
        .map((b) => b.text ?? "")
        .join("\n");

const SMOKE_SERVER_PY = `
import http.server, urllib.parse
HTML = """<!doctype html><html><head><title>AT-SPI Smoke App</title>
<style>body{font:16px sans-serif;margin:16px}button,input{margin:4px;padding:6px 10px}</style>
</head><body>
<h1>AT-SPI Smoke App</h1>
<div>
  <label for="note">Status Note</label>
  <input id="note" type="text" aria-label="Status Note" oninput="fetch('/note?v='+encodeURIComponent(this.value))">
  <label for="ro">Readonly Field</label>
  <input id="ro" type="text" readonly aria-label="Readonly Field" value="locked">
  <label for="pw">Vault Password</label>
  <input id="pw" type="password" aria-label="Vault Password" value="TopSecret999!">
</div>
<div id="apply-row">
  <button id="a1" onclick="fetch('/click?id=a1')">Apply</button>
  <button id="a2" onclick="fetch('/click?id=a2')">Apply</button>
  <button id="rm1" onclick="document.getElementById('a1')?.remove();fetch('/click?id=rm1')">Remove First Apply</button>
  <button id="dis" disabled>Delete All</button>
</div>
<div>""" + "".join(f'<button>Extra Control {i}</button>' for i in range(1, 36)) + """</div>
</body></html>"""
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        p = urllib.parse.urlparse(self.path)
        q = urllib.parse.parse_qs(p.query)
        if p.path == "/note":
            open("/tmp/smoke-note.txt", "w").write(q.get("v", [""])[0])
            self.send_response(204); self.end_headers(); return
        if p.path == "/click":
            open("/tmp/smoke-clicks.txt", "a").write(q.get("id", [""])[0] + "\\n")
            self.send_response(204); self.end_headers(); return
        body = HTML.encode()
        self.send_response(200); self.send_header("Content-Type", "text/html"); self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body)
    def log_message(self, *a): pass
http.server.HTTPServer(("127.0.0.1", 18765), H).serve_forever()
`;

const OVERRIDE_POPUP_PY = `
import ctypes, os, signal, sys, time
x, y, w, h, mode = int(sys.argv[1]), int(sys.argv[2]), int(sys.argv[3]), int(sys.argv[4]), sys.argv[5]
x11 = ctypes.CDLL("libX11.so.6")
x11.XOpenDisplay.restype = ctypes.c_void_p
x11.XDefaultScreen.argtypes = [ctypes.c_void_p]
x11.XRootWindow.argtypes = [ctypes.c_void_p, ctypes.c_int]
x11.XRootWindow.restype = ctypes.c_ulong
class XSetWindowAttributes(ctypes.Structure):
    _fields_ = [("background_pixmap", ctypes.c_ulong), ("background_pixel", ctypes.c_ulong), ("border_pixmap", ctypes.c_ulong), ("border_pixel", ctypes.c_ulong), ("bit_gravity", ctypes.c_int), ("win_gravity", ctypes.c_int), ("backing_store", ctypes.c_int), ("backing_planes", ctypes.c_ulong), ("backing_pixel", ctypes.c_ulong), ("save_under", ctypes.c_int), ("event_mask", ctypes.c_long), ("do_not_propagate_mask", ctypes.c_long), ("override_redirect", ctypes.c_int), ("colormap", ctypes.c_ulong), ("cursor", ctypes.c_ulong)]
x11.XCreateWindow.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_int, ctypes.c_int, ctypes.c_uint, ctypes.c_uint, ctypes.c_uint, ctypes.c_int, ctypes.c_uint, ctypes.c_void_p, ctypes.c_ulong, ctypes.POINTER(XSetWindowAttributes)]
x11.XCreateWindow.restype = ctypes.c_ulong
dpy = x11.XOpenDisplay(os.environ.get("DISPLAY", ":100").encode())
scr = x11.XDefaultScreen(dpy)
root = x11.XRootWindow(dpy, scr)
attrs = XSetWindowAttributes()
attrs.override_redirect = 1
win = x11.XCreateWindow(dpy, root, x, y, w, h, 0, 0, 1, None, (1 << 9), ctypes.byref(attrs))
if mode == "below":
    x11.XMapWindow(dpy, win); x11.XLowerWindow(dpy, win)
else:
    x11.XMapRaised(dpy, win)
x11.XFlush(dpy)
open("/tmp/popup-ready", "w").write(str(win))
signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
while True: time.sleep(1)
`;

async function launchSmokeApp(env: ExecutionEnv, t: TestContext) {
    await env.writeFile("/tmp/smoke-server.py", SMOKE_SERVER_PY, BACKGROUND_CONTEXT);
    await env.writeFile("/tmp/override-popup.py", OVERRIDE_POPUP_PY, BACKGROUND_CONTEXT);
    await docker([
        "exec",
        "-d",
        name,
        "sh",
        "-c",
        "python3 /tmp/smoke-server.py >/tmp/smoke-server.log 2>&1",
    ]);
    await until(
        async () =>
            (await docker(["exec", name, "curl", "-sf", "http://127.0.0.1:18765/"]).catch(
                () => "",
            )) !== "",
        "smoke HTTP server",
        15_000,
    );
    await docker([
        "exec",
        "-d",
        name,
        "sh",
        "-c",
        "export DISPLAY=:100; [ -r /tmp/nadi/dbus-session ] && . /tmp/nadi/dbus-session; " +
            "chromium --test-type --no-sandbox --disable-dev-shm-usage --disable-gpu " +
            "--force-renderer-accessibility --no-first-run --no-default-browser-check " +
            "--user-data-dir=/tmp/smoke-chrome --app=http://127.0.0.1:18765/ >/tmp/smoke-chrome.log 2>&1",
    ]);

    let rawSnap: DesktopTreeSnapshot | undefined;

    await until(
        async () => {
            try {
                const snap = await runTreeHelper<DesktopTreeSnapshot & { ok: boolean }>(
                    env,
                    ["snapshot", "--max-chars", "12000", "--max-nodes", "250"],
                    BACKGROUND_CONTEXT,
                );

                if (
                    snap.ok &&
                    JSON.stringify(snap).length > 2048 &&
                    snap.nodes.some((n) => n.name === "Status Note" && n.objectId !== "") &&
                    snap.nodes.some((n) => n.name === "Vault Password")
                ) {
                    rawSnap = snap;

                    return true;
                }
            } catch {
                // Window still initializing.
            }

            return false;
        },
        "AT-SPI tree > 2 KB with objectId",
        30_000,
    );

    const rawJson = JSON.stringify(rawSnap);

    t.diagnostic(`raw AT-SPI JSON bytes=${rawJson.length}, nodes=${rawSnap!.nodes.length}`);
    assert.ok(rawJson.length > 2048, "raw AT-SPI snapshot exceeds 2 KB");
    assert.equal(rawJson.includes("TopSecret999!"), false, "password never leaked in raw JSON");
}

async function verifyRefsTypingAndReplacement(run: RunTool) {
    const snapRes = await run({ action: "snapshot" });
    const snapText = textOf(snapRes);

    assert.equal(snapRes.isError, undefined, snapText);
    assert.match(snapText, /Observation: d\d+$/);
    assert.equal(snapText.includes("TopSecret999!"), false);
    assert.match(snapText, /password text "Vault Password".*\(value redacted\)/);

    const applyRefs = [...snapText.matchAll(/\[(d\d+)\] push button "Apply"/g)].map((m) => m[1]!);
    const disabledRef = /\[(d\d+)\] push button "Delete All" \[disabled\]/.exec(snapText)?.[1];
    const noteRef = /\[(d\d+)\] (?:entry|text) "Status Note"/.exec(snapText)?.[1];
    const roRef = /\[(d\d+)\] (?:entry|text) "Readonly Field"/.exec(snapText)?.[1];
    const rm1Ref = /\[(d\d+)\] push button "Remove First Apply"/.exec(snapText)?.[1];

    assert.equal(applyRefs.length, 2, "both repeated 'Apply' buttons exposed as distinct refs");
    assert.ok(disabledRef && noteRef && roRef && rm1Ref);

    // Disabled button & read-only entry rejected with zero input.
    assert.equal((await run({ action: "click", ref: disabledRef })).isError, true);
    const snap2 = textOf(await run({ action: "snapshot" }));
    const roRef2 = /\[(d\d+)\] (?:entry|text) "Readonly Field"/.exec(snap2)![1]!;
    const roRes = await run({ action: "type", ref: roRef2, text: "nope" });

    assert.equal(roRes.isError, true);
    assert.match(textOf(roRes), /not editable.*No input was sent/);

    // Real editable input: click + AT-SPI focus-check + type.
    const snap3 = textOf(await run({ action: "snapshot" }));
    const noteRef3 = /\[(d\d+)\] (?:entry|text) "Status Note"/.exec(snap3)![1]!;
    const typeRes = await run({ action: "type", ref: noteRef3, text: "hello-atspi" });

    assert.equal(typeRes.isError, undefined, textOf(typeRes));
    await until(
        async () =>
            (await docker(["exec", name, "cat", "/tmp/smoke-note.txt"]).catch(() => "")) ===
            "hello-atspi",
        "typed text reached Status Note input",
        5_000,
    );

    // Repeated-label replacement: remove first 'Apply' so second shifts into its index; old ref MUST reject!
    const snap4 = textOf(await run({ action: "snapshot" }));
    const [firstApplyRef, secondApplyRef] = [
        ...snap4.matchAll(/\[(d\d+)\] push button "Apply"/g),
    ].map((m) => m[1]!);
    const rmRef4 = /\[(d\d+)\] push button "Remove First Apply"/.exec(snap4)![1]!;

    assert.equal((await run({ action: "click", ref: rmRef4 })).isError, undefined);
    await until(
        async () =>
            (await docker(["exec", name, "cat", "/tmp/smoke-clicks.txt"]).catch(() => "")).includes(
                "rm1",
            ),
        "first Apply removed",
        5_000,
    );
    const shiftedReject = await run({ action: "click", ref: firstApplyRef });

    assert.equal(shiftedReject.isError, true);
    assert.match(textOf(shiftedReject), /identity changed|No input was sent/i);
    assert.equal(
        (await docker(["exec", name, "cat", "/tmp/smoke-clicks.txt"])).includes("a2"),
        false,
        "second Apply was NOT clicked via removed first Apply's ref",
    );
    // Positive control: fresh snapshot clicks the remaining second Apply (a2) cleanly!
    const snap5 = textOf(await run({ action: "snapshot" }));
    const survivingApplyRef = /\[(d\d+)\] push button "Apply"/.exec(snap5)![1]!;

    assert.notEqual(survivingApplyRef, firstApplyRef);
    assert.notEqual(survivingApplyRef, secondApplyRef);
    assert.equal((await run({ action: "click", ref: survivingApplyRef })).isError, undefined);
    await until(
        async () =>
            (await docker(["exec", name, "cat", "/tmp/smoke-clicks.txt"]).catch(() => "")).includes(
                "a2",
            ),
        "surviving Apply (a2) clicked",
        5_000,
    );
}

async function locateNode(env: ExecutionEnv, node: DesktopTreeNode) {
    return runTreeHelper<{ ok: boolean; stale?: boolean; reason?: string }>(
        env,
        [
            "locate",
            "--path",
            node.path,
            "--role",
            node.role,
            "--name",
            node.name,
            "--object-id",
            node.objectId,
            "--window",
            node.x11WindowId,
            "--editable",
            "0",
        ],
        BACKGROUND_CONTEXT,
    );
}

async function verifyPopupOcclusionAndXtermFallback(env: ExecutionEnv, run: RunTool) {
    const snap = await runTreeHelper<DesktopTreeSnapshot & { ok: boolean }>(
        env,
        ["snapshot", "--max-chars", "12000", "--max-nodes", "250"],
        BACKGROUND_CONTEXT,
    );
    const applyNode = snap.nodes.find((n) => n.name === "Apply")!;

    assert.ok(applyNode && applyNode.objectId !== "");
    assert.equal((await locateNode(env, applyNode)).ok, true, "unobstructed control locates ok");

    // 1. Real override-redirect popup ABOVE active Chromium covering Apply -> MUST reject as overlay/popup!
    await docker(["exec", name, "rm", "-f", "/tmp/popup-ready"]);
    await docker([
        "exec",
        "-d",
        name,
        "sh",
        "-c",
        `DISPLAY=:100 python3 /tmp/override-popup.py ${Math.max(0, applyNode.x - 10)} ${Math.max(0, applyNode.y - 10)} 240 120 above >/tmp/popup.log 2>&1`,
    ]);
    await until(
        async () =>
            (await docker(["exec", name, "cat", "/tmp/popup-ready"]).catch(() => "")) !== "",
        "override-redirect popup mapped above",
        5_000,
    );
    const covered = await locateNode(env, applyNode);

    assert.equal(covered.ok, false, "override-redirect popup above target must reject");
    assert.match(covered.reason ?? "", /overlay or popup window/i);
    await docker(["exec", name, "pkill", "-f", "override-popup.py"]).catch(() => undefined);

    // 2. Real override-redirect popup BELOW active Chromium -> MUST allow!
    await docker(["exec", name, "rm", "-f", "/tmp/popup-ready"]);
    await docker([
        "exec",
        "-d",
        name,
        "sh",
        "-c",
        `DISPLAY=:100 python3 /tmp/override-popup.py ${Math.max(0, applyNode.x - 10)} ${Math.max(0, applyNode.y - 10)} 240 120 below >/tmp/popup.log 2>&1`,
    ]);
    await until(
        async () =>
            (await docker(["exec", name, "cat", "/tmp/popup-ready"]).catch(() => "")) !== "",
        "override-redirect popup mapped below",
        5_000,
    );
    const below = await locateNode(env, applyNode);

    assert.equal(below.ok, true, `popup below target must allow (got ${below.reason})`);
    await docker(["exec", name, "pkill", "-f", "override-popup.py"]).catch(() => undefined);

    // 3. Close Chromium & open xterm -> visual fallback works cleanly.
    await docker([
        "exec",
        "-d",
        name,
        "sh",
        "-c",
        "DISPLAY=:100 xterm -T FallbackTerm -geometry 80x24+10+10 -e sleep 60 >/dev/null 2>&1",
    ]);
    await docker(["exec", name, "pkill", "-f", "smoke-chrome"]).catch(() => undefined);
    await until(
        async () => {
            const res = await run({ action: "snapshot" });

            return (
                res.isError === undefined && textOf(res).includes("No accessible controls found")
            );
        },
        "xterm visual fallback snapshot",
        10_000,
    );
    const shot = await run({ action: "screenshot" });

    assert.equal(shot.isError, undefined);
    assert.ok(shot.output.some((b) => b.type === "image"));
    assert.match(textOf(shot), /Observation: d\d+/);
}

after(async () => {
    try {
        if (enabled) {
            await fixture.cleanup();
        }
    } finally {
        cleanUp();
    }
});

test(
    "built Computer image verifies AT-SPI objectId, readonly rejection, live override-redirect popup above/below, and xterm fallback",
    { skip: !enabled, timeout: 600_000 },
    async (t) => {
        await fixture.warm();
        const computer = new Computer(options);

        t.after(async () => {
            await computer.close();
        });
        await computer.start();

        const env = computer.env("/home/nadi");
        const desktop = new Desktop({
            computer,
            computerCamofox: { closeManual: async () => undefined },
            bots: { of: () => ({ name: "SmokeBot" }) },
            onHost: () => false,
            rootOf: (id: ConversationId) => id,
            now: () => Date.now(),
        } as never);
        const tool = desktop.extension.tools!.find(({ name }) => name === "desktop")!;
        const run: RunTool = (args) =>
            tool.execute(
                args as never,
                { conversationId: 1 as ConversationId, env } as unknown as ToolExecutionApi,
                BACKGROUND_CONTEXT,
            ) as Promise<ToolReply>;

        await launchSmokeApp(env, t);
        await verifyRefsTypingAndReplacement(run);
        await verifyPopupOcclusionAndXtermFallback(env, run);
    },
);
