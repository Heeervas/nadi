// The tab owns its revision and draft. Disk is a paint cache, never a newer base for an older draft.
import { defaultSidebarLayout, parseSidebarLayout, SIDEBAR_LAYOUT_KEY } from "./sidebar-layout.js";

const ORDER = "nadi.botOrder";
const PINS = "nadi.pinned";
const META = "nadi.sidebarSync";
const BACKUP = "nadi.layoutBeforeSync";
const blank = () => ({
    sidebarLayout: defaultSidebarLayout(),
    botOrder: [],
    pinned: [],
    unread: [],
    collapsedBots: [],
});

const fields = Object.keys(blank());
const KEYS = fields.map((field) => "nadi." + field);

function parse(raw) {
    try {
        return JSON.parse(raw);
    } catch {
        return null;
    }
}

const orderOf = (value) =>
    Array.isArray(value)
        ? [...new Set(value.filter((id) => typeof id === "string" && id.trim()))]
        : [];
const pinsOf = (value) =>
    Array.isArray(value)
        ? [...new Set(value.filter((id) => Number.isSafeInteger(id) && id > 0))]
        : [];

function shared({
    sidebarLayout: { pinned, pinnedSessions, pinnedRoutines, pinnedPulses, folders, topOrder },
    botOrder,
    pinned: sessionPins,
    unread,
    collapsedBots,
}) {
    return {
        pinned,
        pinnedSessions: Object.fromEntries(
            Object.keys(pinnedSessions)
                .sort()
                .map((id) => [id, pinnedSessions[id]]),
        ),
        pinnedRoutines: pinnedRoutines ?? [],
        pinnedPulses: pinnedPulses ?? [],
        folders: folders.map(({ id, name, items, separatorAfter }) => ({
            id,
            name,
            items,
            separatorAfter,
        })),
        topOrder,
        botOrder,
        sessionPins,
        unread,
        collapsedBots,
    };
}

const nonempty = (layout) => Object.values(layout).some((part) => Object.keys(part).length > 0);

function withView(layout, view, before) {
    const collapsed = new Map(view.folders.map((folder) => [folder.id, folder.collapsed]));

    for (const folder of before?.folders ?? []) {
        if (collapsed.get(folder.id) === folder.collapsed) {
            collapsed.delete(folder.id);
        }
    }

    return {
        ...layout,
        filter: view.filter === before?.filter ? layout.filter : view.filter,
        pinnedCollapsed:
            view.pinnedCollapsed === before?.pinnedCollapsed
                ? layout.pinnedCollapsed
                : view.pinnedCollapsed,
        folders: layout.folders.map((folder) => ({
            ...folder,
            collapsed: (collapsed.get(folder.id) ?? folder.collapsed) === true,
        })),
    };
}

// Global pins append; bot pins prepend. The other list may have projected additions or removals.
function mergePins(before = [], local = [], remote = [], prepend = false) {
    const added = local.filter((id) => !before.includes(id) && !remote.includes(id));
    const kept = remote.filter((id) => !before.includes(id) || local.includes(id));

    return prepend ? [...added, ...kept] : [...kept, ...added];
}

function rebase(before, local, remote) {
    const next = { ...remote };

    for (const key of ["pinned", "folders", "topOrder", "botOrder", "unread", "collapsedBots"]) {
        if (JSON.stringify(before[key]) !== JSON.stringify(local[key])) {
            next[key] = local[key];
        }
    }

    next.sessionPins = mergePins(before.sessionPins, local.sessionPins, remote.sessionPins);
    next.pinnedRoutines = mergePins(
        before.pinnedRoutines,
        local.pinnedRoutines,
        remote.pinnedRoutines,
    );
    next.pinnedPulses = mergePins(before.pinnedPulses, local.pinnedPulses, remote.pinnedPulses);
    next.pinnedSessions = { ...remote.pinnedSessions };

    for (const bot of Object.keys({ ...before.pinnedSessions, ...local.pinnedSessions })) {
        const pins = mergePins(
            before.pinnedSessions[bot],
            local.pinnedSessions[bot],
            remote.pinnedSessions[bot],
            true,
        );

        if (pins.length) {
            next.pinnedSessions[bot] = pins;
        } else {
            delete next.pinnedSessions[bot];
        }
    }

    return next;
}

function optInSnapshot(layout) {
    return {
        pinnedRoutines: [...(layout?.pinnedRoutines ?? [])],
        pinnedPulses: [...(layout?.pinnedPulses ?? [])],
    };
}

function mergeOptInConflict(base, local, remote) {
    const routinesChanged =
        JSON.stringify(base.pinnedRoutines) !== JSON.stringify(local.pinnedRoutines);
    const pulsesChanged = JSON.stringify(base.pinnedPulses) !== JSON.stringify(local.pinnedPulses);

    if (!routinesChanged && !pulsesChanged) {
        return { layout: remote, dirty: false };
    }

    const pinnedRoutines = routinesChanged
        ? mergePins(base.pinnedRoutines, local.pinnedRoutines, remote.pinnedRoutines ?? [])
        : (remote.pinnedRoutines ?? []);
    const pinnedPulses = pulsesChanged
        ? mergePins(base.pinnedPulses, local.pinnedPulses, remote.pinnedPulses ?? [])
        : (remote.pinnedPulses ?? []);
    const dirty =
        JSON.stringify(pinnedRoutines) !== JSON.stringify(remote.pinnedRoutines ?? []) ||
        JSON.stringify(pinnedPulses) !== JSON.stringify(remote.pinnedPulses ?? []);

    return { layout: { ...remote, pinnedRoutines, pinnedPulses }, dirty };
}

function resolveReceivedLayout({ ack, queued, dirty, sent, local, value, optInBase, echoOptIns }) {
    if (queued) {
        return { layout: rebase(sent.layout, local, value.layout), dirty: true };
    }

    if (ack) {
        return { layout: value.layout, dirty: false };
    }

    if (echoOptIns) {
        const mergedLocal = {
            ...local,
            pinnedRoutines: mergePins(
                echoOptIns.base.pinnedRoutines,
                local.pinnedRoutines,
                echoOptIns.sent.pinnedRoutines,
            ),
            pinnedPulses: mergePins(
                echoOptIns.base.pinnedPulses,
                local.pinnedPulses,
                echoOptIns.sent.pinnedPulses,
            ),
        };

        return mergeOptInConflict(echoOptIns.base, mergedLocal, value.layout);
    }

    if (!dirty) {
        return { layout: value.layout, dirty: false };
    }

    return mergeOptInConflict(optInBase, local, value.layout);
}

export class SidebarSync {
    #io;
    #meta = null;
    #state = blank();
    #enabled = false;
    #ready = false;
    #sending = null;
    #unconfirmed = null;
    #optInBase = optInSnapshot(null);
    #echoOptIns = null;

    constructor(io) {
        this.#io = io;
    }

    identify(user) {
        if (user === this.#meta?.user) {
            return;
        }

        this.#enabled = this.#ready = false;
        this.#unconfirmed = null;
        this.#meta = null;
        this.#state = blank();
        this.#optInBase = optInSnapshot(null);
        this.#echoOptIns = null;

        if (user != null) {
            this.#load(user);
        }

        this.#io.paint(this.#state);
    }

    #load(user) {
        const disk = parse(this.#io.raw(META));
        const sidebarLayout = parseSidebarLayout(this.#io.raw(SIDEBAR_LAYOUT_KEY));

        this.#meta = { user, rev: 0, dirty: false };

        if (disk?.user && disk.user !== user) {
            // Clear shared values before transferring cache ownership. A failed reset must not stamp a new owner.
            this.#state.sidebarLayout = withView(this.#state.sidebarLayout, sidebarLayout);
            this.#cache(this.#state, { claim: true });

            return;
        }

        if (disk?.user === user) {
            this.#meta = disk;

            if (!disk.dirty) {
                this.#optInBase = optInSnapshot(sidebarLayout);
            }
        } else {
            this.#io.save(META, this.#meta);
        }

        this.#state = {
            sidebarLayout,
            botOrder: orderOf(parse(this.#io.raw(ORDER))),
            pinned: pinsOf(parse(this.#io.raw(PINS))),
            unread: pinsOf(parse(this.#io.raw("nadi.unread"))),
            collapsedBots: orderOf(parse(this.#io.raw("nadi.collapsedBots"))),
        };
    }

    #ownsCache() {
        return this.#meta !== null && parse(this.#io.raw(META))?.user === this.#meta.user;
    }

    #cache(state, { claim = false, before } = {}) {
        const disk = parse(this.#io.raw(META));

        if (
            !claim &&
            (!this.#meta || disk?.user !== this.#meta.user || disk.rev > this.#meta.rev)
        ) {
            return;
        }

        if (
            fields.every(
                (field, i) =>
                    state[field] === before?.[field] || this.#io.save(KEYS[i], state[field]),
            )
        ) {
            this.#io.save(META, this.#meta);
        }
    }

    edit(patch) {
        const next = { ...this.#state, ...patch };

        const changed = JSON.stringify(shared(next)) !== JSON.stringify(shared(this.#state));

        if (changed && this.#meta) {
            this.#meta.dirty = true;
        }

        this.#paint(next, !changed);

        if (changed) {
            void this.#flush();
        }
    }

    #paint(next, viewOnly = false) {
        if (!viewOnly) {
            this.#cache(next, { before: this.#state });
        } else if (this.#ownsCache()) {
            const cached = parseSidebarLayout(this.#io.raw(SIDEBAR_LAYOUT_KEY));
            const view = withView(cached, next.sidebarLayout, this.#state.sidebarLayout);

            this.#io.save(SIDEBAR_LAYOUT_KEY, view);
        }

        this.#state = next;
        this.#io.paint(next);
    }

    storage(key) {
        if (key !== SIDEBAR_LAYOUT_KEY || !this.#ownsCache()) {
            return;
        }

        const cached = parseSidebarLayout(this.#io.raw(key));
        const sidebarLayout = this.#enabled ? withView(this.#state.sidebarLayout, cached) : cached;

        this.#state = { ...this.#state, sidebarLayout };
        this.#io.paint(this.#state);
    }

    hello(user, value) {
        this.identify(user);
        this.#ready = false;
        this.#enabled = value !== undefined;
        this.receive(value);

        // A failed backup leaves the base behind; do not unlock sync on this same hello.
        if (this.#enabled && value.rev <= this.#meta?.rev) {
            if (value.layout) {
                this.#optInBase = optInSnapshot(value.layout);
            }

            const optInsDirty =
                (!value.layout?.pinnedRoutines &&
                    this.#state.sidebarLayout.pinnedRoutines.length > 0) ||
                (!value.layout?.pinnedPulses && this.#state.sidebarLayout.pinnedPulses.length > 0);

            this.#meta.dirty ||=
                optInsDirty ||
                ["unread", "collapsedBots"].some(
                    (key) => !value.layout?.[key] && this.#state[key].length,
                );
            this.resume();
        }
    }

    pause() {
        this.#ready = false;
    }

    resume() {
        this.#ready = this.#enabled;

        if (this.#ready && this.#sending) {
            this.#sending.retry = true;
        }

        void this.#flush();
    }

    #supersedes({ rev, accepted }) {
        // An early broadcast can look like our own commit until the POST reports a conflict.
        if (rev === this.#meta.rev) {
            return accepted === false && this.#sending?.rev + 1 === rev;
        }

        return rev > this.#meta.rev;
    }

    receive(value) {
        if (!this.#enabled || !value || !this.#ownsCache() || !this.#supersedes(value)) {
            return;
        }

        const sent = this.#unconfirmed;
        const ack =
            value.accepted !== false && sent?.meta === this.#meta && value.rev === sent.rev + 1;

        this.#unconfirmed = null;

        if (!ack && !this.#backupBeforeReplace()) {
            this.pause();
            this.#io.warn();

            return;
        }

        const local = shared(this.#state);
        const queued = ack && sent.snapshot !== JSON.stringify(local);
        const resolved = resolveReceivedLayout({
            ack,
            queued,
            dirty: this.#meta.dirty === true,
            sent,
            local,
            value,
            optInBase: this.#optInBase,
            echoOptIns: this.#echoOptIns,
        });
        const layout = resolved.layout;
        const sidebar = parseSidebarLayout(JSON.stringify(layout));

        this.#echoOptIns =
            ack && value.accepted === undefined
                ? { base: this.#optInBase, sent: optInSnapshot(sent.layout) }
                : null;
        this.#optInBase = optInSnapshot(value.layout);
        this.#meta.rev = value.rev;
        this.#meta.dirty = resolved.dirty;
        this.#paint({
            sidebarLayout: withView(sidebar, this.#state.sidebarLayout),
            botOrder: layout.botOrder,
            pinned: layout.sessionPins,
            unread: layout.unread ?? this.#state.unread,
            collapsedBots: layout.collapsedBots ?? this.#state.collapsedBots,
        });
    }

    #backupBeforeReplace() {
        return (
            this.#meta.rev !== 0 ||
            !nonempty(shared(this.#state)) ||
            this.#io.raw(BACKUP) !== null ||
            this.#io.save(BACKUP, Object.fromEntries(KEYS.map((key) => [key, this.#io.raw(key)])))
        );
    }

    async #flush() {
        if (!this.#ready || this.#sending || !this.#ownsCache()) {
            return;
        }

        const meta = this.#meta;
        const { user, rev, dirty } = meta;
        // A lost response can hide a commit. Retry that snapshot before sending later edits.
        const layout = this.#unconfirmed === null ? shared(this.#state) : this.#unconfirmed.layout;

        if (rev === 0 ? !nonempty(layout) : !dirty) {
            return;
        }

        const sent = { meta, rev, layout, snapshot: JSON.stringify(layout), retry: false };

        this.#sending = this.#unconfirmed = sent;

        try {
            const reply = await this.#io.post({ user, rev, layout });

            if (this.#meta === meta) {
                this.receive(reply);
            }
        } catch (error) {
            if (this.#meta === meta && this.#enabled && error.status === 400) {
                this.#unconfirmed = null;
                this.#io.warn();
                sent.retry ||= sent.snapshot !== JSON.stringify(shared(this.#state));
            }
        } finally {
            this.#sending = null;
        }

        if (sent.retry || meta.rev > rev) {
            void this.#flush();
        }
    }
}
