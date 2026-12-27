import { describe, expect, test } from "bun:test";
import type { FirstDeploymentGuide, ServerTarget } from "../src/lib/data/types.ts";
import {
  GUIDE_CHOICES,
  guideChoicePath,
  guideSteps,
  isGuideChoice,
} from "../src/lib/first-deployment.ts";

/** The card that leads to a first deployment (spec 57.1). */

const target = (over: Partial<ServerTarget> = {}): ServerTarget => ({
  id: "s1",
  name: "prod-1",
  host: false,
  readiness: "ready",
  takesServices: true,
  ...over,
});

const guide = (
  service: FirstDeploymentGuide["service"] = null,
  addServer = true,
): FirstDeploymentGuide => ({ can: { addServer, createProject: true }, place: null, service });

const service = (deploying: boolean): FirstDeploymentGuide["service"] => ({
  id: "v1",
  name: "Shop",
  projectId: "p1",
  environmentId: "e1",
  deploying,
});

const shape = (steps: ReturnType<typeof guideSteps>) =>
  steps.map((step) => [step.key, step.state, step.action]);

describe("Nearzero's own server in the first step (spec 58.1)", () => {
  const host = (over: Partial<ServerTarget> = {}) =>
    target({ id: "host", name: "Nearzero host", host: true, takesServices: false, ...over });
  const first = (targets: ServerTarget[], admin: boolean) => guideSteps(guide(), targets, admin)[0];

  test("offered to an administrator beside Add server, and to nobody else", () => {
    expect(first([host()], true)).toMatchObject({ action: "add-server", offersHost: true });
    expect(first([host()], false)).toMatchObject({ action: "add-server", offersHost: false });
    expect(first([host({ readiness: "inactive" })], true)?.offersHost).toBe(false);
  });

  test("once it takes apps the step is done, and with a server of one's own it isn't offered", () => {
    const on = first([host({ takesServices: true })], true);
    expect(on).toMatchObject({ state: "done", action: null, offersHost: false });
    expect(first([target(), host()], true)).toMatchObject({ state: "done", offersHost: false });
  });
});

describe("the steps", () => {
  test("a service with no server left to run on waits for the first step", () => {
    const steps = guideSteps(guide(service(false)), []);
    expect(steps.map((step) => [step.key, step.action])).toEqual([
      ["server", "add-server"],
      ["choose", null],
      ["live", null],
    ]);
  });

  test("nothing yet: add a server, and the rest waits", () => {
    expect(shape(guideSteps(guide(), []))).toEqual([
      ["server", "open", "add-server"],
      ["choose", "later", null],
      ["live", "later", null],
    ]);
  });

  test("a server that isn't ready is finished, not added again", () => {
    const steps = guideSteps(guide(), [target({ readiness: "setup_needed" })]);
    expect(steps[0]).toMatchObject({ state: "open", action: "finish-server" });
  });

  test("someone who can't add servers is told who can, without a button", () => {
    const steps = guideSteps(guide(null, false), []);
    expect(steps[0]).toMatchObject({ state: "open", action: null });
    expect(steps[0]?.detail).toContain("owner or admin");
  });

  test("a ready server: choose what to deploy", () => {
    expect(shape(guideSteps(guide(), [target()]))).toEqual([
      ["server", "done", null],
      ["choose", "open", "choose"],
      ["live", "later", null],
    ]);
  });

  test("a service that is deploying is followed, one that isn't live is opened", () => {
    const running = guideSteps(guide(service(true)), [target()]);
    expect(shape(running)[1]).toEqual(["choose", "done", null]);
    expect(running[2]).toMatchObject({
      state: "running",
      action: "follow",
      detail: "Shop is being deployed.",
    });
    const waiting = guideSteps(guide(service(false)), [target()]);
    expect(waiting[2]).toMatchObject({
      state: "open",
      action: "open-service",
      detail: "Shop isn't live yet.",
    });
  });

  test("only one step at a time asks for something", () => {
    const targets = [[], [target()], [target({ readiness: "setup_needed" })]];
    for (const list of targets) {
      for (const made of [null, service(false), service(true)]) {
        const open = guideSteps(guide(made), list).filter((step) => step.state === "open");
        expect(open.length).toBeLessThanOrEqual(1);
      }
    }
  });
});

describe("the choices", () => {
  const place = { projectId: "p1", environmentId: "e1" };

  test("each opens its own page of the project", () => {
    expect(GUIDE_CHOICES.map(({ key }) => guideChoicePath("acme", place, key))).toEqual([
      "/acme/dashboard/projects/p1/e1/new-application",
      "/acme/dashboard/projects/p1/e1/overview?add=template",
      "/acme/dashboard/projects/p1/e1/new-application?source=image",
    ]);
  });

  test("anything else isn't one", () => {
    expect(isGuideChoice("template")).toBe(true);
    for (const value of ["", "database", "constructor"]) expect(isGuideChoice(value)).toBe(false);
  });
});
