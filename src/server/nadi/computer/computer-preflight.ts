import { needsAttention } from "./computer-claim.ts";
import { IMAGE_ID, IMAGE_PATH } from "./computer-image.ts";
import type { Docker } from "./computer.ts";

const MISSING = /^(?:error(?: response from daemon)?:\s*)?no such (container|object)\b/i;
const UUID = /^[a-f0-9]{64}$/;
const SCRATCH = "nadi.computer.preflight";
const CAMOFOX_SMOKE_SCRIPT = "/opt/nadi/camofox-source/extensions/camofox/computer/smoke.ts";
// Budgeted worst-case smoke path: 60+3+30+8+3+10.3 s (~114.3 s) + headroom; GNU timeout -k adds
// 2 s after primary expiry, and CAMOFOX_SMOKE_DOCKER_LIMIT_MS adds outer Docker headroom (135 s).
const CAMOFOX_SMOKE_TIMEOUT_S = 120;
const CAMOFOX_SMOKE_KILL_S = 2;
const CAMOFOX_SMOKE_CMD = `if /usr/bin/timeout -k ${CAMOFOX_SMOKE_KILL_S}s ${CAMOFOX_SMOKE_TIMEOUT_S}s /usr/local/bin/node "$1" >/dev/null 2>&1; then echo ready; else echo failed; fi`;

export const CAMOFOX_SMOKE_DOCKER_LIMIT_MS =
    (CAMOFOX_SMOKE_TIMEOUT_S + CAMOFOX_SMOKE_KILL_S + 13) * 1000;

export function camofoxSmokeExec(id: string): string[] {
    return trustedExec(id, ["/bin/sh", "-c", CAMOFOX_SMOKE_CMD, "check", CAMOFOX_SMOKE_SCRIPT]);
}

export function camofoxSmokeLimit(args: readonly string[]): number | undefined {
    const offset = args[0] === "-H" || args[0] === "--host" ? 2 : 0;
    const id = args[offset + 3];
    const expected = id && !id.startsWith("-") ? camofoxSmokeExec(id) : undefined;

    return expected &&
        args.length === offset + expected.length &&
        expected.every((arg, index) => args[offset + index] === arg)
        ? CAMOFOX_SMOKE_DOCKER_LIMIT_MS
        : undefined;
}

export class ImagePreparationAttention extends Error {}

export const COMPUTER_RESTRICTIONS = [
    "--shm-size",
    "1g",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--pids-limit",
    "4096",
];

// env -i also removes Python import overrides and Node preload options. Never use a mounted
// directory as cwd, PATH, HOME or XDG state for anything run on behalf of the server at cutover.
export function trustedExec(id: string, argv: readonly string[], interactive = false): string[] {
    return [
        "exec",
        ...(interactive ? ["-i"] : []),
        "--workdir",
        "/",
        id,
        "/usr/bin/env",
        "-i",
        `PATH=${IMAGE_PATH}`,
        "HOME=/tmp/nadi/desktop-home",
        "DISPLAY=:100",
        "LANG=C.UTF-8",
        ...argv,
    ];
}

/** Whether no Camofox worker can still write logins there. Only for a container whose image has Camofox. */
export async function camofoxWriterGone(docker: Docker, id: string): Promise<boolean> {
    const result = await docker(
        trustedExec(id, [
            "/bin/sh",
            "-c",
            "if [ ! -d /tmp/nadi ] || /usr/bin/flock --nonblock /tmp/nadi/camofox.lock /bin/true; then echo ready; fi",
        ]),
    );

    return result === "ready";
}

/** Read only the exact container's configured TZ, not its full environment. */
export async function configuredComputerZone(docker: Docker, id: string): Promise<string[]> {
    const out = await docker([
        "inspect",
        "--type",
        "container",
        "--format",
        '{{println .Id}}{{range .Config.Env}}{{if eq (index (split . "=") 0) "TZ"}}{{println .}}{{end}}{{end}}',
        id,
    ]);
    const [observed, ...zones] = out.split("\n");

    if (
        observed !== id ||
        zones.length > 1 ||
        zones.some((zone) => !/^TZ=[A-Za-z0-9_+./:-]{1,128}$/.test(zone))
    ) {
        throw needsAttention("Docker did not confirm the Computer's configured time zone");
    }

    return zones;
}

/** A retained legacy image's launcher also has to keep its HOME/XDG writes out of the live home. */
export function restoredDesktopArgs(image: string): string[] {
    return [
        "--entrypoint",
        "/usr/bin/tini",
        image,
        "--",
        "/bin/sh",
        "-ec",
        `
        cd /
        umask 077
        /usr/bin/mkdir -p /tmp/nadi/desktop-home /tmp/nadi/runtime
        exec /usr/bin/env -i PATH=${IMAGE_PATH} HOME=/tmp/nadi/desktop-home \\
            XDG_CONFIG_HOME=/tmp/nadi/desktop-home/.config XDG_DATA_HOME=/tmp/nadi/desktop-home/.local/share \\
            XDG_CACHE_HOME=/tmp/nadi/desktop-home/.cache XDG_RUNTIME_DIR=/tmp/nadi/runtime \\
            LANG=C.UTF-8 DISPLAY=:100 TZ="\${TZ:-UTC}" /opt/nadi/start.sh`,
    ];
}

const SIGNATURE = `set -eu
/usr/local/bin/node -p 'process.versions.modules'
/usr/bin/python3 -I -c 'import os, sys; print(os.path.realpath(sys.executable)); print("%d.%d" % sys.version_info[:2])'
. /etc/os-release
printf '%s:%s\\n' "$ID" "$VERSION_ID"
/usr/bin/dpkg --print-architecture
/usr/bin/getconf GNU_LIBC_VERSION`;

const TOOLS = `set -eu
[ "$(id -u)" = 1000 ] && [ -S /tmp/.X11-unix/X100 ] && [ -s /tmp/nadi/dbus-session ]
/usr/bin/xdotool getdisplaygeometry >/dev/null
for tool in node npm npx python3 chromium git rg jq fd uv gh sqlite3; do
    command -v "$tool" >/dev/null
    "$tool" --version >/dev/null
 done`;

type Scratch = { id: string; image: string; running: boolean };

export class ComputerPreflight {
    readonly name: string;
    readonly #docker: Docker;
    readonly #owner: string;

    constructor(owner: string, docker: Docker) {
        this.name = `${owner}-build-check`;
        this.#owner = owner;
        this.#docker = docker;
    }

    async #inspect(): Promise<Scratch | undefined> {
        const format = `[{{json .Id}},{{json .Image}},{{json .State.Running}},{{json .Mounts}},{{json (index .Config.Labels "${SCRATCH}")}}]`;
        let raw: string;

        try {
            raw = await this.#docker([
                "inspect",
                "--type",
                "container",
                "--format",
                format,
                this.name,
            ]);
        } catch (error) {
            if (error instanceof Error && MISSING.test(error.message)) {
                return undefined;
            }

            throw error;
        }

        const [id, image, running, mounts, owner] = JSON.parse(raw) as [
            string,
            string,
            boolean,
            unknown[],
            string,
        ];

        if (
            !UUID.test(id) ||
            !IMAGE_ID.test(image) ||
            typeof running !== "boolean" ||
            mounts.length ||
            owner !== this.#owner
        ) {
            throw needsAttention("the isolated image-check container is not identifiable");
        }

        return { id, image, running };
    }

    async noScratch(): Promise<void> {
        if (await this.#inspect()) {
            throw needsAttention(
                "an isolated image check was interrupted; reconcile its exact container before rebuilding",
            );
        }
    }

    async #scratch(
        image: string,
        check: (id: string) => Promise<string | undefined>,
        signatureOnly: boolean,
    ) {
        try {
            return await this.#runScratch(image, check, signatureOnly);
        } catch (error) {
            throw new ImagePreparationAttention(
                `The computer needs attention: Docker did not confirm the isolated image check (${this.name}). Reconcile that exact container and image before reopening Nadi to retry.`,
                { cause: error },
            );
        }
    }

    async #runScratch(
        image: string,
        check: (id: string) => Promise<string | undefined>,
        signatureOnly: boolean,
    ) {
        await this.noScratch();
        const id = await this.#docker([
            "create",
            "--name",
            this.name,
            "--label",
            `${SCRATCH}=${this.#owner}`,
            ...COMPUTER_RESTRICTIONS,
            "--pull=never",
            "--network",
            "none",
            "--workdir",
            "/",
            ...(signatureOnly ? ["--entrypoint", "/usr/bin/sleep", image, "infinity"] : [image]),
        ]);
        const made = await this.#inspect();

        if (made?.id !== id || made.image !== image || made.running) {
            throw needsAttention(
                "Docker did not confirm the stopped isolated image-check container",
            );
        }

        // On a lost Docker/protocol response keep the exact handles. Cleanup runs only after an
        // operation returns a definite result, not on a timeout from create, start, exec or stop.
        await this.#docker(["start", id]);
        const result = await check(id);

        await this.#docker(["stop", "--time", "10", id]);
        const stopped = await this.#inspect();

        if (stopped?.id !== id || stopped.running) {
            throw needsAttention("Docker did not confirm the stopped isolated image check");
        }

        await this.#docker(["rm", id]);
        await this.noScratch();

        return result;
    }

    async signature(image: string): Promise<string | undefined> {
        return this.#scratch(image, (id) => this.runtime(id), true);
    }

    async check(
        image: string,
        healthy: (id: string) => Promise<boolean>,
        camofox = false,
    ): Promise<string | undefined> {
        return this.#scratch(
            image,
            async (id) => {
                if (!(await healthy(id)) || !(await this.#tools(id))) {
                    return undefined;
                }

                if (camofox && !(await this.#camofox(id))) {
                    return undefined;
                }

                return this.runtime(id);
            },
            false,
        );
    }

    async #camofox(id: string): Promise<boolean> {
        const out = await this.#docker(camofoxSmokeExec(id));

        if (out !== "ready" && out !== "failed") {
            throw needsAttention("Docker did not confirm the Camofox smoke result");
        }

        return out === "ready";
    }

    async #tools(id: string): Promise<boolean> {
        const out = await this.#docker(
            trustedExec(id, [
                "/bin/sh",
                "-c",
                `
            i=0
            while [ "$i" -lt 100 ]; do
                if [ -s /tmp/nadi/dbus-session ] && /usr/bin/xdotool getdisplaygeometry >/dev/null 2>&1; then break; fi
                /usr/bin/sleep .1; i=$((i+1))
            done
            if /bin/sh -c "$1" >/dev/null 2>&1; then echo ready; else echo failed; fi`,
                "check",
                TOOLS,
            ]),
        );

        if (out !== "ready" && out !== "failed") {
            throw needsAttention("Docker did not confirm desktop and tool readiness");
        }

        return out === "ready";
    }

    async runtime(id: string): Promise<string | undefined> {
        const out = await this.#docker(
            trustedExec(id, [
                "/bin/sh",
                "-c",
                'if ! /bin/sh -c "$1"; then printf "\\nunknown\\n"; fi',
                "check",
                SIGNATURE,
            ]),
        );

        return /^\d+\n\/usr\/bin\/python\d+\.\d+\n\d+\.\d+\ndebian:\d+\n(?:amd64|arm64)\nglibc \d+\.\d+$/.test(
            out,
        )
            ? out
            : undefined;
    }
}
