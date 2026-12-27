import { FakeRunner } from "./fake-runner.ts";
import type { ApiSession, Stack } from "./stack.ts";

/**
 * A signed-up owner's workspace with a pretend server (fake-runner.ts) and a running Postgres
 * database named "db" on it, for the flows that go through a service's Backups tab.
 */
export async function addBackupDatabase(
  stack: Stack,
  api: ApiSession,
): Promise<{ runner: FakeRunner; backupsPath: string; serviceId: string; environmentId: string }> {
  await api.call("POST", "/onboarding/workspace", { name: "Maya Lopez", workspaceName: "Acme" });
  await api.call("POST", "/onboarding/finish");
  const generated = await api.call<{ publicKey: string; privateKey: string }>(
    "POST",
    "/ssh-keys/generate",
    { type: "ed25519", name: "fake" },
  );
  const key = await api.call<{ key: { id: string } }>("POST", "/ssh-keys", {
    name: "fake",
    publicKey: generated.publicKey,
    privateKey: generated.privateKey,
  });
  const { server } = await api.call<{ server: { id: string } }>("POST", "/servers", {
    name: "Fake server",
    sshKeyId: key.key.id,
    address: "203.0.113.10",
    port: 22,
    sshUser: "root",
  });
  const join = await api.call<{ token: string }>("POST", `/servers/${server.id}/join-command`);
  const runner = await FakeRunner.join(stack.controlUrl, join.token);
  const deadline = Date.now() + 30_000;
  for (;;) {
    const view = await api.call<{ server: { readiness: string } }>("GET", `/servers/${server.id}`);
    if (view.server.readiness === "ready") break;
    if (Date.now() > deadline)
      throw new Error(`the fake server never became ready (${view.server.readiness})`);
    await Bun.sleep(300);
  }
  const { project, environmentId } = await api.call<{
    project: { id: string };
    environmentId: string;
  }>("POST", "/projects", { name: "storefront" });
  const { service } = await api.call<{ service: { id: string } }>(
    "POST",
    `/environments/${environmentId}/services`,
    { kind: "postgres", name: "db", serverId: server.id },
  );
  runner.services.add(service.id);
  return {
    runner,
    environmentId,
    serviceId: service.id,
    backupsPath: `/acme/dashboard/projects/${project.id}/${environmentId}/services/${service.id}/backups`,
  };
}
