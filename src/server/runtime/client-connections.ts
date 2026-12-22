import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { User } from "./config.ts";
import { chatIsArchived } from "../storage/docs.ts";
import { describe, HttpError } from "./errors.ts";
import type { PersonFace } from "../nadi/bots/bots.ts";
import { type Client as RoomClient, Room } from "../sessions/room.ts";
import type { NadiApp } from "../app.ts";
import { browserEvent } from "./browser-themes.ts";

const context = BACKGROUND_CONTEXT;

/**
 * The most conversations a tab gets live peeks for at once: the sessions on its screen, and the subagents working
 * there, each row asking for its own as the tiles do.
 */
export const MAX_PEEKS = 20;

/** How long the session list waits for the open chat's first view: one slow to open must not hold the sidebar. */
const ROOM_FIRST_MS = 1000;

type Client = RoomClient & { activeAt?: number };

type ConnectionHost = {
    closing: () => boolean;
    sendSessions: (client: Client, user: User) => void;
    sendBoard: (client: Client, user: User) => void;
    scheduleSessions: () => void;
    invalidateSkillPicker: (client: Client) => void;
};

export class ClientConnections {
    readonly #app: NadiApp;
    readonly #host: ConnectionHost;

    readonly #clients = new Set<Client>();
    readonly #rooms = new Map<ConversationId, Promise<Room>>();

    /** Hellos being made for tabs: `close` waits for them, as each reads the storage it closes. */
    readonly #tabHellos = new Set<Promise<unknown>>();

    constructor(app: NadiApp, host: ConnectionHost) {
        this.#app = app;
        this.#host = host;
    }

    pendingRooms() {
        return this.#rooms.values();
    }

    settleHellos() {
        return Promise.allSettled([...this.#tabHellos]);
    }

    /** Every open view builds itself again: what it shows from outside its documents changed (a model's sign-in). */
    refreshViews(): void {
        for (const pending of this.#rooms.values()) {
            void pending.then(
                (room) => room.schedule(),
                () => {},
            );
        }
    }

    /** Every connected tab. */
    get clients(): ReadonlySet<Client> {
        return this.#clients;
    }

    /** Tell every browser to reload, after a web file changed. */
    reloadClients(file: string): void {
        this.#app.refreshWebBuild();

        for (const client of this.#clients) {
            client.send("reload", { file });
        }
    }

    /**
     * Add a tab and send its hello first: what reaches it while the hello is made waits, and follows the hello in order,
     * so nothing is lost. False when the tab left meanwhile, or when the server is closing (it then gets what was sent,
     * "closing" among it, and no hello).
     */
    async #joinWithHello(client: Client): Promise<boolean> {
        const send = client.send;
        const early: [event: string, data: unknown][] = [];

        client.send = (event, data) => {
            early.push([event, data]);
        };

        this.#clients.add(client);
        let hello: Awaited<ReturnType<NadiApp["hello"]>> | undefined;

        try {
            hello = await this.#tabHello(client.user);
        } finally {
            client.send = send;
        }

        if (!this.#clients.has(client)) {
            return false;
        }

        if (hello !== undefined) {
            client.send("hello", this.#helloFor(client, hello));
        }

        for (const [event, data] of early) {
            client.send(event, data);
        }

        return hello !== undefined;
    }

    /**
     * Start sending a tab its events, its hello first. The tab may close during the waits here (opening a room, or the
     * guard's status right after a restart, when every browser reconnects at once): `detach` has then run, and the tab
     * must not be added.
     */
    async attach(client: Client): Promise<void> {
        const arriving = !this.#online(client.user.id);

        if (!(await this.#joinWithHello(client))) {
            return;
        }

        // The open chat first: the session list is large, and waits behind it.
        const entering =
            client.conversationId === undefined
                ? undefined
                : this.#enterRoom(client, client.conversationId, client.focusSeq);

        await Promise.race([entering, delay(ROOM_FIRST_MS, undefined, { ref: false })]);

        if (!this.#clients.has(client)) {
            return;
        }

        this.#host.sendSessions(client, client.user);

        if (client.user.role === "owner") {
            this.#sendOwnerNoticesOnAttach(client);
        }

        if (arriving) {
            this.peopleChanged(client.user.id);
        }

        await entering;
    }

    #connection(user: User, connection: string): Client | undefined {
        for (const client of this.#clients) {
            if (client.user.id === user.id && client.connection === connection) {
                return client;
            }
        }

        return undefined;
    }

    /**
     * Switch a live connection's focused conversation without reconnecting its event stream or re-sending `hello` /
     * `sessions`. Returns `{ ok: false }` when the connection is unknown (or belongs to another user), so the browser
     * falls back to reconnecting. A `seq` at or below one already taken arrived late and is ignored.
     */
    async focus(
        user: User,
        connection: string,
        next: ConversationId | undefined,
        have: Client["have"],
        seq?: number,
    ): Promise<{ ok: boolean; stale?: boolean }> {
        if (this.#host.closing()) {
            return { ok: false };
        }

        const client = this.#connection(user, connection);

        if (client === undefined) {
            return { ok: false };
        }

        if (seq !== undefined) {
            if (seq <= (client.focusSeq ?? -Infinity)) {
                return { ok: true, stale: true };
            }

            client.focusSeq = seq;
        } else {
            client.focusSeq = (client.focusSeq ?? 0) + 1;
        }

        const prev = client.conversationId;

        client.activeAt = this.#app.now();
        client.conversationId = next;
        client.have = next === undefined ? undefined : have;

        if (prev !== undefined && prev !== next) {
            this.#leaveRoom(client, prev);
        }

        if (next === undefined) {
            return { ok: true };
        }

        this.#unwatch(client, next);
        await this.#enterRoom(client, next, client.focusSeq);

        return { ok: true };
    }

    async #enterRoom(client: Client, id: ConversationId, turn: number | undefined): Promise<void> {
        const isCurrent = () =>
            this.#clients.has(client) && client.conversationId === id && client.focusSeq === turn;

        if (!isCurrent()) {
            return;
        }

        if (!this.#app.canOpen(client.user, id)) {
            client.send("missing", {
                conversationId: id,
                message: "This session is not shared with you.",
            });
            // Keep the tab for app-wide events only: nothing about that conversation reaches it, and it is not "there".
            client.conversationId = undefined;

            return;
        }

        try {
            const room = await this.#app.room(id);

            if (!isCurrent()) {
                this.#app.releaseRoom(room);

                return;
            }

            // The person's access can change while the room opens (`setAccess` evicts only tabs already there): asked
            // again now, as nothing of the session has gone yet (pi-pocket 9e7e5439).
            if (!this.#app.canOpen(client.user, id)) {
                this.#app.releaseRoom(room);
                client.conversationId = undefined;
                client.send("missing", {
                    conversationId: id,
                    message: "This session is no longer shared with you.",
                });

                return;
            }

            room.keepOpen();
            room.clients.add(client);
            room.push(client, true);
            this.#app.workspace.sessionOpened(id);
            this.#markDelegationReviewsSeen(client.user, id);
            this.#host.invalidateSkillPicker(client);
            client.send("chat", { conversationId: room.id, full: true, messages: room.chat });
            client.send("notes", { conversationId: room.id, ...room.notes });
            // Also while the browser is off: turned on later, the panel has its state at once.
            client.send(
                "browser",
                browserEvent(room.id, this.#app.browsers.state(Number(room.id))),
            );

            for (const other of room.clients) {
                if (other !== client) {
                    room.push(other, false);
                }
            }

            room.pushPresence();
            this.#host.scheduleSessions();
        } catch (error) {
            if (!isCurrent()) {
                return;
            }

            client.conversationId = undefined;
            client.send("missing", {
                conversationId: id,
                message: describe(error),
            });
        }
    }

    #markDelegationReviewsSeen(user: User, id: ConversationId): void {
        if (this.#host.closing()) {
            return;
        }

        void this.#app.bots.delegations.markTargetReviewsSeen(user, id).catch(() => {});
    }

    detach(client: Client): void {
        if (!this.#clients.delete(client)) {
            return;
        }

        for (const id of client.peeks ?? []) {
            this.unpeek(client, id);
        }

        client.peeks = undefined;

        for (const id of client.watched?.keys() ?? []) {
            this.#unwatch(client, id);
        }

        if (!this.#online(client.user.id)) {
            this.peopleChanged(client.user.id);
        }

        if (client.conversationId === undefined) {
            return;
        }

        this.#leaveRoom(client, client.conversationId);
    }

    /** Take a tab out of a conversation's room: the others see it go, and the room closes once no tab is left. */
    #leaveRoom(client: Client, id: ConversationId): void {
        void this.#rooms.get(id)?.then(
            (room) => {
                // If the tab already re-entered this room (e.g. rapid A -> B -> A focus switch), do not evict it.
                if (this.#clients.has(client) && client.conversationId === id) {
                    return;
                }

                if (!room.clients.delete(client)) {
                    return;
                }

                if (!room.has(client.user.id)) {
                    room.setTyping(client.user.id, null);
                }

                room.pushPresence();
                room.schedule();
                this.#host.scheduleSessions();
                this.#app.releaseRoom(room);
            },
            () => {},
        );
    }

    #canWatch(user: User, id: ConversationId): boolean {
        const meta = this.#app.sessionMeta(this.#app.rootOf(id));

        return meta !== undefined && !chatIsArchived(meta) && this.#app.canSee(user, id);
    }

    #unwatch(client: Client, id: ConversationId): void {
        client.watched?.get(id)?.();
        client.watched?.delete(id);
    }

    pruneWatches(clients: Iterable<Client> = this.#clients): void {
        for (const client of clients) {
            for (const id of client.watched?.keys() ?? []) {
                if (!this.#canWatch(client.user, id)) {
                    this.#unwatch(client, id);
                    client.send("unwatched", { conversationId: id });
                }
            }
        }
    }

    /** Replace a connection's background views atomically, retaining the cursors of unchanged rooms. */
    async setWatch(
        user: User,
        connection: string,
        rooms: { conversationId: ConversationId; have?: Client["have"] }[],
        seq?: number,
    ) {
        // Four panes and a Scratch beside them: the open chat plus four rooms.
        if (rooms.length > 4) {
            throw new HttpError(400, "Watch at most 4 additional rooms");
        }

        const client = this.#connection(user, connection);

        if (client === undefined || this.#host.closing()) {
            return { ok: false };
        }

        const turn = seq ?? (client.watchSeq ?? 0) + 1;

        if (turn <= (client.watchSeq ?? -Infinity)) {
            return { ok: true, stale: true };
        }

        client.watchSeq = turn;
        const wanted = new Map(rooms.map(({ conversationId, have }) => [conversationId, have]));

        this.#requireWatchAccess(client.user, wanted);

        return this.#replaceWatches(client, wanted, turn);
    }

    #requireWatchAccess(user: User, wanted: Map<ConversationId, Client["have"]>): void {
        for (const id of wanted.keys()) {
            if (!this.#canWatch(user, id)) {
                throw new HttpError(403, "This session cannot be watched");
            }
        }
    }

    async #replaceWatches(
        client: Client,
        wanted: Map<ConversationId, Client["have"]>,
        turn: number,
    ) {
        const opened = new Map<ConversationId, Room>();

        try {
            // Focus can leave any requested room while another opens, even one already watched.
            for (const id of wanted.keys()) {
                opened.set(id, await this.#app.room(id));
            }

            if (!this.#clients.has(client) || turn !== client.watchSeq) {
                return { ok: true, stale: true };
            }

            this.#requireWatchAccess(client.user, wanted);

            for (const id of client.watched?.keys() ?? []) {
                if (!wanted.has(id)) {
                    this.#unwatch(client, id);
                }
            }

            for (const [id, room] of opened) {
                if (
                    id !== client.conversationId &&
                    !client.watched?.has(id) &&
                    this.#clients.has(client)
                ) {
                    room.watchView(client, wanted.get(id));
                }
            }

            this.#host.scheduleSessions();

            return { ok: true };
        } finally {
            for (const room of opened.values()) {
                this.#app.releaseRoom(room);
            }
        }
    }

    /**
     * The sessions a connection shows as peek tiles on its screen now, and the subagents its subagents bar shows. Each
     * gets short `peek` updates while it stays there; the rest stop, and their views close as they do when the last tab
     * leaves. Conversations this person may not see are left out. `connection` is the id its `hello` carried. A list
     * numbered `seq` below one already taken arrived late, and is dropped.
     */
    setPeeks(user: User, connection: string, ids: readonly ConversationId[], seq?: number): void {
        // Sessions, and the subagents of sessions: the subagents bar shows what each does now.
        const wanted = new Set(
            ids
                .filter(
                    (id) =>
                        this.#app.sessionMeta(this.#app.rootOf(id)) !== undefined &&
                        this.#app.canOpen(user, id),
                )
                .slice(0, MAX_PEEKS),
        );

        for (const client of this.#clients) {
            if (client.user.id !== user.id || client.connection !== connection) {
                continue;
            }

            if (seq !== undefined) {
                if (seq <= (client.peekSeq ?? -Infinity)) {
                    continue;
                }

                client.peekSeq = seq;
            }

            const had = client.peeks ?? new Set<ConversationId>();

            client.peeks = new Set(wanted);

            for (const id of had) {
                if (!wanted.has(id)) {
                    this.unpeek(client, id);
                }
            }

            for (const id of wanted) {
                if (!had.has(id)) {
                    void this.#peek(client, id);
                }
            }
        }
    }

    async #peek(client: Client, id: ConversationId): Promise<void> {
        let room: Room;

        try {
            room = await this.#app.room(id);
        } catch {
            // A session that is gone has no tile to show.
            return;
        }

        // The tab left, or scrolled the tile away, while the view opened.
        if (!this.#clients.has(client) || client.peeks?.has(id) !== true) {
            this.#app.releaseRoom(room);

            return;
        }

        // Scrolled away and back while the view opened: the first of the two calls added it already.
        if (room.peekers.has(client)) {
            return;
        }

        room.keepOpen();
        room.peekers.add(client);
        room.pushPeek(client);
    }

    unpeek(client: Client, id: ConversationId): void {
        void this.#rooms.get(id)?.then(
            (room) => {
                if (room.peekers.delete(client)) {
                    this.#app.releaseRoom(room);
                }
            },
            () => {},
        );
    }

    /** A tab was hidden or shown (or switched active Group): hidden tabs show away and let push notifications through. */
    setVisible(
        user: User,
        tab: string,
        visible: boolean,
        groupId?: string | null,
        active = false,
    ): void {
        const allowGroup = user.role === "owner" && user.sessions === undefined;

        for (const client of this.#clients) {
            if (client.user.id !== user.id || client.id !== tab) {
                continue;
            }

            // A new connection is visible by default. Its first report is not an interaction.
            const visibleChanged = (client.visible !== false) !== visible;

            if (visible && (visibleChanged || active)) {
                client.activeAt = this.#app.now();
            }

            client.visible = visible;

            if (groupId === null) {
                client.groupId = undefined;
            } else if (groupId !== undefined && allowGroup) {
                client.groupId = groupId;
            }

            if (!visibleChanged) {
                continue;
            }

            const id = client.conversationId;

            if (id !== undefined) {
                void this.#rooms.get(id)?.then(
                    (room) => room.pushPresence(),
                    () => {},
                );
            }
        }
    }

    #online(userId: string): boolean {
        for (const client of this.#clients) {
            if (client.user.id === userId) {
                return true;
            }
        }

        return false;
    }

    /** Has this person Nadi open in a visible tab right now (any conversation)? */
    looking(userId: string): boolean {
        return [...this.#clients].some((each) => each.user.id === userId && each.visible !== false);
    }

    recentlyActive(userId: string, match: (id: ConversationId) => boolean, withinMs: number) {
        const now = this.#app.now();

        return [...this.#clients].some(
            (client) =>
                client.user.id === userId &&
                client.visible !== false &&
                client.activeAt !== undefined &&
                now - client.activeAt < withinMs &&
                client.conversationId !== undefined &&
                match(client.conversationId),
        );
    }

    /** Is this person looking at this conversation right now, in a visible tab? */
    watching(userId: string, id: ConversationId): boolean {
        for (const client of this.#clients) {
            if (
                client.user.id === userId &&
                client.conversationId === id &&
                client.visible !== false
            ) {
                return true;
            }
        }

        return false;
    }

    /** Is this owner looking at this Group thread right now, in a visible tab? */
    watchingGroup(userId: string, groupId: string): boolean {
        for (const client of this.#clients) {
            if (
                client.user.id === userId &&
                client.user.role === "owner" &&
                client.user.sessions === undefined &&
                client.groupId === groupId &&
                client.visible !== false
            ) {
                return true;
            }
        }

        return false;
    }

    /** Change someone's name: shown at once on their messages, in the people lists, and on their avatar. */
    rename(user: User, name: string): void {
        this.#profileChanged(user, { name });
    }

    /** change someone's face: shown at once wherever their avatar is, as a bot's is when it is edited. */
    setFace(user: User, face: PersonFace): void {
        this.#profileChanged(user, { face: Object.keys(face).length === 0 ? undefined : face });
    }

    #profileChanged(user: User, change: Pick<User, "name"> | Pick<User, "face">): void {
        this.#app.config.updateUser(user.id, change);
        this.peopleChanged();

        for (const pending of this.#rooms.values()) {
            void pending.then(
                (room) => room.has(user.id) && room.pushPresence(),
                () => {},
            );
        }
    }

    /** Someone came, went, or changed: remember when they were last here and tell everyone. */
    peopleChanged(userId?: string): void {
        if (userId !== undefined && this.#app.config.userById(userId) !== undefined) {
            // Only a timestamp: a full disk must not stop the server on every connect and close.
            try {
                this.#app.config.updateUser(userId, { lastSeen: Date.now() });
            } catch (error) {
                this.#app.log(`last seen not saved: ${describe(error)}`);
            }
        }

        for (const client of this.#clients) {
            client.send("users", this.people(client.user));
        }
    }

    /**
     * The people with access to this server as `viewer` may see them: who is online now, and when the others were last
     * here. People invited to one session see only those who share it, and not which sessions others are limited to.
     */
    people(viewer: User) {
        const scope = viewer.sessions;

        return this.#app.config.users
            .filter(
                (each) =>
                    scope === undefined ||
                    each.sessions === undefined ||
                    each.sessions.some((id) => scope.includes(id)),
            )
            .map((each) => ({
                id: each.id,
                name: each.name,
                role: each.role,
                ...(each.face === undefined ? {} : { face: each.face }),
                online: this.#online(each.id),
                ...(each.lastSeen === undefined ? {} : { lastSeen: each.lastSeen }),
                ...(each.sessions === undefined || scope !== undefined
                    ? {}
                    : { sessions: each.sessions.map(Number) }),
            }));
    }

    /** A conversation's shared view, opened when no tab has it open. Hand it to `releaseRoom` when done with it. */
    async room(id: ConversationId): Promise<Room> {
        let pending = this.#rooms.get(id);

        if (pending === undefined) {
            pending = (async () => {
                const conversation = await this.#app.harness.conversation(id, context);

                if (conversation === undefined) {
                    throw new HttpError(404, `Conversation ${String(id)} does not exist`);
                }

                const room = new Room(this.#app, id);

                await room.open(conversation);
                await room.readConfiguredPreloads();

                return room;
            })();
            this.#rooms.set(id, pending);
            pending.catch(() => this.#rooms.delete(id));
        }

        return pending;
    }

    /** A conversation's shared view if it is open now; undefined otherwise, without opening it. */
    openRoom(id: ConversationId): Promise<Room> | undefined {
        return this.#rooms.get(id);
    }

    /** Close a room shortly after its last tab (or peek tile) left, unless one comes back first. */
    releaseRoom(room: Room): void {
        if (room.clients.size === 0 && room.peekers.size === 0) {
            room.closeLater(() => this.#rooms.delete(room.id));
        }
    }

    /** A tab's hello: what everyone gets, and the id of its own connection, which its peek lists name. */
    #helloFor(client: Client, hello: Awaited<ReturnType<NadiApp["hello"]>>) {
        return { ...hello, connection: client.connection };
    }

    /** Take a tab out of a conversation it may no longer see; it keeps app-wide events. */
    evict(client: Client, message: string): void {
        const id = client.conversationId;

        if (id === undefined) {
            return;
        }

        client.conversationId = undefined;
        client.send("missing", { conversationId: id, message });
        this.#leaveRoom(client, id);
    }

    /** Someone's rights changed: their tabs get a fresh hello and session list. */
    async refreshUser(userId: string): Promise<void> {
        const user = this.#app.config.userById(userId);

        if (user === undefined) {
            return;
        }

        for (const client of this.#clients) {
            if (client.user.id !== userId) {
                continue;
            }

            const hello = await this.#tabHello(user);

            if (hello === undefined) {
                return;
            }

            client.send("hello", this.#helloFor(client, hello));
            this.#host.sendSessions(client, user);

            // An open board too: it must not keep subagents of sessions no longer shared.
            if (client.board === true) {
                client.boardSent = undefined;
                this.#host.sendBoard(client, user);
            }
        }
    }

    #sendOwnerNoticesOnAttach(client: Client): void {
        this.#app.bots.deliverAgentFileWarnings();

        if (this.#app.themes.failure !== undefined) {
            client.send("notice", { level: "warning", message: this.#app.themes.failure });
        }
    }

    /**
     * A hello for a tab, or nothing once the server is closing: none starts then (the tabs hear "closing" instead), and
     * one that finishes after is not sent.
     */
    async #tabHello(user: User): Promise<Awaited<ReturnType<NadiApp["hello"]>> | undefined> {
        if (this.#host.closing()) {
            return undefined;
        }

        const making = this.#app.hello(user);

        this.#tabHellos.add(making);

        try {
            const hello = await making;

            return !this.#host.closing() ? hello : undefined;
        } finally {
            this.#tabHellos.delete(making);
        }
    }

    /** A fresh hello nothing awaits failed: the tabs keep the one before, so the log says why. */
    refreshFailed(error: unknown): void {
        if (!this.#host.closing()) {
            this.#app.log(`Tabs did not get a fresh hello: ${describe(error)}`);
        }
    }

    /** `refreshClients` that nothing awaits: should it fail, the tabs keep the hello before, and the log says why. */
    refreshInBackground(to?: (user: User) => boolean): void {
        void this.refreshClients(to).catch((error: unknown) => this.refreshFailed(error));
    }

    /** Send clients a fresh hello, every one or those of the people `to` names: what it carries changed. */
    async refreshClients(to: (user: User) => boolean = () => true): Promise<void> {
        for (const client of this.#clients) {
            if (!to(client.user)) {
                continue;
            }

            const hello = await this.#tabHello(client.user);

            if (hello === undefined) {
                return;
            }

            client.send("hello", this.#helloFor(client, hello));
        }
    }
}
