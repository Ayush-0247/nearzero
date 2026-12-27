import { callApi } from "./api.ts";

/**
 * The thank you after a first deployment (spec 57.2): opening the repository or closing the note
 * ends it for this person. If saying so fails, it is simply there on the next page.
 */
export function initStarNote(): void {
  document.addEventListener("click", (event) => {
    const button = (event.target as Element | null)?.closest("[data-star-end]");
    if (!button) return;
    button.closest("[data-star-note]")?.remove();
    void callApi("POST", "/first-deployment/star-note/end", {}).catch(() => {});
  });
}
