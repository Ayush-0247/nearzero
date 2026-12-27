import type { StatusPageView } from "./data/operations-types.ts";

/** The parts of the status page's settings that change by themselves while they're open. */
type Seen = Pick<StatusPageView, "services"> & {
  page: Pick<StatusPageView["page"], "published">;
};

/**
 * What the settings show of the page and its services' status, as one text (spec 60.6): drawn
 * into the page, and worked out again from each fresh answer, so the page redraws itself only
 * when something on it changed.
 */
export function statusSettingsSeen(view: Seen): string {
  return JSON.stringify([
    view.page.published,
    ...view.services.map((service) => [
      service.serviceId,
      service.label,
      service.state,
      service.waiting,
      service.cause,
    ]),
  ]);
}

/** Whether a service on it is still waiting for its first answer. */
export function statusSettingsChecking(view: Pick<StatusPageView, "services">): boolean {
  return view.services.some((service) => service.waiting === "checking");
}
