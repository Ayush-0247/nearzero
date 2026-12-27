import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { TEMPLATE_CATEGORIES, TEMPLATE_CATEGORY_LABELS } from "@nearzero/shared/browser";
import { templateLogo, templateShown, templateTip, templateWords } from "../src/lib/templates.ts";

/** Templates in the console (spec 56.5): their pictures, the ⓘ and the picker's search. */

const LOGOS = new URL("../public/templates/", import.meta.url).pathname;
const CATALOG = new URL("../../control/src/templates/files/", import.meta.url).pathname;

describe("logos", () => {
  const files = readdirSync(LOGOS).map((file) => file.replace(/\.svg$/, ""));
  const templates = readdirSync(CATALOG).map((file) => file.replace(/\.yml$/, ""));

  test("every logo is a template's, and every other template shows its letter", () => {
    expect(templates).toHaveLength(20);
    for (const id of templates) {
      expect(templateLogo(id)).toBe(files.includes(id) ? `/templates/${id}.svg` : null);
    }
    expect(files.filter((id) => !templates.includes(id))).toEqual([]);
  });

  test("a logo is a plain drawing: nothing loads from elsewhere and nothing runs", () => {
    for (const id of files) {
      const svg = readFileSync(`${LOGOS}${id}.svg`, "utf8");
      expect(svg).toStartWith("<svg");
      expect(svg).toContain("<title>");
      expect(svg.replace('xmlns="http://www.w3.org/2000/svg"', "")).not.toMatch(
        /https?:|<script|<image|<use|\son\w+=|href=/i,
      );
    }
  });
});

describe("the ⓘ", () => {
  test("says what the first visit asks, and the memory only when the app needs a lot", () => {
    const firstVisit = "Open it to make your administrator account.";
    expect(templateTip({ firstVisit, memory: null })).toBe(firstVisit);
    expect(templateTip({ firstVisit, memory: "2 GB" })).toBe(
      "Open it to make your administrator account. Its makers ask for 2 GB of memory.",
    );
  });
});

describe("finding one", () => {
  const ghost = {
    words: templateWords({
      name: "Ghost",
      summary: "Blogs and paid newsletters.",
      category: "websites",
    }),
    category: "websites",
  };

  test("by its name, what it does or its category, in any order and case", () => {
    for (const query of ["", "  ", "ghost", "GHO", "newsletters blogs", "ghost paid"]) {
      expect(templateShown(ghost, query, "")).toBe(true);
    }
    expect(templateShown(ghost, TEMPLATE_CATEGORY_LABELS.websites, "")).toBe(true);
    expect(templateShown(ghost, "ghost wiki", "")).toBe(false);
  });

  test("only in the chosen category", () => {
    for (const category of TEMPLATE_CATEGORIES) {
      expect(templateShown(ghost, "", category)).toBe(category === "websites");
    }
    expect(templateShown(ghost, "wiki", "websites")).toBe(false);
  });
});
