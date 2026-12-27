import { describe, expect, test } from "bun:test";
import {
  createDestinationRequestSchema,
  endpointProblem,
  PROVIDER_ORDER,
  PROVIDER_PRESETS,
} from "@nearzero/shared";
import {
  destinationBody,
  endpointFor,
  regionMissing,
  serverName,
  shownFields,
  tidyEndpoint,
} from "../src/lib/destination-form.ts";

const typed = {
  endpoint: "https://s3.example.com",
  bucket: " acme-backups ",
  region: "eu-central-1",
  accessKeyId: "KEY",
  secretAccessKey: "SECRET",
  account: "acmebackups",
  container: "nightly",
  accountKey: Buffer.alloc(64, 1).toString("base64"),
  host: "backup.example.com",
  port: "23",
  user: "backup",
  folder: "/srv/backups",
  password: " pass word ",
  privateKey: "-----BEGIN OPENSSH PRIVATE KEY-----",
  hostKey: "ssh-ed25519 AAAA",
};

describe("what the destination dialog asks (spec 59.1)", () => {
  test("each place shows only what it needs", () => {
    const shown = Object.fromEntries(
      PROVIDER_ORDER.map((provider) => {
        const { kind, endpoint, region } = shownFields(provider);
        return [provider, [kind, endpoint && "endpoint", region && "region"].filter(Boolean)];
      }),
    );
    expect(shown).toEqual({
      aws: ["s3", "region"],
      "cloudflare-r2": ["s3", "endpoint"],
      "google-cloud": ["s3"],
      "azure-blob": ["azure"],
      "backblaze-b2": ["s3", "endpoint"],
      digitalocean: ["s3", "region"],
      hetzner: ["s3", "region"],
      wasabi: ["s3", "region"],
      scaleway: ["s3", "region"],
      akamai: ["s3", "region"],
      minio: ["s3", "endpoint", "region"],
      other: ["s3", "endpoint", "region"],
      sftp: ["sftp"],
    });
  });

  test("a saved address its provider's fields wouldn't give is shown, so it can be changed", () => {
    const usual = { endpoint: "https://s3.eu-west-1.amazonaws.com", region: "eu-west-1" };
    expect(shownFields("aws", usual).endpoint).toBe(false);
    expect(
      shownFields("aws", { ...usual, endpoint: "https://vpce-1.s3.eu-west-1.vpce.amazonaws.com" })
        .endpoint,
    ).toBe(true);
    // Added before 1.4.13, when the region could stay "auto".
    expect(
      shownFields("aws", { endpoint: "https://s3.us-east-1.amazonaws.com", region: "auto" })
        .endpoint,
    ).toBe(true);
    const r2 = { endpoint: "https://abc123.r2.cloudflarestorage.com", region: "auto" };
    expect(shownFields("cloudflare-r2", r2).region).toBe(false);
    expect(shownFields("cloudflare-r2", { ...r2, region: "weur" }).region).toBe(true);
  });

  test("the address follows from the region, and the region has to be named", () => {
    expect(endpointFor("aws", " EU-Central-1 ")).toBe("https://s3.eu-central-1.amazonaws.com");
    expect(endpointFor("hetzner", "nbg1")).toBe("https://nbg1.your-objectstorage.com");
    expect(endpointFor("digitalocean", "ams3")).toBe("https://ams3.digitaloceanspaces.com");
    expect(endpointFor("google-cloud", "")).toBe("https://storage.googleapis.com");
    expect(endpointFor("cloudflare-r2", "auto")).toBeNull();
    expect(regionMissing("aws", "")).toBe("Enter the bucket's region, like us-east-1.");
    expect(regionMissing("hetzner", "Auto")).toBe("Enter the bucket's region, like fsn1.");
    expect(regionMissing("aws", "eu-west-1")).toBeNull();
    expect(regionMissing("minio", "")).toBeNull();
    // Every provider's own example gives an address that works.
    for (const provider of PROVIDER_ORDER) {
      const { endpointOf, region } = PROVIDER_PRESETS[provider];
      if (!endpointOf) continue;
      expect(endpointFor(provider, region)).toBe(PROVIDER_PRESETS[provider].endpoint);
      expect(endpointProblem(endpointFor(provider, region) ?? "")).toBeNull();
    }
  });

  test("an endpoint is taken the way providers show it", () => {
    expect(tidyEndpoint("backblaze-b2", " s3.us-west-004.backblazeb2.com/ ", "acme")).toEqual({
      endpoint: "https://s3.us-west-004.backblazeb2.com",
      bucket: "acme",
    });
    // Cloudflare's bucket page shows the address with the bucket on the end.
    const r2 = "https://abc123.r2.cloudflarestorage.com";
    expect(tidyEndpoint("cloudflare-r2", `${r2}/acme`, "")).toEqual({
      endpoint: r2,
      bucket: "acme",
    });
    expect(tidyEndpoint("cloudflare-r2", `${r2}/acme`, "acme").endpoint).toBe(r2);
    expect(tidyEndpoint("cloudflare-r2", `${r2}/acme`, "other")).toEqual({
      endpoint: `${r2}/acme`,
      bucket: "other",
    });
    expect(tidyEndpoint("minio", "http://minio.internal:9000/", "")).toEqual({
      endpoint: "http://minio.internal:9000",
      bucket: "",
    });
    expect(tidyEndpoint("other", "https://files.example.com/s3", "")).toEqual({
      endpoint: "https://files.example.com/s3",
      bucket: "",
    });
    expect(tidyEndpoint("other", "  ", "acme")).toEqual({ endpoint: "", bucket: "acme" });
  });

  test("only the fields of its own kind are sent, and the API takes them", () => {
    const aws = destinationBody("aws", typed, shownFields("aws"));
    expect(aws).toEqual({
      provider: "aws",
      endpoint: "https://s3.eu-central-1.amazonaws.com",
      bucket: "acme-backups",
      region: "eu-central-1",
      accessKeyId: "KEY",
      secretAccessKey: "SECRET",
    });
    // What a hidden field still holds is never sent.
    const google = destinationBody("google-cloud", typed, shownFields("google-cloud"));
    expect(google).toMatchObject({ endpoint: "https://storage.googleapis.com", region: "auto" });
    const azure = destinationBody("azure-blob", typed, shownFields("azure-blob"));
    expect(Object.keys(azure)).toEqual(["provider", "account", "container", "accountKey"]);
    const sftp = destinationBody("sftp", { ...typed, signIn: "password" }, shownFields("sftp"));
    // A password goes as typed, spaces and all.
    expect(sftp).toMatchObject({ port: "23", password: " pass word ", privateKey: "" });
    expect(sftp).not.toHaveProperty("bucket");
    expect(destinationBody("sftp", { ...typed, signIn: "key" }, shownFields("sftp"))).toMatchObject(
      { password: "", privateKey: typed.privateKey },
    );
    for (const body of [aws, google, azure]) {
      expect(createDestinationRequestSchema.safeParse({ name: "Offsite", ...body }).success).toBe(
        true,
      );
    }
  });

  test("a server's key belongs to its address and port", () => {
    expect(serverName(" Backup.Example.com. ", "")).toBe("backup.example.com:22");
    expect(serverName("backup.example.com", "23")).toBe("backup.example.com:23");
  });
});
