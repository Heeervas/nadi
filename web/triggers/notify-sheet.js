// Phone notifications settings sheet: lazy-loaded on open so boot (`notify.js`) stays free of sheet/form modules.
import { useEffect, useState } from "preact/hooks";
import { useBotSheetClose } from "../bots/settings/bot-sheet-shell.js";
import { api, attempt, notify } from "../sessions/stream/store.js";
import { FieldError, SaveBar, useSettingsDraft } from "../shell/sheets/settings-form.js";
import { html, Icon, Loader, Sheet, Switch } from "../shell/ui.js";
import { registerWorker } from "./notify.js";

const supported =
    "serviceWorker" in navigator && "PushManager" in globalThis && "Notification" in globalThis;

function keyBytes(base64url) {
    const base64 = base64url
        .replace(/-/g, "+")
        .replace(/_/g, "/")
        .padEnd(Math.ceil(base64url.length / 4) * 4, "=");

    return Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
}

function sameKey(subscription, publicKey) {
    const key = subscription.options?.applicationServerKey;

    if (!key) {
        return true;
    }

    const a = new Uint8Array(key);
    const b = keyBytes(publicKey);

    return a.length === b.length && a.every((byte, index) => byte === b[index]);
}

/** Why this device cannot get notifications, or null when it can. */
function blocker() {
    if (!isSecureContext) {
        return "Notifications need a secure (https) address. Open Nadi through the Cloudflare Tunnel, or through tailscale serve, on this device.";
    }

    if (!supported) {
        return "This browser cannot receive notifications. On iPhone and iPad, add Nadi to the home screen first, then open it from there.";
    }

    if (Notification.permission === "denied") {
        return "Notifications are blocked for this site. Allow them in the browser's site settings, then come back.";
    }

    return null;
}

/** What to hear about, by where it comes from: `[icon, title, rows]`, each row a saved switch (`PushPrefs`). */
const SECTIONS = [
    [
        "chat",
        "Direct chats",
        [
            ["done", "Replies", "when a run you took part in ends"],
            ["mention", "Mentions", "when someone writes @your name in a chat"],
            ["chat", "Chat messages", "in sessions you take part in"],
            [
                "approval",
                "Approvals",
                "when Lancet Guard asks before a command; allow or deny it from the notification",
            ],
        ],
    ],
    [
        "users",
        "Subagents & Delegations",
        [
            [
                "subagent",
                "Finished work",
                "when a linked session or a bot you handed work to finishes; its failures still notify",
            ],
        ],
    ],
    [
        "repeat",
        "Routines & Failures",
        [
            [
                "routine",
                "Routine results",
                "what routines and bots send unasked, paced by the Noise filter",
            ],
            ["failure", "Failures", "a run, routine or gate that failed, at once"],
        ],
    ],
];

const sectionTitle = (icon, title) =>
    html`<div class="group-title icon-title"><${Icon} name=${icon} size=${14} /> ${title}</div>`;

/** The saved switches, one section per source, each waiting for the page's Save. */
function NotifySections({ form }) {
    return SECTIONS.map(
        ([icon, heading, rows]) => html`${sectionTitle(icon, heading)}
            <div class="sheet-list" data-notify-section=${icon}>
                ${rows.map(
                    ([key, title, hint]) => html`<div class="extension">
                        <div class="extension-main">
                            <div>${title}</div>
                            <div class="muted small">${hint}</div>
                        </div>
                        <div class="extension-actions">
                            <${Switch}
                                on=${form.value(key)}
                                disabled=${form.saving}
                                label=${title}
                                onChange=${() => form.set(key, !form.value(key))}
                            />
                        </div>
                    </div>`,
                )}
            </div>`,
    );
}

const budgetFields = (s = {}) =>
    Object.fromEntries(
        Object.entries(s).flatMap(([k, v]) =>
            typeof v === "object"
                ? Object.entries(v).map(([f, x]) => [`${k}.${f}`, x])
                : [[k, String(v)]],
        ),
    );

async function sendNotify(edits) {
    const prefs = {};
    const attention = {};

    for (const [k, v] of Object.entries(edits)) {
        const [g, f] = k.split(".");

        if (f !== undefined) {
            attention[g] = { ...attention[g], [f]: v };
        } else if (k === "dailyCap") {
            attention.dailyCap = /^\d+$/.test(v) ? Number(v) : v;
        } else {
            prefs[k] = v;
        }
    }

    const res = Object.keys(attention).length
        ? { attention: await api("push/attention", attention) }
        : {};

    return Object.keys(prefs).length ? { ...res, ...(await api("push/prefs", prefs)) } : res;
}

function NoiseFilter({ show, form }) {
    if (!show) {
        return null;
    }

    const row = (t, h, c, errs = []) =>
        html`<div class="extension"><div class="extension-main"><div>${t}</div><div class="muted small">${h}</div>${errs.map((n) => html`<${FieldError} form=${form} name=${n} />`)}</div><div class="extension-actions">${c}</div></div>`;
    const input = (name, label, type = "time") =>
        html`<input type=${type} class="mono" aria-label=${label} data-setting=${name} disabled=${form.saving} value=${form.value(name)} onInput=${(e) => form.set(name, e.currentTarget.value)} />`;
    const toggle = (name, label) =>
        html`<${Switch} on=${form.value(name)} disabled=${form.saving} label=${label} onChange=${() => form.set(name, !form.value(name))} />`;

    return html`${sectionTitle("filter", "Noise filter")}
        <p class="muted small">Paces unasked alerts from routines and background bots. Direct chats, approvals and failures always come through.</p>
        <div class="sheet-list noise-filter">
            ${row("Daily limit", "pushes a day; the rest go into the Daily summary", input("dailyCap", "Daily limit", "text"), ["dailyCap"])}
            ${row("Do not disturb", html`${input("quietHours.start", "Do not disturb start")} to ${input("quietHours.end", "Do not disturb end")}`, toggle("quietHours.enabled", "Do not disturb"), ["quietHours.enabled", "quietHours.start", "quietHours.end"])}
            ${row("Daily summary", html`the main bot writes it in its chat at ${input("eveningDigest.time", "Daily summary time")}`, toggle("eveningDigest.enabled", "Daily summary"), ["eveningDigest.enabled", "eveningDigest.time"])}
        </div>`;
}

function useNotifyForm(info, setInfo) {
    const saved = { ...info?.prefs, ...budgetFields(info?.attention?.settings) };
    const form = useSettingsDraft(saved, {
        send: sendNotify,
        onSaved: (r) => setInfo((c) => ({ ...c, ...r })),
    });
    const close = useBotSheetClose({
        editing: true,
        dirty: form.dirty,
        saving: form.saving,
        question: "Discard unsaved notification settings?",
    });

    return { form, close };
}

export function NotificationsSheet() {
    const [info, setInfo] = useState(null);
    const [subscription, setSubscription] = useState(undefined);
    const [busy, setBusy] = useState(false);
    const problem = blocker();
    // This device's switch acts at once; what to hear about waits for the page's Save.
    const { form, close } = useNotifyForm(info, setInfo);

    useEffect(() => {
        attempt(async () => setInfo(await api("push")));
        registerWorker()
            .then((registration) => registration?.pushManager.getSubscription() ?? null)
            .then(setSubscription, () => setSubscription(null));
    }, []);

    const enable = () =>
        attempt(async () => {
            setBusy(true);

            try {
                if ((await Notification.requestPermission()) !== "granted") {
                    throw new Error("Notifications were not allowed.");
                }

                const registration = await registerWorker();

                if (!registration) {
                    throw new Error("The service worker did not start.");
                }

                await navigator.serviceWorker.ready;
                let current = await registration.pushManager.getSubscription();

                // A subscription made for another server key cannot receive this server's pushes.
                if (current && !sameKey(current, info.publicKey)) {
                    await current.unsubscribe();
                    current = null;
                }

                current ??= await registration.pushManager.subscribe({
                    userVisibleOnly: true,
                    applicationServerKey: keyBytes(info.publicKey),
                });
                const result = await api("push/subscribe", { subscription: current.toJSON() });

                setSubscription(current);
                setInfo({ ...info, devices: result.devices });
                notify("info", "Notifications are on for this device.");
            } finally {
                setBusy(false);
            }
        });

    const disable = () =>
        attempt(async () => {
            setBusy(true);

            try {
                const endpoint = subscription?.endpoint;

                await subscription?.unsubscribe();
                const result = await api("push/unsubscribe", { endpoint });

                setSubscription(null);
                setInfo({ ...info, devices: result.devices });
            } finally {
                setBusy(false);
            }
        });

    const test = () =>
        attempt(async () => {
            await api("push/test", { endpoint: subscription?.endpoint });
            notify("info", "Push service accepted this device's test; display is not confirmed.");
        });

    const on = Boolean(subscription);

    return html`<${Sheet}
        title="Notifications"
        onClose=${close}
        className="notifications-sheet"
    >
        <p class="muted small">
            Get a notification on this device when you are not looking at the session: a reply, an approval, a routine result or a failure.
        </p>
        ${problem && html`<div class="error-box small">${problem}</div>`}
        ${
            !info || subscription === undefined
                ? html`<${Loader} label="Checking this device" />`
                : html`<div class="sheet-list">
                    <div class="extension">
                        <div class="extension-main">
                            <div class="extension-title">This device</div>
                            <div class="muted small">
                                ${on ? "Notifications are on." : "Notifications are off."} ${info.devices > 0 ? `${info.devices} device${info.devices === 1 ? "" : "s"} of yours ${info.devices === 1 ? "gets" : "get"} them.` : ""}
                            </div>
                        </div>
                        <div class="extension-actions">
                            <${Switch}
                                on=${on}
                                disabled=${busy || (!on && problem !== null)}
                                label="Notifications on this device"
                                onChange=${on ? disable : enable}
                            />
                        </div>
                    </div>
                </div>
                <${NotifySections} form=${form} />
                <${NoiseFilter} show=${Boolean(info.attention)} form=${form} />
                ${
                    on &&
                    html`<button class="button wide" onClick=${test}>
                        <${Icon} name="bell" size=${16} /> Send a test notification
                    </button>`
                }
                <${SaveBar} form=${form} />`
        }
    <//>`;
}
