/** `/api/push`: phone notifications, and the owner's Noise filter (`triggers/attention.ts`). */
import type { ConversationId } from "@earendil-works/pi-durable";
import { describe, HttpError } from "../runtime/errors.ts";
import { pushSubject, type PushStore } from "../triggers/push.ts";
import { requireUnscopedToolOwner } from "../nadi/tools/tool-policy.ts";
import { type ApiRequest, json, readJson } from "./io.ts";
import { proactivityRoutes } from "./proactivity-routes.ts";

const MARKS = new Set(["dismiss", "mute", "unmute"] as const);

async function attentionRoute(api: ApiRequest, action: string | undefined, method: string) {
    const { app, request, response, user } = api;
    const isAtt =
        action === "attention" && (method === "GET" || method === "PUT" || method === "POST");

    if (!isAtt && !(MARKS.has(action as never) && method === "POST")) {
        return false;
    }

    const body = method === "GET" ? undefined : await readJson<Record<string, unknown>>(request);
    const out = isAtt
        ? await app.attention.settings(user, body)
        : await app.attention.mark(user, body?.source, action as never, body?.actionId);

    json(response, 200, out);

    return true;
}

type SubBody = { subscription?: { endpoint?: unknown; keys?: Record<string, unknown> } };

async function subscribeDevice({ request, response, user }: ApiRequest, store: PushStore) {
    const { subscription: sub } = await readJson<SubBody>(request);
    const k = sub?.keys;
    const data = {
        endpoint: String(sub?.endpoint ?? ""),
        keys: { p256dh: String(k?.p256dh ?? ""), auth: String(k?.auth ?? "") },
    };

    try {
        store.subscribe(user.id, data, String(request.headers["user-agent"] ?? "").slice(0, 200));
    } catch (error) {
        throw new HttpError(400, describe(error));
    }

    return json(response, 200, { ok: true, devices: store.subscriptions(user.id).length });
}

/** Phone notifications: this device's subscription, what to notify about, and a test. */
export async function pushRoutes(api: ApiRequest, action: string | undefined): Promise<void> {
    const { app, request, response, user } = api;
    const store = app.pushStore;

    if (store === undefined) {
        throw new HttpError(503, "Push notifications are not available on this server.");
    }

    const method = request.method ?? "GET";

    if (action === undefined && method === "GET") {
        const owner = user.role === "owner" && user.sessions === undefined;

        return json(response, 200, {
            publicKey: store.publicKey,
            prefs: store.prefs(user.id),
            devices: store.subscriptions(user.id).length,
            ...(owner ? { attention: await app.attention.settings(user) } : {}),
        });
    }

    if (await attentionRoute(api, action, method)) {
        return;
    }

    if (method !== "POST") {
        throw new HttpError(404, "Unknown push route");
    }

    if (action === "subscribe") {
        return subscribeDevice(api, store);
    }

    if (action === "unsubscribe") {
        const body = await readJson<{ endpoint?: unknown }>(request);

        store.unsubscribe(String(body.endpoint ?? ""), user.id);

        return json(response, 200, { ok: true, devices: store.subscriptions(user.id).length });
    }

    if (action === "prefs") {
        // `setPrefs` keeps only the known switches (`DEFAULT_PREFS`) that are true or false.
        const body = await readJson<Record<string, unknown>>(request);

        return json(response, 200, { prefs: store.setPrefs(user.id, body) });
    }

    if (action === "test") {
        return testNotification(api, store);
    }

    throw new HttpError(404, "Unknown push route");
}

/** Test just this registered device; service acceptance alone cannot confirm that the OS displayed it. */
async function testNotification(api: ApiRequest, store: PushStore): Promise<void> {
    const { app, request, response, user } = api;
    const body = await readJson<{ endpoint?: unknown }>(request);

    if (typeof body.endpoint !== "string" || body.endpoint === "") {
        throw new HttpError(400, "This device's subscription is required. Reload and try again.");
    }

    // The browser selects a stored subscription it owns, never a new destination to send to.
    if (!store.subscriptions(user.id).some((sub) => sub.endpoint === body.endpoint)) {
        throw new HttpError(
            409,
            "This device is not registered. Turn notifications off and on again on this device.",
        );
    }

    const sent = await store.notify(
        user.id,
        {
            title: "Nadi",
            body: `Test notification for this device, ${user.name}.`,
            url: "/",
            tag: "test",
        },
        { endpoint: body.endpoint, subject: pushSubject(app.access?.url) },
    );

    if (sent === 0) {
        throw new HttpError(
            409,
            "The push service did not accept this device's test. Try turning notifications off and on again.",
        );
    }

    return json(response, 200, { sent });
}

/** `GET`/`POST`/`PUT /api/bots/<id>/proactivity`: a bot's Proactivity level (owner only). */
export async function botProactivity(
    api: ApiRequest,
    id: ConversationId,
    method: string,
    arg?: string,
) {
    if (arg !== undefined || !["GET", "POST", "PUT"].includes(method)) {
        throw new HttpError(404, "Unknown API route");
    }

    const body = method === "GET" ? undefined : await readJson(api.request);

    return json(api.response, 200, await api.app.attention.botProactivity(api.user, id, body));
}

type Route = (api: ApiRequest, parts: string[], method: string) => Promise<void>;

/** `/api/bots/settings`, Settings → Bots (`nadi/bots/bots-bulk.ts`), ahead of the per-bot `/api/bots/<id>` routes. */
export function withBulkSettings(botRoutes: Route): Route {
    return async (api, parts, method) => {
        if (parts[1] !== "settings" || parts.length !== 2) {
            return botRoutes(api, parts, method);
        }

        requireUnscopedToolOwner(api.user);
        const { listBotSettings, saveBotSettings } = await import("../nadi/bots/bots-bulk.ts");

        if (method === "GET") {
            return json(api.response, 200, await listBotSettings(api.app, api.user));
        }

        if (method === "POST") {
            const body = await readJson(api.request);

            return json(api.response, 200, await saveBotSettings(api.app, api.user, body));
        }

        throw new HttpError(404, "Unknown API route");
    };
}

/** `/api/<section>/...` handled here: phone notifications and the Noise filter, and Proactivity's Vitals. */
export const SECTION_ROUTES = { push: pushRoutes, proactivity: proactivityRoutes } as const;
