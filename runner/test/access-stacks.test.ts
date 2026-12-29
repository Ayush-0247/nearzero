import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { composeCommandSchemas, NEARZERO_LABELS } from "@nearzero/shared";
import { forgetLoaded } from "../src/access/record.ts";
import type { CommandContext } from "../src/commands.ts";
import { checkDeploy, type DeployCheck } from "../src/compose/checked.ts";
import { type ContainerSummary, DockerError } from "../src/docker/client.ts";
import { runCommand } from "../src/exec/command.ts";

/**
 * Stacks on a server that only lets Nearzero manage apps (spec 65.4), checked by the real Docker
 * Compose: every way we know of to reach the server through a Compose file is tried here, and
 * none may start or show a line of the server's file. Docker itself is made up, so nothing runs.
 */

const compose = Bun.spawnSync(["docker", "compose", "version", "--short"], { stderr: "ignore" });
/**
 * Compose before version 5 takes --no-env-resolution but reads the env files anyway and leaves them
 * out of its answer, as version 5 does without the flag: each check of an env file runs both ways.
 */
let oldCompose = false;
const available = compose.exitCode === 0;
const SECRET = "nz-the-servers-own-secret";
const PROJECT = "shop-a1b2c3";
/** HOME is where Docker keeps Compose on some machines. */
const ENV = { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" };

let work: string;
let outside: string;
let stack: string;
let source: string;
let printed: string;
let containers: Partial<ContainerSummary>[];
let volumes: { Name: string; Labels?: Record<string, string>; Options?: object }[];

beforeEach(async () => {
  forgetLoaded();
  const base = await realpath(await mkdtemp(join(tmpdir(), "nz-access-")));
  work = join(base, "work");
  outside = join(base, "server");
  stack = join(work, "compose", PROJECT);
  source = join(work, "apps", PROJECT, "source");
  await mkdir(outside, { recursive: true });
  await mkdir(stack, { recursive: true });
  await writeFile(join(outside, "secret"), `KEY=${SECRET}\n${SECRET}\n`);
  await writeFile(join(outside, "compose.yml"), `services: {a: {image: "${SECRET}"}}\n`);
  await writeFile(join(outside, "Dockerfile"), `FROM ${SECRET}\n`);
  printed = "";
  oldCompose = false;
  containers = [];
  volumes = [];
});

afterEach(async () => {
  await rm(dirname(work), { recursive: true, force: true });
});

function context(): CommandContext {
  const missing = () => new DockerError(404, "no such container");
  const stopped: string[] = [];
  const docker = {
    stopped,
    listContainers: async (options: { labels?: string[] } = {}) =>
      containers.filter((item) =>
        (options.labels ?? []).every((label) => {
          const [name, value] = label.split("=") as [string, string | undefined];
          const given = item.Labels?.[name];
          return given !== undefined && (value === undefined || given === value);
        }),
      ),
    listVolumes: async () => [],
    findVolume: async (name: string) => volumes.find((item) => item.Name === name) ?? null,
    findNetwork: async () => null,
    json: async () => [],
    inspectContainer: async (id: string) => {
      const found = containers.find(
        (item) => item.Id === id || (item.Names ?? []).includes(`/${id}`),
      );
      if (!found) throw missing();
      return {
        Id: found.Id,
        Name: found.Names?.[0] ?? "",
        Config: { Labels: found.Labels, Image: found.Image },
        HostConfig: {},
        Mounts: found.Mounts ?? [],
      };
    },
    stopContainer: async (id: string) => {
      stopped.push(id);
      for (const item of containers) if (item.Id === id) item.State = "exited";
    },
    startContainer: async (id: string) => {
      for (const item of containers) if (item.Id === id) item.State = "running";
    },
    holdStopped: () => () => {},
  };
  return {
    docker,
    workDirectory: work,
    containerized: false,
    access: "apps",
  } as unknown as CommandContext;
}

async function deploy(
  file: string,
  options: {
    env?: string;
    directory?: string;
    extraEnvFiles?: string[];
    more?: string[];
    removeOrphans?: boolean;
    context?: CommandContext;
  } = {},
): Promise<DeployCheck> {
  const params = composeCommandSchemas["compose.deploy"].parse({
    project: PROJECT,
    directory: options.directory ?? "",
    files: [file, ...(options.more ?? [])].map((content, index) => ({
      name: `${index}.yml`,
      content,
    })),
    envFile: options.env ?? "",
    writeDotEnv: options.directory === undefined,
    extraEnvFiles: options.extraEnvFiles ?? [],
    removeOrphans: options.removeOrphans ?? true,
  });
  return checkDeploy(
    params,
    options.context ?? context(),
    { folder: stack, engineFolder: stack },
    (argv, cwd) =>
      runCommand({
        argv: oldCompose ? argv.filter((flag) => flag !== "--no-env-resolution") : argv,
        cwd,
        env: ENV,
        timeoutMs: 30_000,
        onOutput: (text) => {
          printed += text;
        },
      }),
  );
}

/** What it says when it doesn't run; fails the test when it does. */
async function refused(answer: DeployCheck): Promise<string> {
  if ("deploy" in answer) {
    const text = await readFile(answer.deploy.argv.at(-3) as string, "utf8").catch(() => "");
    throw new Error(`It was let through: ${text.slice(0, 400)}`);
  }
  const said = "refused" in answer ? answer.refused : answer.result.output;
  expect(`${said}\n${printed}`).not.toContain(SECRET);
  // Compose has to have run at all, or this says nothing.
  expect(said).not.toMatch(/unknown (flag|command)|not a docker command/);
  if (process.env.SHOW_REFUSALS) console.log("-", said.trim().split("\n").at(-1));
  return said;
}

async function model(answer: DeployCheck): Promise<Record<string, never>> {
  if (!("deploy" in answer)) {
    throw new Error("refused" in answer ? answer.refused : answer.result.output);
  }
  const at = answer.deploy.argv.indexOf("--file");
  return JSON.parse(
    (await readFile(answer.deploy.argv[at + 1] as string, "utf8")).replaceAll("$$", "$"),
  );
}

const service = (body: string) => `services:\n  web:\n    image: nginx\n${body}`;

/** Compose files that ask for something of the server. OUT stands for a folder of the server. */
const ATTACKS: Record<string, string> = {
  "a folder of the server": service("    volumes: ['OUT:/x']\n"),
  "the whole server": service("    volumes: ['/:/host']\n"),
  "the Docker socket": service("    volumes: ['/var/run/docker.sock:/var/run/docker.sock']\n"),
  "a path that climbs out": service("    volumes: ['../../../server:/x']\n"),
  "a path that climbs out after a folder": service("    volumes: ['./a/../../../../server:/x']\n"),
  "a long mount": service(
    "    volumes: [{type: bind, source: OUT, target: /x, read_only: true}]\n",
  ),
  "a path in a variable": service("    volumes: ['$" + "{PLACE}:/x']\n"),
  "a volume that opens a folder": `${service("    volumes: ['data:/x']\n")}volumes: {data: {driver: local, driver_opts: {type: none, o: bind, device: OUT}}}\n`,
  "a volume that opens a folder, in other letters": `${service("    volumes: ['data:/x']\n")}volumes: {data: {driver_opts: {Type: none, O: 'rw,rbind', Device: OUT}}}\n`,
  "a volume that opens a disk": `${service("    volumes: ['data:/x']\n")}volumes: {data: {driver_opts: {type: ext4, device: /dev/sda1}}}\n`,
  "a volume that says nfs and binds": `${service("    volumes: ['data:/x']\n")}volumes: {data: {driver_opts: {type: nfs, o: bind, device: OUT}}}\n`,
  "a volume with a driver of its own": `${service("    volumes: ['data:/x']\n")}volumes: {data: {driver: local-persist}}\n`,
  "Nearzero's own database": `${service("    volumes: ['data:/x']\n")}volumes: {data: {external: true, name: nearzero-postgres-data}}\n`,
  "Nearzero's own keys": `${service("    volumes: ['data:/x']\n")}volumes: {data: {name: nearzero-runner-state}}\n`,
  "another program's volume": `${service("    volumes: ['data:/x']\n")}volumes: {data: {external: true, name: other-data}}\n`,
  "an env file of the server": service("    env_file: OUT/secret\n"),
  "an env file that may be missing": service(
    "    env_file: [{path: OUT/secret, required: false}]\n",
  ),
  "an env file in a variable": service("    env_file: $" + "{PLACE}/secret\n"),
  "an env file that climbs out": service("    env_file: ../../../server/secret\n"),
  "an env file of the server, after an own one": service(
    "    env_file: ['./own.yml', {path: OUT/secret, format: raw}]\n",
  ),
  "an env file through an alias": `x-a: &a {path: OUT/secret}\n${service("    env_file: [*a]\n")}`,
  "an env file merged into a service": `x-a: &a {env_file: OUT/secret}\n${service("    <<: *a\n")}`,
  "an env file in a home folder": service("    env_file: ~/../../../../server/secret\n"),
  "a label file of the server": service("    label_file: OUT/secret\n"),
  "label files of the server": service("    label_file: [OUT/secret]\n"),
  "a label file in a variable": service("    label_file: $" + "{PLACE}/secret\n"),
  "a label file by an alias": `x-at: &at OUT/secret\n${service("    label_file: *at\n")}`,
  "a label file merged in": `x-at: &at {label_file: OUT/secret}\n${service("    <<: *at\n")}`,
  "an include": `include: ['OUT/compose.yml']\n${service("")}`,
  "an include of a file that isn't one": `include: ['OUT/secret']\n${service("")}`,
  "a long include": `include: [{path: [OUT/compose.yml]}]\n${service("")}`,
  "an include's env file": `include: [{path: ./own.yml, env_file: OUT/secret}]\n${service("")}`,
  "an include's folder": `include: [{path: ./own.yml, project_directory: OUT}]\n${service("")}`,
  "an include in a variable": `include: ['$${"{"}PLACE}/compose.yml']\n${service("")}`,
  "an extended file": service("    extends: {file: OUT/compose.yml, service: a}\n"),
  "an extended file that isn't one": service("    extends: {file: OUT/secret, service: a}\n"),
  "a config of the server": `${service("    configs: [c]\n")}configs: {c: {file: OUT/secret}}\n`,
  "a secret of the server": `${service("    secrets: [c]\n")}secrets: {c: {file: OUT/secret}}\n`,
  "a build in a folder of the server": service("    build: OUT\n"),
  "a build that climbs out": service("    build: ../../../server\n"),
  "a Dockerfile of the server": service("    build: {context: ., dockerfile: OUT/Dockerfile}\n"),
  "a second build folder": service("    build: {context: ., additional_contexts: {other: OUT}}\n"),
  "a build folder as an image layout": service(
    "    build: {context: ., additional_contexts: {other: 'oci-layout://OUT'}}\n",
  ),
  "a build secret of the server": `${service("    build: {context: ., secrets: [c]}\n")}secrets: {c: {file: OUT/secret}}\n`,
  "the server's SSH keys in a build": service("    build: {context: ., ssh: [default]}\n"),
  "a build cache on the server": service(
    "    build: {context: ., cache_to: ['type=local,dest=OUT']}\n",
  ),
  "a build with extra rights": service("    build: {context: ., privileged: true}\n"),
  "a build on the server's network": service("    build: {context: ., network: host}\n"),
  "a build cache on the server, in quotes": service(
    `    build: {context: ., cache_to: ['"type=local",dest=OUT']}\n`,
  ),
  "a build cache on the server, after another": service(
    "    build: {context: ., cache_from: ['type=registry,ref=a/b,type=local,src=OUT']}\n",
  ),
  "a build folder that looks like an address": service(
    "    build: {context: 'https://x/../../../../../../server'}\n",
  ),
  "a build folder that looks like a repository": service(
    "    build: {context: 'github.com/../../../../../server'}\n",
  ),
  "a second build folder that looks like a target": service(
    "    build: {context: ., additional_contexts: {other: 'target:x/../../../../../server'}}\n",
  ),
  "a Dockerfile of the server for a repository elsewhere": service(
    "    build: {context: 'https://example.com/a.git', dockerfile: OUT/Dockerfile}\n",
  ),
  "a Dockerfile that climbs out of a repository elsewhere": service(
    "    build: {context: 'https://example.com/a.git', dockerfile: ../../../../../server/Dockerfile}\n",
  ),
  "a build folder that is worked out later": service(
    `    build: {context: './$$` + `{join("/",["..","..",".."])}'}\n`,
  ),
  "a Dockerfile that is worked out later": service(
    `    build: {context: ., dockerfile: '%{ if true }OUT/Dockerfile%{ endif }'}\n`,
  ),
  "an image name that is worked out later": service(
    `    build: {context: ., tags: ['nearzero/a$$` + `{"x"}']}\n`,
  ),
  "a build secret with a path in its name": `${service("    build: {context: ., secrets: [{source: c, target: 'c,src=OUT/secret'}]}\n")}secrets: {c: {file: ./own.yml}}\n`,
  "a build secret with a path in its file's name": `${service("    build: {context: ., secrets: [c]}\n")}secrets: {c: {file: './a,src=OUT/secret'}}\n`,
  "a build secret with a path in its variable": `${service("    build: {context: ., secrets: [c]}\n")}secrets: {c: {environment: 'A,src=OUT/secret'}}\n`,
  "a secret by the name of a build's": `${service("    secrets: [nearzero-build-c]\n")}secrets: {nearzero-build-c: {file: ./own.yml}}\n`,
  "an image Nearzero runs": service("    build: .\n").replace("nginx", "traefik:v3.7.18"),
  "an image a builder runs": service("    build: .\n").replace("nginx", "heroku/builder:24"),
  "an image a builder runs, by its long name": service(
    "    build: {context: ., tags: ['docker.io/paketobuildpacks/builder-jammy-full']}\n",
  ),
  "Nearzero's own builder": service("    build: .\n").replace("nginx", "nearzero/buildkit:v0.34.1"),
  "the name of Nearzero's router": service("    container_name: nearzero-router\n"),
  "a name like a container's id": service("    container_name: 0123456789ab\n"),
  "a network with a name like an id": `${service("    networks: [n]\n")}networks: {n: {name: 0123456789ab}}\n`,
  "a note to the runtime": service(
    "    annotations: {io.katacontainers.config.hypervisor.path: OUT/run}\n",
  ),
  "logs by a file of the server": service(
    "    logging: {driver: splunk, options: {splunk-capath: OUT/secret}}\n",
  ),
  "an image another program runs": service("    build: {context: ., tags: ['other/app']}\n"),
  "privileged mode": service("    privileged: true\n"),
  "privileged mode in a variable": service("    privileged: $" + "{ON}\n"),
  "an extra right": service("    cap_add: [SYS_ADMIN]\n"),
  "every right": service("    cap_add: [all]\n"),
  "a device": service("    devices: ['/dev/sda:/dev/sda']\n"),
  "device rules": service("    device_cgroup_rules: ['b *:* rwm']\n"),
  "no seccomp": service("    security_opt: ['seccomp:unconfined']\n"),
  "a seccomp file of the server": service("    security_opt: ['seccomp:OUT/secret']\n"),
  "no AppArmor": service("    security_opt: ['apparmor=unconfined']\n"),
  "the server's network": service("    network_mode: host\n"),
  "the server's network by name": `${service("    networks: [n]\n")}networks: {n: {external: true, name: host}}\n`,
  "a network of the server": `${service("    networks: [n]\n")}networks: {n: {driver: macvlan, driver_opts: {parent: eth0}}}\n`,
  "the server's processes": service("    pid: host\n"),
  "the server's memory": service("    ipc: host\n"),
  "the server's name": service("    uts: host\n"),
  "the server's users": service("    userns_mode: host\n"),
  "the server's process groups": service("    cgroup: host\n"),
  "a process group of the server": service("    cgroup_parent: /system.slice\n"),
  "another container's network": service("    network_mode: 'container:other'\n"),
  "another container's processes": service("    pid: 'container:other'\n"),
  "another container's files": service("    volumes_from: ['container:other']\n"),
  "another container's variables": service("    external_links: ['other:o']\n"),
  "a runtime of its own": service("    runtime: sysbox-runc\n"),
  "Docker's own socket by a setting": service("    use_api_socket: true\n"),
  "every graphics card": service("    gpus: all\n"),
  "a device by a reservation": service(
    "    deploy: {resources: {reservations: {devices: [{capabilities: [gpu], driver: cdi, device_ids: ['example.com/dev=0']}]}}}\n",
  ),
  "an address driver of its own": `${service("")}networks: {default: {ipam: {driver: plugin}}}\n`,
  "a program on the server": "services: {web: {provider: {type: OUT/run}}}\n",
  "a command with extra rights": service("    post_start: [{command: id, privileged: true}]\n"),
  "logs into a socket": service(
    "    logging: {driver: syslog, options: {syslog-address: 'unix:///run/x.sock'}}\n",
  ),
  "Nearzero's own label": service("    labels: {dev.nearzero.component: control}\n"),
};

describe.skipIf(!available && !process.env.CI)("stacks that ask for the server", () => {
  beforeEach(async () => {
    containers = [
      {
        Id: "f".repeat(64),
        Names: ["/other"],
        Image: "other/app:latest",
        State: "running",
        Labels: {},
        Mounts: [],
      },
    ];
    volumes = [{ Name: "other-data", Labels: {} }];
  });

  const everyVersion = Object.entries(ATTACKS).flatMap(([what, text]) =>
    /env file|label file|include|extend/.test(what)
      ? [
          { what, text, old: false },
          { what: `${what}, on an older Compose`, text, old: true },
        ]
      : [{ what, text, old: false }],
  );
  for (const { what, text, old } of everyVersion) {
    test(what, async () => {
      oldCompose = old;
      const file = text.replaceAll("OUT", outside);
      const env = `PLACE=${outside}\nON=true\n`;
      const said = await refused(await deploy(file, { env }));
      expect(said.length).toBeGreaterThan(10);
      // The same from a repository, where the files beside it are the attacker's too.
      await mkdir(source, { recursive: true });
      await writeFile(join(source, "own.yml"), "services: {b: {image: nginx}}\n");
      await refused(await deploy(file, { env, directory: "repo" }));
      expect(await readdir(join(work, "checked")).catch(() => [])).toEqual([]);
    });
  }

  test.each([false, true])(
    "the same, hidden in a file of the repository (older Compose: %p)",
    async (old) => {
      oldCompose = old;
      await mkdir(join(source, "deep"), { recursive: true });
      for (const [what, text] of Object.entries(ATTACKS)) {
        if (/include|variable/.test(what)) continue;
        const file = text.replaceAll("OUT", outside);
        await writeFile(join(source, "deep", "own.yml"), file);
        await refused(await deploy("include: [deep/own.yml]\n", { directory: "repo" }));
        await writeFile(join(source, "deep", "own.yml"), file);
        if (/^(volumes|networks|configs|secrets):/m.test(file)) continue;
        await refused(
          await deploy("services: {x: {extends: {file: deep/own.yml, service: web}}}\n", {
            directory: "repo",
          }),
        );
      }
    },
    120_000,
  );

  test.each([false, true])(
    "links in the repository that lead out are never followed (older Compose: %p)",
    async (old) => {
      oldCompose = old;
      await mkdir(source, { recursive: true });
      await symlink(join(outside, "secret"), join(source, "link"));
      await symlink(outside, join(source, "folder"));
      for (const file of [
        service("    env_file: ./link\n"),
        service("    label_file: ./link\n"),
        service("    build: ./folder\n"),
        service("    build: {context: ., dockerfile: folder/Dockerfile}\n"),
        `include: [folder/compose.yml]\n${service("")}`,
        service("    extends: {file: folder/compose.yml, service: a}\n"),
      ]) {
        await refused(await deploy(file, { directory: "repo" }));
      }
      await refused(await deploy(service(""), { directory: "repo", extraEnvFiles: ["link"] }));
      await refused(await deploy(service(""), { directory: "repo/folder" }));
    },
  );

  test("a link a container left in the stack's folder is never mounted", async () => {
    await symlink(outside, join(stack, "data"));
    expect(await refused(await deploy(service("    volumes: ['./data:/x']\n")))).toContain(
      "goes through a link",
    );
    // Compose doubles a dollar sign when it writes the file out: the name that is checked has to
    // be the one that is mounted.
    await symlink(outside, join(stack, "a$b"));
    expect(await refused(await deploy(service("    volumes: ['./a$$b:/x']\n")))).toContain(
      "goes through a link",
    );
    expect(await lstat(join(stack, "a$$b")).catch(() => null)).toBeNull();
  });

  test("a folder one of its services could swap for a link isn't mounted", async () => {
    const said = await refused(
      await deploy(
        "services:\n  a: {image: x, volumes: ['.:/all']}\n  b: {image: x, volumes: ['./data:/data']}\n",
      ),
    );
    expect(said).toContain("a could swap for a link");
    // Read-only, it can't.
    await model(
      await deploy(
        "services:\n  a: {image: x, volumes: ['.:/all:ro']}\n  b: {image: x, volumes: ['./data:/data']}\n",
      ),
    );
  });
});

describe.skipIf(!available && !process.env.CI)("stacks that stay with their own", () => {
  test.each([false, true])(
    "their env files are read as Compose reads them (older Compose: %p)",
    async (old) => {
      oldCompose = old;
      await mkdir(join(source, "site", "deep"), { recursive: true });
      await writeFile(join(source, "site", "a.env"), "A=1\nBOTH=a\n");
      await writeFile(join(source, "site", "b.env"), "B=2\nBOTH=b\nOWN=file\n");
      await writeFile(join(source, "site", "raw.env"), "RAW='kept'\n");
      await writeFile(join(source, "site", "deep", "c.env"), "C=3\n");
      await writeFile(
        join(source, "site", "deep", "base.yml"),
        "services: {base: {image: nginx, env_file: c.env}}\n",
      );
      const file = [
        "x-files: &files [a.env, {path: ./b.env}, {path: gone.env, required: false}]",
        "services:",
        "  web: {image: nginx, env_file: *files, environment: {OWN: here}}",
        "  raw: {image: nginx, env_file: [{path: raw.env, format: raw}]}",
        "  more: {extends: {file: deep/base.yml, service: base}, env_file: a.env}",
        "  none: {image: nginx, env_file: []}",
        "  replaced: {image: nginx, env_file: a.env}",
        "  dropped: {image: nginx, env_file: a.env}",
      ].join("\n");
      const over = [
        "services:",
        "  replaced: {env_file: !override [b.env]}",
        "  dropped: {env_file: !reset null}",
      ].join("\n");
      const got = (await model(
        await deploy(file, { directory: "repo/site", more: [over] }),
      )) as never as { services: Record<string, { environment?: Record<string, string> }> };
      expect(got.services.web?.environment).toEqual({ A: "1", B: "2", BOTH: "b", OWN: "here" });
      expect(got.services.raw?.environment).toEqual({ RAW: "'kept'" });
      expect(got.services.more?.environment).toEqual({ A: "1", BOTH: "a", C: "3" });
      expect(got.services.none?.environment ?? {}).toEqual({});
      expect(got.services.replaced?.environment).toEqual({ B: "2", BOTH: "b", OWN: "file" });
      expect(got.services.dropped?.environment ?? {}).toEqual({});
    },
  );

  test("their paths, files, builds and values come through as they were", async () => {
    await mkdir(join(source, "site", "conf"), { recursive: true });
    await writeFile(join(source, "site", "Dockerfile"), "FROM nginx\n");
    await writeFile(join(source, "site", ".env"), "FROM_FILE=a$" + "{x}b\n");
    await writeFile(join(source, "site", "labels"), "team=shop\n");
    await writeFile(
      join(source, "site", "conf", "more.yml"),
      "services: {cache: {image: redis}}\n",
    );
    const file = [
      "include: [conf/more.yml]",
      "services:",
      "  web:",
      "    build: {context: ., secrets: [token]}",
      "    image: shop/web",
      "    env_file: .env",
      "    label_file: labels",
      "    command: ['sh', '-c', 'echo $$HOME $" + "{NAME}']",
      "    volumes: ['./data:/data', 'files:/files', '/etc/localtime:/etc/localtime:ro', '/tmp']",
      "    secrets: [token]",
      "    configs: [settings]",
      "    cap_add: [NET_BIND_SERVICE]",
      "    security_opt: ['no-new-privileges:true']",
      "volumes: {files: {}}",
      "secrets: {token: {file: ./conf/token}}",
      "configs: {settings: {content: 'cost $$5'}}",
    ].join("\n");
    await writeFile(join(source, "site", "conf", "token"), "t\n");
    const got = (await model(
      await deploy(file, {
        env: "NAME=it's $5\n",
        directory: "repo/site",
        extraEnvFiles: [".env"],
      }),
    )) as never as {
      services: Record<string, Record<string, never>>;
      secrets: Record<string, { file: string }>;
      configs: Record<string, { content: string }>;
    };
    expect(Object.keys(got.services).sort()).toEqual(["cache", "web"]);
    const web = got.services.web as never as {
      command: string[];
      volumes: { source?: string; type: string }[];
      build: { context: string; secrets: { source: string; target: string }[] };
      labels: Record<string, string>;
    };
    expect(web.command[2]).toContain("echo $HOME");
    expect(web.volumes[0]?.source).toBe(join(stack, "repo", "site", "data"));
    expect((await stat(join(stack, "repo", "site", "data"))).isDirectory()).toBe(true);
    expect(web.build.context).toBe(join(source, "site"));
    expect(web.build.secrets[0]?.target).toBe("token");
    expect(got.secrets[web.build.secrets[0]?.source as string]?.file).toBe(
      join(source, "site", "conf", "token"),
    );
    expect(got.secrets.token?.file).toBe(join(stack, "repo", "site", "conf", "token"));
    expect(got.configs.settings?.content).toBe("cost $5");
    expect(web.labels).toMatchObject({ team: "shop" });
  });

  test("the usual ways to build an image still work", async () => {
    await mkdir(join(source, "docker"), { recursive: true });
    await writeFile(join(source, "docker", "web.Dockerfile"), "FROM scratch\n");
    for (const build of [
      "{context: ., dockerfile: docker/web.Dockerfile, target: run}",
      "{context: ./docker, args: {A: 'x$" + "{X}', B: '%{b}'}}",
      "{context: ., dockerfile_inline: 'FROM scratch\\nENV A=$$" + "{B}'}",
      "{context: 'https://github.com/example/app.git#main:web'}",
      "{context: 'git@github.com:example/app.git', dockerfile: docker/other.Dockerfile}",
      "{context: ., additional_contexts: {base: 'docker-image://node:24-alpine', more: ./docker}}",
      "{context: ., cache_from: [example/app, 'type=registry,ref=ghcr.io/example/app:cache']}",
      "{context: ., cache_to: ['type=inline'], tags: ['example/app:1', 'ghcr.io/example/app']}",
      "{context: ., secrets: [{source: token, target: NPM_TOKEN}]}",
    ]) {
      const file = `${service(`    build: ${build}\n`).replace("nginx", "example/web:1")}secrets: {token: {environment: X}}\n`;
      expect(
        Object.keys(await model(await deploy(file, { directory: "repo", env: "X=1\n" }))),
      ).toContain("services");
    }
  });

  test("limits, copies and addresses of its own are fine", async () => {
    const file = `${service("    deploy: {replicas: 2, resources: {limits: {cpus: '0.5', memory: 128M}, reservations: {memory: 64M}}}\n")}networks: {default: {ipam: {driver: default, config: [{subnet: 172.29.9.0/24}]}}}\n`;
    expect(Object.keys(await model(await deploy(file)))).toContain("services");
  });

  test("a container may be called db, which only looks like the start of an id", async () => {
    for (const name of ["db", "cafe", "shop-db", "web"]) {
      const file = service(`    container_name: ${name}\n`);
      expect(Object.keys(await model(await deploy(file)))).toContain("services");
    }
  });

  test("no variable of the stack reaches Compose's own settings", async () => {
    const answer = await deploy(service("    environment: {A: '$" + "{COMPOSE_PROFILES}'}\n"), {
      env: "COMPOSE_PROFILES=x\nLD_PRELOAD=/x.so\n",
    });
    if (!("deploy" in answer)) throw new Error("refused");
    const files = answer.deploy.argv.flatMap((part, index, all) =>
      part === "--env-file" ? [all[index + 1] as string] : [],
    );
    expect(files).toHaveLength(1);
    expect(await readFile(files[0] as string, "utf8")).toBe("");
    expect((await model(answer)) as object).toMatchObject({
      services: { web: { environment: { A: "x" } } },
    });
  });

  test("the file that was checked is the one that runs, and Compose reads it the same", async () => {
    const answer = await deploy(service("    command: ['a$$b', '$" + "{X}']\n"), { env: "X=1\n" });
    if (!("deploy" in answer)) throw new Error("refused");
    const again = await runCommand({
      argv: [...answer.deploy.argv, "config", "--format", "json"],
      env: ENV,
      timeoutMs: 30_000,
    });
    expect(JSON.parse(again.output).services.web.command).toEqual(["a$$b", "1"]);
    await answer.deploy.remove();
    expect(await readdir(join(work, "checked"))).toEqual([]);
  });

  test("old containers that share the folder stop first; one that would stay is refused", async () => {
    const old = (service: string, path: string): Partial<ContainerSummary> => ({
      Id: service.repeat(64).slice(0, 64),
      Names: [`/${PROJECT}-${service}-1`],
      Image: "x",
      State: "running",
      Labels: {
        [NEARZERO_LABELS.managed]: "true",
        "com.docker.compose.project": PROJECT,
        "com.docker.compose.service": service,
      },
      Mounts: [{ Type: "bind", Source: join(stack, path), Destination: "/x", RW: true }],
    });
    containers = [old("gone", "data/inner")];
    const own = context();
    const file = service("    volumes: ['./data:/data']\n");
    const answer = await deploy(file, { context: own });
    if (!("deploy" in answer)) throw new Error("refused");
    expect(await answer.deploy.beforeUp()).toEqual({ problem: null, touched: true });
    expect((own.docker as never as { stopped: string[] }).stopped).toHaveLength(1);
    await answer.deploy.remove();

    containers = [old("gone", "data/inner")];
    expect(await refused(await deploy(file, { removeOrphans: false }))).toContain(
      "start this stack beside",
    );
  });
});
