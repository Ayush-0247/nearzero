import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { totpCode, totpStep } from "../src/security/totp.ts";
import {
  addMemberThroughInvitation,
  type Browser,
  CONSOLE_URL,
  createHarness,
  type Harness,
  INSTANCE_RESEND,
  PASSWORD,
  personIdOf,
  setUpNamedOwner,
} from "./support/harness.ts";

// Throwaway databases can take seconds to create and migrate on a busy machine.
setDefaultTimeout(120_000);

/** Other people's accounts (spec 60): added again, named, and given a new password. */

let h: Harness;
let owner: Browser;

beforeAll(async () => {
  h = await createHarness({ instanceEmail: INSTANCE_RESEND });
});

afterAll(async () => {
  await h.drop();
});

beforeEach(async () => {
  await h.reset();
  h.services.instanceEmail = INSTANCE_RESEND;
  owner = await setUpNamedOwner(h);
});

const NEW_PASSWORD = "Generated-Pass-123";
const id = (email: string) => personIdOf(h, email);

function add(by: Browser, email: string, more: Record<string, unknown> = {}) {
  return by.post("/workspace/members", { email, role: "member", password: NEW_PASSWORD, ...more });
}

async function people() {
  return Number(
    (
      await h.test.db
        .selectFrom("person")
        .select((eb) => eb.fn.countAll().as("count"))
        .executeTakeFirstOrThrow()
    ).count,
  );
}

async function secondWorkspace(by: Browser, name: string): Promise<string> {
  const made = await by.post("/workspaces", { name });
  await by.post(`/workspaces/${made.body.workspace.id}/switch`);
  return made.body.workspace.id;
}

describe("adding someone who was removed (spec 60.1)", () => {
  test("gives them their account back with the new password, role and policies", async () => {
    const policy = await owner.post("/workspace/policies", { name: "Developers" });
    const first = await add(owner, "pat@example.com", { role: "admin" });
    expect(first.status).toBe(201);
    const patId = await id("pat@example.com");
    const before = h.browser();
    await before.signIn("pat@example.com", NEW_PASSWORD);
    await owner.delete(`/workspace/members/${patId}`);
    const count = await people();

    const again = await add(owner, "Pat@Example.com", {
      name: "Pat Rivera",
      password: "Another-Pass-456",
      policyIds: [policy.body.policy.id],
    });
    expect(again.status).toBe(201);
    expect(again.body.signIn).toEqual({ address: CONSOLE_URL, email: "pat@example.com" });
    expect(again.body.member).toMatchObject({
      person: { id: patId, name: "Pat Rivera" },
      role: "member",
      access: { policies: [{ name: "Developers" }] },
    });
    expect(await people()).toBe(count);

    // Whoever was still signed in is out, the old password is gone and the new one works.
    expect((await before.get("/me")).status).toBe(401);
    expect((await h.browser().signIn("pat@example.com", NEW_PASSWORD)).status).toBe(401);
    const pat = h.browser();
    const signedIn = await pat.signIn("pat@example.com", "Another-Pass-456");
    expect(signedIn.body.next).toEqual({ kind: "home" });
    expect((await pat.get("/workspace")).body.workspace.name).toBe("Acme Inc.");
    const events = await owner.get("/audit-events?area=people");
    expect(events.body.events[0].summary).toBe("Added pat@example.com as Member with a password");
  });

  test("starts them fresh: two-factor and a waiting email change don't come back", async () => {
    const mia = await addMemberThroughInvitation(h, owner, "mia@example.com");
    const miaId = await id("mia@example.com");
    const setup = await mia.post("/me/two-factor/setup", { password: PASSWORD });
    const code = totpCode(setup.body.secret, totpStep(Date.now()));
    expect((await mia.post("/me/two-factor/enable", { code })).status).toBe(200);
    const asked = await mia.post("/me/email", {
      email: "new@example.com",
      currentPassword: PASSWORD,
    });
    expect(asked.status).toBe(200);
    await owner.delete(`/workspace/members/${miaId}`);
    const added = await add(owner, "mia@example.com");
    expect(added.status).toBe(201);
    // Without a new name, theirs stays.
    expect(added.body.member.person.name).toBe("Mia Member");
    const signIn = await h.browser().signIn("mia@example.com", NEW_PASSWORD);
    expect(signIn.body.status).toBe("signed_in");
    const waiting = await h.test.db
      .selectFrom("email_confirmation")
      .select("email")
      .where("person_id", "=", miaId)
      .execute();
    expect(waiting).toHaveLength(0);
  });

  test("two adds at once make one member, and the second says so", async () => {
    await add(owner, "pat@example.com");
    await owner.delete(`/workspace/members/${await id("pat@example.com")}`);
    for (const email of ["pat@example.com", "brand-new@example.com"]) {
      const replies = await Promise.all([add(owner, email), add(owner, email)]);
      expect(replies.map((reply) => reply.status).sort()).toEqual([201, 409]);
      const refused = replies.find((reply) => reply.status === 409);
      expect(refused?.body.error.fields).toEqual({ email: "They're already in this workspace." });
    }
  });

  test("a waiting invitation is closed, so signing in goes straight to the workspace", async () => {
    await owner.post("/workspace/invitations", { email: "pat@example.com", role: "member" });
    await add(owner, "pat@example.com", { name: "Pat" });
    expect((await owner.get("/workspace/invitations")).body.invitations).toEqual([]);
    const signIn = await h.browser().signIn("pat@example.com", NEW_PASSWORD);
    expect(signIn.body.next).toEqual({ kind: "home" });
  });

  test("an account in use somewhere else is never taken over", async () => {
    // Mia is in a second workspace too.
    const mia = await addMemberThroughInvitation(h, owner, "mia@example.com");
    const acme = (await owner.get("/workspace")).body.workspace.id;
    const miaId = await id("mia@example.com");
    const otherId = await secondWorkspace(owner, "Other");
    const token = await owner.post("/workspace/invitations", {
      email: "mia@example.com",
      role: "member",
    });
    const link = new URL(token.body.delivery.link).searchParams.get("token");
    expect(link).toBeTruthy();
    await h.test.db
      .insertInto("membership")
      .values({ workspace_id: otherId, person_id: miaId, role: "member" })
      .execute();
    await owner.post(`/workspaces/${acme}/switch`);
    await owner.delete(`/workspace/members/${miaId}`);
    const refused = await add(owner, "mia@example.com");
    expect(refused.status).toBe(409);
    expect(refused.body.error.fields.email).toContain("Choose Send invitation");
    expect((await mia.get("/me")).status).toBe(200);
    expect((await h.browser().signIn("mia@example.com")).body.status).toBe("signed_in");
  });

  test("nor one whose own workspace has something in it", async () => {
    await addMemberThroughInvitation(h, owner, "mia@example.com");
    const miaId = await id("mia@example.com");
    const own = await h.test.db
      .selectFrom("workspace")
      .select("id")
      .where("created_by", "=", miaId)
      .executeTakeFirstOrThrow();
    await owner.delete(`/workspace/members/${miaId}`);
    const project = await h.test.db
      .insertInto("project")
      .values({ workspace_id: own.id, name: "Mine", created_by: miaId })
      .returning("id")
      .executeTakeFirstOrThrow();
    expect((await add(owner, "mia@example.com")).status).toBe(409);
    await h.test.db.deleteFrom("project").where("id", "=", project.id).execute();
    expect((await add(owner, "mia@example.com")).status).toBe(201);
  });

  test("someone who is in the workspace is pointed to Reset password", async () => {
    await add(owner, "pat@example.com");
    const twice = await add(owner, "pat@example.com");
    expect(twice.status).toBe(409);
    expect(twice.body.error.message).toBe(
      "pat@example.com is already in this workspace. To give them a new password, choose Reset password in their menu.",
    );
    const self = await add(owner, "owner@example.com");
    expect(self.status).toBe(409);
  });
});

describe("names (spec 60.2)", () => {
  test("a name given while adding skips the question at the first sign-in", async () => {
    const added = await add(owner, "pat@example.com", { name: "  Pat   de la Cruz " });
    expect(added.body.member.person).toMatchObject({
      name: "Pat de la Cruz",
      firstName: "Pat",
      lastName: "de la Cruz",
    });
    const signIn = await h.browser().signIn("pat@example.com", NEW_PASSWORD);
    expect(signIn.body.next).toEqual({ kind: "home" });
    expect((await add(owner, "long@example.com", { name: "x".repeat(101) })).status).toBe(400);
    const blank = await add(owner, "blank@example.com", { name: "  " });
    expect(blank.body.member.person.name).toBe("blank@example.com");
  });

  test("can be given later, by whoever stands above them", async () => {
    await add(owner, "pat@example.com");
    await add(owner, "ada@example.com", { role: "admin", name: "Ada" });
    await add(owner, "eve@example.com", { role: "admin", name: "Eve" });
    const patId = await id("pat@example.com");
    const named = await owner.put(`/workspace/members/${patId}/name`, { name: "Pat Rivera" });
    expect(named.body).toEqual({ name: "Pat Rivera", message: "Saved. They're Pat Rivera now." });
    const signIn = await h.browser().signIn("pat@example.com", NEW_PASSWORD);
    expect(signIn.body.next).toEqual({ kind: "home" });

    const ada = h.browser();
    await ada.signIn("ada@example.com", NEW_PASSWORD);
    const rename = async (by: Browser, email: string) =>
      (await by.put(`/workspace/members/${await id(email)}/name`, { name: "New Name" })).status;
    expect(await rename(ada, "pat@example.com")).toBe(200);
    expect(await rename(ada, "eve@example.com")).toBe(403);
    expect(await rename(ada, "owner@example.com")).toBe(403);
    expect(await rename(owner, "owner@example.com")).toBe(403);
    expect((await owner.put(`/workspace/members/${patId}/name`, { name: " " })).status).toBe(400);
  });
});

describe("a new password for someone (spec 60.3)", () => {
  const reset = async (by: Browser, email: string, password = "Another-Pass-456") =>
    by.put(`/workspace/members/${await id(email)}/password`, { password });

  test("replaces theirs, signs them out, unlocks them and tells them", async () => {
    const mia = await addMemberThroughInvitation(h, owner, "mia@example.com");
    const locked = h.browser();
    for (let i = 0; i < 12; i++) await locked.signIn("mia@example.com", "wrong password");
    expect((await locked.signIn("mia@example.com")).status).toBe(429);
    h.outside.emails.length = 0;

    const done = await reset(owner, "mia@example.com");
    expect(done.status).toBe(200);
    expect(done.body).toMatchObject({
      name: "Mia Member",
      signIn: { address: CONSOLE_URL, email: "mia@example.com" },
    });
    expect(JSON.stringify(done.body)).not.toContain("Another-Pass-456");
    expect((await mia.get("/me")).status).toBe(401);
    expect((await locked.signIn("mia@example.com", "Another-Pass-456")).body.status).toBe(
      "signed_in",
    );
    expect((await h.browser().signIn("mia@example.com", PASSWORD)).status).toBe(401);
    await Bun.sleep(50);
    expect(h.outside.lastEmailTo("mia@example.com")?.subject).toBe(
      "Your Nearzero password was reset",
    );
    const events = await owner.get("/audit-events?area=security");
    expect(events.body.events[0].summary).toBe(
      "Gave Mia Member a new password and signed them out",
    );
    expect(JSON.stringify(events.body)).not.toContain("Another-Pass-456");
  });

  test("follows the password rules", async () => {
    await addMemberThroughInvitation(h, owner, "mia@example.com");
    for (const bad of ["short", " spaced password", "x".repeat(129)]) {
      const reply = await reset(owner, "mia@example.com", bad);
      expect(reply.status).toBe(400);
      expect(reply.body.error.fields.password).toBeTruthy();
    }
  });

  test("not for yourself, the owner, an equal, or by a member", async () => {
    const mia = await addMemberThroughInvitation(h, owner, "mia@example.com");
    const ada = await addMemberThroughInvitation(h, owner, "ada@example.com", { role: "admin" });
    await addMemberThroughInvitation(h, owner, "eve@example.com", { role: "admin" });
    expect((await reset(owner, "owner@example.com")).status).toBe(403);
    expect((await reset(ada, "owner@example.com")).status).toBe(403);
    expect((await reset(ada, "eve@example.com")).status).toBe(403);
    expect((await reset(mia, "ada@example.com")).status).toBe(403);
    expect((await reset(ada, "mia@example.com")).status).toBe(200);
    expect((await reset(owner, "eve@example.com")).status).toBe(200);
    const list = (await ada.get("/workspace/members")).body.members as {
      person: { email: string };
      can: Record<string, boolean>;
    }[];
    const can = Object.fromEntries(list.map((item) => [item.person.email, item.can]));
    expect(can["mia@example.com"]).toEqual({
      name: true,
      password: true,
      email: false,
      twoFactor: false,
    });
    for (const email of ["owner@example.com", "eve@example.com", "ada@example.com"]) {
      expect(Object.values(can[email] ?? {})).toEqual([false, false, false, false]);
    }
  });

  test("owning a second workspace gives nobody a way to the server's own administrators", async () => {
    // Ada administers the server and owns another workspace, where the server's owner is a member.
    const ada = await addMemberThroughInvitation(h, owner, "ada@example.com", { role: "admin" });
    await addMemberThroughInvitation(h, owner, "eve@example.com", { role: "admin" });
    const side = await secondWorkspace(ada, "Side");
    for (const email of ["owner@example.com", "eve@example.com"]) {
      await h.test.db
        .insertInto("membership")
        .values({ workspace_id: side, person_id: await id(email), role: "member" })
        .execute();
    }
    h.services.instanceEmail = null;
    for (const email of ["owner@example.com", "eve@example.com"]) {
      const path = `/workspace/members/${await id(email)}`;
      expect((await ada.put(`${path}/password`, { password: "Another-Pass-456" })).status).toBe(
        403,
      );
      expect((await ada.put(`${path}/name`, { name: "Someone" })).status).toBe(403);
      expect((await ada.put(`${path}/email`, { email: "mine@example.com" })).status).toBe(403);
      const twoFactor = await ada.post(`${path}/reset-two-factor`, { password: PASSWORD });
      expect(twoFactor.status).toBe(403);
    }
    expect((await h.browser().signIn("owner@example.com")).body.status).toBe("signed_in");
  });

  test("nor to someone's work in a workspace you don't manage", async () => {
    await addMemberThroughInvitation(h, owner, "mia@example.com");
    const ada = await addMemberThroughInvitation(h, owner, "ada@example.com", { role: "admin" });
    const acme = (await owner.get("/workspace")).body.workspace.id;
    const side = await secondWorkspace(owner, "Side");
    await h.test.db
      .insertInto("membership")
      .values({ workspace_id: side, person_id: await id("mia@example.com"), role: "member" })
      .execute();
    await owner.post(`/workspaces/${acme}/switch`);
    const refused = await reset(ada, "mia@example.com");
    expect(refused.status).toBe(403);
    expect(refused.body.error.message).toContain("a workspace you don't manage");
    // So the list doesn't offer it, and still offers what isn't refused.
    const canOf = async (viewer: Browser) =>
      (
        (await viewer.get("/workspace/members")).body.members as {
          person: { email: string };
          can: Record<string, boolean>;
        }[]
      ).find((item) => item.person.email === "mia@example.com")?.can;
    expect(await canOf(ada)).toMatchObject({ name: true, password: false });
    expect(await canOf(owner)).toMatchObject({ name: true, password: true });
    // Whoever stands above them in both may.
    expect((await reset(owner, "mia@example.com")).status).toBe(200);
  });
});
