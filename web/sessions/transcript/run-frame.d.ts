// Types for web/sessions/transcript/run-frame.js, which Radar's widget card (`extensions/nadi-radar/widget.tsx`) imports.
import type { VNode } from "preact";

export declare function RunFrame(props: {
    source: string;
    title?: string;
    fit?: [number, number, number];
    class?: string;
    widget?: {
        data: unknown;
        /** What the page saved before, given once as it starts. */
        state?: unknown;
        onEscape?: () => void;
        /** A value the page saved (`nadiWidget.saveState`): any structured-clone value, unchecked. */
        onState?: (value: unknown) => void;
        /** A message the page proposed (`nadiWidget.proposeAction`), unchecked. */
        onAction?: (text: unknown) => void;
    };
    initialHeight?: number;
    onHeight?: (height: number) => void;
}): VNode;
