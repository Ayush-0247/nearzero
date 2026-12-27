import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bootId } from "../src/boot.ts";

/** Which boot of its server a runner names (spec 46.7). */
describe("bootId", () => {
  let proc = "";

  beforeAll(async () => {
    proc = await mkdtemp(join(tmpdir(), "nz-proc-"));
    await mkdir(join(proc, "sys/kernel/random"), { recursive: true });
    await mkdir(join(proc, "1"));
    await writeFile(join(proc, "sys/kernel/random/boot_id"), "5f3a-11\n");
    // Field 22 is the start, and process 1's name may hold spaces and parentheses.
    const fields = Array.from({ length: 30 }, (_, index) => String(index + 3));
    await writeFile(join(proc, "1/stat"), `1 (init (x) y) ${fields.join(" ")}\n`);
  });

  afterAll(async () => {
    await rm(proc, { recursive: true, force: true });
  });

  test("the kernel's id, with process 1's start on the server itself", async () => {
    expect(await bootId(false, proc)).toBe("5f3a-11-22");
    // In a container process 1 is the container's own, which every update of Nearzero replaces.
    expect(await bootId(true, proc)).toBe("5f3a-11");
  });

  test("nothing where the system doesn't say", async () => {
    expect(await bootId(false, join(proc, "none"))).toBeUndefined();
  });
});
