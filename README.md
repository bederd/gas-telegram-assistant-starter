# GAS Telegram Daily Assistant (Architecture Starter)

> **Scope note:** This repository is a clean, stripped-down architectural reference and starter template extracted from my private personal assistant system. The production codebase stays private because it contains personal schedules, locations, and account-specific automation rules; this template exposes the core serverless pattern, multi-LLM failover chain, and local Node.js test harness without any personal data.

Serverless personal assistant running on Google Apps Script (V8) with zero hosting cost. Connects Telegram to Google Calendar, Google Tasks, Gmail, Open-Meteo weather, and a multi-provider free-tier LLM failover chain.

## Architecture

```text
Telegram Webhook (doPost)
        |
        v
[ chat_id Allowlist Gate ]  (fail-closed via ScriptProperties)
        |
        v
[ Deterministic Command Router ]
   |-- /today    -> Google Calendar API (0 LLM tokens)
   |-- /task     -> Google Tasks API (0 LLM tokens)
   |-- /note     -> Google Tasks Notes list (0 LLM tokens)
   |-- /inbox    -> Gmail unread metadata digest (0 LLM tokens)
   |-- /weather  -> Open-Meteo forecast (no API key)
   +-- free text -> Multi-LLM Failover Chain
                      1. Gemini Primary  (429 / 5xx -> next)
                      2. Gemini Backup   (429 / 5xx -> next)
                      3. Groq OpenAI API (429 / 5xx -> next)
                      4. Cerebras API

Time-Driven Trigger (08:00) -> sendMorningBriefing() -> Telegram
```

## Key Design Decisions

- **Deterministic commands first:** Common read/write actions (`/today`, `/task`, `/note`, `/inbox`, `/weather`) never call an LLM, keeping latency low and free-tier quotas reserved for open-ended queries.
- **Zero-cost LLM failover:** Free API tiers hit `429` rate limits. `callLlmWithFailover` walks through Gemini (primary and backup keys), Groq, and Cerebras automatically, degrading cleanly if all providers are exhausted.
- **Secrets outside code:** Every token, key, and coordinate lives in GAS `ScriptProperties`. The webhook handler fails closed if `ALLOWED_CHAT_ID` is unset.
- **Local VM testability:** Google Apps Script is slow to debug inside the cloud editor. `tests/unit.test.js` runs `src/Code.gs` inside a zero-dependency Node.js `vm` sandbox mocking `UrlFetchApp`, `CalendarApp`, `GmailApp`, `Tasks`, and `PropertiesService`.

## Repository Structure

```text
.
├── src/Code.gs           # Core Apps Script webhook, integrations, and LLM failover
├── tests/unit.test.js    # Zero-dependency Node.js VM unit tests
├── appsscript.json       # GAS V8 manifest with Google Tasks v1 advanced service
├── .clasp.json.example   # Template for clasp CLI deployment
└── LICENSE               # MIT License
```

## Setup (Google Apps Script)

1. Create a new Google Apps Script project (or push with `clasp` after copying `.clasp.json.example` to `.clasp.json`).
2. Enable the **Google Tasks API** advanced service (already declared in `appsscript.json`).
3. Add the following keys under **Project Settings -> Script Properties**:

| Property | Required | Description |
| --- | --- | --- |
| `TELEGRAM_BOT_TOKEN` | Yes | Bot token from BotFather |
| `ALLOWED_CHAT_ID` | Yes | Your numeric Telegram chat ID |
| `GEMINI_API_KEY` | Optional | Primary Gemini API key |
| `GEMINI_API_KEY_2` | Optional | Backup Gemini API key |
| `GROQ_API_KEY` | Optional | Groq API key for failover |
| `CEREBRAS_API_KEY` | Optional | Cerebras API key for failover |
| `HOME_LAT`, `HOME_LON` | Optional | Coordinates for Open-Meteo weather |
| `TIMEZONE` | Optional | IANA timezone (default `UTC`) |
| `PRIMARY_TASK_LIST` | Optional | Default Google Tasks list (default `Tasks`) |
| `NOTES_TASK_LIST` | Optional | Quick notes list (default `Quick Notes`) |

4. Deploy as a **Web App** (`Execute as: Me`, `Who has access: Anyone`) and run `setTelegramWebhook('<WEB_APP_URL>')` once.
5. Run `setupDailyTrigger()` once to schedule the 08:00 morning briefing.

## Running Local Tests

Requires Node.js 18+ (no `npm install` needed):

```bash
node tests/unit.test.js
```

## License

MIT License. See [LICENSE](LICENSE).
