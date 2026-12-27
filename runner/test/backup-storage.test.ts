import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AzureDestination,
  backupCommandSchemas,
  DESTINATION_MESSAGES,
  destinationSecrets,
  type RunnerDestination,
  type S3Destination,
  type SftpDestination,
} from "@nearzero/shared";
import { dumpStep, rcloneCopyStep } from "../src/backups/database-steps.ts";
import { HostKeyError, readHostKey } from "../src/backups/host-key.ts";
import {
  deleteStep,
  destinationFiles,
  downloadStep,
  listStep,
  obscured,
  rcloneConfig,
  remote,
  renameStep,
  streamedKey,
  testSteps,
  uploadStep,
} from "../src/backups/rclone.ts";
import { storeReason } from "../src/backups/store-errors.ts";

/**
 * The kinds of storage a backup goes to (spec 59): what rclone is told for each, that no secret is
 * ever on a command line, how an SSH server's own key is read, and what a refusal says.
 */

const HOST_KEY = `ssh-ed25519 ${Buffer.concat([
  Buffer.from([0, 0, 0, 11]),
  Buffer.from("ssh-ed25519"),
  Buffer.from([0, 0, 0, 32]),
  Buffer.alloc(32, 7),
]).toString("base64")}`;
const PEM = `-----BEGIN OPENSSH PRIVATE KEY-----
b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAAB
c2Vjb25kLWxpbmUtb2YtdGhlLWtleQ==
-----END OPENSSH PRIVATE KEY-----`;

const s3 = (provider: S3Destination["provider"], endpoint: string): S3Destination => ({
  provider,
  endpoint,
  bucket: "acme-backups",
  region: "auto",
  accessKeyId: "ACCESS-KEY",
  secretAccessKey: "SECRET-KEY",
});
const azure: AzureDestination = {
  provider: "azure-blob",
  account: "acmebackups",
  container: "nightly",
  accountKey: "QUNDT1VOVC1LRVktUEFERElORw==",
};
const sftp = (extra: Partial<SftpDestination> = {}): SftpDestination => ({
  provider: "sftp",
  host: "backup.example.com",
  port: 22,
  user: "nearzero",
  folder: "/srv/backups",
  password: "p4ss word",
  privateKey: null,
  hostKey: HOST_KEY,
  ...extra,
});

/** The settings file as names and values. */
function settings(destination: RunnerDestination): Record<string, string> {
  const [head, ...lines] = rcloneConfig(destination).trimEnd().split("\n");
  expect(head).toBe("[nearzero]");
  return Object.fromEntries(
    lines.map((line) => {
      const at = line.indexOf(" = ");
      return [line.slice(0, at), line.slice(at + 3)];
    }),
  );
}

describe("what rclone is told (spec 59.3, 59.4)", () => {
  test("the stores that speak S3, each by the name rclone knows it by", () => {
    expect(settings(s3("google-cloud", "https://storage.googleapis.com"))).toEqual({
      type: "s3",
      provider: "GCS",
      env_auth: "false",
      access_key_id: "ACCESS-KEY",
      secret_access_key: "SECRET-KEY",
      endpoint: "https://storage.googleapis.com",
      region: "auto",
      no_check_bucket: "true",
    });
    const b2 = settings(s3("backblaze-b2", "https://s3.us-west-004.backblazeb2.com"));
    expect([b2.provider, b2.acl]).toEqual(["Other", undefined]);
    const hetzner = settings(s3("hetzner", "https://fsn1.your-objectstorage.com"));
    expect([hetzner.provider, hetzner.acl]).toEqual(["Other", "private"]);
    expect(settings(s3("aws", "https://s3.us-east-1.amazonaws.com")).acl).toBe("private");
  });

  test("Azure Blob Storage: account, key and parts big enough for large dumps", () => {
    expect(settings(azure)).toEqual({
      type: "azureblob",
      account: "acmebackups",
      key: azure.accountKey,
      chunk_size: "32M",
      upload_concurrency: "2",
      no_check_container: "true",
    });
    expect(remote(azure, "app/daily/x.sql.gz")).toBe("nearzero:nightly/app/daily/x.sql.gz");
  });

  test("SFTP: the server's saved key is always checked, and no shell is asked for", () => {
    const told = settings(sftp());
    expect(told).toMatchObject({
      type: "sftp",
      host: "backup.example.com",
      port: "22",
      user: "nearzero",
      known_hosts_file: "/nearzero/known_hosts",
      host_key_algorithms: "ssh-ed25519",
      shell_type: "none",
      disable_hashcheck: "true",
    });
    expect(told.pass).not.toContain("p4ss");
    expect(told.key_pem).toBeUndefined();
    const files = destinationFiles(sftp({ port: 2222 }));
    expect(files.map((file) => file.name)).toEqual(["rclone.conf", "known_hosts"]);
    expect(files[1]?.content).toBe(`[backup.example.com]:2222 ${HOST_KEY}\n`);
    expect(remote(sftp(), "app/x.sql.gz")).toBe("nearzero:/srv/backups/app/x.sql.gz");
  });

  test("an IPv6 server, and an RSA key that may not be proved with SHA-1", () => {
    const destination = sftp({
      host: "2001:db8::7",
      hostKey: HOST_KEY.replace("ssh-ed25519", "ssh-rsa"),
    });
    expect(settings(destination)).toMatchObject({
      host: "[2001:db8::7]",
      host_key_algorithms: "rsa-sha2-512 rsa-sha2-256",
    });
    expect(destinationFiles(destination)[1]?.content).toStartWith("[2001:db8::7]:22 ssh-rsa ");
  });

  test("a private key is one line, its line breaks written out", () => {
    const told = settings(sftp({ password: null, privateKey: `${PEM}\n` }));
    expect(told.pass).toBeUndefined();
    expect(told.key_pem?.replaceAll("\\n", "\n")).toBe(`${PEM}\n`);
  });

  test("a password is written the way rclone reads it back", () => {
    // From rclone's own tests of the same thing (fs/config/obscure/obscure_test.go).
    expect(obscured("potato", Buffer.from("aaaaaaaaaaaaaaaa"))).toBe(
      "YWFhYWFhYWFhYWFhYWFhYXMaGgIlEQ",
    );
    expect(obscured("potato", Buffer.from("bbbbbbbbbbbbbbbb"))).toBe(
      "YmJiYmJiYmJiYmJiYmJiYp3gcEWbAw",
    );
    expect(obscured("potato")).not.toBe(obscured("potato"));
  });
});

describe("secrets stay in the settings file", () => {
  const all: RunnerDestination[] = [
    s3("backblaze-b2", "https://s3.us-west-004.backblazeb2.com"),
    azure,
    sftp(),
    sftp({ password: null, privateKey: PEM }),
  ];
  test("no step says one on its command line or in its environment", () => {
    for (const destination of all) {
      const target = {
        kind: "postgres" as const,
        image: "db",
        network: "n",
        host: "db",
        port: 5432,
        database: "shop",
        user: "postgres",
        password: "db-pass",
        rootPassword: null,
      };
      const steps = [
        ...testSteps("tools", destination, 10),
        uploadStep("tools", destination, "scratch", "x.gz", "app/x.gz"),
        downloadStep("tools", destination, "scratch", "app/x.gz", "x.gz"),
        listStep("tools", destination, "app/"),
        deleteStep("tools", destination, "app/x.gz"),
        renameStep("tools", destination, "app/x.gz.partial", "app/x.gz"),
        rcloneCopyStep("tools"),
        dumpStep(target, destination, "app/x.gz"),
      ];
      for (const step of steps) {
        const { files: _files, ...shown } = step;
        const text = JSON.stringify(shown);
        for (const secret of destinationSecrets(destination)) expect(text).not.toContain(secret);
      }
      const dump = dumpStep(target, destination, "app/x.gz");
      const names = dump.files?.map((file) => file.name) ?? [];
      expect(names).toContain("rclone.conf");
      expect(names.includes("known_hosts")).toBe(destination.provider === "sftp");
      const script = dump.files?.find((file) => file.name === "steps.sh")?.content ?? "";
      for (const secret of destinationSecrets(destination)) expect(script).not.toContain(secret);
      // Only S3 is told on the command line how to cut a stream into parts.
      expect(script.includes("--s3-chunk-size")).toBe("bucket" in destination);
    }
  });

  test("a private key is cut out of the log whole and line by line", () => {
    const secrets = destinationSecrets(sftp({ password: null, privateKey: PEM }));
    expect(secrets).toContain(PEM);
    expect(secrets).toContain("b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAAB");
    expect(secrets.some((secret) => secret.startsWith("-----BEGIN") && secret !== PEM)).toBe(false);
  });
});

describe("a test, and a file that isn't whole yet", () => {
  test("a bucket or container is listed; a server's folder is made, written to and cleared", () => {
    expect(testSteps("tools", azure, 10).map((step) => step.argv[1])).toEqual(["lsf"]);
    const steps = testSteps("tools", sftp(), 10, [
      { host: "backup.example.com", address: "203.0.113.7" },
    ]);
    expect(steps.map((step) => step.argv[1])).toEqual(["mkdir", "copyto", "deletefile"]);
    expect(steps[0]?.argv).toContain("nearzero:/srv/backups");
    const written = steps[1]?.argv[3];
    expect(written).toMatch(/^nearzero:\/srv\/backups\/\.nearzero-test-[0-9a-f]{12}$/);
    expect(steps[2]?.argv[2]).toBe(written as string);
    for (const step of steps) {
      expect(step.extraHosts).toEqual(["backup.example.com:203.0.113.7"]);
      expect(step.timeoutMs).toBe(10_000);
    }
  });

  test("a dump has a name of its own on an SFTP server until it is whole", () => {
    expect(streamedKey(sftp(), "app/x.sql.gz")).toBe("app/x.sql.gz.partial");
    expect(streamedKey(azure, "app/x.sql.gz")).toBe("app/x.sql.gz");
    expect(
      renameStep("tools", sftp(), "app/x.sql.gz.partial", "app/x.sql.gz").argv.slice(0, 4),
    ).toEqual([
      "rclone",
      "moveto",
      "nearzero:/srv/backups/app/x.sql.gz.partial",
      "nearzero:/srv/backups/app/x.sql.gz",
    ]);
  });

  test("the runner takes each kind, and nothing with a line break or a way out of its folder", () => {
    const read = (destination: unknown) =>
      backupCommandSchemas["backup.test"].safeParse({ destination }).success;
    expect([azure, sftp(), sftp({ password: null, privateKey: PEM })].map(read)).toEqual([
      true,
      true,
      true,
    ]);
    expect(
      [
        sftp({ password: null }),
        sftp({ host: "a.example.com\nshell_type = unix" }),
        sftp({ user: "a b" }),
        sftp({ user: "`id`" }),
        sftp({ folder: "/srv/../etc" }),
        sftp({ folder: "/" }),
        sftp({ hostKey: "" }),
        sftp({ hostKey: `${HOST_KEY}\n* ssh-rsa AAAA` }),
        { ...azure, account: "Acme/../x" },
        { ...azure, provider: "ftp" },
      ].map(read),
    ).toEqual(Array(10).fill(false));
  });
});

describe("why a store refused, in plain words (spec 59.6)", () => {
  const b2 = s3("backblaze-b2", "https://s3.us-west-004.backblazeb2.com");
  const cases: [RunnerDestination, string, string][] = [
    [b2, "ERROR : error listing: directory not found", "The store has no bucket acme-backups."],
    [
      b2,
      "operation error S3: ListObjectsV2, https response error StatusCode: 403, api error InvalidAccessKeyId: x",
      "The store doesn't know this access key ID.",
    ],
    [
      b2,
      "api error SignatureDoesNotMatch: x, StatusCode: 403",
      "The secret access key doesn't match the access key ID.",
    ],
    [b2, "api error AccessDenied: Access Denied", "This key may not list the bucket acme-backups."],
    [
      b2,
      "dial tcp: lookup s3.us-west-004.backblazeb2.com on 127.0.0.11:53: no such host",
      "Nothing answers to the name s3.us-west-004.backblazeb2.com. Check the address.",
    ],
    [
      azure,
      "RESPONSE 404: 404 The specified container does not exist. ERROR CODE: ContainerNotFound",
      "The account has no container nightly.",
    ],
    [
      azure,
      "RESPONSE 403: ERROR CODE: AuthenticationFailed",
      "The account key isn't right for this storage account.",
    ],
    [
      sftp(),
      'Failed to create file system for "nearzero:": NewFs: couldn\'t connect SSH: ssh: handshake failed: knownhosts: key mismatch',
      DESTINATION_MESSAGES.hostKeyChanged,
    ],
    [
      sftp(),
      "ssh: handshake failed: ssh: no common algorithm for host key; client offered: [ssh-ed25519], server offered: [ssh-rsa]",
      DESTINATION_MESSAGES.hostKeyChanged,
    ],
    [
      sftp(),
      "ssh: handshake failed: ssh: unable to authenticate, attempted methods [none password], no supported methods remain",
      "The server refused this user name and password.",
    ],
    [
      sftp({ password: null, privateKey: PEM }),
      "ssh: unable to authenticate, attempted methods [none publickey]",
      "The server refused this user name and private key. Check that its public key is on the server.",
    ],
    [
      sftp(),
      "mkdir failed: permission denied",
      "This user may not write to the folder /srv/backups.",
    ],
    [
      sftp(),
      "dial tcp 203.0.113.7:22: connect: connection refused",
      "backup.example.com refused the connection. Check the address and port.",
    ],
  ];
  test("the reasons a person can act on", () => {
    for (const [destination, said, words] of cases) {
      expect([said, storeReason(destination, said)]).toEqual([said, words]);
    }
  });

  test("anything else is quoted without its time, and nothing said is no reason", () => {
    expect(
      storeReason(azure, "2026/12/28 10:00:00 ERROR : something new went wrong\nplain line"),
    ).toBe("The answer was: something new went wrong");
    expect(storeReason(azure, "")).toBeNull();
  });
});

describe("reading an SSH server's own key (spec 59.4)", () => {
  const SSHD = "/usr/sbin/sshd";
  const KEYGEN = "/usr/bin/ssh-keygen";
  const real = existsSync(SSHD) && existsSync(KEYGEN);
  let folder = "";
  const closing: (() => unknown)[] = [];

  beforeAll(async () => {
    folder = await mkdtemp(join(tmpdir(), "nearzero-host-key-"));
  });
  afterAll(async () => {
    for (const close of closing) await close();
    await rm(folder, { recursive: true, force: true });
  });

  /** A TCP server that does what `talk` says with each connection; returns its port. */
  async function listen(talk: (socket: Socket) => void): Promise<number> {
    const sockets = new Set<Socket>();
    const server: Server = createServer((socket) => {
      sockets.add(socket);
      socket.on("error", () => {});
      talk(socket);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    closing.push(() => {
      for (const socket of sockets) socket.destroy();
      server.close();
    });
    return (server.address() as { port: number }).port;
  }

  const failure = (port: number, timeoutMs = 3000) =>
    readHostKey("127.0.0.1", port, timeoutMs).then(
      () => "read",
      (error: Error) => {
        expect(error).toBeInstanceOf(HostKeyError);
        return error.message;
      },
    );

  test.skipIf(!real)(
    "a real OpenSSH server's key of each type, as ssh-keygen wrote it",
    async () => {
      for (const [type, args] of [
        ["ed25519", []],
        ["ecdsa", []],
        ["rsa", ["-b", "2048"]],
      ] as const) {
        const file = join(folder, type);
        await Bun.spawn([KEYGEN, "-q", "-t", type, ...args, "-N", "", "-f", file]).exited;
        const port = await listen(() => {});
        // The port was free a moment ago: sshd takes one it is told, not one it picks.
        await closing.pop()?.();
        await writeFile(join(folder, "config"), "UsePAM no\nPidFile none\n");
        const server = Bun.spawn(
          [
            ...[SSHD, "-D", "-e", "-f", join(folder, "config"), "-h", file],
            ...["-p", String(port), "-o", "ListenAddress=127.0.0.1"],
          ],
          { stdout: "ignore", stderr: "ignore" },
        );
        try {
          let read: { type: string; key: string } | null = null;
          for (let attempt = 0; read === null && attempt < 50; attempt++) {
            read = await readHostKey("127.0.0.1", port, 3000).catch(() => null);
            if (!read) await Bun.sleep(100);
          }
          const [wroteType, wroteKey] = (await readFile(`${file}.pub`, "utf8")).split(" ");
          expect(read).toEqual({ type: wroteType as string, key: wroteKey as string });
        } finally {
          server.kill();
          await server.exited;
        }
      }
    },
    30_000,
  );

  test("an address without SSH, one that closes, and one that says nothing", async () => {
    expect(await failure(await listen((socket) => socket.write("HTTP/1.1 400 Bad\r\n\r\n")))).toBe(
      "That address answers, but not with SFTP. Check the address and port.",
    );
    expect(await failure(await listen((socket) => socket.end()))).toContain(
      "closed the connection",
    );
    expect(await failure(await listen(() => {}), 300)).toContain("didn't answer in time");
    const port = await listen(() => {});
    await closing.pop()?.();
    expect(await failure(port)).toContain("refused the connection");
  });

  test("a server that sends without end, or nonsense, is left at once", async () => {
    const endless = await listen((socket) => {
      const send = () => {
        while (!socket.destroyed && socket.write("x".repeat(4096))) {}
      };
      socket.on("drain", send);
      send();
    });
    expect(await failure(endless)).toContain("not with SFTP");
    const nonsense = await listen((socket) => {
      socket.write(Buffer.concat([Buffer.from("SSH-2.0-x\r\n"), Buffer.alloc(64, 0xff)]));
    });
    expect(await failure(nonsense)).toContain("not with SFTP");
    const short = await listen((socket) => {
      // A KEXINIT that ends before its lists.
      socket.write(
        Buffer.concat([
          Buffer.from("SSH-2.0-x\r\n"),
          Buffer.from([0, 0, 0, 12, 10, 20, ...Array(10).fill(0)]),
        ]),
      );
    });
    expect(await failure(short)).toContain("cut short");
  });

  test("stopping the command ends the reading", async () => {
    const port = await listen(() => {});
    const stop = new AbortController();
    const reading = readHostKey("127.0.0.1", port, 10_000, stop.signal);
    setTimeout(() => stop.abort(), 50);
    await expect(reading).rejects.toThrow("stopped");
  });
});
