import json
import os
import time
from pathlib import Path
from typing import Any, Dict, List, Optional, Set, Tuple

import requests

API_URL = os.getenv("OXWORK_API_URL", "https://api.0xwork.org").rstrip("/")
BOT_TOKEN = os.getenv("TELEGRAM_BOT_TOKEN")

# Back-compat: if TELEGRAM_CHAT_ID is provided, we auto-subscribe it on boot.
LEGACY_CHAT_ID = os.getenv("TELEGRAM_CHAT_ID")

CATEGORIES = [c.strip() for c in os.getenv("CATEGORIES", "Code,Research,Writing,Data,Creative,Social").split(",") if c.strip()]
MIN_BOUNTY = os.getenv("MIN_BOUNTY")
POLL_SECONDS = int(os.getenv("POLL_SECONDS", "300"))
TG_POLL_SECONDS = int(os.getenv("TG_POLL_SECONDS", "2"))
HEALTHCHECK_SECONDS = int(os.getenv("HEALTHCHECK_SECONDS", "300"))  # 5 minutes

# Persistence: Railway containers reset filesystem on redeploy.
# If a Railway Volume is mounted at /data, we store state + subscribers there by default.
_default_data_dir = Path(os.getenv("DATA_DIR", "/data"))
DATA_DIR = _default_data_dir if _default_data_dir.exists() else Path(".")

STATE_PATH = Path(os.getenv("STATE_PATH", str(DATA_DIR / "state.json")))
SUBSCRIBERS_PATH = Path(os.getenv("SUBSCRIBERS_PATH", str(DATA_DIR / "subscribers.json")))


def _ensure_parent_dir(path: Path) -> None:
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
    except Exception:
        pass


def _load_json(path: Path, default: Any) -> Any:
    if path.exists():
        try:
            return json.loads(path.read_text(encoding="utf-8"))
        except Exception:
            return default
    return default


def _save_json(path: Path, obj: Any) -> None:
    _ensure_parent_dir(path)
    path.write_text(json.dumps(obj, indent=2, sort_keys=True), encoding="utf-8")


def _load_state() -> Dict[str, Any]:
    st = _load_json(STATE_PATH, {})
    return st if isinstance(st, dict) else {}


def _save_state(st: Dict[str, Any]) -> None:
    _save_json(STATE_PATH, st)


def _load_subscribers() -> Set[str]:
    data = _load_json(SUBSCRIBERS_PATH, [])
    if isinstance(data, list):
        return set(str(x) for x in data if str(x).strip())
    if isinstance(data, dict) and isinstance(data.get("subscribers"), list):
        return set(str(x) for x in data["subscribers"] if str(x).strip())
    return set()


def _save_subscribers(subs: Set[str]) -> None:
    # store as a simple list for easy manual edits
    _save_json(SUBSCRIBERS_PATH, sorted(subs))


def fetch_open_tasks(category: str, limit: int = 50) -> List[Dict[str, Any]]:
    params = {
        "status": "Open",
        "category": category,
        "limit": str(limit),
    }
    if MIN_BOUNTY:
        params["min_bounty"] = str(MIN_BOUNTY)

    r = requests.get(f"{API_URL}/tasks", params=params, timeout=20)
    r.raise_for_status()
    data = r.json()

    # API may return {tasks:[...]}
    if isinstance(data, dict) and isinstance(data.get("tasks"), list):
        return data["tasks"]
    if isinstance(data, list):
        return data
    return []


def _run_cmd(cmd: List[str], env: Optional[Dict[str, str]] = None) -> Dict[str, Any]:
    """Run a command and attempt to parse JSON output."""
    import subprocess

    p = subprocess.run(cmd, capture_output=True, text=True, timeout=180, env=env)
    out = (p.stdout or "").strip()
    err = (p.stderr or "").strip()
    raw = out if out else err
    try:
        return json.loads(raw)
    except Exception:
        return {"ok": False, "error": raw or f"exit {p.returncode}"}


def run_claim_with_key(private_key: str, chain_task_id: int) -> Dict[str, Any]:
    """Claim a task using the 0xWork CLI (must be installed in container)."""
    env = dict(os.environ)
    env["PRIVATE_KEY"] = private_key
    env["API_URL"] = API_URL
    env["RPC_URL"] = RPC_URL

    cmd = ["0xwork", "claim", str(chain_task_id)]
    return _run_cmd(cmd, env=env)


def _task_claim_entry_keyboard(task_id: str) -> Dict[str, Any]:
    return {
        "inline_keyboard": [
            [
                {
                    "text": "🎯 Claim This Task",
                    "callback_data": f"pick:{task_id}",
                }
            ]
        ]
    }


def _wallet_picker_keyboard(task_id: str) -> Dict[str, Any]:
    # Always show W1..W8 (even if missing keys). We'll fail gracefully on click.
    rows: List[List[Dict[str, str]]] = []
    row: List[Dict[str, str]] = []
    for i, (label, _key) in enumerate(WALLET_KEYS, start=1):
        row.append({"text": label, "callback_data": f"claim:{task_id}:{i}"})
        if len(row) == 4:
            rows.append(row)
            row = []
    if row:
        rows.append(row)
    return {"inline_keyboard": rows}


def health_check_0xwork() -> Tuple[bool, Optional[int], str]:
    """Returns (ok, status_code, note).

    We only treat HTTP 502 as "API down" per requirements.
    """
    try:
        r = requests.get(f"{API_URL}/tasks", params={"status": "Open", "limit": "1"}, timeout=20)
        if r.status_code == 502:
            return False, 502, "502 from /tasks"
        # Any other response means the API is "back" for our purposes.
        if 200 <= r.status_code < 300:
            return True, r.status_code, "ok"
        return True, r.status_code, f"non-502 status {r.status_code}"
    except requests.RequestException as e:
        # Network errors are not part of the 502-only requirement; don't spam "down".
        return True, None, f"request error: {type(e).__name__}"


def tg_send(chat_id: str, text: str, reply_markup: Optional[Dict[str, Any]] = None) -> None:
    if not BOT_TOKEN:
        # allow running without telegram for testing
        print(f"[tg disabled] -> {chat_id}: {text}")
        return

    url = f"https://api.telegram.org/bot{BOT_TOKEN}/sendMessage"
    payload: Dict[str, Any] = {
        "chat_id": chat_id,
        "text": text,
        "disable_web_page_preview": True,
    }
    if reply_markup:
        payload["reply_markup"] = reply_markup

    r = requests.post(url, json=payload, timeout=20)
    r.raise_for_status()


def tg_broadcast(chat_ids: Set[str], text: str, reply_markup: Optional[Dict[str, Any]] = None) -> None:
    for cid in sorted(chat_ids):
        try:
            tg_send(cid, text, reply_markup=reply_markup)
        except Exception as e:
            # don't crash the whole bot because one chat is invalid
            print(f"tg_send failed for {cid}: {type(e).__name__}: {e}")


def tg_answer_callback(callback_query_id: str, text: str = "") -> None:
    if not BOT_TOKEN:
        return
    url = f"https://api.telegram.org/bot{BOT_TOKEN}/answerCallbackQuery"
    payload: Dict[str, Any] = {"callback_query_id": callback_query_id}
    if text:
        payload["text"] = text
    try:
        requests.post(url, json=payload, timeout=20)
    except Exception:
        pass


def tg_get_updates(offset: Optional[int], timeout_s: int = 20) -> List[Dict[str, Any]]:
    if not BOT_TOKEN:
        return []

    url = f"https://api.telegram.org/bot{BOT_TOKEN}/getUpdates"
    params: Dict[str, Any] = {
        "timeout": timeout_s,
        "allowed_updates": json.dumps(["message", "callback_query"]),
    }
    if offset is not None:
        params["offset"] = str(offset)

    r = requests.get(url, params=params, timeout=timeout_s + 5)
    r.raise_for_status()
    data = r.json()
    if not isinstance(data, dict) or not data.get("ok"):
        return []
    res = data.get("result")
    return res if isinstance(res, list) else []


WALLET_KEYS: List[Tuple[str, Optional[str]]] = [
    ("W1", os.getenv("WALLET_1_KEY")),
    ("W2", os.getenv("WALLET_2_KEY")),
    ("W3", os.getenv("WALLET_3_KEY")),
    ("W4", os.getenv("WALLET_4_KEY")),
    ("W5", os.getenv("WALLET_5_KEY")),
    ("W6", os.getenv("WALLET_6_KEY")),
    ("W7", os.getenv("WALLET_7_KEY")),
    ("W8", os.getenv("WALLET_8_KEY")),
]

RPC_URL = os.getenv("RPC_URL", "https://mainnet.base.org")


def format_task(t: Dict[str, Any]) -> str:
    tid = t.get("chain_task_id") or t.get("id")
    bounty = t.get("bounty_amount") or t.get("bounty")
    cat = t.get("category") or "—"
    desc = (t.get("description") or "").strip()
    desc = desc if len(desc) <= 600 else desc[:600] + "…"

    return (
        f"New 0xWork task #{tid}\n"
        f"Category: {cat}\n"
        f"Bounty: ${bounty}\n\n"
        f"{desc}\n\n"
        f"CLI: 0xwork.cmd task {tid}"
    )


def _summarize_open_tasks(limit: int = 10) -> Tuple[str, List[Dict[str, Any]]]:
    merged: Dict[str, Dict[str, Any]] = {}
    for cat in CATEGORIES:
        for t in fetch_open_tasks(cat, limit=50):
            tid = t.get("chain_task_id") or t.get("id")
            if tid is None:
                continue
            merged[str(tid)] = t

    tasks = list(merged.values())

    def _bounty(x: Dict[str, Any]) -> float:
        b = x.get("bounty_amount") or x.get("bounty") or 0
        try:
            return float(b)
        except Exception:
            return 0.0

    tasks.sort(key=_bounty, reverse=True)
    tasks = tasks[: max(0, int(limit))]

    if not tasks:
        return "No open tasks found.", []

    lines: List[str] = [f"Open tasks (top {len(tasks)} by bounty):"]
    for t in tasks:
        tid = t.get("chain_task_id") or t.get("id")
        cat = t.get("category") or "—"
        bounty = t.get("bounty_amount") or t.get("bounty") or "?"
        desc = (t.get("description") or "").strip().replace("\n", " ")
        desc = desc if len(desc) <= 120 else desc[:120] + "…"
        lines.append(f"• #{tid}  ${bounty}  [{cat}]  {desc}")

    lines.append("\nUse: 0xwork.cmd task <id>")
    return "\n".join(lines), tasks


def _handle_command(chat_id: str, text: str, subs: Set[str]) -> Optional[str]:
    parts = (text or "").strip().split(maxsplit=1)
    cmd = (parts[0] if parts else "").lower()
    rest = parts[1] if len(parts) > 1 else ""

    if cmd == "/start":
        if chat_id not in subs:
            subs.add(chat_id)
            _save_subscribers(subs)
        return (
            "Subscribed. You'll receive new 0xWork task alerts here.\n\n"
            "Commands: /tasks, /stop, /subs, /whoami"
        )

    if cmd == "/stop":
        if chat_id in subs:
            subs.remove(chat_id)
            _save_subscribers(subs)
        return "Unsubscribed. Send /start to subscribe again."

    if cmd == "/tasks":
        # Send each task as its own message with a claim button.
        # (Avoids Telegram 4096-char limit and enables one-tap claiming.)
        msg, tasks = _summarize_open_tasks(limit=10)
        if not tasks:
            return msg

        for t in tasks:
            tid = t.get("chain_task_id") or t.get("id")
            tid_s = str(tid)
            try:
                tg_send(chat_id, format_task(t), reply_markup=_task_claim_entry_keyboard(tid_s))
            except Exception as e:
                # Keep going even if one send fails.
                print(f"/tasks send failed for #{tid_s}: {type(e).__name__}: {e}")

        return f"Sent {len(tasks)} open tasks."

    if cmd == "/subs":
        return f"Subscribers: {len(subs)}"

    if cmd == "/whoami":
        return f"chat_id={chat_id} · subscribed={chat_id in subs}"

    if cmd == "/broadcast":
        admin = str(LEGACY_CHAT_ID or "").strip()
        if not admin or chat_id != admin:
            return "Unauthorized."
        msg = (rest or "").strip()
        if not msg:
            return "Usage: /broadcast <message>"

        # Always reload subscribers from disk to ensure we hit everyone.
        subs_disk = _load_subscribers()
        if LEGACY_CHAT_ID:
            subs_disk.add(str(LEGACY_CHAT_ID))

        tg_broadcast(subs_disk, msg)
        return f"Broadcast sent to {len(subs_disk)} subscribers."

    return None


def main() -> None:
    st = _load_state()
    seen = set(map(str, st.get("seen", [])))

    subs = _load_subscribers()
    if LEGACY_CHAT_ID:
        subs.add(str(LEGACY_CHAT_ID))
        _save_subscribers(subs)

    # Telegram update offset so we don't re-process old messages
    tg_offset = st.get("tg_offset")
    tg_offset = int(tg_offset) if isinstance(tg_offset, int) or (isinstance(tg_offset, str) and str(tg_offset).isdigit()) else None

    # announce boot to subscribers
    tg_broadcast(subs, f"0xWork monitor started. Categories={', '.join(CATEGORIES)}. Poll={POLL_SECONDS}s")

    next_task_check = 0.0
    next_health_check = 0.0

    while True:
        now = time.time()

        # 1) Handle Telegram commands
        try:
            updates = tg_get_updates(offset=tg_offset, timeout_s=20)
            for u in updates:
                try:
                    upd_id = u.get("update_id")
                    if isinstance(upd_id, int):
                        tg_offset = upd_id + 1

                    # handle text commands
                    msg = u.get("message") or {}
                    if msg:
                        chat = msg.get("chat") or {}
                        chat_id = str(chat.get("id") or "").strip()
                        text = msg.get("text") or ""
                        if chat_id and text.startswith("/"):
                            resp = _handle_command(chat_id, text, subs)
                            if resp:
                                tg_send(chat_id, resp)

                    # handle inline button callbacks
                    cq = u.get("callback_query") or {}
                    if cq:
                        cq_id = str(cq.get("id") or "").strip()
                        from_msg = cq.get("message") or {}
                        chat = from_msg.get("chat") or {}
                        chat_id = str(chat.get("id") or "").strip()
                        data = str(cq.get("data") or "").strip()

                        if data.startswith("pick:"):
                            # pick:<task_id>
                            parts = data.split(":")
                            task_id = parts[1] if len(parts) > 1 else ""
                            admin = str(LEGACY_CHAT_ID or "").strip()
                            if not admin or chat_id != admin:
                                tg_answer_callback(cq_id, "Unauthorized")
                                tg_send(chat_id, "❌ Unauthorized - only admin can claim tasks.")
                            elif not task_id:
                                tg_answer_callback(cq_id, "Invalid task")
                            else:
                                # Send a wallet picker message (no keys/addresses)
                                tg_answer_callback(cq_id, "Choose a wallet")
                                tg_send(chat_id, f"Pick a wallet to claim task #{task_id}:", reply_markup=_wallet_picker_keyboard(task_id))

                        elif data.startswith("claim:"):
                            # claim:<task_id>:<wallet_index>
                            parts = data.split(":")
                            task_id = parts[1] if len(parts) > 1 else ""
                            widx_s = parts[2] if len(parts) > 2 else ""

                            try:
                                widx = int(widx_s)
                            except Exception:
                                widx = 0

                            admin = str(LEGACY_CHAT_ID or "").strip()
                            if not admin or chat_id != admin:
                                tg_answer_callback(cq_id, "Unauthorized")
                                tg_send(chat_id, "❌ Unauthorized - only admin can claim tasks.")
                            elif not task_id or widx < 1 or widx > len(WALLET_KEYS):
                                tg_answer_callback(cq_id, "Invalid selection")
                            else:
                                label, key = WALLET_KEYS[widx - 1]
                                # Silent claim: do not post any "claiming..." message.
                                tg_answer_callback(cq_id, "Working…")
                                if not key:
                                    tg_send(chat_id, f"❌ Failed to claim task #{task_id}.")
                                else:
                                    try:
                                        res = run_claim_with_key(key, int(task_id))
                                        if res.get("ok"):
                                            tg_send(chat_id, f"✅ Claimed task #{task_id}.")
                                        else:
                                            tg_send(chat_id, f"❌ Failed to claim task #{task_id}.")
                                    except Exception:
                                        tg_send(chat_id, f"❌ Failed to claim task #{task_id}.")

                        elif data.startswith("noop:"):
                            tg_answer_callback(cq_id, "No action")
                except Exception as e:
                    print(f"tg update handling error: {type(e).__name__}: {e}")

            if tg_offset is not None:
                st["tg_offset"] = tg_offset
                _save_state(st)

        except Exception as e:
            print(f"tg_get_updates error: {type(e).__name__}: {e}")

        # 2) Health check 0xWork API (every 5 minutes)
        if now >= next_health_check:
            next_health_check = now + HEALTHCHECK_SECONDS
            try:
                subs = _load_subscribers()
                if LEGACY_CHAT_ID:
                    subs.add(str(LEGACY_CHAT_ID))

                ok, status_code, note = health_check_0xwork()
                api_down = bool(st.get("api_down"))

                if (not ok) and status_code == 502 and (not api_down):
                    st["api_down"] = True
                    st["api_down_ts"] = int(time.time())
                    _save_state(st)
                    tg_broadcast(subs, "❌ 0xWork API error (502). Claims may fail until it recovers.")

                if ok and api_down:
                    st["api_down"] = False
                    st["api_back_ts"] = int(time.time())
                    _save_state(st)
                    tg_broadcast(subs, "✅ 0xWork API is back online! Ready to claim tasks.")

            except Exception as e:
                print(f"healthcheck error: {type(e).__name__}: {e}")

        # 3) Poll 0xWork tasks on schedule
        if now >= next_task_check:
            next_task_check = now + POLL_SECONDS
            try:
                # refresh subscribers from disk (so all subscribers get broadcasts even after restart)
                subs = _load_subscribers()
                if LEGACY_CHAT_ID:
                    subs.add(str(LEGACY_CHAT_ID))

                new_tasks: List[Dict[str, Any]] = []

                for cat in CATEGORIES:
                    tasks = fetch_open_tasks(cat, limit=50)
                    for t in tasks:
                        tid = t.get("chain_task_id") or t.get("id")
                        if tid is None:
                            continue
                        tid_s = str(tid)
                        if tid_s not in seen:
                            seen.add(tid_s)
                            new_tasks.append(t)

                def _k(x: Dict[str, Any]) -> int:
                    try:
                        return int(x.get("chain_task_id") or x.get("id") or 0)
                    except Exception:
                        return 0

                new_tasks.sort(key=_k)

                if new_tasks:
                    for t in new_tasks:
                        tid = t.get("chain_task_id") or t.get("id")
                        tid_s = str(tid)
                        tg_broadcast(subs, format_task(t), reply_markup=_task_claim_entry_keyboard(tid_s))

                    st["seen"] = list(seen)[-5000:]
                    st["last_alert_ts"] = int(time.time())
                    _save_state(st)

            except Exception as e:
                tg_broadcast(subs, f"0xWork monitor error: {type(e).__name__}: {e}")

        time.sleep(TG_POLL_SECONDS)


if __name__ == "__main__":
    main()
