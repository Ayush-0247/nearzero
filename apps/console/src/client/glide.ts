import { measureGlide } from "../lib/glide.ts";

/** Text cut to its line (`components/ui/Glide.astro`) is measured as the pointer reaches it. */
export function initGlide(): void {
  document.addEventListener("pointerover", (event) => {
    const box = (event.target as Element | null)?.closest<HTMLElement>("[data-glide]");
    const from = event.relatedTarget;
    if (!box || (from instanceof Node && box.contains(from))) return;
    const words = box.firstElementChild;
    if (words instanceof HTMLElement) measureGlide(box, words);
  });
}
