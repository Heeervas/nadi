import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { cpSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
    Computer,
    type ComputerOptions,
    type Docker,
    dockerCommand,
} from "../src/server/nadi/computer/computer.ts";
import { ComputerImages, planImage } from "../src/server/nadi/computer/computer-image.ts";

import { EMPTY_PACKAGES } from "../src/server/nadi/computer/computer-packages.ts";

const recipeRepo = join(import.meta.dirname, "..");

export function copyImageRecipe(destination: string) {
    const recipe = join(destination, "computer");
    const source = join(recipeRepo, "computer");

    cpSync(source, recipe, { recursive: true });

    for (const { name, bytes, mode } of planImage(source, "linux/amd64", EMPTY_PACKAGES).files) {
        if (name.startsWith("camofox-source/")) {
            const path = join(destination, "src/server", name.slice("camofox-source/".length));

            mkdirSync(dirname(path), { recursive: true });
            writeFileSync(path, bytes, { mode });
        } else if (name.startsWith("src/")) {
            mkdirSync(dirname(join(destination, name)), { recursive: true });
            writeFileSync(join(destination, name), bytes, { mode });
        }
    }

    return recipe;
}

const liveImageRepos = ["nadi-computer", "noid-computer"].flatMap((name) => {
    const repo = new ComputerImages(name, dockerCommand("false")).pin.split(":")[0]!;

    return [repo, repo.replace(/^nadi-/, "noid-")];
});
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

/** Use a guarded executable so Computer, pi-env subprocesses and the recovery runbook share the check. */
export function guardedDocker(binary: string, dir: string): string {
    mkdirSync(dir, { mode: 0o700 });
    const path = join(dir, "docker");

    writeFileSync(
        path,
        `#!/bin/bash
# Match bare names, qualified image refs, and option values (including mounts).
reserved='(^|[=,/:])((noid|nadi)-computer(-home|-linuxbrew|-previous|-candidate|-build-check)?|[a-zA-Z0-9_.-]*_noid_apps|${liveImageRepos.join("|")})($|[=,/:@])'
args=("$@")
if [[ $1 = -H ]]; then shift 2; fi
verb="$1 $2"
previous=''
for arg in "$@"; do
    # APP1 exercises the production DNS alias on its own isolated network.
    if [[ $verb = 'network connect' && $previous = --alias && $arg = nadi-computer ]]; then
        continue
    fi
    if [[ $arg =~ $reserved ]]; then
        echo 'Docker test refuses a live Computer resource name' >&2
        exit 2
    fi
    previous=$arg
done
# The runbook finds this shim via PATH; the shim must find the original engine.
export PATH=${quote(process.env.PATH ?? "")}
exec ${quote(binary)} "\${args[@]}"
`,
        { mode: 0o700 },
    );

    return path;
}

/** Runtime Docker settings must never opt in to an engine test. */
export function dockerTestEnabled(env = process.env): boolean {
    return Boolean(env.NADI_TEST_DOCKER);
}

/** Exact names for one real-engine run; inherited production identity is never used. */
export function dockerFixture(prefix: string, root: string, env = process.env) {
    const name = `${prefix}-${randomUUID()}`;
    const image = `${name}:current`;
    const older = `${name}:older`;
    const lifecycleDir = join(root, name);
    const selected = env.NADI_TEST_DOCKER;
    const binary = selected
        ? guardedDocker(selected === "1" ? "docker" : selected, join(root, `${name}-bin`))
        : "false";
    const dockerHost = env.NADI_TEST_DOCKER_HOST ?? "";
    const options: ComputerOptions = {
        container: name,
        image,
        lifecycleDir,
        docker: binary,
        dockerHost,
    };
    const run = dockerCommand(binary);
    const docker: typeof run = (args, input) =>
        run(dockerHost ? ["-H", dockerHost, ...args] : args, input);
    const names = [name, `${name}-candidate`, `${name}-previous`, `${name}-build-check`];
    const volumes = [`${name}-home`, `${name}-linuxbrew`];
    const inspect = (name: string, format: string) =>
        docker(["inspect", "--type", "container", "--format", format, name]);
    const identity = () =>
        inspect(
            name,
            '{{.Id}} {{.Image}} {{range .Mounts}}{{if eq (index . "Type") "volume"}}{{index . "Name"}} {{end}}{{end}}',
        );
    const ownImages = new Map<string, string>();

    async function rememberImage(ref: string) {
        assert.ok(ref === image || ref === older);
        ownImages.set(ref, await docker(["image", "inspect", "--format", "{{.Id}}", ref]));
    }

    async function warm() {
        const computer = new Computer(options);

        try {
            await computer.build();
            await rememberImage(image);
        } finally {
            await computer.close();
        }
    }

    async function cleanup() {
        const hasVolumes = new Set<string>();

        await rememberManaged(name, docker, ownImages);

        for (const one of names) {
            const found = await owned(inspect, one);

            if (found) {
                const [id, label, ...actualVolumes] = found.split(/\s+/);

                assert.ok(
                    label === "1" || (one === `${name}-build-check` && label === name),
                    `refusing to remove unowned ${one}`,
                );
                assert.ok(actualVolumes.every((volume) => volumes.includes(volume)));
                actualVolumes.forEach((volume) => hasVolumes.add(volume));
                await docker(["rm", "--force", id!]);
            }
        }

        for (const volume of hasVolumes) {
            await docker(["volume", "rm", volume]);
        }

        for (const [ref, id] of ownImages) {
            assert.equal(await docker(["image", "inspect", "--format", "{{.Id}}", ref]), id);
            await docker(["image", "rm", ref]);
        }
    }

    return { name, image, older, options, docker, inspect, identity, rememberImage, warm, cleanup };
}

async function rememberManaged(name: string, docker: Docker, ownImages: Map<string, string>) {
    const managed = new ComputerImages(name, docker);
    const prefix = managed.pin.split(":")[0]!;
    const refs = await docker([
        "image",
        "ls",
        "--filter",
        `reference=${prefix}:*`,
        "--format",
        "{{.Repository}}:{{.Tag}}",
    ]);

    for (const ref of refs.split("\n").filter(Boolean)) {
        const exact = await managed.describe(ref);

        assert.ok(
            exact &&
                !exact.legacy &&
                (exact.owned ||
                    (ref === managed.pin && [...ownImages.values()].includes(exact.id))),
            `refusing to remove unknown fixture ref ${ref}`,
        );
        ownImages.set(ref, exact.id);
    }
}

async function owned(inspect: (name: string, format: string) => Promise<string>, name: string) {
    try {
        return await inspect(
            name,
            '{{.Id}} {{if (index .Config.Labels "nadi.computer")}}{{index .Config.Labels "nadi.computer"}}{{else}}{{index .Config.Labels "nadi.computer.preflight"}}{{end}} {{range .Mounts}}{{if eq (index . "Type") "volume"}}{{index . "Name"}} {{end}}{{end}}',
        );
    } catch (error) {
        if (!/No such (object|container)/i.test(String(error))) {
            throw error;
        }

        return undefined;
    }
}
