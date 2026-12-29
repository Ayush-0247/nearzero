import { join } from "node:path";
import { BUILD_CACHE_FILE, readBuildCacheRecord, removeBuildCache } from "../builds/build-cache.ts";
import {
  forgetPulledImages,
  PULLED_IMAGES_FILE,
  readPulledImages,
} from "../builds/pulled-images.ts";
import type { DockerClient } from "../docker/client.ts";
import { isNearzeros } from "./ours.ts";

/**
 * The daily cleanup on a server that only lets Nearzero manage apps (spec 65.4). Docker's own
 * prune takes every unused image and all build cache, whoever made them. Here only Nearzero's go:
 * images it built or copied (its label, or its names from before the label), images it brought
 * onto the server, and the cache its builds made. What anything uses stays, as always.
 */

interface OwnImage {
  id: string;
  tags: string[];
  labels: Record<string, string>;
  /** As the record of what was brought here has it, or null for one Nearzero made. */
  recorded: string | null;
}

async function ownImages(docker: DockerClient, recorded: readonly string[]): Promise<OwnImage[]> {
  const images = new Map<string, OwnImage>();
  for (const image of await docker.listImages()) {
    const tags = (image.RepoTags ?? []).filter((tag) => tag !== "<none>:<none>");
    const named = tags.length > 0 && tags.every((tag) => tag.startsWith("nearzero/"));
    if (!named && !isNearzeros({ labels: image.Labels })) continue;
    images.set(image.Id, { id: image.Id, tags, labels: image.Labels ?? {}, recorded: null });
  }
  for (const reference of recorded) {
    const found = await docker
      .json<{ Id: string; RepoTags?: string[] | null }>(
        "GET",
        `/images/${encodeURIComponent(reference)}/json`,
      )
      .catch(() => null);
    if (!found || images.has(found.Id)) continue;
    images.set(found.Id, {
      id: found.Id,
      tags: found.RepoTags ?? [],
      labels: {},
      recorded: reference,
    });
  }
  return [...images.values()];
}

const imageSpace = (docker: DockerClient): Promise<number> =>
  docker
    .json<{ LayersSize?: number }>("GET", "/system/df", { query: { type: "image" } })
    .then((answer) => answer.LayersSize ?? 0)
    .catch(() => 0);

/** Removes what is Nearzero's and unused, and answers how many bytes that freed. */
export async function pruneOwn(
  context: { docker: DockerClient; workDirectory: string },
  wanted: { unused: boolean; keepLabel?: string; buildCache: boolean },
): Promise<number> {
  const { docker } = context;
  const pulledFile = join(context.workDirectory, PULLED_IMAGES_FILE);
  const recorded = await readPulledImages(pulledFile);
  const before = await imageSpace(docker);
  const gone: string[] = [];
  for (const image of await ownImages(docker, recorded)) {
    // Untagged ones go whatever they carry: a version kept for rollback only ever runs by its tag.
    if (image.tags.length > 0) {
      if (!wanted.unused) continue;
      if (wanted.keepLabel && image.labels[wanted.keepLabel] !== undefined) continue;
    }
    if ((await docker.containersUsing(image.id)).length > 0) continue;
    // One it brought may have got another name since, which is somebody else's: Docker says no.
    const all = image.recorded === null && image.tags.length > 1;
    await docker
      .removeImage(image.recorded ?? image.id, all)
      .then(() => {
        if (image.recorded) gone.push(image.recorded);
      })
      .catch(() => {});
  }
  if (gone.length > 0) await forgetPulledImages(pulledFile, gone).catch(() => {});
  const freed = Math.max(0, before - (await imageSpace(docker)));
  if (!wanted.buildCache) return freed;
  const cacheFile = join(context.workDirectory, BUILD_CACHE_FILE);
  const cache = await removeBuildCache(docker, await readBuildCacheRecord(cacheFile), cacheFile);
  return freed + cache.reclaimed;
}
