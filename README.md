# LiquidSense — DeFi Liquidation Radar (Pyth Hackathon)

LiquidSense is a hackathon demo that surfaces **at-risk Aave V3 positions on Base** and lets you run quick **price-shock scenarios** using **Pyth price feeds**.

**Live demo**
- Frontend: https://liquidsense.vercel.app (alias: https://oracle-sim.vercel.app)
- API: https://considerate-success-production-8c54.up.railway.app

---

## What it does

- **Live Pyth prices** (BTC / ETH / SOL) via Hermes, exposed through the API.
- **Aave V3 Base liquidation radar** powered by The Graph subgraph.
- **Health factor (HF)** computed from on-chain position data using a **liquidation-threshold-adjusted** approximation.
- **Oracle Shock Simulator**: apply a configurable shock (e.g. `ETH -15%`) and see how aggregate risk metrics shift.
- **Wallet Checker**: inspect a single wallet’s collateral/borrow breakdown and estimated liquidation distance.

---

## Repo layout

- `apps/api` — FastAPI backend
- `apps/web` — Vite + React frontend

---

## Local development

### API

```bash
cd apps/api
python -m venv .venv
.venv\Scripts\activate
pip install -r requirements.txt
uvicorn main:app --reload --port 8000
```

Environment variables:
- `AAVE_V3_BASE_SUBGRAPH` — The Graph gateway URL (with key in the path)

### Web

```bash
cd apps/web
npm install
npm run dev
```

Environment variables:
- `VITE_API_URL` — Base URL of the deployed API (or your local API)

---

## Key endpoints

- `GET /health`
- `GET /pyth/prices`
- `GET /aave/radar?limit=20&shockAsset=ETH&shockPct=-15`
- `GET /aave/wallet/{address}`

---

## Notes

This repository is intentionally kept **judge-facing** and contains **only** LiquidSense code.
