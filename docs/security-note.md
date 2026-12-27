# EduCRM security note

**Aim:** student data is readable only inside the office, by the right person, and every read leaves a record that cannot be quietly changed.

## 1. Who can reach the data

Every request must pass three checks on the server. Failing one returns nothing and writes a "Blocked" entry to the access log.

| Check | How it works | What it stops |
|---|---|---|
| Office network | The caller's address must be inside a listed office range. Behind a proxy, only the header the proxy sets is believed. A range wider than /16 is refused. | Opening the CRM from home or a phone network |
| Registered device | At enrolment the browser makes an ECDSA P-256 key whose private half cannot be exported. Every request is signed over its method, path, body hash, timestamp and a one-time number. | An unregistered laptop, a copied cookie, a replayed request |
| Signed-in user | scrypt password hashes, throttled sign-in, an HttpOnly SameSite=Strict session bound to one device, 60 minutes idle. | Stolen sessions, password guessing |

A device is enrolled with a one-time code and revoked in one click.

## 2. What a signed-in person can see

- **Roles.** Three, as the case asks: counsellors open their own students, team leads their team and the unassigned, managers all. Walk-ins are registered by whoever meets the visitor, and that list follows the same rule; if the number belongs to a record the person cannot open, they are told only that it is already on file: no name, no owner, and no live update or log entry that names it.
- **The manager runs the limits; the log watches the manager.** With three roles, one person has to hold the controls. A manager sets every working limit (records per ten minutes for each role, contact reveals a team lead may make in a day, rows per page, idle sign-out), each inside a range fixed in the server, so a limit can be loosened but never switched off. A manager can add an office network, no wider than a /16, and register devices. Every one of these changes is written to the tamper-evident access log, which team leads read. Manager accounts are created at the server, not in the app, and a manager cannot change their own role.
- **Masked contacts.** Phones and emails are encrypted at rest (AES-256-GCM). The API returns a mask such as `52••• ••545`. Calls and messages are placed by student ID on the server, so the number never reaches the browser.
- **Reveal.** A counsellor never sees a full number. A team lead can reveal a contact for a student in their own team, up to a daily number the manager sets (5 to start, 0 turns it off). A manager can reveal when needed. Every reveal needs a typed reason, shows for a few seconds (20 to start; the manager sets 10 to 60), is logged, and counts as opening the record, so revealing one record after another pauses the account at the record limit.

## 3. Stopping bulk removal

- No route exports, downloads or prints a list of students, at any setting. Lists arrive 25 rows at a time. The only download is a summary of counts (per stage, per counsellor, per channel) with no name or number in it; it is off until a manager switches it on, and each download is logged.
- Messages between staff stay inside EduCRM. A phone number or email address typed into one is removed on the server before it is stored, and the attempt is logged. A student is shared as a link, which opens only for someone already allowed to see that record.
- A counsellor who opens more than 40 records in 10 minutes is paused, and the team lead is alerted.
- A manager can change each limit inside a range fixed in the server, so a limit can be loosened but never removed. Each change is logged with the old and new value, where team leads can read it.
- Copying more than three lines, and printing, are blocked and logged. Student screens carry a watermark of the account, device and date, in day and night mode alike.
- A strict Content Security Policy allows scripts and connections from the app's own origin only.

## 4. The record of who saw what

Every view, list page, edit, payment, message, call, reveal, sign-in, staff or device change and refusal is written with the person, device, network and time. Reading the log is logged too, and team leads see what managers did. Each entry carries a keyed hash (HMAC-SHA-256) of the one before it, and database triggers reject any change or deletion, so tampering breaks the chain and shows on the Access log screen.

## 5. Channels

Providers post to one gateway with a shared key; repeats are dropped. The public web chat and booking page can only create a new enquiry. A chat never attaches to an existing record, even when the number is on file, and replies go only to the random token that started it. Both are rate-limited.

## 6. Personal data law (DPDP Act 2023, Rules of November 2025)

- **Responsibility.** The institute is the data fiduciary. Meta, the SMS gateway, the telephony company, the email service and the host are processors acting on its instructions. Using them is allowed; each needs a contract that requires security safeguards (section 8, Rule 6).
- **What a provider receives.** Only the one number or address a message is going to. Staff never see it, and the stored copy of each request is masked.
- **Consent.** Stored per student with date and channels. A message on a channel without consent is refused. Public forms carry a plain notice.
- **Erasure and retention.** Contacts and stored payloads are erased on request. The access log is kept, which meets the one-year rule.
- **Breach.** Notice is due to affected people without delay and to the Board within 72 hours. The access log lists which records an account or device opened.

## 7. What this does not cover

- A phone camera pointed at a screen. Masking limits what a photo holds; the watermark names the source.
- A copied, unlocked office computer. Use disk encryption and separate logins.
- Not yet built: verified parental consent for under-18s (the forms ask for a confirmation only), two-step sign-in for managers, and encrypted off-site backups.
- Demo mode shares one password across sample accounts. It is off unless switched on; a real office starts with one manager account and no sample data.

**Provider keys.** A manager pastes a channel's keys in Settings › Setup. They are sealed with AES-256-GCM before storage, used only by the server, never sent back to a browser, and never written to the access log, which records only that a channel was connected.

**Tests.** 49 automated server tests cover the controls above, and 29 browser journeys were run across the roles. Run `npm test`.
