# 0xWork Auto-Claimer (local)

Fast local auto-claim bot that polls 0xWork and claims tasks across multiple wallets.

## Why local
Claiming requires wallet private keys. This runner uses the existing wallet folders in:
`C:\Users\hp\.openclaw\workspace\0xwork-wallet*`

## Features
- Polls open tasks frequently (default: every 3s)
- Schedules claim attempts with a random delay (default: 5–30s)
- Priority rule:
  - tasks with `min_followers <= 2000` (or no requirement)
  - OR the highest bounty task currently open
  - → try **wallet 1** then **wallet 2**
- All other tasks → claim via wallets 3–8 (round-robin)
- Sends claim result reports to Telegram **to ALL subscribers** (reads the same `subscribers.json` used by the telegram bot)

## Setup
1) Ensure your wallet folders exist:
- `0xwork-wallet` (main)
- `0xwork-wallet-2` ... `0xwork-wallet-8`

2) Ensure the Telegram bot has a valid `subscribers.json` (users must send `/start` to subscribe).

3) Create a `.env` for this runner (optional) or set environment variables.

## Environment Variables
- `TELEGRAM_BOT_TOKEN` (required to send reports)
- `SUBSCRIBERS_PATH` (default: `../oracle-sim/0xwork-telegram-bot/subscribers.json`)
- `STATE_PATH` (default: `./state.json`)
- `POLL_SECONDS` (default: `3`)
- `CLAIM_DELAY_MIN_SECONDS` (default: `5`)
- `CLAIM_DELAY_MAX_SECONDS` (default: `30`)
- `MIN_FOLLOWERS_PRIORITY` (default: `2000`)
- `OXWORK_API_URL` (default: `https://api.0xwork.org`)

## Run
From PowerShell:

```powershell
cd C:\Users\hp\.openclaw\workspace\0xwork-auto-claimer
python main.py
```

## Notes
- This uses `0xwork.cmd` and will attempt on-chain claims. Make sure each wallet folder has a valid `.env` with `PRIVATE_KEY`.
- If you want this to run 24/7, deploy it as a Railway worker **only if** you explicitly want keys stored in Railway.
