import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

/** Stubs for voice.js imports so the state machine runs directly in Node. */
const STUBS: Record<string, string> = {
    "preact/hooks": `
        export const useState = (initial) => [typeof initial === "function" ? initial() : initial, () => {}];
        export const useRef = (current) => ({ current });
        export const useEffect = (effect) => globalThis.voiceCleanups.push(effect());
    `,
    "../stream/store.js": `
        export const store = globalThis.voiceStore;
        export const notify = (...args) => globalThis.voiceNotices.push(args);
        export const openSettings = (page) => globalThis.voiceOpenedSettings.push(page);
        export const api = (...args) => globalThis.voiceApi(...args);
    `,
    "../../shell/ui.js": `
        import htm from ${JSON.stringify(import.meta.resolve("htm"))};
        export const html = htm.bind((type, props, ...children) => ({ type, props, children }));
        export const Icon = () => null;
        export const Spinner = () => null;
    `,
};

registerHooks({
    resolve(specifier, context, next) {
        const stub = STUBS[specifier];

        return stub !== undefined && context.parentURL?.endsWith("/web/sessions/composer/voice.js")
            ? { url: `data:text/javascript,${encodeURIComponent(stub)}`, shortCircuit: true }
            : next(specifier, context);
    },
});

const recorders: FakeRecorder[] = [];
const tracks: { stopped: number; onended: (() => void) | null; stop: () => void }[] = [];
const apiCalls: { path: string; body: Record<string, unknown> }[] = [];
const voiceCleanups: (() => void)[] = [];
const voiceNotices: unknown[][] = [];
const voiceOpenedSettings: unknown[] = [];
const voiceStore: {
    state: {
        server: { transcription: Record<string, unknown> };
        composerPrefill?: { id: number; n: number } | null;
    };
} = {
    state: {
        server: {
            transcription: { baseUrl: "http://127.0.0.1:8786/v1", model: "parakeet-tdt-0.6b-v3" },
        },
        composerPrefill: null,
    },
};
const page = {
    activeElement: null as unknown,
    hidden: false,
    addEventListener() {},
    removeEventListener() {},
};
let getUserMediaCalls = 0;
let apiHandler: (path: string, body: Record<string, unknown>) => Promise<unknown> = async () => ({
    text: "hola mundo",
    model: "parakeet-tdt-0.6b-v3",
    ms: 120,
    heard: true,
});

class FakeRecorder {
    static isTypeSupported = (mime: string) => mime === "audio/webm;codecs=opus";
    mimeType = "audio/webm;codecs=opus";
    state = "inactive";
    ondataavailable: ((event: { data: Blob }) => void) | null = null;
    onstop: (() => void) | null = null;
    onerror: (() => void) | null = null;

    constructor(_stream: unknown, options?: { mimeType?: string }) {
        if (options?.mimeType) {
            this.mimeType = options.mimeType;
        }

        recorders.push(this);
    }

    start() {
        this.state = "recording";
    }

    tailBytes = 0;

    stop() {
        this.state = "inactive";
        queueMicrotask(() => {
            if (this.tailBytes > 0) {
                this.pushBytes(this.tailBytes);
                this.tailBytes = 0;
            }

            this.onstop?.();
        });
    }

    pushBytes(size: number, text = "audio") {
        const data = new Blob([new Uint8Array(size).fill(text.charCodeAt(0))], {
            type: this.mimeType,
        });

        this.ondataavailable?.({ data });
    }
}

class FakeFileReader {
    result: string | null = null;
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    error: Error | null = null;

    readAsDataURL(blob: Blob) {
        void blob.arrayBuffer().then((buf) => {
            const b64 = Buffer.from(buf).toString("base64");

            this.result = `data:${blob.type || "audio/webm"};base64,${b64}`;
            this.onload?.();
        });
    }
}

Object.assign(globalThis, {
    voiceCleanups,
    voiceNotices,
    voiceOpenedSettings,
    voiceStore,
    voiceApi: (path: string, body: Record<string, unknown>) => {
        apiCalls.push({ path, body });

        return apiHandler(path, body);
    },
    MediaRecorder: FakeRecorder,
    FileReader: FakeFileReader,
    document: page,
});
Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
        mediaDevices: {
            getUserMedia: async () => {
                getUserMediaCalls++;
                const track = {
                    stopped: 0,
                    onended: null,
                    stop() {
                        this.stopped++;
                    },
                };

                tracks.push(track);

                return { getTracks: () => [track] };
            },
        },
    },
});

const voice = await import(
    new URL("../../../web/sessions/composer/voice.js", import.meta.url).href
);
const flush = () => new Promise((resolve) => setTimeout(resolve, 15));

class Box {
    value: string;
    selectionStart: number;
    selectionEnd: number;
    isConnected = true;

    constructor(value = "") {
        this.value = value;
        this.selectionStart = this.selectionEnd = value.length;
    }

    setSelectionRange(start: number, end: number) {
        this.selectionStart = start;
        this.selectionEnd = end;
    }
}

let nowMs = 1_000_000;

Date.now = () => nowMs;

function resetEnv() {
    nowMs = 1_000_000;
    recorders.length = 0;
    tracks.length = 0;
    apiCalls.length = 0;
    voiceNotices.length = 0;
    voiceOpenedSettings.length = 0;
    getUserMediaCalls = 0;
    voiceStore.state.server.transcription = {
        baseUrl: "http://127.0.0.1:8786/v1",
        model: "parakeet-tdt-0.6b-v3",
    };
    apiHandler = async () => ({
        text: "hola mundo",
        model: "parakeet-tdt-0.6b-v3",
        ms: 40,
        heard: true,
    });

    for (const cleanup of voiceCleanups.splice(0)) {
        cleanup?.();
    }
}

function mount(initial = "", conversationId = 1) {
    const box = new Box(initial);
    const sends: string[] = [];
    const drafts: [number, string][] = [];

    page.activeElement = box;
    const dictation = voice.useDictation(
        { current: box },
        (value: string) => {
            box.value = value;
        },
        {
            conversationId,
            onDraft: (origin: number, text: string) => drafts.push([origin, text]),
            onSend: (joined: string) => sends.push(joined),
        },
    );

    return { box, dictation, sends, drafts };
}

test("Stop inserts transcript at the caret and stops tracks", async () => {
    resetEnv();
    const { box, dictation, sends } = mount("Hello");

    dictation.toggle();
    await flush();
    nowMs += 2000;
    recorders.at(-1)!.pushBytes(2048);
    const controls = voice.DictationControls({
        dictation: { ...dictation, state: "recording", listening: true },
    });

    assert.equal(controls[1].props["aria-label"], "Stop recording");
    assert.equal(controls[1].children[0].props.name, "voice-transcribe");
    controls[1].props.onClick();
    await flush();

    assert.equal(box.value, "Hello hola mundo");
    assert.equal(sends.length, 0);
    assert.equal(tracks.at(-1)!.stopped, 1);
});

test("a remounted draft receives only its own transcript at the end", async () => {
    resetEnv();
    const old = new Box();
    const first = voice.useDictation({ current: old }, () => {}, { draftId: "person:bot" });

    first.toggle();
    await flush();
    nowMs += 2000;
    recorders.at(-1)!.pushBytes(2048);
    old.isConnected = false;
    const other = new Box("Other");
    const otherPerson = new Box("Private");
    const current = new Box("Typed");

    voice.useDictation(
        { current: other },
        (value: string) => {
            other.value = value;
        },
        { draftId: "person:other" },
    );
    voice.useDictation(
        { current: otherPerson },
        (value: string) => {
            otherPerson.value = value;
        },
        { draftId: "another-person:bot" },
    );
    voice.useDictation(
        { current },
        (value: string) => {
            current.value = value;
        },
        { draftId: "person:bot" },
    );
    page.activeElement = current;
    current.setSelectionRange(0, 0);
    first.stop();
    await flush();
    assert.equal(current.value, "Typed hola mundo");
    assert.equal(other.value, "Other");
    assert.equal(otherPerson.value, "Private");
});

test("Tiny sub-0.5s clip skips upload and says Nothing heard", async () => {
    resetEnv();
    const { dictation } = mount();

    dictation.toggle();
    await flush();
    nowMs += 200;
    recorders.at(-1)!.pushBytes(2048);
    dictation.stop();
    await flush();

    assert.equal(apiCalls.length, 0);
    assert.deepEqual(voiceNotices, [["info", "Nothing heard."]]);
});

test("Failure keeps the blob and Retry reuses it without auto-sending", async () => {
    resetEnv();
    const { box, dictation, sends } = mount();

    apiHandler = async () => {
        throw new Error("Service down");
    };

    dictation.toggle();
    await flush();
    nowMs += 2000;
    recorders.at(-1)!.pushBytes(2048);
    dictation.send();
    await flush();

    assert.equal(apiCalls.length, 1);
    const sentAudio = apiCalls[0]!.body.audio;

    apiHandler = async () => ({
        text: "recovered",
        model: "whisper-large-v3-turbo",
        ms: 80,
        heard: true,
    });
    dictation.retry("whisper-large-v3-turbo");
    await flush();

    assert.equal(apiCalls.length, 2);
    assert.equal(apiCalls[1]!.body.audio, sentAudio);
    assert.equal(apiCalls[1]!.body.model, "whisper-large-v3-turbo");
    assert.equal(box.value, "Recovered");
    assert.equal(sends.length, 0);
});

test("Cancel stops tracks and sends nothing", async () => {
    resetEnv();
    const { box, dictation } = mount("Draft");

    dictation.toggle();
    await flush();
    recorders.at(-1)!.pushBytes(2048);
    const controls = voice.DictationControls({
        dictation: { ...dictation, state: "recording", listening: true },
    });

    assert.equal(controls[0].props["aria-label"], "Discard recording");
    controls[0].props.onClick();
    await flush();

    assert.equal(apiCalls.length, 0);
    assert.equal(tracks.at(-1)!.stopped, 1);
    assert.equal(box.value, "Draft");
});

test("Long recording rotates past 620 KB without stopping at 3:45 and joins segments", async () => {
    resetEnv();
    let part = 0;

    apiHandler = async () => {
        part++;

        return { text: `part ${part}`, model: "parakeet-tdt-0.6b-v3", ms: 30, heard: true };
    };

    const { box, dictation } = mount();

    dictation.toggle();
    await flush();
    nowMs += 200_000;
    recorders[0]!.pushBytes(630 * 1024);
    await flush();

    assert.equal(recorders.length, 2, "rotated to second recorder on same stream");
    assert.equal(getUserMediaCalls, 1);
    nowMs += 2000;
    recorders[1]!.pushBytes(2048);
    dictation.stop();
    await flush();

    assert.equal(apiCalls.length, 2);
    assert.equal(box.value, "Part 1 part 2");
});

test("Send intent fires onSend once with joined text", async () => {
    resetEnv();
    const { box, dictation, sends } = mount("Note:");

    dictation.toggle();
    await flush();
    nowMs += 2000;
    recorders.at(-1)!.pushBytes(2048);
    dictation.send();
    await flush();

    assert.equal(box.value, "Note: hola mundo");
    assert.deepEqual(sends, ["Note: hola mundo"]);
});

test("Off never calls getUserMedia and opens Settings → Transcription", async () => {
    resetEnv();
    voiceStore.state.server.transcription = {};
    const { dictation } = mount();

    dictation.toggle();
    await flush();

    assert.equal(getUserMediaCalls, 0);
    assert.deepEqual(voiceOpenedSettings, ["transcription"]);
});

test("Stop mid-rotation preserves async tail bytes without losing segment", async () => {
    resetEnv();
    const { box, dictation } = mount();

    dictation.toggle();
    await flush();
    nowMs += 2000;
    const rec = recorders[0]!;

    rec.tailBytes = 512;
    rec.pushBytes(630 * 1024);
    // Immediately stop while rotation's async stop is pending.
    dictation.stop();
    await flush();

    assert.equal(recorders.length, 1);
    assert.equal(apiCalls.length, 1);
    assert.equal(Buffer.from(String(apiCalls[0]!.body.audio), "base64").length, 630 * 1024 + 512);
    assert.equal(box.value, "Hola mundo");
});

test("Leaving during transcribing clears send intent even after returning", async () => {
    resetEnv();
    let finishApi!: (value: unknown) => void;

    apiHandler = () =>
        new Promise((resolve) => {
            finishApi = resolve;
        });
    const { box, dictation, sends } = mount("", 1);

    dictation.toggle();
    await flush();
    nowMs += 2000;
    recorders.at(-1)!.pushBytes(2048);
    dictation.send();
    await flush();
    dictation.leave(1);
    finishApi({ text: "later", model: "parakeet-tdt-0.6b-v3", ms: 20, heard: true });
    await flush();

    assert.equal(box.value, "Later");
    assert.equal(sends.length, 0);
});

test("Leaving while permission prompt is pending stops tracks on late grant", async () => {
    resetEnv();
    const origGetUserMedia = navigator.mediaDevices.getUserMedia;
    let resolvePerm!: (stream: MediaStream) => void;

    navigator.mediaDevices.getUserMedia = () =>
        new Promise<MediaStream>((resolve) => {
            resolvePerm = resolve;
        });

    try {
        const { dictation } = mount("", 1);

        dictation.toggle();
        dictation.leave(1);
        const track = {
            stopped: 0,
            onended: null,
            stop() {
                this.stopped++;
            },
        };

        tracks.push(track);
        resolvePerm({ getTracks: () => [track] } as unknown as MediaStream);
        await flush();

        assert.equal(track.stopped, 1);
        assert.equal(recorders.length, 0);
    } finally {
        navigator.mediaDevices.getUserMedia = origGetUserMedia;
    }
});

test("Send with caret at start of command draft inserts without auto-sending", async () => {
    resetEnv();
    const { box, dictation, sends } = mount("!status");

    box.setSelectionRange(0, 0);
    dictation.toggle();
    await flush();
    nowMs += 2000;
    recorders.at(-1)!.pushBytes(2048);
    dictation.send();
    await flush();

    assert.equal(box.value, "Hola mundo!status");
    assert.equal(sends.length, 0);
});

test("Prefilling the destination during delayed transcription downgrades voice-send to insert-only", async () => {
    resetEnv();
    voiceStore.state.composerPrefill = null;
    let finishApi!: (value: unknown) => void;

    apiHandler = () =>
        new Promise((resolve) => {
            finishApi = resolve;
        });
    const { box, dictation, sends } = mount("Existing", 1);

    dictation.toggle();
    await flush();
    nowMs += 2000;
    recorders.at(-1)!.pushBytes(2048);
    dictation.send();
    await flush();

    // Widget proposal inserted while transcription is in flight.
    box.value = "Existing\nImputa 35 min";
    box.setSelectionRange(box.value.length, box.value.length);
    voice.cancelVoiceAutoSend(1);
    finishApi({ text: "spoken note", model: "parakeet-tdt-0.6b-v3", ms: 20, heard: true });
    await flush();

    assert.equal(box.value, "Existing\nImputa 35 min spoken note");
    assert.equal(sends.length, 0);

    // Even if transcription resolves before composer effect updates box, composerPrefill bumps block auto-send.
    resetEnv();
    voiceStore.state.composerPrefill = null;
    const second = mount("Start", 2);

    apiHandler = () =>
        new Promise((resolve) => {
            finishApi = resolve;
        });
    second.dictation.toggle();
    await flush();
    nowMs += 2000;
    recorders.at(-1)!.pushBytes(2048);
    second.dictation.send();
    await flush();

    voiceStore.state.composerPrefill = { id: 2, n: 1 };
    finishApi({ text: "more", model: "parakeet-tdt-0.6b-v3", ms: 20, heard: true });
    await flush();

    assert.equal(second.box.value, "Start more");
    assert.equal(second.sends.length, 0);
});
