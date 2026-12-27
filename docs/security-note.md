# EduCRM security note

**Aim:** student data is readable only inside the office, by the right person, and every read leaves a record that cannot be quietly changed.

## 1. Who can reach the data

Every request for data must pass three checks on the server. Failing any one returns nothing and writes a "Blocked" entry to the access log.

| Check | How it works | What it stops |
|---|---|---|
| Office network | The caller's address must fall inside a listed office range (IPv4 or IPv6). Behind a proxy, only the header the proxy itself sets is believed. | Opening the CRM from home or a phone network |
| Registered device | At enrolment the browser creates an ECDSA P-256 key pair whose private key is non-extractable. Every request is signed over its method, path, body hash, a timestamp (90 seconds either way) and a one-time number. The server holds only the public key. | An unregistered laptop, a copied cookie, a replayed request |
| Signed-in user | scrypt password hashes, throttled sign-in, a session cookie that is HttpOnly and SameSite=Strict, bound to one device, 12-hour life, 60 minutes idle. A cookie presented from a second device is deleted on sight. | Stolen sessions, password guessing |

A device is enrolled with a one-time code issued by a manager, and can be revoked in one click; the next request from it is refused.

## 2. What a signed-in person can see

- **Roles.** Counsellors open only their own students, team leads their team, managers all. The front desk can add a walk-in and see only the walk-ins that person registered today: name, course, time and assigned counsellor, with no contact details and no way to open a record.
- **Masked contacts.** Phone numbers and emails are encrypted at rest with AES-256-GCM. The API returns only a mask such as `52••• ••545`. Search by full number works through a keyed HMAC index, without decrypting.
- **Contact by student ID.** Calls and messages are placed by the server. The number never reaches the browser, so it cannot be copied from the page, the network tab or the page source.
- **Reveal.** A manager can see one full contact for 20 seconds after typing a reason. Five a day. Each is logged.
- **Reassignment.** A team lead (own team) or manager can move a student to another counsellor. A counsellor who no longer owns the student can no longer open the record, and the change is logged.

## 3. Stopping bulk removal

- No export, download or print route exists. Lists arrive 25 rows at a time.
- A counsellor who opens more than 40 records in 10 minutes is paused at once, and the team lead gets an alert to review and resume.
- A manager can adjust four limits on the Devices screen: records per 10 minutes (10 to 200), rows per page (10 to 100), reveals per day (0 to 20) and idle sign-out (5 to 240 minutes). The ranges are fixed in the server, so a limit can be loosened but not removed, and every change is logged with the old and new value.
- Copying more than three lines, and printing, are blocked in the app and logged. Screens with student details carry a faint watermark of the account, device and date.
- A strict Content Security Policy allows scripts, fonts and connections from the app's own origin only, so no third-party script can read a page.

## 4. The record of who saw what

Every view, list page, message, call, reveal, sign-in, device change and refusal is written with the person, role, device, network and time. Each entry stores the SHA-256 hash of the entry before it, and database triggers reject any UPDATE or DELETE on the log. Changing or removing an entry breaks the chain, and the Access log screen shows whether the chain verifies.

## 5. Channels

Providers post to one gateway address and must present a shared key. Outbound payloads kept for audit hold masked numbers. The public website chat can create an enquiry and read its own replies through a random token; it has no path to any other data and is rate-limited.

## 6. Personal data law (DPDP Act, 2023)

Consent is stored per student with its date and the channels agreed to, and a message on a channel without consent is refused. A student's personal data can be erased on request while the audit entry is kept. Keys are supplied through the environment, not the code. The data stays on a server the office controls.

## 7. What this does not cover

- A phone camera pointed at a screen. Masking limits what a photo holds; the watermark identifies the source.
- A fully copied, unlocked office computer. Use disk encryption and separate operating-system logins.
- The copy and print blocks deter casual use; the server-side limits above are the real control.
- Not yet built: two-step sign-in for managers, automatic alerts outside office hours, and encrypted off-site backups.

**Tests.** 20 automated server tests cover each control above, and 23 browser journeys were run across the four roles. Run `npm test`.
