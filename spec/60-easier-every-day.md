# 60. Easier every day: people, status, settings, and an app that isn't answering (2026-12-28)

The owner's requests after 1.4.12: someone removed from a workspace couldn't be added again ("it says it exists"); giving a name, a password and access while adding a person; a clearer role editor; a simpler status page; Settings in order, with Traefik beside the server it belongs to; owners reading every Agent chat in their workspace; and three faults from a first deployment of an Express app: variables typed on the form were lost, an ordinary `.env` file was refused, and the console said Running and Live while the address answered Bad Gateway. This file builds on the files it names and says what changed in them.

## 60.1 Adding someone who was here before

Removing a person ends their membership and keeps their account ([04](04-identity-and-access.md) 4.7), so adding the same address with a password was refused with "already has an account". Now:

- An address nobody has gets a new account, as before.
- Someone who was removed and uses no other workspace gets their account back as if it were new: the password just typed, no two-factor sign-in, no link to an identity provider, no session from before. Their name stays unless a new one is typed.
- Someone who is in this workspace is said to be here, with Reset password as the way to a new password.
- Someone who uses another workspace on the server is invited instead: they join with the password they have. Their password is never replaced from here.
- An account's own "My Workspace" counts as use only once something is in it.
- An invitation still waiting for that address is closed as accepted.

Add user also asks for a name (optional; without one they give it at their first sign-in) and for access: with the role Member, policies are ticked in the same dialog, and a new policy can be made there.

## 60.2 Names, and what each person can reach

- An administrator can give a member a name or correct it, from the person's ⋯ menu. The person can change it in Profile.
- The Members table shows each person's access in words: their role, their policies, or what was given to them directly.

## 60.3 A new password for someone who forgot theirs

- **Reset password** in a person's ⋯ menu gives them a new password: typed, or made by the dialog. It signs them out everywhere. Two-factor sign-in stays as it is.
- The dialog ends with what to send them (the address, their email, the password), to copy once. The password is in no answer, log or email. Until the answer is there the dialog stays open, as Add user does: what it shows can't be read anywhere else. When the workspace can send email they get a notice that their password was reset and by whom.
- There is still no "Forgot your password?" on the sign-in page. `sudo nearzero reset-password` on the server works as before, for the owner too.

## 60.4 Who may change someone's account

An account reaches everything a person uses, so changing one (name, password, email, two-factor sign-in) needs more than a role in one workspace:

- the right to it here: owners and admins who also administer the server, as for adding with a password;
- a place above that person: owners above everyone else, admins above members. Nobody changes their own account here, and an owner's never;
- for someone who administers the server, the owner of its first workspace;
- for a password, the same in every other workspace that person uses.

Members lists only what the viewer may do. `can` on each member says it.

## 60.5 Roles that are easier to make

- The workspace's own roles are cards: the name, what it is for, how many people have it, and its access in one line.
- A new role starts from one of three starting points (Like a member, Deploys only, Read only) and every tick can be changed.
- What a role, a policy or a person can do is folded by subject, with how many are ticked beside each heading. An ⓘ explains each right.
- In a member's access, what a policy or the role gives is ticked and locked with its name. A project given to them whole, while a policy names only part of it, stays theirs: it says "everything in it" and can be unticked.

## 60.6 A status page that is easy to set up

- The page is one card with its state (Public or Not public yet), its address, **Preview** and one **Publish** button. Services are a list that is put in order and named in place. The address and the domain are folds below.
- A service just added is checked right away, for at most 2.5 seconds, so it shows its status without waiting for the next minute. Only "up" is recorded from that first look: a service is down after two checks in a row, a minute apart, as before ([47](47-status-page.md) 47.3).
- A service without a status says why, on the settings: Checking, Not deployed yet, Its server isn't connected, or No data.
- **Preview** shows the page as visitors will get it, before it is public, to the people who may publish it.
- **Unpublish** asks first. The checks go on, so the history is there when the page is published again.
- An address where no public page is says so in words, with the way to sign in, instead of the console's "Not found".

## 60.7 Owners read every chat

- A workspace's owner reads every Agent chat in it, shared or not. The list on the Agent page has them under "Everyone else's sessions", newest message first, and loads more on scrolling. A refresh keeps the older ones that are shown, and the next ones follow the last one's time, also when that chat is gone by then.
- Only the person who started a chat writes in it, renames it, shares it or deletes it.
- What an owner reads of someone else's chat is redacted by the same rules as a shared one ([19](19-agent.md) 19.5).
- Stopping sharing a chat tells its author the truth: "Only you and this workspace's owners can see this session now". Admins and members read shared chats only, as before.

## 60.8 Settings in groups, About in parts, Traefik beside its server

- The menu of Settings is in groups: General (About Nearzero, Profile, Domain, Status page), People and access, and Connections.
- About Nearzero shows one part at a time: Overview, Monitoring, Cleanup and Traefik. Choices between two things are radio buttons, explained behind an ⓘ.
- A server's Traefik files open from its ⋯ menu on Servers, as a page of their own with a server picker. The Nearzero host's are the Traefik part of About Nearzero. Settings → Traefik is gone and its address leads to the right one of the two.
- Changes to a file that aren't saved are asked about before another file, server or page opens.

## 60.9 Variables that are never lost

On New application:

- Text still in "Paste .env format" when the app is created is read then. "Add these" was needed before, and without it the variables were dropped without a word.
- A whole file pasted into a name or a value fills the rows.
- Lines that can't be read stay in the box to be corrected, and nothing is created until they are. A value without a name is asked about. A failed import keeps what was typed.

In every place that reads `.env` text ([05](05-projects-environments-variables.md) 5.5):

- `export NAME=value` is read as `NAME=value`.
- A comment after a closing quote (`KEY="value" # note`) is a comment, as the tools these files are written for read it. It was refused before.
- A variable that is commented out (`# OLD_SECRET=…`) has its value covered like any other until values are shown, over all its lines when it is a quoted one. A copy of the variables in another environment gets its name without its value, as for the others.
- A value with a space before a `#` is written in quotes, so the text means the same when it is pasted anywhere else.
- Changing a value in the form keeps the comment beside it.
- A value over several lines pasted into a field is refused with that reason. A browser would join its lines without a word.

## 60.10 An app that isn't answering

An app can run and still accept no connections: it waits for a database or a variable it was never given, or listens on another port or only on 127.0.0.1. Its address then shows Bad Gateway while the console said Running and Live.

- **The deploy says so.** When nothing in the first version accepts connections, or the version before was silent too, the log ends with "Deployment complete. `<address>` answers as soon as the app accepts connections on port N", after the app's own last output, and after "This app has no variables" when it has none. It said "It's live at" before.
- **The console says so.** One minute after going live the app's status is **Not answering**, on its page, its cards and its domain's card. In that first minute it is Starting. One that answered before is said not to answer once a second look, a minute after the first, finds the same: it may just have been starting again. A notice above its tabs says which port gets no answer, what the app listens on instead, and leads to its logs and its variables or port. The Agent knows it too and never calls such an app live.
- **It goes away by itself.** After a deploy the app is looked at after 5, 10, 15, 30 and 60 seconds, then every minute until it answers. Every other app with an address is looked at once in eight minutes, so one that stops listening later is found as well. An app whose container is slow to read holds up none of the others. Looking is reading the open ports inside the container: nothing is sent to the app.
- **A wrong port is put right once.** An app that never answered since its deploy, whose port was picked by Nearzero, and that listens on exactly one other port twice in a row gets its visitors there, with a line in the deployment's log. A port a person chose, also in that very moment, is never changed, and neither is that of an app that has answered before.
- Only apps with an address are watched. A worker without a domain is Running.
- A project's card names the framework the last build found ("Express"), or what built it. It said "Unknown" for every app, since nothing filled in the setting it read.

## 60.11 The build log's Copy button

Where a log has no search beside it, Copy is an icon in the log's own top right corner. The log's lines end before it. The panel after Create & deploy says Queued while another build holds the server and Building once its own runs.
