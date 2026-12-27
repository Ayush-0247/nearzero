import { describe, expect, test } from "bun:test";
import { BACKUP_HELPER_LABEL } from "@nearzero/shared";
import {
  type HelperContext,
  removeLeftHelpers,
  removeLeftScratch,
  runHelper,
  scratchVolumeName,
} from "../src/backups/helpers.ts";
import type { DockerClient } from "../src/docker/client.ts";

/**
 * The helper containers of backups, restores and restore tests, against a pretend Docker Engine:
 * a cancel stops one whatever it was doing at that moment, and one an earlier runner process left
 * behind, with the bucket's keys in it, is gone before this one takes any work (spec 53.2).
 */

const RUN = "11111111-2222-4333-8444-555555555555";

/** An engine whose one helper runs until it is killed. `during` is called inside each step. */
function engine(during: (step: string) => void) {
  const calls: string[] = [];
  const over = Promise.withResolvers<{ StatusCode: number }>();
  const note = (step: string) => {
    calls.push(step);
    during(step);
  };
  const docker = {
    async imageExists() {
      return true;
    },
    async createContainer() {
      note("create");
      return "helper";
    },
    async putArchive() {
      note("files");
    },
    async startContainer() {
      note("start");
    },
    async request(_method: string, _path: string, options: { signal?: AbortSignal }) {
      options.signal?.throwIfAborted();
      return new Response("");
    },
    async waitContainer() {
      return over.promise;
    },
    async call(_method: string, path: string) {
      if (path.endsWith("/kill")) {
        calls.push("kill");
        over.resolve({ StatusCode: 137 });
      }
    },
    async removeContainer() {
      calls.push("remove");
    },
  };
  return { docker: docker as unknown as DockerClient, calls };
}

describe("a cancel stops a helper (spec 23.1)", () => {
  const step = {
    title: "Dumping",
    image: "db",
    argv: ["sh"],
    files: [{ name: "rclone.conf", content: "keys" }],
    timeoutMs: 1_500,
  };

  /** Cancels inside one step and answers what was done, and that it didn't take the time limit. */
  async function cancelledDuring(when: string) {
    const abort = new AbortController();
    const { docker, calls } = engine((at) => {
      if (at === when) abort.abort();
    });
    const context: HelperContext = {
      docker,
      runId: RUN,
      signal: abort.signal,
      secrets: [],
      out: () => {},
    };
    const from = Date.now();
    const result = await runHelper(context, step, 0);
    expect(result).toEqual({ exitCode: null, stdout: "" });
    expect(Date.now() - from).toBeLessThan(1_000);
    return calls;
  }

  test("while its container is made or filled: it never starts", async () => {
    expect(await cancelledDuring("create")).toEqual(["create", "files", "remove"]);
    expect(await cancelledDuring("files")).toEqual(["create", "files", "remove"]);
  });

  test("while it starts: it is killed at once", async () => {
    expect(await cancelledDuring("start")).toEqual(["create", "files", "start", "kill", "remove"]);
  });
});

describe("what an earlier runner process left behind (spec 53.2)", () => {
  test("every backup's helper and scratch volume go, and nothing else does", async () => {
    const removed: string[] = [];
    const docker = {
      async listContainers({ labels }: { labels: string[] }) {
        // One of a volume's test, one of an ordinary backup.
        return labels[0] === BACKUP_HELPER_LABEL ? [{ Id: "one" }, { Id: "two" }] : [{ Id: "app" }];
      },
      async listVolumes() {
        return [
          { Name: scratchVolumeName(RUN), Labels: { [BACKUP_HELPER_LABEL]: RUN } },
          // Somebody's own volume with the label on it.
          { Name: "shop-data", Labels: { [BACKUP_HELPER_LABEL]: RUN } },
        ];
      },
      async removeContainer(id: string) {
        removed.push(`container ${id}`);
        if (id === "one") throw new Error("removal is already in progress");
      },
      async removeVolume(name: string) {
        removed.push(`volume ${name}`);
      },
    } as unknown as DockerClient;
    expect(await removeLeftHelpers(docker)).toBe(2);
    expect(await removeLeftScratch(docker)).toBe(1);
    expect(removed).toEqual(["container one", "container two", `volume ${scratchVolumeName(RUN)}`]);
  });
});
