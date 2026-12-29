import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SECURITY_MODES } from "@nearzero/shared";
import { restartScripts, securityRunnerScript } from "@nearzero/shared/server-scripts";
import {
  LIMITS_FILE,
  limitService,
  limitsText,
  outsideTheService,
  outsideUnit,
  type ServiceDeps,
  serviceIsLimited,
} from "../src/access/service.ts";
import { allow } from "../src/main.ts";
import { shellLaunch, startShell } from "../src/tasks/process.ts";
import { removalScript } from "../src/uninstall/handlers.ts";

/** The runner's own service on a server that only lets Nearzero manage apps (spec 65.4). */

const LEVEL = "/etc/nearzero/allowed";

function fake(options: { managed?: boolean; file?: string | null; fails?: string } = {}) {
  const state = { file: options.file ?? null, ran: [] as string[] };
  const deps: ServiceDeps = {
    managed: async () => options.managed ?? true,
    read: async (path) => (path === LIMITS_FILE ? state.file : null),
    write: async (path, text) => {
      expect(path).toBe(LIMITS_FILE);
      state.file = text;
    },
    remove: async () => {
      state.file = null;
    },
    run: async (argv) => {
      state.ran.push(argv.join(" "));
      return argv[1] !== options.fails;
    },
  };
  return { state, deps };
}

const RESTART = ["systemctl daemon-reload", "systemctl try-restart nearzero-runner.service"];

describe("the limits on the runner's service", () => {
  test("hide people's folders, passwords and SSH from it, and keep the system read-only", () => {
    const lines = limitsText(LEVEL).split("\n");
    expect(lines).toContain("[Service]");
    expect(lines).toContain("ProtectSystem=full");
    expect(lines).toContain("ProtectHome=yes");
    // The router's files, DNS and ufw's rules are its work; the level itself never is.
    expect(lines).toContain(
      "ReadWritePaths=-/etc/nearzero -/etc/ufw -/usr/local/lib/nearzero/builders",
    );
    expect(lines).toContain("ReadOnlyPaths=-/etc/nearzero/allowed");
    const hidden = lines.find((line) => line.startsWith("InaccessiblePaths="));
    for (const path of ["/etc/shadow", "/etc/ssh", "/etc/sudoers.d"]) {
      expect(hidden).toContain(` -${path}`.trim());
    }
  });

  test("apps only puts them on and restarts it; again changes nothing", async () => {
    const { state, deps } = fake();
    expect(await limitService("apps", LEVEL, deps)).toBe(true);
    expect(state.file).toBe(limitsText(LEVEL));
    expect(state.ran).toEqual(RESTART);
    expect(await limitService("apps", LEVEL, deps)).toBe(true);
    expect(state.ran).toEqual(RESTART);
  });

  test("full access takes them off; a server that never had them isn't restarted", async () => {
    const limited = fake({ file: limitsText(LEVEL) });
    expect(await limitService("full", LEVEL, limited.deps)).toBe(true);
    expect(limited.state.file).toBeNull();
    expect(limited.state.ran).toEqual(RESTART);
    const never = fake();
    expect(await limitService("full", LEVEL, never.deps)).toBe(true);
    expect(never.state.ran).toEqual([]);
  });

  test("when systemd refuses, the file is as it was, and the same command tries again", async () => {
    for (const fails of ["daemon-reload", "try-restart"]) {
      const on = fake({ fails });
      expect(await limitService("apps", LEVEL, on.deps)).toBe(false);
      expect(on.state.file).toBeNull();
      on.state.ran.length = 0;
      expect(await limitService("apps", LEVEL, on.deps)).toBe(false);
      expect(on.state.ran).toContain("systemctl daemon-reload");
      const off = fake({ fails, file: limitsText(LEVEL) });
      expect(await limitService("full", LEVEL, off.deps)).toBe(false);
      expect(off.state.file).toBe(limitsText(LEVEL));
    }
  });

  test("a server without systemd has none, and that isn't a failure", async () => {
    const { state, deps } = fake({ managed: false });
    expect(await limitService("apps", LEVEL, deps)).toBe(true);
    expect(state).toEqual({ file: null, ran: [] });
  });

  test("the level is saved even when the service can't be restarted, and it says so", async () => {
    const folder = await mkdtemp(join(tmpdir(), "nz-allow-"));
    const file = join(folder, "allowed");
    const said: string[] = [];
    const { deps } = fake({ fails: "try-restart" });
    expect(await allow(["apps"], { given: null, file }, (line) => said.push(line), deps)).toBe(0);
    expect(await readFile(file, "utf8")).toContain("\napps\n");
    expect(said).toEqual([
      "Apps only: Nearzero can manage its apps, databases and their own data here, and nothing else.",
      "The runner's service couldn't be changed. Run the same command again.",
    ]);
    await rm(folder, { recursive: true });
  });
});

/**
 * What systemd makes of a unit's arguments before the program gets them (its replace_env, the
 * same since version 209): "$$" is one "$", `${name}` a variable of the unit's, and an argument
 * that is only "$name" that variable's words.
 */
function asSystemdRunsIt(argv: readonly string[], env: Record<string, string> = {}): string[] {
  return argv.flatMap((part) => {
    if (/^\$[^{$]/.test(part)) return (env[part.slice(1)] ?? "").split(/\s+/).filter(Boolean);
    return [
      part.replace(/\$\$|\$\{([A-Za-z_][A-Za-z0-9_]*)(?::[-+][^}]*)?\}/g, (_, name) =>
        name ? (env[name] ?? "") : "$",
      ),
    ];
  });
}

describe("Nearzero's own work on a server with limits", () => {
  test("a script reaches the shell as it was written, whatever systemd does to a unit's words", async () => {
    const braces = (name: string) => `\${${name}}`;
    const scripts = [
      ...SECURITY_MODES.map((mode) => securityRunnerScript(mode)),
      ...Object.values(restartScripts),
      `a=one; echo "${braces("a")}" "$a" "$$" "${braces("a:-x")}" "$(id -u)"`,
      "$HOME",
    ];
    for (const script of scripts) {
      const command = outsideTheService("nz-test", ["sh", "-c", script, "$1", braces("two")]);
      const given = asSystemdRunsIt(command.slice(command.indexOf("--") + 1), { a: "wrong" });
      expect(given).toEqual(["sh", "-c", script, "$1", braces("two")]);
    }
    // Without it the names in braces would be gone, which is what this is about.
    expect(asSystemdRunsIt([`echo "${braces("a")}"`])).toEqual(['echo ""']);
  });

  test("only the limits themselves say they are there", () => {
    expect(serviceIsLimited({})).toBe(false);
    expect(serviceIsLimited({ NEARZERO_RUNNER_LIMITED: "1" })).toBe(true);
  });

  test("runs as a unit of its own, with its output and exit code coming back", () => {
    const unit = outsideUnit();
    expect(unit).toMatch(/^nearzero-runner-work-[0-9a-f-]+$/);
    expect(outsideTheService(unit, ["sh", "-c", "id -u"], { LANG: "C.UTF-8" })).toEqual([
      "systemd-run",
      "--quiet",
      "--pipe",
      "--wait",
      "--collect",
      `--unit=${unit}`,
      "--setenv=LANG=C.UTF-8",
      "--",
      "sh",
      "-c",
      "id -u",
    ]);
  });

  test("a script of its own goes there with the environment it would have had", () => {
    const spec = { shell: "sh" as const, script: "exit 0", env: { MARK: "one" } };
    const inside = shellLaunch(spec);
    const outside = shellLaunch({ ...spec, outside: "nearzero-runner-work-1" });
    expect(inside.argv).toEqual(["sh", "-c", "exit 0"]);
    expect(outside.argv[0]).toBe("systemd-run");
    expect(outside.argv).toContain("--setenv=MARK=one");
    expect(outside.argv).toContain(`--setenv=HOME=${inside.env.HOME}`);
    expect(outside.argv.slice(-3)).toEqual(inside.argv);
  });

  test("its exit code and output are the script's", async () => {
    // Stands in for systemd-run: runs what comes after "--".
    let output = "";
    const spec = {
      shell: "sh" as const,
      script: "echo hello; exit 7",
      env: {},
      timeoutMs: 10_000,
      onOutput: (bytes: Uint8Array) => {
        output += new TextDecoder().decode(bytes);
      },
      outside: "nearzero-runner-work-2",
    };
    const launch = shellLaunch(spec);
    const argv = launch.argv.slice(launch.argv.indexOf("--") + 1);
    const outcome = await startShell(spec, { ...launch, argv }).done;
    expect(outcome.exitCode).toBe(7);
    expect(output).toBe("hello\n");
  });

  test("deleting the server takes the limits with the service", () => {
    expect(removalScript({ delaySeconds: 1, runnerPid: 42 })).toContain(
      "rm -rf /etc/systemd/system/nearzero-runner.service.d",
    );
  });
});
