import { useEffect, useRef, useState } from "preact/hooks";
import { folderColor } from "../../bots/avatar.js";
import { BotWorkspacePortada } from "../../bots/bot-workspace.js";
import { launchBotFlight } from "../../faces/bot-flight.js";
import { Face, faceOf } from "../../faces/face.js";
import { remember } from "../transcript/history.js";
import { toSessions } from "../list/sessions.js";
import {
    actions,
    api,
    canKeepProfileDraft,
    drafts,
    putProfileHandoff,
    navigate,
    notify,
    openSheet,
    store,
    storedJSON,
    storeJSON,
    uid,
} from "../stream/store.js";
import { composing, html, Icon, shortPath, Spinner } from "../../shell/ui.js";
import { DictationControls, join, useDictation, VoiceStrip } from "./voice.js";
import { adjustedThinking, ModelChip, modelKey } from "../../models/model-picker.js";
import { draftSelectionCommand } from "./commands.js";
import { isOmMoveError } from "../../onboarding/placement-errors.js";
import { OnboardingReminder } from "../../onboarding/reminder.js";
import { BotShelfButton } from "../settings/shelf.js";

const coarse = globalThis.matchMedia?.("(pointer: coarse)").matches ?? false;
const draftKey = (person, anchor) => `pocket.draft.profile.${person}.${anchor}`;
const sending = new Set();
const upgrades = new Map();

function draftInFront(view) {
    const { profileDraft, drawer, sheet, settings, launcher, board, tool, page, onboarding } =
        store.state;

    return (
        profileDraft === view &&
        !drawer &&
        !sheet &&
        !settings &&
        !launcher &&
        !board &&
        !tool &&
        !page &&
        !onboarding?.open
    );
}

function openReceipt(view, key, id, fromEl) {
    if (!draftInFront(view)) {
        return;
    }

    if (storedJSON(key)?.conversationId === id) {
        storeJSON(key, null);
    }

    launchBotFlight(fromEl, id, () => navigate(id, { replace: true }));
}

function firstReceipt(receipt, person, anchor, attempt) {
    return (
        Number.isSafeInteger(receipt?.id) &&
        receipt.id > anchor &&
        Number.isSafeInteger(receipt.submissionId) &&
        receipt.submissionId > 0 &&
        receipt.requestId === `u:${person}:first:${attempt}`
    );
}

function pendingEnvelope(saved, text, modelPick) {
    const priorAttempt = saved?.text === text ? saved.attempt : undefined;
    const pick = modelPick ?? saved?.modelPick;

    return {
        attempt: priorAttempt ?? uid(),
        text,
        status: "pending",
        ...(pick ? { modelPick: pick } : {}),
    };
}

function definitelyRejected(error) {
    return error.status >= 400 && error.status < 500 && error.disposition === "not-admitted";
}

function firstSendProblem(server) {
    if (server == null) {
        return "Checking whether the server can send the first message…";
    }

    return server.profileFirstSubmit === true
        ? ""
        : "Restart the Nadi server to send the first message. Your draft is kept.";
}

function fitDraftBox(element) {
    if (!element) {
        return;
    }

    element.style.height = "auto";
    element.style.height = `${Math.min(element.scrollHeight, innerHeight * 0.4)}px`;
}

/** Persist the exact envelope before the call; losing the reply is not proof that nothing was sent. */
async function sendDraft(view, person, envelope, showError, getFromEl) {
    const { anchor } = view;
    const key = draftKey(person, anchor);

    if (!storeJSON(key, envelope)) {
        showError("This browser could not save the draft for retry. Nothing was sent.");

        return;
    }

    const stillThisSend = () => {
        const current = storedJSON(key);

        return (
            canKeepProfileDraft(person) &&
            current?.attempt === envelope.attempt &&
            current.text === envelope.text
        );
    };

    sending.add(key);
    store.set({});

    try {
        const receipt = await actions.submitFirstBotMessage(
            anchor,
            envelope.attempt,
            envelope.text,
            envelope.modelPick ?? {},
        );

        if (!firstReceipt(receipt, person, anchor, envelope.attempt)) {
            throw new Error("No first-message receipt.");
        }

        if (stillThisSend()) {
            remember(envelope.text, { person, conversation: receipt.id });
            storeJSON(key, { conversationId: receipt.id });

            openReceipt(view, key, receipt.id, getFromEl?.());
        }
    } catch (error) {
        if (stillThisSend() && definitelyRejected(error)) {
            storeJSON(key, { ...envelope, status: "rejected", error: error.message });
        }
    } finally {
        sending.delete(key);
        store.set({});
    }
}

async function upgradeDraftSession({ view, person, key, attempt }) {
    const { id: target } = await actions.startBotSession(
        view.anchor,
        attempt.requestId,
        undefined,
        attempt.modelPick,
    );

    if (canKeepProfileDraft(person)) {
        finishDraftUpgrade({ view, person, key, target, attempt });
    }
}

function finishDraftUpgrade({ view, person, key, target, attempt }) {
    const { text, files, sourceDraft } = attempt;
    const existing = drafts.get(target);
    const combined = [existing, text].filter(Boolean).join("\n\n");

    drafts.set(target, combined);
    putProfileHandoff(target, person, files);
    upgrades.delete(key);

    // Another tab can still edit the old draft while this chat is opening. Never erase its newer text.
    if (JSON.stringify(storedJSON(key)) !== sourceDraft) {
        return;
    }

    storeJSON(key, { conversationId: target });
    const currentDraft = store.state.profileDraft;

    if (currentDraft?.anchor === view.anchor && draftInFront(currentDraft)) {
        storeJSON(key, null);
        navigate(target, { replace: true });
    }
}

function draftWorkspace(anchorSession) {
    if (anchorSession?.bot?.kind !== "host") {
        return "";
    }

    return anchorSession.bot.workspacePath ?? anchorSession.cwd ?? "";
}

function DraftHeader({ anchor, bot, workspace, retired }) {
    const folder = workspace ? shortPath(workspace, store.state.server?.home) : "";
    const leaf = folder ? folder.replace(/\/+$/, "").split("/").pop() : "";
    const openBot = () => bot && openSheet({ type: "bot", id: anchor });

    return html`<header class="topbar" data-part="topbar">
        <button class="icon-button topbar-back" aria-label="Back to sessions" onClick=${toSessions}>
            <${Icon} name="back" size=${22} />
        </button>
        <div class="title">
            ${
                bot &&
                html`<button
                    class="title-open"
                    aria-label=${`${bot.name}: edit bot`}
                    title=${folder ? `${folder}\nEdit bot, tools, and workspace` : "Edit bot"}
                    onClick=${openBot}
                ></button>`
            }
            <span class="title-main" data-part="topbar-title">${bot?.name ?? "New chat"}</span>
            <span class="title-sub" data-part="topbar-sub">
                ${
                    leaf
                        ? html`<span
                                  class="folder-mark"
                                  style=${`--folder:${folderColor(workspace)}`}
                                  aria-hidden="true"
                              ></span>
                              <span class="title-folder">${leaf}</span>`
                        : bot?.role
                          ? html`<span class="title-folder title-role">${bot.role}</span>`
                          : bot
                            ? html`<span class="title-folder">New chat</span>`
                            : null
                }
            </span>
        </div>
        ${
            bot &&
            html`<${BotShelfButton} anchor=${anchor} bot=${bot} retired=${retired} />
            <button
                class="icon-button"
                aria-label=${`${bot.name} sessions`}
                title=${`${bot.name} sessions`}
                onClick=${() => openSheet({ type: "profile-sessions", id: bot.id, name: bot.name })}
            >
                <${Icon} name="chats" size=${19} />
            </button>
            <button
                class="icon-button"
                aria-label="Bot settings"
                title="Edit bot, tools, and workspace"
                onClick=${openBot}
            >
                <${Icon} name="more" size=${19} />
            </button>`
        }
    </header>`;
}

function justOpenedReceipt(event) {
    try {
        const id = JSON.parse(event.oldValue)?.conversationId;

        return event.newValue === null && Number.isSafeInteger(id) ? id : undefined;
    } catch {
        return undefined;
    }
}

function writeDraftStorage(key, text, modelPick) {
    if (!text && !modelPick) {
        storeJSON(key, null);

        return;
    }

    return storeJSON(key, { ...(text ? { text } : {}), ...(modelPick ? { modelPick } : {}) });
}

function pickedModelInfo(model) {
    const chosen = store.state.models.find((row) => modelKey(row) === modelKey(model));

    return {
        ...chosen,
        model,
        modelName: chosen?.name,
        available: Boolean(chosen && !chosen.signIn),
    };
}

function mergeDraftModel(info, pick) {
    if (!pick) {
        return info;
    }

    const selected = pick.model ? pickedModelInfo(pick.model) : info;
    const { levels, fastSupported = false } = selected ?? {};
    const speed = pick.speed ?? info?.speed ?? "normal";

    return {
        ...selected,
        thinkingLevel: adjustedThinking(levels, pick.thinkingLevel ?? info?.thinkingLevel),
        speed,
        fastSupported,
        effectiveSpeed: speed === "fast" && fastSupported ? "fast" : "normal",
    };
}

function openDraftModelPicker(key, readPreview, onPick, query) {
    openSheet({
        type: "model",
        query,
        draft: {
            key,
            read: () => mergeDraftModel(readPreview()?.info, storedJSON(key)?.modelPick),
            onPick,
        },
    });
}

function useDraftEditor(key, person) {
    const saved = storedJSON(key);
    const [editor, setEditor] = useState({
        text: saved?.text ?? "",
        modelPick: saved?.modelPick ?? null,
        error: "",
    });
    const showError = (error) => setEditor((current) => ({ ...current, error }));
    const reconcile = (current, opened) =>
        setEditor({
            text: current?.text ?? "",
            modelPick: current?.modelPick ?? null,
            error: "",
            opened,
        });

    useEffect(() => {
        const storageChanged = (event) => {
            if (
                event.storageArea !== localStorage ||
                event.key !== key ||
                !canKeepProfileDraft(person)
            ) {
                return;
            }

            const current = storedJSON(key);
            const opened = current === null ? justOpenedReceipt(event) : undefined;

            reconcile(current, opened);
        };

        window.addEventListener("storage", storageChanged);

        return () => window.removeEventListener("storage", storageChanged);
    }, [key, person]);

    const updateValue = (nextText) => {
        if (!canKeepProfileDraft(person)) {
            return null;
        }

        const current = storedJSON(key);

        if (current?.status === "pending" || current?.conversationId) {
            reconcile(current);

            return current.text ?? "";
        }

        writeDraftStorage(key, nextText, current?.modelPick ?? editor.modelPick);
        setEditor((prev) => ({ ...prev, text: nextText, error: "" }));

        return null;
    };

    const updateModelPick = (patch) => {
        const current = canKeepProfileDraft(person) ? storedJSON(key) : { status: "pending" };

        if (current?.status === "pending" || current?.conversationId || upgrades.has(key)) {
            return false;
        }

        const nextPick = { ...(current?.modelPick ?? editor.modelPick), ...patch };

        if (!writeDraftStorage(key, current?.text ?? editor.text, nextPick)) {
            showError("This browser could not save the model choice.");

            return false;
        }

        setEditor((prev) => ({ ...prev, modelPick: nextPick, error: "" }));
        store.set({});

        return true;
    };

    const update = (event) => {
        const lockedText = updateValue(event.currentTarget.value);

        if (lockedText !== null) {
            event.currentTarget.value = lockedText;
        }
    };

    return { ...editor, saved, showError, reconcile, update, updateValue, updateModelPick };
}

function useBotModelInfo(anchor, bot) {
    const preview = useRef(null);
    const editing = Boolean(store.state.settings) || store.state.sheet?.type === "bot";
    const key = JSON.stringify([
        anchor,
        bot?.id,
        bot?.defaultSpeed,
        editing,
        store.state.server?.defaultModel,
    ]);

    // Invalidate before rendering the chip or reading the already-open picker.
    if (preview.current?.key !== key) {
        preview.current = { anchor, key, result: null };
    }

    const request = preview.current;

    useEffect(() => {
        if (!bot || editing) {
            return;
        }

        let active = true;

        const publish = (result) => {
            if (active && preview.current === request) {
                request.result = result;
                store.set({});
            }
        };

        api(`profile-sessions/${anchor}/preview`).then(
            (info) => publish({ info }),
            (error) => publish({ error: error.message }),
        );

        return () => {
            active = false;
        };
    }, [request]);

    return () => (preview.current.anchor === anchor ? preview.current.result : null);
}

function submitAction({
    view,
    person,
    key,
    retry,
    text,
    modelPick,
    busy,
    showError,
    reconcile,
    getFromEl,
}) {
    if (!canKeepProfileDraft(person) || busy || firstSendProblem(store.state.server)) {
        return;
    }

    // A submit uses the intent shown by this render, not another tab's newer record.
    const current = storedJSON(key);
    const sameIntent = retry
        ? current?.status === "pending" &&
          current.attempt === retry.attempt &&
          current.text === retry.text
        : current?.status !== "pending" && !current?.conversationId;

    if (!sameIntent) {
        reconcile(current);

        return;
    }

    if (!retry && !text.trim()) {
        return;
    }

    showError("");
    void sendDraft(
        view,
        person,
        retry ?? pendingEnvelope(current, text, modelPick),
        showError,
        getFromEl,
    );
}

function useDraftDictation({
    box,
    key,
    person,
    updateValue,
    text,
    busy,
    problem,
    retry,
    sendText,
}) {
    const sendVoice = useRef(null);
    const dictation = useDictation(box, (value) => void updateValue(value), {
        draftId: key,
        onDraft: (origin, transcript) => {
            if (!canKeepProfileDraft(person)) {
                return;
            }

            const saved = storedJSON(origin);

            if (saved?.status === "pending" || saved?.conversationId) {
                return;
            }

            const value = join(saved?.text ?? "", transcript, "").value;

            if (!storeJSON(origin, { ...saved, text: value })) {
                notify("warning", "This browser could not save the transcript to the draft.");
            }
        },
        onSend: (joined) => sendVoice.current?.(joined),
    });
    const recording = dictation.state === "recording";
    const transcribing = dictation.state === "transcribing";
    const ready = !busy && !transcribing && !problem && (retry || recording || text.trim() !== "");

    sendVoice.current = sendText;

    const submit = (event) => {
        event.preventDefault();

        if (transcribing) {
            return;
        }

        if (recording) {
            if (ready && !retry) {
                dictation.send();
            }

            return;
        }

        sendText(text);
    };

    return { dictation, recording, ready, submit };
}

function DraftPerch({ perchRef, bot, name, busy, focused, text }) {
    return html`<div class="profile-draft-perch">
        <div ref=${perchRef} class="profile-draft-perch-face" data-part="profile-draft-perch">
            <${Face}
                ...${faceOf(bot)}
                state=${busy ? "working" : "idle"}
                size=${44}
                label=${name}
                turnPitch=${focused && text.trim() ? 0.18 : 0}
            />
        </div>
        <div class="profile-draft-perch-meta">
            <span class="profile-draft-perch-name">${name}</span>
            ${bot.role && html`<span class="profile-draft-perch-role">${bot.role}</span>`}
        </div>
    </div>`;
}

function draftUpgrade({ view, person, key, text, modelPick }) {
    const handoff = upgrades.get(key);

    const upgrade = async (files = []) => {
        const retained = upgrades.get(key);

        if (
            sending.has(key) ||
            retained?.busy ||
            storedJSON(key)?.status === "pending" ||
            !canKeepProfileDraft(person)
        ) {
            return;
        }

        if (!retained && files.length === 0) {
            return;
        }

        const attempt = retained ?? {
            requestId: uid(),
            sourceDraft: JSON.stringify(storedJSON(key)),
            text,
            modelPick,
            files,
        };

        attempt.error = "";
        attempt.busy = true;
        upgrades.set(key, attempt);
        store.set({});

        try {
            await upgradeDraftSession({ view, person, key, attempt });
        } catch (failure) {
            attempt.error = failure?.message ?? "Could not prepare attachments.";
        } finally {
            attempt.busy = false;
            store.set({});
        }
    };

    const grabFiles = (list, event) => {
        const files = [...(list ?? [])];

        if (files.length > 0 && !handoff && storedJSON(key)?.status !== "pending") {
            event.preventDefault();
            void upgrade(files);
        }
    };

    return { handoff, upgrade, grabFiles };
}

function runDraftSelection(body, { key, person, readPreview, effectiveModel, editor }) {
    const command = draftSelectionCommand(body);

    if (!command) {
        return false;
    }

    const configure = (patch) => {
        if (!editor.updateModelPick(patch)) {
            throw new Error("The draft could not save this choice.");
        }
    };

    void Promise.resolve()
        .then(() =>
            command({
                agent: effectiveModel,
                fastAllowed: canKeepProfileDraft(person),
                open: (query) =>
                    openDraftModelPicker(key, readPreview, editor.updateModelPick, query),
                configure,
            }),
        )
        .then(
            () => editor.updateValue(""),
            (failure) => editor.showError(failure.message),
        );

    return true;
}

function DraftForm({ view, person, bot, readPreview, perchRef }) {
    const name = bot.name;
    const key = draftKey(person, view.anchor);
    const editor = useDraftEditor(key, person);
    const { saved, text, modelPick, error, opened, showError, reconcile, update, updateValue } =
        editor;
    const preview = readPreview();
    const effectiveModel = mergeDraftModel(preview?.info, modelPick);
    const { handoff, upgrade, grabFiles } = draftUpgrade({ view, person, key, text, modelPick });
    const box = useRef(null);
    const [focused, setFocused] = useState(false);
    const busy = sending.has(key) || handoff?.busy === true;
    const retry = saved?.status === "pending" ? saved : null;
    const locked = retry !== null || handoff !== undefined;
    const accepted = saved?.conversationId ?? opened;
    const problem = firstSendProblem(store.state.server);
    const { dictation, recording, ready, submit } = useDraftDictation({
        box,
        key,
        person,
        updateValue,
        text,
        busy,
        problem,
        retry,
        sendText: (body) => {
            if (
                !locked &&
                !busy &&
                runDraftSelection(body, { key, person, readPreview, effectiveModel, editor })
            ) {
                return;
            }

            submitAction({
                view,
                person,
                key,
                retry,
                text: body,
                modelPick,
                busy: busy || handoff !== undefined,
                showError,
                reconcile,
                getFromEl: () => perchRef?.current,
            });
        },
    });

    useEffect(() => {
        if (accepted && canKeepProfileDraft(person)) {
            openReceipt(view, key, accepted, perchRef?.current);
        }
    }, [view]);

    useEffect(() => fitDraftBox(box.current), [text, locked]);

    if (accepted) {
        return html`<footer class="composer-wrap">
            <button
                class="button primary"
                onClick=${() => openReceipt(view, key, accepted, perchRef?.current)}
            >
                Open session
            </button>
            <${DraftStatusLine} />
        </footer>`;
    }

    return html`<footer class="composer-wrap profile-draft-wrap" data-part="profile-draft">
        <${DraftPerch}
            perchRef=${perchRef}
            bot=${bot}
            name=${name}
            busy=${busy}
            focused=${focused}
            text=${text}
        />
        <${OnboardingReminder} />
        <form
            class=${`composer profile-draft ${recording ? "voice-recording" : ""}`}
            aria-busy=${busy}
            onSubmit=${submit}
            onDragOver=${(event) => event.preventDefault()}
            onDrop=${(event) => grabFiles(event.dataTransfer?.files, event)}
        >
            <${VoiceStrip} dictation=${dictation} />
            <${DraftMessageBox} ...${{ box, dictation, name, handoff, retry, text, locked, update, setFocused, submit, grabFiles }} />
            <div class="composer-row">
                <${DraftSendButton} ...${{ retry, busy, ready: ready && !handoff }} />
                <${DraftAttachmentButton} disabled=${busy || locked} upgrade=${upgrade} />
                <${ModelChip}
                    agent=${effectiveModel}
                    pending=${!preview && !effectiveModel?.model}
                    disabled=${busy || locked}
                    onOpen=${() => openDraftModelPicker(key, readPreview, editor.updateModelPick)}
                />
                <span class="grow"></span>
                <${DictationControls} dictation=${dictation} class="composer-mic" />
            </div>
        </form>
        <${DraftRecovery} ...${{ handoff, retry, busy, problem, error, saved, preview, upgrade }} />
        <${DraftStatusLine} />
    </footer>`;
}

function DraftRecovery({ handoff, retry, busy, problem, error, saved, preview, upgrade }) {
    const message = handoff?.error || problem || error || saved?.error || preview?.error;

    return html`<${DraftFeedback} busy=${busy} locked=${Boolean(retry)} error=${message} />
        ${handoff && !busy && html`<button class="button small profile-attachment-retry" onClick=${() => upgrade()}>Retry attachments</button>`}`;
}

function DraftMessageBox({
    box,
    dictation,
    name,
    handoff,
    retry,
    text,
    locked,
    update,
    setFocused,
    submit,
    grabFiles,
}) {
    return html`<textarea
                ref=${box}
                id="first-bot-message"
                rows="1"
                placeholder=${dictation.listening ? "Listening…" : `Message ${name}…`}
                value=${handoff?.text ?? retry?.text ?? text}
                readOnly=${locked}
                enterkeyhint=${coarse ? "enter" : "send"}
                onFocus=${() => setFocused(true)}
                onBlur=${() => setFocused(false)}
                onInput=${update}
                onKeyDown=${(event) => {
                    if (event.key === "Enter" && !event.shiftKey && !coarse && !composing(event)) {
                        event.preventDefault();
                        submit(event);
                    }
                }}
                onPaste=${(event) => grabFiles(event.clipboardData?.files, event)}
            ></textarea>`;
}

function DraftSendButton({ retry, busy, ready }) {
    const canRetry = retry && !busy;
    const label = canRetry ? "Retry" : "Send";
    const buttonClass = canRetry
        ? "button primary profile-retry"
        : `send-button ${ready ? "ready" : ""}`;
    const title = canRetry || coarse ? label : "Send (Enter)";
    const icon = busy
        ? html`<${Spinner} />`
        : html`<${Icon} name="send" size=${16} stroke=${2.4} />`;

    return html`<button
        type="submit"
        class=${buttonClass}
        aria-label=${label}
        title=${title}
        disabled=${!ready}
    >
        ${canRetry ? "Retry" : icon}
    </button>`;
}

function DraftAttachmentButton({ disabled, upgrade }) {
    const picker = useRef(null);

    return html`<button
                    type="button"
                    class="icon-button attach-button"
                    aria-label="Attach files"
                    title="Attach files (starts session)"
                    disabled=${disabled}
                    onClick=${() => picker.current?.click()}
                >
                    <${Icon} name="clip" size=${17} />
                </button>
                <input
                    ref=${picker}
                    type="file"
                    multiple
                    hidden
                    onChange=${(event) => {
                        const files = [...(event.currentTarget.files ?? [])];

                        event.currentTarget.value = "";

                        if (files.length > 0) {
                            void upgrade(files);
                        }
                    }}
                />`;
}

/**
 * A session's status line before it has a session: nothing used, nothing spent. It also fills the band beside an
 * iPhone's home indicator, which `.composer-wrap` leaves to the status line.
 */
function DraftStatusLine() {
    return html`<div class="status-line" data-part="status-line">
        <span class="context">
            <span class="word">context</span>
            <span class="meter ok" aria-hidden="true"><span style="width:0%"></span></span>
            <span class="num">0%</span>
        </span>
        <span><span class="num">$0.00</span></span>
    </div>`;
}

function DraftFeedback({ busy, locked, error }) {
    if (busy) {
        return html`<p class="profile-draft-feedback muted" role="status">Sending…</p>`;
    }

    const moveResolved = !store.state.onboarding?.omPlacement?.pending;

    if (error && !(moveResolved && isOmMoveError(error))) {
        return html`<p class="profile-draft-feedback error" role="alert">${error}</p>`;
    }

    if (locked) {
        return html`<p class="profile-draft-feedback muted" role="status">
            Send not confirmed. Retry sends the same message.
        </p>`;
    }

    return null;
}

export function ProfileDraft({ view }) {
    const { me, sessions, sessionsLoaded } = store.state;
    const person = me.id;
    const anchorSession = canKeepProfileDraft(person)
        ? sessions.find(({ id, bot }) => id === view.anchor && bot)
        : undefined;
    const bot = anchorSession?.bot;
    const readPreview = useBotModelInfo(view.anchor, bot);
    const workspace = draftWorkspace(anchorSession);
    const perchRef = useRef(null);

    const openSession = (id) => {
        launchBotFlight(perchRef.current, id, () => navigate(id));
    };

    return html`<${DraftHeader} anchor=${view.anchor} bot=${bot} workspace=${workspace} retired=${anchorSession?.botRetired === true} />
        <main class="scroller">
            ${
                bot
                    ? html`<${BotWorkspacePortada}
                          anchor=${view.anchor}
                          bot=${bot}
                          workspace=${workspace}
                          modelInfo=${readPreview()?.info}
                          onOpenSession=${openSession}
                      />`
                    : html`<p class="composer-wrap" role="status">
                          ${sessionsLoaded ? "This bot is not available here." : "Finding this bot…"}
                      </p>`
            }
        </main>
        ${
            bot &&
            html`<${DraftForm}
                key=${draftKey(person, view.anchor)}
                view=${view}
                person=${person}
                bot=${bot}
                readPreview=${readPreview}
                perchRef=${perchRef}
            />`
        }`;
}
