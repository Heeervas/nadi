// Generated from src/server/extensions/nadi-radar/refresh.tsx by scripts/build-tsx.mjs — do not edit directly.
import { h } from "preact";
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { IconButton } from "./blocks.js";
const busy = "actualizando…";

export function RefreshControl({ card, nadi }) {
    const [label, setLabel] = useState("");
    const pending = useRef(null);
    const retryKey = useRef(undefined);

    const finish = (text) => {
        pending.current?.abort();
        pending.current = null;
        setLabel(text);
    };

    useLayoutEffect(() => {
        retryKey.current = undefined;
        const off = nadi.on("refresh-error", ({ id }) => {
            if (id === card.id && pending.current) {
                retryKey.current = undefined;
                finish("no disponible");
            }
        });

        finish("");

        return () => {
            pending.current?.abort();
            off();
        };
    }, [card.id, card.rev, nadi]);

    const refresh = async () => {
        if (pending.current) {
            return;
        }

        const controller = new AbortController();

        pending.current = controller;
        const { signal } = controller;
        const timer = setTimeout(() => finish("sin respuesta"), 60_000);

        signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
        setLabel(busy);
        const idempotencyKey = (retryKey.current ??= crypto.randomUUID());
        const options = {
            method: "POST",
            signal,
            headers: { "Idempotency-Key": idempotencyKey },
        };

        try {
            // Extension routes receive the JSON body, not the raw HTTP headers.
            const path = `cards/${encodeURIComponent(card.id)}/refresh`;
            const reply = await nadi.api(path, { idempotencyKey }, options);

            if (signal.aborted) {
                return;
            }

            retryKey.current = undefined;

            if (reply.status === "paused" || reply.status === "unavailable") {
                finish(reply.label);
            }
        } catch {
            if (!signal.aborted) {
                finish("no disponible");
            }
        }
    };

    // An icon, with a word beside it only while it says something (paused, refreshing, unavailable).
    return h(
        "span",
        { class: "radar-actions" },
        h("span", { class: "muted small", role: "status" }, label),
        h(IconButton, {
            glyph: "reload",
            label: "Refresh",
            kind: "refresh",
            disabled: label === busy,
            onClick: refresh,
        }),
    );
}
