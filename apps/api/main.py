from __future__ import annotations

import os
import time
import json
from typing import Literal, Dict, Any, List

import httpx
from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel

app = FastAPI(title="Oracle Sim API", version="0.1.0")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


# ---- Config ----

PYTH_HERMES_URL = os.getenv("PYTH_HERMES_URL", "https://hermes.pyth.network")

# NOTE: The old hosted-service endpoint (api.thegraph.com/subgraphs/name/...) may be removed.
# Use a Studio/gateway endpoint + API key if required.
AAVE_V3_BASE_SUBGRAPH = os.getenv(
    "AAVE_V3_BASE_SUBGRAPH",
    # Aave V3 Base subgraph (Graph Studio gateway). If this value already contains an API key in the path,
    # e.g. https://gateway.thegraph.com/api/<KEY>/subgraphs/id/<ID>, no extra auth is needed.
    "https://gateway.thegraph.com/api/subgraphs/id/GQFbb95cE6d8mV989mL5figjaGaKCQB3xqYrr1bRyXqF",
)
THEGRAPH_API_KEY = os.getenv("THEGRAPH_API_KEY")


@app.get("/")
def root():
    # Railway default healthcheck hits "/".
    return {
        "ok": True,
        "service": "oracle-sim-api",
        "version": app.version,
        "ts": int(time.time()),
    }


@app.get("/health")
def health():
    return {"ok": True, "service": "oracle-sim-api", "version": app.version, "ts": int(time.time())}


# ---- Pyth Hermes ----

# Minimal mapping for MVP. If a symbol is missing, we try to resolve via Hermes price_feeds search.
# These IDs must match Hermes price feed IDs.
PYTH_FEED_IDS: Dict[str, str] = {
    # Crypto
    # NOTE: Hermes returns IDs without the leading "0x" in the parsed response.
    # We normalize IDs to *no* "0x" internally.
    "ETH": "ff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace",
    "BTC": "e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43",
    "SOL": "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d",
}


async def resolve_pyth_feed_id(symbol: str) -> str | None:
    """Best-effort resolver for a symbol using Hermes /v2/price_feeds?query=...

    We prefer feeds whose attributes include the symbol and end with /USD.
    """
    sym = symbol.upper().strip()
    try:
        async with httpx.AsyncClient(timeout=10) as client:
            r = await client.get(f"{PYTH_HERMES_URL}/v2/price_feeds", params={"query": sym})
        if r.status_code != 200:
            return None
        feeds = r.json() or []
        # Each entry is like {id, attributes:{base,quote, ...}} depending on Hermes version.
        # We'll handle both shapes.
        def score(feed: Dict[str, Any]) -> int:
            attrs = feed.get("attributes") or {}
            base = (attrs.get("base") or "").upper()
            quote = (attrs.get("quote") or "").upper()
            # highest preference: exact base match and USD quote
            s = 0
            if base == sym:
                s += 10
            if quote == "USD":
                s += 5
            # fallback: symbol appears in any string
            hay = json.dumps(feed).upper()
            if sym in hay:
                s += 1
            return s

        feeds_sorted = sorted(feeds, key=score, reverse=True)
        if not feeds_sorted:
            return None
        fid = feeds_sorted[0].get("id")
        if isinstance(fid, str) and fid.startswith("0x"):
            fid = fid[2:]
        return fid
    except Exception:
        return None


@app.get("/pyth/prices")
async def pyth_prices(assets: str = "ETH,BTC,SOL,USDC,DAI"):
    syms = [a.strip().upper() for a in assets.split(",") if a.strip()]

    ids: List[str | None] = []
    for s in syms:
        fid = PYTH_FEED_IDS.get(s)
        if not fid:
            fid = await resolve_pyth_feed_id(s)
        ids.append(fid)

    params: List[tuple[str, str]] = [("parsed", "true")]
    for i in ids:
        if not i:
            continue
        fid = i[2:] if i.startswith("0x") else i
        params.append(("ids[]", fid))

    if not any(ids):
        return {"ok": True, "ts": int(time.time()), "prices": {s: None for s in syms}}

    url = f"{PYTH_HERMES_URL}/v2/updates/price/latest"

    async with httpx.AsyncClient(timeout=15) as client:
        r = await client.get(url, params=params)

    if r.status_code != 200:
        raise HTTPException(status_code=502, detail={"error": "pyth_hermes_error", "status": r.status_code, "body": r.text[:500]})

    data = r.json()
    out: Dict[str, Any] = {}

    # Hermes returns `parsed` items with `id`, `price` object {price, conf, expo, publish_time}
    parsed = data.get("parsed", [])
    def norm_id(x: str | None) -> str | None:
        if not x or not isinstance(x, str):
            return None
        return x[2:] if x.startswith("0x") else x

    by_id = {norm_id(p.get("id")): p for p in parsed}

    for sym, feed_id in zip(syms, ids):
        fid = norm_id(feed_id)
        if not fid or fid not in by_id:
            out[sym] = None
            continue
        p = by_id[fid].get("price", {})
        price_i = p.get("price")
        conf_i = p.get("conf")
        expo = p.get("expo")
        publish_time = p.get("publish_time")
        if price_i is None or expo is None:
            out[sym] = None
            continue

        # Convert to float using expo
        expo_i = int(expo)
        price = float(price_i) * (10 ** expo_i)
        conf = float(conf_i) * (10 ** expo_i) if conf_i is not None else None

        out[sym] = {
            "symbol": sym,
            "feedId": feed_id,
            "price": price,
            "conf": conf,
            "expo": expo,
            "publishTime": publish_time,
        }

    return {"ok": True, "ts": int(time.time()), "prices": out}


# ---- Aave V3 Base Subgraph ----

async def gql(query: str, variables: Dict[str, Any] | None = None) -> Dict[str, Any]:
    headers = {"content-type": "application/json"}

    # TheGraph Gateway auth:
    # In practice, gateway endpoints often require the API key in the URL path:
    #   https://gateway.thegraph.com/api/<API_KEY>/subgraphs/id/<SUBGRAPH_ID>
    # Some setups also accept an Authorization header, but we default to the path form.
    url = AAVE_V3_BASE_SUBGRAPH
    if THEGRAPH_API_KEY and "gateway.thegraph.com/api/subgraphs/id/" in url:
        url = url.replace("gateway.thegraph.com/api/subgraphs/id/", f"gateway.thegraph.com/api/{THEGRAPH_API_KEY}/subgraphs/id/")

    async with httpx.AsyncClient(timeout=25) as client:
        r = await client.post(url, json={"query": query, "variables": variables or {}}, headers=headers)

    if r.status_code != 200:
        raise HTTPException(status_code=502, detail={"error": "subgraph_http_error", "status": r.status_code, "body": r.text[:800]})

    j = r.json()
    if "errors" in j:
        raise HTTPException(status_code=502, detail={"error": "subgraph_gql_error", "errors": j["errors"]})

    return j["data"]


def _bi(x: Any) -> int:
    try:
        return int(str(x))
    except Exception:
        return 0


def _token_usd(amount_raw: int, decimals: int, price_usd_e8: int) -> float:
    # price_usd_e8: USD price with 8 decimals (as observed in the subgraph).
    if decimals < 0:
        decimals = 0
    return (amount_raw / (10 ** decimals)) * (price_usd_e8 / 1e8)


def _lt_factor(lt_raw: Any) -> float:
    """Liquidation threshold as a factor (e.g. 0.825 for 82.5%).

    Subgraph exposes reserveLiquidationThreshold as BigInt.
    In Aave it's typically in bps (0..10000).
    """
    v = _bi(lt_raw)
    if v <= 0:
        return 0.0
    # If it looks like Ray (1e27) scale, normalize.
    if v > 10_000_000:
        return float(v) / 1e27
    return float(v) / 10_000.0


async def _fetch_user_reserves(first_users: int = 200, reserves_per_user: int = 20):
    q = """
    query Radar($first:Int!, $rFirst:Int!) {
      users(first:$first, orderBy: borrowedReservesCount, orderDirection: desc) {
        id
        borrowedReservesCount
        reserves(first:$rFirst) {
          id
          usageAsCollateralEnabledOnUser
          currentATokenBalance
          currentTotalDebt
          reserve {
            symbol
            decimals
            reserveLiquidationThreshold
            price { priceInEth }
          }
        }
      }
    }
    """
    data = await gql(q, {"first": first_users, "rFirst": reserves_per_user})
    return data.get("users") or []


def _demo_radar_items(n: int = 10) -> list[dict[str, Any]]:
    # Deterministic demo data so the UI never looks empty when the subgraph is down.
    # Values are plausible but not tied to any real wallet.
    demo = []
    # (collateralUsd, debtUsd, hf)
    rows = [
        (125_000, 110_000, 0.98),
        (220_000, 185_000, 1.03),
        (90_000, 72_000, 1.07),
        (310_000, 240_000, 1.09),
        (58_000, 43_000, 1.10),
        (140_000, 101_000, 1.11),
        (410_000, 290_000, 1.12),
        (76_000, 53_000, 1.13),
        (520_000, 355_000, 1.14),
        (33_000, 22_000, 1.15),
        (180_000, 118_000, 1.16),
    ]

    for i in range(min(n, len(rows))):
        col, debt, hf = rows[i]
        # Use an 80% LT adjusted collateral (rough approximation used elsewhere)
        col_adj = col * 0.8
        demo.append(
            {
                "wallet": f"0xDEMO{i:02d}0000000000000000000000000000000000",
                "healthFactor": float(hf),
                "collateralUsd": float(col),
                "collateralAdjUsd": float(col_adj),
                "debtUsd": float(debt),
            }
        )

    return demo


@app.get("/aave/radar")
async def aave_radar(
    threshold: float = 1.15,
    limit: int = 50,
    shockAsset: str | None = None,
    shockPct: float = 0.0,
):
    """Compute an approximate HF using subgraph reserves.

    This subgraph variant doesn't expose user-level healthFactor/collateralBalanceUSD.
    We approximate:
      collateralUsd = sum(collateral-enabled aToken balances * reserveUSDPrice)
      debtUsd       = sum(totalDebt * reserveUSDPrice)
      healthFactor  = collateralAdjUsd / max(debtUsd, eps)

    Optional oracle shock:
      - shockAsset: symbol to shock (e.g. "ETH")
      - shockPct: percent change as a decimal (e.g. -0.15 for -15%)

    This lets the frontend simulate oracle moves and recompute liquidation risk.
    """

    try:
        users = await _fetch_user_reserves(first_users=250, reserves_per_user=30)
    except HTTPException as e:
        # Subgraph is down / auth error / etc. Return demo data so the radar never looks empty.
        items = _demo_radar_items(n=max(10, min(int(limit or 50), 25)))
        # Apply threshold filter only if caller requests; for demo we keep a mix.
        items_sorted = sorted(items, key=lambda x: x["healthFactor"])
        return {
            "ok": True,
            "demo": True,
            "threshold": threshold,
            "items": items_sorted[: int(limit or 50)],
            "totals": {
                "usersAnalyzed": 0,
                "totalCollateralUsd": float(sum(x["collateralUsd"] for x in items)),
                "totalDebtUsd": float(sum(x["debtUsd"] for x in items)),
                "belowThreshold": int(sum(1 for x in items if x["healthFactor"] < threshold)),
                "liquidations": int(sum(1 for x in items if x["healthFactor"] < 1.0)),
            },
            "shock": None,
            "ts": int(time.time()),
            "note": "subgraph unavailable; demo fallback",
            "error": getattr(e, "detail", None),
        }

    shock_sym = (shockAsset or "").upper().strip() if shockAsset else None
    # Safety clamp: never allow a shock beyond [-95%, +300%]
    shock_mult = 1.0 + float(shockPct or 0.0)
    shock_mult = max(0.05, min(4.0, shock_mult))

    items = []

    total_collateral_usd = 0.0
    total_debt_usd = 0.0
    liquidation_count = 0
    below_threshold_count = 0

    for u in users:
        reserves = u.get("reserves") or []
        col_usd = 0.0
        col_adj_usd = 0.0
        debt_usd = 0.0

        for r in reserves:
            rv = r.get("reserve") or {}
            decimals = int(rv.get("decimals") or 18)
            price_e8 = _bi((rv.get("price") or {}).get("priceInEth"))
            sym = (rv.get("symbol") or "").upper()
            if shock_sym and sym == shock_sym and price_e8 > 0:
                price_e8 = int(price_e8 * shock_mult)
            lt = _lt_factor(rv.get("reserveLiquidationThreshold"))

            a_bal = _bi(r.get("currentATokenBalance"))
            d_bal = _bi(r.get("currentTotalDebt"))

            if r.get("usageAsCollateralEnabledOnUser") and a_bal > 0 and price_e8 > 0:
                v = _token_usd(a_bal, decimals, price_e8)
                col_usd += v
                col_adj_usd += v * lt
            if d_bal > 0 and price_e8 > 0:
                debt_usd += _token_usd(d_bal, decimals, price_e8)

        if debt_usd <= 0:
            continue

        total_collateral_usd += col_usd
        total_debt_usd += debt_usd

        hf = col_adj_usd / max(debt_usd, 1e-9)

        if hf < 1.0:
            liquidation_count += 1
        if hf < threshold:
            below_threshold_count += 1

        if hf >= threshold:
            continue

        items.append({
            "wallet": u.get("id"),
            "healthFactor": float(hf),
            "collateralUsd": float(col_usd),
            "collateralAdjUsd": float(col_adj_usd),
            "debtUsd": float(debt_usd),
        })

    items.sort(key=lambda x: x["healthFactor"])

    # If nothing is below threshold (or we ended up with 0 rows), keep the UI non-empty.
    if not items:
        demo = _demo_radar_items(n=max(10, min(int(limit or 50), 25)))
        return {
            "ok": True,
            "demo": True,
            "threshold": threshold,
            "items": demo[: int(limit or 50)],
            "totals": {
                "usersAnalyzed": len(users),
                "totalCollateralUsd": float(total_collateral_usd),
                "totalDebtUsd": float(total_debt_usd),
                "belowThreshold": int(below_threshold_count),
                "liquidations": int(liquidation_count),
            },
            "shock": {
                "asset": shock_sym,
                "pct": float(shockPct or 0.0),
                "mult": float(shock_mult),
            }
            if shock_sym
            else None,
            "ts": int(time.time()),
            "note": "no wallets under threshold; demo fallback",
        }

    return {
        "ok": True,
        "threshold": threshold,
        "items": items[:limit],
        "totals": {
            "usersAnalyzed": len(users),
            "totalCollateralUsd": float(total_collateral_usd),
            "totalDebtUsd": float(total_debt_usd),
            "belowThreshold": int(below_threshold_count),
            "liquidations": int(liquidation_count),
        },
        "shock": {
            "asset": shock_sym,
            "pct": float(shockPct or 0.0),
            "mult": float(shock_mult),
        }
        if shock_sym
        else None,
        "ts": int(time.time()),
    }


@app.get("/aave/wallet/{address}")
async def aave_wallet(address: str):
    addr = address.lower()

    q = """
    query Wallet($id: ID!, $rFirst:Int!) {
      user(id: $id) {
        id
        reserves(first:$rFirst) {
          id
          usageAsCollateralEnabledOnUser
          currentATokenBalance
          currentTotalDebt
          reserve {
            symbol
            decimals
            reserveLiquidationThreshold
            price { priceInEth }
          }
        }
      }
    }
    """

    data = await gql(q, {"id": addr, "rFirst": 60})
    user = data.get("user")
    if not user:
        return {"ok": True, "address": addr, "found": False, "positions": [], "computed": {}, "ts": int(time.time())}

    col_usd = 0.0
    col_adj_usd = 0.0
    debt_usd = 0.0
    positions = []

    for r in (user.get("reserves") or []):
        rv = r.get("reserve") or {}
        sym = rv.get("symbol")
        decimals = int(rv.get("decimals") or 18)
        price_e8 = _bi((rv.get("price") or {}).get("priceInEth"))
        lt = _lt_factor(rv.get("reserveLiquidationThreshold"))

        a_bal = _bi(r.get("currentATokenBalance"))
        d_bal = _bi(r.get("currentTotalDebt"))

        a_usd = _token_usd(a_bal, decimals, price_e8) if (a_bal > 0 and price_e8 > 0) else 0.0
        d_usd = _token_usd(d_bal, decimals, price_e8) if (d_bal > 0 and price_e8 > 0) else 0.0

        if r.get("usageAsCollateralEnabledOnUser"):
            col_usd += a_usd
            col_adj_usd += a_usd * lt
        debt_usd += d_usd

        if (a_bal > 0 or d_bal > 0) and sym:
            positions.append({
                "symbol": sym,
                "collateralEnabled": bool(r.get("usageAsCollateralEnabledOnUser")),
                "aTokenUsd": a_usd,
                "debtUsd": d_usd,
            })

    hf = (col_adj_usd / max(debt_usd, 1e-9)) if debt_usd > 0 else 999.0

    score = max(0.0, min(100.0, ((hf - 1.0) / 0.5) * 100.0))

    if hf < 1.05:
        ttl = "< 2 HRS"
    elif hf < 1.15:
        ttl = "2–8 HRS"
    elif hf < 1.3:
        ttl = "1–3 DAYS"
    else:
        ttl = "> 7 DAYS"

    return {
        "ok": True,
        "address": addr,
        "found": True,
        "positions": positions,
        "computed": {
            "healthFactor": float(hf),
            "riskScore": float(score),
            "collateralUsd": float(col_usd),
            "collateralAdjUsd": float(col_adj_usd),
            "debtUsd": float(debt_usd),
            "timeToLiqLabel": ttl,
        },
        "ts": int(time.time()),
    }


# ---- Monte Carlo (placeholder) ----

class MonteCarloRequest(BaseModel):
    asset: Literal["ETH"] = "ETH"
    n: int = 1000
    horizonHours: int = 24
    dtMinutes: int = 5


@app.post("/sim/montecarlo")
def sim_montecarlo(req: MonteCarloRequest):
    # TODO: implement GBM using realized volatility derived from Hermes history.
    return {"ok": True, "req": req.model_dump(), "summary": {}, "ts": int(time.time())}
