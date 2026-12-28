# 65. Closed by default

## 65.1 New databases are private

Until 1.4.14 every new database got a public port, so a person who only needed it for their own apps had to know to close it.

- The form for a new database asks **Who can connect?** with two choices: **Only apps on the same server**, which is picked, and **Anyone with the password**. An ⓘ says when the second one is useful and that it can be changed later.
- The API takes `public` (databases only). Left out, it is false.
- The Agent makes private databases. It opens one only when the person asks for a public one or for access from outside the server.
- Copies in other environments and databases made from a backup are private, also when the original is public.
- A project moved to another workspace or server keeps what it had: moving never opens or closes a database.
- **Databases that exist already stay as they are.** Closing one could stop something that connects from outside.
- Opening one at creation is in the audit log with its port. Make public and Make private work as before (8.2).

**Acceptance**: after creating each of the six types without choosing anything, the server listens on no address another machine reaches for it, and an app on the same server connects.

## 65.2 A private database from your own computer

People open a port because they want to use a database tool. They need a way that opens nothing.

- A private database also listens on one port of the server's own address (127.0.0.1), from 29999 down. Its deploy picks the port, and it stays the same from then on. A public one has its public port only.
- The Connection card gets a row, **From your computer**, for a private database that was deployed. Its steps are closed until somebody opens them: an SSH command that brings the port to the person's computer, and the connection URL that works while the command runs. Both sides use the same port number, so several databases can be open at once.
- The command names the server's address, its SSH port when it isn't 22, and the user Nearzero signs in as. On the Nearzero host it says root, and an ⓘ says to put another user there if the person signs in as one.
- The row is for people who may see the server. Others keep the internal URL.
- If something else on the server holds the port, the next free one is taken. After three tries the database starts without one: it never fails for this.
- A server's window lists its **Databases open to the internet** on the Security tab, each with its port and **Make private**. With none, the heading isn't there.
- Databases that exist already get their port with their next deploy.
- The runner opens nothing in the firewall for a port on the server's own address.
- The Agent points a person who wants to use a database tool to this row, and doesn't open the database for it.

**Acceptance**: with the command running, a database tool connects to each of the six types at `localhost`; the same port refuses a connection at every other address of the server.
