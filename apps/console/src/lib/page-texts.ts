import type { ServiceTab, SettingsKey } from "./routes.ts";

/**
 * The one line under each page's heading (spec 67.1): what the page is for, in words that make
 * sense to someone who has never opened it. Anything longer is behind the ⓘ beside the heading.
 */
export const PAGE_TEXTS = {
  projects: "Your apps and databases, grouped into projects.",
  deployments: "Deploys across your projects, newest first.",
  tasks: "Commands that run by themselves on a schedule.",
  analytics: "Requests to your apps, where they come from and how fast they are answered.",
  servers: "The machines your apps run on.",
  sshKeys: "The keys Nearzero signs in to your servers with.",
  traefik: "How requests that reach this server find the right app.",
  domains: "Where your apps can be reached, and whether DNS and HTTPS are ready.",
  firewall: "What may reach your apps, and what is stopped on the way.",
  newApplication: "Pick a repository or an image, and Nearzero builds it and puts it online.",
} as const;

/** The pages of one environment of a project. */
export const environmentTexts = (environment: string) =>
  ({
    overview: `Everything that runs in ${environment}, and how it is connected.`,
    services: `The apps and databases in ${environment}.`,
    logs: `Requests to the apps in ${environment}, and what the apps write.`,
    // For those who see no requests, which come with Analytics (projectLogsViews).
    output: `What the apps in ${environment} write while they run.`,
    variables: `Every service in ${environment} gets these on each deploy.`,
  }) as const;

const APP_TEXTS: Record<ServiceTab, string> = {
  overview: "Its address, its last deploy, and the code or image it runs.",
  previews: "A copy of this app for each pull request, to try before you merge.",
  logs: "What this app writes while it runs.",
  variables: "Settings and secrets this app reads when it starts.",
  advanced: "Ports and files, for apps that need more than a web address.",
  backups: "Copies of what this app stores, and bringing one back.",
  settings: "When and how this app deploys, its domains, and deleting it.",
};

const DATABASE_TEXTS: Partial<Record<ServiceTab, string>> = {
  overview: "How to connect to this database, and how it is doing.",
  logs: "What this database writes while it runs.",
  variables: "Settings this database reads when it starts.",
  advanced: "Ports and files, for databases that need more than the usual.",
  backups: "Copies of this database, and bringing one back.",
  settings: "The version this database runs, where it runs, and deleting it.",
};

export function serviceText(tab: ServiceTab, database: boolean): string {
  return (database ? DATABASE_TEXTS[tab] : undefined) ?? APP_TEXTS[tab];
}

export const COMPOSE_TEXT = "Several containers from one Compose file, deployed together.";

/** Settings and Profile. */
export function settingsText(key: SettingsKey, workspace: string): string {
  const texts: Record<SettingsKey, string> = {
    about: "This Nearzero installation: its version, its address and its upkeep.",
    profile: "Your name, your picture and how you sign in.",
    domain: "Where people open this console, and the domain apps get their addresses under.",
    "status-page": "One page for the people who use your apps, with what is up and what is not.",
    members: `The people in ${workspace}, and what each of them may do.`,
    security: `How people sign in to ${workspace}, and what an auditor asks for.`,
    "agent-policies": "What the Agent may change here.",
    "api-keys": "Your own keys, for the Agent and for email.",
    "audit-log": `Who did what in ${workspace}, when, and from which address.`,
    "git-providers": "Where your code comes from.",
    backups: "The places your backups are written to.",
    channels: "Where Nearzero tells you when something needs a look.",
  };
  return texts[key];
}
