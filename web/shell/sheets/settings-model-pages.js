// The Models pages that are plain settings: Task models, Images and Voice, each one form on the page draft
// (`useSettingsDraft`) with one Save bar, and the Default model page's prompt-cache row.
import { useState } from "preact/hooks";
import { InfoTip, SwitchLine } from "../controls.js";
import { api, notify, store } from "../../sessions/stream/store.js";
import { html, Icon } from "../ui.js";
import { TRANSCRIPTION_MODELS } from "../../sessions/composer/voice.js";
import { SpeechButton } from "../../sessions/transcript/speech-button.js";
import { isUnrestrictedOwner } from "../../onboarding/state.js";
import { SaveBar, useSettingsDraft } from "./settings-form.js";
import {
    FunctionModelRow,
    modelPatch,
    ModelPickerRow,
    offModelOptions,
    Row,
    SECONDS_FIELDS,
    SegmentedRow,
    TimeoutRow,
    TRANSCRIPTION_LANGUAGES,
    TRANSCRIPTION_TIMEOUT,
    VISION_FALLBACKS,
    VISION_MODES,
    VISION_TIMEOUT,
} from "./settings-rows.js";

/** The one classifier model behind `host.classify`: only models a provider lists as classifiers can be picked. */
function ClassifyModelRow({ form }) {
    const { classifyModel, classifierModels = [] } = store.state.server ?? {};
    const options = [
        ...offModelOptions(classifyModel, classifierModels.includes(classifyModel)),
        ...classifierModels.map((spec) => [spec, spec]),
    ];
    const about = classifierModels.length
        ? "Off until set; never falls back silently."
        : "No classifier model available from signed-in providers.";

    return html`<${FunctionModelRow}
        form=${form}
        field="classifyModel"
        label="Classifier model"
        title=${html`Classifier model
            <${InfoTip} label="Classifier model">
                Answers typed questions with probabilities, to label reports or suggest choices. It never grants
                permissions. Its cost counts against the provider's budget, not a session.
            <//>`}
        about=${about}
        options=${options}
    />`;
}

const PULSE_NANO_STATUS = {
    missing: ["Not installed", "muted"],
    downloading: ["Downloading…", "muted"],
    ready: ["Ready · offline CPU", "ok"],
    failed: ["Setup failed", "warn"],
    unavailable: ["Unavailable", "warn"],
};

/** Optional local ONNX classifier (Pulse Nano): off by default and separate from the cloud classifier model. */
function PulseNanoRow({ form }) {
    const local = store.state.server?.localClassifier;
    const enabled = form.value("localClassifierEnabled");
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState(null);

    if (!local) {
        return null;
    }

    const ready = local.state === "ready";
    const [statusLabel, statusTone] = PULSE_NANO_STATUS[local.state] ?? ["Unavailable", "warn"];

    const applyStatus = (next) => {
        if (next && typeof next === "object") {
            store.set((state) => ({
                server: { ...state.server, localClassifier: next },
            }));
        }
    };

    const setup = async () => {
        if (busy) {
            return;
        }

        setError(null);
        setBusy(true);

        try {
            applyStatus(await api("classifier/local/setup", {}));
        } catch (caught) {
            setError(caught?.message ?? String(caught));
        } finally {
            setBusy(false);
        }
    };

    const remove = async () => {
        if (busy) {
            return;
        }

        setError(null);
        setBusy(true);

        try {
            applyStatus(await api("classifier/local", undefined, { method: "DELETE" }));
            notify("info", "Pulse Nano removed.");
        } catch (caught) {
            setError(caught?.message ?? String(caught));
        } finally {
            setBusy(false);
        }
    };

    return html`<div class="settings-row">
        <fieldset>
            <legend>Pulse Nano (local)</legend>
            <div class="settings-rows">
                <div class="settings-row">
                    <div class="settings-row-head">
                        <span class=${`small ${statusTone}`} role="status">${statusLabel}</span>
                        <div class="row">
                            ${
                                (local.state === "missing" || local.state === "failed") &&
                                html`<button
                                    class="button small"
                                    type="button"
                                    disabled=${busy}
                                    onClick=${setup}
                                >
                                    ${busy ? "Starting…" : "Set up local model"}
                                </button>`
                            }
                            ${
                                ready &&
                                local.updateAvailable &&
                                html`<button
                                    class="button small"
                                    type="button"
                                    disabled=${busy}
                                    onClick=${setup}
                                >
                                    ${
                                        busy
                                            ? "Updating…"
                                            : local.latestVersion
                                              ? `Update to v${local.latestVersion}`
                                              : "Update local model"
                                    }
                                </button>`
                            }
                            ${
                                ready &&
                                local.managedBundle !== false &&
                                html`<button
                                    class="button small danger"
                                    type="button"
                                    disabled=${busy}
                                    onClick=${remove}
                                >
                                    ${busy ? "Removing…" : "Remove"}
                                </button>`
                            }
                        </div>
                    </div>
                    <div class="settings-row-description">${local.detail}</div>
                </div>
                <div class="settings-row">
                    <div data-setting="localClassifierEnabled">
                        <${SwitchLine}
                            label="Use Pulse Nano for supported local checks"
                            on=${enabled}
                            disabled=${form.saving || (!enabled && !ready)}
                            onChange=${(next) => form.set("localClassifierEnabled", next)}
                        />
                    </div>
                    <div class="settings-row-description">
                        Run supported checks locally; cloud classifier handles the rest.
                    </div>
                </div>
                ${error && html`<div class="error-box" role="alert">${error}</div>`}
            </div>
        </fieldset>
    </div>`;
}

function ImageGenerationModelRow({ form }) {
    const { imageModel, imageProviders = [] } = store.state.server ?? {};
    const groups = imageProviders.map(({ id, name, models }) => ({
        id,
        name,
        options: models.map((model) => [`${id}/${model}`, model]),
    }));
    const listed = groups.some(({ options }) => options.some(([value]) => value === imageModel));

    return html`<${FunctionModelRow}
        form=${form}
        field="imageModel"
        title="Image generation model"
        about=${groups.length ? "Creates and edits images. Off hides the tool." : "Connect an image provider in Settings → Providers."}
        options=${offModelOptions(imageModel, listed)}
        optionGroups=${groups}
    />`;
}

const TTS_SPEEDS = [
    [1, "1×"],
    [1.15, "1.15×"],
    [1.25, "1.25×"],
    [1.4, "1.4×"],
    [1.5, "1.5×"],
];

function ReadAloudSpeedRow({ form }) {
    return html`<${SegmentedRow}
        form=${form}
        field="ttsSpeed"
        title="Read aloud speed"
        about="Playback tempo baked into spoken audio."
        choices=${TTS_SPEEDS}
        matches=${(selected, value) => Math.abs(selected - value) < 0.01}
    />`;
}

function ReadAloudModelRow({ form }) {
    const tts = store.state.server?.tts;

    if (!isUnrestrictedOwner() || tts === undefined) {
        return null;
    }

    const groups = (tts.providers ?? []).map(({ id, name, models }) => ({
        id,
        name,
        options: models.map((model) => [`${id}/${model}`, model]),
    }));
    const current = tts.model ?? null;
    const listed = groups.some(({ options }) => options.some(([value]) => value === current));
    // Voice and speed follow the model picked in the draft; Test below follows what is saved.
    const picked = form.value("ttsModel") || null;
    const showVoice = Boolean(picked && !/(^|\/)pocket-tts$/i.test(picked));

    return html`<${FunctionModelRow}
            form=${form}
            field="ttsModel"
            title="Read aloud model"
            about=${
                groups.length
                    ? "Reads bot replies aloud in chats and Groups. Off hides the button."
                    : "Connect a provider with speech models in Settings → Providers and refresh models."
            }
            options=${offModelOptions(current, listed)}
            optionGroups=${groups}
        />
        ${
            tts.ffmpegAvailable === false &&
            html`<div class="error-box" role="alert">
                ffmpeg is not installed on this server. Read aloud needs ffmpeg to encode audio.
            </div>`
        }
        ${
            showVoice &&
            html`<${FunctionModelRow}
                form=${form}
                field="ttsVoice"
                title="Read aloud voice"
                about="Voice name sent to /audio/speech."
                placeholder="alloy"
                maxLength=${100}
            />`
        }
        ${picked && html`<${ReadAloudSpeedRow} form=${form} />`}
        ${tts.configured && html`<div class="tts-test"><${SpeechButton} test=${true} /></div>`}`;
}

function TranscriptionTestRow() {
    const [testing, setTesting] = useState(false);
    const [result, setResult] = useState(null);
    const [error, setError] = useState(null);

    const runTest = async () => {
        if (testing) {
            return;
        }

        setTesting(true);
        setError(null);
        setResult(null);

        try {
            const answer = await api("x/nadi-transcription/test", {});

            if (answer?.ok) {
                setResult(`${answer.model} answered in ${answer.ms} ms`);
            } else {
                setError(answer?.error ?? "Transcription test failed.");
            }
        } catch (caught) {
            setError(caught?.message ?? String(caught));
        } finally {
            setTesting(false);
        }
    };

    return html`<div class="settings-rows">
        <${Row}
            title="Test"
            about="Sends 1 s of silence to check connectivity."
        >
            <button class="button small" type="button" disabled=${testing} onClick=${runTest}>
                ${testing ? "Testing…" : "Test"}
            </button>
        <//>
        ${result && html`<div class="muted small" role="status">${result}</div>`}
        ${error && html`<div class="error-box" role="alert">${error}</div>`}
    </div>`;
}

/** Task models: the models behind jobs Nadi does for a chat, apart from the chat's own model. */
export function TaskModelsPage() {
    const server = store.state.server ?? {};
    const models = store.state.models ?? [];
    const form = useSettingsDraft(
        {
            titleModel: server.titleModel ?? "",
            compactionModel: server.compactionModel ?? "",
            compactionThinking: server.compactionThinking ?? "",
            classifyModel: server.classifyModel ?? "",
            localClassifierEnabled: server.localClassifierEnabled === true,
            proactivityModel: server.proactivityModel ?? "",
            proactivityThinking: server.proactivityThinking ?? "",
            proactivitySpeed: server.proactivitySpeed ?? "",
        },
        { toPatch: modelPatch },
    );

    return html`<div class="settings-rows">
        <${ModelPickerRow}
            form=${form}
            field="titleModel"
            title="Title model"
            about="Names a session after its first complete answer. Off disables automatic titles."
            models=${models}
            defaultLabel="Off"
        />
        <${ModelPickerRow}
            form=${form}
            field="compactionModel"
            thinkingField="compactionThinking"
            title="Summary model"
            about="Summarizes a long chat to make room (compaction)."
            models=${models}
            defaultLabel="Use bot’s model"
        />
        <${ClassifyModelRow} form=${form} />
        <${PulseNanoRow} form=${form} />
        <${ModelPickerRow}
            form=${form}
            field="proactivityModel"
            thinkingField="proactivityThinking"
            speedField="proactivitySpeed"
            label="Proactivity model"
            title=${html`<span class="icon-title"><${Icon} name="pulse" size=${15} /> Proactivity model</span>`}
            about="For Off / Low, a light model is enough. For real proactivity in Medium / High, pick a semi-capable model."
            models=${models}
            defaultLabel="Use bot’s model"
        />
        <${SaveBar} form=${form} />
    </div>`;
}

/** Images: how pictures sent to a bot are read, and the model that makes them. */
export function ImagesPage() {
    const server = store.state.server ?? {};
    const visionModels = (store.state.models ?? []).filter((model) => model.images === true);
    const form = useSettingsDraft(
        {
            visionModel: server.visionModel ?? "",
            visionMode: server.visionMode ?? "",
            visionTimeoutSec: String(server.visionTimeoutSec ?? VISION_TIMEOUT.default),
            visionFallback: server.visionFallback ?? "own",
            imageModel: server.imageModel ?? "",
        },
        { toPatch: (edits) => modelPatch(edits, SECONDS_FIELDS) },
    );

    return html`<div class="settings-rows">
        <${ModelPickerRow}
            form=${form}
            field="visionModel"
            title="Vision model"
            about="Reads images sent to a bot. Only image-capable models are listed."
            models=${visionModels}
            defaultLabel="Use bot’s model"
        />
        <${FunctionModelRow}
            form=${form}
            field="visionMode"
            title="How bots get images"
            about="Auto-caption (Describe), ask on demand, or send Native."
            options=${VISION_MODES}
        />
        <${TimeoutRow}
            form=${form}
            field="visionTimeoutSec"
            title="Vision timeout"
            about="Vision call timeout in seconds (5–120, default 30)."
        />
        <${SegmentedRow}
            form=${form}
            field="visionFallback"
            title="When vision fails"
            about="Retry with the bot’s model, or fail. Policy blocks never retry."
            choices=${VISION_FALLBACKS}
        />
        <${ImageGenerationModelRow} form=${form} />
        <${SaveBar} form=${form} />
    </div>`;
}

/** Voice: speech to text (the mic and the transcribe tool) and reading replies aloud. */
export function VoicePage() {
    const server = store.state.server ?? {};
    const transcription = server.transcription ?? {};
    const tts = server.tts ?? {};
    const currentModel = transcription.model ?? TRANSCRIPTION_MODELS[0];
    const currentLanguage = transcription.language ?? "auto";
    const form = useSettingsDraft(
        {
            transcriptionBaseUrl: transcription.baseUrl ?? "",
            transcriptionModel: currentModel,
            transcriptionLanguage: currentLanguage,
            transcriptionPrompt: transcription.prompt ?? "",
            transcriptionTimeoutSec: String(
                transcription.timeoutSec ?? TRANSCRIPTION_TIMEOUT.default,
            ),
            ttsModel: tts.model ?? "",
            ttsVoice: tts.voice ?? "alloy",
            ttsSpeed: tts.speed ?? 1.25,
        },
        { toPatch: (edits) => modelPatch(edits, SECONDS_FIELDS) },
    );
    const readsAloud = isUnrestrictedOwner() && server.tts !== undefined;
    const modelOptions = [
        ...(currentModel && !TRANSCRIPTION_MODELS.includes(currentModel)
            ? [[currentModel, currentModel]]
            : []),
        ...TRANSCRIPTION_MODELS.map((id) => [id, id]),
    ];
    const languageOptions = [
        ...(currentLanguage && !TRANSCRIPTION_LANGUAGES.includes(currentLanguage)
            ? [[currentLanguage, currentLanguage]]
            : []),
        ...TRANSCRIPTION_LANGUAGES.map((code) => [code, code]),
    ];

    return html`<div class="settings-rows">
        <h3 class="label">Speech to text</h3>
        <${FunctionModelRow}
            form=${form}
            field="transcriptionBaseUrl"
            title="Service URL"
            about="OpenAI-compatible HTTPS or loopback URL; blank disables."
            placeholder=${transcription.suggestedBaseUrl ?? "http://127.0.0.1:8786/v1"}
        />
        <${FunctionModelRow}
            form=${form}
            field="transcriptionModel"
            title="Default model"
            about="Default model for mic and transcribe tool."
            options=${modelOptions}
        />
        <${FunctionModelRow}
            form=${form}
            field="transcriptionLanguage"
            title="Language"
            about="Language hint for transcription."
            options=${languageOptions}
        />
        <${FunctionModelRow}
            form=${form}
            field="transcriptionPrompt"
            title="Words to recognise"
            about="Optional vocabulary hint (Whisper only, max 400 chars)."
            maxLength=${400}
        />
        <${TimeoutRow}
            form=${form}
            field="transcriptionTimeoutSec"
            title="Timeout"
            label="Transcription timeout"
            about="Timeout in seconds (5–300, default 60)."
        />
        <${TranscriptionTestRow} />
        ${readsAloud && html`<h3 class="label">Read aloud</h3>`}
        <${ReadAloudModelRow} form=${form} />
        <${SaveBar} form=${form} />
    </div>`;
}
