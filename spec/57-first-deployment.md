# 57. The first deployment (2026-12-27)

After the setup a new workspace is empty, and the way to a running app goes through three pages: a server, a project, a service. This file adds one card that leads through it, and one short thank you once it worked. It builds on the setup in [49-company-sign-in-audit-and-guided-setup.md](49-company-sign-in-audit-and-guided-setup.md).

## 57.1 The card

- It is on the Projects page and nowhere else, above the list, while the workspace has never had a successful deployment.
- Three steps, in order: **Add a server**, **Choose what to deploy**, **Watch it go live**. A finished step has a tick. The first open one has its button; the later ones are only named.
- The steps come from what is there, never from clicks:

| Step | Done when | Its button |
| --- | --- | --- |
| Add a server | A server the person can use is ready for apps | "Add server", or "Continue setup" when there is one that isn't ready |
| Choose what to deploy | An app or a Compose service was created | "From Git", "Template" and "Docker image" |
| Watch it go live | A deployment succeeded; the card is gone by then | "Follow the deployment", or "Open the service" when the last one failed or none was started |

- Choosing what to deploy needs a project. With none, Nearzero makes one called "My first project" and goes on. With one or more, it uses the newest one the person can add services to.
- The card shows only what the person may do. Someone who can't add servers reads that an administrator has to, and someone who can't create anything doesn't see the card.
- **Dismiss** hides it for that person in that workspace, for good. It also goes for everyone once a deployment succeeded, and doesn't come back when that service is deleted.
- While it is shown, it takes the place of the page's "No projects found" message.
- A database doesn't count as the first deployment: it has no address to open.

## 57.2 The thank you

- After the workspace's first successful deployment of an app or a Compose service, the person who asked for it sees one small note: "Your first deployment went live. If Nearzero helps you, a star on GitHub helps others find it.", with **Star on GitHub**.
- The button is an ordinary link to the public repository, in a new tab. Nearzero doesn't contact GitHub, doesn't count stars and sends nothing anywhere.
- It is shown on the project pages, in the page's own flow at the bottom of the content. It never covers anything, on a phone neither, and isn't part of any dialog.
- Clicking the button or closing the note ends it for that person, on the whole install, in every workspace.
- Only the first deployment counts, only for the person who asked for it, and only for 30 days after it. A deployment started by a push has nobody to thank.
- A workspace that already had a successful deployment before this version never shows it.

## 57.3 What is stored

- One row per person for what they dismissed: the card per workspace, the note once. It goes with the person or the workspace.
- On each workspace, when its first deployment succeeded and who asked for it. The update fills in the date for workspaces that already have one, without a person.

## Acceptance

1. A new workspace shows the card with "Add server". Once the server is ready the first step has its tick without anyone clicking it.
2. "From Git" in a workspace without a project opens the new application page in "My first project".
3. A failed first deployment leaves the card, leading to the service. A successful one removes it for everyone.
4. Dismissing it hides it after signing in again and on another device, for that person only.
5. The person who deployed first sees the note once. After closing it, or clicking its button, it never comes back, in another workspace neither.
6. Updating an install that already runs apps shows neither the card nor the note.
