import { tabPanelId } from "/shell/controls.js";
import { ArtifactPreviewSheet } from "./artifacts.js";
import { STARTER_MARKDOWN, clampConcurrency, isLiveRun, normalizeSettings } from "./model.js";
import { RunsView } from "./runs-view.js";
import { SettingsSheet } from "./settings-sheet.js";
import { SuitesView } from "./suites-view.js";

export const nadiApi = 1;

const POLL_MS = 2000;
const INITIAL_SETTINGS = {
    open: false,
    supported: true,
    data: { evalsRoot: "", repoRoots: [], concurrency: 1 },
    error: "",
    saved: false,
};

const isAbort = (err) => err?.name === "AbortError";
const isUnsupported = (err) => err?.status === 404 || err?.status === 405;
const fetchRunById = (nadi, id, signal) =>
    nadi.api(`runs/${encodeURIComponent(id)}`, undefined, signal ? { signal } : undefined);

async function fetchEvalLists(nadi, signal) {
    const opts = signal ? { signal } : undefined;
    const [tplData, runData] = await Promise.all([
        nadi.api("templates", undefined, opts),
        nadi.api("runs", undefined, opts),
    ]);
    const runs = [...(runData?.runs ?? [])].sort(
        (a, b) => new Date(b.createdAt ?? 0).getTime() - new Date(a.createdAt ?? 0).getTime(),
    );

    return {
        templates: tplData?.templates ?? [],
        defaultConvId: tplData?.defaultConversationId ?? null,
        runs,
    };
}

async function fetchEvalSettings(nadi, signal) {
    try {
        const data = await nadi.api("settings", undefined, signal ? { signal } : undefined);

        return { supported: true, settings: normalizeSettings(data?.settings), error: "" };
    } catch (err) {
        if (isAbort(err)) {
            throw err;
        }

        return isUnsupported(err)
            ? { supported: false, settings: null, error: "" }
            : {
                  supported: false,
                  settings: null,
                  error: err?.message ?? "Failed to load eval settings.",
              };
    }
}

function usePoll(nadi, enabled, pollFn, deps) {
    nadi.useEffect(() => {
        if (!enabled) {
            return undefined;
        }

        let active = true;
        let timer = null;
        let ctrl = null;

        const tick = async () => {
            ctrl = new AbortController();

            try {
                if ((await pollFn(ctrl.signal)) && active) {
                    timer = setTimeout(() => void tick(), POLL_MS);
                }
            } catch {
                if (active && !ctrl.signal.aborted) {
                    timer = setTimeout(() => void tick(), POLL_MS);
                }
            }
        };

        timer = setTimeout(() => void tick(), POLL_MS);

        return () => {
            active = false;
            clearTimeout(timer);
            ctrl?.abort();
        };
    }, deps);
}

function runAction(setters, report, fn) {
    setters.setBusy(true);
    report("");

    return fn()
        .catch((err) => report(err?.message ?? "Request failed."))
        .finally(() => setters.setBusy(false));
}

function saveSettingsAction(nadi, setters, payload) {
    setters.setBusy(true);
    setters.setSettingsState((p) => ({ ...p, error: "", saved: false }));
    void nadi
        .api("settings", payload)
        .then((res) => {
            const next = normalizeSettings(res?.settings ?? payload);

            setters.setSettingsState((p) => ({
                ...p,
                supported: true,
                data: next,
                error: "",
                saved: true,
            }));
            setters.setPreviewConcurrency(next.concurrency);
            nadi.notify("info", "Eval settings saved");
        })
        .catch((err) =>
            setters.setSettingsState((p) => ({
                ...p,
                error: err?.message ?? "Could not save settings.",
            })),
        )
        .finally(() => setters.setBusy(false));
}

function createSuiteActions(nadi, state, setters) {
    const saveTemplate = async (payload) => {
        const res = await nadi.api("templates", payload);

        if (res?.template?.revision && res?.requiresEV1b?.length > 0) {
            setters.setEv1bByRevision((p) => ({ ...p, [res.template.revision]: res.requiresEV1b }));
        }

        setters.applyLists(await fetchEvalLists(nadi));
        nadi.notify("info", "Suite saved");
    };

    return {
        saveSuite: () =>
            void runAction(
                setters,
                (msg) => setters.setErr("save", msg),
                async () => {
                    await saveTemplate({
                        name: state.draft.name.trim(),
                        markdown: state.draft.markdown,
                    });
                    setters.setDraft(null);
                },
            ),
        saveSuiteInline: (payload) =>
            void runAction(
                setters,
                (msg) => setters.setErr("save", msg),
                () => saveTemplate(payload),
            ),
        previewSuite: (suite) =>
            void runAction(
                setters,
                (msg) => setters.setErr("preview", msg),
                async () => {
                    const convId = nadi.conversationId() ?? state.defaultConvId ?? undefined;
                    const res = await nadi.api("preview", {
                        templateId: suite.id,
                        templateRevision: suite.revision,
                        concurrency: state.previewConcurrency,
                        ...(convId !== undefined ? { conversationId: String(convId) } : {}),
                    });

                    setters.applyLists(await fetchEvalLists(nadi));
                    setters.setTab("runs");
                    setters.setSelectedRunId(res.run.id);
                },
            ),
        setPreviewConcurrency: (val) => setters.setPreviewConcurrency(clampConcurrency(val)),
        newSuite: (source) => {
            setters.setErr("save", "");
            setters.setDraft({
                isNew: true,
                name: source ? `${source.name.slice(0, 43)}-copy` : "",
                markdown: source?.markdown ?? STARTER_MARKDOWN,
            });
        },
        changeDraft: (field, val) => setters.setDraft((c) => ({ ...c, [field]: val })),
        cancelEdit: () => setters.setDraft(null),
    };
}

async function reloadRunAndLists(nadi, runId, setters) {
    const [d, l] = await Promise.all([fetchRunById(nadi, runId), fetchEvalLists(nadi)]);

    setters.applyRunDetail(runId, d);
    setters.applyLists(l);
}

const runEndpoint = (id, suffix) => `runs/${encodeURIComponent(id)}/${suffix}`;

function rememberCaseLabel(nadi, setters, runId, arm, index, label) {
    setters.setLocalCaseLabels((labels) => {
        const byArm = labels[runId];

        return { ...labels, [runId]: { ...byArm, [arm]: { ...byArm?.[arm], [index]: label } } };
    });
    nadi.notify("info", "Label noted for this view; save overall verdict under Run details.");
}

function rateCaseAction(nadi, state, setters, caseIndex, label, challengerArm) {
    const runId = state.selectedRunId;
    const keepLocal = () =>
        rememberCaseLabel(nadi, setters, runId, challengerArm ?? "", caseIndex, label);

    return void runAction(
        setters,
        (msg) => setters.setRunError(runId, msg),
        async () => {
            if (state.unavailable["case-rating"]) {
                keepLocal();

                return;
            }

            try {
                await nadi.api(runEndpoint(runId, "case-rating"), {
                    caseIndex,
                    challengerArm: challengerArm ?? undefined,
                    label,
                });
            } catch (err) {
                if (!isUnsupported(err)) {
                    throw err;
                }

                setters.markUnavailable("case-rating");
                keepLocal();

                return;
            }

            await reloadRunAndLists(nadi, runId, setters);
        },
    );
}

function createRunActions(nadi, state, setters) {
    const { selectedRunId: runId, unavailable } = state;
    const mutate = (suffix, body, { unsupported, ok } = {}) =>
        void runAction(
            setters,
            (msg) => setters.setRunError(runId, msg),
            async () => {
                try {
                    await nadi.api(runEndpoint(runId, suffix), body);
                } catch (err) {
                    if (!unsupported || !isUnsupported(err)) {
                        throw err;
                    }

                    setters.markUnavailable(suffix);
                    nadi.notify("warning", unsupported);

                    return;
                }

                await reloadRunAndLists(nadi, runId, setters);

                if (ok) {
                    nadi.notify("info", ok);
                }
            },
        );
    const approval = { manifestHash: state.detail?.run?.manifestHash };

    return {
        approve: () => mutate("approve", approval),
        stop: () => mutate("stop", {}),
        dequeue: () => mutate("dequeue", {}),
        resume: unavailable.resume
            ? null
            : () =>
                  mutate("resume", approval, {
                      unsupported: "Continue is not enabled on this server version.",
                  }),
        regrade: unavailable.regrade
            ? null
            : () =>
                  mutate(
                      "regrade",
                      {},
                      {
                          ok: "Regraded offline (0 model calls)",
                          unsupported: "Offline regrade is not enabled on this server version.",
                      },
                  ),
        rate: (verdict, note) => mutate("rate", { verdict, note }, { ok: "Verdict saved" }),
        rateCase: (idx, label, arm) => rateCaseAction(nadi, state, setters, idx, label, arm),
    };
}

function createLifecycleActions(nadi, setters, resource) {
    const mutate = (id, archived) =>
        void runAction(
            setters,
            (msg) => setters.setErr("list", msg),
            async () => {
                const path = `${resource}/${encodeURIComponent(id)}`;
                const remove = archived === undefined;

                if (remove) {
                    await nadi.api(path, undefined, { method: "DELETE" });

                    if (resource === "runs") {
                        setters.setSelectedRunId((current) => (current === id ? null : current));
                    }
                } else {
                    await nadi.api(`${path}/archive`, { archived });
                }

                setters.applyLists((lists) => ({
                    ...lists,
                    [resource]: remove
                        ? lists[resource].filter((row) => row.id !== id)
                        : lists[resource].map((row) =>
                              row.id === id ? { ...row, archived } : row,
                          ),
                }));
            },
        );

    return { archive: (id, current) => mutate(id, !current), remove: (id) => mutate(id) };
}

function deepLinkTab(params) {
    return params?.runId || params?.focusCase != null || params?.tab === "runs" ? "runs" : "suites";
}

function useRunSelection(nadi, initialRunId, setErr) {
    const [selectedRunId, setSelectedRunId] = nadi.useState(initialRunId ?? null);
    const [loaded, setLoaded] = nadi.useState(null);
    const selected = nadi.useRef(selectedRunId);

    nadi.useLayoutEffect(() => {
        selected.current = selectedRunId;
    }, [selectedRunId]);

    const applyRunDetail = nadi.useCallback((id, data) => {
        if (selected.current === id && data?.run?.id === id) {
            setLoaded(data);
        }
    }, []);
    const detail = loaded?.run?.id === selectedRunId ? loaded : null;

    const setRunError = (id, msg) => {
        if (selected.current === id) {
            setErr("detail", msg);
        }
    };

    return { selectedRunId, detail, setSelectedRunId, applyRunDetail, setRunError };
}

function useEvalsState(nadi, params) {
    const [tab, setTab] = nadi.useState(() => deepLinkTab(params));
    const [lists, applyLists] = nadi.useState({ templates: [], defaultConvId: null, runs: [] });
    const [ev1bByRevision, setEv1bByRevision] = nadi.useState({});
    const [draft, setDraft] = nadi.useState(null);
    const [localCaseLabels, setLocalCaseLabels] = nadi.useState({});
    const [unavailable, setUnavailable] = nadi.useState({});
    const markUnavailable = (endpoint) =>
        setUnavailable((previous) => ({ ...previous, [endpoint]: true }));
    const [busy, setBusy] = nadi.useState(false);
    const [loading, setLoading] = nadi.useState(true);
    const [previewConcurrency, setPreviewConcurrency] = nadi.useState(1);
    const [settingsState, setSettingsState] = nadi.useState(INITIAL_SETTINGS);
    const [errors, setErrors] = nadi.useState({ list: "", detail: "", save: "", preview: "" });
    const setErr = nadi.useCallback((k, msg) => setErrors((p) => ({ ...p, [k]: msg })), []);
    const { selectedRunId, detail, setSelectedRunId, applyRunDetail, setRunError } =
        useRunSelection(nadi, params?.runId, setErr);
    const applySettings = nadi.useCallback((res) => {
        setSettingsState((p) => ({
            ...p,
            supported: res.supported,
            data: res.settings ?? p.data,
            error: res.error ?? "",
            saved: false,
        }));

        if (res.supported && res.settings) {
            setPreviewConcurrency(res.settings.concurrency);
        }
    }, []);

    return {
        loading,
        state: {
            tab,
            ...lists,
            ev1bByRevision,
            selectedRunId,
            detail,
            draft,
            localCaseLabels,
            unavailable,
            busy,
            previewConcurrency,
            settingsState,
            errors,
        },
        setters: {
            setTab,
            setDraft,
            setBusy,
            setLoading,
            setErr,
            applyRunDetail,
            setRunError,
            markUnavailable,
            setSelectedRunId,
            setLocalCaseLabels,
            setEv1bByRevision,
            setPreviewConcurrency,
            setSettingsState,
            applyLists,
            applySettings,
        },
    };
}

function useInitialAndDeepLink(nadi, params, state, setters, loading) {
    nadi.useLayoutEffect(() => {
        const fallback = params?.focusCase != null ? state.runs[0]?.id : null;

        setters.setSelectedRunId(params?.runId ?? fallback ?? null);
        setters.setTab(deepLinkTab(params));
    }, [params?.runId, params?.focusCase, params?.tab, loading]);

    nadi.useEffect(() => {
        const ctrl = new AbortController();

        setters.setLoading(true);
        void Promise.all([fetchEvalLists(nadi, ctrl.signal), fetchEvalSettings(nadi, ctrl.signal)])
            .then(([lists, cfg]) => {
                setters.applyLists(lists);
                setters.applySettings(cfg);
            })
            .catch(
                (err) =>
                    !isAbort(err) &&
                    setters.setErr("list", err?.message ?? "Failed to load evals."),
            )
            .finally(() => !ctrl.signal.aborted && setters.setLoading(false));

        return () => ctrl.abort();
    }, [setters.applyLists, setters.applySettings]);
}

function useRunLoadAndPolls(nadi, state, setters) {
    const runId = state.selectedRunId;

    nadi.useLayoutEffect(() => {
        if (!runId) {
            return undefined;
        }

        const ctrl = new AbortController();

        setters.setErr("detail", "");
        void fetchRunById(nadi, runId, ctrl.signal)
            .then((data) => {
                if (!ctrl.signal.aborted) {
                    setters.applyRunDetail(runId, data);
                }
            })
            .catch((err) => {
                if (!ctrl.signal.aborted && !isAbort(err)) {
                    setters.setErr("detail", err?.message ?? "Failed to load eval run.");
                }
            });

        return () => ctrl.abort();
    }, [runId]);

    usePoll(
        nadi,
        !state.busy && Boolean(runId && isLiveRun(state.detail?.run)),
        async (signal) => {
            const data = await fetchRunById(nadi, state.selectedRunId, signal);

            if (signal.aborted) {
                return false;
            }

            setters.applyRunDetail(runId, data);
            const lists = await fetchEvalLists(nadi, signal);

            if (!signal.aborted) {
                setters.applyLists(lists);
            }

            return isLiveRun(data?.run);
        },
        [runId, state.detail?.run?.state, state.busy],
    );

    const otherLive = state.runs.some((r) => isLiveRun(r) && r.id !== state.selectedRunId);

    usePoll(
        nadi,
        !state.busy && otherLive,
        async (signal) => {
            const data = await fetchEvalLists(nadi, signal);

            if (!signal.aborted) {
                setters.applyLists(data);
            }

            return data.runs.some(isLiveRun);
        },
        [otherLive, state.busy],
    );
}

function EvalTopBar({ html, Icon, Tabs, state, onTab, onSettings, onRefresh, onClear }) {
    const queuedCount = state.runs.filter((run) => run.state === "queued").length;
    const tabs = [
        {
            id: "suites",
            label: "Suites",
            count: state.templates.filter(({ archived }) => !archived).length,
        },
        { id: "runs", label: "Runs", count: state.runs.filter(({ archived }) => !archived).length },
    ];

    return html`<header class="ev-bar">
        <span class="ev-brand">Eval Lab</span>
        <div class="ev-tabs">
            <${Tabs}
                label="Eval Lab sections"
                prefix="eval-lab"
                tabs=${tabs}
                current=${state.tab}
                onPick=${onTab}
            />
        </div>
        <div class="ev-bar-right">
            <button
                type="button"
                class="button small"
                aria-expanded=${state.settingsState.open}
                onClick=${onSettings}
            >
                <${Icon} name="sliders" size=${14} /><span>Settings</span>
            </button>
            ${
                queuedCount > 0 &&
                html`<button
                    type="button"
                    class="icon-button ev-bar-icon"
                    disabled=${state.busy}
                    title="Clear queue"
                    aria-label="Clear queue"
                    onClick=${onClear}
                >
                    <${Icon} name="trash" size=${15} />
                </button>`
            }
            <button
                type="button"
                class="icon-button ev-bar-icon"
                disabled=${state.busy}
                title="Refresh evals"
                aria-label="Refresh evals"
                onClick=${onRefresh}
            >
                <${Icon} name="reload" size=${15} />
            </button>
        </div>
    </header>`;
}

function refreshEvals(nadi, state, setters, clearQueue = false) {
    return void runAction(
        setters,
        (msg) => setters.setErr("list", msg),
        async () => {
            if (clearQueue) {
                await nadi.api("queue/clear", {});
            }

            const [lists, cfg] = await Promise.all([fetchEvalLists(nadi), fetchEvalSettings(nadi)]);

            setters.applyLists(lists);
            setters.applySettings(cfg);

            if (state.selectedRunId) {
                setters.setErr("detail", "");
                setters.applyRunDetail(
                    state.selectedRunId,
                    await fetchRunById(nadi, state.selectedRunId),
                );
            }
        },
    );
}

function EvalViews({ html, nadi, params, state, setters, onTab }) {
    const [suiteId, setSuiteId] = nadi.useState(null);
    const [runSuiteId, setRunSuiteId] = nadi.useState(null);

    if (state.tab === "suites") {
        const openRuns = (id, filter = null) => {
            setRunSuiteId(filter);
            setters.setSelectedRunId(id);
            onTab("runs");
        };

        return html`<${SuitesView}
            html=${html}
            nadi=${nadi}
            state=${state}
            initialSuiteId=${suiteId}
            actions=${{ ...createSuiteActions(nadi, state, setters), ...createLifecycleActions(nadi, setters, "templates") }}
            onOpenRun=${openRuns}
            onBrowseRuns=${(id) => openRuns(null, id)}
        />`;
    }

    const focusCase =
        params?.runId && params.runId !== state.selectedRunId ? null : params?.focusCase;

    return html`<${RunsView}
        html=${html}
        nadi=${nadi}
        state=${state}
        focusCase=${focusCase}
        actions=${{ ...createRunActions(nadi, state, setters), ...createLifecycleActions(nadi, setters, "runs") }}
        onSelectRun=${setters.setSelectedRunId}
        suiteFilter=${[runSuiteId, () => setRunSuiteId(null)]}
        onGoSuites=${(id) => {
            setters.setDraft(null);
            setSuiteId(id ?? null);
            onTab("suites");
        }}
    />`;
}

function EvalsPage({ nadi, params }) {
    const { html, Icon, Loader, Tabs } = nadi;
    const { loading, state, setters } = useEvalsState(nadi, params);

    useInitialAndDeepLink(nadi, params, state, setters, loading);
    useRunLoadAndPolls(nadi, state, setters);

    const switchTab = (next) => {
        setters.setTab(next);
        setters.setErr("preview", "");
    };

    const settingsOpen = (open) => setters.setSettingsState((p) => ({ ...p, open, saved: false }));

    if (loading) {
        return html`<div class="ev-pane">
            <div class="ev-pad"><${Loader} label="Loading evals" /></div>
        </div>`;
    }

    return html`<section class="ev-pane" aria-label="Eval Lab">
        <${EvalTopBar}
            html=${html}
            Icon=${Icon}
            Tabs=${Tabs}
            state=${state}
            onTab=${switchTab}
            onSettings=${() => settingsOpen(!state.settingsState.open)}
            onRefresh=${() => refreshEvals(nadi, state, setters)}
            onClear=${() => refreshEvals(nadi, state, setters, true)}
        />
        ${
            state.errors.list &&
            html`<div class="ev-pad">
                <div class="error-box" role="alert">${state.errors.list}</div>
            </div>`
        }
        <div
            id=${tabPanelId("eval-lab")}
            role="tabpanel"
            aria-labelledby=${`eval-lab-tab-${state.tab}`}
        >
            <${EvalViews}
                html=${html}
                nadi=${nadi}
                params=${params}
                state=${state}
                setters=${setters}
                onTab=${switchTab}
            />
        </div>
        <${SettingsSheet}
            nadi=${nadi}
            settingsState=${state.settingsState}
            busy=${state.busy}
            onClose=${() => settingsOpen(false)}
            onSave=${(payload) => saveSettingsAction(nadi, setters, payload)}
        />
    </section>`;
}

export default function setup(nadi) {
    nadi.style("style.css");
    nadi.page({ id: "evals", title: "Evals", component: EvalsPage });
    nadi.sheet({
        id: "artifact-preview",
        title: "Artifact preview",
        wide: true,
        component: ArtifactPreviewSheet,
    });
    nadi.rail({ id: "evals", title: "Evals", icon: "pulse", page: "evals" });
    nadi.menu({ id: "evals", label: "Evals", page: "evals" });
    nadi.launcher({
        id: "evals",
        label: "Evals",
        detail: "Compare prompts, skills, and models",
        icon: "pulse",
        page: "evals",
        keywords: ["eval", "evals", "ab", "benchmark"],
    });
}
