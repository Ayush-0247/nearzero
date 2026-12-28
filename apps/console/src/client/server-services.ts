import type { ServiceKind, ServiceLive, ServiceStatus } from "@nearzero/shared/browser";
import { serviceStatus, serviceTypeLabel } from "../lib/projects.ts";
import { servicePath } from "../lib/routes.ts";
import { callApi } from "./api.ts";
import { watchServicesOnPage } from "./service-status.ts";

/**
 * The services that run on a server, in its window (spec 62.9): each with its project and
 * environment and its status, which stays current while the window is open. The name opens it.
 */

interface ServerService {
  id: string;
  name: string;
  kind: ServiceKind;
  project: { id: string; name: string };
  environment: { id: string; name: string };
  status: ServiceStatus;
  live: ServiceLive | null;
}

function row(workspace: string, service: ServerService): HTMLLIElement {
  const item = document.createElement("li");
  const link = document.createElement("a");
  link.className = "nz-sd-service";
  link.href = servicePath(workspace, service.project.id, service.environment.id, service.id);
  const words = document.createElement("span");
  words.className = "nz-sd-service-words";
  const name = document.createElement("span");
  name.className = "nz-sd-service-name nz-truncate";
  name.textContent = service.name;
  name.title = service.name;
  const place = document.createElement("span");
  place.className = "nz-small nz-dim nz-truncate";
  place.textContent = `${serviceTypeLabel(service.kind)} in ${service.project.name} / ${service.environment.name}`;
  place.title = place.textContent;
  words.append(name, place);
  const { pill, label } = serviceStatus(service);
  const status = document.createElement("span");
  status.className = "nz-pill";
  status.dataset.kind = "text";
  status.dataset.status = pill;
  status.dataset.serviceStatus = service.id;
  status.textContent = label;
  link.append(words, status);
  item.append(link);
  return item;
}

/** Empties the list while another server's is on its way. */
export function clearServerServices(root: ParentNode): void {
  const group = root.querySelector<HTMLElement>("[data-sd-services-group]");
  if (group) group.hidden = true;
  root.querySelector("[data-sd-services]")?.replaceChildren();
}

export async function loadServerServices(
  root: ParentNode,
  serverId: string,
  current: () => boolean,
): Promise<void> {
  const group = root.querySelector<HTMLElement>("[data-sd-services-group]");
  const list = root.querySelector<HTMLElement>("[data-sd-services]");
  if (!group || !list) return;
  let services: ServerService[];
  try {
    services = (
      await callApi<{ services: ServerService[] }>(
        "GET",
        `/servers/${encodeURIComponent(serverId)}/services`,
      )
    ).services;
  } catch {
    // The rest of the window says what is wrong with the server.
    return;
  }
  if (!current()) return;
  const workspace = location.pathname.split("/")[1] ?? "";
  list.replaceChildren(...services.map((service) => row(workspace, service)));
  list.hidden = services.length === 0;
  const count = root.querySelector<HTMLElement>("[data-sd-services-count]");
  if (count) count.textContent = services.length > 0 ? String(services.length) : "";
  const empty = root.querySelector<HTMLElement>("[data-sd-services-empty]");
  if (empty) empty.hidden = services.length > 0;
  group.hidden = false;
  if (services.length > 0) watchServicesOnPage();
}
