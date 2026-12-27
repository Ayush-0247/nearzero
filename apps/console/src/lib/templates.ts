import {
  TEMPLATE_CATEGORY_LABELS,
  type TemplateCategory,
  type TemplateView,
} from "@nearzero/shared/browser";

/**
 * The templates in the console (spec 56.5): their pictures, what the ⓘ says about one, and how
 * the picker finds them.
 */

/** The templates with a logo of their own in public/templates; the others show their first letter. */
const LOGOS: ReadonlySet<string> = new Set([
  "adminer",
  "drawio",
  "ghost",
  "gitea",
  "grafana",
  "listmonk",
  "matomo",
  "meilisearch",
  "metabase",
  "n8n",
  "nextcloud",
  "paperless-ngx",
  "uptime-kuma",
  "vaultwarden",
  "wordpress",
]);

export function templateLogo(id: string): string | null {
  return LOGOS.has(id) ? `/templates/${id}.svg` : null;
}

/** What to know before deploying one: the first visit, and the memory when it needs a lot. */
export function templateTip(template: Pick<TemplateView, "firstVisit" | "memory">): string {
  return template.memory
    ? `${template.firstVisit} Its makers ask for ${template.memory} of memory.`
    : template.firstVisit;
}

/** The words the picker's search looks through. */
export function templateWords(
  template: Pick<TemplateView, "name" | "summary" | "category">,
): string {
  return `${template.name} ${template.summary} ${TEMPLATE_CATEGORY_LABELS[template.category]}`.toLowerCase();
}

/** Whether one is shown: every word typed is in it, and it is in the chosen category. */
export function templateShown(
  item: { words: string; category: string },
  query: string,
  category: TemplateCategory | "",
): boolean {
  if (category !== "" && item.category !== category) return false;
  return query
    .toLowerCase()
    .split(/\s+/)
    .every((word) => item.words.includes(word));
}

/** The address of a project's Overview that opens the picker, for the guide (spec 57.1). */
export const OPEN_TEMPLATES = "add=template";
