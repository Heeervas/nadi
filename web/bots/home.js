// Desktop Home: docks the Radar extension page cleanly, with a minimal fallback when Radar is off or unavailable.

import { useEffect, useState } from "preact/hooks";
import {
    browserModuleState,
    ExtensionPage,
    extensionPageInfo,
    openPage,
} from "../extensions/extension-ui.js";
import { toSessions } from "../sessions/list/session-state.js";
import { canSteer, navigate, openSheet, scoped, store } from "../sessions/stream/store.js";
import { html, Icon, Keys, NadiMark } from "../shell/ui.js";

const RADAR = { module: "nadi-radar", id: "radar" };
const DESKTOP = "(min-width: 960px)";
const isDesktop = () => matchMedia(DESKTOP).matches;
const badgeText = (count) => (count > 99 ? "99+" : String(count));
const radarLabel = (inbox) => (inbox > 0 ? `Radar, ${inbox} in inbox` : "Radar");

/** Whether the Radar extension page is live in this browser. */
export const isRadarLive = () => extensionPageInfo(RADAR.module, RADAR.id).live;

/** Whether the app is currently showing Radar (Desktop Home or open Radar page). */
export function atRadarHome(state = store.state) {
    if (state.page?.module === RADAR.module && state.page?.id === RADAR.id) {
        return true;
    }

    return (
        isDesktop() &&
        state.conversationId === null &&
        !state.groupTarget &&
        !state.pageTarget &&
        !state.profileDraft &&
        !state.board &&
        state.page === null &&
        state.tool === null
    );
}

/** Open Radar: Home (`/`) on desktop, or the Radar overlay page on mobile (Back returns to Sessions). */
export const openRadar = () => (isDesktop() ? toSessions() : openPage(RADAR.module, RADAR.id));

/** Active unpinned inbox count published by the Radar browser module (0 when disabled). */
export function useRadarInbox() {
    const read = () => Number(document.documentElement.dataset.radarInbox) || 0;
    const [count, setCount] = useState(read);

    useEffect(() => {
        const onInbox = (event) => setCount(Number(event.detail?.count) || 0);

        addEventListener("nadi:radar-inbox", onInbox);
        setCount(read());

        return () => removeEventListener("nadi:radar-inbox", onInbox);
    }, []);

    return count;
}

function useDesktop() {
    const [wide, setWide] = useState(isDesktop);

    useEffect(() => {
        const media = matchMedia(DESKTOP);
        const onChange = () => setWide(media.matches);

        media.addEventListener("change", onChange);
        onChange();

        return () => media.removeEventListener("change", onChange);
    }, []);

    return wide;
}

function HomeFallback({ error }) {
    const { sessions, me } = store.state;
    const main = sessions.find((s) => s.bot?.main && !s.botRetired);
    const detail = error
        ? `Radar could not load (${error}).`
        : me?.role === "owner"
          ? "Radar is off. Pick a conversation from the sidebar, or start a new one."
          : "Pick a conversation from the sidebar to begin.";

    return html`<div class="home-fallback" data-part="home-fallback">
        <div class="home-fallback-card">
            <h1 class="home-fallback-title">Nadi</h1>
            <p class="muted small">${detail}</p>
            <div class="home-fallback-actions" data-part="home-actions">
                ${main && html`<button type="button" class="button primary" onClick=${() => navigate(main.id)}>Message ${main.bot.name}</button>`}
                ${canSteer() && !scoped() && html`<button type="button" class="button" onClick=${() => openSheet({ type: "cwd", mode: "new" })}><${Icon} name="plus" size=${16} /> New session <${Keys} keys="Alt N" /></button>`}
                <button type="button" class="button" onClick=${() => store.set({ launcher: true })}>
                    <${Icon} name="command" size=${16} /> Launcher <${Keys} keys="Mod K" />
                </button>
            </div>
        </div>
    </div>`;
}

/** Top-left sidebar header icon that opens Radar (Home on desktop; overlay page on mobile). */
export function SidebarRadarButton() {
    const inbox = useRadarInbox();

    if (!isRadarLive()) {
        return null;
    }

    const active = atRadarHome();

    return html`<button type="button" class=${`sidebar-radar ${active ? "on" : ""}`} data-part="sidebar-radar" title="Radar" aria-label=${radarLabel(inbox)} aria-current=${active ? "page" : undefined} onClick=${openRadar}>
        <${Icon} name="radar" size=${18} />
        ${inbox > 0 && html`<span class="sidebar-radar-badge" data-part="sidebar-radar-badge">${badgeText(inbox)}</span>`}
    </button>`;
}

/** Thin rail top brand button opening Radar (Home) cleanly. */
export function RailBrandButton({ foldable, folded }) {
    const inbox = useRadarInbox();

    if (!foldable) {
        return html`<span class="rail-brand" aria-hidden="true"><${NadiMark} size=${20} /></span>`;
    }

    const live = isRadarLive();
    const active = atRadarHome();

    return html`<button class=${`rail-brand ${active ? "on" : ""}`} title=${live ? "Radar" : "Home"} aria-label=${live ? radarLabel(inbox) : "Home"} aria-current=${active ? "page" : undefined} onClick=${toSessions}>
        <${NadiMark} size=${20} />
        ${folded && live && inbox > 0 && html`<span class="rail-count attn" data-part="rail-radar-count">${badgeText(inbox)}</span>`}
    </button>`;
}

/** Desktop Home (`/`): renders docked Radar when enabled, or a clean minimal fallback when off. */
export function Home() {
    if (!useDesktop()) {
        return null;
    }

    const state = store.state;
    const mod = browserModuleState(RADAR.module);
    const loading =
        mod?.status === "loading" ||
        (mod === undefined && !state.server && state.me?.role === "owner");

    return html`<div class="home-stage" data-part="home">
        ${isRadarLive() || loading ? html`<${ExtensionPage} target=${RADAR} inPane=${true} />` : html`<${HomeFallback} error=${mod?.status === "failed" ? mod.error : ""} />`}
    </div>`;
}
