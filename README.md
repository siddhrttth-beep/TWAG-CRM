# EduCRM

A CRM for college admission offices, built for the NOVA '26 AI Hackathon case set by TAWG Creatology.

It does the two things the case requires:

1. **No data leaves the office.** Student data opens only on a registered office device on an office network. Contacts stay masked, there is no export, and every view is logged.
2. **One CRM for every channel.** Calls, WhatsApp, SMS, email, website chat, video sessions and walk-ins all pass through one gateway and land on one student timeline.

It also covers lead capture and allocation, the counselling pipeline, a session calendar, colleges and fees on each record, staff accounts with attendance, a public booking page, and the three role-based views the case names: counsellor, team lead and manager.

| | |
|---|---|
| ![Blocked device](docs/screens/blocked.png) | ![Student record](docs/screens/record.png) |
| ![Access log](docs/screens/access-log.png) | ![Team](docs/screens/team.png) |
| ![Walk-ins](docs/screens/walk-ins.png) | ![Staff](docs/screens/staff.png) |
| ![Overview](docs/screens/overview.png) | ![Devices and limits](docs/screens/settings.png) |
| ![Messages](docs/screens/messages.png) | ![Overview at night](docs/screens/overview-night.png) |

![Architecture](docs/architecture.png)

## Try it in two minutes

**Live demo:** https://educrm-tawg.onrender.com (free hosting, kept awake by the server visiting its own address; see Hosting below for what the free plan still cannot promise).

1. Open the live link. You will be **refused**: your device is not registered and you are not on an office network. The attempt is written to the access log.
2. Choose **Enter an enrolment code** and use the reviewer code shown on the page (`OFFICE-2026`). This registers your browser and adds your network as an office network, which is what an administrator does for a real office.
3. Sign in with a test account. The sign-in page fills these in for you.

| Role | Email | Password |
|---|---|---|
| Counsellor | `counsellor@educrm.test` | `Nova-Demo-2026` |
| Team lead | `lead@educrm.test` | `Nova-Demo-2026` |
| Manager | `manager@educrm.test` | `Nova-Demo-2026` |

These are test accounts on synthetic data. The code and password appear on screen only while demo mode is on (`EDUCRM_DEMO=1`).

Things worth trying:

- **Counsellor** (Today, Students, Pipeline, Calendar, Team chat): sign-in lands on **Today**, with a greeting and the day's queue. Press **Start queue**, reply on WhatsApp, place a call, set the next step. Click your name at the foot of the menu and choose **Simulate an incoming message** to fire an inbound message on each channel and watch it land on the timeline. On the **Walk-ins** tab of Today, register a visitor, correct the entry with the pencil, and mark a booked visitor as arrived.
- **Web chat and booking:** open `/chat.html` in a private window, start a chat, and answer it from the student's record. Open `/book.html` and book a free half-hour slot; it appears as a new lead with a session on a counsellor's calendar. Both pages switch between English and Hindi.
- **Team lead** (the same, plus Team and Access log): open **Team** to assign new leads (the arrow beside each one lists the whole team) and review the paused account. In **Students**, click an owner's name to hand a student to someone else. Open **Access log** and choose **Blocked**.
- **Manager** (the same, plus Settings): **Today** shows the office-wide queue. Open a student and reveal the phone number (a reason is required, and it is logged). In **Team**, the **Staff** tab adds a counsellor or team lead, edits anyone's details including the manager's own, or switches an account off. In **Settings**, issue a one-time device code or revoke a device (the revoked browser is locked out on its next click), add an office network, and edit every limit, including how many contacts a team lead may reveal in a day. The **Setup** tab holds the college list.
- **On a record:** edit the enquiry (course, college of interest, college advised, fee quoted), record a payment, close the student as lost with a reason, then reopen.
- **Finding your way by colour:** each section has one pastel (its menu item, the tile beside the page title, the top of the page and its table headings), each pipeline stage and each channel has one too, and a person's avatar keeps the same colour on every screen. The small arrow on the edge of the menu folds it to icons.
- **Try to get data out:** select a list and copy it, open the link in another browser, or open more than 40 student records in ten minutes as a counsellor.

## How each requirement is met

| The case asks for | What EduCRM does | Where |
|---|---|---|
| Only registered office devices | Each browser makes a signing key that cannot be exported and signs every request with it. The server checks the signature, a timestamp and a one-time number, so a copied cookie or a replayed request is refused. | `server/perimeter.ts`, `web/src/lib/api.ts` |
| Only on the office network | Requests must come from a listed office network (IPv4 or IPv6 ranges). | `server/net.ts` |
| Contacts stay masked | Phone numbers and emails are encrypted in the database (AES-256-GCM). The server sends only `52••• ••545`. Staff call and message by student ID; the number is filled in on the server. A team lead can reveal one for a few seconds (20 to start; the manager sets it) with a reason, for a student in their own team, up to a daily number the manager sets; a manager can reveal when needed, with a reason. A counsellor never can. Each reveal is logged and counts as opening the record. | `server/crypto.ts`, `server/students.ts`, `server/gateway.ts` |
| Bulk export is blocked | There is no export or download route. Lists come 25 rows at a time. A counsellor who opens more than 40 records in ten minutes is paused and the team lead is alerted. The manager sets every limit, each inside a range fixed in the server, so a limit can be loosened but never switched off, and each change is logged where team leads can read it. A manager can also add an office network (no wider than a /16), which is logged the same way. Copying more than a few lines and printing are blocked and logged. Screens with student details carry a faint name-and-device watermark. | `server/policy.ts`, `server/limits.ts`, `web/src/App.tsx` |
| Every view is logged | Every view, send, reveal, sign-in and refusal is written to an access log. Each entry carries the hash of the previous one, and the database rejects edits and deletes, so tampering is detectable. | `server/audit.ts`, `server/db.ts` |
| Every channel in one timeline | One `receive()` and one `send()` for all seven channels, with an adapter per provider. An inbound event finds its student by phone or email, or creates and assigns a new lead. | `server/gateway.ts` |
| Lead capture and allocation | With automatic assignment on, a new lead goes at once to the counsellor on shift with the fewest open students (a tie goes to one who handles the course), and that counsellor is notified. Switching it on also hands out everyone already waiting. With it off, the same person is the suggested owner beside each waiting lead, and pickers list people from fewest open students up. A team lead or manager can assign or reassign by hand, or assign all at once. | `server/allocate.ts` |
| Escalation | A counsellor escalates a student with a reason to the team lead; a team lead decides it or passes it to the manager; left undecided past a number of hours the manager sets (4 to start), it moves to the manager by itself. The student stays with their counsellor. Each step is on the timeline, in the access log, and sent as a notification. | `server/escalate.ts` |
| Working together | A bell lists what now needs each person (a student assigned, an escalation waiting, a decision back). Messages gives every pair of colleagues a thread and the office one shared thread; a student is shared as a link that opens only for someone allowed to see that record, and phone numbers and email addresses typed into a message are removed on the server and logged. | `server/routes-work.ts`, `server/notify.ts` |
| Pipeline and roles | Six stages from New to Enrolled; drag cards between stages. Three roles, each seeing everything the one below sees plus more: counsellors work their own students (Today, Students, Pipeline, Calendar); team leads see their team and the unassigned, and add Team and the Access log; managers see everything and add Staff and Settings. | `server/routes-team.ts`, `server/policy.ts` |
| Colleges, fees and lost reasons | No college is built in: the list is whatever is on student records plus what a manager adds in Settings, and anyone can type a new one on a form. Each record holds the college the student asked about and the college the counsellor advised, the fee quoted, and payments received (never edited; a manager voids one with a reason). A student who drops out is closed as lost with a reason and leaves the working lists; Team shows fees received, fees due from offers and the top reason for losses. | `server/catalog.ts`, `server/routes-core.ts` |
| Staff and attendance | A manager adds, changes or switches off the accounts of team leads and counsellors. A manager account is created only at the server, and one manager can switch a fellow manager's account off but nothing else. Switching an account off ends its sessions and returns its open students for reassignment. Attendance is the first and last activity from an office device each day. | `server/routes-admin.ts`, `server/perimeter.ts` |
| Consent | Messages go only on channels the student agreed to. Consent can be changed, and a student's personal data can be erased on request. | `server/gateway.ts`, `server/routes-core.ts` |

## Submission documents

| Document | File |
|---|---|
| One-page security note | [`docs/security-note.md`](docs/security-note.md) |
| Cost per counsellor seat | [`docs/cost-per-seat.md`](docs/cost-per-seat.md), with live formulas in [`docs/EduCRM-cost-per-seat.xlsx`](docs/EduCRM-cost-per-seat.xlsx) |
| Tech stack brief | [`docs/tech-stack.md`](docs/tech-stack.md) |
| Presentation, 9 slides | [`docs/EduCRM-NOVA26.pptx`](docs/EduCRM-NOVA26.pptx) |
| Video script | [`docs/video-script.md`](docs/video-script.md) |
| Architecture diagram | [`docs/architecture.svg`](docs/architecture.svg) |

## Run it

Needs Node.js 22.18 or newer. The server has no third-party packages; only the web app has build-time dependencies.

```bash
cd web && npm ci && npm run build && cd ..
npm start                # demo mode with sample data, http://localhost:8080
npm test                 # 200 server tests
node test/browser/all.cjs  # the browser checks: journeys, outages, restarts, every screen (needs Playwright, and web built)

# a real office: no sample data; the first start prints one manager sign-in and one device code
EDUCRM_MANAGER_EMAIL=you@office.example npm run serve
```

The first start creates the database in `data/`, generates the encryption keys there, and loads the synthetic data. In demo mode the sample students are rebuilt once a day so the queues and calendar stay current; devices, networks and the access log are kept.

With Docker:

```bash
docker build -t educrm . && docker run -p 8080:8080 -v educrm-data:/data -e EDUCRM_DEMO=1 educrm
```

The image does its slow work once, when it is built, because the smallest hosts give it a tenth of a processor. `scripts/build.mjs` takes the TypeScript types out of the server, so a start does not, and puts a Brotli and a gzip copy beside every web file, so the server never compresses while someone waits. `scripts/check.mjs` then starts the finished image and fails the build unless it answers, so a build that cannot start never replaces the one that is live. The same two steps without Docker, after building the web app:

```bash
npm run build -- /tmp/educrm-build && node scripts/check.mjs /tmp/educrm-build
```

`render.yaml` deploys the same image on Render in demo mode. Render's free plan has no persistent disk, so the database starts fresh on each deploy; a real office needs a plan with a disk mounted at `/data`, or its own server.

**Keeping the free demo awake.** Render's free plan stops a web service after 15 minutes without a visitor, needs up to a minute to start it again, and starts it from an empty disk. Two things prevent that:

- `EDUCRM_KEEP_AWAKE=1` makes the server ask for its own health page (`/public/time`) every 4 minutes at the address in `EDUCRM_PUBLIC_URL`, or `RENDER_EXTERNAL_URL`, which Render sets itself (`server/keepawake.ts`).
- `.github/workflows/keep-awake.yml` asks for the same page from GitHub every 10 minutes and waits through a start, because only a request from outside can start a stopped service. GitHub runs schedules late when it is busy and switches them off after 60 days without a commit, so it is a backstop.

What the free plan still cannot promise: Render may restart a free service at any time, and each restart or deploy begins with fresh demo data, so each open browser registers itself again and asks for the sign-in once. An always-on free service uses 744 of the workspace's 750 free hours a month, so it must be the only free web service there. A paid instance with a disk at `/data` removes all three limits.

## Settings

| Variable | Purpose | Default |
|---|---|---|
| `PORT` | Port to listen on | `8080` |
| `EDUCRM_DATA_DIR` | Folder for the database and generated keys | `./data` |
| `EDUCRM_OFFICE_CIDRS` | Office networks, comma separated, for example `203.0.113.0/24` | none |
| `EDUCRM_IP_HEADER` | Header that carries the visitor's address when the server sits behind a proxy, for example `cf-connecting-ip` or `x-forwarded-for`. Leave unset when there is no proxy. | none |
| `EDUCRM_TRUSTED_HOPS` | How many proxies add to `x-forwarded-for` | `1` |
| `EDUCRM_DEMO` | `1` loads sample data and shows the reviewer code, test accounts and channel simulator. Leave unset for a real office. | off |
| `EDUCRM_DEMO_ROAMING` | Hosted demo only, and only with `EDUCRM_DEMO=1`: a device registered with the reviewer code keeps working when the reviewer's internet address changes (mobile data, shared lines). It is set on the public demo link. A real office never sets it, so the office-network rule stays absolute. | off |
| `EDUCRM_MANAGER_EMAIL`, `EDUCRM_MANAGER_NAME` | A manager account, created at start when no account has that address. This is the only way a manager account is made. | none |
| `EDUCRM_REVEAL_PER_DAY` | Starting value for the contact reveals a team lead can make per day (0 to 50). A manager changes it in Settings. | `5` |
| `EDUCRM_MANAGER_VIEW_LIMIT` | Starting value for the records a manager can open in ten minutes (20 to 300) | `120` |
| `EDUCRM_PAGE_SIZE` | Starting value for rows per list page (10 to 100) | `25` |
| `EDUCRM_IDLE_MINUTES` | Sign-out after no activity (5 to 240) | `60` |
| `EDUCRM_AUDIT_RECHECK_SECONDS` | How often the access log's chain is checked again in the background | `60` |
| `EDUCRM_AUDIT_KEY` | Base64 32-byte key for the access log's chain. Generated into the data folder if unset. | generated |
| `EDUCRM_DATA_KEY`, `EDUCRM_INDEX_KEY` | Base64 32-byte keys for contact encryption and look-up. Generated into the data folder if unset. | generated |
| `EDUCRM_GATEWAY_KEY` | Shared secret that provider webhooks must send in `x-gateway-key` | generated |
| `WHATSAPP_TOKEN`, `WHATSAPP_PHONE_ID` | Turns on live sending through the WhatsApp Cloud API. The same keys can instead be pasted by a manager in Settings › Setup, as can the keys for SMS, email and calls. | unset |
| `WHATSAPP_VERIFY_TOKEN` | Answers Meta's webhook verification request | unset |
| `JITSI_URL` | Address of the office's own Jitsi Meet server for video sessions | `https://meet.jit.si` |

No keys or passwords are stored in the code. The only credentials in the repository are the test accounts above.

## Connecting providers

Each provider posts its own webhook format to `POST /gateway/in/<channel>` with the gateway key. The adapters accept:

| Channel | Format accepted | Outbound |
|---|---|---|
| `whatsapp` | WhatsApp Cloud API webhook (messages and delivery statuses) | Cloud API `messages` call, live when the two WhatsApp variables are set |
| `sms` | Form fields `From`, `Body`, `MessageSid` | Request built per message; provider call is simulated |
| `call` | Call events with `CallSid`, `CallFrom`, `CallType`, `DialCallDuration` | Click-to-call that bridges the counsellor's desk line to the student; simulated |
| `email` | Inbound-parse fields `from`, `subject`, `text` | Simulated |
| `chat` | Built in (`/chat.html`) | Live |
| `video` | Jitsi Meet room per session | Live link, sent to the student on WhatsApp or SMS |
| `walkin` | Walk-ins tab | Live |

Web chat, video and walk-ins work fully with no provider. WhatsApp, SMS, calls and email run in **test mode**: messages are stored, shown on the timeline and given delivery receipts by a timer, but nothing is sent to a real phone. Settings › Setup shows which channels are in test mode, and a manager switches one to live by pasting the provider's keys there (**Connect**). The live send paths are written to the providers' published formats (WhatsApp Cloud API, Twilio for SMS, SendGrid for email, Exotel for calls) and have not been run against real accounts, because no provider keys were available during the event.

## Layout

```
server/      Node.js server (TypeScript, run directly by Node)
  perimeter.ts   network + device + session checks
  policy.ts      roles, view limits, sign-in throttling
  crypto.ts      encryption, masking, password hashing
  audit.ts       hash-chained access log
  gateway.ts     the seven channel adapters, send and receive
  allocate.ts    lead allocation by least workload
  escalate.ts    escalation up the three levels
  notify.ts      notifications
  catalog.ts     courses, colleges, lost reasons, payment kinds
  boot.ts        first start of a real office (manager account, device code)
  routes-*.ts    API
  seed.ts        synthetic data
web/         React app (Vite) and the public chat and booking pages; src/tawg.css is the TAWG theme, day and night
test/        server tests; test/browser/ drives the real app in Chromium, faults of the host included
docs/        architecture diagram, security note, cost sheet, stack brief, slides, screenshots
```

## Data

All data is synthetic. Names are generated from common first and last names, phone numbers start with 5 (not a valid Indian mobile prefix) and emails use `example.com`. No real person's data and no material from the partner company is in this repository.

## Limits to know about

- A browser cannot stop someone photographing a screen. Masking means there is little worth photographing, and the watermark names the account and device.
- The device key lives in the browser profile. Clearing site data means registering again. It cannot be read by scripts, but a full copy of an unlocked computer's disk is outside what it protects, so office computers should use disk encryption and their own logins.
- One server and one SQLite file suit a single office. Several offices would move the same schema to PostgreSQL.
- Real call audio needs a telephony provider; in test mode a call is a timed entry with notes.
- Video uses the public `meet.jit.si` service by default, where the host signs in to open a room and which Jitsi does not intend for production use. An office should run its own Jitsi Meet server (free, Apache-2.0) and set `JITSI_URL`; the cost sheet includes that server.

- A channel a manager adds in Setup (Instagram, Telegram and so on) receives messages at once through its own webhook address and shows on the same timeline. Replies on that channel need the provider's send call written into an adapter in `server/gateway.ts`.
- Lists of students cannot be downloaded at any setting. The one download a manager can switch on is a summary of counts (per stage, per counsellor, per channel) with no student in it.
- The look follows TAWG Edu's own palette (navy, green, white) in `web/src/tawg.css`, loaded after the base styles; removing that one import returns the neutral base theme. Every visit starts in day mode; night mode is on only once someone switches it on (the switch is at the foot of the menu) and lasts for that browser tab. The screen watermark shows in both.
- Staff screens are in English. The language switch (English and Hindi) is on the two public pages only.
- The consent box on the public pages asks a visitor to confirm they are 18 or have a parent's agreement. It does not verify a parent's identity, which the DPDP Act will require for under-18s.
- Fees are a record of what was quoted and received, for counsellors and managers. It is not an accounting system and issues no receipts.
- Attendance is the first and last activity from an office device each day, not a leave or payroll system.
- WhatsApp, SMS, calls and email run in test mode until a manager pastes the provider's keys in **Settings › Setup › Channels › Connect**. Keys are sealed with AES-256-GCM before they are stored, are used only by the server, and are never sent back to a browser (the screen shows the last four characters). The live requests follow the published formats of the WhatsApp Cloud API, Twilio (SMS), SendGrid (email) and Exotel (calls). No provider keys were available during the event, so these four live paths have not been run against real accounts; the server test covers storing, hiding and removing keys.
- The menu: Search and the notifications bell share the top row; night mode and, in demo mode, the message simulator are in the account menu. Overview shows the pipeline, conversations by channel, new enquiries and workload to team leads; managers also see lead sources and lost reasons there.

## Credits

- **AI tool used:** Claude Code (Anthropic) was used to plan, write and test this project.
- **Design guidance read while working (no code copied):** the open-source Claude skills [interface-design](https://github.com/Dammyjay93/interface-design), [impeccable](https://github.com/pbakaus/impeccable) and [ui-ux-pro-max-skill](https://github.com/nextlevelbuilder/ui-ux-pro-max-skill).
- **Runtime:** [Node.js](https://nodejs.org) 22, including its built-in SQLite, HTTP and crypto modules.
- **Web app:** [React](https://react.dev) 18 (MIT), [Vite](https://vitejs.dev) 5 (MIT), [TypeScript](https://www.typescriptlang.org) (Apache-2.0).
- **Icons:** [Lucide](https://lucide.dev) (ISC). The WhatsApp glyph is from [Simple Icons](https://simpleicons.org) (CC0).
- **Fonts:** [Sora](https://github.com/sora-xor/sora-font), [Inter](https://rsms.me/inter/), [Plus Jakarta Sans](https://github.com/tokotype/PlusJakartaSans) and [JetBrains Mono](https://www.jetbrains.com/lp/mono/), all under the SIL Open Font License, bundled through [Fontsource](https://fontsource.org).
- **Video sessions:** [Jitsi Meet](https://jitsi.org) (Apache-2.0).
- **Logo:** supplied by the entrant.

No code, template or data from any other person or project is included.
