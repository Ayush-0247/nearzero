# 67. One layout for every page (2026-12-29)

The owner's requests after using 1.4.16: no green dot beside Analytics, and every page in the console and in Settings laid out the same way: the heading, a line under it, the page's parts as underlined tabs across the page, then what narrows it. This file replaces what 21.10 says about title strips and toolbars, what 21.15 and 61.2 say about where switchers sit and how they look, 42.1's 14px headings, 66.15 on sentences under headings, and the order of the toolbar in 66.15.

## 67.1 The heading

- Every page starts with its title, in the title font at the page size (16px, 22px in Dusk), service, deployment and preview pages included.
- **One line under it** says what the page is for, in 12px dim text: one short sentence a person who has never opened the page understands. All of them are in `apps/console/src/lib/page-texts.ts`. Anything longer stays behind the ⓘ beside the title.
- The page's main button and its ⋯ menu are across from the title, on its line. So are "Last refreshed" and Refresh.
- A page opened from another one has a back arrow **on the title's own line**, before it: a service, a Compose service, a deployment, a preview, New application, a server's Traefik files.
- Nothing is drawn around the heading: no strip and no line under it. The titles of the menu beside it ("Settings", the project's name) are on the same line as the page's.

## 67.2 The parts of a page

- A page in parts has them as **tabs under the heading**: words over a thin line as wide as the page. The open one is brighter, with a line under it in the accent that fades out at both ends. Choosing another one slides that line there.
- This is how all of them look: Analytics, a project's Logs, Servers, Domains, Firewall, Members & access, About Nearzero, a service's sections, a server's window, a Source card's providers and the Agent's forms.
- What belongs to every part is at the right of the tabs (the Firewall's state). On phones it is under them.
- A tab's count follows what is added or removed on the page, without a reload.
- Phones: nothing beside a name squeezes it out. A Compose page's server and status go under its name, a preview keeps its number and shortens the app's name, and a boxed switch in a line of controls takes a line of its own above the search.
- Phones: tabs that don't fit scroll sideways inside their own line. The project's menu there (Overview, Services, Logs) looks as Settings' menu does, so it isn't taken for the page's tabs.
- The boxed switch stays for small choices inside a toolbar: All, Errors and Warnings over a log, and the range of the Firewall's Traffic.
- Someone who may not see a page's parts has no tabs and no line where they would be.

## 67.3 What narrows a page

- Under the tabs, or under the heading when there are none, is one line of controls as tall as a button. **What the page shows is at the left**: the time on Analytics and Logs, the service on App output. A small search and the filters are at the right.
- A list with a search and filters only has its search at the left and the filters at the right: Projects, Deployments, Tasks, Servers, Domains, Audit log.
- Every search over a list is as wide as the others (240px), and narrower where there is less room.
- Members & access: the filter and **Add user** are across from the heading of the list they are for.
- Everything on a page starts at the same distance from its edges, 20px and 12px on phones: the heading, the tabs' line, the controls and the content. There are 20px between the tabs and the controls, and between the controls and what they are for.
- Tables that were edge to edge (SSH keys, Tasks) stand in a card like every other table.

## 67.4 Analytics says nothing while all is well

- There is no dot beside the title. Recording requests is the normal state and needs no sign.
- When something is wrong the title has it in words: "Request logging is off" or "Can't read the request log".
- What isn't counted (requests to a server's IP address, [35](35-ip-block-chat-filters.md) 35.1) is on the ⓘ beside the number of requests.

## 67.5 Agent policies

The owner preferred the rows Roles and access has to one group of switches at a time (2026-12-29). Agent policies is that same list:

- One row for each group, all closed at first: Projects, Apps, SSH keys, Servers, Production. A row opens on its switches, and any number can be open.
- A row says at its right how many of its switches are on: "Off", "2 of 3 on", "All on". It changes with the switches, before they are saved.
- **Save changes** is under the list and covers every row, open or closed.

## Acceptance

- On every page, at 1440px, 1024px and 390px: one heading, one line right under it and level with its start, the back arrow level with the title, the tabs under them with a 2px line under the open one, the controls in order below, and nothing wider than the screen (browser test).
- No page has a title of its own beside the shared one, and none is without its line (unit test).
