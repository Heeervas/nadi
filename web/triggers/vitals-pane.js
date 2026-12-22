// Shared owner-scoped Vitals resource, Vitals sidebar pane, and Bot Home Vitals shortcut card.
import { useEffect, useState } from "preact/hooks";
import { isUnscopedOwner } from "../access/gate-ui.js";
import { isPulsePinned, togglePinnedPulse } from "../sessions/list/sidebar-layout.js";
import { api, attempt, editSidebar, navigate, store } from "../sessions/stream/store.js";
import { formatWhen, html, Icon, Spinner, timeAgo } from "../shell/ui.js";

/** A medical ECG trace on the 24 grid: flat, a small P wave, the QRS spike and a T wave. */
export const VITALS_ICON = "M2 12h4l1.5-2.5L9 12h1.5L12 4l2.5 16 2-8h1l1.5-2.5L20.5 12H22";

export const VITALS_LEVELS = { low: "Low", medium: "Medium", high: "High", off: "Off" };
export const VITALS_OUTCOMES = {
    quiet: ["Quiet", ""],
    spoke: ["Spoke", "ok"],
    radar: ["Radar", "ok"],
    escalated: ["Escalated", "ok"],
    deferred: ["Deferred", "warn"],
    failed: ["Failed", "err"],
};

const POLL_MS = 3000;

const shared = {
    ownerKey: null,
    bots: undefined,
    error: "",
    loading: false,
    inFlight: null,
    pollTimer: null,
    listeners: new Set(),
};

function currentOwnerKey(state = store.state) {
    return isUnscopedOwner(state.me) ? String(state.me.id) : null;
}

function snapshot() {
    return {
        bots: shared.bots,
        error: shared.error,
        loading: shared.loading,
    };
}

function emit() {
    const next = snapshot();

    for (const listener of shared.listeners) {
        listener(next);
    }
}

function stopPoll() {
    if (shared.pollTimer !== null) {
        clearInterval(shared.pollTimer);
        shared.pollTimer = null;
    }
}

const hasRunningBot = () => shared.bots?.some((bot) => bot.running) === true;

function syncPoll() {
    const hidden = typeof document !== "undefined" && document.hidden === true;
    const needsPoll =
        !hidden && shared.listeners.size > 0 && shared.ownerKey !== null && hasRunningBot();

    if (needsPoll && shared.pollTimer === null) {
        shared.pollTimer = setInterval(() => void refreshVitals(), POLL_MS);
    } else if (!needsPoll) {
        stopPoll();
    }
}

if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", () => {
        syncPoll();

        if (!document.hidden && shared.pollTimer !== null) {
            void refreshVitals();
        }
    });
}

function resetIfOwnerChanged() {
    const nextOwner = currentOwnerKey();

    if (nextOwner === shared.ownerKey) {
        return nextOwner;
    }

    shared.ownerKey = nextOwner;
    shared.bots = undefined;
    shared.error = "";
    shared.loading = false;
    shared.inFlight = null;
    stopPoll();
    emit();

    return nextOwner;
}

store.subscribe(() => {
    const nextOwner = resetIfOwnerChanged();

    if (nextOwner !== null && shared.listeners.size > 0 && shared.bots === undefined) {
        void refreshVitals();
    }
});

/** Deduplicated owner-only fetch of `/api/proactivity/vitals`. `force` queues a fresh GET after any in-flight one. */
export async function refreshVitals({ force = false } = {}) {
    const ownerKey = resetIfOwnerChanged();

    if (ownerKey === null) {
        return undefined;
    }

    if (shared.inFlight) {
        if (!force) {
            return shared.inFlight;
        }

        await shared.inFlight;

        if (resetIfOwnerChanged() !== ownerKey) {
            return undefined;
        }
    }

    shared.loading = true;
    emit();

    const request = api("proactivity/vitals")
        .then(
            ({ bots }) => {
                if (shared.ownerKey !== ownerKey) {
                    return;
                }

                shared.bots = bots;
                shared.error = "";
            },
            (error) => {
                if (shared.ownerKey !== ownerKey) {
                    return;
                }

                shared.error = error.message ?? String(error);
            },
        )
        .finally(() => {
            if (shared.inFlight === request) {
                shared.inFlight = null;
            }

            if (shared.ownerKey === ownerKey) {
                shared.loading = false;
                syncPoll();
                emit();
            }
        });

    shared.inFlight = request;

    return request;
}

/** Trigger an immediate background pulse for `botId` and force a fresh Vitals refresh afterward. */
export async function pulseBotNow(botId) {
    await attempt(() => api(`proactivity/pulse/${encodeURIComponent(botId)}`, {}));
    await refreshVitals({ force: true });
}

/** Subscribe to the shared owner-scoped Vitals resource. Non-owners/scoped users never fetch. */
export function useSharedVitals(enabled = true) {
    const eligible = enabled && currentOwnerKey() !== null;
    const [state, setState] = useState(() =>
        eligible ? snapshot() : { bots: undefined, error: "", loading: false },
    );

    useEffect(() => {
        if (!eligible) {
            return undefined;
        }

        resetIfOwnerChanged();
        const wasIdle = shared.listeners.size === 0;

        shared.listeners.add(setState);
        setState(snapshot());

        if (wasIdle || (shared.bots === undefined && !shared.inFlight)) {
            void refreshVitals();
        } else {
            syncPoll();
        }

        return () => {
            shared.listeners.delete(setState);
            syncPoll();
        };
    }, [eligible]);

    return { ...state, refresh: refreshVitals };
}

/** Subscribe once from BotList only when the owner has at least one opted-in Pulse shortcut. */
export function usePinnedPulseVitals(owner, layout) {
    useSharedVitals(owner && (layout?.pinnedPulses?.length ?? 0) > 0);
}

/** Read the latest cached Vitals row for `botId` without creating a subscription. */
export function getSharedVital(botId) {
    if (currentOwnerKey() === null || !shared.bots) {
        return undefined;
    }

    return shared.bots.find((entry) => entry.botId === botId);
}

function toggleBotPulseSidebar(botId) {
    editSidebar({ sidebarLayout: togglePinnedPulse(store.state.sidebarLayout, botId) });
}

function PulseSidebarPinButton({ botId, className = "icon-button vitals-action", size = 14 }) {
    const pinned = isPulsePinned(store.state.sidebarLayout, botId);
    const label = pinned ? "Remove Pulse from bot sidebar" : "Show Pulse in bot sidebar";

    return html`<button
        type="button"
        class=${`${className}${pinned ? " pinned" : ""}`}
        data-part="pulse-sidebar-pin"
        aria-pressed=${pinned}
        title=${label}
        aria-label=${label}
        onClick=${(event) => {
            event.stopPropagation();
            toggleBotPulseSidebar(botId);
        }}
    >
        <${Icon} name="pin" size=${size} />
    </button>`;
}

/** Compact Pulse shortcut row inside a bot's sidebar list (opens archived pulseChatId; never unarchives). */
export function SidebarPulseRow({ botId, vital, current }) {
    if (!vital) {
        return null;
    }

    const navigable = vital.pulseChatId !== null;
    const meta = vital.running
        ? "Running…"
        : vital.lastPulseAt
          ? timeAgo(vital.lastPulseAt)
          : vital.level === "off"
            ? "Off"
            : "No pulse yet";

    return html`<li class="bot-session-item bot-pulse-item" data-part="sidebar-pulse-row" data-bot=${botId}>
        <div class=${`sidebar-chat-row profile-chat sidebar-pulse-row ${current ? "active" : ""}`}>
            <button
                type="button"
                class="profile-chat-main"
                disabled=${!navigable}
                aria-current=${current ? "page" : undefined}
                title=${navigable ? "Open Pulse session" : "No pulse session yet"}
                onClick=${() => navigable && navigate(vital.pulseChatId)}
            >
                <span class="profile-chat-copy">
                    <${Icon} path=${VITALS_ICON} size=${13} class="sidebar-pulse-icon" />
                    <span class="profile-chat-title">Pulse</span>
                </span>
                <span class="session-side">
                    <span class="session-time">${meta}</span>
                </span>
            </button>
            <span class="sidebar-chat-actions">
                <button
                    type="button"
                    class="icon-button pinned"
                    data-part="sidebar-pulse-unpin"
                    title="Remove Pulse from sidebar"
                    aria-label="Remove Pulse from sidebar"
                    onClick=${() => toggleBotPulseSidebar(botId)}
                >
                    <${Icon} name="pin" size=${12} />
                </button>
            </span>
        </div>
    </li>`;
}

function Outcome({ outcome }) {
    const [label, tone] = VITALS_OUTCOMES[outcome] ?? ["No pulse yet", ""];

    return html`<span class=${`routine-outcome ${tone}`} data-part="vitals-outcome">
        <span class="routine-outcome-dot" aria-hidden="true"></span>
        <span class="routine-outcome-label">${label}</span>
    </span>`;
}

export function formatUsd(value) {
    if (!Number.isFinite(value) || value < 0) {
        return null;
    }

    return value > 0 && value < 0.01 ? "<$0.01" : `$${value.toFixed(2)}`;
}

function pulseCosts(cost, compact = false) {
    if (!cost) {
        return null;
    }

    const today = cost.todayCount > 0 && formatUsd(cost.today);
    const last = formatUsd(cost.last);

    if (compact) {
        return today ? `${cost.todayCount} today · ${today}` : last;
    }

    const week = (cost.week > 0 || Number.isFinite(cost.avg)) && formatUsd(cost.week);
    const totals = [today && `Today ${today}`, week && `7d ${week}`].filter(Boolean);

    return totals.join(" · ") || (last && `Last ${last}`);
}

function coolingSummary(topics) {
    if (!topics?.length) {
        return null;
    }

    return `Cooling down: ${topics.map((item) => item.topic).join(", ")}`;
}

function coolingDetail(topics) {
    if (!topics?.length) {
        return undefined;
    }

    return topics.map((item) => `${item.topic} (until ${formatWhen(item.until)})`).join(" · ");
}

function VitalsRow({ bot }) {
    const cost = pulseCosts(bot.cost);
    const cooling = coolingSummary(bot.coolingTopics);
    const [starting, setStarting] = useState(false);
    const busy = starting || bot.running;

    const pulse = async () => {
        setStarting(true);
        await pulseBotNow(bot.botId);
        setStarting(false);
    };

    return html`<div class="vitals-row" data-part="vitals-row" data-bot=${bot.botId}>
        <div class="vitals-row-main">
            <div class="vitals-row-head">
                <span class="vitals-name">${bot.name}</span>
                <span class="vitals-pill">${VITALS_LEVELS[bot.level] ?? bot.level}</span>
            </div>
            <div class="vitals-row-meta">
                <${Outcome} outcome=${bot.lastOutcome} />
                ${bot.lastPulseAt && html`<span class="routine-outcome-at mono">${formatWhen(bot.lastPulseAt)}</span>`}
                ${cost && html`<span class="small muted" data-part="vitals-cost">${cost}</span>`}
            </div>
            ${
                cooling &&
                html`<div
                    class="vitals-summary"
                    data-part="vitals-cooling"
                    title=${coolingDetail(bot.coolingTopics)}
                >
                    ${cooling}
                </div>`
            }
            ${bot.lastSummary && html`<div class="vitals-summary" title=${bot.lastSummary}>${bot.lastSummary}</div>`}
        </div>
        <span class="vitals-actions">
            <${PulseSidebarPinButton} botId=${bot.botId} />
            <button
                class="icon-button vitals-action"
                type="button"
                disabled=${!bot.pulseChatId}
                title="Open session"
                aria-label=${`Open ${bot.name}'s pulse session`}
                onClick=${() => navigate(bot.pulseChatId)}
            >
                <${Icon} name="chat" size=${14} />
            </button>
            <button
                class="icon-button vitals-action"
                type="button"
                disabled=${busy || bot.level === "off"}
                aria-busy=${busy}
                title="Pulse now"
                aria-label=${`Pulse ${bot.name} now`}
                onClick=${pulse}
            >
                ${busy ? html`<${Spinner} hidden=${true} />` : html`<${Icon} path=${VITALS_ICON} size=${14} />`}
            </button>
        </span>
    </div>`;
}

function VitalsBody({ bots, error }) {
    if (error && bots === undefined) {
        return html`<div class="sessions-empty error" role="alert">${error}</div>`;
    }

    if (bots === undefined) {
        return html`<div class="sessions-empty">Loading…</div>`;
    }

    if (bots.length === 0) {
        return html`<div class="sessions-empty">No bot has Proactivity on.</div>`;
    }

    return html`<div class="vitals-list">
        ${error && html`<div class="error" role="alert">${error}</div>`}
        ${bots.map((bot) => html`<${VitalsRow} key=${bot.botId} bot=${bot} />`)}
    </div>`;
}

/** Full-height owner-only Vitals sidebar pane (4th tab in PaneTabs). */
export function VitalsPane() {
    const { bots, error, loading, refresh } = useSharedVitals(true);
    const active = bots?.filter((bot) => bot.level !== "off").length ?? 0;

    return html`<section class="vitals-pane" aria-label="Vitals" data-part="vitals">
        <div class="sessions-head">
            <span class="section-fold" data-part="vitals-title">
                <${Icon} path=${VITALS_ICON} size=${14} class="vitals-icon" />
                <span class="sessions-name">Vitals</span>
                <span class="sessions-count">${bots === undefined ? "" : active > 0 ? `${active} active` : "Off"}</span>
            </span>
            <button
                class="routine-refresh"
                type="button"
                onClick=${() => void refresh()}
                aria-label="Refresh vitals"
                title="Refresh vitals"
            >
                <${Icon} name="reload" size=${14} class=${loading ? "is-spinning" : ""} />
            </button>
        </div>
        <${VitalsBody} bots=${bots} error=${error} />
    </section>`;
}

function pulseSummary(bot) {
    if (bot.lastSummary) {
        return `Last pulse: ${bot.lastSummary}`;
    }

    return coolingSummary(bot.coolingTopics);
}

function onVitalsKeyDown(event, open) {
    if (event.target === event.currentTarget && (event.key === "Enter" || event.key === " ")) {
        event.preventDefault();
        open();
    }
}

function BotVitalsHead({ bot, busy, onPulse }) {
    const when = bot.lastPulseAt ? timeAgo(bot.lastPulseAt) : "";
    const cost = pulseCosts(bot.cost, true);
    const excerpt = pulseSummary(bot);
    const outcome = VITALS_OUTCOMES[bot.lastOutcome]?.[0] ?? "No pulse yet";
    const status = busy ? "Running…" : `${outcome} ${when}`.trim();
    const summary = [status, cost, excerpt].filter(Boolean).join(" · ");
    const coolingPart =
        !bot.lastSummary && bot.coolingTopics?.length ? "bot-home-vitals-cooling" : undefined;

    return html`<div class="bw-vitals-row">
        <span class="bw-vitals-lead">
            <${Icon} path=${VITALS_ICON} size=${14} class="bw-vitals-glyph" />
            <span class="bw-vitals-label">Vitals</span>
            <span class="vitals-pill">${VITALS_LEVELS[bot.level] ?? bot.level}</span>
        </span>
        <span class="bw-vitals-middle" title=${summary}>
            ${
                busy
                    ? html`<span class="bw-time">Running…</span>`
                    : html`<${Outcome} outcome=${bot.lastOutcome} />${when && html`<span class="bw-time"> ${when}</span>`}`
            }
            ${cost && html`<span data-part="bot-home-vitals-cost"> · ${cost}</span>`}
            ${excerpt && html`<span data-part=${coolingPart}> · ${excerpt}</span>`}
        </span>
        <span class="bw-vitals-actions">
            <${PulseSidebarPinButton} botId=${bot.botId} className="icon-button bw-vitals-btn" size=${14} />
            <button
                type="button"
                class="icon-button bw-vitals-btn"
                disabled=${busy || bot.level === "off"}
                aria-busy=${busy}
                title="Pulse now"
                aria-label=${`Pulse ${bot.name} now`}
                onClick=${onPulse}
            >
                ${busy ? html`<${Spinner} hidden=${true} />` : html`<${Icon} path=${VITALS_ICON} size=${14} />`}
            </button>
        </span>
    </div>`;
}

/** Compact accent Vitals/Pulse card under Infinite Session in Bot Home (server decides eligibility). */
export function BotVitalsCard({ botId, onOpen }) {
    const ownerOnly = isUnscopedOwner(store.state.me);
    const { bots } = useSharedVitals(ownerOnly);
    const [starting, setStarting] = useState(false);
    const bot = ownerOnly ? bots?.find((entry) => entry.botId === botId) : undefined;

    if (!bot) {
        return null;
    }

    const busy = starting || bot.running;
    const navigable = bot.pulseChatId !== null;
    const open = () => navigable && onOpen(bot.pulseChatId);

    const pulse = async (event) => {
        event.stopPropagation();
        setStarting(true);
        await pulseBotNow(bot.botId);
        setStarting(false);
    };

    return html`<article
        class=${`bw-card bw-infinite-bar bw-vitals-bar ${busy ? "is-working-sheen" : ""}`}
        role=${navigable ? "button" : undefined}
        tabIndex=${navigable ? 0 : undefined}
        data-part="bot-home-vitals"
        data-bot=${bot.botId}
        data-navigable=${navigable ? "true" : "false"}
        onClick=${navigable ? open : undefined}
        onKeyDown=${navigable ? (event) => onVitalsKeyDown(event, open) : undefined}
    >
        <${BotVitalsHead} bot=${bot} busy=${busy} onPulse=${pulse} />
    </article>`;
}
