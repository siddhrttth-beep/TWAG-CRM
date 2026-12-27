# Video script (3 minutes)

About 400 spoken words. Record the screen at 1920×1080 with the browser at 100% zoom.

## Before recording

1. Open the live link once in a normal browser window, enter the reviewer code `OFFICE-2026`, name the device `Desk 07` and sign in as **Team lead**. Leave it open. This is window B.
2. Open a new private window on the live link and stop at the block screen. This is window A, where the video starts.
3. Open `/chat.html` on the live link in a third tab of window B.

## Script

| Time | Show | Say |
|---|---|---|
| 0:00 | Window A: the block screen | "This is EduCRM, a CRM for admission offices. I've opened it on a device the office hasn't registered, so it refuses. It tells me why, and the attempt is already in the access log." |
| 0:15 | Click **Enter an enrolment code**, pick `OFFICE-2026`, type `Desk 03`, **Register device**. Sign in as **Counsellor** | "A manager issues a one-time code to register a device. From then on this browser signs every request with a key that cannot be copied out of it. The server checks three things each time: office network, registered device, signed-in user." |
| 0:35 | **Today**, then **Start queue**. Point at the phone field | "A counsellor starts with who is waiting. On the record, the phone number is masked. The browser never receives the full number." |
| 0:50 | Type a WhatsApp reply and **Send**. Then press **Call**, type a note, **End call** | "I reply on WhatsApp and place a call by student ID. The server fills in the number. Both land on the same timeline." |
| 1:10 | Click your name at the foot of the menu, then **Simulate an incoming message**. Click **SMS**, **Email**, **Walk-in**, then **Open the timeline** | "Every channel comes through one gateway. Here I fire the same webhooks a provider would send: an SMS, an email, a walk-in. All seven channels end up on one timeline, in order." |
| 1:35 | Window B, chat tab: send a message as a visitor. Then **Students** in window B: the new lead is at the top | "Web chat is built in. A visitor's message becomes a lead and is assigned to a counsellor automatically." |
| 1:50 | Window A: **Students**, press Ctrl+A then Ctrl+C | "Now the other half: nothing leaves. There is no export. Lists come 25 rows at a time, and when I try to copy the list, it is blocked and logged." |
| 2:05 | Window B: **Team**. Click **Review** on the paused account | "A team lead sees it. This counsellor opened 41 records in ten minutes, so the account paused itself and the lead decides whether to resume it." |
| 2:20 | **Access log**, switch to **Blocked** | "Every view, send, reveal and refusal is here, including my blocked device from the start. Entries are chained by hash, so editing or deleting one shows." |
| 2:35 | Window B: **Pipeline**, then **Calendar** | "The pipeline moves by drag and drop, and sessions sit on the calendar at their real length." |
| 2:45 | Slide 9 of the deck (cost) | "It runs on one small server with no licence fee: 182 rupees a seat a month for 25 counsellors, or 1,066 with calls, WhatsApp and SMS. The cheapest commercial licence I compared starts at 800 before any of those fees." |
| 2:55 | Slide 1 | "EduCRM. Every channel, one timeline, nothing leaves the office." |

## If there is time to spare

Sign in as **Manager** in window B, open a student, click the lock beside the phone number and give a reason. The number shows for 20 seconds and the reveal appears in the access log. Then open **Settings** and press **Revoke** on `Desk 03`: window A is locked out on its next click.

Still as **Manager**: in **Settings**, change how many records a counsellor may open, or how many contacts a team lead may reveal in a day; each change lands in the access log. In **Team**, open the **Staff** tab to add a counsellor. As **Counsellor**, open **Today**, then the **Walk-ins** tab, to register a visitor and mark a booked one as arrived.

As **Counsellor**, open a student and press **Escalate**; sign in as **Team lead** and the bell shows it, with **Decide** on the Team page; pass it to the manager, or leave it and it moves up by itself after the hours the manager set. In **Messages**, type a phone number into a message: it is sent as `[number removed]`. As **Manager**, in **Team**, tick **Assign new leads automatically**: the three waiting leads go to the counsellor with the fewest open students. **Night mode** is at the bottom of the menu.

## What to say if asked

- WhatsApp, SMS, calls and email run in test mode in the demo. Messages are stored and shown, and nothing reaches a real phone.
- All student data is synthetic.
- AI tool used: Claude Code.

- To show how a channel goes live: **Settings › Setup › Channels › Connect** opens the form where the provider's keys are pasted. Do not paste a real key on camera.
