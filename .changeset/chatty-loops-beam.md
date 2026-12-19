---
"@vladbutacu/mission-control": minor
---

Configure Sam with a self-hosted or hosted model. Review connections between saved facts in the memory graph. Ask Sam to add or remove a connection and confirm the proposed change in Chat.

Connect Gmail and Google Calendar in Settings and choose which accounts Sam can read or monitor. If Google sign-in is unavailable, use **Advanced setup → Import client JSON** to supply your own Google Desktop OAuth client. Review suggestions in Inbox, edit proposed replies and event changes, save facts and follow-ups, and manage in-app reminders and recurring Inbox reviews. Google access stays read-only.

Existing installations must upgrade project notes before startup. Back up first and run `mission-control memory upgrade` to preview the one-way transition. Review the counts before confirming. Earlier versions cannot open the upgraded state. Imported notes retain their modification dates.

The 0.24 CLI restores 0.23 backups to a fresh directory for upgrade. Pre-upgrade archives contain plaintext notes. For backups made after the upgrade, full note recovery requires the original project enrollment and unchanged notes. Use `mission-control backup restore <archive> <fresh-root> --without-project-notes` to recover other state with projects paused. Connector credentials and external repositories stay outside backups.

Verify existing GitHub CLI accounts in Settings to keep issue links. Interrupted ClickUp writes require review through `mission-control jobs inspect clickup-ticket-sync` before retrying. Google authorization failures suspend access to Sam’s saved records and schedules until you reconnect.

Installation requires Node.js 22.19.0 or later, Pi and SQLCipher. Building native dependencies requires a C++ toolchain and Python. Linux also requires OpenSSL development files.

Sam keeps conversation history separate for each installation. Older chats remain encrypted but may be unavailable when Mission Control cannot verify their original installation and account grants. After a Google sign-in expires, reconnect and confirm the same sources to resume access.
