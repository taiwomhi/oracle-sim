# 0xWork Auto-Claimer (Oracle Sim monorepo)

Worker process that polls 0xWork open tasks and attempts to claim them using local wallet folders.

## Config
All secrets should be set in Railway Variables.

Key env vars:
- `OXWORK_API_URL` (default: https://api.0xwork.org)
- `POLL_SECONDS`
- `TELEGRAM_BOT_TOKEN` (optional)
- `MIN_FOLLOWERS_PRIORITY`
- `CLAIM_DELAY_MIN_SECONDS` / `CLAIM_DELAY_MAX_SECONDS`
- `WORKSPACE` (path where `0xwork-wallet*` folders exist)

## Wallets
Wallet folders expected under `WORKSPACE`:
- `0xwork-wallet` (wallet-1)
- `0xwork-wallet-2` ... `0xwork-wallet-9`

Each wallet folder should contain a `.env` with `PRIVATE_KEY=...`.

## Run
```bash
pip install -r requirements.txt
python main.py
```
