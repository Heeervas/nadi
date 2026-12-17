// Browser panel input batching and desktop key normalization (shared by Chromium and Camofox).

const IGNORED_KEYS = new Set([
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

export function isPassiveHover(event) {
    return event?.type === "mouse" && event.action === "move" && event.pressed !== true;
}

function isMouseUp(event) {
    return event?.type === "mouse" && event.action === "up";
}

function isQuietEvent(event) {
    return event?.type === "wheel" || isPassiveHover(event);
}

function isTextModifier(event, apple) {
    const option = apple && event.altKey && !event.ctrlKey && !event.metaKey;

    return option || event.getModifierState?.("AltGraph") || (event.ctrlKey && event.altKey);
}

/**
 * Translate a desktop keydown into a browser panel input event, or `null` when it carries no action
 * (composition in progress, bare modifier presses, or dead keys).
 */
export function keyEventToInput(event, apple) {
    if (event.isComposing || IGNORED_KEYS.has(event.key)) {
        return null;
    }

    // AltGr (Ctrl+Alt on Windows/Linux layouts) and Option on a Mac type characters such as @ and €: text, not shortcuts.
    if ([...String(event.key ?? "")].length === 1 && isTextModifier(event, apple)) {
        return { type: "text", text: event.key };
    }

    const modifiers =
        (event.altKey ? 1 : 0) |
        (event.ctrlKey ? 2 : 0) |
        (event.metaKey ? 4 : 0) |
        (event.shiftKey ? 8 : 0);

    return { type: "key", key: event.key, modifiers };
}

function supersedesHover(event) {
    return (
        event.type === "click" ||
        event.type === "wheel" ||
        (event.type === "mouse" && event.action === "down")
    );
}

function sameMove(a, b) {
    return (
        a?.type === "mouse" &&
        a.action === "move" &&
        b?.type === "mouse" &&
        b.action === "move" &&
        Boolean(a.pressed) === Boolean(b.pressed)
    );
}

function enqueueEvent(queue, event) {
    const last = queue.at(-1);

    if (isPassiveHover(event)) {
        if (isPassiveHover(last)) {
            queue[queue.length - 1] = event;
        } else {
            queue.push(event);
        }

        return;
    }

    // A deliberate pointer action carries its own coordinates: supersede a trailing passive hover.
    if (isPassiveHover(last) && supersedesHover(event)) {
        queue.pop();
    }

    const prev = queue.at(-1);

    if (sameMove(prev, event)) {
        queue[queue.length - 1] = event;
    } else if (prev?.type === "wheel" && event.type === "wheel") {
        prev.dx += event.dx;
        prev.dy += event.dy;
    } else {
        queue.push(event);
    }
}

/** Update desktop mouse drag state with a 4 px click-jitter threshold so ordinary clicks do not drag. */
export function mouseMoveEvent(held, event, toPage) {
    if (!held?.mouse) {
        return { type: "mouse", action: "move", ...toPage(event) };
    }

    if (!held.moved && Math.hypot(event.clientX - held.startX, event.clientY - held.startY) <= 4) {
        return null;
    }

    const at = toPage(event);

    held.moved = true;
    held.last = at;

    return { type: "mouse", action: "move", ...at, pressed: true };
}

/** Final mouse/touch release event for a pointer sequence, or `null` when nothing should be sent. */
export function pointerEndEvent(held, event, toPage, cancelled = false) {
    if (!held) {
        return null;
    }

    if (held.mouse) {
        let at = held.at;

        if (cancelled) {
            at = held.last;
        } else if (held.moved) {
            at = toPage(event);
        }

        return { type: "mouse", action: "up", ...at, count: held.count };
    }

    return !cancelled && !held.scrolling ? { type: "click", ...held.at } : null;
}

function createErrorReporter(onError) {
    let last = { message: "", at: 0 };

    return (message) => {
        if (message !== last.message || Date.now() - last.at > 5000) {
            onError(message);
            last = { message, at: Date.now() };
        }
    };
}

/**
 * Send panel input events in order, one request at a time. Passive hover moves debounce while moving so sweeping
 * across the panel never stalls clicks behind hover round-trips; deliberate actions flush at once. A failed passive
 * hover never discards deliberate clicks or keys queued behind it.
 */
export function createInputSender({ post, onError, hoverMs = 150 }) {
    let queue = [];
    let busy = false;
    let disposed = false;
    let hoverTimer = null;
    const reportError = createErrorReporter(onError);

    const clearHover = () => {
        if (hoverTimer !== null) {
            clearTimeout(hoverTimer);
            hoverTimer = null;
        }
    };

    const scheduleHover = () => {
        clearHover();
        hoverTimer = setTimeout(() => {
            hoverTimer = null;
            void flush();
        }, hoverMs);
    };

    const scheduleNext = () => {
        if (queue.length === 0) {
            return;
        }

        if (queue.every(isPassiveHover)) {
            if (!disposed) {
                scheduleHover();
            }
        } else {
            void flush();
        }
    };

    const handleFailure = (events, error) => {
        if (events.every(isPassiveHover)) {
            return;
        }

        const quiet = [...events, ...queue].every(isQuietEvent);

        queue = [];

        if (!disposed && !quiet) {
            reportError(error.message);
        }
    };

    const flush = async () => {
        if (busy || queue.length === 0) {
            return;
        }

        clearHover();
        busy = true;
        const events = queue;

        queue = [];

        try {
            await post(events);
        } catch (error) {
            handleFailure(events, error);
        }

        busy = false;
        scheduleNext();
    };

    const send = (event) => {
        if (disposed) {
            return;
        }

        enqueueEvent(queue, event);

        if (!busy) {
            scheduleNext();
        }
    };

    const dispose = () => {
        disposed = true;
        clearHover();
        // Keep an already-queued mouse release so switching chats mid-click never leaves the button stuck down.
        queue = queue.filter(isMouseUp);

        if (!busy && queue.length > 0) {
            void flush();
        }
    };

    return { send, dispose };
}
