import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CommandError, toRunnerError } from "../src/commands.ts";
import { DockerClient } from "../src/docker/client.ts";

/**
 * Requests to Docker. An archive sent from a file (spec 55.3) arrives as it is, and Bun's `fetch`
 * never gets the file itself, which crashes the runner on x64 servers when it is small and fails
 * now and then when it is large. A request that is stopped isn't taken for a Docker that's away.
 */

let folder: string;
let docker: DockerClient;
let server: ReturnType<typeof Bun.serve>;
const taken: { type: string | null; hash: string }[] = [];
const hashOf = (bytes: Uint8Array<ArrayBuffer>) =>
  new Bun.CryptoHasher("sha256").update(bytes).digest("hex");

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), "nz-body-"));
  const socketPath = join(folder, "docker.sock");
  server = Bun.serve({
    unix: socketPath,
    async fetch(request) {
      if (new URL(request.url).pathname === "/_ping") {
        return new Response("OK", { headers: { "api-version": "1.47" } });
      }
      if (request.method === "GET") {
        await Bun.sleep(1_000);
        return Response.json({});
      }
      // Slowly, so the socket is full now and then.
      const hash = new Bun.CryptoHasher("sha256");
      let chunks = 0;
      if (request.body) {
        for await (const chunk of request.body) {
          hash.update(chunk);
          if (++chunks % 20 === 0) await Bun.sleep(2);
        }
      }
      taken.push({ type: request.headers.get("content-type"), hash: hash.digest("hex") });
      return new Response(null, { status: 200 });
    },
  });
  docker = new DockerClient({ socketPath });
  await docker.negotiate();
});

afterAll(async () => {
  server.stop(true);
  await rm(folder, { recursive: true, force: true });
});

test.each([
  ["empty", 0, Uint8Array],
  ["a stack's folder", 151, Uint8Array],
  ["one Bun would send from the disk", 40 * 1024, Uint8Array],
  ["large", 24 * 1024 * 1024 + 7, ReadableStream],
])("a file arrives whole: %s", async (_name, size, sentAs) => {
  const file = join(folder, `${size}.tar.gz`);
  const bytes = new Uint8Array(size);
  for (let at = 0; at < size; at += 65_536) {
    crypto.getRandomValues(bytes.subarray(at, Math.min(size, at + 65_536)));
  }
  await Bun.write(file, bytes);
  const sent = spyOn(globalThis, "fetch");
  try {
    await docker.call("PUT", "/containers/one/archive", {
      query: { path: "/" },
      rawBody: { file, contentType: "application/x-tar" },
    });
    expect(sent.mock.calls.at(-1)?.[1]?.body).toBeInstanceOf(sentAs);
  } finally {
    sent.mockRestore();
  }
  expect(taken.at(-1)).toEqual({ type: "application/x-tar", hash: hashOf(bytes) });
});

test.each([
  [new CommandError("cancelled", "cancelled"), "cancelled", "The command was cancelled."],
  [undefined, "cancelled", "The command was cancelled."],
  [new CommandError("timeout", "timeout"), "timeout", "The command took too long and was stopped."],
])("a stopped request says it was stopped (%#)", async (reason, code, message) => {
  const stop = new AbortController();
  setTimeout(() => stop.abort(reason), 20);
  const signal = AbortSignal.any([stop.signal, new AbortController().signal]);
  const error = await docker.call("GET", "/info", { signal }).catch((thrown: unknown) => thrown);
  expect(toRunnerError(error, stop.signal)).toEqual({ code, message } as never);
});

test("a Docker that doesn't answer in time isn't reachable", async () => {
  const error = await docker
    .call("GET", "/info", { signal: AbortSignal.timeout(20) })
    .catch((thrown: unknown) => thrown);
  expect(toRunnerError(error, new AbortController().signal).code).toBe("docker_unavailable");
});
