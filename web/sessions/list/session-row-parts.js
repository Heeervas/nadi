// Shared session row primitives: monochrome SVG kind rail, status badges, cost tags, delegated row parts, ForkPill, and twigs.
import { useEffect, useRef, useState } from "preact/hooks";
import { html, Icon, timeAgo } from "../../shell/ui.js";
import { api, notify } from "../stream/store.js";
import { isSessionMoving, SessionActionBar } from "./session-actions.js";
import { paneRow } from "../panes/panes.js";
import { formatCost } from "./session-tree.js";
import {
    displaySessionTitle,
    sessionNamingPresentation,
    sessionTitleStatusClass,
    sessionVisualState,
    sheenDelayStyle,
    workingSheenClass,
} from "./session-kind.js";

/** Monochrome SVG icon tinted strictly by live state (accent=working, warn=waiting, err=failed, muted=idle). */
export function SessionKindMark({ session, mark, size = 14, part = "session-mark" }) {
    const pres = sessionNamingPresentation(session);
    const visual = sessionVisualState(mark);
    const idleManualClass = visual.state === "idle" && pres.titleClass ? ` ${pres.titleClass}` : "";
    const label = [pres.kind.label, pres.statusLabel, pres.effortLabel, mark?.label]
        .filter(Boolean)
        .join(" · ");

    return html`<span
        class=${`sk-mark is-${visual.state}${idleManualClass}`}
        data-part=${part}
        data-kind=${pres.kind.kind}
        data-state=${visual.state}
        data-manual-status=${pres.status !== "open" ? pres.status : undefined}
        role=${mark?.label ? "img" : undefined}
        aria-label=${mark?.label || undefined}
        aria-hidden=${mark?.label ? undefined : "true"}
        title=${label}
    >
        <${Icon} name=${pres.leftIcon} size=${size} stroke=${1.8} />
    </span>`;
}

/**
 * Quiet right-side naming cues: monochrome status SVG for non-chat rows (forks/routines/delegations keep their
 * left kind icon), plus Collector Foil diamond gem for Medium/Large effort (Small stays blank).
 */
export function SessionNamingCues({ session }) {
    const pres = sessionNamingPresentation(session);

    if (!pres.rightStatusIcon && !pres.effortCue) {
        return null;
    }

    return html`${
        pres.rightStatusIcon &&
        html`<span
            class=${`sk-manual-status is-${pres.status}`}
            data-part="manual-status"
            data-status=${pres.status}
            title=${`Status: ${pres.statusLabel}`}
            aria-label=${pres.statusLabel}
        >
            <${Icon} name=${pres.rightStatusIcon} size=${12} stroke=${1.9} />
        </span>`
    }${
        pres.effortCue &&
        html`<span
            class=${`sk-effort-gem is-${pres.effortCue}`}
            data-part="effort-gem"
            data-effort=${pres.effortCue}
            title=${`Effort: ${pres.effortLabel}`}
            aria-label=${`${pres.effortLabel} effort`}
        >
            <span class="sk-effort-gem-dot" aria-hidden="true"></span>
        </span>`
    }`;
}

/** Canonical semantic badge (`waiting`, `failed`, `result`, `readonly`, `muted`) shared across trees and boards. */
export function StatusBadge({ tone, label, title, part, className = "" }) {
    if (!label) {
        return null;
    }

    const classes = ["sk-badge", tone ? `is-${tone}` : "", className].filter(Boolean).join(" ");

    return html`<span class=${classes} data-part=${part} title=${title}>${label}</span>`;
}

/** Compact right-side semantic badge for approval or failed state (never paired with a colored left border). */
export function SessionStateBadge({ visual }) {
    if (!visual?.badge) {
        return null;
    }

    return html`<${StatusBadge}
        tone=${visual.state}
        label=${visual.badge}
        title=${visual.waiting ? "Waiting for approval" : "Run failed"}
    />`;
}

/** Tabular mono dollar cost (`$0.14`, optional `/$2.00` cap) shared across lineage rows and boards. */
export function CostTag({ amount, budget, suffix = "", className = "", part }) {
    const text = formatCost(amount);

    if (!text) {
        return null;
    }

    const cap = formatCost(budget);
    const over = Boolean(cap && amount >= budget);
    const classes = ["sk-cost", over ? "is-warn" : "", className].filter(Boolean).join(" ");
    const title = cap ? `${text} spent of ${cap}` : `${text} spent`;

    return html`<span class=${classes} data-part=${part} title=${title}>
        ${text}${cap ? `/${cap}` : ""}${suffix}
    </span>`;
}

/** In-flow icon action button (`--ib-row`) that stops propagation before invoking `onClick`. */
export function RowIconAction({
    icon,
    label,
    title,
    part,
    className = "",
    size = 13,
    stroke,
    expanded,
    disabled = false,
    onClick,
}) {
    const classes = ["icon-button", className].filter(Boolean).join(" ");

    return html`<button
        type="button"
        class=${classes}
        data-part=${part}
        aria-label=${label}
        aria-expanded=${expanded === undefined ? undefined : expanded ? "true" : "false"}
        title=${title ?? label}
        disabled=${disabled}
        onClick=${(event) => {
            event.stopPropagation();
            onClick?.(event);
        }}
    >
        <${Icon} name=${icon} size=${size} stroke=${stroke} />
    </button>`;
}

/** Canonical Stop action shared across lineage tree, running board, and subagents board. */
export function StopActionButton({
    label,
    title = "Stop",
    part,
    className = "",
    size = 13,
    text,
    onClick,
}) {
    if (text) {
        return html`<button
            type="button"
            class=${className || "button danger"}
            data-part=${part}
            aria-label=${label}
            title=${title}
            onClick=${(event) => {
                event.stopPropagation();
                onClick?.(event);
            }}
        >
            <${Icon} name="stop" size=${size} />
            <span>${text}</span>
        </button>`;
    }

    return html`<${RowIconAction}
        icon="stop"
        label=${label}
        title=${title}
        part=${part}
        className=${className}
        size=${size}
        onClick=${onClick}
    />`;
}

/** Quiet unboxed env + branch/folder line under a delegated or worktree node. */
export function LineageNodeContext({ ctx, sub }) {
    const showPlace = ctx.branch !== "" || (ctx.folder !== "" && !sub.includes(ctx.fullFolder));
    const showEnv = ctx.env !== null && !(sub.includes(ctx.env) && !ctx.branch && !showPlace);

    if (!showEnv && !showPlace) {
        return null;
    }

    const placeTitle = ctx.branch
        ? `${ctx.branch} (${ctx.fullFolder || "worktree"})`
        : ctx.fullFolder;

    return html`<span class="lineage-node-context" data-part="lineage-node-context">
        ${showEnv && html`<span class="lineage-ctx-env">${ctx.env}</span>`}
        ${showEnv && showPlace && html`<span aria-hidden="true">·</span>`}
        ${
            showPlace &&
            html`<span class="lineage-ctx-place mono" title=${placeTitle}>
                ${ctx.branch ? `⎇ ${ctx.branch}` : ctx.folder}
            </span>`
        }
    </span>`;
}

/** Inline 1-line quick reply composer posting to an existing conversation via `c/:id/submit`. */
export function LineageReplyBar({ node, title, onSent, onClose }) {
    const [text, setText] = useState("");
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState("");
    const inputRef = useRef(null);

    useEffect(() => {
        inputRef.current?.focus({ preventScroll: true });
    }, []);

    const submit = async (event) => {
        event.preventDefault();
        const trimmed = text.trim();

        if (!trimmed || busy) {
            return;
        }

        setBusy(true);
        setError("");

        try {
            await api(`c/${node.id}/submit`, {
                text: trimmed,
                requestId: `tree-${node.id}-${Date.now()}`,
            });
            setText("");
            notify("info", `Sent to ${title}.`);
            onSent?.();
            onClose();
        } catch (err) {
            setError(err?.message || "Could not send message.");
        } finally {
            setBusy(false);
        }
    };

    const onKeyDown = (event) => {
        if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            onClose();
        }
    };

    return html`<form
        class="lineage-reply-bar"
        data-part="lineage-reply-bar"
        onSubmit=${submit}
        onClick=${(event) => event.stopPropagation()}
    >
        <div class="lineage-reply-row">
            <input
                ref=${inputRef}
                type="text"
                class="lineage-reply-input"
                value=${text}
                disabled=${busy}
                placeholder=${`Message ${title}…`}
                aria-label=${`Message ${title}`}
                onInput=${(event) => setText(event.target.value)}
                onKeyDown=${onKeyDown}
            />
            <button
                type="submit"
                class="button primary small"
                disabled=${busy || text.trim() === ""}
            >
                ${busy ? "Sending…" : "Send"}
            </button>
            <${RowIconAction}
                icon="close"
                label="Close reply"
                className="lineage-action"
                onClick=${onClose}
            />
        </div>
        ${error && html`<div class="error lineage-inline-error" role="alert">${error}</div>`}
    </form>`;
}

function LineageDrawerFacts({ details }) {
    if (details.length === 0) {
        return null;
    }

    return html`<dl class="lineage-drawer-grid">
        ${details.map(
            (row) => html`<dt key=${`k-${row.key}`} class="lineage-drawer-key">${row.label}</dt>
                <dd key=${`v-${row.key}`} class=${`lineage-drawer-val ${row.mono ? "mono" : ""}`}>
                    ${row.value}
                </dd>`,
        )}
    </dl>`;
}

function LineageDrawerActions({
    actions,
    canOpen,
    isCurrent,
    busyAccept,
    onOpen,
    onReply,
    onAccept,
    onStop,
    onHide,
}) {
    const showOpen = canOpen && !isCurrent;

    if (
        !showOpen &&
        !actions.canReply &&
        !actions.canAccept &&
        !actions.canStop &&
        !actions.canHide
    ) {
        return null;
    }

    return html`<div class="lineage-drawer-actions">
        ${showOpen && html`<button type="button" class="button small" onClick=${onOpen}>Open</button>`}
        ${actions.canReply && html`<button type="button" class="button small" onClick=${onReply}>Reply</button>`}
        ${
            actions.canAccept &&
            html`<button
                type="button"
                class="button small"
                data-part="lineage-drawer-accept"
                disabled=${busyAccept}
                onClick=${onAccept}
            >
                ${busyAccept ? "Releasing…" : "Accept worktree"}
            </button>`
        }
        ${
            actions.canStop &&
            html`<${StopActionButton}
                className="button danger small"
                label="Stop"
                text="Stop"
                size=${12}
                onClick=${onStop}
            />`
        }
        ${actions.canHide && html`<button type="button" class="button small" onClick=${onHide}>Hide</button>`}
    </div>`;
}

/** On-demand expandable secondary details drawer (permissions, memory mode, worktree, model, actions). */
export function LineageNodeDrawer(props) {
    return html`<div
        class="lineage-drawer"
        data-part="lineage-drawer"
        onClick=${(event) => event.stopPropagation()}
    >
        <${LineageDrawerFacts} details=${props.details} />
        ${
            props.acceptError &&
            html`<div class="error lineage-inline-error" role="alert">${props.acceptError}</div>`
        }
        <${LineageDrawerActions} ...${props} />
    </div>`;
}

/** Contextual Stop control shared by quick, session, and bot_delegate tree rows. */
export function LineageStopControl({ node, actions, title, onStop }) {
    if (actions.canStopAgent) {
        return html`<${StopActionButton}
            className="lineage-action agent-stop"
            label=${`Stop ${node.agent.name}`}
            title="Stop"
            onClick=${onStop}
        />`;
    }

    if (actions.canStopTask || actions.canStopSession) {
        const task = actions.canStopTask;

        return html`<${StopActionButton}
            className="lineage-action"
            part="lineage-stop"
            label=${task ? `Stop task ${title}` : `Stop ${title}`}
            title=${task ? "Stop task" : "Stop"}
            onClick=${onStop}
        />`;
    }

    return null;
}

/** Compact in-flow Accept worktree button (hidden on mobile where the drawer hosts it). */
export function LineageAcceptButton({ canAccept, busyAccept, onAccept }) {
    if (!canAccept) {
        return null;
    }

    return html`<button
        type="button"
        class="button small lineage-accept"
        data-part="lineage-accept"
        title="Release worktree; branch stays read-only"
        disabled=${busyAccept}
        onClick=${(event) => {
            event.stopPropagation();
            onAccept();
        }}
    >
        ${busyAccept ? "Releasing…" : "Accept"}
    </button>`;
}

export function LineageResultBadge({ node, state }) {
    if (!node.reviewPending || state !== "idle") {
        return null;
    }

    return html`<${StatusBadge} tone="result" label="Result in chat" part="lineage-row-result" />`;
}

export function LineageResultDismiss({ node, title, steers, onDismissReview }) {
    const id = node.reviewDelegationId ?? node.delegationId;

    if (!node.reviewPending || !id || !steers || !onDismissReview) {
        return null;
    }

    return html`<${RowIconAction}
        icon="close"
        label=${`Dismiss result notice for ${title}`}
        title="Dismiss without opening"
        part="lineage-result-dismiss"
        className="lineage-action"
        onClick=${() => onDismissReview({ id, label: node.botName || title })}
    />`;
}

export function LineageResultStripBadge({ count }) {
    if (!count) {
        return null;
    }

    const label = `${count} ${count === 1 ? "result in chat" : "results in chat"}`;

    return html`<${StatusBadge} tone="result" label=${label} part="lineage-result-badge" />`;
}

export function LineageReviewToast({ toast, onUndo, onClose }) {
    if (!toast) {
        return null;
    }

    return html`<div class="lineage-review-toast" role="status" data-part="lineage-review-toast">
        <span>${toast.label} · dismissed</span>
        <span class="lineage-review-toast-actions">
            <button
                type="button"
                class="text-action"
                data-part="lineage-review-undo"
                onClick=${onUndo}
            >
                Undo
            </button>
            <button
                type="button"
                class="icon-button lineage-review-toast-close"
                aria-label="Close"
                onClick=${onClose}
            >
                <${Icon} name="close" size=${12} />
            </button>
        </span>
    </div>`;
}

export function LineageRowActions(props) {
    const { node, actions, title, steers, busyAccept, replyOpen, detailsOpen, hasDrawer } = props;
    const replyPriority = node.state === "waiting" ? "" : "lineage-action-desktop";

    return html`<span class="lineage-row-actions">
        <${LineageAcceptButton}
            canAccept=${actions.canAccept}
            busyAccept=${busyAccept}
            onAccept=${props.onAccept}
        />
        ${
            actions.canReply &&
            html`<${RowIconAction}
                icon="chat"
                label=${`Reply to ${title}`}
                title="Reply"
                part="lineage-reply"
                className=${`lineage-action lineage-action-quiet ${replyPriority} ${replyOpen ? "is-open" : ""}`}
                expanded=${replyOpen}
                onClick=${props.onReply}
            />`
        }
        <${LineageStopControl} node=${node} actions=${actions} title=${title} onStop=${props.onStop} />
        ${
            actions.canHide &&
            html`<${RowIconAction}
                icon="close"
                label=${`Hide ${node.agent.name}`}
                title="Hide for everyone"
                className="lineage-action agent-hide"
                onClick=${props.onHide}
            />`
        }
        <${LineageResultDismiss}
            node=${node}
            title=${title}
            steers=${steers}
            onDismissReview=${props.onDismissReview}
        />
        ${
            hasDrawer &&
            html`<${RowIconAction}
                icon="chevron"
                label=${`${detailsOpen ? "Hide" : "Show"} details for ${title}`}
                title="Details"
                part="lineage-details-toggle"
                className="lineage-action lineage-details-toggle"
                expanded=${detailsOpen}
                onClick=${props.onToggleDetails}
            />`
        }
    </span>`;
}

export function LineageGuides({ depth, continues, isLast }) {
    if (depth <= 0) {
        return null;
    }

    return html`<span class="lineage-guides" aria-hidden="true">
        ${continues.slice(1).map((on, index) =>
            on
                ? html`<span
                          key=${index}
                          class="lineage-trunk"
                          style=${`--at:${index}`}
                      ></span>`
                : null,
        )}
        ${!isLast && html`<span class="lineage-trunk" style=${`--at:${depth - 1}`}></span>`}
        <span
            class=${`lineage-elbow ${isLast ? "" : "is-tee"}`}
            style=${`--at:${depth - 1}`}
        ></span>
    </span>`;
}

export function LineageCompletedRow({ row, onToggle }) {
    const { parentKey, hiddenCount, expanded, depth, continues, isLast } = row;
    const label = expanded ? "Hide completed" : `+${hiddenCount} completed`;

    return html`<div
        class="lineage-row"
        role="listitem"
        style=${`--depth:${depth}`}
        data-part="lineage-completed-row"
    >
        <${LineageGuides} depth=${depth} continues=${continues} isLast=${isLast} />
        <button
            type="button"
            class="lineage-completed-toggle"
            data-part="lineage-completed-toggle"
            aria-expanded=${expanded ? "true" : "false"}
            onClick=${() => onToggle(parentKey)}
        >
            ${label}
        </button>
    </div>`;
}

/**
 * Stationary clickable fork pill (`fork icon + count`). Sits in its own dedicated grid column at the far right so
 * hover actions (`Pin`, `Archive`, `⋯`) NEVER overlap, cover, or shift it.
 */
export function ForkPill({ count, expanded, trouble, onToggle, sessionTitle }) {
    if (!count || count <= 0) {
        return null;
    }

    const plural = count === 1 ? "fork" : "forks";
    const statusText =
        trouble === "waiting"
            ? ", approval waiting"
            : trouble === "failed"
              ? ", failed"
              : trouble === "working"
                ? ", working"
                : "";
    const label = `${expanded ? "Hide" : "Show"} ${count} ${plural} of ${sessionTitle}${statusText}`;

    return html`<button
        type="button"
        class=${`sk-fork-pill ${expanded ? "is-open" : ""} ${trouble ? `is-${trouble}` : ""}`}
        data-part="fork-pill"
        aria-expanded=${expanded ? "true" : "false"}
        aria-label=${label}
        title=${label}
        onClick=${(event) => {
            event.stopPropagation();
            onToggle();
        }}
    >
        <${Icon} name="fork" size=${11} stroke=${2} />
        <span class="sk-fork-count">${count}</span>
    </button>`;
}

/**
 * Clean 1-line nested fork twigs drawn directly below an expanded parent row with full row actions & long-press support.
 * With `childrenOf` (`groupDirectForks`' `nested`), a twig's own forks follow it one level in, at any depth.
 */
export function ForkTwigs(props) {
    const {
        forks,
        currentId,
        markOf,
        steers = true,
        onOpen,
        onPointerDown,
        childrenOf,
        metaOf,
        ariaLabel = "Forks",
    } = props;
    const { actionsOf, actionBarPropsOf } = props;

    if (!forks || forks.length === 0) {
        return null;
    }

    return html`<ul class="sk-fork-twigs" data-part="fork-twigs" aria-label=${ariaLabel}>
        ${forks.map((fork) => {
            const mark = markOf(fork);
            const visual = sessionVisualState(mark, { steers });
            const title = displaySessionTitle(fork);
            const meta = metaOf ? metaOf(fork) : null;
            const current = fork.id === currentId;
            const at = fork.updatedAt ? new Date(fork.updatedAt) : null;
            const moving = isSessionMoving(fork.id);
            const barProps = actionBarPropsOf ? actionBarPropsOf(fork) : null;
            const rowActions = barProps ? null : actionsOf ? actionsOf(fork).filter(Boolean) : [];
            const hasActions = Boolean(
                barProps
                    ? (barProps.actions?.filter(Boolean).length ?? 0) > 0 ||
                          (barProps.menuActions?.filter(Boolean).length ?? 0) > 0
                    : rowActions.length > 0,
            );
            const kids = childrenOf?.(fork) ?? [];

            return html`<li
                key=${fork.id}
                class=${`sk-fork-twig-item ${moving ? "moving" : ""} ${barProps?.menuOpen ? "menu-open" : ""} ${hasActions ? "" : "no-acts"}`}
                data-session-id=${fork.id}
                ...${paneRow(fork).drag}
            >
                <button
                    type="button"
                    class=${`sk-fork-twig ${current ? "active" : ""} ${workingSheenClass(fork, visual.working)} ${visual.unread ? "is-unread" : ""}`}
                    data-part="fork-twig"
                    data-session-id=${fork.id}
                    data-state=${visual.state}
                    style=${visual.working ? sheenDelayStyle(fork.id) : undefined}
                    aria-current=${current ? "page" : undefined}
                    title=${meta ? `${fork.title ?? title} (${meta})` : (fork.title ?? title)}
                    onPointerDown=${onPointerDown ? (event) => onPointerDown(event, fork.id) : undefined}
                    onClick=${(event) => onOpen(fork.id, event)}
                >
                    <${SessionKindMark} session=${fork} mark=${mark} size=${13} part="fork-twig-mark" />
                    <span class=${`sk-twig-title ${sessionTitleStatusClass(fork)}`}>${title}</span>
                    ${meta && html`<span class="sk-twig-meta">${meta}</span>`}
                    <${SessionNamingCues} session=${fork} />
                    <${SessionStateBadge} visual=${visual} />
                    ${
                        !visual.badge &&
                        at &&
                        html`<time class="sk-twig-time" datetime=${at.toISOString()} title=${at.toLocaleString()}>
                            ${timeAgo(fork.updatedAt)}
                        </time>`
                    }
                </button>
                ${
                    hasActions &&
                    html`<${SessionActionBar}
                        session=${fork}
                        ...${
                            barProps
                                ? {
                                      ...barProps,
                                      className: `sk-twig-actions ${barProps.className ?? ""}`,
                                      iconSize: 13,
                                  }
                                : {
                                      actions: rowActions,
                                      className: "sk-twig-actions",
                                      buttonClass: "icon-button",
                                      iconSize: 12,
                                      activeClass: "on",
                                  }
                        }
                    />`
                }
            </li>${
                kids.length > 0 &&
                html`<li key=${`branch-${fork.id}`} class="sk-fork-twig-branch">
                    <${ForkTwigs} ...${props} forks=${kids} />
                </li>`
            }`;
        })}
    </ul>`;
}
