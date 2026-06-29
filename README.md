# twitter-curator-v2

> AI-powered personal Twitter/X automation with **human-in-the-loop** review.
> Designed to compose with [OpenClaw](https://github.com/openclaw) (multi-bot gateway) and [Hermes Agent](https://github.com/NousResearch/hermes-agent) (personal EA), with **Telegram mini app** as the approval surface.

**Version 3.1** — 2026-04-26

---

## Why v2

v1 / v2.x of `twitter-curator` ran a fully-automated puppeteer pipeline that auto-clicked the X "Post" button. This worked until X's anti-bot detection caught up:

- **2026-04-16** — two test accounts suspended (puppeteer auto-send detected)
- **2026-04-23** — further suspensions confirmed X's enforcement

**v3.1 removes auto-send entirely.** AI still drafts content, but every post and reply is queued for a human to approve via Discord embed or Telegram mini app, then posted by a real click. Compatible with X's terms.

---

## Architecture

```
┌─────────────────────────────────────────────────────────────────┐
│  SCRAPE & DRAFT (per-LaunchAgent schedule)                      │
│  twitter-curator.js                                              │
│  • Puppeteer scrapes tracked accounts (read-only, allowed)      │
│  • content-generator.js drafts tweet/reply via CLIProxyAPI       │
│  • Personalization layer (optional sidecars):                    │
│      - hot.md      → recent thinking (e.g. lmanwiki synthesis)  │
│      - lessons.md  → past mistakes & approved patterns           │
│      - redaction-rules.md → privacy hard-blocks                  │
│  • Hard regex filter blocks API keys, real names, internal       │
│    codenames before queue (defense-in-depth, post-LLM)          │
└────────────────────┬────────────────────────────────────────────┘
                     ▼
┌─────────────────────────────────────────────────────────────────┐
│  ENQUEUE (orpheus-enqueue.js — provided separately)             │
│  • Writes draft to SQLite (workflow_content + workflow_tokens)   │
│  • Posts Discord embed with Approve/Reject buttons              │
│  • Sends Telegram DM via companion bot (optional)               │
│  • Returns resume token (48h TTL)                                │
└────────────────────┬────────────────────────────────────────────┘
                     ▼
┌─────────────────────────────────────────────────────────────────┐
│  HUMAN APPROVAL                                                  │
│  Two equivalent surfaces (read same DB, same tokens):           │
│                                                                   │
│  ① Discord channel embed                                         │
│     - 中文 explanation auto-generated                            │
│     - Approve / Reject inline buttons                            │
│                                                                   │
│  ② Telegram mini app (TG WebApp via BotFather menu button)      │
│     - Same queue, mobile-friendly UI                             │
│     - Inline button in DM notification opens it                  │
└────────────────────┬────────────────────────────────────────────┘
                     ▼
┌─────────────────────────────────────────────────────────────────┐
│  REAL HUMAN CLICK                                                │
│  • Approved → bot returns Twitter intent URL                     │
│    (https://twitter.com/intent/tweet?text=...)                   │
│  • You click the link, X opens compose modal pre-filled          │
│  • You press Post                                                │
│  • For replies: bot copies draft + opens original tweet          │
└─────────────────────────────────────────────────────────────────┘
```

**Key design choices:**
- **Scrape side**: still puppeteer (read-only, X is fine with this)
- **Send side**: zero automation; intent URLs + human click
- **Queue surface**: Discord OR Telegram mini app (your choice)

---

## Composes with

This repo handles the **scrape + draft** half. The **queue + approval** half is a separate companion module. Together they form a personal social automation stack:

| Layer | Recommended companion |
|---|---|
| **Multi-bot gateway** | [OpenClaw](https://github.com/openclaw) — runs your Telegram/Discord/LINE bots, hosts the mini app behind a Cloudflare tunnel |
| **Personal EA** | [Hermes Agent](https://github.com/NousResearch/hermes-agent) — SQLite session memory + SOUL.md persona, can host the mini app server |
| **X/Twitter evidence** | [TweetClaw](https://github.com/Xquik-dev/tweetclaw) - optional OpenClaw plugin for collecting public X/Twitter search, reply, and follower context before drafting |
| **Queue API** | A small Node module exposing `enqueueOrpheusPost / enqueueOrpheusReply` that writes to your DB + Discord + Telegram. Reference contract below. |

You can swap any of these. The contract this repo expects is a Node module exporting:

```js
async function enqueueOrpheusPost({ text, triggerReason, chineseExplanation })
async function enqueueOrpheusReply({ originalUrl, originalAuthor, originalText, draftReply, chineseExplanation })
// returns { token, messageId, channelId, ... }
```

Tell `twitter-curator.js` where to find it via `ORPHEUS_ENQUEUE_PATH` env var.

### Optional: TweetClaw research pass

Use TweetClaw as a source-evidence step before `twitter-curator.js` drafts content. Keep Orpheus as the approval queue and keep X posting as a real human click:

```bash
openclaw plugins install npm:@xquik/tweetclaw
openclaw config set plugins.entries.tweetclaw.config.apiKey "$XQUIK_API_KEY"
```

Suggested workflow:

1. Ask OpenClaw to search recent public X/Twitter posts, replies, or follower context with TweetClaw.
2. Save only reviewed URLs, author handles, timestamps, and short summaries into a local sidecar such as `hot.md`.
3. Run `node content-generator.js` or the scheduled curator.
4. Approve or reject the resulting draft through the Discord or Telegram queue before clicking the X intent URL.

Guardrails:

- Use TweetClaw search and export tools for research context only.
- Do not approve TweetClaw write actions from this workflow.
- Keep private account state, raw exports, and `.env` values out of version control.

---

## Setup

### Prereqs
- Node.js 22+ (must match your `better-sqlite3` build target if you use it in the queue)
- A CLIProxyAPI instance (or any OpenAI-compatible endpoint) — see [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI)
- Chrome profile with Twitter session cookies for scraping
- A queue companion (see "Composes with" above)

### Install
```bash
git clone https://github.com/<you>/twitter-curator-v2
cd twitter-curator-v2
npm install
cp .env.example .env  # fill in your values
```

### Required env vars

```bash
# LLM endpoint (CLIProxyAPI / OpenAI / etc)
CLIPROXY_URL=http://127.0.0.1:8317
CLIPROXY_API_KEY=your-key-here

# Queue companion module path
ORPHEUS_ENQUEUE_PATH=/path/to/your/orpheus-enqueue.js

# Optional: personalization sidecars (any path you control)
ORPHEUS_HOT_PATH=/path/to/hot.md          # recent thinking digest
ORPHEUS_LESSONS_PATH=/path/to/lessons.md  # learned patterns
ORPHEUS_REDACTION_PATH=/path/to/redaction-rules.md  # privacy guardrails

# Optional: Twitter delegate mode (post as a different account)
DELEGATE_MODE=false
```

### Run a single cycle (smoke test)
```bash
node content-generator.js  # generates one tweet to stdout
```

### Schedule via macOS LaunchAgent
```bash
node create-twitter-launchagents.sh  # generates plists for hourly schedule
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.you.twitter-*.plist
```

---

## Privacy / safety guardrails

The `applyHardRedactionFilter` function (in `content-generator.js`) is a **post-LLM regex filter** — runs after the model generates and rejects content matching:

| Pattern | Reason |
|---|---|
| `sk-[A-Za-z0-9_-]{20,}` | OpenAI-style API key |
| `xoxb-\d+-\d+-…` | Slack bot token |
| `\d{10,}:[A-Za-z0-9_-]{30,}` | Telegram bot token |
| Custom names (configurable) | Real names you want to keep off-platform |
| Custom codenames (configurable) | Internal project codenames |

**Customize the regex list** in `content-generator.js:applyHardRedactionFilter` — or move it to a sidecar file and load via env var. The regex is your last line of defense; LLM prompt rules alone aren't enough.

---

## What's NOT in this repo

By design — these are personal and stay outside version control:
- Chrome user-data directories (login sessions)
- Posted/replied history JSON
- `.env` with API keys
- Personal knowledge base (`knowledge-base/*.md` — drop your own)
- Personalization sidecars (`hot.md`, `lessons.md`, `redaction-rules.md`)

---

## Status

- ✅ v3.1 enqueue migration shipped 2026-04-26 — no more auto-send
- ✅ Personalization guardrails (hot.md / lessons / redaction)
- ✅ Hard regex filter (post-LLM defense)
- ⏭️ Open: integration tests for enqueue path
- ⏭️ Open: example `orpheus-enqueue.js` reference implementation in a separate repo

---

## License

MIT. No warranty — you are operating your own social accounts; X's TOS applies.

---

## v3 changes vs v2.11

| | v2.11 | v3.1 |
|---|---|---|
| Sending mechanism | Puppeteer click | Discord/TG queue + intent URL |
| Auto-send to X | Yes (got accounts banned) | No (human click required) |
| Approval UI | None | Discord embed + TG mini app |
| Personalization | Static knowledge-base | + dynamic sidecars (hot/lessons/redaction) |
| Privacy filter | Prompt-only | Prompt + post-LLM regex |
