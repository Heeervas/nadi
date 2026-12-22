// Dictation into a message box using MediaRecorder and the owner's configured transcription service
// (POST /api/x/nadi-transcription/transcribe). Audio stays in memory only, rotates cleanly past the 1 MB JSON route
// cap so recordings have no 3:45 limit, and never uses browser/Google speech recognition.
import { useEffect, useRef, useState } from "preact/hooks";
import { api, notify, openSettings, store } from "../stream/store.js";
import { html, Icon, Spinner } from "../../shell/ui.js";

export const TRANSCRIPTION_MODELS = [
    "cohere-transcribe-2.0-nano",
    "parakeet-tdt-0.6b-v3",
    "whisper-large-v3-turbo",
];

const MIME_CANDIDATES = ["audio/webm;codecs=opus", "audio/mp4"];
const RECORDING_BITRATE = 24_000;
const TIMESLICE_MS = 1_000;
// Keep each JSON POST safely under the 1 MB route cap after base64 overhead (~620 KB -> ~827 KB base64).
const SEGMENT_BYTE_LIMIT = 620 * 1024;
// If a browser withholds timeslice chunks until stop(), rotate by time so a single clip stays under 1 MB.
const SEGMENT_NO_SLICE_MS = 35_000;
// Upper memory safety ceiling across segments (~4.4 h at 24 kbps Opus).
const MAX_RECORDING_BYTES = 48 * 1024 * 1024;
const MIN_CLIP_BYTES = 1024;
const MIN_CLIP_MS = 500;

const MIC_ERRORS = {
    NotAllowedError: "The microphone is blocked. Allow it for this site in the browser's settings.",
    PermissionDeniedError:
        "The microphone is blocked. Allow it for this site in the browser's settings.",
    NotFoundError: "No microphone found.",
    DevicesNotFoundError: "No microphone found.",
};

/** Whether the owner can record here: secure page, MediaRecorder + mic APIs, and owner transcription config. */
export const voiceAvailable = () =>
    globalThis.isSecureContext !== false &&
    Boolean(navigator.mediaDevices?.getUserMedia) &&
    typeof globalThis.MediaRecorder === "function" &&
    Boolean(store.state.server?.transcription);

function pickMime() {
    const Recorder = globalThis.MediaRecorder;

    if (typeof Recorder !== "function") {
        return "";
    }

    if (typeof Recorder.isTypeSupported !== "function") {
        return MIME_CANDIDATES[0];
    }

    return MIME_CANDIDATES.find((mime) => Recorder.isTypeSupported(mime)) ?? "";
}

/** Words heard, put between what the box has before and after them, with a space where words would touch. */
export function join(before, words, after) {
    if (words === "") {
        return { value: before + after, at: before.length };
    }

    const start = /\S$/.test(before) ? " " : "";
    const end = /^[^\s.,;:!?)]/.test(after) ? " " : "";
    const capital = before.trim() === "" || /[.!?]\s*$/.test(before);
    const said = capital ? words[0].toUpperCase() + words.slice(1) : words;
    const head = before + start + said;

    return { value: head + end + after, at: head.length };
}

function formatDuration(ms) {
    const total = Math.max(0, Math.floor(ms / 1000));
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const seconds = total % 60;
    const pad = (value) => String(value).padStart(2, "0");

    return hours > 0
        ? `${hours}:${pad(minutes)}:${pad(seconds)}`
        : `${pad(minutes)}:${pad(seconds)}`;
}

function readBase64(blob) {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();

        reader.onload = () => {
            const result = String(reader.result ?? "");
            const comma = result.indexOf(",");

            resolve(comma >= 0 ? result.slice(comma + 1) : result);
        };

        reader.onerror = () => reject(reader.error ?? new Error("Could not read the recording."));
        reader.readAsDataURL(blob);
    });
}

/** Module-level dictation job: survives conversation switches until delivered to its origin draft. */
const job = {
    state: "idle",
    starting: false,
    startCancelled: false,
    intent: "insert",
    draftAtSend: null,
    prefillAtSend: 0,
    origin: null,
    owner: null,
    draftFallback: null,
    stream: null,
    recorder: null,
    mime: "",
    startedAt: 0,
    elapsedMs: 0,
    tickTimer: null,
    segments: [],
    chunks: [],
    chunkBytes: 0,
    segmentStartedAt: 0,
    totalBytes: 0,
    rotating: false,
    stopping: false,
    limitNotice: false,
    abort: null,
    segmentIndex: 0,
    error: null,
    failedModel: null,
};

const listeners = new Set();
const boxes = [];
let globalListenersAttached = false;

function emit() {
    for (const listener of listeners) {
        listener();
    }
}

function stopTick() {
    if (job.tickTimer !== null) {
        clearInterval(job.tickTimer);
        job.tickTimer = null;
    }
}

function releaseStream() {
    stopTick();

    if (job.recorder) {
        job.recorder.ondataavailable = null;
        job.recorder.onstop = null;
        job.recorder.onerror = null;
        job.recorder = null;
    }

    if (job.stream) {
        for (const track of job.stream.getTracks()) {
            track.onended = null;
            track.stop();
        }

        job.stream = null;
    }
}

function resetJob() {
    job.abort?.abort();
    job.abort = null;
    releaseStream();
    job.state = "idle";
    job.starting = false;
    job.startCancelled = false;
    job.intent = "insert";
    job.draftAtSend = null;
    job.prefillAtSend = 0;
    job.origin = null;
    job.owner = null;
    job.draftFallback = null;
    job.mime = "";
    job.startedAt = 0;
    job.elapsedMs = 0;
    job.segments = [];
    job.chunks = [];
    job.chunkBytes = 0;
    job.segmentStartedAt = 0;
    job.totalBytes = 0;
    job.rotating = false;
    job.stopping = false;
    job.limitNotice = false;
    job.segmentIndex = 0;
    job.error = null;
    job.failedModel = null;
    emit();
}

function pushCurrentSegment(mimeOverride) {
    const type = mimeOverride || job.mime || "audio/webm";
    const blob = new Blob(job.chunks, { type });

    if (blob.size > 0) {
        job.segments.push({
            blob,
            mime: blob.type || type,
            status: "pending",
            text: "",
        });
    }

    job.chunks = [];
    job.chunkBytes = 0;
    job.segmentStartedAt = Date.now();
}

const boxOrigin = (entry) => entry.conversationId ?? entry.draftId ?? null;
const shown = (entry) => entry.box.current?.isConnected === true;

function findOriginBox(origin, owner) {
    return boxes.findLast((each) => {
        if (!shown(each)) {
            return false;
        }

        if (typeof origin === "string") {
            return each.draftId === origin;
        }

        return origin === null ? each === owner : each.conversationId === origin;
    });
}

function ownsJob(entry) {
    return (
        entry &&
        job.owner &&
        boxOrigin(entry) === job.origin &&
        (entry === job.owner ||
            (!shown(job.owner) && findOriginBox(job.origin, job.owner) === entry))
    );
}

function canUseOrigin(entry, origin, owner) {
    if (entry !== owner || boxOrigin(entry) !== origin) {
        return false;
    }

    return (
        entry.room === origin ||
        typeof origin === "string" ||
        origin === null ||
        store.state.conversationId === undefined ||
        store.state.conversationId === origin
    );
}

/** Downgrade any pending voice auto-send for `origin` to insert-only (e.g. when a prefill updates its draft). */
export function cancelVoiceAutoSend(origin) {
    if (job.origin === origin && job.intent === "send") {
        job.intent = "insert";
    }
}

function captureSendSnapshot(intent) {
    job.intent = intent;
    job.draftAtSend = intent === "send" ? (job.owner?.box.current?.value ?? "") : null;
    job.prefillAtSend = store.state?.composerPrefill?.n ?? 0;
}

function canAutoSend({
    live,
    origin,
    owner,
    value,
    originalTrimmed,
    intent,
    draftAtSend,
    prefillAtSend,
}) {
    const prefill = store.state?.composerPrefill;
    const prefilled = prefill?.id === origin && (prefill.n ?? 0) !== prefillAtSend;

    return (
        intent === "send" &&
        !prefilled &&
        value === draftAtSend &&
        canUseOrigin(live, origin, owner) &&
        !originalTrimmed.startsWith("/") &&
        !originalTrimmed.startsWith("!")
    );
}

function deliverTranscript({
    origin,
    intent,
    owner,
    transcript,
    limitNotice,
    draftFallback,
    draftAtSend,
    prefillAtSend,
}) {
    if (limitNotice) {
        notify("info", "Stopped at the length limit; tap the mic to continue.");
    }

    if (transcript === "") {
        notify("info", "Nothing heard.");

        return;
    }

    const live = findOriginBox(origin, owner);

    if (live?.box.current) {
        const element = live.box.current;
        const value = element.value ?? "";
        const originalTrimmed = value.trimStart();
        const focused = document.activeElement === element && live === owner;
        const start = focused ? (element.selectionStart ?? value.length) : value.length;
        const end = focused ? (element.selectionEnd ?? start) : start;
        const { value: joined, at } = join(value.slice(0, start), transcript, value.slice(end));

        element.value = joined;

        if (focused && typeof element.setSelectionRange === "function") {
            element.setSelectionRange(at, at);
        }

        live.onText(joined, at);

        if (
            canAutoSend({
                live,
                origin,
                owner,
                value,
                originalTrimmed,
                intent,
                draftAtSend,
                prefillAtSend,
            })
        ) {
            live.onSend?.(joined);
        }

        return;
    }

    if (draftFallback && origin !== null) {
        draftFallback(origin, transcript);
        notify("info", "Transcript added to draft.");

        return;
    }

    owner?.onText?.(transcript, transcript.length);
}

async function runTranscription(modelOverride) {
    const abort = new AbortController();

    job.abort = abort;
    job.state = "transcribing";
    job.error = null;
    emit();

    const defaultModel = store.state.server?.transcription?.model ?? TRANSCRIPTION_MODELS[0];
    const requestedModel = modelOverride ?? defaultModel;

    try {
        for (let index = 0; index < job.segments.length; index++) {
            const segment = job.segments[index];

            if (segment.status === "done") {
                continue;
            }

            job.segmentIndex = index;
            emit();

            const audio = await readBase64(segment.blob);

            if (abort.signal.aborted) {
                return;
            }

            const result = await api(
                "x/nadi-transcription/transcribe",
                {
                    audio,
                    mime: segment.mime,
                    ...(modelOverride ? { model: modelOverride } : {}),
                },
                { signal: abort.signal },
            );

            if (abort.signal.aborted) {
                return;
            }

            const text = typeof result?.text === "string" ? result.text.trim() : "";

            segment.status = "done";
            segment.text = text;
        }

        const origin = job.origin;
        const intent = job.intent;
        const owner = job.owner;
        const draftFallback = job.draftFallback;
        const limitNotice = job.limitNotice;
        const draftAtSend = job.draftAtSend;
        const prefillAtSend = job.prefillAtSend;
        const transcript = job.segments
            .map((segment) => segment.text.trim())
            .filter(Boolean)
            .join(" ");

        resetJob();
        deliverTranscript({
            origin,
            intent,
            owner,
            transcript,
            limitNotice,
            draftFallback,
            draftAtSend,
            prefillAtSend,
        });
    } catch (error) {
        if (abort.signal.aborted) {
            return;
        }

        job.abort = null;
        job.state = "failed";
        job.intent = "insert";
        job.error = error?.message ?? String(error);
        job.failedModel = requestedModel;
        emit();
    }
}

function beginTranscription() {
    const totalDurationMs = Math.max(job.elapsedMs, Date.now() - job.startedAt);
    const totalBytes = job.segments.reduce((sum, segment) => sum + segment.blob.size, 0);

    if (
        job.segments.length === 0 ||
        (job.segments.length === 1 &&
            (totalDurationMs < MIN_CLIP_MS || totalBytes < MIN_CLIP_BYTES))
    ) {
        resetJob();
        notify("info", "Nothing heard.");

        return;
    }

    void runTranscription();
}

function createSegmentRecorder() {
    if (!job.stream) {
        return;
    }

    const Recorder = globalThis.MediaRecorder;
    const options = { audioBitsPerSecond: RECORDING_BITRATE };

    if (job.mime) {
        options.mimeType = job.mime;
    }

    let recorder;

    try {
        recorder = new Recorder(job.stream, options);
    } catch {
        recorder = new Recorder(job.stream);
    }

    job.recorder = recorder;
    job.chunks = [];
    job.chunkBytes = 0;
    job.segmentStartedAt = Date.now();

    recorder.ondataavailable = (event) => {
        const chunk = event?.data;

        if (!chunk || chunk.size === 0) {
            return;
        }

        job.chunks.push(chunk);
        job.chunkBytes += chunk.size;
        job.totalBytes += chunk.size;

        if (job.state === "recording" && !job.rotating && !job.stopping) {
            if (job.totalBytes >= MAX_RECORDING_BYTES) {
                job.limitNotice = true;
                stopRecording("insert");
            } else if (job.chunkBytes >= SEGMENT_BYTE_LIMIT) {
                rotateRecorder();
            }
        }
    };

    recorder.onerror = () => {
        if (job.state !== "recording") {
            return;
        }

        job.intent = "insert";
        job.stopping = true;
        stopTick();

        if (recorder.state !== "inactive") {
            try {
                recorder.stop();

                return;
            } catch {
                // Fall through to finalize if stop() fails after an error.
            }
        }

        setTimeout(() => {
            if (job.recorder === recorder && job.state === "recording") {
                pushCurrentSegment(recorder.mimeType);
                releaseStream();
                beginTranscription();
            }
        }, 200);
    };

    recorder.onstop = () => {
        if (job.recorder !== recorder) {
            return;
        }

        pushCurrentSegment(recorder.mimeType);

        if (job.rotating) {
            job.rotating = false;

            if (job.stopping) {
                releaseStream();
                beginTranscription();

                return;
            }

            if (job.totalBytes >= MAX_RECORDING_BYTES) {
                job.limitNotice = true;
                job.intent = "insert";
                releaseStream();
                beginTranscription();

                return;
            }

            try {
                createSegmentRecorder();
                emit();
            } catch {
                releaseStream();
                beginTranscription();
            }

            return;
        }

        if (job.state === "recording") {
            releaseStream();
            beginTranscription();
        }
    };

    recorder.start(TIMESLICE_MS);
}

function rotateRecorder() {
    if (job.state !== "recording" || job.rotating || job.stopping || !job.recorder) {
        return;
    }

    job.rotating = true;

    try {
        if (job.recorder.state !== "inactive") {
            job.recorder.stop();
        } else {
            job.recorder.onstop?.();
        }
    } catch {
        job.rotating = false;
        releaseStream();
        beginTranscription();
    }
}

function stopRecording(intent = "insert") {
    if (job.starting) {
        job.startCancelled = true;

        return;
    }

    if (job.state !== "recording" || job.stopping) {
        return;
    }

    captureSendSnapshot(intent);
    job.stopping = true;
    stopTick();
    emit();

    if (job.rotating) {
        return;
    }

    const recorder = job.recorder;

    if (!recorder || recorder.state === "inactive") {
        pushCurrentSegment(recorder?.mimeType);
        releaseStream();
        beginTranscription();

        return;
    }

    try {
        recorder.stop();
    } catch {
        pushCurrentSegment(recorder.mimeType);
        releaseStream();
        beginTranscription();
    }
}

function cancelJob() {
    if (job.starting) {
        job.startCancelled = true;

        return;
    }

    if (job.state === "idle") {
        return;
    }

    resetJob();
}

function captureOrigin(targetBox) {
    job.origin = boxOrigin(targetBox);
    job.owner = targetBox;
    job.draftFallback = targetBox.onDraft;
}

async function startRecording(targetBox) {
    if (job.starting || job.state === "recording" || job.state === "transcribing") {
        return;
    }

    if (job.state === "failed") {
        notify("info", "Retry or discard the kept recording first.");

        return;
    }

    const config = store.state.server?.transcription;

    if (!config) {
        return;
    }

    if (!config.baseUrl) {
        notify("info", "Transcription is off. Set it in Settings → Models → Voice.");
        openSettings("transcription");

        return;
    }

    if (!voiceAvailable()) {
        notify("error", "Recording is not available in this browser.");

        return;
    }

    job.starting = true;
    job.startCancelled = false;
    captureOrigin(targetBox);

    let stream;

    try {
        stream = await navigator.mediaDevices.getUserMedia({
            audio: {
                channelCount: 1,
                echoCancellation: true,
                noiseSuppression: true,
            },
        });
    } catch (error) {
        job.starting = false;
        job.startCancelled = false;
        job.origin = null;
        job.owner = null;
        notify(
            "error",
            MIC_ERRORS[error?.name] ?? `Could not start recording: ${error?.message ?? error}`,
        );

        return;
    }

    const stillMounted = targetBox.box.current?.isConnected === true;
    const stillSameConversation = canUseOrigin(targetBox, job.origin, job.owner);

    if (job.startCancelled || !stillMounted || !stillSameConversation || document.hidden) {
        for (const track of stream.getTracks()) {
            track.stop();
        }

        resetJob();

        return;
    }

    job.starting = false;
    job.stream = stream;
    job.mime = pickMime();
    job.state = "recording";
    job.intent = "insert";
    job.startedAt = Date.now();
    job.elapsedMs = 0;
    job.segments = [];
    job.totalBytes = 0;
    job.rotating = false;
    job.stopping = false;
    job.limitNotice = false;

    for (const track of stream.getTracks()) {
        track.onended = () => {
            if (job.state === "recording" && !job.stopping) {
                stopRecording("insert");
            }
        };
    }

    job.tickTimer = setInterval(() => {
        if (job.state !== "recording") {
            return;
        }

        job.elapsedMs = Date.now() - job.startedAt;

        if (
            !job.rotating &&
            !job.stopping &&
            job.chunks.length === 0 &&
            Date.now() - job.segmentStartedAt >= SEGMENT_NO_SLICE_MS
        ) {
            rotateRecorder();
        }

        emit();
    }, 500);

    try {
        createSegmentRecorder();
        emit();
    } catch (error) {
        resetJob();
        notify("error", `Could not start recording: ${error?.message ?? error}`);
    }
}

function attachGlobalListeners() {
    if (globalListenersAttached) {
        return;
    }

    globalListenersAttached = true;

    document.addEventListener("visibilitychange", () => {
        if (document.hidden && job.state === "recording") {
            stopRecording("insert");
        }
    });

    document.addEventListener("keydown", (event) => {
        if (
            event.key === "Escape" &&
            !event.defaultPrevented &&
            !event.isComposing &&
            event.keyCode !== 229 &&
            !store.state.sheet &&
            !store.state.launcher &&
            !store.state.settings &&
            !store.state.drawer &&
            (job.state === "recording" || job.state === "transcribing" || job.starting) &&
            ownsJob(shortcutBox(event.target, true))
        ) {
            event.preventDefault();
            cancelJob();
        }
    });
}

function shortcutBox(element, includePane = false) {
    const scope = element?.closest?.(
        includePane ? ".composer-wrap, .session-pane" : ".composer-wrap",
    );
    const focused = boxes.findLast(
        (entry) =>
            shown(entry) && (entry.box.current === element || scope?.contains(entry.box.current)),
    );

    // Escape in a watched pane without a composer must not fall through to the active chat.
    if (focused || (includePane && element?.closest?.("[data-room]"))) {
        return focused;
    }

    // Inside a dialog (a Scratch sheet): its own box, never the chat behind it.
    const dialog = element?.closest?.('[role="dialog"]');

    if (dialog) {
        return boxes.findLast((entry) => shown(entry) && dialog.contains(entry.box.current));
    }

    return boxes.findLast((entry) => entry.room === undefined && shown(entry));
}

function toggleBox(target) {
    if (job.state === "recording") {
        if (ownsJob(target)) {
            stopRecording("insert");
        }
    } else {
        void startRecording(target);
    }
}

/** Alt+V uses the focused composer, or the active chat if no composer has focus. */
export function toggleDictation() {
    if (job.starting || job.state === "transcribing" || job.state === "failed") {
        return true;
    }

    const target = shortcutBox(document.activeElement);

    if (!target || (job.state === "idle" && !voiceAvailable())) {
        return false;
    }

    toggleBox(target);

    return true;
}

function updateDictationEntry(entry, box, onText, options) {
    entry.box = box;
    entry.conversationId = options.conversationId ?? null;
    entry.room = options.room;
    entry.draftId = options.draftId ?? null;
    entry.onText = onText;
    entry.onDraft = options.onDraft ?? null;
    entry.onSend = options.onSend ?? null;
}

/**
 * Dictation into a textarea (`box`, a ref). Preserves `{ listening, toggle, stop }` for existing callers while
 * exposing full state (`state`, `elapsedMs`, `segmentCount`, `segmentIndex`, `error`, `failedModel`, `send`, `cancel`,
 * `retry`, `discard`, `leave`).
 */
export function useDictation(box, onText, options = {}) {
    const [, setTick] = useState(0);
    const entry = useRef({});

    updateDictationEntry(entry.current, box, onText, options);

    useEffect(() => {
        attachGlobalListeners();
        const listener = () => setTick((count) => count + 1);
        const currentEntry = entry.current;

        listeners.add(listener);
        boxes.push(currentEntry);

        return () => {
            listeners.delete(listener);
            const index = boxes.indexOf(currentEntry);

            if (index >= 0) {
                boxes.splice(index, 1);
            }

            if (job.owner === currentEntry) {
                if (job.starting) {
                    job.startCancelled = true;
                } else if (job.state === "recording" || job.state === "transcribing") {
                    job.intent = "insert";

                    if (job.state === "recording") {
                        stopRecording("insert");
                    }
                }
            }
        };
    }, []);

    const owned = ownsJob(entry.current);
    const state = owned ? job.state : "idle";

    const here =
        (action) =>
        (...args) => {
            if (ownsJob(entry.current)) {
                action(...args);
            }
        };

    return {
        listening: state === "recording",
        state,
        elapsedMs: owned ? job.elapsedMs : 0,
        segmentIndex: owned ? job.segmentIndex : 0,
        segmentCount: owned ? job.segments.length + Number(state === "recording") : 0,
        error: owned ? job.error : null,
        failedModel: owned ? job.failedModel : null,
        toggle: () => toggleBox(entry.current),
        stop: here((drop = false) => {
            if (drop) {
                cancelJob();
            } else {
                stopRecording("insert");
            }
        }),
        send: here(() => stopRecording("send")),
        cancel: here(cancelJob),
        leave(previousConversationId) {
            if (job.owner !== entry.current || job.origin !== previousConversationId) {
                return;
            }

            job.intent = "insert";

            if (job.starting) {
                job.startCancelled = true;
            } else if (job.state === "recording") {
                stopRecording("insert");
            }
        },
        retry: here((modelOverride) => {
            if (job.state === "failed") {
                job.intent = "insert";
                void runTranscription(modelOverride);
            }
        }),
        discard: here(() => {
            if (job.state === "failed") {
                resetJob();
            }
        }),
    };
}

/** The inline strip above the message box while recording, transcribing, or holding a failed clip. */
export function VoiceStrip({ dictation }) {
    const {
        state,
        elapsedMs,
        segmentIndex,
        segmentCount,
        error,
        failedModel,
        cancel,
        retry,
        discard,
    } = dictation;

    if (state === "idle") {
        return null;
    }

    if (state === "recording") {
        return html`<div class="voice-strip voice-recording" data-part="voice-strip">
            <span class="voice-dot" aria-hidden="true"></span>
            <span class="voice-label">Recording</span>
            <span class="voice-timer">${formatDuration(elapsedMs)}</span>
            ${segmentCount > 1 && html`<span class="muted small voice-part">Part ${segmentCount}</span>`}
        </div>`;
    }

    if (state === "transcribing") {
        return html`<div class="voice-strip transcribing" data-part="voice-strip" role="status">
            <${Spinner} />
            <span class="voice-label">
                ${
                    segmentCount > 1
                        ? `Transcribing ${segmentIndex + 1}/${segmentCount}…`
                        : "Transcribing…"
                }
            </span>
            <span class="grow"></span>
            <button
                type="button"
                class="button small"
                onMouseDown=${(event) => event.preventDefault()}
                onClick=${cancel}
            >
                Cancel
            </button>
        </div>`;
    }

    return html`<div class="voice-strip failed" data-part="voice-strip" role="alert">
        <div class="error-box voice-error">
            <div class="voice-error-text">${error || "Transcription failed."}</div>
            <div class="voice-actions">
                <button type="button" class="button small primary" onClick=${() => retry()}>
                    Retry
                </button>
                ${
                    failedModel !== "whisper-large-v3-turbo" &&
                    html`<button
                        type="button"
                        class="button small"
                        onClick=${() => retry("whisper-large-v3-turbo")}
                    >
                        Retry with Whisper
                    </button>`
                }
                <button type="button" class="button small danger" onClick=${discard}>
                    Discard
                </button>
            </div>
        </div>
    </div>`;
}

/** The shared row controls: discard, or stop and insert, while recording. */
export function DictationControls({ dictation, class: className = "", size = 17, part }) {
    if (!voiceAvailable()) {
        return null;
    }

    const { listening, state, toggle } = dictation;
    const locked = state === "transcribing" || state === "failed";
    const title = listening
        ? "Stop recording (Alt+V)"
        : state === "transcribing"
          ? "Transcribing…"
          : state === "failed"
            ? "Retry or discard the recording first"
            : "Dictate (Alt+V)";

    return html`${
        listening &&
        html`<button
            type="button"
            class=${`icon-button voice-discard ${className}`}
            aria-label="Discard recording"
            title="Discard recording (Esc)"
            onMouseDown=${(event) => event.preventDefault()}
            onClick=${dictation.cancel}
        >
            <${Icon} name="close" size=${size} />
        </button>`
    }<button
        type="button"
        class=${`icon-button mic-button ${listening ? "listening" : ""} ${className}`}
        data-part=${part}
        aria-label=${listening ? "Stop recording" : "Dictate"}
        aria-pressed=${listening ? "true" : "false"}
        title=${title}
        disabled=${locked}
        onMouseDown=${(event) => event.preventDefault()}
        onClick=${toggle}
    >
        <${Icon} name=${listening ? "voice-transcribe" : "mic"} size=${size} />
    </button>`;
}
