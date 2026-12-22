import { join } from "node:path";
import type { Registry } from "@earendil-works/pi-durable";
import type { User } from "./config.ts";
import { describe, HttpError } from "./errors.ts";
import { mayUse } from "../extension-runtime/extension-web.ts";
import type { GuardStatus } from "../access/lancet.ts";
import { CAMOFOX_FILE, type BrowserSettings } from "../extensions/camofox/installer/install.ts";
import { brokenCamofox } from "../extensions/camofox.ts";
import { MCP_FILE } from "../nadi/mcp/config.ts";
import type { ExtensionInfo } from "../extension-runtime/reload.ts";
import type { NadiApp } from "../app.ts";

/** The extension module that runs Lancet Guard on tool calls. */
const GUARD_FILE = "guard.ts";
/** The extension module with the browser tool. While it is off, the Browser panel is off too. */
const BROWSER_FILE = "browser.ts";
/** The extension module with the app's session tools. */
const SESSION_TOOLS_FILE = "session-tools.ts";

type ExtensionHost = {
    registry: () => Registry | undefined;
    refreshClients: () => Promise<void>;
    log: (line: string) => void;
};

/** A single queue orders extension choices and publication of a repaired Camofox runtime. */
export class ExtensionLifecycle {
    readonly #app: NadiApp;
    readonly #host: ExtensionHost;
    #extensionToggleQueue: Promise<void> = Promise.resolve();

    constructor(app: NadiApp, host: ExtensionHost) {
        this.#app = app;
        this.#host = host;
    }

    /** Whether `name` is currently installed in the live extension registry. */
    hasInstalledExtension(name: string): boolean {
        return this.#host.registry()?.snapshot().extension(name) !== undefined;
    }

    /** Whether Lancet Guard's module is on here; Pi's own setting may still turn the guard off. */
    guardOn(): boolean {
        return this.#app.loader.enabled(GUARD_FILE);
    }

    /** Lancet Guard as it applies here: Pi's own setting, unless the guard extension is off in Nadi. */
    async guardStatus(): Promise<GuardStatus> {
        const status = await this.#app.guard.status();

        if (this.guardOn()) {
            return status;
        }

        return {
            available: status.available,
            enabled: false,
            detail: "Lancet Guard is off in Nadi: bash, write, and edit calls run unchecked here.",
        };
    }

    /** The extension modules, as this person may see them: where the server keeps files is for the owner only. */
    async extensions(
        user: User,
    ): Promise<{ modules: ExtensionInfo[]; guard: GuardStatus; dropIns?: string }> {
        const owner = user.role === "owner";
        // A load error can name the server's folders too.
        // Modules' routes are the owner's to know: others see only whose tabs load a browser module.
        const modules = this.#app.loader.list().map(({ path, error, web, ...module }) =>
            owner
                ? {
                      ...module,
                      ...(path === undefined ? {} : { path }),
                      ...(web === undefined ? {} : { web }),
                      ...(error === undefined ? {} : { error }),
                  }
                : {
                      ...module,
                      ...(web?.client === undefined || !mayUse(user, web.client)
                          ? {}
                          : { web: { routes: [], client: web.client } }),
                      ...(error === undefined ? {} : { error: "It failed to load." }),
                  },
        );

        // The guard row shows Pi's own setting, so the owner can tell "off here" from "off everywhere".
        return {
            modules,
            guard: await this.#app.guard.status(),
            ...(owner ? { dropIns: join(this.#app.dataDir, "extensions") } : {}),
        };
    }

    recoverCamofox(): void {
        try {
            this.#app.camofox.recover();
        } catch (error) {
            this.#host.log(`Camofox could not recover its previous runtime: ${describe(error)}`);
        }
    }

    camofoxStatus() {
        return this.#app.camofox.status(this.#app.loader.enabled(CAMOFOX_FILE));
    }

    async startCamofoxInstall() {
        await this.#withExtensionChoices(() =>
            this.#app.camofox.start((commit) =>
                this.#withExtensionChoices(() => this.#publishCamofox(commit)),
            ),
        );

        return this.camofoxStatus();
    }

    async #publishCamofox(commit: () => void) {
        if (!this.#app.loader.enabled(CAMOFOX_FILE)) {
            commit();

            return;
        }

        const repairing = () => brokenCamofox("Camofox is being repaired. Try again in a moment.");

        await this.#app.browsers.retireAlternate(repairing);

        try {
            commit();
        } finally {
            await this.#app.reloadExtension(CAMOFOX_FILE);
            this.#app.browsers.clearEngine(repairing);
        }
    }

    async removeCamofoxRuntime(user: User) {
        await this.#withExtensionChoices(() =>
            this.#app.camofox.remove(async () => {
                await this.#setExtensionEnabledSerialized(user, CAMOFOX_FILE, false);
                await this.#app.browsers.retireAlternate();
            }),
        );

        return this.camofoxStatus();
    }

    async setCamofoxSettings(settings: BrowserSettings) {
        return this.#withExtensionChoices(async () => {
            if (this.#app.loader.enabled(CAMOFOX_FILE)) {
                await this.#app.browsers.retireComputer(async () => {
                    await this.#app.computerCamofox.drainIfUnattended();
                    this.#app.camofox.writeSettings(settings);
                });
                await this.#app.reloadExtension(CAMOFOX_FILE);
            } else {
                this.#app.camofox.writeSettings(settings);
            }

            return this.#app.camofox.settings();
        });
    }

    /** Turn an extension module on or off for every session, now and after restarts. */
    async setExtensionEnabled(user: User, file: string, enabled: boolean): Promise<void> {
        return this.#withExtensionChoices(() =>
            this.#setExtensionEnabledSerialized(user, file, enabled),
        );
    }

    async #withExtensionChoices<T>(work: () => T | Promise<T>): Promise<T> {
        const previous = this.#extensionToggleQueue;
        let release!: () => void;

        this.#extensionToggleQueue = new Promise<void>((resolve) => {
            release = resolve;
        });
        await previous;

        try {
            return await work();
        } finally {
            release();
        }
    }

    async #setExtensionEnabledSerialized(
        user: User,
        file: string,
        enabled: boolean,
    ): Promise<void> {
        const list = this.#app.loader.list();
        const module = list.find((each) => each.file === file);

        if (module === undefined) {
            throw new HttpError(404, `There is no extension module ${file}`);
        }

        if (module.required && !enabled) {
            throw new HttpError(400, `${module.title} is required and cannot be turned off`);
        }

        if (module.enabled === enabled) {
            return;
        }

        const peers =
            enabled && module.exclusiveGroup !== undefined
                ? this.#app.loader.activeInExclusiveGroup(module.exclusiveGroup, file)
                : [];
        const peerTitles = peers.map(
            (peer) => list.find((each) => each.file === peer)?.title ?? peer,
        );

        if (peers.length > 0) {
            await this.#swapExclusiveExtension(file, peers, module.title);
        } else {
            await this.#applyExtensionChoice(file, enabled, module.title);
        }

        await this.#afterExtensionToggle(file, enabled);
        this.#app.notice(
            enabled ? "info" : "warning",
            peerTitles.length > 0
                ? `${user.name} turned ${module.title} on (replaced ${peerTitles.join(", ")}).`
                : `${user.name} turned ${module.title} ${enabled ? "on" : "off"}.`,
        );
    }

    async #afterExtensionToggle(file: string, enabled: boolean): Promise<void> {
        if (file === CAMOFOX_FILE) {
            await this.#app.browsers.retireComputer(() =>
                this.#app.computerCamofox.drainIfUnattended(),
            );
        }

        if (file === GUARD_FILE && enabled) {
            void this.#app.guard.warm().catch(() => {});
        }

        if (file === BROWSER_FILE && !enabled) {
            await this.#app.browsers.closeAll();
        }

        if (file === SESSION_TOOLS_FILE && !enabled) {
            await this.#app.sessionTools.stopAll();
        }
    }

    async #swapExclusiveExtension(file: string, peers: readonly string[], title: string) {
        const updates: Record<string, boolean> = { [file]: true };

        for (const peer of peers) {
            updates[peer] = false;
        }

        try {
            await this.#app.loader.swapEnable(file, peers, () =>
                this.#app.config.setExtensionsEnabled(updates),
            );
        } catch (error) {
            throw new HttpError(500, `${title} could not be turned on: ${describe(error)}`);
        } finally {
            await this.#host.refreshClients();
        }
    }

    async #applyExtensionChoice(file: string, enabled: boolean, title: string) {
        this.#app.config.setExtensionEnabled(file, enabled);

        if (file === MCP_FILE) {
            await this.#app.mcp.extensionChoiceChanged(enabled);
        }

        // Restore direct declarations before uninstalling their only scripted route.
        if (file === "codemode.ts" && !enabled) {
            await this.#app.toolPolicies.resyncCodemode();
        }

        try {
            await this.#app.loader.apply(file);
        } catch (error) {
            throw new HttpError(500, `${title} is on but failed to load: ${describe(error)}`);
        } finally {
            if (file === "tool-search.ts" || (file === "codemode.ts" && enabled)) {
                await this.#app.toolPolicies.resyncCodemode();
            }

            await this.#host.refreshClients();
        }
    }

    async reloadExtension(file: string): Promise<void> {
        const module = this.#app.loader.list().find((each) => each.file === file);

        if (module === undefined) {
            throw new HttpError(404, `There is no extension module ${file}`);
        }

        if (!module.enabled) {
            throw new HttpError(409, `${module.title} is off`);
        }

        try {
            await this.#app.loader.reload(file);
        } catch (error) {
            throw new HttpError(500, `${module.title} failed to load: ${describe(error)}`);
        } finally {
            await this.#host.refreshClients();
        }
    }
}
