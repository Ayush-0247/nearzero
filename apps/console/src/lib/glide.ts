/**
 * One line of text that is cut with "…" where it doesn't fit, and glides past and back while it is
 * pointed at (spec 51.7, 61.7): the Agent's session names and the cells of a settings table. The
 * style sheets run the glide (`nz-glide` in styles/motion.css); this says how far and how long.
 */

/** How fast long text glides past, in pixels a second: slow enough to read. */
const GLIDE_SPEED = 40;

/** Seconds for one trip there and back, with a rest at each end. */
export function glideSeconds(hidden: number): number {
  return Math.max(2.4, (2 * hidden) / GLIDE_SPEED + 1.6);
}

/**
 * Measures `words` in their one-line `box`, marks the box when part of them is cut off, and says
 * how many pixels are. For someone who asked for less motion nothing moves, and `tip` gets the
 * whole text as its tip instead.
 */
export function measureGlide(box: HTMLElement, words: HTMLElement, tip: HTMLElement = box): number {
  const hidden = Math.max(0, Math.ceil(words.getBoundingClientRect().width - box.clientWidth));
  box.toggleAttribute("data-long", hidden > 0);
  const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  tip.title = hidden > 0 && still ? (words.textContent ?? "").trim() : "";
  if (hidden > 0) {
    box.style.setProperty("--glide", `${-hidden}px`);
    box.style.setProperty("--glide-time", `${glideSeconds(hidden)}s`);
  }
  return hidden;
}
