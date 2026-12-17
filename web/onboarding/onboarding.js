// First-run setup wizard (sf-stepper: one step per screen) and composer reminder card.
import { useEffect, useRef, useState } from "preact/hooks";
import { api, navigate, notify, store } from "../sessions/stream/store.js";
import { useBack } from "../shell/back.js";
import { composing, html, Icon, Loader, scrimPress } from "../shell/ui.js";
import {
    advanceOnboarding,
    closeOnboardingDone,
    connectHistory,
    connectSkillFolders,
    finishOnboardingLater,
    initOnboarding,
    isUnrestrictedOwner,
    defaultSelectedPacks,
    normalizeOmPlacement,
    ONBOARDING_STEPS,
    onboardingAvailable,
    restartOnboardingFromSettings,
    saveOmPlacement,
    setOnboardingOmPlacement,
    setWorkPlacement,
    startOnboarding,
    stepById,
    stepIndex,
} from "./state.js";
import {
    applySuggestions,
    isListedImageModel,
    PRESET_FIELDS,
    reconcileServerValues,
    savedChoices,
    savedFunctionModels,
    subagentModelsChanged,
    suggestFunctionModels,
} from "./model-presets.js";
import { OmPlacementBanner } from "./reminder.js";
import {
    BackgroundCamofoxBar,
    ErrorRetry,
    modelSpecKey,
    StepBrowser,
    StepDone,
    StepMemory,
    StepModel,
    StepOm,
    StepPhone,
    StepWhere,
} from "./steps.js";

export { initOnboarding, onboardingAvailable, restartOnboardingFromSettings };

const CAMOFOX_POLL_MS = 1000;
const CAMOFOX_POLL_RETRY_MS = 2000;

export function resolveOnboardingThinking(model, preferred) {
    const levels = Array.isArray(model?.levels) && model.levels.length > 0 ? model.levels : ["off"];

    if (preferred && levels.includes(preferred)) {
        return preferred;
    }

    if (model?.reasoning) {
        if (levels.includes("medium")) {
            return "medium";
        }

        const nonOff = levels.find((level) => level !== "off");

        if (nonOff) {
            return nonOff;
        }
    }

    return levels[0];
}

export function buildFunctionModelUpdates({
    defaultSpec,
    titleModelSpec,
    compactionModelSpec,
    compactionThinking,
    visionModelSpec,
    imageModelSpec,
    savedImageModel,
    imageProviders,
}) {
    const updates = [];

    if (titleModelSpec === "__off__") {
        updates.push({ titleModel: null });
    } else if (titleModelSpec || defaultSpec) {
        updates.push({ titleModel: titleModelSpec || defaultSpec });
    }

    updates.push({ compactionModel: compactionModelSpec || null });

    if (compactionThinking) {
        updates.push({ compactionThinking });
    }

    updates.push({ visionModel: visionModelSpec || null });

    // Sent only when changed: a saved or just-disconnected image model must not trigger a 400.
    const nextImage = imageModelSpec || null;

    if (
        imageModelSpec !== undefined &&
        nextImage !== (savedImageModel ?? null) &&
        (nextImage === null ||
            imageProviders === undefined ||
            isListedImageModel(imageProviders, nextImage))
    ) {
        updates.push({ imageModel: nextImage });
    }

    return updates;
}

/** Save step 1: the default model, the function models in one request, then subagent models on their own. */
async function saveModelStep({ selection, fn, compactionThinking, server }) {
    const { chosen } = selection;
    const { values, dirty } = fn;

    await selection.save();

    // One request: all of these are saved together, or none is.
    await api(
        "settings",
        Object.assign(
            {},
            ...buildFunctionModelUpdates({
                defaultSpec: `${chosen.provider}/${chosen.id}`,
                titleModelSpec: values.titleModel,
                compactionModelSpec: values.compactionModel,
                compactionThinking,
                visionModelSpec: values.visionModel,
                imageModelSpec: values.imageModel,
                savedImageModel: server?.imageModel,
                imageProviders: server?.imageProviders,
            }),
        ),
    );

    // The batch refuses subagentModels: it replaces the whole list, so only when locally edited or suggested.
    if (
        subagentModelsChanged(
            values.subagentModels,
            server?.subagentModels,
            dirty.has("subagentModels"),
        )
    ) {
        await api("settings", { subagentModels: values.subagentModels });
    }
}

async function refreshImageProviders() {
    try {
        const me = await api("me");
        const list = me?.server?.imageProviders;

        if (Array.isArray(list)) {
            store.set((state) => ({ server: { ...state.server, imageProviders: list } }));
        }
    } catch {
        // Keep the last known imageProviders if /api/me is briefly unavailable.
    }
}

function validPlacement(choice, dockerReady) {
    return choice === "host" || (choice === "docker" && dockerReady) ? choice : null;
}

function isWhereBlocked(capabilities, workPlacement) {
    return (
        !capabilities ||
        !validPlacement(workPlacement, Boolean(capabilities.where?.linuxEngineReachable))
    );
}

export function resolveInitialPlacement({ dockerReady, omPlacement }) {
    return validPlacement(omPlacement.pending ?? omPlacement.current ?? "docker", dockerReady);
}

export function resolveWorkerPlacement({ workPlacement, omPlacement }) {
    if (workPlacement === "host" || workPlacement === "docker") {
        return workPlacement;
    }

    return omPlacement.pending ?? omPlacement.current ?? "docker";
}

export function placementToSubmit({ omPlacement, selected }) {
    if (!selected) {
        return null;
    }

    const cancelling = selected === omPlacement.current && omPlacement.pending !== null;
    const moving = omPlacement.changeable && selected !== omPlacement.current;

    return cancelling || moving ? selected : null;
}

export function isContinueBlocked({
    busy,
    savedState,
    stepId,
    usableModelsCount,
    selectedModelKey,
    omSessionId,
    capabilities,
    workPlacement,
    packs,
}) {
    return (
        busy !== null ||
        savedState === null ||
        (stepId === "model" &&
            (usableModelsCount === 0 || !selectedModelKey || omSessionId === null)) ||
        (stepId === "where" && isWhereBlocked(capabilities, workPlacement)) ||
        (stepId === "memory" && !capabilities) ||
        (stepId === "om" && packs === null)
    );
}

function useSetupDefault(models, saved, om) {
    const [pick, setPick] = useState({});
    const usable = models.filter((model) => !model.signIn);
    // The global default is authoritative even when the original Om has its own pin.
    const fallback = saved ?? om ?? usable[0];
    const key =
        pick.key ?? (fallback && modelSpecKey(fallback.provider, fallback.modelId ?? fallback.id));
    const chosen = usable.find((model) => modelSpecKey(model.provider, model.id) === key);
    const thinking = resolveOnboardingThinking(chosen, pick.thinking ?? saved?.thinkingLevel);
    const speed = pick.speed ?? saved?.speed ?? "normal";

    const save = async () => {
        const changed =
            saved?.provider !== chosen.provider ||
            saved.modelId !== chosen.id ||
            (pick.thinking !== undefined && saved.thinkingLevel !== thinking);

        if (changed || pick.speed !== undefined) {
            const pair = { provider: chosen.provider, modelId: chosen.id, thinkingLevel: thinking };

            await api("settings", {
                defaultModel: { ...(changed ? pair : {}), speed: pick.speed },
            });
        }

        setPick({});
    };

    return {
        chosen,
        key,
        thinking,
        speed,
        save,
        change: (patch) => setPick((current) => ({ ...current, ...patch })),
    };
}

/**
 * Step 1's function models, with same-provider suggestions for the fields the owner has not chosen. On a re-run with
 * a saved default, nothing is suggested until another primary model is picked.
 */
function useFunctionModels(selection, models, server) {
    const [values, setValues] = useState(() => savedFunctionModels(server));
    const touched = useRef(null);
    const dirty = useRef(new Set());
    const savedKey = useRef(server?.defaultModel ? selection.key : undefined);
    const suggestions = suggestFunctionModels({
        primary: selection.chosen,
        models,
        imageProviders: server?.imageProviders,
    });
    const suggestionKey = JSON.stringify(suggestions ?? null);
    const serverKey = JSON.stringify(savedFunctionModels(server));

    touched.current ??= savedChoices(server);

    useEffect(() => {
        setValues((current) => reconcileServerValues(current, server, dirty.current));
    }, [serverKey]);

    useEffect(() => {
        if (selection.key === savedKey.current) {
            return;
        }

        savedKey.current = undefined;
        setValues((current) => {
            const next = applySuggestions(current, suggestions, touched.current);

            if (next !== current) {
                for (const field of [...PRESET_FIELDS, "subagentModels"]) {
                    if (JSON.stringify(next[field]) !== JSON.stringify(current[field])) {
                        dirty.current.add(field);
                    }
                }
            }

            return next;
        });
    }, [selection.key, suggestionKey]);

    const pick = (field) => (value) => {
        touched.current.add(field);
        dirty.current.add(field);
        setValues((current) => ({ ...current, [field]: value }));
    };

    return {
        values,
        pick,
        dirty: dirty.current,
        subagentSuggestion: suggestions?.subagentModels ?? [],
    };
}

function useDetected(active, endpoint) {
    const [data, setData] = useState(null);
    const [choices, setChoices] = useState({});

    useEffect(() => {
        if (!active) {
            setData(null);

            return;
        }

        const controller = new AbortController();

        api(endpoint, undefined, { signal: controller.signal })
            .then(setData)
            .catch(() => {}); // Older servers have no discovery endpoint.

        return () => controller.abort();
    }, [active, endpoint]);

    const candidates = (data?.candidates ?? []).map((c) => ({
        ...c,
        checked: choices[c.path] ?? false,
    }));

    return {
        data,
        candidates,
        toggle: (path, checked) => setChoices({ ...choices, [path]: checked }),
    };
}

function usePriorChats(active) {
    const detected = useDetected(active, "external-history/detect");
    const [connected, setConnected] = useState(false);

    return {
        ...detected,
        save: async () => setConnected((await connectHistory(detected.candidates)) || connected),
        connected,
    };
}

function togglePack(prev, id) {
    const next = new Set(prev);

    if (next.has(id)) {
        next.delete(id);
    } else {
        next.add(id);
    }

    return next;
}

function OnboardingWizard() {
    const { onboarding, models, modelRefresh, auth, server, conversationId } = store.state;
    const savedState = onboarding.state;
    const doneScreen = onboarding.doneScreen === true;
    const currentStepId = savedState?.step ?? "model";
    const step = stepById(currentStepId);
    const idx = stepIndex(currentStepId);
    const isLast = idx === ONBOARDING_STEPS.length - 1;
    const progressPct = Math.round(((idx + 1) / ONBOARDING_STEPS.length) * 100);
    const supervised = server?.supervised === true;

    const dialogRef = useRef(null);
    const bodyRef = useRef(null);
    const startingRef = useRef(false);
    const camofoxStartedRef = useRef(false);
    const prevAuthRef = useRef(Boolean(auth));
    const lastBuildRef = useRef(server?.build ?? null);

    const [startError, setStartError] = useState("");
    const [stepError, setStepError] = useState("");
    const [busy, setBusy] = useState(null); // null | "continue" | "skip" | "back" | "later"

    // Step 1: providers, default model + reasoning, and function models
    const [providers, setProviders] = useState(null);
    const [providersLoading, setProvidersLoading] = useState(false);
    const [providersError, setProvidersError] = useState("");
    const selection = useSetupDefault(models, server.defaultModel, onboarding.omModel);
    const fn = useFunctionModels(selection, models, server);
    const [compactionThinking, setCompactionThinking] = useState(
        () => store.state.server?.compactionThinking ?? "",
    );

    // Shared capabilities (`where`, `browser`, `memory`, `phone`)
    const [capabilities, setCapabilities] = useState(null);
    const [capLoading, setCapLoading] = useState(false);
    const [capError, setCapError] = useState("");

    // Step 2: placement error (explicit placement lives in `store.state.onboarding.workPlacement`)
    const [omPlacementError, setOmPlacementError] = useState("");

    // Step 3: Camofox status shared across screens
    const [camofoxStatus, setCamofoxStatus] = useState(null);
    const [camofoxBusy, setCamofoxBusy] = useState(false);

    // Step 4: memory choice
    const [memoryChoice, setMemoryChoice] = useState("samskara");
    const [memoryTouched, setMemoryTouched] = useState(false);
    const priorChats = usePriorChats(currentStepId === "memory");

    // Step 5: Om and optional bot packs
    const [packs, setPacks] = useState(null);
    const [omLoading, setOmLoading] = useState(false);
    const [omError, setOmError] = useState("");
    const [selectedPacks, setSelectedPacks] = useState(() => new Set());
    const [packsTouched, setPacksTouched] = useState(false);
    const [skippedPacks, setSkippedPacks] = useState(false);
    const [packReceipt, setPackReceipt] = useState(null);
    const detectedSkills = useDetected(currentStepId === "om", "skill-folders/detect");

    // Focus the dialog on mount.
    useEffect(() => {
        const before = document.activeElement;

        dialogRef.current?.focus({ preventScroll: true });

        return () => {
            if (before?.isConnected) {
                before.focus({ preventScroll: true });
            }
        };
    }, []);

    // Scroll body to top and clear transient step errors when switching steps.
    useEffect(() => {
        setStepError("");
        setOmPlacementError("");
        bodyRef.current?.scrollTo(0, 0);
    }, [currentStepId, doneScreen]);

    // Claim a fresh setup run (`show: true, state: null`) immediately before any sign-in or edit.
    const claimStart = async () => {
        if (startingRef.current) {
            return;
        }

        startingRef.current = true;
        setStartError("");

        try {
            await startOnboarding();
        } catch (error) {
            setStartError(error?.message ?? "Could not start setup.");
        } finally {
            startingRef.current = false;
        }
    };

    useEffect(() => {
        if (!doneScreen && savedState === null && !startingRef.current && startError === "") {
            void claimStart();
        }
    }, [doneScreen, savedState, startError]);

    // Load capabilities (used by steps 2, 3, 4, 5, 6 and done summary).
    const loadCapabilities = async () => {
        setCapLoading(true);
        setCapError("");

        try {
            const data = await api("onboarding/capabilities");

            setCapabilities(data);
            setOnboardingOmPlacement(normalizeOmPlacement(data?.where));

            // Samskara is only suggested on a new install, one with nothing but Om.
            // Anywhere else the screen starts at what is there, so a repeated setup changes nothing.
            if (!memoryTouched) {
                const done = onboarding.state?.done ?? [];
                const isNew =
                    store.state.sessionsLoaded &&
                    !store.state.sessions.some(({ id }) => id !== onboarding.omSessionId);
                const enabled = data?.memory?.samskaraEnabled === true;
                const bundled = data?.memory?.samskaraBundled === true;
                const suggest = isNew && bundled && !done.includes("memory");

                setMemoryChoice(enabled || suggest ? "samskara" : "builtin");
            }
        } catch (error) {
            setCapError(error?.message ?? "Could not check server capabilities.");
        } finally {
            setCapLoading(false);
        }
    };

    useEffect(() => {
        const build = server?.build ?? null;
        const reconnected = build !== null && build !== lastBuildRef.current;

        if (reconnected) {
            lastBuildRef.current = build;
        }

        if (
            savedState !== null &&
            ((capabilities === null && !capLoading && capError === "") || reconnected)
        ) {
            void loadCapabilities();
        }
    }, [savedState, capabilities, capLoading, capError, server?.build]);

    // Load providers on step 1 and reload when models or sign-in state changes.
    const loadProviders = async () => {
        setProvidersLoading(true);
        setProvidersError("");

        try {
            setProviders(await api("providers"));
            void refreshImageProviders();
        } catch (error) {
            setProvidersError(error?.message ?? "Could not load providers.");
        } finally {
            setProvidersLoading(false);
        }
    };

    useEffect(() => {
        if (savedState !== null && !doneScreen && currentStepId === "model") {
            void loadProviders();
        }
    }, [savedState !== null, doneScreen, currentStepId, models, modelRefresh.result]);

    useEffect(() => {
        const hadAuth = prevAuthRef.current;

        prevAuthRef.current = Boolean(auth);

        if (hadAuth && !auth && currentStepId === "model") {
            void loadProviders();
        }
    }, [auth, currentStepId]);

    // Load bot packs when entering step 5 (`om`).
    const loadOmStep = async () => {
        setOmLoading(true);
        setOmError("");

        try {
            const packsRes = await api("bot-packs");
            const loadedPacks = Array.isArray(packsRes?.packs) ? packsRes.packs : [];

            setPacks(loadedPacks);

            if (!packsTouched && !skippedPacks) {
                const done = onboarding.state?.done ?? [];
                const isNew =
                    !done.includes("om") &&
                    store.state.sessionsLoaded &&
                    !store.state.sessions.some(({ id }) => id !== onboarding.omSessionId);
                const defaults = defaultSelectedPacks(loadedPacks, { isNew });

                if (defaults.size > 0) {
                    setSelectedPacks(defaults);
                }
            }
        } catch (error) {
            setOmError(error?.message ?? "Could not load Om setup options.");
        } finally {
            setOmLoading(false);
        }
    };

    useEffect(() => {
        if (savedState !== null && !doneScreen && currentStepId === "om") {
            void loadOmStep();

            if (camofoxStatus === null) {
                api("camofox")
                    .then((next) => setCamofoxStatus(next))
                    .catch(() => {});
            }
        }
    }, [savedState !== null, doneScreen, currentStepId]);

    // Background poll for Camofox while installing on any screen other than `browser` (which mounts CamofoxSettings).
    const backgroundPollCamofox =
        camofoxStatus?.state === "installing" && (doneScreen || currentStepId !== "browser");

    useEffect(() => {
        if (!backgroundPollCamofox) {
            return undefined;
        }

        let stopped = false;
        let timer = 0;
        let controller = null;

        const pause = () => {
            clearTimeout(timer);
            timer = 0;
            controller?.abort();
            controller = null;
        };

        const schedule = (delay) => {
            clearTimeout(timer);
            timer = 0;

            if (!stopped && !document.hidden) {
                timer = setTimeout(tick, delay);
            }
        };

        const tick = async () => {
            timer = 0;

            if (stopped || document.hidden) {
                return;
            }

            const current = new AbortController();

            controller = current;

            try {
                const next = await api("camofox", undefined, { signal: current.signal });

                if (stopped) {
                    return;
                }

                if (next.state === "installed" && camofoxStartedRef.current) {
                    camofoxStartedRef.current = false;

                    if (!next.enabled) {
                        try {
                            await api("extensions/camofox.ts", { enabled: true });
                            setCamofoxStatus({ ...next, enabled: true });

                            return;
                        } catch {
                            // Leave installed · not enabled so the owner can enable it explicitly.
                        }
                    }
                } else if (next.state !== "installing") {
                    camofoxStartedRef.current = false;
                }

                setCamofoxStatus(next);

                if (next.state === "installing") {
                    schedule(CAMOFOX_POLL_MS);
                }
            } catch (error) {
                if (stopped || error?.name === "AbortError") {
                    return;
                }

                schedule(CAMOFOX_POLL_RETRY_MS);
            } finally {
                if (controller === current) {
                    controller = null;
                }
            }
        };

        const onVisibility = () => {
            if (document.hidden) {
                pause();
            } else if (!controller && !timer) {
                schedule(0);
            }
        };

        document.addEventListener("visibilitychange", onVisibility);
        schedule(CAMOFOX_POLL_MS);

        return () => {
            stopped = true;
            pause();
            document.removeEventListener("visibilitychange", onVisibility);
        };
    }, [backgroundPollCamofox]);

    const dockerReady = Boolean(capabilities?.where?.linuxEngineReachable);
    const omPlacement = onboarding.omPlacement ?? normalizeOmPlacement(capabilities?.where);
    const selectedWherePlacement =
        onboarding.workPlacement !== null
            ? validPlacement(onboarding.workPlacement, dockerReady)
            : resolveInitialPlacement({ dockerReady, omPlacement });
    const workerPlacement = resolveWorkerPlacement({
        workPlacement: onboarding.workPlacement,
        omPlacement,
    });

    const startCamofoxInline = async () => {
        if (camofoxBusy) {
            return;
        }

        setCamofoxBusy(true);
        camofoxStartedRef.current = true;

        try {
            const next = await api("camofox/install", {});

            setCamofoxStatus(next);
        } catch (error) {
            camofoxStartedRef.current = false;
            notify("error", error?.message ?? "Could not start Camofox install.");
        } finally {
            setCamofoxBusy(false);
        }
    };

    const enableCamofoxInline = async () => {
        if (camofoxBusy) {
            return;
        }

        setCamofoxBusy(true);

        try {
            await api("extensions/camofox.ts", { enabled: true });
            setCamofoxStatus((prev) => (prev ? { ...prev, enabled: true } : prev));
        } catch (error) {
            notify("error", error?.message ?? "Could not enable Camofox.");
        } finally {
            setCamofoxBusy(false);
        }
    };

    const handleFinishLater = async () => {
        if (busy !== null) {
            return;
        }

        if (doneScreen) {
            closeOnboardingDone();

            return;
        }

        setBusy("later");
        setStepError("");

        try {
            await finishOnboardingLater();
        } catch (error) {
            setStepError(error?.message ?? "Could not pause setup.");
        } finally {
            setBusy(null);
        }
    };

    const handleBack = async () => {
        if (busy !== null || idx === 0) {
            return;
        }

        setBusy("back");
        setStepError("");

        try {
            await advanceOnboarding(step.id, "back");
        } catch (error) {
            setStepError(error?.message ?? "Could not go back.");
        } finally {
            setBusy(null);
        }
    };

    const handleSkip = async () => {
        if (busy !== null || step.required) {
            return;
        }

        setBusy("skip");
        setStepError("");

        try {
            await advanceOnboarding(step.id, "skip");

            if (step.id === "where") {
                setWorkPlacement(null);
            }
        } catch (error) {
            setStepError(error?.message ?? "Could not skip this step.");
        } finally {
            setBusy(null);
        }
    };

    const handleContinue = async () => {
        if (busy !== null || savedState === null) {
            return;
        }

        setBusy("continue");
        setStepError("");
        setOmPlacementError("");

        try {
            if (step.id === "model") {
                const { chosen } = selection;

                if (!chosen || onboarding.omSessionId === null) {
                    setStepError("Sign in to a provider and choose an available default model.");

                    return;
                }

                await saveModelStep({ selection, fn, compactionThinking, server });
            } else if (step.id === "where") {
                const target = placementToSubmit({
                    omPlacement,
                    selected: selectedWherePlacement,
                });

                if (target) {
                    try {
                        await saveOmPlacement(target);
                    } catch (error) {
                        setOmPlacementError(error?.message ?? "Could not save Om's placement.");

                        if (error?.status === 409) {
                            void loadCapabilities();
                        }

                        return;
                    }
                }
            } else if (step.id === "memory") {
                if (!capabilities) {
                    setStepError(capError || "Wait for memory options to finish loading.");

                    return;
                }

                await api("extensions/nadi-samskara.ts", { enabled: memoryChoice === "samskara" });
                setCapabilities((prev) => ({
                    ...prev,
                    memory: { ...prev.memory, samskaraEnabled: memoryChoice === "samskara" },
                }));
                await priorChats.save();
            } else if (step.id === "om") {
                const packsToInstall = skippedPacks ? [] : [...selectedPacks];
                const receipt = await api("bot-packs", {
                    packs: packsToInstall,
                    placement: workerPlacement,
                    setupOm: true,
                });

                await connectSkillFolders(detectedSkills.candidates).catch(() => {});
                setPackReceipt(receipt);
                setPacksTouched(true);
                setSelectedPacks(new Set());
            }

            await advanceOnboarding(step.id, "continue");
        } catch (error) {
            if (step.id === "om") {
                void loadOmStep();
            }

            setStepError(error?.message ?? "Could not save setup progress.");
        } finally {
            setBusy(null);
        }
    };

    const finishDone = () => {
        closeOnboardingDone();

        if (conversationId === null && onboarding.omSessionId !== null) {
            navigate(onboarding.omSessionId);
        }
    };

    // Browser back moves back a step, closes the Done summary, or pauses setup.
    const backActionRef = useRef(null);

    backActionRef.current = () => {
        if (doneScreen) {
            finishDone();
        } else if (idx > 0 && savedState !== null) {
            void handleBack();
        } else {
            void handleFinishLater();
        }
    };

    useBack(true, () => backActionRef.current?.());

    // Bubble-phase Escape so stacked sub-sheets and inline AuthDialog handle it first.
    const escActionRef = useRef(null);

    escActionRef.current = () => {
        if (doneScreen) {
            finishDone();
        } else {
            void handleFinishLater();
        }
    };

    useEffect(() => {
        const onKey = (event) => {
            if (event.key === "Escape" && !event.defaultPrevented && !composing(event)) {
                escActionRef.current?.();
            }
        };

        addEventListener("keydown", onKey);

        return () => removeEventListener("keydown", onKey);
    }, []);

    const continueBlocked = isContinueBlocked({
        busy,
        savedState,
        stepId: step.id,
        usableModelsCount: Number(Boolean(selection.chosen)),
        selectedModelKey: selection.key,
        omSessionId: onboarding.omSessionId,
        capabilities,
        workPlacement: selectedWherePlacement,
        packs,
    });

    const showBgCamofox = !doneScreen && step.id !== "browser" && step.id !== "om";
    const showPendingRestartBar =
        !doneScreen && step.id !== "where" && Boolean(omPlacement.pending);

    const renderBody = () => {
        if (doneScreen) {
            return html`<${StepDone}
                onboardingState=${savedState}
                historyConnected=${priorChats.connected}
                omModel=${server.defaultModel}
                workPlacement=${workerPlacement}
                omPlacement=${omPlacement}
                capabilities=${capabilities}
                camofoxStatus=${camofoxStatus}
                memoryChoice=${memoryChoice}
                packReceipt=${packReceipt}
                supervised=${supervised}
            />`;
        }

        if (savedState === null) {
            return html`<div class="tg-section">
                ${
                    startError
                        ? html`<${ErrorRetry} message=${startError} onRetry=${claimStart} />`
                        : html`<${Loader} label="Starting setup" />`
                }
            </div>`;
        }

        switch (step.id) {
            case "model":
                return html`<${StepModel}
                    providers=${providers}
                    providersLoading=${providersLoading}
                    providersError=${providersError}
                    onReloadProviders=${loadProviders}
                    models=${models}
                    selectedModelKey=${selection.key}
                    selectedThinking=${selection.thinking}
                    speed=${selection.speed}
                    onChange=${selection.change}
                    titleModelSpec=${fn.values.titleModel}
                    onSelectTitleModel=${fn.pick("titleModel")}
                    compactionModelSpec=${fn.values.compactionModel}
                    onSelectCompactionModel=${fn.pick("compactionModel")}
                    compactionThinking=${compactionThinking}
                    onSelectCompactionThinking=${setCompactionThinking}
                    visionModelSpec=${fn.values.visionModel}
                    onSelectVisionModel=${fn.pick("visionModel")}
                    moreModels=${{
                        imageProviders: server?.imageProviders ?? [],
                        imageModelSpec: fn.values.imageModel,
                        onSelectImageModel: fn.pick("imageModel"),
                        subagentModels: fn.values.subagentModels,
                        subagentSuggestion: fn.subagentSuggestion,
                        onSetSubagentModels: fn.pick("subagentModels"),
                    }}
                    omSessionId=${onboarding.omSessionId}
                />`;

            case "where":
                return html`<${StepWhere}
                    capabilities=${capabilities}
                    capLoading=${capLoading}
                    capError=${capError}
                    onRecheck=${loadCapabilities}
                    omPlacement=${omPlacement}
                    workPlacement=${selectedWherePlacement}
                    onPickWorkPlacement=${(next) => {
                        setWorkPlacement(next);
                        setOmPlacementError("");
                    }}
                    omPlacementError=${omPlacementError}
                    supervised=${supervised}
                />`;

            case "browser":
                return html`<${StepBrowser}
                    capabilities=${capabilities}
                    capLoading=${capLoading}
                    capError=${capError}
                    onRecheck=${loadCapabilities}
                    workPlacement=${workerPlacement}
                    camofoxStatus=${camofoxStatus}
                    onCamofoxStatus=${setCamofoxStatus}
                    onCamofoxInstallStart=${() => {
                        camofoxStartedRef.current = true;
                    }}
                    onCamofoxExtensionChange=${() => {
                        setCamofoxStatus((prev) => (prev ? { ...prev, enabled: true } : prev));
                    }}
                />`;

            case "memory":
                return html`<${StepMemory}
                    priorChats=${priorChats}
                    capabilities=${capabilities}
                    capError=${capError}
                    onRecheck=${loadCapabilities}
                    memoryChoice=${memoryChoice}
                    onPickMemory=${(next) => {
                        setMemoryTouched(true);
                        setMemoryChoice(next);
                    }}
                />`;

            case "om":
                return html`<${StepOm}
                    omLoading=${omLoading}
                    omError=${omError}
                    onReloadOm=${loadOmStep}
                    packs=${packs}
                    selectedPacks=${selectedPacks}
                    onTogglePack=${(id) => {
                        setPacksTouched(true);
                        setSelectedPacks((prev) => togglePack(prev, id));
                        setSkippedPacks(false);
                    }}
                    skippedPacks=${skippedPacks}
                    onSkipPacks=${(skip) => {
                        setPacksTouched(true);

                        if (skip) {
                            setSelectedPacks(new Set());
                        }

                        setSkippedPacks(skip);
                    }}
                    workPlacement=${workerPlacement}
                    capabilities=${capabilities}
                    camofoxStatus=${camofoxStatus}
                    camofoxBusy=${camofoxBusy}
                    onStartCamofox=${startCamofoxInline}
                    onEnableCamofox=${enableCamofoxInline}
                    packReceipt=${packReceipt}
                    detectedSkills=${detectedSkills}
                />`;

            case "phone":
                return html`<${StepPhone}
                    capabilities=${capabilities}
                    capError=${capError}
                    onRecheck=${loadCapabilities}
                    packReceipt=${packReceipt}
                />`;

            default:
                return null;
        }
    };

    const heading = doneScreen ? "Nadi is ready" : step.title;

    return html`<div
        class="overlay onb-overlay"
        data-part="scrim"
        data-for="onboarding"
        onMouseDown=${scrimPress(() => (doneScreen ? finishDone() : void handleFinishLater()))}
    >
        <section
            class="sheet onb-sheet"
            data-part="sheet"
            data-sheet="onboarding"
            role="dialog"
            aria-modal="true"
            aria-label=${heading}
            tabindex="-1"
            ref=${dialogRef}
        >
            <header class="sheet-head" data-part="sheet-head">
                <div class="grip" aria-hidden="true"></div>
                ${
                    !doneScreen && idx > 0 && savedState !== null
                        ? html`<button
                              type="button"
                              class="icon-button sheet-back"
                              aria-label="Back"
                              disabled=${busy !== null}
                              onClick=${handleBack}
                          >
                              <${Icon} name="back" size=${18} />
                          </button>`
                        : html`<span
                              class="nadi-mark onb-head-mark"
                              style="--mark-h:18px"
                              aria-hidden="true"
                          ></span>`
                }
                <h2>${heading}</h2>
                ${
                    doneScreen
                        ? html`<span class="mono small ok">saved</span>`
                        : html`<span class="sessions-count">
                              ${idx + 1}/${ONBOARDING_STEPS.length}
                          </span>`
                }
            </header>
            ${
                !doneScreen &&
                html`<div
                    class="meter onb-progress"
                    role="progressbar"
                    aria-label="Setup progress"
                    aria-valuemin="1"
                    aria-valuemax=${String(ONBOARDING_STEPS.length)}
                    aria-valuenow=${String(idx + 1)}
                >
                    <span style=${`width:${progressPct}%`}></span>
                </div>`
            }
            ${showBgCamofox && html`<${BackgroundCamofoxBar} status=${camofoxStatus} />`}
            ${
                showPendingRestartBar &&
                html`<${OmPlacementBanner}
                    placement=${omPlacement}
                    supervised=${supervised}
                    compact=${true}
                />`
            }
            <div class="sheet-body" data-part="sheet-body" ref=${bodyRef}>
                ${stepError && html`<div class="error-box small" role="alert">${stepError}</div>`}
                ${renderBody()}
            </div>
            <footer class="onb-foot">
                ${
                    doneScreen
                        ? html`<div class="sheet-actions onb-foot-end">
                              <button
                                  type="button"
                                  class="button primary"
                                  onClick=${finishDone}
                              >
                                  Done
                              </button>
                          </div>`
                        : html`<button
                                  type="button"
                                  class="text-action onb-later"
                                  disabled=${busy !== null}
                                  onClick=${handleFinishLater}
                              >
                                  ${busy === "later" ? "Saving…" : "Finish later"}
                              </button>
                              <div class="sheet-actions">
                                  ${
                                      !step.required &&
                                      html`<button
                                          type="button"
                                          class="button"
                                          disabled=${busy !== null || savedState === null}
                                          onClick=${handleSkip}
                                      >
                                          ${busy === "skip" ? "Skipping…" : "Skip"}
                                      </button>`
                                  }
                                  <button
                                      type="button"
                                      class="button primary"
                                      disabled=${continueBlocked}
                                      onClick=${handleContinue}
                                  >
                                      ${
                                          busy === "continue"
                                              ? isLast
                                                  ? "Finishing…"
                                                  : "Saving…"
                                              : isLast
                                                ? "Finish"
                                                : "Continue"
                                      }
                                  </button>
                              </div>`
                }
            </footer>
        </section>
    </div>`;
}

/** Mounted in `App`: renders the setup modal only for the unrestricted owner when open. */
export function OnboardingHost() {
    const { me, onboarding } = store.state;

    if (!isUnrestrictedOwner(me) || !onboarding?.open) {
        return null;
    }

    return html`<${OnboardingWizard} />`;
}
