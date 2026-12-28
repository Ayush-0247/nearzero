import type { TemplateCategory, TemplateView } from "@nearzero/shared";
import { composeAddressNames } from "../compose-runtime/address.ts";
import activepieces from "./files/activepieces.yml" with { type: "text" };
import adminer from "./files/adminer.yml" with { type: "text" };
import docmost from "./files/docmost.yml" with { type: "text" };
import drawio from "./files/drawio.yml" with { type: "text" };
import ghost from "./files/ghost.yml" with { type: "text" };
import gitea from "./files/gitea.yml" with { type: "text" };
import grafana from "./files/grafana.yml" with { type: "text" };
import listmonk from "./files/listmonk.yml" with { type: "text" };
import matomo from "./files/matomo.yml" with { type: "text" };
import meilisearch from "./files/meilisearch.yml" with { type: "text" };
import metabase from "./files/metabase.yml" with { type: "text" };
import n8n from "./files/n8n.yml" with { type: "text" };
import nextcloud from "./files/nextcloud.yml" with { type: "text" };
import nocodb from "./files/nocodb.yml" with { type: "text" };
import paperless from "./files/paperless-ngx.yml" with { type: "text" };
import stirling from "./files/stirling-pdf.yml" with { type: "text" };
import umami from "./files/umami.yml" with { type: "text" };
import uptimeKuma from "./files/uptime-kuma.yml" with { type: "text" };
import vaultwarden from "./files/vaultwarden.yml" with { type: "text" };
import wordpress from "./files/wordpress.yml" with { type: "text" };

/**
 * The catalog (spec 56.7): each template's Compose file, the passwords and keys Nearzero makes
 * for it, and what people are told. The rules every one keeps (spec 56.2) are checked for all of
 * them in test/templates.test.ts.
 */

/**
 * How a value is made: "password" is 24 letters and digits, which are safe inside a connection
 * string; "hex-32" and "hex-64" are that many hexadecimal characters, for apps that insist.
 */
export type SecretForm = "password" | "hex-32" | "hex-64";

export interface Template {
  id: string;
  name: string;
  summary: string;
  category: TemplateCategory;
  website: string;
  memory?: string;
  firstVisit: string;
  file: string;
  /** The variables Nearzero makes a value for, in the order they are saved. */
  secrets: Readonly<Record<string, SecretForm>>;
}

export const TEMPLATES: readonly Template[] = [
  {
    id: "wordpress",
    name: "WordPress",
    summary: "Websites and blogs with plugins.",
    category: "websites",
    website: "https://wordpress.org",
    firstVisit: "Open it and finish the setup to make your administrator account.",
    file: wordpress,
    secrets: { DB_PASSWORD: "password", DB_ROOT_PASSWORD: "password" },
  },
  {
    id: "ghost",
    name: "Ghost",
    summary: "Blogs and paid newsletters.",
    category: "websites",
    website: "https://ghost.org",
    firstVisit: "Open /ghost on its address to make your administrator account.",
    file: ghost,
    secrets: { DB_PASSWORD: "password", DB_ROOT_PASSWORD: "password" },
  },
  {
    id: "nextcloud",
    name: "Nextcloud",
    summary: "Files and calendars for a team.",
    category: "files",
    website: "https://nextcloud.com",
    firstVisit: "Sign in as admin with ADMIN_PASSWORD from Variables.",
    file: nextcloud,
    secrets: { ADMIN_PASSWORD: "password", DB_PASSWORD: "password", DB_ROOT_PASSWORD: "password" },
  },
  {
    id: "docmost",
    name: "Docmost",
    summary: "A wiki people write in together.",
    category: "files",
    website: "https://docmost.com",
    firstVisit: "Open it to name your workspace and make your administrator account.",
    file: docmost,
    secrets: { DOCMOST_SECRET: "hex-64", DB_PASSWORD: "password" },
  },
  {
    id: "paperless-ngx",
    name: "Paperless-ngx",
    summary: "Scanned documents, searchable.",
    category: "files",
    website: "https://docs.paperless-ngx.com",
    firstVisit: "Sign in as admin with ADMIN_PASSWORD from Variables.",
    file: paperless,
    secrets: { ADMIN_PASSWORD: "password", PAPERLESS_SECRET: "hex-64", DB_PASSWORD: "password" },
  },
  {
    id: "vaultwarden",
    name: "Vaultwarden",
    summary: "Passwords for the Bitwarden apps.",
    category: "files",
    website: "https://github.com/dani-garcia/vaultwarden",
    firstVisit:
      "Make your account, then set SIGNUPS_ALLOWED to false under Variables and deploy again.",
    file: vaultwarden,
    secrets: { ADMIN_TOKEN: "hex-64" },
  },
  {
    id: "stirling-pdf",
    name: "Stirling PDF",
    summary: "Merges, splits and signs PDF files.",
    category: "files",
    website: "https://www.stirlingpdf.com",
    memory: "4 GB",
    firstVisit: "Sign in as admin with ADMIN_PASSWORD from Variables.",
    file: stirling,
    secrets: { ADMIN_PASSWORD: "password" },
  },
  {
    id: "drawio",
    name: "draw.io",
    summary: "Diagrams in the browser.",
    category: "files",
    website: "https://www.drawio.com",
    firstVisit: "Open it and draw. Diagrams are saved where you choose, not on the server.",
    file: drawio,
    secrets: {},
  },
  {
    id: "n8n",
    name: "n8n",
    summary: "Workflows that connect your apps.",
    category: "automation",
    website: "https://n8n.io",
    firstVisit: "Open it to make the owner's account.",
    file: n8n,
    secrets: { N8N_ENCRYPTION_KEY: "hex-64", RUNNERS_TOKEN: "hex-64", DB_PASSWORD: "password" },
  },
  {
    id: "activepieces",
    name: "Activepieces",
    summary: "Automations built from ready pieces.",
    category: "automation",
    website: "https://www.activepieces.com",
    firstVisit: "Open it and sign up. The first account is the administrator.",
    file: activepieces,
    secrets: { ENCRYPTION_KEY: "hex-32", JWT_SECRET: "hex-64", DB_PASSWORD: "password" },
  },
  {
    id: "listmonk",
    name: "listmonk",
    summary: "Newsletters and mailing lists.",
    category: "automation",
    website: "https://listmonk.app",
    firstVisit:
      "Sign in as admin with ADMIN_PASSWORD from Variables, then set the root URL under Settings.",
    file: listmonk,
    secrets: { ADMIN_PASSWORD: "password", DB_PASSWORD: "password" },
  },
  {
    id: "umami",
    name: "Umami",
    summary: "Website analytics without cookies.",
    category: "analytics",
    website: "https://umami.is",
    firstVisit: "Sign in as admin with ADMIN_PASSWORD from Variables.",
    file: umami,
    secrets: {
      UMAMI_SECRET: "hex-64",
      TWO_FACTOR_KEY: "hex-64",
      ADMIN_PASSWORD: "password",
      DB_PASSWORD: "password",
    },
  },
  {
    id: "matomo",
    name: "Matomo",
    summary: "Detailed website analytics you own.",
    category: "analytics",
    website: "https://matomo.org",
    firstVisit: "Open it and finish the setup. The database is filled in already.",
    file: matomo,
    secrets: { DB_PASSWORD: "password", DB_ROOT_PASSWORD: "password" },
  },
  {
    id: "metabase",
    name: "Metabase",
    summary: "Charts and answers from databases.",
    category: "analytics",
    website: "https://www.metabase.com",
    memory: "2 GB",
    firstVisit: "Open it to make your administrator account and connect a database.",
    file: metabase,
    secrets: { ENCRYPTION_KEY: "hex-64", DB_PASSWORD: "password" },
  },
  {
    id: "grafana",
    name: "Grafana",
    summary: "Dashboards for metrics and logs.",
    category: "analytics",
    website: "https://grafana.com/oss/grafana/",
    firstVisit: "Sign in as admin with ADMIN_PASSWORD from Variables.",
    file: grafana,
    secrets: { ADMIN_PASSWORD: "password", SECRET_KEY: "hex-64" },
  },
  {
    id: "uptime-kuma",
    name: "Uptime Kuma",
    summary: "Tells you when a site is down.",
    category: "analytics",
    website: "https://github.com/louislam/uptime-kuma",
    firstVisit: "Open it to make your administrator account.",
    file: uptimeKuma,
    secrets: {},
  },
  {
    id: "gitea",
    name: "Gitea",
    summary: "Git repositories and pull requests.",
    category: "developer",
    website: "https://about.gitea.com",
    firstVisit:
      "Open it and register. The first account is the administrator, who approves every later one.",
    file: gitea,
    secrets: { GITEA_SECRET: "hex-64", DB_PASSWORD: "password" },
  },
  {
    id: "nocodb",
    name: "NocoDB",
    summary: "Spreadsheets on top of a database.",
    category: "developer",
    website: "https://nocodb.com",
    firstVisit:
      "Open it and sign up. The first account is the administrator, who invites everyone else.",
    file: nocodb,
    secrets: { JWT_SECRET: "hex-64", ENCRYPT_KEY: "hex-64", DB_PASSWORD: "password" },
  },
  {
    id: "adminer",
    name: "Adminer",
    summary: "Opens SQL databases in the browser.",
    category: "developer",
    website: "https://www.adminer.org",
    firstVisit: "Sign in with a database's internal host, user and password.",
    file: adminer,
    secrets: {},
  },
  {
    id: "meilisearch",
    name: "Meilisearch",
    summary: "A fast search engine for your apps.",
    category: "developer",
    website: "https://www.meilisearch.com",
    firstVisit: "Apps reach it at its address, with MASTER_KEY from Variables.",
    file: meilisearch,
    secrets: { MASTER_KEY: "hex-64" },
  },
];

const BY_ID = new Map(TEMPLATES.map((template) => [template.id, template]));

export function findTemplate(id: string): Template | null {
  return BY_ID.get(id) ?? null;
}

/** What people see of a template: never its file or how its values are made. */
export function templateView(template: Template): TemplateView {
  return {
    id: template.id,
    name: template.name,
    summary: template.summary,
    category: template.category,
    website: template.website,
    memory: template.memory ?? null,
    needsAddress: composeAddressNames(template.file).length > 0,
    firstVisit: template.firstVisit,
  };
}
