import { compareVersions, VERSION } from "@nearzero/shared";
import { $ } from "bun";
import { HOST, inHost, loadInto, mustInHost } from "../install/host.ts";

/** Where Nearzero is published: the releases people have on their servers come from here. */
const REPOSITORY = "https://github.com/nearzerohq/nearzero";
/** The official image, which the installer of this source moves a server to. */
export const OFFICIAL_IMAGE = "ghcr.io/nearzerohq/nearzero";

/** The newest public release before this source's version, from the repository's tags. */
export async function lastPublicRelease(): Promise<string> {
  const chosen = process.env.NZ1_E2E_UPGRADE_FROM;
  if (chosen) return chosen;
  const tags = await $`git ls-remote --tags --refs ${REPOSITORY}`.text();
  const older = [...tags.matchAll(/refs\/tags\/v(\d+\.\d+\.\d+)$/gm)]
    .map((match) => match[1] as string)
    .filter((version) => (compareVersions(version, VERSION) ?? 0) < 0)
    .sort((a, b) => compareVersions(a, b) ?? 0);
  const last = older.at(-1);
  if (!last) throw new Error(`No public release before ${VERSION} was found at ${REPOSITORY}.`);
  return last;
}

/** Downloads a release's own installer into the host, checked against its published checksum. */
export async function downloadInstaller(version: string): Promise<string> {
  const folder = `/root/nz1/v${version}`;
  const base = `${REPOSITORY}/releases/download/v${version}`;
  await mustInHost(
    `mkdir -p ${folder} && cd ${folder} && curl -fsSLO --retry 3 ${base}/install.sh && curl -fsSLO --retry 3 ${base}/install.sh.sha256 && sha256sum -c install.sh.sha256`,
  );
  return `${folder}/install.sh`;
}

/**
 * Puts this source's image on the host under its official name, and keeps the host from the
 * registry until `reachRegistry`: this version isn't published yet, or is published from other
 * code, and the installer then uses the copy the server has (spec 03, C2-17). So the installer
 * runs exactly as it is, with no setting that names another image.
 */
export async function offerThisSource(localImage: string): Promise<void> {
  await loadInto(HOST, localImage);
  await mustInHost(`docker tag ${localImage} ${OFFICIAL_IMAGE}:${VERSION}`);
  await mustInHost("echo '127.0.0.1 ghcr.io # nz1-e2e' >> /etc/hosts");
}

/** /etc/hosts is a mount in a container, so its line goes by rewriting the file in place. */
export async function reachRegistry(): Promise<void> {
  await mustInHost("grep -v 'nz1-e2e' /etc/hosts > /tmp/hosts; cat /tmp/hosts > /etc/hosts");
}

/** The version that answers on the host, or "" while nothing does. */
export async function versionServed(): Promise<string> {
  const reply = await inHost("curl -fsS -m 5 http://127.0.0.1:4321/api/v1/health");
  if (reply.code !== 0) return "";
  return (JSON.parse(reply.out) as { version: string }).version;
}
