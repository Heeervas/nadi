/**
 * `/api`: the routes the web app calls. Each needs a signed-in person, and each but a GET needs the `X-Nadi` header,
 * which a form on another site cannot send. A conversation's routes are in `conversation-routes.ts`.
 */
import { type BotRequest, personFace } from "../nadi/bots/bots.ts";
import { requireUnscopedToolOwner } from "../nadi/tools/tool-policy.ts";
import { randomUUID } from "node:crypto";
import { createWriteStream, readdirSync, rmSync, statSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { homedir, networkInterfaces } from "node:os";
import { basename, dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import QRCode from "qrcode";
import { MAX_PEEKS } from "../app.ts";
import {
    type Auth,
    COOKIE,
    clearAuthCookie,
    INVITE_MINUTES,
    type InviteGrant,
    type InviteMinutes,
    origin,
    parseCookies,
    quickTunnelHost,
} from "../access/auth.ts";
import type { User } from "../runtime/config.ts";
import { HttpError } from "../runtime/errors.ts";
import { TRANSCRIPTION_KEYS, TTS_KEYS } from "../nadi/function-models/function-models.ts";
import { desktopTheme, wallpaperFile } from "../runtime/omarchy.ts";
import { runningBoard, runningNow } from "../sessions/runs/running.ts";
import { serveImage } from "./assets.ts";
import { guardedBrowserRoutes } from "./browser-routes.ts";
import { computerRoutes, desktopRoutes } from "./computer-routes.ts";
import { conversationRoutes } from "./conversation-routes.ts";
import { createEventStreams, keptPart } from "./events.ts";
import { extensionRoute } from "./extension-routes.ts";
import { externalHistoryRoutes } from "./external-history-routes.ts";
import {
    type ApiRequest,
    conversationId,
    hasApiHeader,
    type HttpOptions,
    json,
    readJson,
} from "./io.ts";
import { pushRoutes } from "./push-routes.ts";
import { type UpdateHost, Updates } from "../nadi/updates.ts";

/** What the owner does in a Group's room (`NadiApp.openVisibility`): read it and talk to its bot; the Group does the rest. */
const GROUP_ROOM_ROUTES: Record<string, ReadonlySet<string>> = {
    GET: new Set(["history", "entry", "image", "file", "files", "prompts", "context", "view"]),
    POST: new Set([
        "submit",
        "abort",
        "withdraw",
        "typing",
        "upload",
        "dismiss",
        "dismiss-failed",
        "hidden",
    ]),
};

function lanAddresses(): string[] {
    return Object.values(networkInterfaces())
        .flat()
        .filter((net) => net !== undefined && net.family === "IPv4" && !net.internal)
        .map((net) => net!.address);
}

export function createApi(options: HttpOptions & UpdateHost, auth: Auth) {
    const { app } = options;
    const updates = new Updates(app.dataDir, options);
    const { events, poll } = createEventStreams(app);

    const requireUser = (request: IncomingMessage): User => {
        const user = auth.user(request);

        if (user === undefined) {
            throw new HttpError(401, "Sign in first");
        }

        return user;
    };

    const requireOwner = (user: User): void => {
        if (user.role !== "owner") {
            throw new HttpError(403, "Only the owner can do that");
        }
    };

    /**
     * What an invite may grant: viewers and people invited to one session cannot invite anyone, and only the owner can
     * sign a device in as the owner (never for one session).
     */
    const inviteGrant = (user: User, body: { role?: unknown; session?: unknown }): InviteGrant => {
        if (body.role === "owner") {
            requireOwner(user);

            return { role: "owner" };
        }

        if (user.role === "viewer" || user.sessions !== undefined) {
            throw new HttpError(403, "Only people with access to every session can invite others.");
        }

        const role = body.role === "viewer" ? "viewer" : "guest";

        if (body.session === undefined || body.session === null) {
            return { role };
        }

        const session = conversationId(String(body.session));

        if (!app.sessions(user).some((each) => each.id === Number(session))) {
            throw new HttpError(400, "No such session");
        }

        return { role, session: String(session) };
    };

    /** How long an invite lasts, in minutes: one of `INVITE_MINUTES`, 15 when not said. */
    const inviteMinutes = (body: { minutes?: unknown }): InviteMinutes => {
        if (body.minutes === undefined) {
            return 15;
        }

        const minutes = INVITE_MINUTES.find((each) => each === body.minutes);

        if (minutes === undefined) {
            throw new HttpError(400, "An invite lasts 15 minutes, an hour, a day, or a week.");
        }

        return minutes;
    };

    /** A guest signed in by a cookie set on a Cloudflare quick tunnel can only come back through it: remember which one. */
    const noteTunnel = (request: IncomingMessage, user: User): void => {
        if (
            user.role === "owner" ||
            user.tunnel !== undefined ||
            !parseCookies(request.headers.cookie)[COOKIE]
        ) {
            return;
        }

        const tunnel = quickTunnelHost(request);

        if (tunnel !== undefined) {
            app.config.updateUser(user.id, { tunnel });
        }
    };

    return async function handleApi(
        request: IncomingMessage,
        response: ServerResponse,
        url: URL,
        parts: string[],
    ): Promise<void> {
        const method = request.method ?? "GET";
        const user = requireUser(request);

        noteTunnel(request, user);

        if (method !== "GET" && !hasApiHeader(request)) {
            throw new HttpError(403, "Missing X-Nadi header");
        }

        const [first, second, third, fourth] = parts;
        const route: ApiRequest = { app, request, response, url, user };

        if (first === "events" && method === "GET") {
            return events(request, response, url, user);
        }

        if (first === "poll" && method === "GET") {
            return poll(request, response, url, user);
        }

        if (first === "me" && method === "GET") {
            return json(response, 200, await app.hello(user));
        }

        // Your name, your face (Nadi), or both.
        if (first === "me" && method === "POST") {
            const body = await readJson<{ name?: string; face?: unknown }>(request);
            const stored = app.config.userById(user.id) ?? user;
            const face =
                body.face === undefined ? undefined : personFace(body.face, stored.face?.avatar);
            let name: string | undefined;

            if (body.name !== undefined || face === undefined) {
                name = String(body.name ?? "")
                    .replace(/\s+/g, " ")
                    .trim()
                    .slice(0, 40);

                if (name === "") {
                    throw new HttpError(400, "Name is empty");
                }
            }

            if (name !== undefined) {
                app.rename(user, name);
            }

            if (face !== undefined) {
                app.setFace(user, face);
            }

            return json(response, 200, { ok: true });
        }

        if (first === "folder-favorites" && second === undefined && method === "GET") {
            return json(response, 200, await app.folderFavorites.list(user));
        }

        if (first === "folder-favorites" && second === undefined && method === "POST") {
            await app.folderFavorites.set(user, await readJson(request));

            return json(response, 200, { ok: true });
        }

        if (first === "logout" && method === "POST") {
            clearAuthCookie(response);

            return json(response, 200, { ok: true });
        }

        if (first === "users" && second === undefined && method === "GET") {
            return json(response, 200, app.people(user));
        }

        if (first === "users" && second !== undefined && third === "remove" && method === "POST") {
            app.removeUser(user, second);

            return json(response, 200, { ok: true });
        }

        if (first === "users" && second !== undefined && third === undefined && method === "POST") {
            app.setAccess(user, second, await readJson(request));

            return json(response, 200, app.people(user));
        }

        if (first === "visibility" && method === "POST") {
            const body = await readJson<{ tab?: unknown; visible?: unknown; groupId?: unknown }>(
                request,
            );
            const groupId =
                body.groupId === null
                    ? null
                    : typeof body.groupId === "string" && /^[\w-]{1,64}$/.test(body.groupId)
                      ? body.groupId
                      : undefined;

            app.setVisible(user, String(body.tab ?? ""), body.visible !== false, groupId);

            return json(response, 200, { ok: true });
        }

        // The sessions a connection shows as peek tiles on screen now: they get `peek` events until it sends another list.
        if (first === "peeks" && method === "POST") {
            const body = await readJson<{ connection?: unknown; ids?: unknown; seq?: unknown }>(
                request,
            );

            if (!Array.isArray(body.ids)) {
                throw new HttpError(400, "ids must be a list of session ids");
            }

            if (body.seq !== undefined && !Number.isSafeInteger(body.seq)) {
                throw new HttpError(400, "seq must be a whole number");
            }

            app.setPeeks(
                user,
                String(body.connection ?? ""),
                body.ids.slice(0, MAX_PEEKS).map((id) => conversationId(String(id))),
                body.seq as number | undefined,
            );

            return json(response, 200, { ok: true });
        }

        // Switch a live connection's focused session without tearing down its event stream.
        if (first === "focus" && method === "POST") {
            const body = await readJson<{
                connection?: unknown;
                conversationId?: unknown;
                have?: unknown;
                seq?: unknown;
            }>(request);

            if (typeof body.connection !== "string" || body.connection.length === 0) {
                throw new HttpError(400, "connection must be a non-empty string");
            }

            if (body.seq !== undefined && !Number.isSafeInteger(body.seq)) {
                throw new HttpError(400, "seq must be a whole number");
            }

            const target =
                body.conversationId === null || body.conversationId === undefined
                    ? undefined
                    : conversationId(String(body.conversationId));
            const have = typeof body.have === "string" ? keptPart(body.have) : undefined;
            const result = await app.focus(
                user,
                body.connection,
                target,
                have,
                body.seq as number | undefined,
            );

            return json(response, 200, result);
        }

        // Every subagent in the sessions this person can see, as the subagents board shows them.
        if (first === "subagents" && method === "GET") {
            return json(response, 200, app.subagents(user));
        }

        // Webhooks: the ones this person may manage, with the address to give other services; making and removing one.
        if (first === "hooks" && second === undefined && method === "GET") {
            return json(response, 200, await app.commands.hooks(user));
        }

        if (first === "hooks" && second === undefined && method === "POST") {
            return json(response, 200, await app.commands.addHook(user, await readJson(request)));
        }

        // A webhook's name, instructions or chat (`target`: a session, `{ bot }` or `main`), by its person or the owner.
        if (
            first === "hooks" &&
            second !== undefined &&
            third === undefined &&
            method === "PATCH"
        ) {
            const body = await readJson<Record<string, unknown>>(request);

            return json(response, 200, await app.commands.editHook(user, second, body));
        }

        // A repository watch removed, by its person or the owner.
        if (
            first === "repo-watches" &&
            second !== undefined &&
            third === "remove" &&
            method === "POST"
        ) {
            await app.repoWatches.remove(user, second);

            return json(response, 200, { ok: true });
        }

        // A repository watch let hear from anyone, or only from the repository's people: by its person or the owner,
        // never by a bot.
        if (
            first === "repo-watches" &&
            second !== undefined &&
            third === "anyone" &&
            method === "POST"
        ) {
            const body = await readJson<{ anyone?: unknown }>(request);

            if (typeof body.anyone !== "boolean") {
                throw new HttpError(400, "anyone must be true or false");
            }

            await app.repoWatches.setAnyone(user, second, body.anyone);

            return json(response, 200, { ok: true });
        }

        // A new secret, for a hook whose address or secret got out.
        if (first === "hooks" && second !== undefined && third === "rotate" && method === "POST") {
            return json(response, 200, await app.hooks.rotate(user, second));
        }

        if (
            first === "hooks" &&
            second !== undefined &&
            parts[2] === "remove" &&
            method === "POST"
        ) {
            await app.commands.removeHook(user, second);

            return json(response, 200, { ok: true });
        }

        // The subagents board opened or closed in a tab: while open, it gets every subagent (`subagents` events).
        if (first === "subagents" && method === "POST") {
            const body = await readJson<{ connection?: unknown; on?: unknown; seq?: unknown }>(
                request,
            );

            if (body.seq !== undefined && !Number.isSafeInteger(body.seq)) {
                throw new HttpError(400, "seq must be a whole number");
            }

            app.setBoard(
                user,
                String(body.connection ?? ""),
                body.on === true,
                body.seq as number | undefined,
            );

            return json(response, 200, { ok: true });
        }

        if (first === "push") {
            return pushRoutes(route, second);
        }

        // The Omarchy desktop's theme, for the app's "Follow desktop" look: colors say nothing about the sessions here, so
        // everyone signed in gets them. The wallpaper may be a personal photo: only the owner gets that.
        if (first === "theme" && second === undefined && method === "GET") {
            const theme = await desktopTheme();

            return json(response, 200, {
                theme:
                    theme === null
                        ? null
                        : { ...theme, wallpaper: theme.wallpaper && user.role === "owner" },
            });
        }

        // Theme folders (`themes.ts`): everyone signed in lists them, as everyone chooses one for their own browsers;
        // only the owner adds, edits, and removes them.
        if (first === "themes" && second === undefined && method === "GET") {
            return json(response, 200, { themes: app.themes.list(user.role === "owner") });
        }

        if (first === "themes" && second === "default" && method === "PUT") {
            await app.setThemeDefault(
                user,
                (await readJson<{ default?: unknown }>(request)).default,
            );

            return json(response, 200, { ok: true });
        }

        if (first === "themes" && second === "duplicate" && method === "POST") {
            requireOwner(user);
            const body = await readJson<{ from?: unknown; name?: unknown; colors?: unknown }>(
                request,
            );

            if (typeof body.from !== "string") {
                throw new HttpError(400, "Say which theme or colors to copy");
            }

            return json(response, 200, {
                id: await app.themes.duplicate(body.from, body.name, body.colors === true),
            });
        }

        if (first === "themes" && second !== undefined && third === "edit" && method === "GET") {
            requireOwner(user);

            return json(response, 200, app.themes.edit(second));
        }

        if (
            first === "themes" &&
            second !== undefined &&
            third === undefined &&
            method === "DELETE"
        ) {
            requireOwner(user);
            app.themes.remove(second);

            return json(response, 200, { ok: true });
        }

        if (first === "theme" && second === "wallpaper" && method === "GET") {
            if (user.role !== "owner") {
                throw new HttpError(403, "Only the owner sees the desktop's wallpaper");
            }

            const file = await wallpaperFile();

            if (file === undefined) {
                throw new HttpError(404, "No wallpaper");
            }

            return serveImage(request, response, file);
        }

        if (first === "running" && second === "board" && method === "GET") {
            return json(response, 200, await runningBoard(app, user));
        }

        if (first === "running" && method === "GET") {
            return json(response, 200, await runningNow(app, user));
        }

        if (first === "spend" && method === "GET") {
            return json(response, 200, app.spend.summary(user));
        }

        if (first === "spend" && method === "POST") {
            const body = await readJson<{ session?: unknown; person?: unknown; budget?: unknown }>(
                request,
            );

            if (body.session !== undefined) {
                await app.spend.setSessionBudget(
                    user,
                    conversationId(String(body.session)),
                    body.budget,
                );
            } else if (typeof body.person === "string") {
                app.spend.setPersonBudget(user, body.person, body.budget);
            } else {
                throw new HttpError(400, "Say which session or person");
            }

            return json(response, 200, app.spend.summary(user));
        }

        if (first === "sessions") {
            return sessionRoutes(route, parts, method, requireOwner);
        }

        // Pi's sessions from the terminal, which the owner can continue here.
        if (first === "pi-sessions" && second === undefined && method === "GET") {
            return json(
                response,
                200,
                await app.piSessions.list(user, url.searchParams.get("q") ?? ""),
            );
        }

        if (first === "pi-sessions" && second === "preview" && method === "GET") {
            return json(
                response,
                200,
                await app.piSessions.preview(user, url.searchParams.get("path") ?? ""),
            );
        }

        if (first === "pi-sessions" && second === "continue" && method === "POST") {
            const body = await readJson<{ path?: unknown }>(request);

            if (typeof body.path !== "string") {
                throw new HttpError(400, "path is required");
            }

            return json(response, 200, await app.commands.continuePiSession(user, body.path));
        }

        if (first === "delegations") {
            return delegationRoutes(route, second ?? "", third, method);
        }

        if (first === "groups") {
            return groupRoutes(route, parts, method);
        }

        if (first === "computer" && third === undefined) {
            return computerRoutes(app, user, request, response, second);
        }

        if (first === "desktop" && third === undefined) {
            return desktopRoutes(app, user, request, response, second);
        }

        // the owner's terminals on the shared computer. Output is read by long polling from an offset.
        if (first === "terminals" && second === undefined) {
            return method === "POST"
                ? json(response, 200, await app.terminals.open(user, await readJson(request)))
                : json(response, 200, { terminals: app.terminals.list(user) });
        }

        if (first === "terminals" && second !== undefined && third === "read" && method === "GET") {
            const gone = new AbortController();

            response.on("close", () => gone.abort());

            return json(
                response,
                200,
                await app.terminals.read(
                    user,
                    second,
                    Number(url.searchParams.get("from")) || 0,
                    gone.signal,
                ),
            );
        }

        if (first === "terminals" && second !== undefined && method === "POST") {
            const body = await readJson<{ data?: unknown; cols?: unknown; rows?: unknown }>(
                request,
            );

            if (third === "input") {
                app.terminals.write(user, second, body.data);
            } else if (third === "resize") {
                app.terminals.resize(user, second, body.cols, body.rows);
            } else if (third === "close") {
                app.terminals.close(user, second);
            } else {
                throw new HttpError(404, "Unknown API route");
            }

            return json(response, 200, { ok: true });
        }

        if (domainApi.has(first)) {
            return domainApi.get(first)!(route, parts, method);
        }

        if (first === "c" && second !== undefined) {
            const id = conversationId(second);
            const visibility = app.openVisibility(id);

            app.requireSee(user, id, visibility);

            if (visibility.groupRoom && GROUP_ROOM_ROUTES[method]?.has(third ?? "") !== true) {
                throw new HttpError(403, "This is a Group's room: manage it from its Group.");
            }

            if (third === "browser") {
                return guardedBrowserRoutes(route, id, fourth, options.listen.port);
            }

            return conversationRoutes(route, id, parts);
        }

        // a Secret box's value, on a route of its own: never in an approval's answer, a log or a reply.
        if (
            first === "secrets" &&
            second === "answer" &&
            third !== undefined &&
            method === "POST"
        ) {
            const body = await readJson<{ nonce?: unknown; value?: unknown; bots?: unknown }>(
                request,
            );

            await app.answerSecret(parts.slice(2).join("/"), body, user);

            return json(response, 200, { ok: true });
        }

        if (first === "approvals" && second !== undefined && method === "POST") {
            return answerApprovalRoute(route, parts.slice(1).join("/"));
        }

        if (first === "fs" && method === "GET") {
            app.requireSteer(user);

            if (user.sessions !== undefined) {
                throw new HttpError(403, "You were invited to one session.");
            }

            const requested = url.searchParams.get("path") || "~";
            const path = app.workspace.checkDirectory(requested);
            const showHidden = url.searchParams.get("hidden") === "1";
            const dirs: { name: string; path: string }[] = [];
            let entries;

            // A folder the server may not read (/root, parts of /proc) is a refusal, not a 500 (pi-pocket cd013d55).
            try {
                entries = readdirSync(path, { withFileTypes: true });
            } catch (error) {
                const code = (error as NodeJS.ErrnoException).code;

                if (code === "EACCES" || code === "EPERM") {
                    throw new HttpError(403, `This server cannot read ${path}.`);
                }

                throw error;
            }

            for (const entry of entries) {
                if (!showHidden && entry.name.startsWith(".")) {
                    continue;
                }

                let isDir = entry.isDirectory();

                if (entry.isSymbolicLink()) {
                    try {
                        isDir = statSync(join(path, entry.name)).isDirectory();
                    } catch {
                        isDir = false;
                    }
                }

                if (isDir) {
                    dirs.push({ name: entry.name, path: join(path, entry.name) });
                }
            }

            dirs.sort((a, b) => a.name.localeCompare(b.name));
            // folders on the shared computer are not this machine's to browse.
            const recent = [...new Set(app.sessions(user).map((session) => session.cwd))]
                .filter((cwd) => !app.claims(cwd))
                .slice(0, 8);

            return json(response, 200, {
                path,
                parent: dirname(path) === path ? null : dirname(path),
                home: homedir(),
                dirs: dirs.slice(0, 1000),
                recent,
            });
        }

        // A new folder, from the folder picker: it opens in the picker, ready to use.
        if (first === "fs" && second === undefined && method === "POST") {
            const body = await readJson<{ path?: unknown }>(request);

            if (typeof body.path !== "string") {
                throw new HttpError(400, "Name the folder to make.");
            }

            return json(response, 200, { path: app.workspace.makeFolder(user, body.path) });
        }

        if (first === "settings" || first === "subagent-models") {
            return settingsRoutes(route, first, second, method);
        }

        if (first === "skill-folders") {
            return skillFolderRoutes(route, second, method);
        }

        // Routes extension modules add, each checking who may use it (`extension-routes.ts`).
        if (first === "x" && second !== undefined) {
            return extensionRoute(route, parts.slice(1));
        }

        if (first === "extensions" && second === undefined && method === "GET") {
            return json(response, 200, await app.extensions(user));
        }

        if (
            first === "extensions" &&
            second !== undefined &&
            third === undefined &&
            method === "POST"
        ) {
            requireOwner(user);
            const body = await readJson<{ enabled?: unknown }>(request);

            if (typeof body.enabled !== "boolean") {
                throw new HttpError(400, "enabled must be true or false");
            }

            await app.setExtensionEnabled(user, second, body.enabled);

            return json(response, 200, await app.extensions(user));
        }

        if (
            first === "extensions" &&
            second !== undefined &&
            third === "reload" &&
            method === "POST"
        ) {
            requireOwner(user);
            await app.reloadExtension(second);

            return json(response, 200, await app.extensions(user));
        }

        if (
            first === "models" &&
            second === "refresh" &&
            third === undefined &&
            method === "POST"
        ) {
            requireOwner(user);

            return json(response, 200, await app.providers.modelRefresh.refresh());
        }

        // For the owner, each subscription's sign-in is asked afresh first (three seconds at most; a mark found later
        // comes with the models): one that can no longer be renewed shows as needing sign-in. Others see what was last
        // found, so nobody else makes the server ask providers.
        if (first === "providers" && second === undefined && method === "GET") {
            if (user.role === "owner") {
                await app.providers.checkAll(3_000);
            }

            return json(response, 200, app.providers.list(user.role === "owner"));
        }

        if (
            first === "providers" &&
            second !== undefined &&
            third === "login" &&
            method === "POST"
        ) {
            requireOwner(user);
            const body = await readJson<{ type?: string }>(request);

            return json(response, 200, {
                flowId: app.providers.startLogin(
                    user,
                    second,
                    body.type === "oauth" ? "oauth" : "api_key",
                ),
            });
        }

        if (
            first === "providers" &&
            second !== undefined &&
            third === "logout" &&
            method === "POST"
        ) {
            requireOwner(user);
            await app.providers.logout(second);

            return json(response, 200, { ok: true });
        }

        if (first === "auth" && second !== undefined && third === "cancel" && method === "POST") {
            app.providers.cancelLogin(user, second);

            return json(response, 200, { ok: true });
        }

        if (first === "auth" && second !== undefined && third !== undefined && method === "POST") {
            const body = await readJson<{ value?: string; cancel?: boolean }>(request);

            app.providers.answerLogin(
                user,
                second,
                third,
                body.cancel === true ? undefined : String(body.value ?? ""),
            );

            return json(response, 200, { ok: true });
        }

        if (first === "invite" && second === "cancel" && method === "POST") {
            const body = (await readJson(request)) as { code?: unknown };

            if (typeof body.code !== "string") {
                throw new HttpError(400, "Say which invite.");
            }

            // Only whoever made it ends it; for anyone else it stays as it was, and nothing says whether it exists.
            auth.cancelInvite(body.code, user);

            return json(response, 200, { ok: true });
        }

        if (first === "invite" && second === undefined && method === "POST") {
            const body = (await readJson(request)) as {
                role?: unknown;
                session?: unknown;
                minutes?: unknown;
            };
            const grant = inviteGrant(user, body);
            const invite = auth.createInvite(user, grant, inviteMinutes(body));
            const here = origin(request);
            const loopback = /^https?:\/\/(localhost|127\.\d+\.\d+\.\d+|\[::1\])(:\d+)?$/.test(
                here,
            );
            const wildcard = options.listen.host === "0.0.0.0" || options.listen.host === "::";
            const lan =
                loopback && wildcard
                    ? lanAddresses().map((address) => `http://${address}:${options.listen.port}`)
                    : [];
            // A tunnel the launcher started is the way in for other devices.
            const tunnel = loopback ? app.access?.url : undefined;
            const base = tunnel ?? lan[0] ?? here;
            const link = `${base}/join/${invite.code}`;
            // An invite whose QR code could not be made is never shown: it ends rather than stay live, unseen.
            const svg = await QRCode.toString(link, {
                type: "svg",
                margin: 1,
                color: { dark: "#000000", light: "#ffffff" },
            }).catch((error: unknown) => {
                auth.cancelInvite(invite.code, user);

                throw error;
            });

            return json(response, 200, {
                ...invite,
                grant,
                url: link,
                svg,
                alternatives: (tunnel === undefined ? lan.slice(1) : lan).map(
                    (address) => `${address}/join/${invite.code}`,
                ),
                // Only this device can open a loopback link.
                local: loopback && lan.length === 0 && tunnel === undefined,
                ...(app.access === undefined ? {} : { access: app.access }),
            });
        }

        if (first === "classifier" && second === "local") {
            if (third === undefined && method === "GET") {
                return json(response, 200, app.localClassifierStatus(user));
            }

            if (third === "setup" && fourth === undefined && method === "POST") {
                return json(response, 200, await app.setupLocalClassifier(user));
            }

            if (third === undefined && method === "DELETE") {
                return json(response, 200, await app.removeLocalClassifier(user));
            }
        }

        if (first === "restart" && method === "POST") {
            requireOwner(user);

            if (!app.supervised) {
                throw new HttpError(409, "Start Nadi with bin/nadi.js to restart from the app.");
            }

            json(response, 200, { ok: true });
            setTimeout(() => options.restart(), 100);

            return;
        }

        if (first === "update") {
            requireOwner(user);

            return updateRoutes(route, `${method} ${parts.slice(1).join("/")}`);
        }

        return extraApiRoutes(route, parts);
    };

    /** Updates of Nadi itself (Settings → Server). Only `apply` installs one. */
    async function updateRoutes({ request, response, user }: ApiRequest, action: string) {
        const status = async () => {
            const running = await runningNow(app, user);

            return json(response, 200, {
                ...(await updates.status()),
                activeTurns: running.filter(({ busy }) => busy).length,
            });
        };

        switch (action) {
            case "GET ":
                return status();
            case "POST check":
                await updates.check();

                return status();
            case "PUT channel":
                updates.setChannel((await readJson<{ channel?: unknown }>(request)).channel);

                return status();

            case "POST upload": {
                const stream = request.iterator({ destroyOnReturn: false });
                const header = String(request.headers["x-filename"] ?? "nadi-update.zip");
                const name = new URLSearchParams(
                    `name=${header.replaceAll("&", "%26").replaceAll("+", "%2B")}`,
                ).get("name")!;

                return json(response, 200, await updates.uploadZip(stream, name));
            }

            case "POST apply": {
                const started = await updates.apply(await readJson(request));

                json(response, 200, { ok: true, ...started });
                setTimeout(() => options.update?.(), 100);

                return;
            }

            default:
                throw new HttpError(404, "Not found");
        }
    }
}

async function answerApprovalRoute({ app, request, response, user }: ApiRequest, id: string) {
    const body = await readJson<{
        allow?: boolean;
        always?: boolean;
        values?: unknown;
        nonce?: unknown;
    }>(request);

    // An id may contain slashes (Codemode's nested calls). Only HTTP opts into hidden group cards.
    if (
        !(await app.answerApproval(
            id,
            body.allow === true,
            user,
            body.always === true,
            body.values,
            { nonce: body.nonce },
        ))
    ) {
        throw new HttpError(404, "That approval is no longer pending");
    }

    return json(response, 200, { ok: true });
}

async function groupRoutes(route: ApiRequest, parts: string[], method: string) {
    const [, id, action, botId] = parts;
    const { app, request, response, user } = route;
    const groups = app.groups;

    if (id === undefined) {
        return method === "POST"
            ? json(response, 200, await groups.create(user, await readJson(request)))
            : json(response, 200, { groups: await groups.list(user) });
    }

    if (action === undefined && method === "GET") {
        return json(response, 200, await groups.get(user, id));
    }

    if (action === "members" && botId !== undefined) {
        return groupMemberRoutes(route, id, botId, method, parts.slice(4));
    }

    if (action === "tasks" && method === "POST" && parts.length === 5 && parts[4] === "stop") {
        await groups.stopTask(user, id, botId!);

        return json(response, 200, { ok: true });
    }

    if (action === "lineage" && method === "GET" && botId === undefined) {
        response.setHeader("cache-control", "no-store");

        return json(response, 200, await groups.lineage(user, id));
    }

    if (action === "upload" && method === "POST" && botId === undefined) {
        return groupUpload(route, id);
    }

    if (method !== "POST" || botId !== undefined) {
        throw new HttpError(404, "Unknown group route");
    }

    switch (action) {
        case "messages":
            return json(response, 200, await groups.send(user, id, await readJson(request)));
        case "members":
            await groups.addMember(user, id, await readJson(request));
            break;
        case "stop":
            await groups.stop(user, id);
            break;
        case "delete":
            await groups.remove(user, id);
            break;
        default:
            throw new HttpError(404, "Unknown group route");
    }

    return json(response, 200, { ok: true });
}

const MAX_GROUP_UPLOAD = 50 * 1024 * 1024;

/**
 * Stage one file for a group message: streamed to the group's own staging folder (no conversation's upload folder)
 * under a unique name, which is all the browser gets back as its id (never the path).
 */
async function groupUpload(route: ApiRequest, id: string) {
    const { app, request, response, url, user } = route;

    if (Number(request.headers["content-length"] ?? 0) > MAX_GROUP_UPLOAD) {
        throw new HttpError(413, "Files can be up to 50 MB");
    }

    const { folder } = await app.groups.uploadFolder(user, id);
    const raw = basename(url.searchParams.get("name") ?? "upload")
        .replace(/[^\w.\- ()]+/g, "_")
        .trim();
    const name = raw === "" || raw.startsWith(".") ? `upload${raw}` : raw.slice(0, 120);
    const staged = `${Date.now().toString(36)}-${randomUUID().slice(0, 8)}-${name}`;
    const file = join(folder, staged);
    let size = 0;

    request.on("data", (chunk: Buffer) => {
        size += chunk.length;

        if (size > MAX_GROUP_UPLOAD) {
            request.destroy(new HttpError(413, "Files can be up to 50 MB"));
        }
    });

    try {
        await pipeline(request, createWriteStream(file, { mode: 0o600, flags: "wx" }));
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
            rmSync(file, { force: true });
        }

        throw error instanceof HttpError
            ? error
            : new HttpError(400, "The upload stopped before it finished");
    }

    // A group deleted while this streamed keeps nothing of it.
    try {
        await app.groups.uploadFolder(user, id);
    } catch (error) {
        rmSync(file, { force: true });

        throw error;
    }

    const mime = String(request.headers["content-type"] ?? "")
        .split(";")[0]!
        .trim();

    return json(response, 200, {
        id: staged,
        name,
        mime: mime || "application/octet-stream",
        size,
    });
}

async function groupMemberRoutes(
    route: ApiRequest,
    id: string,
    botId: string,
    method: string,
    tail: string[],
) {
    const { app, request, response, user } = route;

    if (method === "GET" && tail.length === 1 && tail[0] === "capabilities") {
        return json(response, 200, await app.groups.capabilities(user, id, botId));
    }

    if (method === "PUT" && tail.length === 1 && tail[0] === "model") {
        return json(
            response,
            200,
            await app.groups.setMemberModel(user, id, botId, await readJson(request)),
        );
    }

    if (method === "DELETE" && tail.length === 0) {
        await app.groups.removeMember(user, id, botId);

        return json(response, 200, { ok: true });
    }

    throw new HttpError(404, "Unknown group member route");
}

async function extraApiRoutes(route: ApiRequest, parts: string[]) {
    const path = `${route.request.method} ${parts.join("/")}`;

    if (["POST seen", "POST sidebar-layout"].includes(path)) {
        return sidebarLayoutRoute(route, path);
    }

    if (parts.length === 2 && parts[0] === "secrets" && parts[1] === "env-names") {
        return botEnvNamesRoute(route);
    }

    if (parts[0] === "prompt-actions" && parts.length === 1 && route.request.method === "GET") {
        if (route.user.role !== "owner") {
            throw new HttpError(403, "Only the owner can do that");
        }

        const { loadPredefinedPrompts } = await import("../models/functions/prompts.ts");

        route.response.setHeader("cache-control", "no-store");

        return json(route.response, 200, { prompts: loadPredefinedPrompts() });
    }

    if (
        parts[0] === "hooks" &&
        parts[1] !== undefined &&
        parts[2] === "gate" &&
        parts[3] === undefined &&
        route.request.method === "PUT"
    ) {
        const { setHookGateRoute } = await import("./routine-routes.ts");

        return setHookGateRoute(route, parts[1]);
    }

    if (parts[0] === "camofox") {
        const { camofoxRoutes } = await import("./camofox-routes.ts");

        return camofoxRoutes(route, parts);
    }

    return externalHistoryRoutes(route, parts);
}

async function sidebarLayoutRoute({ app, request, response, user }: ApiRequest, path: string) {
    if (path === "POST seen") {
        const body = await readJson<Record<string, unknown>>(request, 512 * 1024);

        return json(response, 200, await app.userAttention.update(user, body));
    }

    const body = await readJson<Record<string, unknown>>(
        request,
        app.sidebarLayout.requestBytes,
    ).catch((error: unknown) => {
        if (error instanceof HttpError && error.status === 413) {
            throw new HttpError(400, "Sidebar layout is too large.");
        }

        throw error;
    });

    return json(response, 200, await app.sidebarLayout.set(user, body));
}

async function botEnvNamesRoute({ app, request, response, user }: ApiRequest) {
    if (user.role !== "owner" || user.sessions !== undefined) {
        throw new HttpError(403, "Only the owner can do that");
    }

    response.setHeader("cache-control", "no-store");

    if (request.method === "GET") {
        return json(response, 200, { botEnvNames: app.config.botEnvNames });
    }

    if (request.method === "PUT") {
        const body = await readJson<{ botEnvNames?: unknown } | null>(request);

        return json(response, 200, { botEnvNames: app.config.setBotEnvNames(body?.botEnvNames) });
    }

    throw new HttpError(404, "Unknown API route");
}

async function settingsRoutes(
    route: ApiRequest,
    first: string,
    second: string | undefined,
    method: string,
) {
    const { app, request, response, user } = route;

    if (first === "subagent-models" && second === undefined && method === "POST") {
        const body = await readJson<{ model?: unknown; allowed?: unknown }>(request);

        return json(response, 200, {
            subagentModels: await app.allowSubagentModel(user, body.model, body.allowed),
        });
    }

    if (first === "settings" && method === "POST") {
        return updateSettings(route);
    }

    if (first === "settings" && second === "limits" && method === "GET") {
        return json(response, 200, app.limits(user));
    }

    if (first === "settings" && second === "experimental" && method === "GET") {
        response.setHeader("cache-control", "no-store");

        return json(response, 200, app.experimentalSettings(user));
    }

    throw new HttpError(404, "Unknown API route");
}

async function updateSettings({ app, request, response, user }: ApiRequest) {
    const body = await readJson<Record<string, unknown> | null>(request);

    if (typeof body !== "object" || body === null || Array.isArray(body)) {
        throw new HttpError(400, "Settings must be an object.");
    }

    const settings = {
        approvalRule: (value: unknown) => app.setApprovalRule(user, value),
        defaultModel: (value: unknown) => app.setDefaultModel(user, value),
        titleModel: (value: unknown) => app.setTitleModel(user, value),
        compactionModel: (value: unknown) => app.setFunctionModel(user, "compactionModel", value),
        compactionThinking: (value: unknown) =>
            app.setFunctionModel(user, "compactionThinking", value),
        visionModel: (value: unknown) => app.setFunctionModel(user, "visionModel", value),
        visionMode: (value: unknown) => app.setFunctionModel(user, "visionMode", value),
        visionTimeoutSec: (value: unknown) => app.setFunctionModel(user, "visionTimeoutSec", value),
        visionFallback: (value: unknown) => app.setFunctionModel(user, "visionFallback", value),
        classifyModel: (value: unknown) => app.setFunctionModel(user, "classifyModel", value),
        imageModel: (value: unknown) => app.setFunctionModel(user, "imageModel", value),
        localClassifierEnabled: (value: unknown) =>
            app.setFunctionModel(user, "localClassifierEnabled", value),
        ...Object.fromEntries(
            [...TRANSCRIPTION_KEYS, ...TTS_KEYS].map((key) => [
                key,
                (value: unknown) => app.setFunctionModel(user, key, value),
            ]),
        ),
        noidCompactAt: (value: unknown) => app.setMainBotCompactAt(user, value),
        subagentModels: (value: unknown) => app.setSubagentModels(user, value),
        sharedPromptCache: (value: unknown) => app.setSharedPromptCache(user, value),
        autoApproveBotCreate: (value: unknown) => app.setAutoApproveBotCreate(user, value),
    };
    const chosen = Object.entries(settings).filter(([key]) => body[key] !== undefined);

    // Several keys: checked together and saved in one config write, unknown keys refused.
    if (Object.keys(body).length > 1) {
        return json(response, 200, { ok: true, ...(await app.updateSettings(user, body)) });
    }

    if (body.limits !== undefined) {
        return json(response, 200, { ok: true, ...(await app.setLimits(user, body.limits)) });
    }

    if (body.uiPrefs !== undefined) {
        return json(response, 200, { ok: true, uiPrefs: await app.setUiPrefs(user, body.uiPrefs) });
    }

    for (const [key, apply] of chosen) {
        await apply(body[key]);
    }

    return json(response, 200, { ok: true });
}

async function botToolSettings(
    { app, request, response, url, user }: ApiRequest,
    id: ReturnType<typeof conversationId>,
    method: string,
    arg?: string,
) {
    if (arg === "diagnose" || arg === "template-preview" || arg === "template") {
        return botToolTemplateRoutes({ app, request, response, url, user }, id, method, arg);
    }

    if (method === "GET" && arg === undefined) {
        const chat = url.searchParams.get("conversationId");
        const template = url.searchParams.get("template");

        return json(
            response,
            200,
            await app.toolPolicies.view(
                user,
                id,
                chat === null ? undefined : conversationId(chat),
                template === null
                    ? undefined
                    : { id: template, mode: url.searchParams.get("mode") },
            ),
        );
    }

    if (method === "POST" && arg === undefined) {
        return json(response, 200, await app.toolPolicies.save(user, id, await readJson(request)));
    }

    if (method === "POST" && arg === "follow-file") {
        return json(response, 200, await app.toolPolicies.followLocalFile(user, id));
    }

    if (method === "POST" && arg === "file") {
        return json(
            response,
            200,
            await app.toolPolicies.saveFile(user, id, await readJson(request)),
        );
    }

    throw new HttpError(404, "Unknown API route");
}

async function botToolTemplateRoutes(
    { app, request, response, url, user }: ApiRequest,
    id: ReturnType<typeof conversationId>,
    method: string,
    arg: "diagnose" | "template-preview" | "template",
) {
    requireUnscopedToolOwner(user);

    if (method === "GET" && arg === "diagnose") {
        const chat = url.searchParams.get("conversationId");

        if (url.searchParams.has("capabilities")) {
            return json(response, 200, {
                capabilities: await app.toolPolicies.chatCapabilities(
                    user,
                    id,
                    chat === null ? id : conversationId(chat),
                ),
            });
        }

        return json(
            response,
            200,
            await app.toolPolicies.diagnose(user, id, {
                tool: url.searchParams.get("tool"),
                q: url.searchParams.get("q"),
                picker: url.searchParams.has("picker"),
                chat: chat === null ? undefined : conversationId(chat),
            }),
        );
    }

    if (method === "POST" && (arg === "template-preview" || arg === "template")) {
        const body = await readJson<Record<string, unknown>>(request);
        const result =
            arg === "template-preview"
                ? await app.toolPolicies.previewBinding(user, id, body)
                : await app.toolPolicies.saveBinding(user, id, body);

        return json(response, 200, result);
    }

    throw new HttpError(404, "Unknown API route");
}

async function botModelSettings(
    { app, request, response, user }: ApiRequest,
    id: ReturnType<typeof conversationId>,
    method: string,
    arg?: string,
) {
    if (user.sessions !== undefined) {
        throw new HttpError(403, "Only the owner can edit file model settings.");
    }

    if (method === "GET" && arg === undefined) {
        return json(response, 200, await app.bots.modelSettings(user, id));
    }

    if (method === "POST" && arg === "file") {
        return json(
            response,
            200,
            await app.bots.saveModelDefaults(user, id, await readJson(request)),
        );
    }

    if (method === "POST" && arg === "speed") {
        const body = await readJson<{ speed?: unknown } | null>(request);

        return json(response, 200, await app.bots.saveProfileSpeed(user, id, body?.speed));
    }

    if (method === "POST" && arg === "follow-file") {
        return json(response, 200, await app.bots.followFileModel(user, id));
    }

    throw new HttpError(404, "Unknown API route");
}

async function skillFolderGet(
    app: ApiRequest["app"],
    folders: typeof import("../nadi/skills/skill-folders.ts"),
    action: string | undefined,
) {
    if (action === undefined) {
        return folders.folderSettings(app);
    }

    if (action === "detect") {
        return folders.detectSkillFolders(app);
    }

    throw new HttpError(404, "Unknown API route");
}

/** the owner's global skill folders (`nadi/skills/skill-folders.ts`); a refused folder is 400 `{ message, path }`. */
async function skillFolderRoutes(
    { app, request, response, user }: ApiRequest,
    action: string | undefined,
    method: string,
) {
    if (user.role !== "owner" || user.sessions !== undefined) {
        throw new HttpError(403, "Only the owner manages skill folders.");
    }

    const folders = await import("../nadi/skills/skill-folders.ts");

    try {
        if (method === "GET") {
            return json(response, 200, await skillFolderGet(app, folders, action));
        }

        if (action === undefined && method === "PUT") {
            return json(
                response,
                200,
                await folders.saveFolderSettings(app, await readJson(request)),
            );
        }

        if (action === "downloads" && method === "PUT") {
            return json(
                response,
                200,
                await folders.saveDownloadsFolder(app, await readJson(request)),
            );
        }

        if (action === "check" && method === "POST") {
            const body = await readJson<{ path?: unknown; bot?: unknown }>(request);

            const bot = body.bot === undefined ? undefined : conversationId(String(body.bot));

            if (bot !== undefined) {
                app.requireSee(user, bot);
            }

            return json(response, 200, await folders.checkFolder(app, body.path, bot));
        }
    } catch (error) {
        if (error instanceof folders.FolderRefusal) {
            return json(response, 400, {
                error: error.message,
                message: error.message,
                path: error.path,
            });
        }

        throw error;
    }

    throw new HttpError(404, "Unknown API route");
}

async function sessionRoutes(
    { app, request, response, user }: ApiRequest,
    [, id, action, extra]: string[],
    method: string,
    requireOwner: (user: User) => void,
) {
    if (method === "GET" && id === undefined) {
        return json(response, 200, app.sessions(user));
    }

    if (method === "GET" && action === "prompt-sources" && extra === undefined) {
        requireOwner(user);
        response.setHeader("cache-control", "no-store");

        return json(response, 200, await app.promptSources(conversationId(id), user));
    }

    if (method === "GET" && action === "lineage" && extra === undefined) {
        response.setHeader("cache-control", "no-store");

        return json(response, 200, await app.sessionLineage(conversationId(id), user));
    }

    if (method === "POST" && id === undefined) {
        const body = await readJson<{ cwd?: string; title?: string; worktree?: unknown }>(request);

        return json(response, 200, await app.commands.createInteractiveSession(user, body));
    }

    if (method === "POST" && action === undefined) {
        const body = await readJson<{
            title?: string;
            archived?: boolean;
            naming?: { status?: unknown; effort?: unknown };
        }>(request);
        const { repeating } = await app.commands.updateSession(
            conversationId(id),
            user,
            body as Parameters<typeof app.commands.updateSession>[2],
        );

        return json(response, 200, { ok: true, repeating });
    }

    throw new HttpError(404, "Unknown API route");
}

async function botSkillSettings(
    { app, request, response, user, url }: ApiRequest,
    id: ReturnType<typeof conversationId>,
    method: string,
    arg?: string,
) {
    if (user.role !== "owner" || user.sessions !== undefined) {
        throw new HttpError(403, "Only the owner can edit a bot's skills.");
    }

    if (arg === undefined && method === "GET") {
        const preview = url.searchParams.has("preload")
            ? url.searchParams.getAll("preload")
            : undefined;
        const folders = url.searchParams.has("folder")
            ? url.searchParams.getAll("folder")
            : undefined;

        return json(response, 200, await app.bots.skillSettings(user, id, preview, folders));
    }

    if (arg === undefined && method === "POST") {
        return json(response, 200, await app.bots.saveSkills(user, id, await readJson(request)));
    }

    throw new HttpError(404, "Unknown API route");
}

const domainApi = new Map<string | undefined, typeof botRoutes>([
    [
        "onboarding",
        async (route, parts) =>
            (await import("./onboarding-routes.ts")).onboardingRoutes(route, parts),
    ],
    ["watch", watchRoute],
    ["bots", botRoutes],
    ["bot-packs", botPackRoutes],
    ["tool-groups", toolGroupRoutes],
    ["tool-templates", toolTemplateRoutes],
    ["profile-sessions", profileSessionRoutes],
    ["bot-home", botHomeRoutes],
    ["bot-retirement", botRetirementRoutes],
    [
        "routines",
        async (route, parts, method) =>
            (await import("./routine-routes.ts")).routineApiRoutes(route, parts, method),
    ],
    [
        "gates",
        async (route, parts, method) =>
            (await import("./routine-routes.ts")).gateApiRoutes(route, parts, method),
    ],
    [
        "tts",
        async (route, parts, method) =>
            (await import("./tts-route.ts")).ttsRoutes(route, parts, method),
    ],
]);

async function toolGroupRoutes(
    { app, request, response, user }: ApiRequest,
    [, id, extra]: string[],
    method: string,
) {
    if (user.role !== "owner" || user.sessions !== undefined) {
        throw new HttpError(403, "Only the owner can manage tool groups.");
    }

    if (extra !== undefined) {
        throw new HttpError(404, "Unknown API route");
    }

    if (method === "GET" && id === undefined) {
        return json(response, 200, await app.toolPolicies.groups(user));
    }

    if (method === "POST" && id === undefined) {
        const { id: key, ...definition } = await readJson<Record<string, unknown>>(request);

        app.config.editToolGroup(typeof key === "string" ? key : "", { definition, create: true });
        await app.toolPolicies.syncTemplates();

        return json(response, 201, await app.toolPolicies.groups(user));
    }

    if (method === "PUT" && id !== undefined) {
        app.config.editToolGroup(id, { definition: await readJson(request) });
        await app.toolPolicies.syncTemplates();

        return json(response, 200, await app.toolPolicies.groups(user));
    }

    if (method === "DELETE" && id !== undefined) {
        app.config.editToolGroup(id, null);
        await app.toolPolicies.syncTemplates();

        return json(response, 200, await app.toolPolicies.groups(user));
    }

    throw new HttpError(404, "Unknown API route");
}

async function toolTemplateRoutes(
    { app, request, response, user }: ApiRequest,
    [, id, extra]: string[],
    method: string,
) {
    requireUnscopedToolOwner(user);
    const templates = await import("../nadi/tools/tool-templates.ts");

    if (extra !== undefined) {
        throw new HttpError(404, "Unknown API route");
    }

    if (method === "GET" && id === undefined) {
        return json(response, 200, await templates.listTemplates(app));
    }

    if (method === "POST" && id === "preview") {
        return json(response, 200, await templates.previewTemplate(app, await readJson(request)));
    }

    if (method === "POST" && id === "seed") {
        return json(response, 200, await templates.seedTemplates(app));
    }

    if ((method === "PUT" || method === "DELETE") && id !== undefined) {
        const body = await readJson<Record<string, unknown>>(request);

        return json(
            response,
            200,
            await templates.saveTemplate(app, user, id, body, method === "DELETE"),
        );
    }

    throw new HttpError(404, "Unknown API route");
}

async function botRetirementRoutes(route: ApiRequest, [, botId, extra]: string[], method: string) {
    if (method !== "POST" || botId === undefined || extra !== undefined) {
        throw new HttpError(404, "Unknown API route");
    }

    const { app, request, response, user } = route;
    const body = await readJson<{ retired?: unknown } | null>(request);

    await app.bots.setRetired(user, conversationId(botId), body?.retired);

    return json(response, 200, { ok: true });
}

/** A page from before an update can send a choice under a name this server ignores: refuse it before a chat exists. */
function refuseUnknownFields(body: unknown, known: readonly string[]): void {
    if (Object.keys(body ?? {}).some((field) => !known.includes(field))) {
        throw new HttpError(400, "This page is out of date. Reload it, then start the chat again.");
    }
}

async function profileSessionRoutes(
    route: ApiRequest,
    [, botId, action, extra]: string[],
    method: string,
) {
    if (method === "GET" && botId !== undefined && action === "preview" && extra === undefined) {
        const { app, response, user } = route;
        const { previewProfileSession } =
            await import("../nadi/bots/coordination/profile-sessions.ts");

        return json(response, 200, await previewProfileSession(app, user, conversationId(botId)));
    }

    if (method !== "POST" || botId === undefined || extra !== undefined) {
        throw new HttpError(404, "Unknown API route");
    }

    if (action === "submit") {
        return profileFirstSubmit(route, botId);
    }

    if (action !== undefined) {
        throw new HttpError(404, "Unknown API route");
    }

    const { app, request, response, user } = route;
    const body = await readJson<Record<string, unknown> | null>(request);

    refuseUnknownFields(body, ["requestId", "samskaraOff", "model", "thinkingLevel", "speed"]);

    const { startProfileSession, checkedSamskaraOff } =
        await import("../nadi/bots/coordination/profile-sessions.ts");

    return json(
        response,
        200,
        await startProfileSession(app, user, conversationId(botId), body?.requestId, {
            samskaraOff: checkedSamskaraOff(body?.samskaraOff),
            interactiveDraft: body ?? undefined,
        }),
    );
}

async function botHomeRoutes(
    { app, request, response, user, url }: ApiRequest,
    [, botId, action, extra]: string[],
    method: string,
) {
    if (botId === undefined || extra !== undefined) {
        throw new HttpError(404, "Unknown API route");
    }

    const anchor = conversationId(botId);
    const { assignBotHomeFolder, getBotHome, mutateBotHomeFolder, setBotHomePin } =
        await import("../nadi/bots/bot-home.ts");

    if (action === undefined && method === "GET") {
        const folderId = url.searchParams.get("folder") ?? undefined;

        return json(response, 200, await getBotHome(app, user, anchor, { folderId }));
    }

    if (method !== "POST") {
        throw new HttpError(405, "Method not allowed");
    }

    if (action === "pin") {
        const body = await readJson<{ sessionId?: unknown; pinned?: unknown } | null>(request);

        return json(response, 200, await setBotHomePin(app, user, anchor, body));
    }

    if (action === "folders") {
        const body = await readJson<{ action?: unknown; id?: unknown; name?: unknown } | null>(
            request,
        );

        return json(response, 200, await mutateBotHomeFolder(app, user, anchor, body));
    }

    if (action === "assign") {
        const body = await readJson<{ sessionId?: unknown; folderId?: unknown } | null>(request);

        return json(response, 200, await assignBotHomeFolder(app, user, anchor, body));
    }

    throw new HttpError(404, "Unknown API route");
}

async function profileFirstSubmit({ app, request, response, user }: ApiRequest, botId: string) {
    const { submitProfileSession } = await import("../nadi/bots/coordination/profile-sessions.ts");

    try {
        const body = await readJson<{
            attempt?: unknown;
            text?: unknown;
            samskaraOff?: unknown;
            model?: unknown;
            thinkingLevel?: unknown;
            speed?: unknown;
        }>(request);

        refuseUnknownFields(body, [
            "attempt",
            "text",
            "samskaraOff",
            "model",
            "thinkingLevel",
            "speed",
        ]);

        const receipt = await submitProfileSession(app, user, conversationId(botId), body);

        return json(response, 200, receipt);
    } catch (error) {
        // Only this path and a known pre-admission rejection may unlock the editor.
        if (error instanceof HttpError && error.status < 500) {
            return json(response, error.status, {
                error: error.message,
                disposition: "not-admitted",
            });
        }

        throw error;
    }
}

async function botMove(
    { app, request, response, user }: ApiRequest,
    id: ReturnType<typeof conversationId>,
    method: string,
    arg?: string,
) {
    if (method !== "POST" || arg !== undefined) {
        throw new HttpError(404, "Unknown API route");
    }

    const { moveBot } = await import("../nadi/bots/bot-move.ts");

    return json(response, 200, await moveBot(app, user, id, await readJson(request)));
}

/** Recommend in Edit bot: the classifier's picks for one tab, for the unsaved draft only (`nadi/bots/recommend.ts`). */
async function botRecommend(
    { app, request, response, user }: ApiRequest,
    id: ReturnType<typeof conversationId>,
    method: string,
    arg?: string,
) {
    if (method !== "POST" || arg !== undefined) {
        throw new HttpError(404, "Unknown API route");
    }

    const { recommend } = await import("../nadi/bots/recommend.ts");

    return json(response, 200, await recommend(app, user, id, await readJson(request)));
}

async function botAgentFile(
    { app, request, response, user }: ApiRequest,
    id: ReturnType<typeof conversationId>,
    method: string,
    arg?: string,
) {
    if (arg !== undefined || (method !== "GET" && method !== "PUT")) {
        throw new HttpError(404, "Unknown API route");
    }

    const { readRawAgentFile, rawAgentFileAnchor, saveRawAgentFile } =
        await import("../nadi/agent-files/agent-file-raw.ts");
    const anchor = { app, user, id };

    response.setHeader("cache-control", "no-store");

    if (method === "GET") {
        return json(response, 200, readRawAgentFile(anchor));
    }

    rawAgentFileAnchor(anchor);
    const revision = /^"([a-f0-9]{64})"$/.exec(request.headers["if-match"] ?? "")?.[1];

    if (revision === undefined) {
        throw new HttpError(400, "Load the agent file before saving.");
    }

    const { MAX_AGENT_FILE_BYTES } = await import("../nadi/agent-files/agent-files.ts");
    const { readBody } = await import("./io.ts");
    const bytes = await readBody(request, MAX_AGENT_FILE_BYTES);
    let source: string;

    try {
        source = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
        throw new HttpError(400, "The agent file must be UTF-8.");
    }

    return json(response, 200, await saveRawAgentFile(anchor, revision, source));
}

async function botRename(
    { app, request, response, user }: ApiRequest,
    id: ReturnType<typeof conversationId>,
    method: string,
    arg?: string,
) {
    if (method !== "POST" || arg !== undefined) {
        throw new HttpError(404, "Unknown API route");
    }

    requireUnscopedToolOwner(user);
    const { renameFileBot } = await import("../nadi/bots/bot-rename.ts");

    return json(response, 200, await renameFileBot(app, user, id, await readJson(request)));
}

const botSettingsApi = new Map<string | undefined, typeof botModelSettings>([
    ["rename", botRename],
    ["agent-file", botAgentFile],
    ["move", botMove],
    ["recommend", botRecommend],
    ["tools", botToolSettings],
    ["model", botModelSettings],
    ["skills", botSkillSettings],
]);

async function botPackRoutes(
    { app, request, response, user }: ApiRequest,
    parts: string[],
    method: string,
) {
    requireUnscopedToolOwner(user);

    if (
        (parts.length !== 1 && !(parts.length === 2 && parts[1] === "updates")) ||
        (method !== "GET" && method !== "POST")
    ) {
        throw new HttpError(404, "Unknown API route");
    }

    const { installBotPacks, listBotPacks, listStarterUpdates, applyStarterUpdates } =
        await import("../nadi/bots/bot-packs.ts");

    if (parts[1] === "updates") {
        return json(
            response,
            200,
            method === "GET"
                ? listStarterUpdates(app)
                : await applyStarterUpdates(app, (await readJson<{ ids: string[] }>(request))?.ids),
        );
    }

    const result =
        method === "GET" ? listBotPacks(app) : await installBotPacks(app, await readJson(request));

    return json(response, 200, result);
}

async function botRoutes(route: ApiRequest, parts: string[], method: string) {
    const { app, request, response, user } = route;
    const [, botId, action, arg] = parts;

    if (botId === undefined && method === "POST") {
        return json(
            response,
            200,
            await app.bots.createWithFile(user, await readJson<BotRequest>(request)),
        );
    }

    if (botId === undefined || botId === "main") {
        throw new HttpError(404, "Unknown API route");
    }

    const id = conversationId(botId);
    const settings = botSettingsApi.get(action);

    if (settings !== undefined) {
        return settings(route, id, method, arg);
    }

    if (action === "changes") {
        if (method === "GET" && arg === undefined) {
            return json(response, 200, { changes: await app.botSettings.changes(user, id) });
        }

        // A codemode call's id holds a slash, already split into another path component.
        if (method === "POST" && parts.length > 4 && parts.at(-1) === "undo") {
            return json(
                response,
                200,
                await app.botSettings.undo(user, id, parts.slice(3, -1).join("/")),
            );
        }

        throw new HttpError(404, "Unknown API route");
    }

    if (action === "clone" && method === "POST" && arg === undefined) {
        requireUnscopedToolOwner(user);
        const body = (await readJson<BotRequest | null>(request)) ?? {};
        const snap = await app.toolPolicies.cloneSnapshot(user, id);
        const agent = await app.agentState(id);
        const kind: "computer" | "host" =
            body.kind === "host" || body.kind === "computer"
                ? body.kind
                : snap.bot.kind === "host"
                  ? "host"
                  : "computer";
        const folder =
            kind === "host" ? (body.folder ?? snap.bot.workspacePath ?? app.cwdOf(id)) : undefined;
        const selection = {
            ...(snap.usesDefaults ? { defaultTools: true as const } : { tools: snap.tools }),
            mcp: snap.mcp,
            system: {
                ...snap.system,
                ...(kind === "host" ? { desktop: false } : {}),
            },
            ...(snap.skills !== undefined ? { skills: snap.skills } : {}),
            ...(snap.excludeSkills !== undefined ? { excludeSkills: snap.excludeSkills } : {}),
        };
        const created = await app.bots.createWithFile(
            user,
            {
                name: body.name ?? `${snap.bot.name} copy`,
                role: body.role ?? snap.bot.role,
                instructions: body.instructions ?? agent?.instructions,
                kind,
                ...(folder !== undefined ? { folder } : {}),
            },
            selection,
        );

        return json(response, 200, created);
    }

    if (method === "POST") {
        const bot =
            action === "name"
                ? await app.bots.suggestName(user, id)
                : await app.bots.update(user, id, await readJson<BotRequest>(request));

        return json(response, 200, bot);
    }

    throw new HttpError(404, "Unknown API route");
}

async function watchRoute(
    { app, user, request, response }: ApiRequest,
    parts: string[],
    method: string,
) {
    if (method !== "POST" || parts.length !== 1) {
        throw new HttpError(404, "Unknown API route");
    }

    const body = await readJson<{ connection?: unknown; rooms?: unknown; seq?: unknown }>(request);

    if (typeof body?.connection !== "string" || body.connection.length === 0) {
        throw new HttpError(400, "connection must be a non-empty string");
    }

    if (!Array.isArray(body.rooms) || body.rooms.length > 4) {
        throw new HttpError(400, "rooms must be a list of at most 4 additional rooms");
    }

    if (body.seq !== undefined && !Number.isSafeInteger(body.seq)) {
        throw new HttpError(400, "seq must be a whole number");
    }

    const rooms = body.rooms.map((room: { conversationId?: unknown; have?: unknown } | null) => {
        if (typeof room?.conversationId !== "number" && typeof room?.conversationId !== "string") {
            throw new HttpError(400, "Each room must name a conversationId");
        }

        return {
            conversationId: conversationId(String(room.conversationId)),
            have: typeof room.have === "string" ? keptPart(room.have) : undefined,
        };
    });

    return json(
        response,
        200,
        await app.setWatch(user, body.connection, rooms, body.seq as number | undefined),
    );
}

function parseReviewBody(body: { seen?: unknown; allForTarget?: unknown; ids?: unknown } | null) {
    const data = body ?? {};

    if (data.seen !== undefined && typeof data.seen !== "boolean") {
        throw new HttpError(400, "seen must be a boolean");
    }

    if (data.allForTarget !== undefined && typeof data.allForTarget !== "boolean") {
        throw new HttpError(400, "allForTarget must be a boolean");
    }

    if (
        data.ids !== undefined &&
        (!Array.isArray(data.ids) || !data.ids.every((each) => typeof each === "string"))
    ) {
        throw new HttpError(400, "ids must be an array of strings");
    }

    return {
        seen: data.seen ?? true,
        allForTarget: data.allForTarget === true,
        ...(data.ids === undefined ? {} : { ids: data.ids }),
    };
}

async function delegationRoutes(
    route: Pick<ApiRequest, "app" | "user" | "request" | "response">,
    id: string,
    action: string | undefined,
    method: string,
) {
    if (method !== "POST") {
        throw new HttpError(404, "Unknown API route");
    }

    if (action === "stop") {
        await route.app.bots.delegations.stopTask(route.user, id);

        return json(route.response, 200, { ok: true });
    }

    if (action === "review") {
        const body = await readJson<{ seen?: unknown; allForTarget?: unknown; ids?: unknown }>(
            route.request,
        );
        const ids = await route.app.bots.delegations.setReviewSeen(
            route.user,
            id,
            parseReviewBody(body),
        );

        return json(route.response, 200, { ok: true, ids });
    }

    throw new HttpError(404, "Unknown API route");
}
