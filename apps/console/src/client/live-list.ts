/**
 * A list that is asked for again and again (how far a move or a delete is). Only the rows that
 * changed are drawn again: a screen reader reads out each one that is.
 */
export function syncRows(list: HTMLElement | null, rows: readonly HTMLElement[]): void {
  if (!list) return;
  for (const [index, fresh] of rows.entries()) {
    const shown = list.children[index];
    if (!shown) list.append(fresh);
    else if (!shown.isEqualNode(fresh)) shown.replaceWith(fresh);
  }
  while (list.children.length > rows.length) list.lastElementChild?.remove();
}
