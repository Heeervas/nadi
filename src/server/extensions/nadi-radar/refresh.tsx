import { h } from "preact";
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import type { Nadi } from "../../../../types/nadi.d.ts";
import { IconButton } from "./blocks.js";
import type { RadarCard } from "./cards.ts";

type Reply = { status: "queued" | "running" | "paused" | "unavailable"; label: string };
const busy = "actualizando…";

export function RefreshControl({ card, nadi }: { card: RadarCard; nadi: Nadi }) {
    const [label, setLabel] = useState("");
    const pending = useRef<AbortController | null>(null);
    const retryKey = useRef<string | undefined>(undefined);

    const finish = (text: string) => {
        pending.current?.abort();
        pending.current = null;
        setLabel(text);
    };

    useLayoutEffect(() => {
        retryKey.current = undefined;
        const off = nadi.on<{ id: string }>("refresh-error", ({ id }) => {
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
            method: "POST" as const,
            signal,
            headers: { "Idempotency-Key": idempotencyKey },
        };

        try {
            // Extension routes receive the JSON body, not the raw HTTP headers.
            const path = `cards/${encodeURIComponent(card.id)}/refresh`;
            const reply = await nadi.api<Reply>(path, { idempotencyKey }, options);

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
    return (
        <span class="radar-actions">
            <span class="muted small" role="status">
                {label}
            </span>
            <IconButton
                glyph="reload"
                label="Refresh"
                kind="refresh"
                disabled={label === busy}
                onClick={refresh}
            />
        </span>
    );
}
