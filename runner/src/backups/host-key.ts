import {
  createDiffieHellmanGroup,
  createECDH,
  generateKeyPairSync,
  randomBytes,
} from "node:crypto";
import { connect, type Socket } from "node:net";
import { HOST_KEY_TYPES, type HostKeyAnswer } from "@nearzero/shared";

/**
 * Reads the key an SSH server names itself with (spec 59.4), so a person can check it before
 * anything is sent there. The connection goes as far as the key exchange, where the server sends
 * its key, and ends: nobody signs in, and no user name or password is part of it. Whether the
 * server also holds the key's other half is checked by every later connection, which goes only to
 * a server that proves the key saved here.
 */

/** In the order they are asked for: a server answers with the first one it has. */
const HOST_KEYS = [
  "ssh-ed25519",
  "ecdsa-sha2-nistp256",
  "ecdsa-sha2-nistp384",
  "ecdsa-sha2-nistp521",
  "rsa-sha2-512",
  "rsa-sha2-256",
];
const CIPHERS = [
  "aes128-ctr",
  "aes192-ctr",
  "aes256-ctr",
  "aes128-gcm@openssh.com",
  "aes256-gcm@openssh.com",
  "chacha20-poly1305@openssh.com",
  "aes128-cbc",
  "aes256-cbc",
];
const MACS = [
  "hmac-sha2-256-etm@openssh.com",
  "hmac-sha2-512-etm@openssh.com",
  "hmac-sha2-256",
  "hmac-sha2-512",
  "hmac-sha1",
];

const DISCONNECT = 1;
const KEXINIT = 20;
const KEX_FIRST = 30;
const KEX_REPLY = 31;

const PACKET_MAX = 256 * 1024;
/** Lines a server may send before its own "SSH-2.0-…" line. */
const GREETING_MAX = 16 * 1024;

export class HostKeyError extends Error {}

function u32(value: number): Buffer {
  const out = Buffer.alloc(4);
  out.writeUInt32BE(value >>> 0);
  return out;
}

function text(value: Buffer | string): Buffer {
  const bytes = typeof value === "string" ? Buffer.from(value, "latin1") : value;
  return Buffer.concat([u32(bytes.length), bytes]);
}

function mpint(value: Buffer): Buffer {
  let at = 0;
  while (at < value.length - 1 && value[at] === 0) at++;
  const bytes = value.subarray(at);
  return text((bytes[0] ?? 0) & 0x80 ? Buffer.concat([Buffer.from([0]), bytes]) : bytes);
}

function readText(from: Buffer, at: number): { value: Buffer; next: number } {
  if (at + 4 > from.length) throw new HostKeyError("The server's answer was cut short.");
  const length = from.readUInt32BE(at);
  if (length > from.length - at - 4) throw new HostKeyError("The server's answer was cut short.");
  return { value: from.subarray(at + 4, at + 4 + length), next: at + 4 + length };
}

/** A message in an SSH packet, before anything is encrypted: blocks of 8 bytes. */
function packet(payload: Buffer): Buffer {
  let padding = 8 - ((payload.length + 5) % 8);
  if (padding < 4) padding += 8;
  return Buffer.concat([
    u32(payload.length + padding + 1),
    Buffer.from([padding]),
    payload,
    randomBytes(padding),
  ]);
}

/** The first message of each key exchange: this side's public half. */
const EXCHANGES: Record<string, () => Buffer> = {
  "curve25519-sha256": x25519,
  "curve25519-sha256@libssh.org": x25519,
  "ecdh-sha2-nistp256": () => nist("prime256v1"),
  "ecdh-sha2-nistp384": () => nist("secp384r1"),
  "ecdh-sha2-nistp521": () => nist("secp521r1"),
  "diffie-hellman-group14-sha256": () => group("modp14"),
  "diffie-hellman-group16-sha512": () => group("modp16"),
  "diffie-hellman-group14-sha1": () => group("modp14"),
};

function x25519(): Buffer {
  const { publicKey } = generateKeyPairSync("x25519");
  const { x = "" } = publicKey.export({ format: "jwk" });
  return text(Buffer.from(x, "base64url"));
}

function nist(curve: string): Buffer {
  return text(createECDH(curve).generateKeys());
}

function group(name: string): Buffer {
  return mpint(createDiffieHellmanGroup(name).generateKeys());
}

function ourOffer(): Buffer {
  const names = (values: readonly string[]) => text(values.join(","));
  return Buffer.concat([
    Buffer.from([KEXINIT]),
    randomBytes(16),
    names(Object.keys(EXCHANGES)),
    names(HOST_KEYS),
    names(CIPHERS),
    names(CIPHERS),
    names(MACS),
    names(MACS),
    names(["none", "zlib@openssh.com"]),
    names(["none", "zlib@openssh.com"]),
    names([]),
    names([]),
    Buffer.from([0]),
    u32(0),
  ]);
}

/** The lists of a server's offer that matter here: key exchanges and host keys. */
function theirOffer(payload: Buffer): { exchanges: string[]; hostKeys: string[] } {
  const exchanges = readText(payload, 17);
  const hostKeys = readText(payload, exchanges.next);
  const names = (value: Buffer) => value.toString("latin1").split(",");
  return { exchanges: names(exchanges.value), hostKeys: names(hostKeys.value) };
}

/** Reads the server's lines and packets as they come in. */
class Incoming {
  #buffer: Buffer = Buffer.alloc(0);
  readonly #chunks: AsyncIterator<Buffer>;

  constructor(socket: Socket) {
    this.#chunks = (socket as AsyncIterable<Buffer>)[Symbol.asyncIterator]();
  }

  async #more(): Promise<void> {
    const next = await this.#chunks.next();
    if (next.done)
      throw new HostKeyError(
        "The server closed the connection before it answered. Check the address and port.",
      );
    this.#buffer = Buffer.concat([this.#buffer, next.value]);
  }

  /** The server's "SSH-2.0-…" line, after any lines it says before it. */
  async greeting(): Promise<string> {
    let read = 0;
    for (;;) {
      const end = this.#buffer.indexOf(0x0a);
      if (end < 0) {
        if (read + this.#buffer.length > GREETING_MAX) throw notSsh();
        await this.#more();
        continue;
      }
      const line = this.#buffer.subarray(0, end).toString("latin1").replace(/\r$/, "");
      this.#buffer = this.#buffer.subarray(end + 1);
      read += end + 1;
      if (line.startsWith("SSH-")) return line;
      if (read > GREETING_MAX || line.startsWith("HTTP/")) throw notSsh();
    }
  }

  async message(): Promise<Buffer> {
    while (this.#buffer.length < 5) await this.#more();
    const length = this.#buffer.readUInt32BE(0);
    if (length < 2 || length > PACKET_MAX) throw notSsh();
    while (this.#buffer.length < length + 4) await this.#more();
    const padding = this.#buffer[4] ?? 0;
    const payload = Buffer.from(this.#buffer.subarray(5, 4 + length - padding));
    this.#buffer = this.#buffer.subarray(length + 4);
    if (payload.length === 0) throw notSsh();
    return payload;
  }

  /** The next message of this kind; a goodbye from the server is said in its own words. */
  async expect(kind: number): Promise<Buffer> {
    for (let seen = 0; seen < 32; seen++) {
      const payload = await this.message();
      if (payload[0] === kind) return payload;
      if (payload[0] === DISCONNECT) {
        const said = readText(payload, 5)
          .value.toString("utf8")
          .replace(/[^\x20-\x7e]/g, " ")
          .trim()
          .slice(0, 200);
        throw new HostKeyError(
          `The server ended the connection${said ? `: ${said}` : ""}. Try again in a moment.`,
        );
      }
    }
    throw notSsh();
  }
}

function notSsh(): HostKeyError {
  return new HostKeyError("That address answers, but not with SFTP. Check the address and port.");
}

async function exchange(socket: Socket): Promise<HostKeyAnswer> {
  socket.write("SSH-2.0-Nearzero\r\n");
  const incoming = new Incoming(socket);
  const greeting = await incoming.greeting();
  if (!/^SSH-(?:2\.0|1\.99)-/.test(greeting)) {
    throw new HostKeyError("The server speaks an old version of SSH that isn't safe to use.");
  }
  socket.write(packet(ourOffer()));
  const offer = theirOffer(await incoming.expect(KEXINIT));
  const chosen = Object.keys(EXCHANGES).find((name) => offer.exchanges.includes(name));
  if (!HOST_KEYS.some((name) => offer.hostKeys.includes(name))) {
    throw new HostKeyError(
      "The server only has keys of an old kind that isn't safe to use. Give it an ED25519 key (ssh-keygen -A), then try again.",
    );
  }
  if (!chosen) {
    throw new HostKeyError("The server only offers old key exchanges that aren't safe to use.");
  }
  const first = EXCHANGES[chosen] as () => Buffer;
  socket.write(packet(Buffer.concat([Buffer.from([KEX_FIRST]), first()])));
  const { value: blob } = readText(await incoming.expect(KEX_REPLY), 1);
  const type = readText(blob, 0).value.toString("latin1");
  if (!(type in HOST_KEY_TYPES)) {
    throw new HostKeyError("The server's key is of a kind Nearzero can't check.");
  }
  return { type, key: blob.toString("base64") };
}

const NETWORK_WORDS: Record<string, string> = {
  ECONNREFUSED: "The server refused the connection. Check the address and port.",
  ENOTFOUND: "Nothing answers to that name. Check the address.",
  EAI_AGAIN: "Nothing answers to that name. Check the address.",
  EHOSTUNREACH: "The server can't be reached from here.",
  ENETUNREACH: "The server can't be reached from here.",
  ECONNRESET: "The server closed the connection before it answered. Check the address and port.",
};

export async function readHostKey(
  host: string,
  port: number,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<HostKeyAnswer> {
  const socket = connect({ host, port });
  let ended: HostKeyError | null = null;
  const stop = (reason: string) => {
    ended ??= new HostKeyError(reason);
    socket.destroy(ended);
  };
  const timer = setTimeout(
    () =>
      stop(
        "The server didn't answer in time. Check the address and port, and that a firewall lets this server in.",
      ),
    timeoutMs,
  );
  const onAbort = () => stop("The check was stopped.");
  signal?.addEventListener("abort", onAbort, { once: true });
  if (signal?.aborted) onAbort();
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once("connect", resolve);
      socket.once("error", reject);
    });
    // An error later on ends the reading below, which is where it is told.
    socket.on("error", () => {});
    return await exchange(socket);
  } catch (error) {
    if (ended) throw ended;
    if (error instanceof HostKeyError) throw error;
    const code = (error as { code?: string }).code ?? "";
    throw new HostKeyError(
      NETWORK_WORDS[code] ?? "The server couldn't be reached. Check the address and port.",
    );
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
    socket.destroy();
  }
}
