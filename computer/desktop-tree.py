#!/usr/bin/env python3
"""AT-SPI2 semantic desktop snapshot, X11 foreground/stacking locate, and focus check."""
from __future__ import annotations
import argparse, json, re, subprocess, sys, time
from typing import Any

W, H, MAX_VISITED, MAX_NAME = 1280, 800, 2000, 80
INTERACTIVE = frozenset({
    "push button", "toggle button", "radio button", "check box", "menu item", "check menu item",
    "radio menu item", "combo box", "text", "entry", "password text", "spin button", "slider",
    "link", "page tab", "list item", "tree item", "table cell", "menu", "menu bar", "tool bar", "switch", "button",
})
CONTEXT = frozenset({"heading", "label", "static", "alert", "dialog", "frame", "window", "status bar"})
HEX_RE = re.compile(r"0x[0-9a-fA-F]+")
CHILD_RE = re.compile(r"^\s*(0x[0-9a-fA-F]+)\s.*?\s(\d+)x(\d+)[+-]-?\d+[+-]-?\d+\s+\+?(-?\d+)\+?(-?\d+)\s*$")

emit = lambda payload: (sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n"), 0)[1]
clip = lambda v: " ".join((v or "").split())[:MAX_NAME]
in_rect = lambda rx, ry, rw, rh, px, py: rx <= px < rx + rw and ry <= py < ry + rh
is_pwd = lambda role: "password" in role.lower().replace("-", " ").replace("_", " ")

def run_cmd(argv: list[str], timeout: float = 2.0) -> str:
    try:
        res = subprocess.run(argv, capture_output=True, text=True, timeout=timeout, check=False)
        return res.stdout if res.returncode == 0 else ""
    except Exception as exc:
        print(f"cmd failed ({argv[0]}): {exc}", file=sys.stderr)
        return ""

def load_pyatspi() -> Any:
    try:
        import pyatspi  # type: ignore[import-not-found]
        return pyatspi
    except Exception as exc:
        print(f"pyatspi unavailable: {exc}", file=sys.stderr)
        return None

def x11_active() -> dict[str, str]:
    wid = run_cmd(["xdotool", "getactivewindow"]).strip()
    return {"windowId": wid, "windowTitle": clip(run_cmd(["xdotool", "getwindowname", wid])) or "none"} if wid else {"windowId": "none", "windowTitle": "none"}

def parse_xwininfo(raw: str) -> dict[str, Any] | None:
    f = {k.strip(): v.strip() for line in raw.splitlines() if ":" in line for k, v in [line.split(":", 1)]}
    try:
        return {
            "viewable": f.get("Map State") == "IsViewable", "override": f.get("Override Redirect State") == "yes",
            "x": int(f["Absolute upper-left X"]), "y": int(f["Absolute upper-left Y"]), "w": int(f["Width"]), "h": int(f["Height"]),
        }
    except (KeyError, ValueError):
        return None

def parse_xprop(raw: str) -> tuple[int, list[int], str]:
    pid, ext, title = 0, [0, 0, 0, 0], ""
    for line in raw.splitlines():
        if line.startswith("_NET_WM_PID(") and "=" in line:
            nums = re.findall(r"\d+", line.split("=", 1)[1])
            pid = int(nums[0]) if nums else 0
        elif line.startswith("_NET_FRAME_EXTENTS(") and "=" in line:
            nums = [int(n) for n in re.findall(r"-?\d+", line.split("=", 1)[1])]
            ext = nums if len(nums) == 4 else ext
        elif ("_NET_WM_NAME(" in line or line.startswith("WM_NAME(")) and not title:
            m = re.search(r'=\s*"(.*)"\s*$', line)
            title = clip(m.group(1)) if m else title
    return pid, ext, title

def x11_win_meta(wid: str) -> dict[str, Any] | None:
    info = parse_xwininfo(run_cmd(["xwininfo", "-id", wid]))
    if not info or not info["viewable"]:
        return None
    pid, (l, r, t, b), title = parse_xprop(run_cmd(["xprop", "-id", wid, "_NET_WM_PID", "_NET_FRAME_EXTENTS", "_NET_WM_NAME", "WM_NAME"]))
    return {
        "windowId": wid, "pid": pid, "title": title or clip(run_cmd(["xdotool", "getwindowname", wid])),
        "x": info["x"], "y": info["y"], "w": info["w"], "h": info["h"],
        "fx": info["x"] - l, "fy": info["y"] - t, "fw": info["w"] + l + r, "fh": info["h"] + t + b,
    }

def x11_stack() -> list[dict[str, Any]]:
    ids = HEX_RE.findall(run_cmd(["xprop", "-root", "_NET_CLIENT_LIST_STACKING"]))
    return [m for h in reversed(ids) if (m := x11_win_meta(str(int(h, 16)))) is not None]

def inspect_root_child(cid: str, target: int) -> tuple[str, str]:
    if int(cid, 16) == target:
        return "target", ""
    children_raw = run_cmd(["xwininfo", "-children", "-id", cid])
    if not children_raw.strip():
        return "blocked", "could not inspect overlapping X11 window"
    if any(int(x, 16) == target for x in HEX_RE.findall(children_raw)):
        return "target", ""
    info = parse_xwininfo(run_cmd(["xwininfo", "-id", cid]))
    if info is None:
        return "blocked", "could not inspect overlapping X11 window"
    if not info["viewable"]:
        return "skip", ""
    return "blocked", "target control is covered by an overlay or popup window" if info["override"] else "target control is covered by another window"

def x11_override_check(px: int, py: int, target_wid: str) -> tuple[bool, str]:
    raw = run_cmd(["xwininfo", "-root", "-children"])
    if not raw.strip():
        return False, "could not verify X11 window stacking order"
    target = int(target_wid)
    # xwininfo -root -children already lists children topmost-first.
    for line in raw.splitlines():
        m = CHILD_RE.match(line)
        if not m:
            continue
        cid, w, h, left, top = m.group(1), int(m.group(2)), int(m.group(3)), int(m.group(4)), int(m.group(5))
        if w <= 0 or h <= 0 or not in_rect(left, top, w, h, px, py):
            continue
        verdict, reason = inspect_root_child(cid, target)
        if verdict != "skip":
            return verdict == "target", reason
    return False, "target window was not found covering target point in X11 stacking order"

def x11_hit_test(target_wid: str, px: int, py: int, stack: list[dict[str, Any]]) -> tuple[bool, str]:
    if not target_wid or target_wid == "none" or x11_active()["windowId"] != target_wid:
        return False, "target window is no longer the active foreground window"
    top = next((w for w in stack if in_rect(w["fx"], w["fy"], w["fw"], w["fh"], px, py)), None)
    if top is None:
        return False, "target point is outside all visible windows"
    if top["windowId"] != target_wid:
        return False, f"target control is covered by window {top['windowId']} ({top['title']})"
    return x11_override_check(px, py, target_wid)

def safe_states(node: Any) -> set[Any]:
    try: return set(node.getState().getStates())
    except Exception: return set()

def safe_role_name(node: Any) -> tuple[str, str]:
    try: role = str(node.getRoleName() or "").strip().lower()
    except Exception: role = ""
    try: raw = node.name
    except Exception: raw = ""
    return role, ("" if is_pwd(role) and not raw else clip(raw))

def node_object_id(node: Any) -> str:
    try: obj_path = str(getattr(node, "path", "") or "").strip()
    except Exception: obj_path = ""
    if not obj_path:
        return ""
    try:
        app = getattr(node, "app", None)
        bus = str(getattr(app, "bus_name", "") or "").strip() if app is not None else ""
    except Exception:
        bus = ""
    try: acc_id = str(node.get_accessible_id() or "").strip() if hasattr(node, "get_accessible_id") else ""
    except Exception: acc_id = ""
    return f"{bus}|{obj_path}|{acc_id}" if acc_id else f"{bus}|{obj_path}"

def safe_bounds(node: Any, pyatspi: Any) -> tuple[int, int, int, int] | None:
    try: e = node.queryComponent().getExtents(pyatspi.DESKTOP_COORDS)
    except Exception: return None
    x, y, w, h = int(e.x), int(e.y), int(e.width), int(e.height)
    return None if (w <= 0 or h <= 0 or x + w <= 0 or y + h <= 0 or x >= W or y >= H) else (x, y, w, h)

def state_summary(states: set[Any], pyatspi: Any) -> tuple[list[str], bool]:
    dis = pyatspi.STATE_SENSITIVE not in states or pyatspi.STATE_ENABLED not in states
    edit = (pyatspi.STATE_EDITABLE in states) and not dis
    flags = (("focused", pyatspi.STATE_FOCUSED in states), ("checked", pyatspi.STATE_CHECKED in states), ("selected", pyatspi.STATE_SELECTED in states), ("expanded", pyatspi.STATE_EXPANDED in states), ("disabled", dis), ("editable", edit), ("active", pyatspi.STATE_ACTIVE in states))
    return [k for k, v in flags if v], edit

def bounds_score(b: tuple[int, int, int, int] | None, c: dict[str, Any]) -> int:
    if not b or b[0] >= c["x"] + c["w"] or b[0] + b[2] <= c["x"] or b[1] >= c["y"] + c["h"] or b[1] + b[3] <= c["y"]:
        return 0
    exact = all(abs(a - d) <= 4 for a, d in zip(b, (c["x"], c["y"], c["w"], c["h"])))
    return 5 if exact else 3

def score_candidate(c: dict[str, Any], p: dict[str, Any]) -> int:
    t = p["title"]
    s = (1 if p["solo"] else 0) + bounds_score(p["bounds"], c)
    if t and c["title"] == t:
        s += 4
    elif t and (t in c["title"] or c["title"] in t):
        s += 2
    return s + (3 if p["active"] and c["windowId"] == p["aid"] else 0)

def match_x11(win: Any, app_pid: int, stack: list[dict[str, Any]], aid: str, pyatspi: Any) -> dict[str, Any] | None:
    try: pid = int(win.get_process_id() or 0) or app_pid
    except Exception: pid = app_pid
    pool = [w for w in stack if w["pid"] == pid] if pid > 0 else [w for w in stack if w["pid"] == 0]
    if not pool:
        return None
    probe = {"title": clip(getattr(win, "name", "")), "bounds": safe_bounds(win, pyatspi), "active": pyatspi.STATE_ACTIVE in safe_states(win), "aid": aid, "solo": len(pool) == 1 and pid > 0}
    scored = [(score_candidate(c, probe), c) for c in pool]
    best_score = max(s for s, _ in scored)
    if best_score <= 0:
        return None
    winners = [c for s, c in scored if s == best_score]
    return winners[0] if len(winners) == 1 else None

def collect_windows(desktop: Any, stack: list[dict[str, Any]], aid: str, pyatspi: Any) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    targets, summaries = [], []
    for ai in range(desktop.childCount):
        app = desktop.getChildAtIndex(ai)
        if app is None: continue
        aname = clip(getattr(app, "name", "")) or "app"
        try: apid = int(app.get_process_id() or 0)
        except Exception: apid = 0
        for wi in range(app.childCount):
            win = app.getChildAtIndex(wi)
            st = safe_states(win) if win is not None else set()
            if win is None or pyatspi.STATE_SHOWING not in st or pyatspi.STATE_VISIBLE not in st: continue
            m = match_x11(win, apid, stack, aid, pyatspi)
            wid, wtitle = (m["windowId"] if m else ""), clip(getattr(win, "name", "")) or (m["title"] if m else "")
            act = bool(wid and wid == aid)
            targets.append({"node": win, "path": f"{ai}/{wi}", "appName": aname, "windowTitle": wtitle, "x11WindowId": wid, "active": act})
            summaries.append({"windowId": wid, "title": wtitle, "appName": aname, "active": act})
    targets.sort(key=lambda i: 0 if i["active"] else 1)
    summaries.sort(key=lambda i: 0 if i["active"] else 1)
    return targets, summaries

def record_node(node: Any, path: str, winfo: dict[str, Any], ctx: dict[str, Any], st: set[Any]) -> None:
    role, name = safe_role_name(node)
    if role not in INTERACTIVE and not (role in CONTEXT and name): return
    bounds = safe_bounds(node, ctx["pyatspi"])
    if bounds is None: return
    labels, edit = state_summary(st, ctx["pyatspi"])
    ref = f"d{len(ctx['nodes']) + 1}"
    cost = len(ref) + len(role) + len(name) + 32
    if ctx["chars"] + cost > ctx["max_chars"] and ctx["nodes"]:
        ctx["truncated"] = True
        return
    ctx["chars"] += cost
    ctx["nodes"].append({"ref": ref, "role": role, "name": name, "appName": winfo["appName"], "windowTitle": winfo["windowTitle"], "x11WindowId": winfo["x11WindowId"], "states": labels, "editable": edit, "x": bounds[0], "y": bounds[1], "w": bounds[2], "h": bounds[3], "path": path, "objectId": node_object_id(node)})

def budget_hit(ctx: dict[str, Any]) -> bool:
    if ctx["visited"] >= MAX_VISITED or len(ctx["nodes"]) >= ctx["max_nodes"] or ctx["truncated"]:
        ctx["truncated"] = True
        return True
    return False

def walk_subtree(node: Any, path: str, winfo: dict[str, Any], ctx: dict[str, Any]) -> None:
    if budget_hit(ctx): return
    ctx["visited"] += 1
    st, pyatspi = safe_states(node), ctx["pyatspi"]
    if pyatspi.STATE_SHOWING not in st or pyatspi.STATE_VISIBLE not in st: return
    record_node(node, path, winfo, ctx, st)
    for idx in range(int(getattr(node, "childCount", 0) or 0)):
        if budget_hit(ctx): return
        try: child = node.getChildAtIndex(idx)
        except Exception: continue
        if child is not None: walk_subtree(child, f"{path}/{idx}", winfo, ctx)

def resolve_path(desktop: Any, path_str: str) -> Any:
    parts = [p for p in path_str.split("/") if p]
    cur = desktop if parts else None
    for part in parts:
        try:
            idx = int(part)
            cur = cur.getChildAtIndex(idx) if cur is not None and 0 <= idx < cur.childCount else None
        except Exception:
            return None
    return cur

def verify_identity(node: Any, args: argparse.Namespace) -> str | None:
    ar, an = safe_role_name(node)
    if ar != args.role.lower() or an != clip(args.name):
        return f'element changed (expected {args.role} "{args.name}", got {ar} "{an}")'
    actual_oid = node_object_id(node)
    if not args.object_id or not actual_oid or actual_oid != args.object_id:
        return "element object identity changed or cannot be verified"
    return None

def cmd_snapshot(args: argparse.Namespace) -> int:
    pyatspi = load_pyatspi()
    if pyatspi is None: return emit({"ok": False, "reason": "pyatspi is not installed"}) or 1
    active, stack = x11_active(), x11_stack()
    targets, summaries = collect_windows(pyatspi.Registry.getDesktop(0), stack, active["windowId"], pyatspi)
    ctx = {"pyatspi": pyatspi, "nodes": [], "visited": 0, "chars": 0, "max_chars": max(200, args.max_chars), "max_nodes": max(1, args.max_nodes), "truncated": False}
    for t in targets: walk_subtree(t["node"], t["path"], t, ctx)
    return emit({"ok": True, "activeWindow": active, "windows": summaries, "nodes": ctx["nodes"], "visited": ctx["visited"], "truncated": ctx["truncated"]})

def ancestor_matches(desktop: Any, path_str: str, wid: str, stack: list[dict[str, Any]], pyatspi: Any) -> bool:
    parts = [p for p in path_str.split("/") if p]
    app, win = (resolve_path(desktop, parts[0]), resolve_path(desktop, f"{parts[0]}/{parts[1]}")) if len(parts) >= 2 else (None, None)
    if app is None or win is None: return False
    try: apid = int(app.get_process_id() or 0)
    except Exception: apid = 0
    matched = match_x11(win, apid, stack, wid, pyatspi)
    return matched is not None and matched["windowId"] == wid

def check_node_target(node: Any, args: argparse.Namespace, pyatspi: Any) -> tuple[str | None, tuple[int, int] | None, set[Any]]:
    mismatch = verify_identity(node, args)
    if mismatch:
        return mismatch, None, set()
    st = safe_states(node)
    if pyatspi.STATE_SHOWING not in st or pyatspi.STATE_VISIBLE not in st: return "element is no longer visible", None, st
    labels, edit = state_summary(st, pyatspi)
    if "disabled" in labels: return "element is disabled", None, st
    if args.editable and not edit: return "element is not editable", None, st
    b = safe_bounds(node, pyatspi)
    if b is None: return "element is offscreen or has empty bounds", None, st
    return None, (min(W - 1, (max(0, b[0]) + min(W, b[0] + b[2])) // 2), min(H - 1, (max(0, b[1]) + min(H, b[1] + b[3])) // 2)), st

def cmd_locate(args: argparse.Namespace) -> int:
    fail = lambda r: emit({"ok": False, "stale": True, "reason": r})
    pyatspi = load_pyatspi()
    if pyatspi is None: return fail("pyatspi is not installed")
    desktop = pyatspi.Registry.getDesktop(0)
    node = resolve_path(desktop, args.path)
    if node is None: return fail("element no longer exists in accessibility tree")
    err, pt, st = check_node_target(node, args, pyatspi)
    if err or pt is None: return fail(err or "element is offscreen")
    stack = x11_stack()
    hit_ok, hit_reason = x11_hit_test(args.window, pt[0], pt[1], stack)
    if not hit_ok or not ancestor_matches(desktop, args.path, args.window, stack, pyatspi):
        return fail(hit_reason or "target window match is ambiguous or no longer foreground")
    return emit({"ok": True, "x": pt[0], "y": pt[1], "windowId": args.window, "focused": pyatspi.STATE_FOCUSED in st})

def has_focus(node: Any, pyatspi: Any) -> bool:
    if pyatspi.STATE_FOCUSED in safe_states(node): return True
    if safe_role_name(node)[0] != "combo box": return False
    return any((c := node.getChildAtIndex(i)) is not None and pyatspi.STATE_FOCUSED in safe_states(c) for i in range(min(int(getattr(node, "childCount", 0) or 0), 4)))

def cmd_focus_check(args: argparse.Namespace) -> int:
    pyatspi = load_pyatspi()
    if pyatspi is None: return emit({"ok": False, "focused": False, "reason": "pyatspi is not installed"})
    desktop, last_reason = pyatspi.Registry.getDesktop(0), "element did not receive keyboard focus"
    for attempt in range(4):
        if args.window and x11_active()["windowId"] != args.window: return emit({"ok": False, "focused": False, "reason": "target window lost focus"})
        node = resolve_path(desktop, args.path)
        if node is None: last_reason = "element disappeared before focus check"
        else:
            mismatch = verify_identity(node, args)
            if not mismatch and has_focus(node, pyatspi): return emit({"ok": True, "focused": True})
            if mismatch: last_reason = mismatch
        if attempt < 3: time.sleep(0.08)
    return emit({"ok": False, "focused": False, "reason": last_reason})

def main() -> int:
    p = argparse.ArgumentParser(description="Nadi desktop AT-SPI2 helper")
    sub = p.add_subparsers(dest="cmd", required=True)
    s = sub.add_parser("snapshot")
    s.add_argument("--max-chars", type=int, default=8000)
    s.add_argument("--max-nodes", type=int, default=250)
    for name, need_edit in (("locate", True), ("focus-check", False)):
        c = sub.add_parser(name)
        for flag in ("--path", "--role", "--name", "--object-id"): c.add_argument(flag, required=True)
        c.add_argument("--window", required=need_edit, default="")
        if need_edit: c.add_argument("--editable", type=int, default=0)
    args = p.parse_args()
    return {"snapshot": cmd_snapshot, "locate": cmd_locate, "focus-check": cmd_focus_check}[args.cmd](args)

if __name__ == "__main__":
    raise SystemExit(main())
