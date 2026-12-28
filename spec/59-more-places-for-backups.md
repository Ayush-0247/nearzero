# 59. More places for backups, and a backup right now (2026-12-28)

The owner's request: "allow people to back up databases smoothly and put their data in different destinations". Backups went only to S3-compatible buckets, only on a schedule, and the first destination had to be added on another page. This file builds on [17-backup-destinations.md](17-backup-destinations.md), [08-databases.md](08-databases.md) 8.3 and [53-backups-you-can-trust.md](53-backups-you-can-trust.md). Everything those files say holds for every kind of storage: Test, runs, Keep N, finding files, restores, weekly restore tests, late backups and deleting a destination.

## 59.1 What each place asks for

The dialog asks "Where backups go" first and then shows only the fields that place needs. The name starts as the place's own and follows it until somebody types one.

| Place | Asked for |
| --- | --- |
| Amazon S3, DigitalOcean Spaces, Hetzner Object Storage, Wasabi, Scaleway, Akamai (Linode) | Bucket, Region, the two keys. The address is made from the region |
| Google Cloud Storage | Bucket and the two keys of an HMAC key (its S3-compatible address is always the same) |
| Cloudflare R2, Backblaze B2 | Endpoint, Bucket, the two keys. Backblaze's region is read from the endpoint |
| MinIO, Other S3-compatible | Endpoint, Bucket, Region, the two keys |
| Azure Blob Storage | Storage account, Container, Account key |
| SFTP server | Server address, Port, User name, Folder, and a password or a private key |

- An ⓘ beside the keys says where that provider shows them. Examples are placeholders, never values that look filled in.
- An endpoint is taken the way people copy it: without `https://`, with a slash at its end, and from Cloudflare with the bucket on the end, which then fills the Bucket field.
- When a saved destination has an address or region its fields wouldn't give, those fields are shown on edit, so nothing about it is hidden.
- **Test connection** tries what is typed before it is saved.

## 59.2 A destination keeps its kind

A bucket can be changed to another S3-compatible provider. A bucket never becomes an Azure container or a folder on a server, and the other way round: "A destination keeps its kind of storage. Add a new destination for another kind instead." The files made so far are where they were, and a schedule that silently pointed elsewhere would leave its history behind.

## 59.3 Azure Blob Storage

- The account key is pasted alone. A whole connection string is refused with what to take from it.
- Files are written as block blobs in the container named. Nearzero never makes a container.

## 59.4 A server over SFTP

- **The server's own key is checked by a person first.** Before anything is sent, Nearzero reads the key the server shows and asks "Is this your server?" with its type and SHA-256 fingerprint, and the `ssh-keygen` command that prints the same line on the server. Reading it signs nobody in and sends no user name or password.
- The key is saved with the destination, and every later connection goes only to a server that proves it: each test, backup, listing, restore, restore test and deletion. When a server shows another key, nothing is sent to it and the run says why. It is never skipped, and there is no setting to turn it off.
- The key belongs to one address and port. Changing either asks again. **Check again** on edit reads it anew, for a server that was set up again, and says when it isn't the one saved before.
- Accepted are ED25519, ECDSA and RSA keys. RSA keys have to be proved with SHA-2.
- A saved password is only ever told to the server it was saved for. When the address or the key changes, it has to be typed again.
- A private key has to be without a passphrase. The folder is inside the user's home folder unless it starts with a slash, and is made if it isn't there. No shell on the server is needed.
- Test writes a small file to the folder and removes it, since signing in alone says nothing about the folder.
- A server shows a file while it is still being written. A dump is therefore written as `<name>.partial` and gets its own name when it is whole and checked. A `.partial` file is never listed, restored or counted by Keep N. One that a cut connection left behind is removed with the older files of its schedule (Keep), once it is two days old.

## 59.5 A backup right now, several destinations, and the first one

- **Back up now** on a service's Backups tab makes one backup without a schedule, of a database or a volume. It asks for the destination and which database or volume. It works beside schedules too.
- Its file goes to the folder `manual` of the service. It is kept until somebody deletes it: no Keep N counts it. Its run is kept as long, however many others follow: it says which database the file holds, which Restore goes by.
- They are listed with the scheduled ones, newest first ([66](66-restore-and-quieter-pages.md) 66.9), with their live status, their log, what went wrong, and **Restore**, which opens on that very file.
- One at a time runs for a database, or for a volume, to the same destination. Another is refused with that reason.
- It sends the same notifications and asks for the same rights as Run now on a schedule ([17](17-backup-destinations.md) 17.5).
- **Add schedule** can tick several destinations. Each gets a schedule of its own with its own runs, so one store being down never holds up the copy in another. Either all are added or none.
- With no destination yet, **Add destination** opens the dialog on the Backups tab, for people who may add one, and the tab goes on with the next step.
- **Restore** pressed on a row lists that row's backups at once.

## 59.6 Why it didn't work

What a store or a server refuses is said in words a person can act on, after the message of [17](17-backup-destinations.md) 17.1: a key the store doesn't know, a secret that doesn't match, a bucket that isn't there or is in another region, a server that refuses the user name and password, a folder the user may not write to, a full disk, a name nothing answers to, a connection a firewall drops. Anything else is quoted, with every secret cut out.

A server whose runner is older than this file says so when it is asked for one of the new kinds. Runners update themselves after Nearzero does.

## 59.7 Rights, secrets and copies of the audit log

- Passwords, private keys and account keys are encrypted like the other keys. They are never on a command line, in a log, in an answer of the API or in the audit log. The audit log names the server's key by its fingerprint.
- Where a destination points now includes the server, the user, the folder and the server's key. Changing any of them needs the right to back up everything that uses it (32.23a).
- A workspace with no server of its own tests from the Nearzero host, which reaches only addresses on the public internet (R3-49). That holds for reading a server's key too.
- Copies of the audit log go to S3-compatible destinations only ([52](52-audit-log-copies.md)).

**Acceptance**
- A first-time user adds an SFTP server on a database's Backups tab, says yes to its key, backs up once and restores that file, without leaving the tab.
- A server that shows another key than the saved one gets nothing: no user name, no password, no data.
- A schedule form with two destinations ticked adds two schedules, or none when one can't be added.
