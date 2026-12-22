// A widget card's live part: the card's HTML artifact, run restricted (`RunFrame`'s widget mode) while it is in view.
// The server resolves and checks the artifact on every read (`cards/:id/widget/:source`); nothing here is cached.
import { h, type VNode } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { RunFrame } from "/sessions/transcript/run-frame.js";
import type { Nadi } from "../../../../types/nadi.d.ts";
import { IconButton } from "./blocks.js";
import type { RadarCard } from "./cards.ts";
import type { WidgetStateEntry } from "./widget-state.ts";

export type WidgetSurface = "chat" | "radar";
/**
 * `of` is the card's chat and artifact; `key` adds the version and `boot` (a Reload): the frame's identity, and only a
 * new one starts a new frame. `state` is what it saved, given once as it starts; `to` and `chat` name its chat.
 */
type Found = { artifactId: string; version: number; html: string; data: unknown; chat: string };
type Widget = Found & {
    of: string;
    key: string;
    boot: number;
    state: unknown;
    to: number;
    queue: MountSave;
};
type SlotProps = { card: RadarCard; nadi: Nadi; surface: WidgetSurface; strip: VNode };
type Failure = "missing" | "not-html" | "unavailable";

const FAILURES: Record<Failure, string> = {
    missing: "This widget's artifact is gone.",
    "not-html": "This widget's artifact is no longer HTML, so it does not run.",
    unavailable: "This widget is unavailable right now.",
};
const PHONE = "(max-width: 767px)";
/** Frames the Radar runs at once past those on the screen: four on a phone, ten on a wider screen. */
const CAP = { phone: 4, wide: 10 };
const RADAR_WIDGET_FIT: [number, number, number] = [240, 48, 6000];
/** Each card's widget's last height, so one back in view (or waiting) holds its place and the page does not move. */
const heightByCard = new Map<string, number>();

type Ref<T> = { current: T };
type Held = { ref: Ref<Element | null>; wide: Ref<boolean>; stop: () => void; resume: () => void };
/**
 * The Radar's running widgets, expanded ones included: past the cap, those furthest from the middle of the screen stop
 * (never an expanded one, nor one on the screen) and wait; a frame given back goes to the nearest waiting one.
 */
const running = new Set<Held>();
const waiting = new Set<Held>();

const distance = (el: Element | null) => {
    const box = el?.getBoundingClientRect();

    return box ? Math.abs(box.top + box.height / 2 - innerHeight / 2) : Infinity;
};

const nearest = (list: Held[]) =>
    list.sort((a, b) => distance(a.ref.current) - distance(b.ref.current));

/** Whether any of it is on the screen now. */
const onScreen = (el: Element | null) => {
    const box = el?.getBoundingClientRect();

    return box !== undefined && box.bottom > 0 && box.top < innerHeight && box.height > 0;
};

function claim(me: Held, cap: number) {
    const others = [...running].filter((each) => each !== me);
    const kept = others.filter((each) => each.wide.current || onScreen(each.ref.current));
    const stoppable = nearest(others.filter((each) => !kept.includes(each)));

    waiting.delete(me);
    running.add(me);

    for (const far of stoppable.slice(Math.max(0, cap - 1 - kept.length))) {
        running.delete(far);
        waiting.add(far);
        far.stop();
    }
}

function release(me: Held, cap: number) {
    running.delete(me);

    const next = running.size < cap ? nearest([...waiting])[0] : undefined;

    if (next !== undefined) {
        waiting.delete(next);
        next.resume();
    }
}

/** The box a widget scrolls in (the transcript, the Radar's list), so "near" counts from what is shown. */
function scroller(el: Element) {
    for (let at = el.parentElement; at; at = at.parentElement) {
        if (/auto|scroll/.test(getComputedStyle(at).overflowY)) {
            return at;
        }
    }

    return null;
}

type Note = "reset" | "conflict" | "unsaved";

const NOTE_WORDS: Record<Note, string> = {
    reset: "Widget updated — saved inputs reset",
    conflict: "Updated elsewhere ·",
    unsaved: "Could not save this widget's inputs.",
};

/** One mounted document's own save state: its observed revision, pending value, and conflict/error note sink. */
type MountSave = {
    cardId: string;
    nadi: Nadi;
    conversationId: number;
    artifactId: string;
    artifactVersion: number;
    rev: number;
    stale: boolean;
    detached: boolean;
    next?: { value: unknown };
    timer?: ReturnType<typeof setTimeout>;
    note: (note?: Note) => void;
};

/** Per-card transport serialization only: never shares observed revisions or queues across mounted copies. */
const cardChain = new Map<string, Promise<unknown>>();
const activeMounts = new Set<MountSave>();
const SAVE_PAUSE = 400;

function serialize(id: string, task: () => Promise<unknown>) {
    const prev = cardChain.get(id) ?? Promise.resolve();
    const run = prev.then(task, task);

    const done = () => {
        if (cardChain.get(id) === settled) {
            cardChain.delete(id);
        }
    };

    const settled = run.then(done, done);

    cardChain.set(id, settled);

    return run;
}

/** Send this mount's waiting value over the card's transport chain; a 409 stops its saves until Reload. */
function flushMount(mount: MountSave | undefined) {
    if (mount === undefined) {
        return;
    }

    clearTimeout(mount.timer);
    mount.timer = undefined;

    const next = mount.next;

    mount.next = undefined;

    if (next === undefined || mount.stale) {
        return;
    }

    void serialize(mount.cardId, () =>
        mount.stale
            ? Promise.resolve()
            : mount.nadi
                  .api<{ rev?: unknown }>(
                      `cards/${encodeURIComponent(mount.cardId)}/widget-state`,
                      {
                          value: next.value,
                          conversationId: mount.conversationId,
                          artifactId: mount.artifactId,
                          artifactVersion: mount.artifactVersion,
                          expectedRev: mount.rev,
                      },
                      { method: "PUT" },
                  )
                  .then(
                      (saved) => {
                          if (!Number.isSafeInteger(saved?.rev)) {
                              if (!mount.detached) {
                                  mount.note("unsaved");
                              }

                              return;
                          }

                          mount.rev = saved.rev as number;

                          if (!mount.detached) {
                              mount.note();
                          }
                      },
                      (error: { status?: number }) => {
                          mount.stale = error.status === 409;

                          if (!mount.detached) {
                              mount.note(mount.stale ? "conflict" : "unsaved");
                          }
                      },
                  ),
    );
}

/** A value this mounted page saved: kept after a short pause, the newest only. */
function saveMount(mount: MountSave, value: unknown) {
    if (!mount.stale && !mount.detached && JSON.stringify(value) !== undefined) {
        clearTimeout(mount.timer);
        mount.next = { value };
        mount.timer = setTimeout(() => flushMount(mount), SAVE_PAUSE);
    }
}

// A phone leaving the app saves what waits at once.
addEventListener("visibilitychange", () => {
    if (document.hidden) {
        for (const mount of activeMounts) {
            flushMount(mount);
        }
    }
});

const isRecord = (raw: unknown): raw is Record<string, unknown> =>
    typeof raw === "object" && raw !== null && !Array.isArray(raw);

const validFound = (raw: unknown): raw is Found =>
    isRecord(raw) &&
    typeof raw.artifactId === "string" &&
    raw.artifactId !== "" &&
    Number.isSafeInteger(raw.version) &&
    (raw.version as number) >= 1 &&
    typeof raw.html === "string" &&
    typeof raw.chat === "string";

/** Require an explicit `state: null` or valid state entry so empty/malformed 200 replies never boot empty. */
function parseState(raw: unknown) {
    if (!isRecord(raw) || !Object.hasOwn(raw, "state")) {
        return undefined;
    }

    if (raw.state === null) {
        const rev = raw.rev === undefined ? 0 : raw.rev;

        if (!Number.isSafeInteger(rev) || (rev as number) < 0) {
            return undefined;
        }

        return {
            state: null as WidgetStateEntry | null,
            rev: rev as number,
            reset: raw.reset === true,
        };
    }

    if (
        isRecord(raw.state) &&
        Number.isSafeInteger(raw.state.rev) &&
        (raw.state.rev as number) >= 1 &&
        Number.isSafeInteger(raw.state.artifactVersion) &&
        (raw.state.artifactVersion as number) >= 1 &&
        Object.hasOwn(raw.state, "value")
    ) {
        return {
            state: raw.state as unknown as WidgetStateEntry,
            rev: raw.state.rev as number,
            reset: false,
        };
    }

    return undefined;
}

const failureOf = (error: { status?: number; message?: string }): Failure =>
    error.status === 409
        ? "not-html"
        : error.status === 404 && error.message === "missing"
          ? "missing"
          : "unavailable";

/**
 * Whether a widget is within a screen of view (`near`, from the box it scrolls in), and whether it is on the screen
 * (`shown`). Leaving `near`, `onLeave` runs; coming on the screen, `onShow` does. Expanded (`wide`), it is fixed to the
 * screen and so out of its box: it stays as it was.
 */
function useInView(
    ref: Ref<HTMLDivElement | null>,
    wide: Ref<boolean>,
    onLeave: () => void,
    onShow: () => void,
) {
    const [near, setNear] = useState(false);

    useEffect(() => {
        const el = ref.current!;
        const root = scroller(el);
        const watch = new IntersectionObserver(
            ([entry]) => {
                if (!wide.current) {
                    if (!entry!.isIntersecting) {
                        onLeave();
                    }

                    setNear(entry!.isIntersecting);
                }
            },
            { root, rootMargin: "100% 0px" },
        );
        const shown = new IntersectionObserver(([entry]) => entry!.isIntersecting && onShow(), {
            root,
        });

        watch.observe(el);
        shown.observe(el);

        return () => {
            watch.disconnect();
            shown.disconnect();
        };
    }, []);

    return near;
}

/** Whether the Radar shows on a phone's width, following the screen as it turns or resizes. */
function usePhone(surface: WidgetSurface) {
    const [phone, setPhone] = useState(() => surface === "radar" && matchMedia(PHONE).matches);

    useEffect(() => {
        if (surface !== "radar") {
            return;
        }

        const query = matchMedia(PHONE);
        const onChange = () => setPhone(query.matches);

        query.addEventListener("change", onChange);

        return () => query.removeEventListener("change", onChange);
    }, []);

    return phone;
}

/** While it runs on the Radar, a widget holds one of the frames the screen allows (`claim`) and gives it back after. */
function useCap(on: boolean, cap: number | undefined, held: Held) {
    useEffect(() => {
        if (!on || cap === undefined) {
            return;
        }

        claim(held, cap);

        return () => release(held, cap);
    }, [on, cap]);
    useEffect(
        () => () => {
            waiting.delete(held);
        },
        [],
    );
}

/** A read that did not get through (the network, the server): a running widget keeps going as it was. */
const transient = (error: { status?: number }) => error.status === undefined || error.status >= 500;

type LoadArgs = {
    nadi: Nadi;
    cardId: string;
    source: number;
    boot: number;
    was: Widget | undefined;
    signal: AbortSignal;
    setNote: (note?: Note) => void;
};

const stateFits = (state: WidgetStateEntry | null, source: number, found: Found) =>
    state !== null &&
    state.conversationId === source &&
    state.artifactId === found.artifactId &&
    state.artifactVersion === found.version;

/** Read widget HTML + saved state after any in-flight save, returning either updated data or a fresh mount. */
async function loadWidget({ nadi, cardId, source, boot, was, signal, setNote }: LoadArgs) {
    const path = `cards/${encodeURIComponent(cardId)}`;
    const read = (route: string) => nadi.api<unknown>(route, undefined, { signal });

    flushMount(was?.queue);
    await Promise.resolve(cardChain.get(cardId));
    const [rawFound, rawState] = await Promise.all([
        read(`${path}/widget/${source}`),
        read(`${path}/widget-state`),
    ]);

    if (signal.aborted) {
        return undefined;
    }

    const parsed = parseState(rawState);

    if (!validFound(rawFound) || parsed === undefined) {
        throw new Error("unavailable");
    }

    const docOf = JSON.stringify([source, rawFound.artifactId]);

    if (was?.of === docOf && was.version === rawFound.version && was.boot === boot) {
        return { widget: { ...was, data: rawFound.data }, keepNote: true as const };
    }

    const fits = stateFits(parsed.state, source, rawFound);
    const queue: MountSave = {
        cardId,
        nadi,
        conversationId: source,
        artifactId: rawFound.artifactId,
        artifactVersion: rawFound.version,
        rev: parsed.rev,
        stale: false,
        detached: false,
        note: setNote,
    };

    return {
        widget: {
            ...rawFound,
            of: docOf,
            boot,
            key: `${docOf}@${rawFound.version}#${boot}`,
            state: fits ? parsed.state!.value : null,
            to: source,
            queue,
        },
        note: (parsed.reset || (parsed.state !== null && !fits) ? "reset" : undefined) as
            Note | undefined,
    };
}

/**
 * The card's widget and what it saved, read from the server each time it starts (after its last save) and when the
 * bot changes the card (never on Pin or Dismiss). The same chat, artifact and version keep the running page and only
 * take the new data; a stopped widget keeps no copy. `widget` is only ever the card's current artifact. What a page of
 * another version saved is not given to this one.
 */
function useWidget(nadi: Nadi, card: RadarCard, live: boolean) {
    const [widget, setWidget] = useState<Widget>();
    const [failure, setFailure] = useState<Failure>();
    const [note, setNote] = useState<Note>();
    const [attempt, setAttempt] = useState(0);
    const [boot, setBoot] = useState(0);
    const current = useRef(widget);
    const source = card.artifactRef?.conversationId;
    const artifact = card.artifactRef?.artifactId;
    const of = JSON.stringify([source, artifact]);

    useEffect(() => {
        setFailure(undefined);

        if (!live || source === undefined) {
            setWidget(undefined);

            return;
        }

        const stop = new AbortController();

        loadWidget({
            nadi,
            cardId: card.id,
            source,
            boot,
            was: current.current,
            signal: stop.signal,
            setNote,
        })
            .then((loaded) => {
                if (loaded === undefined) {
                    return;
                }

                if (!loaded.keepNote) {
                    setNote(loaded.note);
                }

                setWidget(loaded.widget);
            })
            .catch((error: { status?: number; message?: string }) => {
                if (!stop.signal.aborted) {
                    setWidget((was) => (transient(error) && was?.of === of ? was : undefined));
                    setFailure(failureOf(error));
                }
            });

        return () => stop.abort();
    }, [live, card.id, source, artifact, card.contentUpdatedAt ?? card.createdAt, attempt, boot]);

    const shown = live && widget?.of === of ? widget : undefined;

    current.current = widget;

    // Track this mounted document for visibilitychange and flush its own queue when stopped or replaced.
    useEffect(() => {
        if (!shown) {
            return;
        }

        const queue = shown.queue;

        activeMounts.add(queue);

        return () => {
            queue.detached = true;
            activeMounts.delete(queue);
            flushMount(queue);
        };
    }, [shown?.key]);

    return {
        widget: shown,
        failure,
        note: shown && note,
        retry: () => setAttempt((at) => at + 1),
        reload: () => setBoot((at) => at + 1),
    };
}

/** Escape closes an expanded widget first, and so never counts toward stopping the chat (`app.js`). */
function useEscape(active: boolean, close: () => void) {
    useEffect(() => {
        if (!active) {
            return;
        }

        const onKey = (event: KeyboardEvent) => {
            if (event.key === "Escape" && !event.defaultPrevented) {
                event.preventDefault();
                close();
            }
        };

        addEventListener("keydown", onKey, true);

        return () => removeEventListener("keydown", onKey, true);
    }, [active]);
}

const NOTES = { paused: "", loading: "Loading widget…", ...FAILURES };

type FaceProps = { card: RadarCard; state: keyof typeof NOTES; tall?: number; onRetry: () => void };

/**
 * A widget not running, holding its last height: waiting or loading (a quiet empty box), or failed (the card's title,
 * summary and what went wrong, with Retry).
 */
function WidgetFace({ card, state, tall, onRetry }: FaceProps) {
    const failed = Object.hasOwn(FAILURES, state);

    return (
        <div
            class="radar-widget-face muted small"
            role="status"
            style={tall ? `min-height:${tall}px` : undefined}
        >
            {failed && <strong class="radar-title">{card.title}</strong>}
            {failed && card.summary && <p class="radar-summary">{card.summary}</p>}
            <span>
                {NOTES[state]}{" "}
                {failed && (
                    <button type="button" class="text-action" onClick={onRetry}>
                        Retry
                    </button>
                )}
            </span>
        </div>
    );
}

/**
 * The widget card's one row: the card's controls (`strip`), a note when a refresh failed (it keeps running as it was),
 * and, while it runs, Expand (Close when expanded). Inside the widget's box, so Expand keeps it.
 */
type BarProps = {
    strip: VNode;
    running: boolean;
    wide: boolean;
    stale: boolean;
    note?: VNode | false;
    onToggle: () => void;
    onRetry: () => void;
};

const WidgetBar = ({ strip, running, wide, stale, note, onToggle, onRetry }: BarProps) => (
    <div class="radar-widget-bar">
        {strip}
        {stale && (
            <span class="muted small" role="status">
                Could not refresh this widget.{" "}
                <button type="button" class="text-action" onClick={onRetry}>
                    Retry
                </button>
            </span>
        )}
        {note}
        {running && (
            <IconButton
                glyph={wide ? "shrink" : "expand"}
                label={wide ? "Close" : "Expand"}
                kind="expand"
                onClick={(event) => {
                    // Focus out of the widget's page, so Escape reaches the app.
                    event.currentTarget.focus();
                    onToggle();
                }}
            />
        )}
    </div>
);

type Proposal = { key: string; to: number; chat: string; text: string };
type ProposalProps = { nadi: Nadi; proposal: Proposal; onClose: (inserted: boolean) => void };

/** A message the widget proposes, asked about outside its page: its chat, its exact words; inserted, never sent. */
const ProposalBar = ({ nadi, proposal, onClose }: ProposalProps) => (
    <div class="radar-widget-propose" role="group" aria-label="Message the widget proposes">
        <span class="muted small">
            For <strong>{proposal.chat}</strong>
        </span>
        <p class="radar-widget-proposal">{proposal.text}</p>
        <div class="radar-widget-propose-actions">
            <button
                type="button"
                class="button primary small"
                onClick={() => {
                    onClose(true);
                    nadi.prefillComposer(proposal.to, proposal.text);
                }}
            >
                Insert in chat
            </button>
            <button type="button" class="button small" onClick={() => onClose(false)}>
                Cancel
            </button>
        </div>
    </div>
);

const PROPOSAL_CHARS = 4000;

/** The running page's channel: what it saves goes to this mount's queue; a message it proposes waits for the owner. */
const bridge = (widget: Widget, onEscape: () => void, ask: (p: Proposal) => void) => ({
    data: widget.data,
    state: widget.state,
    onEscape,
    onState: (value: unknown) => saveMount(widget.queue, value),
    onAction: (text: unknown) =>
        typeof text === "string" &&
        text.trim() !== "" &&
        text.length <= PROPOSAL_CHARS &&
        ask({ key: widget.key, to: widget.to, chat: widget.chat, text }),
});

/** What became of the page's saves, quiet in the card's row; Reload starts it again from what was saved elsewhere. */
const SaveNote = ({ note, onReload }: { note: Note; onReload: () => void }) => (
    <span class="muted small" role="status" data-note={note}>
        {NOTE_WORDS[note]}{" "}
        {note === "conflict" && (
            <button type="button" class="text-action" onClick={onReload}>
                Reload
            </button>
        )}
    </span>
);

/** Keep an active confirmation stable until Insert/Cancel and drop it when the widget document changes. */
function useProposal(widgetKey: string | undefined) {
    const [proposal, setProposal] = useState<Proposal>();
    const ask = (next: Proposal) =>
        setProposal((current) => (current?.key === next.key ? current : next));

    useEffect(
        () => setProposal((current) => (current?.key === widgetKey ? current : undefined)),
        [widgetKey],
    );

    return {
        proposal: widgetKey !== undefined && proposal?.key === widgetKey ? proposal : undefined,
        ask,
        clear: () => setProposal(undefined),
    };
}

/**
 * A widget card's frame, under its row of controls. In a chat and on the Radar (phone or wide) it runs while within a
 * screen of view and stops past it; on the Radar, past the cap the furthest stop, never one on the screen. It starts
 * again at its last height. Only a new chat, artifact or version starts a new frame: Pin, Dismiss or new data keep the
 * running one. Expand covers the screen with the same frame.
 */
export function RadarWidgetSlot({ card, nadi, surface, strip }: SlotProps) {
    const ref = useRef<HTMLDivElement>(null);
    const wide = useRef(false);
    const phone = usePhone(surface);
    const [expanded, setExpanded] = useState(false);
    // Stopped for others: it runs again when given a frame back (`release`), or on the screen again.
    const [evicted, setEvicted] = useState(false);
    const [held] = useState<Held>(() => ({
        ref,
        wide,
        stop: () => setEvicted(true),
        resume: () => setEvicted(false),
    }));

    const afresh = () => {
        waiting.delete(held);
        setEvicted(false);
    };

    const near = useInView(ref, wide, afresh, afresh);
    const live = near && !evicted;
    const { widget, failure, note, retry, reload } = useWidget(nadi, card, live);
    const { proposal, ask, clear } = useProposal(widget?.key);
    const state = !live ? "paused" : widget ? "ready" : (failure ?? "loading");
    const close = () => setExpanded(false);
    const at = `${surface}:${card.id}`;

    wide.current = expanded && widget !== undefined;

    // The screen turned or resized: start over.
    useEffect(() => setEvicted(false), [phone]);
    useCap(live, surface === "radar" ? CAP[phone ? "phone" : "wide"] : undefined, held);
    useEscape(wide.current, close);

    return (
        <div
            ref={ref}
            class="radar-widget"
            data-part="radar-widget"
            data-state={state}
            data-expanded={String(wide.current)}
        >
            <WidgetBar
                key="bar"
                strip={strip}
                running={widget !== undefined}
                wide={wide.current}
                stale={failure !== undefined && widget !== undefined}
                note={note && <SaveNote note={note} onReload={reload} />}
                onToggle={() => setExpanded(!wide.current)}
                onRetry={retry}
            />
            {widget && proposal && (
                <ProposalBar
                    key="proposal"
                    nadi={nadi}
                    proposal={proposal}
                    onClose={(inserted) => {
                        clear();
                        setExpanded(expanded && !inserted);
                    }}
                />
            )}
            {widget ? (
                <RunFrame
                    key={widget.key}
                    source={widget.html}
                    title={card.title}
                    class="run-frame radar-widget-frame"
                    widget={bridge(widget, close, ask)}
                    fit={RADAR_WIDGET_FIT}
                    initialHeight={heightByCard.get(at)}
                    onHeight={(height) => !wide.current && heightByCard.set(at, height)}
                />
            ) : (
                <WidgetFace
                    key="face"
                    card={card}
                    state={state as keyof typeof NOTES}
                    tall={heightByCard.get(at)}
                    onRetry={retry}
                />
            )}
        </div>
    );
}
