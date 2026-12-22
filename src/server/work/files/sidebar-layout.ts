import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Tx } from "@earendil-works/pi-durable";
import type { NadiApp } from "../../app.ts";
import { syncBotWorkspacePinsFromSidebar } from "../../nadi/bots/bot-home.ts";
import type { User } from "../../runtime/config.ts";
import { HttpError } from "../../runtime/errors.ts";
import { SidebarLayoutDoc, type SidebarState } from "../../storage/docs.ts";

const MAX_LAYOUT_BYTES = 64 * 1024;

const empty = { rev: 0, layout: null };
const reserved = new Set(["__proto__", "constructor", "prototype"]);

export const canSync = (user: User | undefined) =>
    user !== undefined && user.role !== "viewer" && user.sessions === undefined;
export const record = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value);
const fields = (value: Record<string, unknown>, names: string[]) =>
    Object.keys(value).length === names.length && names.every((name) => Object.hasOwn(value, name));
const id = (value: unknown) =>
    typeof value === "string" && /^[\w.:-]{1,128}$/.test(value) && !reserved.has(value);

const routineKey = (value: unknown) => {
    if (typeof value !== "string") {
        return false;
    }

    const at = value.indexOf(":");

    return at > 0 && /^[1-9]\d{0,11}$/.test(value.slice(0, at)) && id(value.slice(at + 1));
};

const keys = (value: unknown, prefixes: string[]) =>
    list(
        value,
        (key) =>
            typeof key === "string" &&
            prefixes.some((prefix) => key.startsWith(prefix) && id(key.slice(prefix.length))),
    );
const integer = (value: unknown, min: number) =>
    typeof value === "number" && Number.isSafeInteger(value) && value >= min;
const list = (value: unknown, check: (entry: unknown) => boolean, max = 512) =>
    Array.isArray(value) && value.length <= max && value.every(check);
const items = (value: unknown) => keys(value, ["bot:", "group:"]);
const sessions = (value: unknown) => list(value, (entry) => integer(entry, 1));

function folder(value: unknown) {
    return (
        record(value) &&
        fields(value, ["id", "name", "items", "separatorAfter"]) &&
        id(value.id) &&
        typeof value.name === "string" &&
        value.name.trim().length > 0 &&
        value.name.length <= 40 &&
        items(value.items) &&
        typeof value.separatorAfter === "boolean"
    );
}

function validExtras({
    unread,
    collapsedBots,
    pinnedRoutines,
    pinnedPulses,
}: Record<string, unknown>) {
    return (
        (unread === undefined || sessions(unread)) &&
        (collapsedBots === undefined ||
            list(collapsedBots, (key) => typeof key === "string" && id(key.replace(/^!/, "")))) &&
        (pinnedRoutines === undefined || list(pinnedRoutines, routineKey, 128)) &&
        (pinnedPulses === undefined || list(pinnedPulses, id, 128))
    );
}

function validLayout(value: unknown): value is SidebarState {
    return (
        record(value) &&
        validExtras(value) &&
        fields(value, [
            "pinned",
            "pinnedSessions",
            "folders",
            "topOrder",
            "botOrder",
            "sessionPins",
            ...["unread", "collapsedBots", "pinnedRoutines", "pinnedPulses"].filter((key) =>
                Object.hasOwn(value, key),
            ),
        ]) &&
        Buffer.byteLength(JSON.stringify(value)) <= MAX_LAYOUT_BYTES &&
        items(value.pinned) &&
        list(value.folders, folder, 128) &&
        keys(value.topOrder, ["bot:", "group:", "folder:"]) &&
        list(value.botOrder, id) &&
        sessions(value.sessionPins) &&
        record(value.pinnedSessions) &&
        list(Object.entries(value.pinnedSessions), (entry) => {
            const [bot, pins] = entry as [string, unknown];

            return id(bot) && sessions(pins);
        })
    );
}

export class SidebarLayout {
    readonly requestBytes = MAX_LAYOUT_BYTES + 1024;
    readonly #app: NadiApp;

    constructor(app: NadiApp) {
        this.#app = app;
    }

    copy(layout?: SidebarState): SidebarState {
        return layout
            ? JSON.parse(JSON.stringify(layout))
            : {
                  pinned: [],
                  pinnedSessions: {},
                  folders: [],
                  topOrder: [],
                  botOrder: [],
                  sessionPins: [],
              };
    }

    validate(layout: SidebarState) {
        if (!validLayout(layout)) {
            throw new HttpError(400, "Invalid sidebar layout.");
        }
    }

    async hello(user: User) {
        if (!canSync(user)) {
            return {};
        }

        const doc = await this.#app.harness.snapshot(SidebarLayoutDoc, BACKGROUND_CONTEXT);

        return canSync(this.#app.config.userById(user.id))
            ? { sidebarLayout: doc?.users[user.id] ?? empty }
            : {};
    }

    async set(user: User, body: Record<string, unknown>) {
        this.requireAccess(user);

        if (
            !fields(body, ["user", "rev", "layout"]) ||
            !integer(body.rev, 0) ||
            !validLayout(body.layout)
        ) {
            throw new HttpError(400, "Invalid sidebar layout.");
        }

        if (body.user !== user.id) {
            throw new HttpError(409, "The signed-in person changed.");
        }

        const layout = body.layout;
        const { accepted, ...value } = await this.#app.harness.commit(async (tx) => {
            const doc = await tx.doc(SidebarLayoutDoc);
            const current = doc.users[user.id];
            const rev = current?.rev ?? 0;

            this.requireAccess(user);

            if (body.rev !== rev) {
                const stored = JSON.parse(JSON.stringify(current ?? empty)) as
                    NonNullable<typeof current> | typeof empty;

                return { accepted: false, ...stored };
            }

            const next = await this.#prepare(tx, user, layout, current?.layout);

            doc.users[user.id] = { rev: rev + 1, layout: next };

            return { accepted: true, rev: rev + 1, layout: next };
        }, BACKGROUND_CONTEXT);

        this.requireAccess(user);

        if (accepted) {
            this.broadcast(user, value);
        }

        return { accepted, ...value };
    }

    broadcast(user: User, value: object, event = "sidebar-layout") {
        this.requireAccess(user);

        for (const client of this.#app.clients) {
            if (client.user.id === user.id && canSync(client.user)) {
                client.send(event, value);
            }
        }
    }

    async #prepare(tx: Tx, user: User, layout: SidebarState, previous?: SidebarState) {
        // Older tabs can still reorder a sidebar without discarding the new fields.
        const next: SidebarState = { ...this.copy(previous), ...structuredClone(layout) };
        const app = this.#app;

        if (user.role === "owner" && app.config.userById(user.id)?.role === "owner") {
            for (const { conversationId } of app.bots.list()) {
                await syncBotWorkspacePinsFromSidebar(tx, app, conversationId, next, { previous });
            }
        }

        this.validate(next);

        return next;
    }

    /**
     * Ensure an owner sidebar folder exists for an installed starter pack and place its bots inside it,
     * preserving any existing folder/pins/order and broadcasting the updated layout to connected owner tabs.
     */
    async ensurePackFolder(
        user: User,
        packId: string,
        packName: string,
        botIds: readonly string[],
    ): Promise<void> {
        if (!canSync(user) || botIds.length === 0) {
            return;
        }

        const app = this.#app;
        const folderId = `pack-${packId}`;
        const botKeys = botIds.map((botId) => `bot:${botId}`);
        const value = await app.harness.commit(async (tx) => {
            const doc = await tx.doc(SidebarLayoutDoc);
            const current = doc.users[user.id];
            const rev = current?.rev ?? 0;
            const prev = this.copy(current?.layout);
            const folders = prev.folders;
            const alreadyPlaced = new Set(folders.flatMap((entry) => entry.items));
            const toAdd = botKeys.filter((key) => !alreadyPlaced.has(key));

            if (toAdd.length === 0) {
                return undefined;
            }

            let target =
                folders.find((entry) => entry.id === folderId) ??
                folders.find((entry) => entry.name.toLowerCase() === packName.toLowerCase());

            if (target === undefined) {
                target = {
                    id: folderId,
                    name: packName.slice(0, 40),
                    items: [...toAdd],
                    separatorAfter: false,
                };
                folders.push(target);
            } else {
                target.items.push(...toAdd);
            }

            const folderKey = `folder:${target.id}`;
            const topOrder = prev.topOrder.includes(folderKey)
                ? [...prev.topOrder]
                : [...prev.topOrder, folderKey];
            const next = {
                rev: rev + 1,
                layout: { ...prev, topOrder },
            };

            doc.users[user.id] = next;

            return next;
        }, BACKGROUND_CONTEXT);

        if (value !== undefined) {
            this.broadcast(user, value);
        }
    }

    requireAccess(user: User) {
        if (!canSync(user) || !canSync(this.#app.config.userById(user.id))) {
            throw new HttpError(
                403,
                "Only people who can steer and access all sessions can sync their sidebar.",
            );
        }
    }
}
