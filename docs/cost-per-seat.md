# Cost per counsellor seat

**₹182 a month per seat to run EduCRM** for an office of 25 counsellors. With phone, WhatsApp and SMS provider fees for a typical month, the all-in figure is **₹1,066**.

Amounts are in rupees before GST. Prices were read on 26 Dec 2026; 1 USD = ₹92.95. The workbook [`EduCRM-cost-per-seat.xlsx`](EduCRM-cost-per-seat.xlsx) holds the same figures as live formulas, so seats and volumes can be changed.

## A. Fixed cost of the platform

| Item | Price | ₹ a month |
|---|---:|---:|
| App and database server (AWS Lightsail Mumbai, 2 vCPU / 2 GB) | $12 | ₹1,115 |
| Video server (self-hosted Jitsi Meet, Lightsail 2 vCPU / 4 GB) | $24 | ₹2,231 |
| Virtual phone number rental (Plivo India) | ₹200 | ₹200 |
| SMS sender (DLT) registration, ₹5,900 a year | ₹492 | ₹492 |
| Backups and domain name (allowance, not from a price page) | ₹500 | ₹500 |
| Software licences (everything is open source or built in) | ₹0 | ₹0 |
| **Fixed cost a month** | | **₹4,538** |
| **Per seat, 25 seats** | | **₹182** |

There is no licence fee. The server uses no paid software, and the code belongs to the office that runs it.

## B. Provider fees for one counsellor in a typical month

| Channel | Volume | Rate | ₹ a month |
|---|---:|---:|---:|
| Phone calls, both legs of a masked call | 1,800 leg-minutes (900 minutes of talk) | ₹0.3800 | ₹684.00 |
| WhatsApp replies inside the 24-hour window (service) | 1,000 messages | ₹0.1150 | ₹115.00 |
| WhatsApp reminders and confirmations (utility) | 150 messages | ₹0.1150 | ₹17.25 |
| WhatsApp re-engagement templates (marketing) | 50 messages | ₹0.8631 | ₹43.16 |
| SMS | 100 messages | ₹0.2000 | ₹20.00 |
| Email (Amazon SES, $0.10 per 1,000) | 500 emails | ₹0.0093 | ₹4.65 |
| Web chat, video sessions, walk-ins | | no provider fee | ₹0 |
| **Provider fees per seat** | | | **₹884** |

These fees go to Meta, the telephony company and the SMS company, and are the same whichever CRM an office uses. The volumes are assumptions; change them in the workbook. A masked call has two legs, the office line and the student, so each minute of talk is billed twice.

## C. All-in

| | ₹ per seat a month |
|---|---:|
| Platform | ₹182 |
| Provider fees | ₹884 |
| **Total** | **₹1,066** |

## The whole office, one month

For 25 counsellors, at the volumes above:

| | ₹ a month |
|---|---:|
| Platform (section A) | ₹4,538 |
| Provider fees, 25 seats × ₹884 | ₹22,102 |
| **Total before GST** | **₹26,640** |
| With 18% GST | ₹31,435 |

That is about ₹3.2 lakh a year before GST. Four of every five rupees are phone minutes; an office that calls less pays less.

## Who carries each channel

| Channel | Connected to | How | What the office pays |
|---|---|---|---|
| WhatsApp | Meta WhatsApp Cloud API, direct | The office's own Meta Business account and number; no reseller in between | ₹0.115 a message; marketing templates ₹0.8631 |
| SMS | MSG91 | DLT-registered sender and templates | ₹0.16 to ₹0.25 an SMS; DLT registration ₹5,900 |
| Phone calls | Plivo (or Exotel, which sells plans) | Click-to-call bridge: the office line rings, then the student; neither side sees the other's number | ₹0.38 a minute per leg; number ₹200 a month |
| Email | Amazon SES, Mumbai region | Sending domain verified with SPF and DKIM | ₹9.30 per 1,000 emails |
| Web chat | Built into EduCRM | A page on the EduCRM server, linked from the college website | ₹0 |
| Video | Jitsi Meet on the office's own server | Open source, self-hosted, India region | Server only (section A) |
| Walk-ins | Built into EduCRM | Walk-ins tab | ₹0 |

Zoho ZeptoMail is the India-hosted alternative for email, at ₹150 per 10,000. The public meet.jit.si service is not used: its terms limit free use and it is not meant for production.

## One office account per channel, shared by everyone

Nobody on staff holds an API key or an account of their own. The office has one account with each provider, the keys sit in the server's settings, and every counsellor, team lead and manager sends through the same gateway under their own EduCRM login. That is also what keeps numbers masked: the provider is called by the server, never by a browser.

| Channel | Accounts and numbers | Provider's own limits |
|---|---|---|
| WhatsApp | One Meta business portfolio. 2 numbers before business verification, 20 after. Meta charges no fee per agent, so any number of staff answer from one number. | 250 new conversations a day before verification, 2,000 after, then 10,000 and 100,000. Replies inside the 24-hour window do not count. 80 messages a second per number. |
| SMS | One MSG91 account, one DLT-registered sender. No free tier. | Each template is approved on DLT before it can be sent. |
| Calls | One Plivo account. One number is enough for click-to-call; each extra number is ₹200 a month. | Business KYC first. 50 calls at once and 2 new calls a second by default. A trial account can ring verified numbers only. |
| Email | One Amazon SES account and one sending domain. | New accounts start in a sandbox: 200 emails a day, to verified addresses only, until AWS grants production access. |
| Video | One Jitsi Meet server the office runs. | Bounded by the server's size; the public meet.jit.si service cannot be embedded. |
| Web chat, walk-ins | Built in. | None. |

Giving each counsellor a private line would add ₹200 a month per number (₹5,000 for 25 seats) and more KYC paperwork, and replies would no longer come from one office identity. The design does not need it.

Two figures above could not be confirmed from a price page: the DLT fee (MSG91 quotes ₹5,000 plus GST per operator; other providers quote about ₹5,900 once) and how many people one 4 GB Jitsi server holds at once.

## What the DPDP Act adds to the bill

Nothing in licence fees. The Act's safeguards are built in: masking and encryption, access control, an access log kept for at least a year, and erasure on request. What it does require from the office is paperwork and attention: a signed data processing contract with each of the four providers above (they act on the office's instructions and the office stays responsible), a plain-language notice at the point of consent, a named person for requests and complaints, and a breach procedure with a 72-hour report. No rule requires an ordinary office to keep data inside India, but the two servers in section A are in India regions in any case.

## Against commercial CRMs

Licence list price per user per month, before tax. Each of these also pays the provider fees in section B.

| Product | Plan | Licence, ₹ | With provider fees, ₹ |
|---|---|---:|---:|
| **EduCRM** | Self-hosted, 25 seats | **₹182** | **₹1,066** |
| Zoho CRM | Standard | ₹800 | ₹1,684 |
| Zoho CRM | Professional | ₹1,400 | ₹2,284 |
| Zoho CRM | Enterprise | ₹2,400 | ₹3,284 |
| Pipedrive | Lite (secondary source) | ₹1,301 | ₹2,185 |
| HubSpot Sales Hub | Starter | ₹1,859 | ₹2,743 |
| Salesforce | Starter Suite | ₹2,324 | ₹3,208 |
| LeadSquared | Sales Pro | ₹2,500 | ₹3,384 |
| LeadSquared | Sales Super | ₹5,000 | ₹5,884 |
| HubSpot Sales Hub | Professional | ₹8,366 | ₹9,250 |
| Salesforce | Pro Suite | ₹9,295 | ₹10,179 |

The cheapest licence in the table is ₹800 a user. EduCRM's platform cost is 23% of that.

## At other office sizes

| Counsellor seats | Platform ₹ per seat |
|---:|---:|
| 10 | ₹454 |
| 25 | ₹182 |
| 50 | ₹91 |
| 100 | ₹45 |

The same two servers are assumed throughout. This has not been load-tested at 100 seats.

## What is not included

- GST.
- Staff time to look after the server.
- WhatsApp marketing campaigns beyond the 50 messages a month shown.
- An office that runs EduCRM on its own computer pays nothing for the two servers, and the data never leaves the building.

## Sources

- WhatsApp Business Platform pricing and INR rate card, effective 1 Oct 2026. https://developers.facebook.com/docs/whatsapp/pricing (official)
- Plivo India voice pricing: ₹0.38 a minute in or out, number ₹200 a month. https://www.plivo.com/voice/pricing/in/ (official)
- MSG91 SMS pricing: ₹0.25 to 0.16 an SMS by pack size; ₹0.20 used. https://msg91.com/in/pricing/sms (official)
- Fast2SMS pricing page, which quotes the ₹5,900 a year DLT fee. https://www.fast2sms.com/pricing (secondary for the DLT fee)
- Amazon SES pricing: $0.10 per 1,000 emails. https://aws.amazon.com/ses/pricing/ (official)
- AWS Lightsail pricing: $12 (2 GB) and $24 (4 GB) a month. https://aws.amazon.com/lightsail/pricing/ (official)
- Jitsi Meet is Apache-2.0 licensed and free to self-host. https://github.com/jitsi/jitsi-meet (official)
- Zoho CRM India pricing. https://www.zoho.com/crm/zohocrm-pricing.html (official)
- HubSpot Sales Hub pricing (USD). https://www.hubspot.com/pricing/sales (official)
- Salesforce small business pricing, India page (USD). https://www.salesforce.com/in/small-business/pricing/ (official)
- LeadSquared Sales CRM pricing. https://www.leadsquared.com/sales-crm-pricing/ (official)
- Pipedrive plan prices as listed by a pricing tracker. https://www.withorb.com/pricing-atlas/pipedrive (secondary)
- Exchange rate: 1 USD = ₹92.95. https://open.er-api.com/v6/latest/USD (secondary; the ECB reference rate implies Rs 92.89)

Notes on the sources: WhatsApp service messages stopped being free on 1 October 2026; a business number now gets 1,000 free a month, which this sheet ignores. Amazon SES accounts opened since July 2026 start on a bundle priced at $0.16 per 1,000; the pay-as-you-go rate used here is still offered. Whether the ₹5,900 DLT fee is one-time or yearly could not be confirmed, so it is counted as yearly. Exotel and Knowlarity do not publish per-minute rates, so Plivo's published rate is used. The Pipedrive figure is from a third-party tracker because the official page could not be read, and another tracker lists different mid-tier prices.
