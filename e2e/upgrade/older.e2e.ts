import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { compareVersions, VERSION } from "@nearzero/shared";
import { $ } from "bun";
import { HOST, inHost, mustInHost, PLATFORM, removeHost, startHost } from "../install/host.ts";
import { downloadInstaller, offerThisSource, versionServed } from "./releases.ts";

/**
 * Upgrading older releases straight to this source (spec 64): each is installed with its own
 * installer from GitHub on a fresh machine, gets an account, a workspace and a project, and
 * then the install command of this source runs.
 *
 *   bun run --cwd e2e test:upgrade-older
 *   NZ1_E2E_OLDER=1.4.5,1.4.9 bun run --cwd e2e test:upgrade-older            (only these)
 */

const ROOT = resolve(import.meta.dir, "..", "..");
const WORK = join(ROOT, "e2e", ".work", `upgrade-older-${Date.now().toString(36)}`);
const IMAGE = process.env.NZ1_E2E_IMAGE ?? "nz1-nearzero:e2e-older";
const OWNER = "owner@nz1-e2e.example.com";
const JAR = "/root/nz1/cookies";
/** The first public release, the first 1.1, and one of each later line. */
const OLDER = (process.env.NZ1_E2E_OLDER ?? "1.0.0-dev,1.1.4,1.2.0,1.3.0,1.4.0,1.4.8")
  .split(",")
  .filter(Boolean);

async function must<T>(method: string, path: string, body?: unknown): Promise<T> {
  const out = await mustInHost(
    `curl -sS --fail-with-body -c ${JAR} -b ${JAR} -X ${method} ${body === undefined ? "" : "-H 'content-type: application/json' --data @-"} http://127.0.0.1:4321/api/v1${path}`,
    body === undefined ? {} : { stdin: JSON.stringify(body) },
  );
  return (out.trim() ? JSON.parse(out) : {}) as T;
}

async function run(name: string, script: string, env: Record<string, string> = {}) {
  const result = await inHost(`cat ${script} | bash`, {
    env: { NEARZERO_PUBLIC_IP: "192.0.2.10", ...env },
  });
  await writeFile(join(WORK, `${name}.log`), result.out);
  if (result.code !== 0) throw new Error(`${name} failed (${result.code}):\n${result.out}`);
  return result.out;
}

beforeAll(async () => {
  await mkdir(WORK, { recursive: true });
  if (process.env.NZ1_E2E_PREBUILT !== "1") {
    await $`docker build --platform ${PLATFORM} -t ${IMAGE} ${ROOT}`.quiet();
  }
}, 1_800_000);

afterAll(async () => {
  await removeHost();
  if (process.env.NZ1_E2E_PREBUILT !== "1") await $`docker image rm ${IMAGE}`.quiet().nothrow();
}, 120_000);

describe("older public releases upgrade straight to this source", () => {
  for (const version of OLDER) {
    test(`${version}: the account, workspace, project and settings are kept`, async () => {
      await startHost();
      await mustInHost("apk add --no-cache -q bash curl util-linux-misc openssl jq >/dev/null");
      await mustInHost("mkdir -p /root/nz1");
      await $`docker cp ${join(ROOT, "installer", "install.sh")} ${HOST}:/root/nz1/install.sh`.quiet();
      const script = await downloadInstaller(version);
      const said = await run(`${version}-install`, script, { NEARZERO_ADMIN_EMAIL: OWNER });
      const password = /Password\s+([A-Za-z0-9]{24}) \(shown once/.exec(said)?.[1] ?? "";
      expect(password).not.toBe("");
      expect(await versionServed()).toBe(version);
      await must("POST", "/auth/sign-in", { email: OWNER, password });
      await must("POST", "/onboarding/workspace", { name: "Maya Lopez", workspaceName: "Norwood" });
      // The last step of the first sign-in had another name before 1.4.8.
      const last = (compareVersions(version, "1.4.8") ?? 0) < 0 ? "skip-invitations" : "finish";
      await must("POST", `/onboarding/${last}`, {});
      await must("POST", "/projects", { name: "Shop", description: "" });
      const secret = await mustInHost("grep '^NEARZERO_AUTH_SECRET=' /opt/nearzero/.env");

      await offerThisSource(IMAGE);
      await run(`${version}-upgrade`, "/root/nz1/install.sh");
      expect(await versionServed()).toBe(VERSION);
      expect(await mustInHost("grep '^NEARZERO_AUTH_SECRET=' /opt/nearzero/.env")).toBe(secret);
      // The session from before still works, and so does the password.
      const { projects } = await must<{ projects: { name: string }[] }>("GET", "/projects");
      expect(projects.map((project) => project.name)).toEqual(["Shop"]);
      await must("POST", "/auth/sign-in", { email: OWNER, password });
      expect(await mustInHost("nearzero status")).toContain(VERSION);
      await removeHost();
    }, 1_800_000);
  }
});
