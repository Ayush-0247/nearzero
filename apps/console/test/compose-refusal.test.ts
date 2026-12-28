import { describe, expect, test } from "bun:test";
import { refusalNextStep } from "../src/lib/compose-rules.ts";

describe("what to do about options somebody has to approve", () => {
  test("the options are named once, in the list", () => {
    expect(
      refusalNextStep(
        "This Compose file uses options that reach past its own containers (docker socket). Ask an owner or administrator of this workspace to deploy it once. After that you can deploy it yourself.",
      ),
    ).toBe(
      "Ask an owner or administrator of this workspace to deploy it once. After that you can deploy it yourself.",
    );
  });

  test("a refusal in other words is shown whole", () => {
    expect(refusalNextStep("Ask an administrator.")).toBe("Ask an administrator.");
  });
});
