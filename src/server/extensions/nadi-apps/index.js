export const nadiApi = 1;

/** Lucide's layout-grid icon. */
const APPS_ICON = "M3 3h7v7H3z M14 3h7v7h-7z M14 14h7v7h-7z M3 14h7v7H3z";

const AUTO_REFRESH_MS = 90_000;

const SLOT_ACCENTS = [
    "var(--o-green)",
    "var(--o-blue)",
    "var(--o-cyan)",
    "var(--o-magenta)",
    "var(--o-orange)",
    "var(--o-yellow)",
    "var(--accent)",
    "var(--o-green)",
    "var(--o-blue)",
    "var(--o-cyan)",
];

const SLOT_AVATARS = [
    { style: "classic", shell: "white", accessory: "none" },
    { style: "buddy", shell: "color", accessory: "glasses" },
    { style: "classic", shell: "color", accessory: "headset" },
    { style: "buddy", shell: "white", accessory: "none" },
    { style: "terminal", shell: "color", accessory: "wizard" },
    { style: "classic", shell: "white", accessory: "cap" },
    { style: "buddy", shell: "color", accessory: "antenna" },
    { style: "classic", shell: "color", accessory: "beanie" },
    { style: "terminal", shell: "white", accessory: "crown" },
    { style: "buddy", shell: "white", accessory: "none" },
];

let robotModPromise = null;

function loadRobotModule() {
    if (!robotModPromise) {
        robotModPromise = import("/faces/robot/renderer.js");
    }

    return robotModPromise;
}

function slotIndex(port) {
    return Math.max(0, Math.min(9, Number(port) - 12100));
}

function slotAccent(port) {
    return SLOT_ACCENTS[slotIndex(port)] || "var(--accent)";
}

function slotAvatar(port) {
    return SLOT_AVATARS[slotIndex(port)] || SLOT_AVATARS[0];
}

function detectedHost() {
    if (typeof location === "undefined" || !location.hostname) {
        return "localhost";
    }

    return location.hostname;
}

function publicUrlFor(port, publicHost) {
    const host = publicHost || detectedHost();

    if (publicHost) {
        return `https://${publicHost}:${port}/`;
    }

    if (host === "localhost" || host === "127.0.0.1") {
        const proto = typeof location !== "undefined" ? location.protocol : "http:";

        return `${proto}//${host}:${port}/`;
    }

    return `https://${host}:${port}/`;
}

function routeUrlFor(route, baseUrl) {
    try {
        const base = new URL(baseUrl);
        const resolved = new URL(route, base);

        return resolved.origin === base.origin ? resolved.href : baseUrl;
    } catch {
        return baseUrl;
    }
}

function formatCheckedAt(checkedAt) {
    if (!checkedAt) {
        return "";
    }

    try {
        return new Date(checkedAt).toLocaleTimeString([], {
            hour: "2-digit",
            minute: "2-digit",
            second: "2-digit",
        });
    } catch {
        return "";
    }
}

function stateDiagnostic(snapshot) {
    switch (snapshot?.state) {
        case "detached":
            return {
                tone: "err",
                label: "Detached",
                title: "Computer detached from app network",
                network: snapshot.appNetwork,
            };
        case "stopped":
            return {
                tone: "err",
                label: "Stopped",
                title: "Shared Computer is stopped",
            };
        case "image-outdated":
            return {
                tone: "warn",
                label: "Image outdated",
                title: "Computer image needs recreation",
            };
        default:
            return {
                tone: "warn",
                label: "Unconfigured",
                title: "App network not configured",
            };
    }
}

function dotTone(slot) {
    if (slot.status === "open") {
        return slot.enrolled ? "live" : "obs";
    }

    if (slot.registered) {
        return "reg";
    }

    return "free";
}

function listenersReady(snapshot) {
    return (
        snapshot.state === "ready" &&
        snapshot.ports.every(
            (slot) =>
                !slot.enrolled ||
                slot.status === "open" ||
                (slot.deadline !== null && slot.deadline * 1000 <= snapshot.checkedAt),
        )
    );
}

async function waitForApps(api, leaving, onSnapshot) {
    const signal = AbortSignal.any([leaving, AbortSignal.timeout(20_000)]);

    while (!signal.aborted) {
        const data = await api("status?fresh=1", undefined, { signal }).catch(() => undefined);

        if (data && !signal.aborted) {
            onSnapshot(data.snapshot);

            if (listenersReady(data.snapshot)) {
                return;
            }

            if (!["ready", "stopped"].includes(data.snapshot.state)) {
                throw new Error(
                    "Apps are unavailable. Check the Computer status below, then retry.",
                );
            }
        }

        if (!signal.aborted) {
            await new Promise((resolve) => setTimeout(resolve, 750));
        }
    }

    throw new Error("Apps did not become ready in time. Retry to check their listeners again.");
}

function useAppsWake({ api, useState, useEffect, useRef }, beforeWake, onSnapshot) {
    const [recovery, setRecovery] = useState({});
    const wake = useRef(null);

    async function recover() {
        if (wake.current) {
            return;
        }

        beforeWake();
        const controller = new AbortController();
        const { signal } = controller;

        wake.current = controller;
        setRecovery({ busy: "Starting Computer…" });

        try {
            await api("start", {}, { signal });
            signal.throwIfAborted();
            setRecovery({ busy: "Waiting for apps…" });
            await waitForApps(api, signal, onSnapshot);
            signal.throwIfAborted();
            setRecovery({});
        } catch (error) {
            if (!signal.aborted) {
                setRecovery({
                    error:
                        error?.status === 404
                            ? "Start a Computer bot chat, then refresh Apps. This server cannot start it from here."
                            : `${error.message || "Could not start Computer."} Check Computer settings if retry fails.`,
                });
            }
        } finally {
            wake.current = null;
        }
    }

    useEffect(() => () => wake.current?.abort(), []);

    return { ...recovery, recover, pending: () => Boolean(wake.current) };
}

function AppsActions({ html, status, hostOpen, toggleHost, activeHostLabel }) {
    const { wake, canStart, state, refreshing, fetchStatus, loadError, anyRestarting } = status;
    const showWake = wake.busy || wake.error || (canStart && state === "stopped");

    return html`
        <div class="na-hero-actions">
            ${
                showWake &&
                html`<button
                    type="button"
                    class="button"
                    disabled=${Boolean(wake.busy) || anyRestarting}
                    onClick=${wake.recover}
                >
                    ${wake.busy || (wake.error ? "Retry" : "Start Computer")}
                </button>`
            }
            <button
                type="button"
                class="button"
                disabled=${refreshing || Boolean(wake.busy)}
                onClick=${() => !wake.pending() && fetchStatus(true)}
            >
                ${refreshing ? "Refreshing…" : "Refresh"}
            </button>
            <button
                type="button"
                class="button"
                aria-expanded=${String(hostOpen)}
                onClick=${toggleHost}
            >
                <span class="na-mono">Host: ${activeHostLabel}</span>
            </button>
        </div>
        ${loadError && html`<p class="na-inline-error" role="alert">${loadError}</p>`}
        ${wake.error && html`<p class="error" role="alert">${wake.error}</p>`}
    `;
}

export default function registerNadiApps(nadi) {
    const { html, useState, useEffect, useRef, useMemo, Loader } = nadi;

    function RobotFace({ id, main = false, avatar, size = 48, state = "idle", label = "" }) {
        const hostRef = useRef(null);
        const handleRef = useRef(null);
        const [fallback, setFallback] = useState(false);

        useEffect(() => {
            let cancelled = false;

            const mount = async () => {
                try {
                    const mod = await loadRobotModule();

                    if (cancelled || !hostRef.current) {
                        return;
                    }

                    const wrap = document.createElement("span");
                    const canvas = document.createElement("canvas");

                    wrap.className = "nadi-face nadi-face-robot";
                    wrap.style.width = `${size}px`;
                    wrap.style.height = `${size}px`;
                    wrap.dataset.state = state;

                    canvas.className = "nadi-face-canvas";
                    canvas.width = mod.backingSize(size);
                    canvas.height = mod.backingSize(size);
                    canvas.style.width = `${size}px`;
                    canvas.style.height = `${size}px`;

                    wrap.append(canvas);
                    hostRef.current.replaceChildren(wrap);

                    const controls = mod.attach(
                        canvas,
                        {
                            id,
                            main,
                            avatar,
                            size,
                            displaySize: size,
                            animated: true,
                            state,
                            wrap,
                        },
                        () => {
                            if (!cancelled) {
                                setFallback(true);
                            }
                        },
                    );

                    handleRef.current = {
                        wrap,
                        controls,
                        detach() {
                            controls?.detach();
                        },
                    };
                } catch {
                    if (!cancelled) {
                        setFallback(true);
                    }
                }
            };

            mount();

            return () => {
                cancelled = true;
                handleRef.current?.detach();
                handleRef.current = null;
            };
        }, [id, main, size]);

        useEffect(() => {
            const h = handleRef.current;

            if (!h) {
                return;
            }

            h.wrap.dataset.state = state;
            h.controls?.update({
                id,
                main,
                avatar,
                size,
                displaySize: size,
                animated: true,
                state,
                wrap: h.wrap,
            });
        }, [id, main, avatar, size, state]);

        if (fallback) {
            return html`<span
                class="na-robot-fallback"
                style=${`width:${size}px;height:${size}px`}
                aria-hidden="true"
                >${label || (main ? "OM" : "·")}</span
            >`;
        }

        return html`<span
            ref=${hostRef}
            class="na-robot-mount"
            style=${`width:${size}px;height:${size}px`}
            aria-hidden="true"
        ></span>`;
    }

    function OfflineBanner({ snapshot, canStart }) {
        const diag = stateDiagnostic(snapshot);

        return html`<section
            class=${`na-banner-diag ${diag.tone === "err" ? "is-err" : "is-warn"}`}
            aria-live="polite"
        >
            <div class="na-banner-head">
                <div class="na-banner-id">
                    <${RobotFace}
                        id="om-offline"
                        main=${true}
                        size=${44}
                        state="asleep"
                        label="OM"
                    />
                    <div class="na-banner-copy">
                        <h3 class="na-banner-title">${diag.title}</h3>
                        <p class="na-banner-body">
                            ${
                                snapshot.state === "unconfigured" &&
                                html`Set <code>NADI_COMPUTER_APP_NETWORK</code> in the server
                                    environment to your internal Docker bridge, restart Nadi, then
                                    run ${" "}<strong
                                        >Settings → Computer → Recreate computer</strong
                                    >.`
                            }
                            ${
                                snapshot.state === "detached" &&
                                html`<code>nadi-computer</code> is not attached to
                                    ${" "}<code>${diag.network || "the app network"}</code>. Run
                                    ${" "}<strong>Settings → Computer → Recreate computer</strong>.`
                            }
                            ${
                                snapshot.state === "stopped" &&
                                (canStart
                                    ? "Start Computer to bring enrolled apps up."
                                    : "Start a Computer bot chat, then refresh this page.")
                            }
                            ${
                                snapshot.state === "image-outdated" &&
                                html`This Computer image predates the Apps directory probe. Run
                                    ${" "}<strong>Settings → Computer → Recreate computer</strong>.`
                            }
                        </p>
                    </div>
                </div>
                <span class=${`na-pill ${diag.tone}`}>
                    <span class="na-dot"></span>
                    ${diag.label}
                </span>
            </div>
        </section>`;
    }

    function AppCard({ slot, publicHost, restarting, restartError, onRestart }) {
        const pub = publicUrlFor(slot.port, publicHost);
        const accent = slotAccent(slot.port);
        const isOpen = slot.status === "open";
        const robotState = restarting ? "working" : isOpen ? "idle" : "asleep";
        const metaParts = [slot.project, slot.purpose].filter(Boolean);

        return html`<article
            id=${`na-slot-${slot.port}`}
            class="na-card-framed"
            style=${`--na-slot-accent:${accent}`}
        >
            <div class="na-card-head">
                <div class="na-card-id">
                    <div class="na-card-stamps">
                        <span class="na-port-stamp">:${slot.port}</span>
                        <span class=${`na-pill ${isOpen ? "ok" : "muted"}`}>
                            <span class="na-dot"></span>
                            ${isOpen ? "Open" : "Closed"}
                        </span>
                        ${
                            isOpen &&
                            !slot.enrolled &&
                            html`<span class="na-pill accent">Observed</span>`
                        }
                        ${slot.enrolled && html`<span class="na-pill ok">Enrolled</span>`}
                    </div>
                    <h3 class="na-card-title">${slot.title || `App ${slot.port}`}</h3>
                    ${
                        metaParts.length > 0 &&
                        html`<p class="na-card-desc">${metaParts.join(" · ")}</p>`
                    }
                </div>
                <${RobotFace}
                    id=${`slot-${slot.port}`}
                    avatar=${slotAvatar(slot.port)}
                    size=${56}
                    state=${robotState}
                    label=${String(slot.port).slice(-2)}
                />
            </div>

            <div class="na-links-row">
                <a
                    class="na-link-box is-primary"
                    href=${pub}
                    target="_blank"
                    rel="noopener noreferrer"
                >
                    <span class="na-link-label">Open ↗</span>
                    <span class="na-link-url">${pub}</span>
                </a>
                <div class="na-link-box is-internal" title=${slot.internalUrl}>
                    <span class="na-link-label">Internal</span>
                    <span class="na-link-url">${slot.internalUrl}</span>
                </div>
            </div>

            ${
                slot.enrolled &&
                html`<div class="na-card-foot">
                    <button
                        type="button"
                        class="button small"
                        disabled=${restarting}
                        onClick=${() => onRestart(slot.port)}
                    >
                        ${restarting ? "Restarting..." : "Restart"}
                    </button>
                </div>`
            }
            ${restartError && html`<p class="na-inline-error" role="alert">${restartError}</p>`}
            ${
                slot.routes?.length > 0 &&
                html`<details class="na-details">
                    <summary class="na-summary">Routes (${slot.routes.length})</summary>
                    <ul class="na-route-list">
                        ${slot.routes.map(
                            (route) =>
                                html`<li>
                                    <a
                                        class="na-route-chip"
                                        href=${routeUrlFor(route, pub)}
                                        target="_blank"
                                        rel="noopener noreferrer"
                                    >
                                        ${route}
                                    </a>
                                </li>`,
                        )}
                    </ul>
                </details>`
            }
        </article>`;
    }

    function FreeSlotTile({ slot, label = "Free" }) {
        return html`<div id=${`na-slot-${slot.port}`} class="na-slot-free-tile">
            <div class="na-free-copy">
                <span class="na-free-port">:${slot.port}</span>
                <span class="na-free-label">${label}</span>
            </div>
            <${RobotFace}
                id=${`slot-${slot.port}`}
                avatar=${slotAvatar(slot.port)}
                size=${26}
                state="asleep"
                label="·"
            />
        </div>`;
    }

    function AppsPage() {
        const [snapshot, setSnapshot] = useState(null);
        const [publicHost, setPublicHost] = useState("");
        const [loading, setLoading] = useState(true);
        const [loadError, setLoadError] = useState("");
        const [refreshing, setRefreshing] = useState(false);
        const [canStart, setCanStart] = useState(false);

        const [hostOpen, setHostOpen] = useState(false);
        const [hostDraft, setHostDraft] = useState("");
        const [hostSaving, setHostSaving] = useState(false);
        const [hostError, setHostError] = useState("");

        const [filter, setFilter] = useState("all");
        const [restartingPorts, setRestartingPorts] = useState(() => ({}));
        const [restartErrors, setRestartErrors] = useState(() => ({}));

        const mountedRef = useRef(true);
        const activeAbortRef = useRef(null);

        const wake = useAppsWake(
            nadi,
            () => {
                activeAbortRef.current?.abort();
                setRefreshing(false);
                setLoadError("");
            },
            setSnapshot,
        );

        const fetchStatus = async (fresh = false) => {
            activeAbortRef.current?.abort();
            const controller = new AbortController();

            activeAbortRef.current = controller;

            if (fresh) {
                setRefreshing(true);
            }

            try {
                const path = fresh ? "status?fresh=1" : "status";
                const data = await nadi.api(path, undefined, { signal: controller.signal });

                if (!mountedRef.current || controller.signal.aborted) {
                    return;
                }

                setSnapshot(data.snapshot);
                setCanStart(data.canStart === true);
                const nextHost = data.settings?.publicHost || "";

                setPublicHost(nextHost);
                setHostDraft(nextHost);
                setLoadError("");
            } catch (err) {
                if (controller.signal.aborted || !mountedRef.current) {
                    return;
                }

                setLoadError(err?.message || "Could not load app directory.");
            } finally {
                if (mountedRef.current && !controller.signal.aborted) {
                    setLoading(false);
                    setRefreshing(false);
                }
            }
        };

        useEffect(() => {
            mountedRef.current = true;
            fetchStatus(false);

            const timer = setInterval(() => {
                if (document.visibilityState === "visible" && !wake.pending()) {
                    fetchStatus(false);
                }
            }, AUTO_REFRESH_MS);

            return () => {
                mountedRef.current = false;
                clearInterval(timer);
                activeAbortRef.current?.abort();
            };
        }, []);

        const slots = snapshot?.ports || [];
        const openCount = useMemo(() => slots.filter((s) => s.status === "open").length, [slots]);
        const visibleSlots = useMemo(
            () =>
                filter === "open"
                    ? slots.filter((s) => s.status === "open" || s.registered)
                    : slots,
            [slots, filter],
        );

        const isReady = snapshot?.state === "ready";
        const anyRestarting = Object.values(restartingPorts).some(Boolean);
        const omState = refreshing || anyRestarting ? "working" : isReady ? "idle" : "asleep";
        const activeHostLabel = publicHost || `Auto (${detectedHost()})`;
        const checkedLabel = formatCheckedAt(snapshot?.checkedAt);

        const handleSaveHost = async (nextHostValue) => {
            setHostSaving(true);
            setHostError("");

            try {
                const data = await nadi.api(
                    "settings",
                    { publicHost: nextHostValue },
                    { method: "PUT" },
                );

                if (!mountedRef.current) {
                    return;
                }

                const saved = data.settings?.publicHost || "";

                setPublicHost(saved);
                setHostDraft(saved);
            } catch (err) {
                if (mountedRef.current) {
                    setHostError(err?.message || "Invalid hostname.");
                }
            } finally {
                if (mountedRef.current) {
                    setHostSaving(false);
                }
            }
        };

        const handleRestart = async (port) => {
            setRestartingPorts((prev) => ({ ...prev, [port]: true }));
            setRestartErrors((prev) => {
                const next = { ...prev };

                delete next[port];

                return next;
            });

            try {
                const data = await nadi.api("restart", { port });

                if (!mountedRef.current) {
                    return;
                }

                if (data?.snapshot) {
                    setSnapshot(data.snapshot);
                }
            } catch (err) {
                if (mountedRef.current) {
                    setRestartErrors((prev) => ({
                        ...prev,
                        [port]: err?.message || `Could not restart port ${port}.`,
                    }));
                }
            } finally {
                if (mountedRef.current) {
                    setRestartingPorts((prev) => ({ ...prev, [port]: false }));
                }
            }
        };

        const scrollToSlot = (port) => {
            const el = document.getElementById(`na-slot-${port}`);

            el?.scrollIntoView({ behavior: "smooth", block: "nearest" });
        };

        if (loading && !snapshot) {
            return html`<div class="na-page">
                <div class="na-loading">
                    <${Loader} label="Scanning Computer app ports 12100–12109…" />
                </div>
            </div>`;
        }

        if (loadError && !snapshot) {
            return html`<div class="na-page">
                <section class="na-banner-diag is-err">
                    <div class="na-banner-head">
                        <div class="na-banner-copy">
                            <h3 class="na-banner-title">Could not reach Apps directory</h3>
                            <p class="na-banner-body">${loadError}</p>
                        </div>
                        <button
                            type="button"
                            class="button primary small"
                            onClick=${() => {
                                setLoading(true);
                                fetchStatus(true);
                            }}
                        >
                            Retry
                        </button>
                    </div>
                </section>
            </div>`;
        }

        return html`<div class="na-page">
            <section class="na-hero-blueprint">
                <div class="na-hero-bp-left">
                    <div class="na-hero-meta">
                        <span class="na-pill accent">12100–12109</span>
                        ${
                            isReady
                                ? html`<span class="na-pill ok">
                                      <span class="na-dot"></span>
                                      ${openCount} / 10 live
                                  </span>`
                                : html`<span class="na-pill warn">
                                      <span class="na-dot"></span>
                                      ${stateDiagnostic(snapshot).label}
                                  </span>`
                        }
                        ${
                            checkedLabel &&
                            html`<span class="na-mono na-timestamp">Updated ${checkedLabel}</span>`
                        }
                    </div>

                    <h2 class="na-hero-title">Computer App Directory</h2>

                    ${
                        slots.length > 0 &&
                        html`<div class="na-meter" role="group" aria-label="10-slot occupancy">
                            ${slots.map(
                                (slot) =>
                                    html`<button
                                        type="button"
                                        class=${`na-meter-dot is-${dotTone(slot)}`}
                                        title=${`${slot.port} · ${slot.title || "Free"}`}
                                        aria-label=${`Jump to port ${slot.port}: ${slot.title || "Free"}`}
                                        onClick=${() => scrollToSlot(slot.port)}
                                    ></button>`,
                            )}
                        </div>`
                    }

                    <${AppsActions}
                        html=${html}
                        status=${{ wake, canStart, state: snapshot?.state, refreshing, fetchStatus, loadError, anyRestarting }}
                        hostOpen=${hostOpen}
                        toggleHost=${() => setHostOpen((v) => !v)}
                        activeHostLabel=${activeHostLabel}
                    />
                    ${
                        hostOpen &&
                        html`<form
                            class="na-host-drawer"
                            onSubmit=${(e) => {
                                e.preventDefault();
                                handleSaveHost(hostDraft.trim());
                            }}
                        >
                            <label class="na-host-label" for="na-public-host">
                                Public host override (detected: <code>${detectedHost()}</code>)
                            </label>
                            <div class="na-host-row">
                                <input
                                    id="na-public-host"
                                    class="na-input"
                                    type="text"
                                    value=${hostDraft}
                                    placeholder=${detectedHost()}
                                    disabled=${hostSaving}
                                    onInput=${(e) => {
                                        setHostDraft(e.currentTarget.value);

                                        if (hostError) {
                                            setHostError("");
                                        }
                                    }}
                                />
                                <div class="na-host-buttons">
                                    <button
                                        type="submit"
                                        class="button primary small"
                                        disabled=${hostSaving}
                                    >
                                        ${hostSaving ? "Saving..." : "Save"}
                                    </button>
                                    <button
                                        type="button"
                                        class="button small"
                                        disabled=${hostSaving || (!publicHost && !hostDraft)}
                                        onClick=${() => handleSaveHost("")}
                                    >
                                        Reset to auto
                                    </button>
                                </div>
                            </div>
                            ${
                                hostError &&
                                html`<p class="na-inline-error" role="alert">${hostError}</p>`
                            }
                        </form>`
                    }
                </div>

                <div class="na-hero-bp-right">
                    <${RobotFace} id="om" main=${true} size=${74} state=${omState} label="OM" />
                    <span class="na-mono na-om-caption"
                        >${isReady ? "OM · WATCHDOG" : "OM · STANDBY"}</span
                    >
                </div>
            </section>

            ${!isReady && html`<${OfflineBanner} snapshot=${snapshot} canStart=${canStart} />`}
            ${
                !isReady &&
                html`<section class="na-grid-section" aria-label="App slots 12100 to 12109">
                    <div class="na-grid-toolbar">
                        <span class="na-mono na-grid-heading">SLOTS 12100–12109</span>
                    </div>
                    <div class="na-slots-compact-list">
                        ${slots.map(
                            (slot) =>
                                html`<${FreeSlotTile}
                                    key=${slot.port}
                                    slot=${slot}
                                    label="Unavailable"
                                />`,
                        )}
                    </div>
                </section>`
            }
            ${
                isReady &&
                html`<section class="na-grid-section" aria-label="App slots 12100 to 12109">
                    <div class="na-grid-toolbar">
                        <span class="na-mono na-grid-heading">SLOTS 12100–12109</span>
                        <div class="na-seg" role="group" aria-label="Filter slots">
                            <button
                                type="button"
                                class=${filter === "all" ? "is-active" : ""}
                                onClick=${() => setFilter("all")}
                            >
                                All (${slots.length})
                            </button>
                            <button
                                type="button"
                                class=${filter === "open" ? "is-active" : ""}
                                onClick=${() => setFilter("open")}
                            >
                                Open (${openCount})
                            </button>
                        </div>
                    </div>

                    <div class="na-slots-compact-list">
                        ${visibleSlots.map((slot) =>
                            slot.status === "open" || slot.registered
                                ? html`<div class="na-slots-open-wide">
                                      <${AppCard}
                                          key=${slot.port}
                                          slot=${slot}
                                          publicHost=${publicHost}
                                          restarting=${Boolean(restartingPorts[slot.port])}
                                          restartError=${restartErrors[slot.port] || ""}
                                          onRestart=${handleRestart}
                                      />
                                  </div>`
                                : html`<${FreeSlotTile} key=${slot.port} slot=${slot} />`,
                        )}
                    </div>
                </section>`
            }
        </div>`;
    }

    nadi.style("style.css");
    nadi.page({ id: "apps", title: "Apps", component: AppsPage });
    nadi.rail({ id: "apps", title: "Apps", iconPath: APPS_ICON, page: "apps" });
    nadi.launcher({
        id: "apps",
        label: "Apps",
        detail: "Computer app ports 12100–12109",
        iconPath: APPS_ICON,
        keywords: ["apps", "ports", "12100", "computer", "home"],
        page: "apps",
    });
}
