// Covering panels take focus immediately and stay mounted for their exit animation.
import { useLayoutEffect } from "preact/hooks";
import { panelsBeside } from "../sessions/stream/store.js";
import { html, usePresence } from "./ui.js";

export function PanelHost({ shown, panel, replaced }) {
    const [kept, leaving] = usePresence(shown || null, 240);
    const covering = shown && !panelsBeside();

    // Over the conversation, keys go to the panel (a dialog then, with Tab kept in it), unless something in it already
    // took them; when it goes, they go back to what had them before, unless something else took them meanwhile.
    useLayoutEffect(() => {
        if (!covering) {
            return undefined;
        }

        const opener = document.activeElement;
        const box = document.querySelector(
            ".layout > :is(.files-tile, .browser, .look-panel, .shelf-tile):not(.leaving)",
        );

        if (box && !box.contains(opener)) {
            box.focus({ preventScroll: true });
        }

        return () => {
            const active = document.activeElement;

            // Not into a text field on touch screens, where its keyboard would pop up.
            if (
                (active === null || active === document.body || box?.contains(active)) &&
                opener?.isConnected &&
                !box?.contains(opener) &&
                !(
                    matchMedia("(pointer: coarse)").matches &&
                    opener.matches("input, textarea, [contenteditable]")
                )
            ) {
                opener.focus({ preventScroll: true });
            }
        };
    }, [covering]);

    if (kept === null || (leaving && (replaced || panelsBeside()))) {
        return null;
    }

    return html`<${panel} leaving=${leaving} />`;
}
