/**
 * Templates (spec 56): ready apps that become ordinary Compose services. What the console and
 * the Agent are told about each one; the files themselves stay in the control plane.
 */

export const TEMPLATE_CATEGORIES = [
  "websites",
  "files",
  "automation",
  "analytics",
  "developer",
] as const;
export type TemplateCategory = (typeof TEMPLATE_CATEGORIES)[number];

export const TEMPLATE_CATEGORY_LABELS: Record<TemplateCategory, string> = {
  websites: "Websites",
  files: "Files and notes",
  automation: "Automation",
  analytics: "Analytics and monitoring",
  developer: "Developer tools",
};

export interface TemplateView {
  id: string;
  name: string;
  /** One line on what the app does. */
  summary: string;
  category: TemplateCategory;
  /** The app's own website, for its documentation. */
  website: string;
  /** The memory its makers ask for, when they ask for more than a small server has. */
  memory: string | null;
  /** The app must know its public address, so it can't start on a service with no hostname. */
  needsAddress: boolean;
  /** What to do on the first visit; saved as the service's description. */
  firstVisit: string;
}

export const TEMPLATE_GONE = "That template doesn't exist. Choose one from the list.";

/** Asked for when the server has no automatic hostname to give (spec 56.5). */
export const TEMPLATE_NEEDS_DOMAIN =
  "This server has no automatic hostname, and the app needs its address to start. Enter a domain that points at the server.";
