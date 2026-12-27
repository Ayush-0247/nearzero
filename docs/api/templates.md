# Templates API (1.4.12)

A catalog of ready apps, each a Compose file with its passwords and address filled in. Implements spec 56.

Conventions (errors, cookies, `Cache-Control: no-store`) are those of [identity.md](identity.md). What a template creates is an ordinary Compose service: its settings, variables and copies are those of [projects.md](projects.md), its deploys and address those of [compose.md](compose.md). Code: `apps/control/src/templates/` (`files/*.yml` the Compose files, `catalog.ts` the list, `create.ts`, `routes.ts`), `apps/control/src/compose-runtime/address.ts`; shapes in `packages/shared/src/template-rules.ts` and `templates.ts`; the console's `components/projects/TemplateDialogs.astro`, `client/templates.ts` and the logos in `public/templates/`.

## Endpoints

| Endpoint | Body | Response |
| --- | --- | --- |
| `GET /templates` | | `{ templates: TemplateView[] }`, in the order the picker shows them. Anyone in the workspace. |
| `POST /environments/:environmentId/templates` | `{ templateId, name, serverId, hostname? }` | 201 `{ service, alsoAddedTo, notAddedTo, message, notes, deployment: { id } \| null }`: the answer of creating a service ([projects.md](projects.md)), and the deploy that was started |

```ts
interface TemplateView {
  id: string;                // "uptime-kuma"
  name: string;
  summary: string;           // one line
  category: "websites" | "files" | "automation" | "analytics" | "developer";
  website: string;
  memory: string | null;     // "2 GB", when its makers ask for a lot
  needsAddress: boolean;     // it can't start without a hostname
  firstVisit: string;        // "Sign in as admin with ADMIN_PASSWORD from Variables."
}
```

**Creating one** needs what creating a Compose service needs: "Create services", with the environment and the server in scope. Everything is checked before anything is saved, so a refusal leaves nothing behind:

- An unknown template: 400, `fields.templateId`.
- `hostname` needs the right to add hostnames, and is checked as in [domains.md](domains.md): its form, whether it is free, and whether it points at the server. It is added to the service at `/`.
- Without `hostname`, a template that `needsAddress` on a server that gives no automatic hostname: 400, `fields.hostname`, "This server has no automatic hostname, and the app needs its address to start. Enter a domain that points at the server." `GET /environments/:id/hostname-preview?serverId=` says beforehand whether a server gives one (`source: "none"` when it doesn't).

Then the service is created with the template's file as its pasted Compose file, its first visit sentence as its description, and a new random value for every password and key, saved as the service's variables. The copies in the project's other environments get values of their own. The answer never holds a value; `POST /services/:id/variables/reveal` shows them to whoever may see the service's variables.

The deploy needs the right to deploy. Without it, or when it can't start, `deployment` is null and a note says why ("It isn't deployed yet: …"). A hostname that was taken in between is a note too, and the service stays.

The audit log has "service.created" with the template's name, then the deploy request.

## Adding a template

1. Add `files/<id>.yml`: exact image versions for amd64 and arm64, named volumes, one service with `expose`, no `ports`, no mounts from the server. A database is waited for over the network (`pg_isready -h 127.0.0.1`), since it also answers on its socket while it is being set up. An app that starts with a password everyone knows gets a step that sets one of its own first (`umami.yml`). Write passwords and keys as `${NAME:?}`, and the address as `${NEARZERO_URL}` or `${NEARZERO_HOST}`.
2. Add its entry to `catalog.ts`, with each password and key under `secrets` and the form the app accepts (`password`, `hex-32` or `hex-64`).
3. Add a logo to the console's `public/templates/<id>.svg` and its id to `LOGOS` in `lib/templates.ts`, when its license allows it. Without one the picker shows the first letter.
4. Add what it answers to `ANSWERS` in `e2e/templates/templates.e2e.ts`, then run it: `NZ1_E2E_TEMPLATES=<id> bun run --cwd e2e test:templates`.

`apps/control/test/templates-catalog.test.ts` checks the rules of spec 56.2 for every file.

## Tests

`apps/control/test/templates-catalog.test.ts` (the files and the rules they keep), `apps/control/test/templates.test.ts` (the API on a pretend server: passwords, copies, addresses, refusals, rights), `apps/control/test/agent/templates.test.ts` (the Agent's two tools), `apps/console/test/templates.test.ts` (logos and search), and `e2e/templates/templates.e2e.ts` (every template deployed and answering on a real Docker).
