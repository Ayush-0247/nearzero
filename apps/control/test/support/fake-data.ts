import type { FakeRunner } from "./fake-runner.ts";

/**
 * What a pretend server's volumes and stack folders hold, and the commands that measure it, copy
 * it to another pretend server and take a copy away again (spec 55.3), for the control plane's
 * tests and the console's browser flows. What one sends, the other receives through this file's
 * own wire; the real one, through the control plane, has its tests in move-relay.test.ts and in
 * the runner's moves.test.ts.
 */

/** What crosses between two servers, by the id of the copy. */
const wire = new Map<string, { data: Promise<string>; send(data: string): void }>();
function crossing(id: string) {
  let line = wire.get(id);
  if (!line) {
    let send: (data: string) => void = () => {};
    const data = new Promise<string>((resolve) => {
      send = resolve;
    });
    line = { data, send };
    wire.set(id, line);
  }
  return line;
}

type Place = { type: "volume"; name: string } | { type: "stack"; project: string };

export class FakeData {
  /** By volume name, or the stack's name for its folder; `bytes` stands in for its real size. */
  readonly data = new Map<
    string,
    { text: string; moveId: string | null; serviceId?: string; bytes?: number }
  >();
  freeBytes = 1_000_000_000;
  /** Why it can't take a copy, once per entry. */
  readonly refuses: string[] = [];
  /** Its runner is connected, but its Docker doesn't take what arrives. */
  dockerDown = false;
  /** While set, a copy to it waits. */
  gate: Promise<void> | null = null;
  /** Volumes whose newest copy was read while a container that mounts them ran. */
  readonly torn = new Set<string>();

  constructor(readonly runner: FakeRunner) {
    const sizeOf = (name: string) => {
      const item = this.data.get(name);
      return item ? (item.bytes ?? item.text.length) : null;
    };
    const nameOf = (place: Place) => (place.type === "volume" ? place.name : place.project);
    runner.extraHandlers.set("data.measure", async (params) => ({
      volumes: (params.volumes as string[]).map((name) => ({
        name,
        exists: runner.volumes.has(name),
        bytes: sizeOf(name) ?? 0,
        elsewhere: false,
        labels: runner.volumes.get(name) ?? {},
        moveId: this.data.get(name)?.moveId ?? null,
      })),
      stacks: (params.stacks as string[]).map((project) => ({
        project,
        exists: this.data.has(project),
        bytes: sizeOf(project),
        moveId: this.data.get(project)?.moveId ?? null,
      })),
      freeBytes: this.freeBytes,
    }));
    runner.extraHandlers.set("data.send", async (params) => {
      const name = nameOf(params.place as Place);
      const text = this.data.get(name)?.text ?? "";
      const used = [...runner.containers.values()].some(
        ({ state, mounts }) => state === "running" && mounts?.some(({ source }) => source === name),
      );
      if (used) this.torn.add(name);
      else this.torn.delete(name);
      crossing(String(params.transferId)).send(text);
      return { sentBytes: text.length, sha256: String(Bun.hash(text)) };
    });
    runner.extraHandlers.set("data.receive", async (params) => {
      const text = await crossing(String(params.transferId)).data;
      if (this.gate) await this.gate;
      if (this.dockerDown) {
        const message =
          "Docker isn't reachable on /var/run/docker.sock. Check that Docker is running.";
        throw Object.assign(new Error(message), { code: "docker_unavailable" });
      }
      const refusal = this.refuses.shift();
      if (refusal) throw new Error(refusal);
      const name = nameOf(params.place as Place);
      const moveId = String(params.moveId);
      const serviceId = String(params.serviceId);
      const made = this.data.get(name);
      const ours = made?.moveId === moveId && made.serviceId === serviceId;
      if ((params.place as Place).type === "volume" && runner.volumes.has(name) && !ours) {
        const message = `A volume named ${name} is already on this server.`;
        throw Object.assign(new Error(message), { code: "conflict" });
      }
      this.data.set(name, { text, moveId, serviceId });
      if ((params.place as Place).type === "volume") {
        runner.volumes.set(name, params.labels as Record<string, string>);
      }
      return { sentBytes: text.length, sha256: String(Bun.hash(text)) };
    });
    runner.extraHandlers.set("data.forget", async (params) => {
      for (const [name, item] of this.data) {
        if (item.moveId !== params.moveId) continue;
        this.data.delete(name);
        runner.volumes.delete(name);
      }
      return {};
    });
  }
}
