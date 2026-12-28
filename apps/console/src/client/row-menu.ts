import type { IconName } from "../lib/icons.ts";
import { iconSvg } from "../lib/icons.ts";

/**
 * The three dot menu of a row the browser draws (spec 66.10): what components/ui/RowMenu.astro
 * renders for rows from the server. client/menus.ts opens and places it.
 */
export interface RowMenuItem {
  label: string;
  icon: IconName;
  danger?: boolean;
  /** data-* attributes, by their dataset names. */
  data: Record<string, string>;
}

export function rowMenu(id: string, label: string, items: readonly RowMenuItem[]): HTMLElement {
  const root = document.createElement("span");
  root.className = "nz-row-menu";
  const button = document.createElement("button");
  button.type = "button";
  button.className = "nz-btn nz-btn--icon";
  button.setAttribute("aria-label", label);
  button.title = label;
  button.setAttribute("popovertarget", id);
  button.setAttribute("aria-haspopup", "menu");
  button.setAttribute("aria-expanded", "false");
  button.innerHTML = iconSvg("more");
  const menu = document.createElement("div");
  menu.id = id;
  menu.popover = "auto";
  menu.setAttribute("role", "menu");
  menu.setAttribute("aria-label", label);
  menu.className = "nz-pop";
  menu.dataset.placement = "bottom-end";
  menu.dataset.menu = "";
  for (const item of items) {
    const row = document.createElement("button");
    row.type = "button";
    row.className = `nz-menu-item${item.danger ? " nz-menu-item--danger" : ""}`;
    row.setAttribute("role", "menuitem");
    Object.assign(row.dataset, item.data);
    row.innerHTML = iconSvg(item.icon);
    const text = document.createElement("span");
    text.className = "nz-truncate";
    text.textContent = item.label;
    row.append(text);
    menu.append(row);
  }
  root.append(button, menu);
  return root;
}
