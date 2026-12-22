import type { Context } from "@earendil-works/chord/context";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";

export const DESKTOP_DISPLAY = ":100";
/** Small enough that a screenshot reaches a model as it is, so its pixels are the screen's (no scaling to undo). */
export const DESKTOP_SIZE = { width: 1280, height: 800 };
const MAX_TYPE = 1000;

export const DESKTOP_ACTIONS = [
    "screenshot",
    "snapshot",
    "click",
    "double_click",
    "right_click",
    "move",
    "drag",
    "scroll",
    "type",
    "key",
    "open",
    "release",
] as const;
export type DesktopAction = (typeof DESKTOP_ACTIONS)[number];

/** xdotool's own commands: a key sequence may not name one, or `xdotool key` would run it. */
const XDOTOOL_COMMANDS = new Set([
    "exec",
    "type",
    "key",
    "keydown",
    "keyup",
    "search",
    "click",
    "mousemove",
    "mousedown",
    "mouseup",
    "sleep",
    "behave",
    "set_desktop",
    "getactivewindow",
    "getmouselocation",
    "set_window",
]);
const KEY = /^[A-Za-z0-9_]+(\+[A-Za-z0-9_]+)*$/;
const KEY_NAMES: Record<string, string> = {
    control: "ctrl",
    cmd: "super",
    meta: "super",
    enter: "Return",
    esc: "Escape",
    pagedown: "Page_Down",
    pgdn: "Page_Down",
    pageup: "Page_Up",
    pgup: "Page_Up",
    arrowup: "Up",
    arrowdown: "Down",
    arrowleft: "Left",
    arrowright: "Right",
    del: "Delete",
    ins: "Insert",
};

function keyName(keys: string): string {
    const parts = keys.split("+");

    if (
        !KEY.test(keys) ||
        parts.some(
            (p) => XDOTOOL_COMMANDS.has(p.toLowerCase()) || p.toLowerCase().startsWith("window"),
        )
    ) {
        throw new Error(`“${keys}” is not a key, such as ctrl+s, Return, or alt+Tab.`);
    }

    return parts.map((key) => KEY_NAMES[key.toLowerCase()] ?? key).join("+");
}

function toInt(value: unknown, name: string, max: number): number {
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > max) {
        throw new Error(`${name} must be a number from 0 to ${max}.`);
    }

    return Math.round(value);
}

/**
 * Point at (x, y), first raising and focusing the window there, then run the xdotool commands after them. The desktop's
 * window manager (fluxbox) focuses a window on a click as well; raising it here first means the keys after a click never
 * stay with whichever program last took them.
 */
const POINT_AT = `x=$1 y=$2; shift 2
shown=" $(xdotool search --onlyvisible --name '' | tr '\\n' ' ') "
xwininfo -root -children | sed -n 's/^ *\\(0x[0-9a-f]*\\) .* \\([0-9]*\\)x\\([0-9]*\\)+-\\{0,1\\}[0-9]*+-\\{0,1\\}[0-9]* *+\\(-\\{0,1\\}[0-9]*\\)+\\(-\\{0,1\\}[0-9]*\\)$/\\1 \\2 \\3 \\4 \\5/p' |
while read -r id w h left top; do
    id=$((id))
    case "$shown" in *" $id "*) ;; *) continue ;; esac
    if [ "$x" -ge "$left" ] && [ "$x" -lt $((left + w)) ] && [ "$y" -ge "$top" ] && [ "$y" -lt $((top + h)) ]; then
        xdotool windowraise "$id" windowfocus "$id"
        break
    fi
done
exec xdotool mousemove "$x" "$y" "$@"`;

const CLICK_TAIL: Record<string, string[]> = {
    click: ["click", "1"],
    double_click: ["click", "--repeat", "2", "1"],
    right_click: ["click", "3"],
};
const pointArgs = (input: Record<string, unknown>): [string, string] => [
    String(toInt(input.x, "x", DESKTOP_SIZE.width - 1)),
    String(toInt(input.y, "y", DESKTOP_SIZE.height - 1)),
];

function pointerCommand(action: string, input: Record<string, unknown>): string[] | undefined {
    if (action === "move") {
        return ["xdotool", "mousemove", ...pointArgs(input)];
    }

    const tail = CLICK_TAIL[action];

    if (tail !== undefined) {
        return ["sh", "-c", POINT_AT, "point", ...pointArgs(input), ...tail];
    }

    if (action === "drag") {
        return [
            "sh",
            "-c",
            POINT_AT,
            "point",
            ...pointArgs(input),
            "mousedown",
            "1",
            "mousemove",
            String(toInt(input.to_x, "to_x", DESKTOP_SIZE.width - 1)),
            String(toInt(input.to_y, "to_y", DESKTOP_SIZE.height - 1)),
            "mouseup",
            "1",
        ];
    }

    if (action === "scroll") {
        const dy = Number(input.dy);

        if (!Number.isInteger(dy) || dy === 0 || Math.abs(dy) > 50) {
            throw new Error("dy must be a whole number of steps, -50 to 50, not 0.");
        }

        return [
            "xdotool",
            "mousemove",
            ...pointArgs(input),
            "click",
            "--repeat",
            String(Math.abs(dy)),
            dy < 0 ? "4" : "5",
        ];
    }

    return undefined;
}

/** Validate text for desktop `type`; throws on empty or oversized input. */
export function validateTypeText(text: unknown): string {
    if (typeof text !== "string" || text === "") {
        throw new Error("type needs text.");
    }

    if (text.length > MAX_TYPE) {
        throw new Error(`type takes up to ${MAX_TYPE} characters at a time.`);
    }

    return text;
}

function textOrOpenCommand(action: string, input: Record<string, unknown>): string[] | undefined {
    if (action === "type") {
        return ["xdotool", "type", "--delay", "12", "--", validateTypeText(input.text)];
    }

    if (action === "key") {
        if (typeof input.keys !== "string" || input.keys.trim() === "") {
            throw new Error("key needs keys, such as ctrl+s or Return.");
        }

        return ["xdotool", "key", "--", ...input.keys.trim().split(/\s+/).map(keyName)];
    }

    if (action === "open") {
        if (typeof input.command !== "string" || input.command.trim() === "") {
            throw new Error("open needs a command, such as xterm.");
        }

        return [
            "sh",
            "-c",
            '[ -r /tmp/nadi/dbus-session ] && . /tmp/nadi/dbus-session; NADI_DESKTOP_HOLDER="$2" setsid sh -c "$1" >/dev/null 2>&1 &',
            "open",
            input.command,
        ];
    }

    return undefined;
}

/** The command for an action, as argv. Undefined for screenshot/snapshot; throws on bad arguments. */
export function commandFor(input: Record<string, unknown>): string[] | undefined {
    if (input.action === "screenshot" || input.action === "snapshot") {
        return undefined;
    }

    const action = typeof input.action === "string" ? input.action : "";
    const command = pointerCommand(action, input) ?? textOrOpenCommand(action, input);

    if (command === undefined) {
        throw new Error(`action is one of ${DESKTOP_ACTIONS.join(", ")}.`);
    }

    return command;
}

const WAIT_FOR_DISPLAY = [
    "sh",
    "-c",
    'i=0; while [ ! -S /tmp/.X11-unix/X100 ] && [ $i -lt 100 ]; do sleep 0.1; i=$((i+1)); done; exec "$@"',
    "display",
];

/** Run something on the desktop's display; its output. */
export async function onDisplay(
    env: ExecutionEnv,
    argv: string[],
    context: Context,
    timeout = 30,
): Promise<string> {
    let output = "";
    const result = await env.exec(
        [...WAIT_FOR_DISPLAY, ...argv],
        {
            env: { DISPLAY: DESKTOP_DISPLAY },
            timeout,
            onOutput: (text) => {
                output = (output + text).slice(-2000);
            },
        },
        context,
    );

    if (!result.ok) {
        throw result.error;
    }

    if (result.value.exitCode !== 0) {
        throw new Error(output.trim() || `${argv[0]} failed (${result.value.exitCode})`);
    }

    return output;
}

/** A screenshot of the desktop, as base64 PNG. */
export async function screenshot(
    env: ExecutionEnv,
    context: Context,
    timeout = 30,
): Promise<string> {
    const file = `/tmp/nadi-desktop-${process.pid}-${Math.random().toString(36).slice(2)}.png`;

    try {
        await onDisplay(env, ["scrot", "--overwrite", file], context, timeout);
        const read = await env.readBinaryFile(file, context);

        if (!read.ok) {
            throw read.error;
        }

        return Buffer.from(read.value).toString("base64");
    } finally {
        await env.remove(file, { force: true }, context);
    }
}
