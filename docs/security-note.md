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
- **Nobody sets a limit that binds themselves.** A manager can move the limits on counsellors and team leads. The limits on managers (reveals per day, records per ten minutes, page size, idle sign-out) and the office networks are fixed when the server is installed; no screen changes them, and a manager can only remove a network. Manager accounts are created at the server, not in the app.
- **Masked contacts.** Phones and emails are encrypted at rest (AES-256-GCM). The API returns a mask such as `52••• ••545`. Calls and messages are placed by student ID on the server, so the number never reaches the browser.
- **Reveal.** A manager can see one contact for 20 seconds after typing a reason. Five a day, each logged.

## 3. Stopping bulk removal

- No export, download or print route exists. Lists arrive 25 rows at a time.
- A counsellor who opens more than 40 records in 10 minutes is paused, and the team lead is alerted.
- A manager can change the two record limits for counsellors and team leads, inside ranges fixed in the server, so a limit can be loosened but never removed. Each change is logged with the old and new value, where team leads can read it.
- Copying more than three lines, and printing, are blocked and logged. Student screens carry a watermark of the account, device and date.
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

**Tests.** 42 automated server tests cover the controls above, and 23 browser journeys were run across the roles. Run `npm test`.
