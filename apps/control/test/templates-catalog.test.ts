import { describe, expect, test } from "bun:test";
import { appNameProblem, SERVICE_NAME_MAX, TEMPLATE_CATEGORIES } from "@nearzero/shared";
import {
  addressVariables,
  composeAddressNames,
  STACK_ADDRESS_VARIABLES,
  stackAddress,
} from "../src/compose-runtime/address.ts";
import {
  composeInventory,
  missingVariables,
  parseComposeFile,
  placeholderNames,
  servicesOf,
} from "../src/compose-runtime/model.ts";
import { planStack, webService } from "../src/compose-runtime/plan.ts";
import { composeWebService } from "../src/domains/hostnames.ts";
import { findTemplate, TEMPLATES, templateView } from "../src/templates/catalog.ts";
import { templateVariables } from "../src/templates/create.ts";

/**
 * The rules every template keeps (spec 56.2), checked for all of them, and how a stack's public
 * address is chosen (spec 56.4).
 */

const address = { url: "https://app.example.com", host: "app.example.com" };

function parsed(file: string) {
  const result = parseComposeFile(file);
  if (!result.ok) throw new Error(result.problem);
  return result;
}

for (const template of TEMPLATES) {
  describe(template.name, () => {
    const { model, warnings } = parsed(template.file);
    const services = servicesOf(model);
    const variables = templateVariables(template);

    test("runs on the Nearzero host and anywhere else without anyone's approval", () => {
      const plan = planStack({
        file: template.file,
        source: { type: "raw", composeFile: template.file } as never,
        appName: "shop-app-a1b2c3",
        serviceId: "svc",
        deploymentId: "dep",
        variables,
        routes: [],
        address,
        onHost: true,
      });
      if (!plan.ok) throw new Error(plan.problem);
      expect(warnings).toEqual([]);
      expect(plan.plan.findings).toEqual([]);
      expect(plan.plan.portProblems).toEqual([]);
      expect(plan.plan.missing).toEqual([]);
      expect(plan.plan.needsAddress).toBe(false);
    });

    test("every image has an exact version", () => {
      for (const [name, service] of services) {
        const image = String(service.image);
        expect(service.build, name).toBeUndefined();
        const tag = image.split(":")[1] ?? "";
        expect(tag, image).toMatch(/^v?\d+(\.\d+){1,3}(-[a-z0-9.-]+)?$/);
        expect(image).not.toContain("$");
      }
    });

    test("only the web service exposes a port, and none is published", () => {
      const exposing = services.filter(([, service]) => service.expose !== undefined);
      expect(exposing).toHaveLength(1);
      expect(services.filter(([, service]) => service.ports !== undefined)).toEqual([]);
      const web = webService(composeInventory(model, "x").services);
      expect(web?.name).toBe(exposing[0]?.[0] as string);
      const [port] = (exposing[0]?.[1].expose ?? []) as string[];
      expect(web?.port).toBe(Number(port));
      // The form and the domain step read the file before any deploy does.
      expect(composeWebService({ source: { type: "raw", composeFile: template.file } })?.name).toBe(
        web?.name as string,
      );
    });

    test("data is in named volumes, all declared and all used", () => {
      const declared = Object.keys((model.volumes ?? {}) as object);
      const used = new Set<string>();
      for (const [, service] of services) {
        for (const volume of (service.volumes ?? []) as unknown[]) {
          expect(typeof volume).toBe("string");
          const [source, target] = String(volume).split(":");
          expect(source).toMatch(/^[a-z][a-z0-9-]*$/);
          expect(target).toStartWith("/");
          used.add(source as string);
        }
      }
      expect([...used].sort()).toEqual(declared.sort());
    });

    test("every variable it uses is one it is given, and a password can't be blank", () => {
      const given = new Set([...Object.keys(template.secrets), ...STACK_ADDRESS_VARIABLES]);
      expect(missingVariables(model, given)).toEqual([]);
      for (const name of Object.keys(template.secrets)) {
        expect(template.file, name).toContain(`\${${name}:?}`);
        expect(template.file.replaceAll(`\${${name}:?}`, "")).not.toContain(`\${${name}`);
      }
      const names = placeholderNames(model).filter((name) => !given.has(name));
      // What is left has a default in the file.
      for (const name of names) expect(template.file).toContain(`\${${name}:-`);
    });

    test("restarts by itself, and waits for its database to be healthy", () => {
      for (const [name, service] of services) {
        // A step that runs once and ends doesn't restart; everything else always does.
        if (service.restart !== undefined)
          expect(["unless-stopped", "no"], name).toContain(service.restart as string);
        for (const [other, how] of Object.entries((service.depends_on ?? {}) as object)) {
          const target = services.find(([key]) => key === other)?.[1];
          if (how.condition === "service_healthy") expect(target?.healthcheck, other).toBeDefined();
          // Postgres also answers on its socket while it sets itself up, before it takes logins.
          const check = String((target?.healthcheck as { test?: unknown } | undefined)?.test ?? "");
          if (check.includes("pg_isready")) expect(check).toContain("-h 127.0.0.1");
        }
      }
      const web = services.find(([, service]) => service.expose !== undefined);
      expect(web?.[1].restart).toBe("unless-stopped");
    });

    test("is described in plain words", () => {
      const view = templateView(template);
      expect(TEMPLATE_CATEGORIES).toContain(view.category);
      expect(view.summary).toMatch(/^[A-Z].*\.$/);
      // One line in the picker, in every theme's font.
      expect(view.summary.length).toBeLessThanOrEqual(36);
      expect(view.firstVisit).toMatch(/^[A-Z].*\.$/);
      expect(view.website).toStartWith("https://");
      expect(template.name.length).toBeLessThanOrEqual(SERVICE_NAME_MAX);
      expect(appNameProblem(template.id)).toBeNull();
      expect(view.needsAddress).toBe(composeAddressNames(template.file).length > 0);
      expect(JSON.stringify(view)).not.toContain("services:");
      // A sentence that sends people to a variable names one that exists.
      for (const name of view.firstVisit.match(/\b[A-Z]+(?:_[A-Z]+)+\b/g) ?? []) {
        expect(template.file).toContain(name);
      }
    });
  });
}

describe("who gets in, and with what key (spec 56.2)", () => {
  const settings = (id: string) => {
    const template = findTemplate(id);
    if (!template) throw new Error(`no template ${id}`);
    const web = servicesOf(parsed(template.file).model).find(([, item]) => item.expose);
    return web?.[1].environment as Record<string, string>;
  };

  test("NocoDB takes people by invitation once it has its administrator", () => {
    expect(settings("nocodb").NC_INVITE_ONLY_SIGNUP).toBe("true");
    // Without a key the passwords of connected databases are kept as they are typed.
    expect(settings("nocodb").NC_CONNECTION_ENCRYPT_KEY).toBe("$" + "{ENCRYPT_KEY:?}");
  });

  test("Gitea's administrator approves every later account", () => {
    expect(settings("gitea").GITEA__service__REGISTER_MANUAL_CONFIRM).toBe("true");
    // Gitea ignores the approval when accounts are confirmed by email.
    expect(settings("gitea")).not.toHaveProperty("GITEA__service__REGISTER_EMAIL_CONFIRM");
  });

  test("Grafana never uses the key that is printed in its own code", () => {
    expect(settings("grafana").GF_SECURITY_SECRET_KEY).toBe("$" + "{SECRET_KEY:?}");
  });

  test("Vaultwarden, whose people sign up themselves, says how to close it", () => {
    expect(settings("vaultwarden").SIGNUPS_ALLOWED).toBe("$" + "{SIGNUPS_ALLOWED:-true}");
    expect(findTemplate("vaultwarden")?.firstVisit).toContain("SIGNUPS_ALLOWED");
  });
});

describe("the catalog", () => {
  test("has twenty apps, each once, and at least one per category", () => {
    expect(TEMPLATES).toHaveLength(20);
    expect(new Set(TEMPLATES.map((item) => item.id)).size).toBe(20);
    expect(new Set(TEMPLATES.map((item) => item.name)).size).toBe(20);
    expect(new Set(TEMPLATES.map((item) => item.category)).size).toBe(TEMPLATE_CATEGORIES.length);
    expect(findTemplate("ghost")?.name).toBe("Ghost");
    expect(findTemplate("nothing")).toBeNull();
    expect(findTemplate("constructor")).toBeNull();
  });

  test("values are new every time and have the form the app asks for", () => {
    const template = findTemplate("activepieces");
    if (!template) throw new Error("no template");
    const one = Object.fromEntries(templateVariables(template).map((v) => [v.name, v.value]));
    const two = Object.fromEntries(templateVariables(template).map((v) => [v.name, v.value]));
    expect(one.ENCRYPTION_KEY).toMatch(/^[0-9a-f]{32}$/);
    expect(one.JWT_SECRET).toMatch(/^[0-9a-f]{64}$/);
    expect(one.DB_PASSWORD).toMatch(/^[A-Za-z0-9]{20,}$/);
    for (const name of Object.keys(one)) expect(one[name]).not.toBe(two[name] as string);
  });
});

describe("a stack's public address (spec 56.4)", () => {
  const route = (host: string, more: object = {}) => ({ host, path: "/", https: true, ...more });

  test("none without a hostname", () => {
    expect(stackAddress([], "web")).toBeNull();
    expect(addressVariables(null)).toEqual([]);
  });

  test("a person's domain comes before an automatic one, and the oldest first", () => {
    expect(
      stackAddress(
        [
          route("auto.example.com", { automatic: true }),
          route("shop.example.com"),
          route("www.example.com"),
        ],
        "web",
      ),
    ).toEqual({ url: "https://shop.example.com", host: "shop.example.com" });
  });

  test("the web service's comes before another inner service's", () => {
    const routes = [
      route("admin.example.com", { composeService: "admin" }),
      route("auto.example.com", { composeService: "web", automatic: true }),
    ];
    expect(stackAddress(routes, "web")?.host).toBe("auto.example.com");
    expect(stackAddress(routes.slice(0, 1), "web")?.host).toBe("admin.example.com");
  });

  test("a whole hostname comes before a path on one, and a path is part of the address", () => {
    const path = route("example.com", { path: "/blog/" });
    expect(stackAddress([path, route("blog.example.com")], "web")?.url).toBe(
      "https://blog.example.com",
    );
    expect(stackAddress([path], "web")?.url).toBe("https://example.com/blog");
  });

  test("the service's own variable wins, and a file without an address says so", () => {
    const file = `services:
  web:
    image: nginx:1.29
    environment:
      URL: \${NEARZERO_URL}
`;
    const plan = (variables: { name: string; value: string }[], given: typeof address | null) => {
      const result = planStack({
        file,
        source: { type: "raw", composeFile: file } as never,
        appName: "x-a1b2c3",
        serviceId: "svc",
        deploymentId: "dep",
        variables,
        routes: [],
        address: given,
        onHost: false,
      });
      if (!result.ok) throw new Error(result.problem);
      return result.plan;
    };
    expect(plan([], null)).toMatchObject({ needsAddress: true, missing: [] });
    expect(plan([], address)).toMatchObject({ needsAddress: false, missing: [] });
    expect(plan([], address).envFile).toContain("https://app.example.com");
    const own = plan([{ name: "NEARZERO_URL", value: "https://own.example.com" }], address);
    expect(own.envFile).toContain("https://own.example.com");
    expect(own.envFile).not.toContain("https://app.example.com");
  });

  test("an address that switches an option on is found once it is known", () => {
    const file = `services:
  web:
    image: nginx:1.29
    pid: \${NEARZERO_HOST:+host}
`;
    const findings = (given: typeof address | null) => {
      const result = planStack({
        file,
        source: { type: "raw", composeFile: file } as never,
        appName: "x-a1b2c3",
        serviceId: "svc",
        deploymentId: "dep",
        variables: [],
        routes: [],
        address: given,
        onHost: true,
      });
      if (!result.ok) throw new Error(result.problem);
      return result.plan.findings.length;
    };
    expect(findings(address)).toBeGreaterThan(0);
  });
});
