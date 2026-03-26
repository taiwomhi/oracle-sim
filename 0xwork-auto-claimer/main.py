import json
import os
import random
import subprocess
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Dict, List, Optional, Set, Tuple

import requests
from dotenv import load_dotenv


def log(msg: str) -> None:
    # Railway-friendly stdout logging (no secrets)
    ts = time.strftime('%Y-%m-%d %H:%M:%S')
    print(f"[{ts}] {msg}", flush=True)

# Load .env in the current directory (local / Railway)
load_dotenv()

API_URL = os.getenv("OXWORK_API_URL", "https://api.0xwork.org").rstrip("/")
POLL_SECONDS = float(os.getenv("POLL_SECONDS", "3"))

DELAY_MIN = int(os.getenv("CLAIM_DELAY_MIN_SECONDS", "5"))
DELAY_MAX = int(os.getenv("CLAIM_DELAY_MAX_SECONDS", "30"))

# Followers thresholds:
# - Wallet 1 & 2 (priority wallets) may claim tasks with min_followers <= 5000
# - Other wallets keep the previous rule (<= 2000)
MIN_FOLLOWERS_PRIORITY = int(os.getenv("MIN_FOLLOWERS_PRIORITY", "5000"))
MIN_FOLLOWERS_NONPRIORITY = int(os.getenv("MIN_FOLLOWERS_NONPRIORITY", "2000"))

# Comma-separated task IDs to always skip, e.g. "35,123".
_BLACKLIST_RAW = os.getenv("BLACKLISTED_TASKS", "35")
BLACKLISTED_TASKS: Set[int] = set()
for _p in _BLACKLIST_RAW.replace("[", "").replace("]", "").split(","):
    _p = _p.strip()
    if not _p:
        continue
    try:
        BLACKLISTED_TASKS.add(int(_p))
    except Exception:
        pass

TELEGRAM_BOT_TOKEN = os.getenv("TELEGRAM_BOT_TOKEN")
SUBSCRIBERS_PATH = Path(os.getenv("SUBSCRIBERS_PATH", "./subscribers.json"))
STATE_PATH = Path(os.getenv("STATE_PATH", "./state.json"))
LEGACY_CHAT_ID = os.getenv("TELEGRAM_CHAT_ID")

RPC_URL = os.getenv("RPC_URL", "https://mainnet.base.org")

# Keys for Railway deployment: set WALLET_1_KEY .. WALLET_8_KEY as env vars.
# For local deployments, you can also set these env vars, or keep using the wallet folders.
WALLET_KEYS: List[Tuple[str, Optional[str]]] = [
    ("wallet-1", os.getenv("WALLET_1_KEY")),
    ("wallet-2", os.getenv("WALLET_2_KEY")),
    ("wallet-3", os.getenv("WALLET_3_KEY")),
    ("wallet-4", os.getenv("WALLET_4_KEY")),
    ("wallet-5", os.getenv("WALLET_5_KEY")),
    ("wallet-6", os.getenv("WALLET_6_KEY")),
    ("wallet-7", os.getenv("WALLET_7_KEY")),
    ("wallet-8", os.getenv("WALLET_8_KEY")),
]

# Local fallback (optional): if keys are not provided, we can still run claims by cd'ing into
# existing wallet folders and using 0xwork.cmd. (Not used on Railway.)
WORKSPACE = Path(os.getenv("WORKSPACE", "C:/Users/hp/.openclaw/workspace"))
WALLET_DIRS: List[Tuple[str, Path]] = [
    ("wallet-1", WORKSPACE / "0xwork-wallet"),
    ("wallet-2", WORKSPACE / "0xwork-wallet-2"),
    ("wallet-3", WORKSPACE / "0xwork-wallet-3"),
    ("wallet-4", WORKSPACE / "0xwork-wallet-4"),
    ("wallet-5", WORKSPACE / "0xwork-wallet-5"),
    ("wallet-6", WORKSPACE / "0xwork-wallet-6"),
    ("wallet-7", WORKSPACE / "0xwork-wallet-7"),
    ("wallet-8", WORKSPACE / "0xwork-wallet-8"),
]


def load_json(path: Path, default: Any) -> Any:
    if path.exists():
        try:
            return json.loads(path.read_text(encoding="utf-8"))
        except Exception:
            return default
    return default


def save_json(path: Path, obj: Any) -> None:
    path.write_text(json.dumps(obj, indent=2, sort_keys=True), encoding="utf-8")


def load_subscribers() -> List[str]:
    data = load_json(SUBSCRIBERS_PATH, [])
    subs: List[str] = []
    if isinstance(data, list):
        subs = [str(x) for x in data if str(x).strip()]
    elif isinstance(data, dict) and isinstance(data.get("subscribers"), list):
        subs = [str(x) for x in data["subscribers"] if str(x).strip()]

    # Back-compat fallback
    if not subs and LEGACY_CHAT_ID and str(LEGACY_CHAT_ID).strip():
        subs = [str(LEGACY_CHAT_ID).strip()]

    return subs


def tg_send(chat_id: str, text: str) -> None:
    if not TELEGRAM_BOT_TOKEN:
        return
    url = f"https://api.telegram.org/bot{TELEGRAM_BOT_TOKEN}/sendMessage"
    payload = {
        "chat_id": chat_id,
        "text": text,
        "disable_web_page_preview": True,
    }
    requests.post(url, json=payload, timeout=20)


def tg_broadcast(text: str) -> None:
    subs = load_subscribers()
    for cid in subs:
        try:
            tg_send(cid, text)
        except Exception:
            pass


def fetch_open_tasks(limit: int = 50) -> List[Dict[str, Any]]:
    # API supports status=Open; category optional. We'll fetch all open tasks.
    params = {"status": "Open", "limit": str(limit)}
    r = requests.get(f"{API_URL}/tasks", params=params, timeout=20)
    r.raise_for_status()
    data = r.json()
    if isinstance(data, dict) and isinstance(data.get("tasks"), list):
        return data["tasks"]
    if isinstance(data, list):
        return data
    return []


def get_chain_task_id(t: Dict[str, Any]) -> Optional[int]:
    v = t.get("chain_task_id") or t.get("chainTaskId") or t.get("id")
    try:
        return int(v)
    except Exception:
        return None


def get_bounty(t: Dict[str, Any]) -> float:
    v = t.get("bounty_amount") or t.get("bounty") or 0
    try:
        return float(v)
    except Exception:
        return 0.0


def get_min_followers(t: Dict[str, Any]) -> Optional[int]:
    v = t.get("min_followers")
    if v is None:
        return None
    try:
        return int(v)
    except Exception:
        return None


def is_priority_task(t: Dict[str, Any], highest_bounty_id: Optional[int]) -> bool:
    """Priority wallets (W1/W2) are allowed up to MIN_FOLLOWERS_PRIORITY.

    - Never treat a task as priority if min_followers > MIN_FOLLOWERS_PRIORITY.
    - Highest-bounty priority only applies when the followers requirement is within limit.
    """
    tid = get_chain_task_id(t)
    mf = get_min_followers(t)

    # If followers requirement is known and exceeds limit, it's not priority.
    if mf is not None and mf > MIN_FOLLOWERS_PRIORITY:
        return False

    # Within followers limit (or unknown), priority if it's the highest bounty.
    if highest_bounty_id is not None and tid == highest_bounty_id:
        return True

    # Otherwise it's still a claimable task (handled by task_claimable), but not priority.
    return False


def _task_text(t: Dict[str, Any]) -> str:
    parts: List[str] = []
    for k in [
        "title",
        "name",
        "description",
        "instructions",
        "requirements",
        "deliverable",
        "deliverables",
        "category",
        "type",
        "platform",
    ]:
        v = t.get(k)
        if v is None:
            continue
        if isinstance(v, (dict, list)):
            try:
                v = json.dumps(v)
            except Exception:
                v = str(v)
        parts.append(str(v))
    return "\n".join(parts).lower()


def task_claimable(t: Dict[str, Any]) -> Tuple[bool, str]:
    """Return (claimable, reason).

    Conservative filter: if we are not confident we can complete it, we SKIP.
    """
    tid = get_chain_task_id(t)
    if tid is not None and tid in BLACKLISTED_TASKS:
        return False, f"blacklisted task_id={tid}"

    mf = get_min_followers(t)

    # Hard cap: if followers requirement is too high even for W1/W2, skip always.
    if mf is not None and mf > MIN_FOLLOWERS_PRIORITY:
        return False, f"requires >{MIN_FOLLOWERS_PRIORITY} followers (min_followers={mf})"

    # If followers requirement is above the non-priority threshold, we will only allow
    # claiming via W1/W2 (handled later when choosing wallets).
    if mf is not None and mf > MIN_FOLLOWERS_NONPRIORITY:
        return True, f"priority-only followers gate (min_followers={mf})"

    text = _task_text(t)

    # Always skip tasks that require deploying to 0xwork product pages
    if any(
        s in text
        for s in [
            "0xwork.org/products",
            "0xwork.org/product",
            "deploying live code to 0xwork.org/products",
            "publish on 0xwork.org/products",
        ]
    ):
        return False, "requires deployment to 0xwork.org/products"

    # Keep skipping IRL/physical proof tasks
    irl_skip = [
        "irl",
        "in real life",
        "in-person",
        "in person",
        "meet up",
        "attend",
        "event",
        "take a selfie",
        "selfie",
        "photo of you",
        "video of you",
        "receipt",
        "shipping",
        "deliver to",
    ]
    if any(s in text for s in irl_skip):
        return False, "requires IRL/physical proof"

    # Smart contract deployment tasks: attempt only "simple" ones (ERC20/basic contracts)
    contract_markers = [
        "smart contract",
        "solidity",
        "foundry",
        "hardhat",
        "deploy contract",
        "contract deployment",
        "token contract",
        "erc20",
        "erc-20",
        "write a smart contract",
        "deploy an erc20",
    ]
    complex_contract_markers = [
        "audit",
        "defi",
        "lending",
        "dex",
        "amm",
        "bridge",
        "cross-chain",
        "upgradeable",
        "proxy",
        "diamond",
        "governance",
        "staking",
        "vault",
        "oracle",
        "zk",
        "merkle",
        "multisig",
        "timelock",
    ]
    if any(s in text for s in contract_markers):
        if any(s in text for s in complex_contract_markers):
            return False, "smart contract task looks complex (skipping)"
        if any(s in text for s in ["erc20", "erc-20", "basic", "simple"]):
            return True, "allowed: simple smart contract deployment (erc20/basic)"
        return False, "smart contract task but not clearly simple (skipping)"

    allow = [
        "write",
        "writing",
        "research",
        "thread",
        "twitter",
        "x.com",
        "meme",
        "memes",
        "content",
        "blog",
        "article",
        "post",
        "marketing",
        "promote",
        "copywriting",
        "design",
        "simple script",
        "script",
        # marketplace/listing tasks are now allowed (as requested)
        "marketplace",
        "list on",
        "listing",
        "opensea",
        "gumroad",
        "shopify",
        "etsy",
        "product hunt",
    ]
    if any(a in text for a in allow):
        return True, "allowed: writing/research/content/marketing/simple scripts"

    return False, "filtered: unclear if we can complete"


def _run_cmd(cmd: List[str], env: Optional[Dict[str, str]] = None) -> Dict[str, Any]:
    p = subprocess.run(cmd, capture_output=True, text=True, timeout=120, env=env)
    out = (p.stdout or "").strip()
    err = (p.stderr or "").strip()
    raw = out if out else err
    try:
        return json.loads(raw)
    except Exception:
        return {"ok": False, "error": raw or f"exit {p.returncode}"}


def run_claim_with_key(private_key: str, chain_task_id: int) -> Dict[str, Any]:
    # Linux/Railway path: use `0xwork` CLI with env vars (no filesystem wallets required)
    env = dict(os.environ)
    env["PRIVATE_KEY"] = private_key
    env["API_URL"] = API_URL
    env["RPC_URL"] = RPC_URL

    # `0xwork` is expected to be installed in the container.
    cmd = ["0xwork", "claim", str(chain_task_id)]
    return _run_cmd(cmd, env=env)


def run_claim_local(wallet_dir: Path, chain_task_id: int) -> Dict[str, Any]:
    # Windows local fallback: use cmd.exe to avoid PowerShell execution policy issues.
    cmd = [
        "cmd",
        "/c",
        f'cd /d "{wallet_dir}" && "C:\\Users\\hp\\AppData\\Roaming\\npm\\0xwork.cmd" claim {chain_task_id}',
    ]
    return _run_cmd(cmd)


@dataclass
class ScheduledClaim:
    task_id: int
    created_ts: float
    due_ts: float
    priority: bool
    followers_priority_only: bool


def pick_wallet_for_nonpriority(rr_idx: int) -> Tuple[int, int]:
    # wallets 3..8
    start = 2  # index in WALLETS list
    count = 6
    pick = start + (rr_idx % count)
    return pick, rr_idx + 1


def _run_loop() -> None:
    st: Dict[str, Any] = load_json(STATE_PATH, {})
    seen: Set[str] = set(str(x) for x in st.get("seen", []))
    rr_idx = int(st.get("rr_idx", 0) or 0)

    scheduled: Dict[int, ScheduledClaim] = {}

    tg_broadcast(
        f"0xWork auto-claimer started. Poll={POLL_SECONDS}s, delay={DELAY_MIN}-{DELAY_MAX}s. Priority: min_followers<={MIN_FOLLOWERS_PRIORITY} or highest bounty."
    )
    log(f"boot poll={POLL_SECONDS}s delay={DELAY_MIN}-{DELAY_MAX}s rpc={RPC_URL}")

    next_heartbeat = 0.0

    while True:
        now = time.time()

        # Heartbeat every 2 minutes so we can see it's alive even if no new tasks.
        if now >= next_heartbeat:
            next_heartbeat = now + 120.0
            try:
                # We'll emit the exact required string format.
                # (We also log per-poll below.)
                tasks_hb = fetch_open_tasks(limit=50)
                log(f"poll ok: got {len(tasks_hb)} open tasks")
            except Exception as e:
                log(f"heartbeat error: {type(e).__name__}: {e}")

        try:
            log("poll attempt: fetching open tasks")
            tasks = fetch_open_tasks(limit=50)
            log(f"poll attempt ok: got {len(tasks)} open tasks")
            if tasks:
                highest = max(tasks, key=get_bounty)
                highest_id = get_chain_task_id(highest)
            else:
                highest_id = None

            # schedule claims for newly seen tasks
            for t in tasks:
                tid = get_chain_task_id(t)
                if tid is None:
                    continue
                tid_s = str(tid)
                if tid_s in seen:
                    continue

                seen.add(tid_s)
                claimable, why = task_claimable(t)
                if not claimable:
                    msg = f"⏭️ Skipping task #{tid} (bounty ${get_bounty(t):.2f}): {why}"
                    tg_broadcast(msg)
                    log(msg)
                    continue

                mf = get_min_followers(t)
                followers_priority_only = bool(mf is not None and mf > MIN_FOLLOWERS_NONPRIORITY)

                # Priority if it's highest bounty (within followers limit) OR if followers gate requires W1/W2.
                pr = is_priority_task(t, highest_bounty_id=highest_id) or followers_priority_only

                delay = random.randint(DELAY_MIN, DELAY_MAX)
                scheduled[tid] = ScheduledClaim(
                    task_id=tid,
                    created_ts=now,
                    due_ts=now + delay,
                    priority=pr,
                    followers_priority_only=followers_priority_only,
                )

                mf_s = "none" if mf is None else str(mf)
                gate = "W1/W2 only" if followers_priority_only else "any"
                msg = f"New task spotted #{tid} (bounty ${get_bounty(t):.2f}, min_followers={mf_s}). Scheduled claim in ~{delay}s. Priority={pr} gate={gate}. Filter=PASS ({why})"
                tg_broadcast(msg)
                log(msg)

            # execute due claims
            due_ids = [tid for tid, sc in scheduled.items() if now >= sc.due_ts]
            for tid in sorted(due_ids):
                sc = scheduled.pop(tid)

                # re-check if still open before wasting claims
                still_open = any(get_chain_task_id(x) == tid for x in tasks)
                if not still_open:
                    msg = f"Task #{tid} was claimed by someone else before our attempt."
                    tg_broadcast(msg)
                    log(msg)
                    continue

                if sc.priority or sc.followers_priority_only:
                    wallet_order = [0, 1]  # wallet-1 then wallet-2
                else:
                    pick, rr_idx = pick_wallet_for_nonpriority(rr_idx)
                    wallet_order = [pick]

                claimed = False
                for widx in wallet_order:
                    wname, key = WALLET_KEYS[widx]

                    log(f"claim attempt task={tid} wallet={wname}")

                    if key:
                        res = run_claim_with_key(key, tid)
                    else:
                        # local fallback
                        _, wdir = WALLET_DIRS[widx]
                        res = run_claim_local(wdir, tid)

                    if res.get("ok"):
                        tx = res.get("txHash")
                        msg = f"✅ Claimed task #{tid} with {wname}. txHash={tx}"
                        tg_broadcast(msg)
                        log(msg)
                        claimed = True
                        break
                    else:
                        err = str(res.get("error") or "claim failed")
                        err_short = err if len(err) <= 300 else err[:300] + "…"
                        msg = f"❌ {wname} claim #{tid} failed: {err_short}"
                        tg_broadcast(msg)
                        log(msg)

                if not claimed:
                    # If not claimed by us, it may have been taken or some other error.
                    pass

            st["seen"] = list(seen)[-5000:]
            st["rr_idx"] = rr_idx
            save_json(STATE_PATH, st)

        except Exception as e:
            msg = f"auto-claimer error: {type(e).__name__}: {e}"
            tg_broadcast(msg)
            log(msg)

        time.sleep(POLL_SECONDS)


def main() -> None:
    # Self-heal: if anything crashes outside the inner try/except, restart loop.
    while True:
        try:
            _run_loop()
        except Exception as e:
            log(f"FATAL loop crash: {type(e).__name__}: {e} (restarting in 5s)")
            time.sleep(5)


if __name__ == "__main__":
    main()
