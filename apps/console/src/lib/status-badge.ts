import type { StatusState } from "@nearzero/shared";

/**
 * The status page as a small picture, for a README or someone's own site: "status" on the left,
 * the page's overall line on its color on the right. It brings its own background, so it reads
 * the same on a light and a dark page, and it loads nothing: the font is whichever the reader has.
 */

const LABEL = "status";
const LABEL_COLOR = "#3d444d";
/** White text on each has a contrast of 4.5 to 1 or more. */
const TONE_COLORS: Record<StatusState, string> = {
  up: "#1a7f37",
  down: "#cf222e",
  nodata: "#59636e",
};

const HEIGHT = 20;
const PADDING = 7;

function escapeXml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** About how wide the text is at 11px; `textLength` then fits whichever font is used to it. */
function textWidth(text: string): number {
  let width = 0;
  for (const letter of text) {
    if (/[ .,:;'!|iIjl]/.test(letter)) width += 3.6;
    else if (/[frt]/.test(letter)) width += 4.4;
    else if (/[mwMW]/.test(letter)) width += 9.8;
    else width += 6.8;
  }
  return Math.round(width);
}

export function statusBadge(text: string, tone: StatusState): string {
  const labelText = textWidth(LABEL);
  const stateText = textWidth(text);
  const labelWidth = labelText + 2 * PADDING;
  const width = labelWidth + stateText + 2 * PADDING;
  const words = escapeXml(text);
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${HEIGHT}" viewBox="0 0 ${width} ${HEIGHT}" role="img" aria-label="${LABEL}: ${words}">`,
    `<title>${LABEL}: ${words}</title>`,
    `<clipPath id="shape"><rect width="${width}" height="${HEIGHT}" rx="4"/></clipPath>`,
    `<g clip-path="url(#shape)">`,
    `<rect width="${labelWidth}" height="${HEIGHT}" fill="${LABEL_COLOR}"/>`,
    `<rect x="${labelWidth}" width="${width - labelWidth}" height="${HEIGHT}" fill="${TONE_COLORS[tone]}"/>`,
    `</g>`,
    `<g fill="#fff" font-family="Verdana,'DejaVu Sans',Geneva,sans-serif" font-size="11">`,
    `<text x="${PADDING}" y="14" textLength="${labelText}">${LABEL}</text>`,
    `<text x="${labelWidth + PADDING}" y="14" textLength="${stateText}">${words}</text>`,
    `</g>`,
    `</svg>`,
  ].join("");
}
