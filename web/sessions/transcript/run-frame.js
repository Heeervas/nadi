// HTML from a reply, run: in the server's sandboxed frame page (`/a/frame`), only once someone taps Run. The frame has
// an opaque origin, as artifacts do: it can run scripts and reach the network, never the app or its cookies.
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { html } from "../../shell/ui.js";

/**
 * The sandbox's permissions: those of the artifact viewer's frame (`sessions/settings/viewers.js`). A frame gets only what both this
 * and its page's own policy allow, so without `allow-popups-to-escape-sandbox` here its popups stay sandboxed.
 */
const SANDBOX =
    "allow-scripts allow-forms allow-modals allow-popups allow-pointer-lock allow-downloads";
/** How tall a frame may grow to fit its page: past it, the page scrolls inside. */
const MAX_HEIGHT = 900;
const MIN_HEIGHT = 48;
const CHAT_FIT = [240, MIN_HEIGHT, MAX_HEIGHT];
/** A widget's frame (a Radar card's HTML artifact): scripts and forms only, no popups, modals or downloads. */
const WIDGET_SANDBOX = "allow-scripts allow-forms";

/**
 * What a widget may load: its own inline code and styles, and `data:`/`blob:` images, fonts and media. Nothing from the
 * network: its live values come in `data`. Relax it here, in one place.
 */
const WIDGET_CSP =
    "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data: blob:; media-src data: blob:; connect-src 'none'; form-action 'none'; base-uri 'none'";

/** JSON safe inside a `<script>`: no `</script>`, and no line separators older parsers end a string at. */
const scriptJson = (value) =>
    JSON.stringify(value ?? null).replace(
        /[<\u2028\u2029]/g,
        (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
    );

/**
 * A widget's page: standards mode, the policy before anything else, a transparent page with no margin (the widget's own
 * styles, after it, draw its shape on the app's background), the app's colors as opt-in `--nadi-*` variables, then its
 * data as `window.NADI_WIDGET_DATA` and what it saved as `window.NADI_WIDGET_STATE`. Its channel to the app
 * (`MessagePort`) comes in the message after the HTML, from the parent only, once, and stays in this script: new data
 * arrives only on it (replacing `NADI_WIDGET_DATA` and firing a `nadi-widget-data` event), and Escape goes back on it,
 * so the app can close Expand while the widget has focus. `window.nadiWidget` sends on it too, once it comes: a value
 * to save (all of it, replacing the last) and a message to propose for its chat, which the app asks the owner about.
 * A page the frame navigates to never gets it.
 */
const WIDGET_BOOT = `(() => {
    let port = null;
    const early = [];
    const post = (message) => (port ? port.postMessage(message) : early.push(message));
    window.nadiWidget = Object.freeze({
        getData: () => window.NADI_WIDGET_DATA,
        getState: () => window.NADI_WIDGET_STATE,
        saveState(value) {
            window.NADI_WIDGET_STATE = JSON.parse(JSON.stringify(value ?? null));
            post({ type: "nadi-widget-state", value: window.NADI_WIDGET_STATE });
        },
        proposeAction: (text) => post({ type: "nadi-widget-action", text: String(text) }),
    });
    const take = (event) => {
        if (event.source !== parent || event.data?.type !== "nadi-widget-port" || !event.ports[0]) return;
        removeEventListener("message", take);
        port = event.ports[0];
        port.onmessage = ({ data }) => {
            if (data?.type !== "nadi-widget-data") return;
            window.NADI_WIDGET_DATA = data.data;
            dispatchEvent(new CustomEvent("nadi-widget-data", { detail: data.data }));
        };
        addEventListener("keydown", (key) => {
            if (key.key === "Escape" && !key.defaultPrevented) port.postMessage({ type: "nadi-widget-escape" });
        });
        early.splice(0).forEach((message) => port.postMessage(message));
    };
    addEventListener("message", take);
})();`;

const widgetPage = (source, json, state) =>
    `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${WIDGET_CSP}">` +
    `<style>html,body{background:transparent;margin:0}${themeTokens()}</style>` +
    `<script>window.NADI_WIDGET_DATA = JSON.parse(${scriptJson(json)}); ` +
    `window.NADI_WIDGET_STATE = JSON.parse(${scriptJson(state)}); ${WIDGET_BOOT}</script>` +
    source;

/** The app's colors a widget may use, `--nadi-<name>` from the app's `--<from>`: nothing on its page changes unless it does. */
const TOKENS =
    "bg=bg panel=card fg=text muted=muted accent=accent hair=hair ok=ok warn=warn err=err".split(
        " ",
    );
/** A computed color (`rgb(…)`, `color(srgb …)`, `oklab(…)`): nothing that could end the rule or the style. */
const COLOR = /^(#[0-9a-f]{3,8}|[a-z-]+\([-\w\s.,%/]*\))$/i;

let cachedTokens = null;
let cachedThemeKey = null;

if (typeof document !== "undefined") {
    document.addEventListener("nadi:theme", () => {
        cachedTokens = null;
    });
}

const themeKey = () => {
    const root = document.documentElement;
    const dark = globalThis.matchMedia?.("(prefers-color-scheme: dark)")?.matches ? "d" : "l";

    return `${root.getAttribute("data-theme") ?? ""}|${root.getAttribute("data-look") ?? ""}|${root.className}|${root.style.cssText}|${document.body?.style?.cssText ?? ""}|${dark}`;
};

/** Each of the app's colors as it is now, resolved by a probe (`color-mix` included); cached per theme context and cleared on `nadi:theme`. */
export function themeTokens() {
    const key = themeKey();

    if (cachedTokens !== null && cachedThemeKey === key) {
        return cachedTokens;
    }

    const probe = document.body.appendChild(document.createElement("span"));
    const vars = TOKENS.map((pair) => pair.split("=")).flatMap(([name, from]) => {
        probe.style.color = `var(--${from})`;
        const value = getComputedStyle(probe).color;

        return COLOR.test(value) ? [`--nadi-${name}:${value}`] : [];
    });

    probe.remove();
    cachedTokens = `:root{${vars.join(";")}}`;
    cachedThemeKey = key;

    return cachedTokens;
}

/**
 * The height that fits a page in a frame, from what it says it needs now. A page sized by its frame (`100vh`) asks
 * for a little more each time it gets it: a second step up by the same amount is that, not the page, so it stays.
 */
export function useFitHeight(initial, min, max) {
    const [height, setHeight] = useState(initial);
    const step = useRef(0);

    const fit = (wanted, fills) =>
        setHeight((current) => {
            const next = Math.max(min, Math.min(max, Math.ceil(wanted)));
            const grown = next - current;

            // Only a page as tall as its frame grows with it: one that grows by equal steps otherwise (a list adding
            // rows) is growing for real.
            if (fills && grown > 0 && grown === step.current) {
                return current;
            }

            step.current = Math.max(0, grown);

            return next;
        });

    const reset = () => {
        step.current = 0;
    };

    return [height, fit, reset];
}

/**
 * A widget's channel to its running page: `open` gives the page its end, after its HTML. New `data` goes only on it;
 * the page's Escape calls `widget.onEscape`, a value it saves `onState`, a message it proposes `onAction`. `close`
 * ends it: a new source, a page that navigated away, or the frame gone.
 */
function useWidgetPort(data, widget) {
    const port = useRef(null);
    const on = useRef(widget);

    on.current = widget;

    useLayoutEffect(() => {
        if (data !== undefined) {
            port.current?.postMessage({ type: "nadi-widget-data", data: JSON.parse(data) });
        }
    }, [data]);

    const close = () => {
        port.current?.close();
        port.current = null;
    };

    const open = (frame) => {
        const channel = new MessageChannel();

        close();
        port.current = channel.port1;

        channel.port1.onmessage = ({ data: message }) => {
            if (message?.type === "nadi-widget-escape") {
                on.current?.onEscape?.();
            } else if (message?.type === "nadi-widget-state") {
                on.current?.onState?.(message.value);
            } else if (message?.type === "nadi-widget-action") {
                on.current?.onAction?.(message.text);
            }
        };

        frame.contentWindow.postMessage({ type: "nadi-widget-port" }, "*", [channel.port2]);
    };

    return { open, close, widget: on };
}

/**
 * A frame running `source`. The frame page says when it is ready; then it gets the HTML and reports its height, and the
 * frame fits it. Messages count only from this frame's own window, and a height only when it is a sane number.
 *
 * `widget: { data, state, onEscape, onState, onAction }` runs `source` restricted (`WIDGET_SANDBOX`, `WIDGET_CSP`),
 * sent once per frame with `state`, what it saved before: new `data` reaches the running page on its own channel
 * (`useWidgetPort`), never `state` again, and only new `source` starts a new frame; its frame is see-through. `initialHeight` starts the frame at a height it had before (so a frame back in view does not
 * move the page), and `onHeight` hears each height it fits.
 */
export function RunFrame({
    source,
    title = "Preview",
    fit = CHAT_FIT,
    class: cls = "run-frame",
    widget,
    initialHeight,
    onHeight,
}) {
    const ref = useRef(null);
    const sent = useRef(false);
    const data = widget === undefined ? undefined : JSON.stringify(widget.data ?? null);
    const latest = useRef(data);
    const [height, fitHeight, resetFit] = useFitHeight(initialHeight ?? fit[0], fit[1], fit[2]);
    const port = useWidgetPort(data, widget);
    const heard = useRef(onHeight);

    latest.current = data;
    heard.current = onHeight;

    useLayoutEffect(() => heard.current?.(height), [height]);

    // Listening from the moment the frame is in the page, before it can load: it says it is ready only once.
    useLayoutEffect(() => {
        sent.current = false;

        const onMessage = (event) => {
            const frame = ref.current;
            const data = event.data;

            if (!frame || event.source !== frame.contentWindow || typeof data !== "object") {
                return;
            }

            if (data?.type === "nadi-run-ready") {
                // A widget's page runs once: a second "ready" (a page that navigated itself) gets nothing, not even data.
                if (widget !== undefined && sent.current) {
                    port.close();

                    return;
                }

                const state = JSON.stringify(port.widget.current?.state ?? null);
                const html =
                    widget === undefined ? source : widgetPage(source, latest.current, state);

                sent.current = true;
                resetFit();
                // The frame's origin is opaque, so no address can be named: it is this frame's window either way.
                frame.contentWindow.postMessage({ type: "nadi-run", html }, "*");

                if (widget !== undefined) {
                    port.open(frame);
                }
            } else if (data?.type === "nadi-run-size" && Number.isFinite(data.height)) {
                // The page's height, and the frame's own border around it.
                fitHeight(
                    data.height + (frame.offsetHeight - frame.clientHeight),
                    data.fills === true,
                );
            }
        };

        addEventListener("message", onMessage);

        return () => {
            removeEventListener("message", onMessage);
            port.close();
        };
    }, [source]);

    return html`<iframe
        class=${cls}
        ref=${ref}
        key=${source}
        src="/a/frame"
        sandbox=${widget === undefined ? SANDBOX : WIDGET_SANDBOX}
        allow="fullscreen; clipboard-write"
        referrerpolicy="no-referrer"
        title=${title}
        style=${`height:${height}px${widget === undefined ? "" : ";background:transparent"}`}
    ></iframe>`;
}
