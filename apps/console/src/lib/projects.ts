import {
  DATABASE_DEFAULTS,
  type DatabaseKind,
  isDatabaseKind,
  PROJECT_SORT_LABELS,
  SERVICE_KIND_LABELS,
  PROJECT_SORTS as SORT_KEYS,
} from "@nearzero/shared/browser";
import type {
  EnvironmentBrief,
  ProjectView,
  ServerTarget,
  ServiceKind,
  ServiceLive,
  ServiceStatus,
  ServiceView,
} from "./data/index.ts";

/** Sorting, wording and small rules for projects and services (spec 5.1, 5.2, 6, 7, 8). */

export type PillStatus = "ok" | "run" | "warn" | "fail" | "idle";

export const PROJECT_SORTS = SORT_KEYS.map((value) => ({
  value,
  label: PROJECT_SORT_LABELS[value],
}));
export type ProjectSort = (typeof SORT_KEYS)[number];
export const DEFAULT_PROJECT_SORT: ProjectSort = "newest";
export const PROJECT_SORT_COOKIE = "nz_projects_sort";

export function parseProjectSort(value: unknown): ProjectSort {
  return (SORT_KEYS as readonly unknown[]).includes(value)
    ? (value as ProjectSort)
    : DEFAULT_PROJECT_SORT;
}

type Sortable = Pick<ProjectView, "name" | "createdAt" | "serviceCount">;

/** The same orders the API uses, for the cards the browser re-sorts in place. */
export function sortProjects<T extends Sortable>(projects: readonly T[], sort: ProjectSort): T[] {
  const byName = (a: T, b: T) => a.name.localeCompare(b.name);
  const sorters: Record<ProjectSort, (a: T, b: T) => number> = {
    "name-asc": byName,
    "name-desc": (a, b) => byName(b, a),
    newest: (a, b) => b.createdAt.getTime() - a.createdAt.getTime(),
    oldest: (a, b) => a.createdAt.getTime() - b.createdAt.getTime(),
    "most-services": (a, b) => b.serviceCount - a.serviceCount || byName(a, b),
    "least-services": (a, b) => a.serviceCount - b.serviceCount || byName(a, b),
  };
  return [...projects].sort(sorters[sort]);
}

export function matchesSearch(
  project: Pick<ProjectView, "name" | "description">,
  query: string,
): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return `${project.name}\n${project.description}`.toLowerCase().includes(needle);
}

/** "N total" or "N of M total" (spec 5.1). */
export function countLabel(shown: number, total: number): string {
  return shown === total ? `${total} total` : `${shown} of ${total} total`;
}

/** Where a project card leads: the API's choice (development, else default, else first). */
export function openingEnvironment(
  project: Pick<ProjectView, "environments" | "openEnvironmentId">,
): EnvironmentBrief | null {
  if (project.openEnvironmentId) {
    const chosen = project.environments.find((env) => env.id === project.openEnvironmentId);
    if (chosen) return chosen;
  }
  return (
    project.environments.find((env) => env.name === "development") ??
    project.environments.find((env) => env.isDefault) ??
    project.environments[0] ??
    null
  );
}

export function servicesLabel(count: number): string {
  return `${count} service${count === 1 ? "" : "s"}`;
}

// ---------- Services

export const SERVICE_STATUS: Record<ServiceStatus, { pill: PillStatus; label: string }> = {
  running: { pill: "ok", label: "Running" },
  deploying: { pill: "run", label: "Deploying" },
  failed: { pill: "fail", label: "Error" },
  stopped: { pill: "idle", label: "Not running" },
  idle: { pill: "idle", label: "Not running" },
};

/** What became of a running service since, by its containers and its server (spec 5.2). */
const LIVE_STATUS: Record<ServiceLive, { pill: PillStatus; label: string }> = {
  up: SERVICE_STATUS.running,
  silent: { pill: "warn", label: "Not answering" },
  starting: { pill: "run", label: "Starting" },
  unhealthy: { pill: "warn", label: "Unhealthy" },
  down: { pill: "fail", label: "Down" },
  restarting: { pill: "run", label: "Server restarting" },
  offline: { pill: "fail", label: "Server offline" },
};

/** A service's status as every page shows it: what Nearzero last did, and what holds now. */
export function serviceStatus(service: {
  status: ServiceStatus;
  live?: ServiceLive | null | undefined;
}): { pill: PillStatus; label: string } {
  return service.status === "running" && service.live
    ? LIVE_STATUS[service.live]
    : SERVICE_STATUS[service.status];
}

/**
 * What a domain's card says of a hostname whose DNS is right (spec 60.10): "Live" only while its
 * service answers there. A Compose service is judged by its server and its own status alone, since
 * one of its containers being down doesn't tell which domain that stops.
 */
export function domainStatus(service: {
  kind?: string | undefined;
  status: ServiceStatus;
  live?: ServiceLive | null | undefined;
}): { pill: PillStatus; label: string } {
  const stops: (ServiceLive | null | undefined)[] =
    service.kind === "compose"
      ? ["restarting", "offline"]
      : ["silent", "starting", "down", "restarting", "offline"];
  if (service.status === "running" && stops.includes(service.live)) return serviceStatus(service);
  // Failed: no version of it runs. A deploy that failed beside a running one leaves it running.
  if (["stopped", "idle", "failed"].includes(service.status)) return serviceStatus(service);
  return { pill: "ok", label: "Live" };
}

const portWords = (ports: readonly number[]) =>
  `${ports.length === 1 ? "port" : "ports"} ${new Intl.ListFormat("en").format(ports.map(String))}`;

/** Why an app that runs shows Bad Gateway, and what puts it right (spec 60.10). */
export function notAnsweringText(
  unanswered: {
    ports: readonly number[];
    listening: readonly number[];
    inside: readonly number[];
  },
  kind = "application",
): string {
  const { ports, listening, inside } = unanswered;
  const what = kind === "compose" ? "This stack" : "This app";
  if (listening.length > 0 && kind === "compose") {
    return `This stack listens on ${portWords(listening)}, but its address sends visitors to ${portWords(ports)}, so they get Bad Gateway. Under Domains, change the address's port to the one that serves its pages.`;
  }
  if (listening.length > 0) {
    return `This app listens on ${portWords(listening)}, but its address sends visitors to ${portWords(ports)}, so they get Bad Gateway. Set the service port in Settings to the one that serves its pages, then redeploy.`;
  }
  if (inside.length > 0) {
    return `${what} only accepts connections from inside its own container (127.0.0.1, ${portWords(inside)}), so visitors get Bad Gateway. Make it listen on 0.0.0.0, then redeploy.`;
  }
  return `${what} runs, but nothing in it accepts connections on ${portWords(ports)}, so visitors get Bad Gateway. It may be waiting for a database or a variable it needs: its logs say more.`;
}

export { isDatabaseKind };

export function isDatabase(service: Pick<ServiceView, "kind">): boolean {
  return isDatabaseKind(service.kind);
}

/** Applications and Compose services can have hostnames (spec 10). */
export function isRoutable(service: Pick<ServiceView, "kind">): boolean {
  return service.kind === "application" || service.kind === "compose";
}

export function serviceTypeLabel(kind: ServiceKind): string {
  return SERVICE_KIND_LABELS[kind];
}

/**
 * The type names every page uses (spec 21.10): Application, Compose, Postgres, MySQL, MariaDB,
 * MongoDB, Redis, LibSQL. One table for all of them (B3-21).
 */
export function serviceKindName(kind: ServiceKind): string {
  return SERVICE_KIND_LABELS[kind];
}

/** Lists and the canvas show applications, then Compose services, then databases, each oldest first. */
export function inServiceOrder<T extends Pick<ServiceView, "kind" | "createdAt">>(
  services: readonly T[],
): T[] {
  const rank = (service: T) =>
    service.kind === "application" ? 0 : service.kind === "compose" ? 1 : 2;
  return [...services].sort(
    (a, b) => rank(a) - rank(b) || a.createdAt.getTime() - b.createdAt.getTime(),
  );
}

/**
 * Whether a service belongs on the Overview canvas: its last deploy succeeded (spec 5.2). The
 * API reports the newest finished deployment (cancelled ones don't count); without that summary
 * a service counts once it has run.
 */
export function onCanvas(
  service: Pick<ServiceView, "status"> & { deploy?: ServiceView["deploy"] },
): boolean {
  if (service.deploy) return service.deploy.last?.succeeded === true;
  return service.status === "running" || service.status === "stopped";
}

export interface ImageSource {
  type: "image";
  image: string;
}

export function applicationSource(service: Pick<ServiceView, "settings">): ImageSource | null {
  const source = service.settings.source as { type?: unknown; image?: unknown } | null | undefined;
  if (source && source.type === "image" && typeof source.image === "string") {
    return { type: "image", image: source.image };
  }
  return null;
}

export function servicePort(service: Pick<ServiceView, "settings">): number {
  const port = service.settings.servicePort;
  return typeof port === "number" ? port : 3000;
}

/** Where an untyped service port came from, as the deploy saved it (spec 32.27b). */
const PORT_SOURCE_WORDS: Record<string, string> = {
  variable: "from your PORT variable",
  default: "default",
  image: "declared by the image",
  mapping: "its first published port",
  static: "the Static builder's server",
  listening: "where the app listens",
};

/**
 * An application's port with where it came from, for its Overview (spec 32.27b): "5000 · from
 * your PORT variable", "3000 · default", "8080 · set in Settings". A port nobody typed that no
 * deploy has worked out yet says so.
 */
export function servicePortFact(service: Pick<ServiceView, "settings">): string {
  const port = servicePort(service);
  if (service.settings.servicePortAuto !== true) return `${port} · set in Settings`;
  const source = service.settings.servicePortSource;
  const words = typeof source === "string" ? PORT_SOURCE_WORDS[source] : undefined;
  return `${port} · ${words ?? "worked out at each deploy"}`;
}

/** The service port field's hint in Settings (spec 32.27b). */
export const SERVICE_PORT_HINT =
  "Leave it empty to use your PORT variable, or the port the image declares.";

const BUILD_LABELS: Record<string, string> = {
  dockerfile: "Dockerfile",
  railpack: "Railpack",
  nixpacks: "Nixpacks",
  heroku: "Heroku buildpacks",
  paketo: "Paketo buildpacks",
  static: "Static",
};

/**
 * The canvas card's detail row (spec 5.2, 21.10): apps show "Framework" (the framework, or else
 * the language, their last deploy's build found; else what builds them, "Docker" for an image,
 * else "Unknown"); other services show "Runtime"
 * with their container's app name.
 */
export function canvasDetail(
  service: Pick<ServiceView, "kind" | "settings"> & {
    appName?: string;
    deploy?: ServiceView["deploy"];
  },
): {
  label: "Framework" | "Runtime";
  value: string;
} {
  if (service.kind === "application") {
    const last = service.deploy?.last;
    if (last?.framework) return { label: "Framework", value: last.framework };
    const build = (service.settings.build as { type?: unknown } | undefined)?.type;
    const buildLabel = typeof build === "string" ? BUILD_LABELS[build] : undefined;
    if (buildLabel) return { label: "Framework", value: buildLabel };
    if (applicationSource(service)) return { label: "Framework", value: "Docker" };
    const builtWith = last?.builder ? BUILD_LABELS[last.builder] : undefined;
    if (builtWith) return { label: "Framework", value: builtWith };
    return { label: "Framework", value: "Unknown" };
  }
  if (service.appName) return { label: "Runtime", value: service.appName };
  if (service.kind === "compose") {
    return { label: "Runtime", value: composeFormat(service) === "stack" ? "Stack" : "Compose" };
  }
  const image = service.settings.image;
  return {
    label: "Runtime",
    value: typeof image === "string" && image ? image : SERVICE_KIND_LABELS[service.kind],
  };
}

export function composeFormat(service: Pick<ServiceView, "settings">): "compose" | "stack" {
  return service.settings.format === "stack" ? "stack" : "compose";
}

export function composeFile(service: Pick<ServiceView, "settings">): string {
  const source = service.settings.source as { type?: unknown; composeFile?: unknown } | null;
  return source && source.type === "raw" && typeof source.composeFile === "string"
    ? source.composeFile
    : "";
}

export interface DatabaseSettings {
  image: string;
  databaseName: string | null;
  user: string | null;
  port: number;
  dataVolume: string;
  replicaSet: boolean;
  nodeRole: "primary" | "replica" | null;
  primaryUrl: string | null;
  namespaces: boolean;
}

export function databaseSettings(
  service: Pick<ServiceView, "kind" | "settings">,
): DatabaseSettings {
  const defaults = isDatabaseKind(service.kind)
    ? DATABASE_DEFAULTS[service.kind as DatabaseKind]
    : null;
  const value = service.settings;
  const text = (key: string) => (typeof value[key] === "string" ? (value[key] as string) : null);
  return {
    image: text("image") ?? defaults?.image ?? "",
    databaseName: text("databaseName"),
    user: text("user"),
    port: typeof value.port === "number" ? value.port : (defaults?.port ?? 0),
    dataVolume: text("dataVolume") ?? "",
    replicaSet: value.replicaSet === true,
    nodeRole:
      value.nodeRole === "replica" ? "replica" : value.nodeRole === "primary" ? "primary" : null,
    primaryUrl: text("primaryUrl"),
    namespaces: value.namespaces === true,
  };
}

// ---------- Where a new service can go

export interface ServerChoice {
  id: string;
  label: string;
}

/**
 * The server picker of the create dialogs (spec 08 8.1, 06 6.1): the ready servers the person
 * can use, the first chosen by default, then the Nearzero host while it takes new services
 * (spec 58).
 */
export function serverChoices(targets: readonly ServerTarget[]): ServerChoice[] {
  return targets
    .filter((target) => target.takesServices && target.readiness === "ready")
    .sort((a, b) => Number(a.host) - Number(b.host))
    .map((target) => ({ id: target.id, label: target.name }));
}

/**
 * Whether to offer "Use this server" to someone with nowhere to deploy (spec 58.1): only an
 * instance administrator can turn it on, and only once the host can take a deploy.
 */
export function offersHost(targets: readonly ServerTarget[], isInstanceAdmin: boolean): boolean {
  const host = targets.find((target) => target.host);
  return isInstanceAdmin && host?.readiness === "ready" && !host.takesServices;
}

/** The picker's options, the first ready server selected (spec 32.21). */
export function serverOptions(
  choices: readonly ServerChoice[],
): { value: string; label: string; selected: boolean }[] {
  return choices.map((choice, index) => ({
    value: choice.id,
    label: choice.label,
    selected: index === 0,
  }));
}

export const NO_SERVER_MESSAGE =
  "There's no server you can deploy to yet. Add a server under Servers, or ask an owner or admin for access to one.";

/** The same for whoever can let apps run on Nearzero's own server (spec 58.1). */
export const NO_SERVER_ADMIN_MESSAGE =
  "There's no server to deploy to yet. Add one under Servers, or use the server Nearzero runs on.";
