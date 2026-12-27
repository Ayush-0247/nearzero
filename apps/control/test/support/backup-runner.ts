import {
  BACKUP_HELPER_LABEL,
  type BackupCommandKind,
  type BackupProvider,
  backupCommandSchemas,
  type ControlMessage,
  encodeChunk,
  NEARZERO_LABELS,
  needsNewRunner,
  parseControlMessage,
  type RestoreTestAnswer,
  RUNNER_PROTOCOL_MIN_SUPPORTED,
  RUNNER_PROTOCOL_VERSION,
  type RunnerMessage,
  VERSION,
  type VolumeUserContainer,
} from "@nearzero/shared";
import { workKey } from "../../src/backups/run-work.ts";
import type { Db } from "../../src/db/database.ts";
import { type RunnerHub, workIds } from "../../src/runners/hub.ts";

/**
 * A runner for the backup tests: it speaks the real protocol to the hub and answers the backup
 * commands against a pretend bucket (a map of keys to sizes) and pretend containers and volumes,
 * so schedules, runs, pruning, listings and restores run end to end without a server. Tests
 * steer it: a dump that fails or is empty, a run held until released, a bucket that refuses.
 */

/** An SSH server's own key, as `backup.host-key` reads it: an ED25519 one made of a byte. */
export function hostKeyOf(byte: number): string {
  const type = Buffer.from("ssh-ed25519");
  const length = (of: number) => Buffer.from([0, 0, 0, of]);
  const blob = Buffer.concat([length(type.length), type, length(32), Buffer.alloc(32, byte)]);
  return `ssh-ed25519 ${blob.toString("base64")}`;
}
export const HOST_KEY = hostKeyOf(7);

const isNewStorage = (provider: string | undefined) =>
  provider !== undefined && needsNewRunner(provider as BackupProvider);

export interface FakeBackupContainer {
  id: string;
  name: string;
  state: "created" | "running" | "exited";
  labels: Record<string, string>;
  mounts: { name: string; destination: string }[];
}

export interface BucketFile {
  size: number;
  modifiedAt: string;
  /** What was "dumped", so a restore can be checked. */
  content: string;
}

export class BackupRunner {
  readonly commands: { kind: string; params: Record<string, unknown> }[] = [];
  /** Buckets by name, then keys. */
  readonly buckets = new Map<string, Map<string, BucketFile>>();
  readonly containers = new Map<string, FakeBackupContainer>();
  readonly volumes = new Map<string, Record<string, string>>();
  /** What each database "holds"; a backup copies it, a restore puts it back. */
  readonly data = new Map<string, string>();
  /** What each volume "holds". */
  readonly volumeData = new Map<string, string>();
  testFails = false;
  /** An SFTP server's own key, as it is read, and why reading it failed. */
  hostKey = HOST_KEY;
  hostKeyFails: string | null = null;
  dumpFails: string | null = null;
  emptyDump = false;
  pruneFails: string | null = null;
  /** What restore tests answer; null: passed, with 12 tables or files. */
  testAnswer: RestoreTestAnswer | null = null;
  /** A runner from before restore tests, restores into a new database and SFTP (spec 53, 59). */
  old = false;
  timeZone = "UTC";
  /**
   * Runs still going on this server from before Nearzero restarted, and what each answers: said
   * when the runner reconnects, and answered to the job that follows the run again.
   */
  readonly going = new Map<string, unknown>();
  /** What a new database's image prints as it exits; null: it starts and stays up. */
  crash: string | null = null;
  #testGate: Promise<void> | null = null;
  #releaseTests: (() => void) | null = null;
  #gate: Promise<void> | null = null;
  #release: (() => void) | null = null;
  #link: ReturnType<RunnerHub["attach"]> | null = null;
  readonly #hub: RunnerHub;
  readonly #runnerId: string;
  readonly #serverId: string | null;
  #clock = 0;

  private constructor(hub: RunnerHub, runnerId: string, serverId: string | null) {
    this.#hub = hub;
    this.#runnerId = runnerId;
    this.#serverId = serverId;
  }

  static async connect(db: Db, hub: RunnerHub, serverId: string | null = null, timeZone = "UTC") {
    const row = await db
      .insertInto("runner")
      .values({
        server_id: serverId,
        credential_hash: "0".repeat(64),
        system: JSON.stringify({ timeZone }),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const runner = new BackupRunner(hub, row.id, serverId);
    runner.timeZone = timeZone;
    await runner.reconnect();
    return runner;
  }

  async reconnect(): Promise<void> {
    this.#link = this.#hub.attach(
      {
        send: (data) => queueMicrotask(() => this.#receive(data)),
        close: () => {
          this.#link = null;
        },
      },
      { runnerId: this.#runnerId, serverId: this.#serverId },
    );
    this.#send({
      type: "hello",
      runnerVersion: VERSION,
      protocol: RUNNER_PROTOCOL_VERSION,
      minProtocol: RUNNER_PROTOCOL_MIN_SUPPORTED,
      startedAt: Date.now(),
      system: {
        hostname: "fake",
        os: "Linux",
        kernel: "6",
        architecture: "arm64",
        cpuModel: "fake",
        cpuCores: 1,
        cpuThreads: 1,
        cpuMhz: 1,
        memoryTotalBytes: 1,
        dockerVersion: "28",
        containerized: false,
        timeZone: this.timeZone,
      },
      checks: { docker: true, network: true, router: true, routerDirectory: true },
      streams: [],
      commands: [...this.going.keys()].map((runId) => ({
        commandId: workIds(workKey(runId)).commandId,
        finished: false,
      })),
    });
    const target = this.#serverId ?? "host";
    const deadline = Date.now() + 5_000;
    while (!this.#hub.isOnline(target)) {
      if (Date.now() > deadline) throw new Error("the fake runner wasn't welcomed");
      await Bun.sleep(5);
    }
  }

  /** Puts the runner's row back after a test truncated it (the server's time zone lives there). */
  async ensureRow(db: Db): Promise<void> {
    await db
      .insertInto("runner")
      .values({
        id: this.#runnerId,
        server_id: this.#serverId,
        credential_hash: "0".repeat(64),
        system: JSON.stringify({ timeZone: this.timeZone }),
      })
      .onConflict((conflict) => conflict.column("id").doNothing())
      .execute();
  }

  disconnect(): void {
    const link = this.#link;
    this.#link = null;
    link?.closed(1006);
  }

  reset(): void {
    this.commands.length = 0;
    this.buckets.clear();
    this.containers.clear();
    this.volumes.clear();
    this.data.clear();
    this.volumeData.clear();
    this.testFails = false;
    this.hostKey = HOST_KEY;
    this.hostKeyFails = null;
    this.dumpFails = null;
    this.emptyDump = false;
    this.pruneFails = null;
    this.testAnswer = null;
    this.old = false;
    this.crash = null;
    this.going.clear();
    this.release();
    this.releaseTests();
  }

  /** Holds every backup and restore until `release()`. */
  hold(): void {
    this.#gate = new Promise((resolve) => {
      this.#release = resolve;
    });
  }

  release(): void {
    this.#release?.();
    this.#gate = null;
    this.#release = null;
  }

  /** Holds every restore test until `releaseTests()`. */
  holdTests(): void {
    this.#testGate = new Promise((resolve) => {
      this.#releaseTests = resolve;
    });
  }

  releaseTests(): void {
    this.#releaseTests?.();
    this.#testGate = null;
    this.#releaseTests = null;
  }

  commandsOf(kind: string) {
    return this.commands.filter((command) => command.kind === kind);
  }

  bucket(name: string): Map<string, BucketFile> {
    let found = this.buckets.get(name);
    if (!found) {
      found = new Map();
      this.buckets.set(name, found);
    }
    return found;
  }

  /** A running database or app container of a service. */
  addContainer(
    serviceId: string,
    mounts: { name: string; destination: string }[] = [],
    extra: Record<string, string> = {},
  ) {
    const id = `c${this.containers.size + 1}${"0".repeat(10)}`;
    this.containers.set(id, {
      id,
      name: `svc-${this.containers.size + 1}`,
      state: "running",
      labels: { [NEARZERO_LABELS.service]: serviceId, ...extra },
      mounts,
    });
    for (const mount of mounts) if (!this.volumes.has(mount.name)) this.volumes.set(mount.name, {});
    return id;
  }

  #send(message: RunnerMessage): void {
    const link = this.#link;
    if (!link) return;
    queueMicrotask(() => link.message(JSON.stringify(message)));
  }

  #receive(frame: string): void {
    const message = parseControlMessage(frame) as ControlMessage | null;
    if (message?.type !== "command") return;
    this.#send({ type: "ack", commandId: message.commandId });
    void this.#run(message);
  }

  async #run(message: Extract<ControlMessage, { type: "command" }>): Promise<void> {
    const params = (message.params ?? {}) as Record<string, unknown>;
    this.commands.push({ kind: message.kind, params });
    let offset = 0;
    const streamId = message.streamId;
    const write = (text: string) => {
      if (!streamId) return;
      const bytes = new TextEncoder().encode(text);
      this.#send({ type: "stream.data", streamId, offset, data: encodeChunk(bytes) });
      offset += bytes.length;
    };
    const finish = (ok: boolean, data: unknown, error?: { code: string; message: string }) => {
      if (streamId) {
        this.#send({
          type: "stream.end",
          streamId,
          offset,
          ...(error ? { error: error as never } : {}),
        });
      }
      this.#send({
        type: "result",
        commandId: message.commandId,
        ok,
        ...(ok ? { data } : { error: error as never }),
      });
    };
    try {
      if (message.resumeOnly) {
        // Followed again, never started: what goes on here from before is all there is.
        const run = [...this.going].find(
          ([runId]) => workIds(workKey(runId)).commandId === message.commandId,
        );
        if (!run) throw Object.assign(new Error("It isn't running here."), { code: "not_found" });
        finish(true, run[1]);
        return;
      }
      finish(true, await this.#handle(message.kind, params, write));
    } catch (error) {
      finish(false, null, {
        code: (error as { code?: string }).code ?? "failed",
        message: (error as Error).message,
      });
    }
  }

  /** A backup helper container of this run, mounting the volume; returns its id. */
  #addHelper(runId: string, volume: string): string {
    const id = `helper-${runId.slice(0, 8)}-${this.containers.size}`;
    this.containers.set(id, {
      id,
      name: `nearzero-backup-${runId.slice(0, 8)}`,
      state: "running",
      labels: { [NEARZERO_LABELS.managed]: "true", [BACKUP_HELPER_LABEL]: runId },
      mounts: [{ name: volume, destination: "/data" }],
    });
    return id;
  }

  /** Puts a helper of this run on the volume, as a run the control plane resumes finds it. */
  addHelper(runId: string, volume: string): string {
    return this.#addHelper(runId, volume);
  }

  #users(volume: string): VolumeUserContainer[] {
    return [...this.containers.values()]
      .filter((container) => container.mounts.some((mount) => mount.name === volume))
      .map((container) => ({ ...container }));
  }

  async #handle(kind: string, params: Record<string, unknown>, write: (text: string) => void) {
    const destination = (params.destination ?? {}) as Record<string, string | undefined>;
    if (this.old && (kind === "backup.host-key" || isNewStorage(destination.provider))) {
      throw Object.assign(new Error("Invalid input"), {
        code: kind === "backup.host-key" ? "unsupported" : "invalid",
      });
    }
    // The real runner reads every command through these, and refuses what they don't take.
    const read = backupCommandSchemas[kind as BackupCommandKind]?.safeParse(params);
    if (read && !read.success) {
      throw Object.assign(new Error(JSON.stringify(read.error.issues)), { code: "invalid" });
    }
    const root = destination.bucket ?? destination.container ?? destination.folder ?? "";
    switch (kind) {
      case "container.list": {
        const labels = (params.labels as string[]) ?? [];
        return [...this.containers.values()]
          .filter((container) =>
            labels.every((filter) => {
              const [key, value] = filter.split("=");
              return container.labels[key as string] === value;
            }),
          )
          .map((container, index) => ({
            id: container.id,
            name: container.name,
            image: "db",
            state: container.state,
            status: container.state === "running" ? "Up" : "Exited",
            labels: container.labels,
            // In the order they were made, as Docker says it.
            createdAt: index + 1,
          }));
      }
      // What deploying a database asks for (a restore into a new one, spec 53.4).
      case "image.pull":
        return { image: params.image, exposedPorts: [] };
      case "volume.create":
        this.volumes.set(String(params.name), (params.labels as Record<string, string>) ?? {});
        return {};
      case "container.create": {
        const mounts = (params.mounts as { source: string; target: string }[]) ?? [];
        const labels = { ...(params.labels as Record<string, string>) };
        const id = this.addContainer(
          labels[NEARZERO_LABELS.service] as string,
          mounts.map((mount) => ({ name: mount.source, destination: mount.target })),
          labels,
        );
        const container = this.containers.get(id);
        if (container) container.state = "created";
        return { id };
      }
      case "container.start": {
        const container = this.containers.get(String(params.id));
        if (container) container.state = this.crash === null ? "running" : "exited";
        return {};
      }
      case "container.remove":
        this.containers.delete(String(params.id));
        return {};
      case "container.inspect": {
        const container = this.containers.get(String(params.id));
        if (!container) return null;
        const running = container.state === "running";
        return {
          id: container.id,
          name: container.name,
          image: "db",
          state: container.state,
          running,
          exitCode: running ? 0 : 1,
          startedAt: "2026-01-01T00:00:00Z",
          finishedAt: null,
          oomKilled: false,
          restartCount: 0,
          health: null,
          labels: container.labels,
          tty: false,
          networks: [],
        };
      }
      case "container.logs":
        write(this.crash ?? "");
        return {};
      case "container.exec-capture":
        return { exitCode: 0, output: "1\n" };
      case "backup.test":
        if (this.testFails) throw new Error("The store refused the listing (rclone exit code 1).");
        return { entries: this.bucket(root).size };
      case "backup.host-key": {
        if (this.hostKeyFails) throw new Error(this.hostKeyFails);
        const [type, key] = this.hostKey.split(" ");
        return { type, key };
      }
      case "backup.files": {
        const prefix = String(params.prefix);
        return {
          files: [...this.bucket(root)]
            .filter(([key]) => key.startsWith(prefix))
            .map(([key, file]) => ({ key, size: file.size, modifiedAt: file.modifiedAt })),
        };
      }
      case "backup.prune": {
        if (this.pruneFails) throw new Error(this.pruneFails);
        for (const key of params.keys as string[]) this.bucket(root).delete(key);
        return { deleted: params.keys };
      }
      case "backup.database":
      case "backup.volume": {
        write("→ Dumping\n");
        // While it archives, a volume backup's helper container mounts the volume, as the
        // runner's does (C1-11).
        const helper =
          kind === "backup.volume"
            ? this.#addHelper(String(params.runId), String(params.volume))
            : null;
        try {
          if (this.#gate) await this.#gate;
        } finally {
          if (helper) this.containers.delete(helper);
        }
        if (this.dumpFails) {
          write(`✗ ${this.dumpFails}\n`);
          throw new Error(this.dumpFails);
        }
        if (this.emptyDump) {
          throw new Error(
            "The backup produced an empty file, so nothing was uploaded. The run failed.",
          );
        }
        const source =
          kind === "backup.volume"
            ? (this.volumeData.get(String(params.volume)) ?? "")
            : (this.data.get(String(params.container)) ?? "");
        const key = String(params.key);
        this.#clock++;
        this.bucket(root).set(key, {
          size: source.length + 10,
          modifiedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, this.#clock)).toISOString(),
          content: source,
        });
        // A secret printed by a tool must never reach the log.
        for (const name of ["secretAccessKey", "accountKey", "password", "privateKey"]) {
          if (destination[name]) write(`✓ Uploaded with key ${destination[name]}\n`);
        }
        return { key, bytes: source.length + 10, stopped: params.stop ?? [] };
      }
      case "restore.test-database":
      case "restore.test-volume": {
        if (this.old) throw Object.assign(new Error("Unknown command."), { code: "unsupported" });
        write(`→ Testing with password ${params.password ?? "none"}\n`);
        if (this.#testGate) await this.#testGate;
        if (this.testAnswer) return this.testAnswer;
        const file = this.bucket(root).get(String(params.key));
        if (!file) return { result: "not-tested", reason: "The backup file was deleted." };
        return { result: "passed", bytes: file.size, unpackedBytes: 48 * 1024 * 1024, items: 12 };
      }
      case "restore.new-database":
      case "restore.database":
      case "restore.volume": {
        if (this.old && kind === "restore.new-database")
          throw Object.assign(new Error("Unknown command."), { code: "unsupported" });
        write("→ Restoring\n");
        if (this.#gate) await this.#gate;
        const file = this.bucket(root).get(String(params.key));
        if (!file)
          throw Object.assign(new Error("The backup file isn't in the bucket."), {
            code: "failed",
          });
        if (kind === "restore.volume") {
          const allowed = new Set(params.allowedContainers as string[]);
          const others = this.#users(String(params.volume)).filter((user) => !allowed.has(user.id));
          if (others.length && others.every((user) => user.labels[BACKUP_HELPER_LABEL]))
            throw new Error(
              "Another backup or restore of this volume is still running on the server, so nothing was overwritten. Restore again once it has finished.",
            );
          if (others.length)
            throw new Error(
              "Another service also uses this volume, so Nearzero won't overwrite it.",
            );
          this.volumeData.set(String(params.volume), file.content);
        } else {
          this.data.set(String(params.container), file.content);
        }
        return { bytes: file.size };
      }
      case "backup.volumes": {
        const containers = new Map<string, VolumeUserContainer>();
        for (const labels of params.containerLabels as string[][]) {
          for (const container of this.containers.values()) {
            const match = labels.every((filter) => {
              const [key, value] = filter.split("=");
              return container.labels[key as string] === value;
            });
            if (match) containers.set(container.id, { ...container });
          }
        }
        const volumes: { name: string; labels: Record<string, string> }[] = [];
        for (const labels of params.volumeLabels as string[][]) {
          for (const [name, volumeLabels] of this.volumes) {
            const match = labels.every((filter) => {
              const [key, value] = filter.split("=");
              return volumeLabels[key as string] === value;
            });
            if (match) volumes.push({ name, labels: volumeLabels });
          }
        }
        const users: Record<string, VolumeUserContainer[]> = {};
        const missing: string[] = [];
        for (const name of params.volumes as string[]) {
          if (!this.volumes.has(name)) missing.push(name);
          users[name] = this.#users(name);
        }
        return { containers: [...containers.values()], volumes, users, missing };
      }
      default:
        return {};
    }
  }
}
