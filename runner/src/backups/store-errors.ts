import { DESTINATION_MESSAGES, type RunnerDestination } from "@nearzero/shared";
import { placeOf } from "./rclone.ts";

/**
 * Why a store or a server refused, in words a person can act on (spec 59.6). rclone says it on its
 * standard error, in the store's own terms; the keys are cut out before it is read here.
 */

/** How much of what rclone said is looked at, from its end. */
export const REASON_BYTES = 8 * 1024;
const QUOTED_MAX = 240;

type Rule = [RegExp, (destination: RunnerDestination) => string];

const NETWORK: Rule[] = [
  [
    /no such host|name resolution|server misbehaving/i,
    (destination) => `Nothing answers to the name ${hostOf(destination)}. Check the address.`,
  ],
  [
    /connection refused/i,
    (destination) => `${hostOf(destination)} refused the connection. Check the address and port.`,
  ],
  [
    /network is unreachable|no route to host/i,
    (destination) => `${hostOf(destination)} can't be reached from this server.`,
  ],
  [
    /i\/o timeout|deadline exceeded|timed? ?out/i,
    (destination) =>
      `${hostOf(destination)} didn't answer in time. Check the address, and that a firewall lets this server in.`,
  ],
  [
    /x509|certificate/i,
    (destination) => `${hostOf(destination)} has no certificate this server trusts.`,
  ],
];

const S3: Rule[] = [
  [/InvalidAccessKeyId/, () => "The store doesn't know this access key ID."],
  [/SignatureDoesNotMatch/, () => "The secret access key doesn't match the access key ID."],
  [/NoSuchBucket|directory not found/i, (destination) => `The store has no ${bare(destination)}.`],
  [
    /PermanentRedirect|AuthorizationHeaderMalformed|MovedPermanently|IllegalLocation/,
    () => "The bucket is in another region. Check the region and the endpoint.",
  ],
  [
    /AccessDenied|Forbidden|StatusCode: 403/,
    (destination) => `This key may not list ${placeOf(destination)}.`,
  ],
];

const AZURE: Rule[] = [
  [
    /ContainerNotFound|directory not found/i,
    (destination) => `The account has no ${bare(destination)}.`,
  ],
  [/AuthenticationFailed/, () => "The account key isn't right for this storage account."],
  [
    /AuthorizationFailure|KeyBasedAuthenticationNotPermitted|PublicAccessNotPermitted/,
    () =>
      "The storage account refused the key. Check that it allows access by account key, and from this server's network.",
  ],
];

const SFTP: Rule[] = [
  [
    /knownhosts: key mismatch|key mismatch|no common algorithm for host key|key is unknown/i,
    () => DESTINATION_MESSAGES.hostKeyChanged,
  ],
  [
    /unable to authenticate|no supported methods remain/i,
    (destination) =>
      destination.provider === "sftp" && destination.privateKey !== null
        ? "The server refused this user name and private key. Check that its public key is on the server."
        : "The server refused this user name and password.",
  ],
  [
    /ssh: (?:this private key|no key found|parse error)|failed to parse private key/i,
    () => "The private key can't be read.",
  ],
  [
    /permission denied|SSH_FX_PERMISSION_DENIED/i,
    (destination) => `This user may not write to ${placeOf(destination)}.`,
  ],
  [/no space left|SSH_FX_FAILURE.*space|quota/i, () => "The server's disk is full."],
  [
    /subsystem request failed|EOF.*sftp|couldn't initialise SFTP/i,
    () => "The server lets this user in but offers no SFTP.",
  ],
  [
    /file does not exist|no such file/i,
    (destination) => `${capital(placeOf(destination))} can't be made on the server.`,
  ],
];

function hostOf(destination: RunnerDestination): string {
  if (destination.provider === "sftp") return destination.host;
  if (destination.provider === "azure-blob") return `${destination.account}.blob.core.windows.net`;
  try {
    return new URL(destination.endpoint).hostname;
  } catch {
    return "The store";
  }
}

/** "bucket acme-backups", after "no". */
function bare(destination: RunnerDestination): string {
  return placeOf(destination).replace(/^the /, "");
}

function capital(text: string): string {
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}`;
}

/** What rclone's last complaint says, without its time and level. */
function lastComplaint(text: string): string | null {
  const lines = text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => /(?:ERROR|CRITICAL|NOTICE|Failed)/.test(line));
  const last = lines.at(-1);
  if (!last) return null;
  const said = last
    .replace(/^\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}:\d{2}\s+/, "")
    .replace(/^(?:ERROR|CRITICAL|NOTICE)\s*:\s*/, "")
    .trim();
  if (said === "") return null;
  return said.length > QUOTED_MAX ? `${said.slice(0, QUOTED_MAX)}…` : said;
}

/** Why it failed: known reasons in our words, else what was said, else null. */
export function storeReason(destination: RunnerDestination, said: string): string | null {
  const rules =
    destination.provider === "sftp" ? SFTP : destination.provider === "azure-blob" ? AZURE : S3;
  for (const [pattern, words] of [...rules, ...NETWORK]) {
    if (pattern.test(said)) return words(destination);
  }
  const complaint = lastComplaint(said);
  return complaint === null ? null : `The answer was: ${complaint}`;
}
