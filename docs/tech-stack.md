# Tech stack brief

| Layer | Choice | Why |
|---|---|---|
| Server | Node.js 22, TypeScript run directly by Node | One runtime, no build step for the server |
| Server libraries | None. Node's own `http`, `crypto` and `sqlite` modules | Nothing third-party sits between the network and student data; no licence fees; nothing to patch but Node |
| Database | SQLite, one file, write-ahead log | No database server to run or pay for; fits one office; schema moves to PostgreSQL unchanged if needed |
| Web app | React 18, Vite 5, TypeScript, plain CSS | Small bundle (about 81 KB compressed), no UI kit to license |
| Public pages | Web chat and booking page in plain TypeScript, English and Hindi | No framework on the pages a visitor loads |
| Live updates | Server-sent events over a signed request | New messages and alerts appear without refresh |
| Device identity | Web Crypto ECDSA P-256, non-extractable key in IndexedDB | Works in every current browser with no software to install on office computers |
| Encryption | AES-256-GCM for contacts, HMAC-SHA-256 look-up index, scrypt for passwords, keyed HMAC-SHA-256 chain for the log | All from Node's standard library |
| Channels | One gateway with seven adapters: WhatsApp Cloud API, SMS, cloud telephony, inbound email, website chat, Jitsi Meet video, walk-in form | Adding or swapping a provider is one adapter |
| Icons and fonts | Lucide, Simple Icons, Sora, Inter, Plus Jakarta Sans, JetBrains Mono | Open licences, served from the app itself |
| Hosting | One small container or virtual server | Dockerfile and Render blueprint included |
| Tests | Node's built-in test runner; Playwright for browser journeys | No test dependencies in the repository |

**Size:** about 7,000 lines across server, web app, styles and tests.

**AI tool used:** Claude Code (Anthropic), for planning, code, tests and documents.
