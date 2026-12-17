/**
 * The bot's hop from the composer perch into the session's header face (`.topbar-face`, the active mobile carousel
 * tab, or the active desktop pane tab): it crouches, jumps toward you with a 3D turn, and squashes into place. A live
 * `<Face>` travels (a still copy of the perch covers its first frames) and the page cross-fades under it. The path and
 * the squash are Web Animations of transforms, which the browser's compositor runs, so a busy page does not make the
 * bot stutter; only the turn is drawn from script. Navigation never waits for the animation: the route changes within
 * a frame or two, once the old page is captured (`SWITCH_MS` at most). Every way out restores the header face.
 */
import { h, render } from "preact";
import { prefs, reducedMotion } from "../appearance/theme.js";
import { store } from "../sessions/stream/store.js";
import { Face, faceOf } from "./face.js";

/** The traveller's own size: it stays sharp while it grows toward you. */
const SIZE = 96;
/** How much bigger than at rest it gets mid-jump: 0.9 is 1.9×. */
const GROWTH = 0.9;
const TIMINGS = {
    expressive: { crouch: 200, flight: 1080, landing: 300 },
    quick: { crouch: 90, flight: 480, landing: 130 },
};
/** How long the crouch can wait for the session's header face before the hop is dropped. */
const SEEK_MS = 1000;
const FADE_MS = 140;
/** A view transition that has not changed the page by now is skipped. */
const SWITCH_MS = 150;
/** The widest the jump swings out to the side, so a wide window gets the same arc as a phone. */
const SWING = 300;
/** Keyframes to a leg of the hop: more than one a frame at 60 Hz. */
const STEPS = 90;

let active = null;

const clamp = (value, low, high) => Math.min(high, Math.max(low, value));
const mix = (from, to, t) => from + (to - from) * t;
const smooth = (t) => t * t * (3 - 2 * t);
const span = (u, low, high) => clamp((u - low) / (high - low), 0, 1);

/** Slow start, slow arrival: CSS `cubic-bezier(0.45, 0, 0.25, 1)`, solved by bisection. */
function glide(x) {
    const at = (t, a, b) => 3 * (1 - t) ** 2 * t * a + 3 * (1 - t) * t * t * b + t ** 3;
    let low = 0;
    let high = 1;

    for (let step = 0; step < 24; step += 1) {
        const middle = (low + high) / 2;

        if (at(middle, 0.45, 0.25) < x) {
            low = middle;
        } else {
            high = middle;
        }
    }

    return at((low + high) / 2, 0, 1);
}

function launchMode() {
    if (reducedMotion()) {
        return "off";
    }

    const mode = prefs()?.botLaunch ?? "expressive";

    return mode === "off" || mode === "quick" ? mode : "expressive";
}

const centerOf = (rect) => ({
    x: rect.left + rect.width / 2,
    y: rect.top + rect.height / 2,
    width: rect.width,
});

/** The pixels already painted on the perch, to show until the live traveller has painted its own. */
function stillCopy(face) {
    const canvas = face.querySelector("canvas");

    if (!canvas?.width) {
        return face.querySelector("svg")?.cloneNode(true) ?? null;
    }

    const copy = document.createElement("canvas");

    copy.width = canvas.width;
    copy.height = canvas.height;
    copy.getContext("2d")?.drawImage(canvas, 0, 0);

    return copy;
}

function element(className, ...children) {
    const node = document.createElement("div");

    node.className = className;
    node.append(...children);

    return node;
}

const placed = (point, scale) =>
    `translate3d(${point.x - SIZE / 2}px, ${point.y - SIZE / 2}px, 0) scale(${(point.width * scale) / SIZE})`;

const squashed = ([sx, sy]) => `scale(${sx}, ${sy})`;

/** Keyframes of `transform` from `at(0)` to `at(1)`, over the `[from, to]` part of an animation. */
const sample = (at, from = 0, to = 1) =>
    Array.from({ length: STEPS + 1 }, (_, step) => ({
        offset: mix(from, to, step / STEPS),
        transform: at(step / STEPS),
    }));

/** The travelling layer: the still copy under a live `<Face>`, which takes over once it has painted. */
function traveller(face, bot) {
    const copy = stillCopy(face);
    const still = element("bot-flight-still", ...(copy ? [copy] : []));
    const live = element("bot-flight-live");
    const body = element("bot-flight-body", still, live);
    const layer = element("bot-flight-overlay", body);
    const controls = { current: undefined };
    let painted = 0;

    layer.setAttribute("aria-hidden", "true");

    const show = (state) => {
        if (bot) {
            render(h(Face, { ...faceOf(bot), state, size: SIZE, controlsRef: controls }), live);
        }
    };

    return {
        layer,
        show,
        place(point) {
            layer.style.transform = placed(point, 1);
        },
        crouch(duration) {
            body.animate(
                sample((k) => squashed(crouchPose(smooth(k)))),
                { duration, fill: "forwards" },
            );
        },
        /** Flight, then the squash on arrival. Returns the two animations: where it is, and how it is shaped. */
        jump(from, to, bar, { flight, landing }) {
            const landsAt = flight / (flight + landing);
            const path = layer.animate(
                sample((u) => {
                    const point = arc(u, from, to, bar);

                    return placed(point, point.scale);
                }),
                { duration: flight, fill: "forwards" },
            );
            const shape = body.animate(
                [
                    ...sample((u) => squashed(flightPose(u, from, to, flight)), 0, landsAt),
                    ...sample((k) => squashed(landingPose(k)), landsAt, 1),
                ],
                { duration: flight + landing, fill: "forwards" },
            );

            return { path, shape };
        },
        /** Only the robot faces turn: the others hop upright. */
        turn(yaw, pitch) {
            controls.current?.setAngle?.(yaw, pitch, false, true);
        },
        /** Called every frame: gives the live face a few to draw before the copy goes. */
        takeOver() {
            if (controls.current && painted <= 3) {
                painted += 1;

                if (painted > 3) {
                    still.remove();
                    live.style.opacity = "1";
                }
            }
        },
        remove() {
            render(null, live);
            layer.remove();
        },
    };
}

/** Where the jump is `u` of the way through: out to the side and toward you. */
function arc(u, from, to, bar) {
    const t = glide(u);
    const side = Math.min(bar.left + bar.width * 0.95, Math.max(from.x, to.x) + SWING);

    return {
        x: (1 - t) ** 2 * from.x + 2 * (1 - t) * t * side + t * t * to.x,
        y: mix(from.y, to.y, t),
        width: mix(from.width, to.width, t),
        scale: 1 + GROWTH * Math.max(0, Math.sin(Math.PI * t)) ** 1.4,
    };
}

const crouchPose = (k) => [1 + 0.2 * k, 1 - 0.26 * k];

/** Stretched along the flight by its speed, coming out of the crouch. */
function flightPose(u, from, to, duration) {
    const y = (at) => mix(from.y, to.y, glide(clamp(at, 0, 1)));
    // Pixels per 60 Hz frame.
    const speed = (Math.abs(y(u + 0.005) - y(u - 0.005)) / (0.01 * duration)) * 16.7;
    const release = (1 - span(u, 0, 0.12)) ** 2;
    const stretch = clamp(speed * 0.012, 0, 0.16);
    const [sx, sy] = crouchPose(1);

    return [mix(1 - stretch * 0.6, sx, release), mix(1 + stretch, sy, release)];
}

/** A damped wobble that starts squashed and ends at rest. */
function landingPose(k) {
    const wobble = Math.exp(-4.2 * k) * Math.cos(Math.PI * 2 * 2.6 * k) * (1 - k ** 3);

    return [1 + 0.24 * wobble, 1 - 0.3 * wobble];
}

/** Whether a candidate header face is visible and unclipped inside any scrollable tab strip. */
function isVisibleFace(face) {
    const rect = face.getBoundingClientRect();

    if (rect.width < 8 || rect.height < 8) {
        return false;
    }

    const clip = face.closest(".chat-carousel-wrap, .pane-tabs-strip")?.getBoundingClientRect();

    if (!clip) {
        return true;
    }

    const centerX = rect.left + rect.width / 2;

    return centerX >= clip.left && centerX <= clip.right;
}

/**
 * Resolve the session's landing face across single-chat topbar, mobile carousel, and desktop panes.
 * Returns `{ face, bar }` when visible, `"unavailable"` when the destination header has no visible
 * face (narrow split-pane tabs or still clipped), or `null` while the session header is still loading.
 */
function findLandingTarget(targetId) {
    if (!Number.isSafeInteger(targetId)) {
        return "unavailable";
    }

    const selectors = [
        ".topbar .topbar-face .nadi-face",
        `.topbar.has-carousel .chat-slide.current[data-id="${targetId}"] .chat-tab-face .nadi-face`,
        `.session-pane[data-active][data-id="${targetId}"] .pane-tab-item.selected[data-tab-id="${targetId}"] .pane-head-face .nadi-face`,
    ];

    for (const selector of selectors) {
        const face = document.querySelector(selector);

        if (!face) {
            continue;
        }

        if (!isVisibleFace(face)) {
            face.closest(".pane-tab-item")?.scrollIntoView({
                block: "nearest",
                inline: "nearest",
            });
        }

        if (isVisibleFace(face)) {
            return {
                face,
                bar: face.closest(".topbar, .session-pane-head") ?? face.parentElement,
            };
        }

        return "unavailable";
    }

    const tabs = document.querySelector(".session-pane-tabs");

    if (tabs && tabs.getBoundingClientRect().height > 0) {
        return "unavailable";
    }

    return null;
}

function settleLanding(hop, flight) {
    if (!isVisibleFace(flight.header)) {
        return false;
    }

    // The header already shows what the session is doing: working after a send, else its own state.
    hop.show(flight.header.dataset.state);

    const settled = centerOf(flight.header.getBoundingClientRect());
    const moved =
        Math.hypot(settled.x - flight.to.x, settled.y - flight.to.y) > 1 ||
        Math.abs(settled.width - flight.to.width) > 1;

    // The page settled under the flight: finish where the header face is now.
    if (moved) {
        flight.jump.path.cancel();
        hop.place(settled);
    }

    return true;
}

function advanceFlight(hop, flight, timing, end) {
    if (!flight.header.isConnected) {
        return end();
    }

    const time = flight.jump.shape.currentTime ?? 0;
    const u = span(time, 0, timing.flight);

    if (u < 1) {
        hop.turn(Math.PI * 2 * smooth(span(u, 0.18, 0.82)), -0.22 * (1 - u));

        return true;
    }

    if (!flight.landed) {
        flight.landed = true;

        if (!settleLanding(hop, flight)) {
            return end();
        }
    }

    hop.turn(Math.PI * 2, 0);

    if (time < timing.flight + timing.landing) {
        return true;
    }

    delete document.documentElement.dataset.botLanding;
    hop.layer.style.opacity = "0";
    setTimeout(end, FADE_MS);

    return false;
}

/**
 * The hop's cues, checked every frame: crouch on the perch, wait for the session's header face, jump, turn, arrive.
 * `end` is called when it has landed or can no longer land.
 */
function animate(hop, from, timing, targetId, end) {
    let start;
    let flight = null;
    let arrived = false;

    return function frame(now) {
        if (start === undefined) {
            start = now;
            hop.crouch(timing.crouch);
        }

        const here = store.state.conversationId === targetId && !store.state.profileDraft;

        if (!here && (arrived || store.state.conversationId !== null)) {
            return end();
        }

        arrived ||= here;
        hop.takeOver();

        if (flight) {
            return advanceFlight(hop, flight, timing, end);
        }

        const elapsed = now - start;

        if (arrived && elapsed >= timing.crouch) {
            const target = findLandingTarget(targetId);

            if (target === "unavailable") {
                return end();
            }

            if (target) {
                const to = centerOf(target.face.getBoundingClientRect());
                const jump = hop.jump(from, to, target.bar.getBoundingClientRect(), timing);

                flight = { header: target.face, to, jump, landed: false };

                return true;
            }
        }

        hop.turn(0, -0.22 * smooth(span(elapsed, 0, timing.crouch)));

        return elapsed > timing.crouch + SEEK_MS ? end() : true;
    };
}

/**
 * Change the page under a cross-fade where the browser can, else fade the new one in. `change` runs exactly once,
 * within a frame or at the latest `SWITCH_MS` later.
 */
function crossFade(change) {
    const root = document.documentElement;
    let changed = false;

    const once = () => {
        if (!changed) {
            changed = true;
            change();
        }
    };

    if (typeof document.startViewTransition !== "function") {
        root.classList.add("bot-hop-in");
        once();

        return;
    }

    root.classList.add("bot-hop-vt");
    const transition = document.startViewTransition(async () => {
        once();
        // The store renders in a microtask; let it finish before the new page is captured.
        await new Promise((resolve) => setTimeout(resolve, 0));
    });

    setTimeout(() => {
        if (!changed) {
            transition.skipTransition();
            once();
        }
    }, SWITCH_MS);
    transition.ready.catch(() => {});
    transition.finished.finally(() => root.classList.remove("bot-hop-vt"));
}

export function cancelBotFlight() {
    active?.();
}

/**
 * Leave the bot home for a session: `go` changes the route. Call it while the draft page still shows, with the perch
 * element. With Reduced Motion, `Bot launch = Off`, or nothing to animate, it only calls `go`.
 */
export function launchBotFlight(from, targetConversationId, go) {
    cancelBotFlight();

    const mode = launchMode();
    const face = from?.querySelector(".nadi-face");
    const rect = face?.getBoundingClientRect();

    if (
        mode === "off" ||
        !targetConversationId ||
        !(rect?.width >= 8) ||
        document.visibilityState !== "visible"
    ) {
        go();

        return;
    }

    const timing = TIMINGS[mode];
    const anchor = store.state.profileDraft?.anchor;
    const bot = store.state.sessions.find(({ id }) => id === anchor)?.bot;
    const hop = traveller(face, bot);
    const start = centerOf(rect);
    const root = document.documentElement;
    // The composer takes no more input until the page has changed: Enter in that gap would send the message twice.
    const composer = from.closest("footer");

    const release = () => {
        if (composer) {
            composer.inert = false;
        }
    };

    let request = 0;
    let done = false;

    const end = () => {
        if (done) {
            return false;
        }

        done = true;
        cancelAnimationFrame(request);
        clearTimeout(failsafe);
        hop.remove();
        release();
        delete root.dataset.botLanding;
        root.classList.remove("bot-hop-in");
        from.style.visibility = "";

        if (active === end) {
            active = null;
        }

        return false;
    };

    // Frames stop in a page nobody paints: this still restores the header face.
    const failsafe = setTimeout(
        end,
        timing.crouch + SEEK_MS + timing.flight + timing.landing + 600,
    );
    const frame = animate(hop, start, timing, Number(targetConversationId), end);

    const tick = (now) => {
        if (!done && frame(now)) {
            request = requestAnimationFrame(tick);
        }
    };

    active = end;
    root.dataset.botLanding = "1";

    if (composer) {
        composer.inert = true;
    }

    // The traveller takes the perch's place before the old page is captured, so no frame is without the bot.
    hop.place(start);
    document.body.appendChild(hop.layer);
    hop.show("idle");
    from.style.visibility = "hidden";

    crossFade(() => {
        go();
        // A hop cancelled meanwhile has already released; the route has changed either way.
        release();

        if (!done) {
            request = requestAnimationFrame(tick);
        }
    });
}

if (typeof window !== "undefined") {
    window.addEventListener("popstate", cancelBotFlight);
}
