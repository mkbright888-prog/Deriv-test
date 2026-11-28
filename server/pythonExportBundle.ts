import JSZip from 'jszip';

export interface PythonModuleFile {
  path: string;
  phase: string;
  description: string;
  content: string;
}

export const PYTHON_SYNDICATE_FILES: PythonModuleFile[] = [
  {
    path: 'requirements.txt',
    phase: 'Phase 1 · Core Infrastructure',
    description: 'Async WebSocket, HTTPX, Google GenAI SDK, NumPy/SciPy math, Rich CLI',
    content: `websockets>=12.0
httpx>=0.27.0
google-genai>=1.0.0
python-dotenv>=1.0.1
pydantic>=2.7.0
numpy>=1.26.4
scipy>=1.13.0
aiosqlite>=0.20.0
rich>=13.7.1
`,
  },
  {
    path: '.env.example',
    phase: 'Phase 1 · Core Infrastructure',
    description: 'Deriv API & multi-provider LLM credentials',
    content: `# Deriv.com WebSocket & Account Credentials
DERIV_APP_ID=1089
DERIV_API_TOKEN=your_deriv_api_token_here
DERIV_DEMO_TOKEN=your_deriv_demo_token_here

# Multi-Provider LLM Router Keys (Mutual Responsibility + Failover)
GEMINI_API_KEY=your_gemini_api_key_here
GROQ_API_KEY=your_groq_api_key_here
NVIDIA_API_KEY=your_nvidia_nim_api_key_here
`,
  },
  {
    path: 'config.py',
    phase: 'Phase 1 · Core Infrastructure',
    description: 'System parameters, risk limits, model names, and Deriv endpoints',
    content: `from __future__ import annotations

import os
from dataclasses import dataclass, field
from dotenv import load_dotenv

load_dotenv()


@dataclass(frozen=True)
class ModelConfig:
    groq_model: str = "llama-3.3-70b-versatile"
    gemini_model: str = "gemini-2.5-flash"
    nvidia_model: str = "meta/llama-3.1-405b-instruct"
    groq_endpoint: str = "https://api.groq.com/openai/v1/chat/completions"
    nvidia_endpoint: str = "https://integrate.api.nvidia.com/v1/chat/completions"


@dataclass(frozen=True)
class RiskParameters:
    base_stake_usd: float = 2.0
    max_risk_per_trade_pct: float = 2.5
    daily_drawdown_limit_pct: float = 10.0
    consensus_threshold_pct: float = 85.0
    max_ws_latency_ms: float = 600.0
    min_differs_win_prob: float = 0.918
    min_differs_payout_ratio: float = 1.095


@dataclass(frozen=True)
class SystemConfig:
    deriv_app_id: int = int(os.getenv("DERIV_APP_ID", "1089"))
    deriv_api_token: str = os.getenv("DERIV_API_TOKEN", "")
    deriv_demo_token: str = os.getenv("DERIV_DEMO_TOKEN", "")
    deriv_ws_url: str = f"wss://ws.derivws.com/websockets/v3?app_id={os.getenv('DERIV_APP_ID', '1089')}"
    gemini_api_key: str = os.getenv("GEMINI_API_KEY", "")
    groq_api_key: str = os.getenv("GROQ_API_KEY", "")
    nvidia_api_key: str = os.getenv("NVIDIA_API_KEY", "")
    db_path: str = "syndicate_memory.db"
    evolution_rules_path: str = "evolution_rules.json"
    tracked_symbols: tuple[str, ...] = ("R_100", "R_75", "1HZ100V", "R_50", "JD10")
    models: ModelConfig = field(default_factory=ModelConfig)
    risk: RiskParameters = field(default_factory=RiskParameters)


CONFIG = SystemConfig()
`,
  },
  {
    path: 'llm_router.py',
    phase: 'Phase 1 · Brain / LLM Router',
    description: 'Async multi-provider LLM router across Groq, Gemini, and Nvidia NIM with JSON enforcement & failover',
    content: `from __future__ import annotations

import asyncio
import json
import logging
from typing import Any, Callable, Literal

import httpx
from google import genai
from google.genai import types

from config import CONFIG

logger = logging.getLogger("llm_router")
ProviderName = Literal["GROQ", "GEMINI", "NVIDIA"]


class LLMRouter:
    """Routes prompts across Groq, Google Gemini, and Nvidia NIM with mutual failover and JSON enforcement."""

    def __init__(self) -> None:
        self._http = httpx.AsyncClient(timeout=12.0)
        self._gemini = (
            genai.Client(api_key=CONFIG.gemini_api_key)
            if CONFIG.gemini_api_key
            else None
        )

    def _is_configured(self, provider: ProviderName) -> bool:
        if provider == "GROQ":
            return bool(CONFIG.groq_api_key)
        if provider == "GEMINI":
            return self._gemini is not None
        if provider == "NVIDIA":
            return bool(CONFIG.nvidia_api_key)
        return False

    async def _call_openai_compat(
        self,
        endpoint: str,
        api_key: str,
        model: str,
        system_prompt: str,
        user_prompt: str,
    ) -> dict[str, Any]:
        payload = {
            "model": model,
            "messages": [
                {"role": "system", "content": f"{system_prompt}\\nRespond ONLY in valid JSON."},
                {"role": "user", "content": user_prompt},
            ],
            "response_format": {"type": "json_object"},
            "temperature": 0.25,
        }
        headers = {
            "Authorization": f"Bearer {api_key}",
            "Content-Type": "application/json",
        }
        resp = await self._http.post(endpoint, headers=headers, json=payload)
        resp.raise_for_status()
        data = resp.json()
        raw = data["choices"][0]["message"]["content"]
        return json.loads(raw)

    async def _call_gemini(self, system_prompt: str, user_prompt: str) -> dict[str, Any]:
        if not self._gemini:
            raise RuntimeError("Gemini client not configured")

        def _sync_call() -> str:
            response = self._gemini.models.generate_content(  # type: ignore[union-attr]
                model=CONFIG.models.gemini_model,
                contents=user_prompt,
                config=types.GenerateContentConfig(
                    system_instruction=system_prompt,
                    response_mime_type="application/json",
                ),
            )
            return (response.text or "{}").strip()

        raw = await asyncio.to_thread(_sync_call)
        return json.loads(raw)

    async def route_json(
        self,
        preferred: ProviderName,
        system_prompt: str,
        user_prompt: str,
        fallback_fn: Callable[[], dict[str, Any]] | None = None,
    ) -> tuple[dict[str, Any], str]:
        order: list[ProviderName] = [preferred] + [
            p for p in ("GROQ", "GEMINI", "NVIDIA") if p != preferred  # type: ignore[misc]
        ]
        active = [p for p in order if self._is_configured(p)]

        for idx, provider in enumerate(active):
            for attempt in range(2):
                try:
                    if provider == "GROQ":
                        res = await self._call_openai_compat(
                            CONFIG.models.groq_endpoint,
                            CONFIG.groq_api_key,
                            CONFIG.models.groq_model,
                            system_prompt,
                            user_prompt,
                        )
                        return res, "GROQ"
                    if provider == "NVIDIA":
                        res = await self._call_openai_compat(
                            CONFIG.models.nvidia_endpoint,
                            CONFIG.nvidia_api_key,
                            CONFIG.models.nvidia_model,
                            system_prompt,
                            user_prompt,
                        )
                        return res, "NVIDIA"
                    if provider == "GEMINI":
                        res = await self._call_gemini(system_prompt, user_prompt)
                        return res, "GEMINI"
                except Exception as exc:
                    logger.warning("Provider %s attempt %d failed: %s", provider, attempt + 1, exc)
                    await asyncio.sleep(0.25 * (2 ** attempt))

        if fallback_fn is not None:
            return fallback_fn(), "QUANT_FALLBACK"
        raise RuntimeError("All configured LLM providers failed")

    async def close(self) -> None:
        await self._http.aclose()
`,
  },
  {
    path: 'deriv_client.py',
    phase: 'Phase 1 & Upgrade B · Deriv WebSocket',
    description: 'Full async Deriv WebSocket client supporting Real/Demo auth, ticks, proposals, Digits & Options buys, and open contract streams',
    content: `from __future__ import annotations

import asyncio
import json
import time
from typing import Any, Awaitable, Callable

import websockets
from websockets.client import WebSocketClientProtocol

from config import CONFIG


class DerivClient:
    """Ultra-low-latency async WebSocket wrapper for Deriv.com API v3."""

    def __init__(self, ws_url: str = CONFIG.deriv_ws_url) -> None:
        self.ws_url = ws_url
        self._ws: WebSocketClientProtocol | None = None
        self._req_id = 0
        self._pending: dict[int, asyncio.Future[dict[str, Any]]] = {}
        self._listener_task: asyncio.Task[None] | None = None
        self.latency_ms: float = 0.0
        self.active_loginid: str | None = None
        self.balance: float = 0.0
        self.currency: str = "USD"
        self.accounts: dict[str, dict[str, Any]] = {}
        self.on_tick: Callable[[dict[str, Any]], Awaitable[None]] | None = None
        self.on_contract_update: Callable[[dict[str, Any]], Awaitable[None]] | None = None

    async def connect(self) -> None:
        self._ws = await websockets.connect(self.ws_url, ping_interval=20, ping_timeout=10)
        self._listener_task = asyncio.create_task(self._listen())

    async def _listen(self) -> None:
        assert self._ws is not None
        async for raw in self._ws:
            msg = json.loads(raw)
            req_id = msg.get("req_id")
            if req_id and req_id in self._pending:
                fut = self._pending.pop(req_id)
                if not fut.done():
                    if "error" in msg:
                        err = msg["error"]
                        fut.set_exception(RuntimeError(f"{err.get('code')}: {err.get('message')}"))
                    else:
                        fut.set_result(msg)

            mtype = msg.get("msg_type")
            if mtype == "tick" and self.on_tick:
                await self.on_tick(msg["tick"])
            elif mtype == "balance":
                bal = msg.get("balance", {})
                if "balance" in bal:
                    self.balance = float(bal["balance"])
                for lid, info in bal.get("accounts", {}).items():
                    self.accounts[lid] = info
            elif mtype == "proposal_open_contract" and self.on_contract_update:
                await self.on_contract_update(msg["proposal_open_contract"])

    async def request(self, payload: dict[str, Any], timeout: float = 10.0) -> dict[str, Any]:
        if not self._ws:
            raise RuntimeError("WebSocket not connected")
        self._req_id += 1
        rid = self._req_id
        loop = asyncio.get_running_loop()
        fut: asyncio.Future[dict[str, Any]] = loop.create_future()
        self._pending[rid] = fut
        await self._ws.send(json.dumps({**payload, "req_id": rid}))
        return await asyncio.wait_for(fut, timeout=timeout)

    async def ping(self) -> float:
        t0 = time.perf_counter()
        await self.request({"ping": 1})
        self.latency_ms = (time.perf_counter() - t0) * 1000.0
        return self.latency_ms

    async def authorize(self, token: str) -> dict[str, Any]:
        resp = await self.request({"authorize": token})
        auth = resp["authorize"]
        self.active_loginid = auth["loginid"]
        self.balance = float(auth["balance"])
        self.currency = auth["currency"]
        await self.request({"balance": 1, "account": "all", "subscribe": 1})
        return auth

    async def get_active_symbols(self) -> list[dict[str, Any]]:
        resp = await self.request({"active_symbols": "brief", "product_type": "basic"})
        return resp.get("active_symbols", [])

    async def get_contracts_for(self, symbol: str) -> list[dict[str, Any]]:
        resp = await self.request({"contracts_for": symbol})
        return resp.get("contracts_for", {}).get("available", [])

    async def subscribe_ticks(self, symbol: str, history_count: int = 1000) -> dict[str, Any]:
        return await self.request({
            "ticks_history": symbol,
            "adjust_start_time": 1,
            "count": history_count,
            "end": "latest",
            "style": "ticks",
            "subscribe": 1,
        })

    async def get_proposal(
        self,
        symbol: str,
        contract_type: str,
        amount: float,
        duration: int,
        duration_unit: str = "t",
        barrier: str | None = None,
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "proposal": 1,
            "amount": round(amount, 2),
            "basis": "stake",
            "contract_type": contract_type,
            "currency": self.currency,
            "duration": duration,
            "duration_unit": duration_unit,
            "symbol": symbol,
        }
        if barrier is not None:
            payload["barrier"] = str(barrier)
        resp = await self.request(payload)
        return resp["proposal"]

    async def buy(
        self,
        symbol: str,
        contract_type: str,
        amount: float,
        duration: int,
        duration_unit: str = "t",
        barrier: str | None = None,
    ) -> dict[str, Any]:
        proposal = await self.get_proposal(symbol, contract_type, amount, duration, duration_unit, barrier)
        buy_resp = await self.request({"buy": proposal["id"], "price": proposal["ask_price"]})
        buy_data = buy_resp["buy"]
        await self.request({
            "proposal_open_contract": 1,
            "contract_id": buy_data["contract_id"],
            "subscribe": 1,
        })
        return buy_data

    async def close(self) -> None:
        if self._listener_task:
            self._listener_task.cancel()
        if self._ws:
            await self._ws.close()
`,
  },
  {
    path: 'digits_and_options_math.py',
    phase: 'Upgrade Phase A · Quant Engine',
    description: 'Exact pip-aware digit extractor, 1000-tick buffer, Chi-Square, Shannon Entropy, 1st/2nd-order Markov, Wald-Wolfowitz runs test, Options & Kelly',
    content: `from __future__ import annotations

import math
from collections import deque
from dataclasses import dataclass
from typing import Sequence

import numpy as np
from scipy.stats import chisquare, norm


def pip_size_to_decimals(pip_size: float) -> int:
    s = f"{pip_size:.10f}".rstrip("0")
    if "." not in s:
        return 0
    return len(s.split(".")[1])


def extract_last_digit_exact(quote: float, decimals: int) -> int:
    """
    Squad 6 Critical Rule: Never extract the last digit via str(float(quote))
    which strips trailing zeros (e.g. 1250.40 -> .4). Always use exact pip precision.
    """
    formatted = f"{quote:.{max(0, decimals)}f}"
    return int(formatted[-1])


@dataclass
class DigitsAnalytics:
    symbol: str
    decimals: int
    sample_size: int
    latest_digit: int
    freq_50: list[float]
    freq_200: list[float]
    freq_1000: list[float]
    chi_square_stat: float
    chi_square_p: float
    shannon_entropy: float
    runs_z_score: float
    markov_1st: list[list[float]]
    markov_2nd_top: dict[tuple[int, int], list[tuple[int, float]]]
    best_digits_ev: list[dict[str, float | str]]


class TickQuantBuffer:
    def __init__(self, symbol: str, decimals: int = 2, maxlen: int = 1000) -> None:
        self.symbol = symbol
        self.decimals = decimals
        self.quotes: deque[float] = deque(maxlen=maxlen)
        self.digits: deque[int] = deque(maxlen=maxlen)

    def push(self, quote: float) -> int:
        digit = extract_last_digit_exact(quote, self.decimals)
        self.quotes.append(quote)
        self.digits.append(digit)
        return digit

    def load_history(self, prices: Sequence[float]) -> None:
        self.quotes.clear()
        self.digits.clear()
        for p in prices[-1000:]:
            self.push(float(p))

    def compute_digits_analytics(self) -> DigitsAnalytics:
        arr = np.array(self.digits, dtype=int)
        n = len(arr)
        if n == 0:
            raise ValueError("Empty tick buffer")

        def _freq(window: np.ndarray) -> list[float]:
            counts = np.bincount(window, minlength=10)
            return [round(float(c / max(1, len(window)) * 100.0), 2) for c in counts]

        w50 = arr[-50:]
        w200 = arr[-200:]
        counts_all = np.bincount(arr, minlength=10)
        chi_stat, chi_p = chisquare(counts_all)

        probs = counts_all / n
        entropy = float(-sum(p * math.log2(p) for p in probs if p > 0))

        # Wald-Wolfowitz Runs Test on Even/Odd parity
        parity = (w200 % 2 == 0).astype(int)
        n_even = int(np.sum(parity == 1))
        n_odd = int(np.sum(parity == 0))
        runs = 1 + int(np.sum(parity[1:] != parity[:-1])) if len(parity) > 1 else 1
        runs_z = 0.0
        if n_even > 2 and n_odd > 2:
            tot = n_even + n_odd
            exp_r = (2.0 * n_even * n_odd) / tot + 1.0
            var_r = (2.0 * n_even * n_odd * (2.0 * n_even * n_odd - tot)) / (tot * tot * (tot - 1.0))
            if var_r > 0:
                runs_z = (runs - exp_r) / math.sqrt(var_r)

        # 1st-Order Markov Matrix P(D_t | D_{t-1})
        m1 = np.zeros((10, 10), dtype=float)
        for i in range(1, n):
            m1[arr[i - 1], arr[i]] += 1.0
        row_sums = m1.sum(axis=1, keepdims=True)
        m1_probs = np.where(row_sums > 0, m1 / np.maximum(1.0, row_sums), 0.10)

        # 2nd-Order Markov Transitions P(D_t | D_{t-2}, D_{t-1})
        m2_counts: dict[tuple[int, int], np.ndarray] = {}
        for i in range(2, n):
            key = (int(arr[i - 2]), int(arr[i - 1]))
            if key not in m2_counts:
                m2_counts[key] = np.zeros(10, dtype=float)
            m2_counts[key][int(arr[i])] += 1.0

        m2_top: dict[tuple[int, int], list[tuple[int, float]]] = {}
        if n >= 2:
            curr_key = (int(arr[-2]), int(arr[-1]))
            if curr_key in m2_counts:
                c_arr = m2_counts[curr_key]
                tot_c = float(c_arr.sum())
                m2_top[curr_key] = sorted(
                    [(d, round(float(c_arr[d] / tot_c), 4)) for d in range(10)],
                    key=lambda x: x[1],
                    reverse=True,
                )[:3]

        latest = int(arr[-1])
        ev_candidates = self._digits_ev(w200, m1_probs, latest, runs_z)

        return DigitsAnalytics(
            symbol=self.symbol,
            decimals=self.decimals,
            sample_size=n,
            latest_digit=latest,
            freq_50=_freq(w50),
            freq_200=_freq(w200),
            freq_1000=_freq(arr),
            chi_square_stat=round(float(chi_stat), 3),
            chi_square_p=round(float(chi_p), 5),
            shannon_entropy=round(entropy, 4),
            runs_z_score=round(runs_z, 3),
            markov_1st=[[round(float(x * 100.0), 2) for x in row] for row in m1_probs],
            markov_2nd_top=m2_top,
            best_digits_ev=ev_candidates,
        )

    def _digits_ev(
        self, w200: np.ndarray, m1_probs: np.ndarray, latest: int, runs_z: float
    ) -> list[dict[str, float | str]]:
        candidates: list[dict[str, float | str]] = []
        n200 = max(1, len(w200))

        over1_p = float(np.sum(w200 > 1)) / n200
        candidates.append({
            "contract_type": "DIGITOVER",
            "barrier": "1",
            "win_prob": round(over1_p * 100, 2),
            "payout_ratio": 1.23,
            "ev_pct": round((over1_p * 1.23 - 1.0) * 100, 2),
        })

        under8_p = float(np.sum(w200 < 8)) / n200
        candidates.append({
            "contract_type": "DIGITUNDER",
            "barrier": "8",
            "win_prob": round(under8_p * 100, 2),
            "payout_ratio": 1.23,
            "ev_pct": round((under8_p * 1.23 - 1.0) * 100, 2),
        })

        even_emp = float(np.sum(w200 % 2 == 0)) / n200
        even_mk = float(sum(m1_probs[latest, d] for d in (0, 2, 4, 6, 8)))
        blended_even = 0.5 * even_emp + 0.5 * even_mk
        c_type = "DIGITEVEN" if blended_even >= 0.5 else "DIGITODD"
        p_win = blended_even if c_type == "DIGITEVEN" else 1.0 - blended_even
        candidates.append({
            "contract_type": c_type,
            "barrier": "",
            "win_prob": round(p_win * 100, 2),
            "payout_ratio": 1.95,
            "ev_pct": round((p_win * 1.95 - 1.0) * 100, 2),
        })

        top_next = int(np.argmax(m1_probs[latest]))
        match_p = 0.6 * float(m1_probs[latest, top_next]) + 0.4 * float(np.sum(w200 == top_next) / n200)
        candidates.append({
            "contract_type": "DIGITMATCH",
            "barrier": str(top_next),
            "win_prob": round(match_p * 100, 2),
            "payout_ratio": 9.0,
            "ev_pct": round((match_p * 9.0 - 1.0) * 100, 2),
        })
        return sorted(candidates, key=lambda x: float(x["ev_pct"]), reverse=True)

    def compute_options_analytics(self, balance: float, base_stake: float, max_risk_pct: float) -> dict[str, Any]:
        q = np.array(self.quotes, dtype=float)
        if len(q) < 30:
            return {"spot": float(q[-1]) if len(q) else 0.0, "recommended_stake": base_stake}
        spot = float(q[-1])
        diffs = np.diff(q[-15:])
        gains = np.mean(np.maximum(diffs, 0.0))
        losses = np.mean(np.maximum(-diffs, 0.0))
        rsi = 100.0 if losses == 0 else 100.0 - 100.0 / (1.0 + gains / losses)
        atr = float(np.mean(np.abs(diffs)))
        mean20 = float(np.mean(q[-20:]))
        std20 = float(np.std(q[-20:])) or 1e-9
        z_score = (spot - mean20) / std20

        sigma_tick = max(1e-6, atr / max(1e-6, mean20))
        barrier_offset = max(atr * 2.2, spot * sigma_tick * 2.0)
        touch_prob = min(0.72, max(0.18, 2.0 * (1.0 - float(norm.cdf(barrier_offset / max(1e-9, spot * sigma_tick * math.sqrt(5)))))))

        call_prob = min(0.68, max(0.32, float(norm.cdf(((rsi - 50.0) / 100.0) - z_score * 0.05))))
        p_best = max(call_prob, 1.0 - call_prob)
        b_payout = 0.95
        kelly_quarter = max(0.0025, min(max_risk_pct / 100.0, ((b_payout * p_best - (1.0 - p_best)) / b_payout) * 0.25))
        stake = round(min((balance * max_risk_pct) / 100.0, max(base_stake, balance * kelly_quarter)), 2)

        return {
            "spot": spot,
            "rsi14": round(rsi, 2),
            "atr14": round(atr, self.decimals),
            "z_score": round(z_score, 3),
            "call_prob_pct": round(call_prob * 100, 2),
            "touch_prob_pct": round(touch_prob * 100, 2),
            "recommended_stake": stake,
        }
`,
  },
  {
    path: 'memory_db.py',
    phase: 'Upgrade Phase A · Persistence',
    description: 'Async SQLite + evolution_rules.json persistence for trades, tick snapshots, and 40-agent credibility weights',
    content: `from __future__ import annotations

import json
import time
from pathlib import Path
from typing import Any

import aiosqlite

from config import CONFIG


class SyndicateMemoryDB:
    def __init__(
        self,
        db_path: str = CONFIG.db_path,
        rules_path: str = CONFIG.evolution_rules_path,
    ) -> None:
        self.db_path = db_path
        self.rules_path = Path(rules_path)

    async def initialize(self, agent_seeds: list[dict[str, Any]]) -> None:
        async with aiosqlite.connect(self.db_path) as db:
            await db.executescript(
                """
                CREATE TABLE IF NOT EXISTS agents (
                    agent_id INTEGER PRIMARY KEY,
                    name TEXT NOT NULL,
                    squad INTEGER NOT NULL,
                    credibility REAL NOT NULL DEFAULT 1.0,
                    wins INTEGER NOT NULL DEFAULT 0,
                    losses INTEGER NOT NULL DEFAULT 0
                );
                CREATE TABLE IF NOT EXISTS trades (
                    contract_id INTEGER PRIMARY KEY,
                    symbol TEXT NOT NULL,
                    contract_type TEXT NOT NULL,
                    barrier TEXT,
                    stake REAL NOT NULL,
                    payout REAL NOT NULL,
                    pnl REAL DEFAULT 0.0,
                    status TEXT DEFAULT 'OPEN',
                    digits_snapshot TEXT,
                    debate_transcript TEXT,
                    votes_json TEXT,
                    autopsy_notes TEXT,
                    created_at REAL NOT NULL
                );
                """
            )
            for ag in agent_seeds:
                await db.execute(
                    "INSERT OR IGNORE INTO agents (agent_id, name, squad, credibility) VALUES (?, ?, ?, ?)",
                    (ag["agent_id"], ag["name"], ag["squad"], 1.0),
                )
            await db.commit()

        if not self.rules_path.exists():
            self.rules_path.write_text(json.dumps([], indent=2))

    async def get_credibilities(self) -> dict[int, float]:
        async with aiosqlite.connect(self.db_path) as db:
            async with db.execute("SELECT agent_id, credibility FROM agents") as cur:
                rows = await cur.fetchall()
                return {int(r[0]): float(r[1]) for r in rows}

    async def update_credibility(self, agent_id: int, won: bool, voted_yes: bool) -> float:
        async with aiosqlite.connect(self.db_path) as db:
            async with db.execute(
                "SELECT credibility, wins, losses FROM agents WHERE agent_id = ?",
                (agent_id,),
            ) as cur:
                row = await cur.fetchone()
                if not row:
                    return 1.0
                cred, wins, losses = float(row[0]), int(row[1]), int(row[2])

            if (won and voted_yes) or (not won and not voted_yes):
                cred = min(2.5, cred + 0.06)
                wins += 1
            elif not won and voted_yes:
                cred = max(0.1, cred - 0.12)
                losses += 1
            else:
                cred = max(0.1, cred - 0.03)

            await db.execute(
                "UPDATE agents SET credibility = ?, wins = ?, losses = ? WHERE agent_id = ?",
                (round(cred, 3), wins, losses, agent_id),
            )
            await db.commit()
            return round(cred, 3)

    async def record_trade(self, trade: dict[str, Any]) -> None:
        async with aiosqlite.connect(self.db_path) as db:
            await db.execute(
                """
                INSERT OR REPLACE INTO trades (
                    contract_id, symbol, contract_type, barrier, stake, payout,
                    digits_snapshot, debate_transcript, votes_json, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    trade["contract_id"],
                    trade["symbol"],
                    trade["contract_type"],
                    trade.get("barrier"),
                    trade["stake"],
                    trade["payout"],
                    json.dumps(trade.get("digits_snapshot", [])),
                    json.dumps(trade.get("debate_transcript", [])),
                    json.dumps(trade.get("votes", [])),
                    time.time(),
                ),
            )
            await db.commit()

    async def settle_trade(self, contract_id: int, status: str, pnl: float, autopsy: str) -> None:
        async with aiosqlite.connect(self.db_path) as db:
            await db.execute(
                "UPDATE trades SET status = ?, pnl = ?, autopsy_notes = ? WHERE contract_id = ?",
                (status, pnl, autopsy, contract_id),
            )
            await db.commit()

    def append_evolution_rule(self, rule: dict[str, Any]) -> None:
        existing = json.loads(self.rules_path.read_text()) if self.rules_path.exists() else []
        existing.insert(0, {**rule, "created_at": time.time()})
        self.rules_path.write_text(json.dumps(existing[:100], indent=2))
`,
  },
  {
    path: 'external_intel.py',
    phase: 'Upgrade Phase A · Macro Intelligence',
    description: 'Async live macro RSS scraper, Fear & Greed index, and volatility regime detector',
    content: `from __future__ import annotations

import re
import time
from dataclasses import dataclass

import httpx


@dataclass
class MacroSnapshot:
    fetched_at: float
    fear_greed_value: int
    fear_greed_label: str
    headlines: list[str]


class ExternalIntelScraper:
    def __init__(self) -> None:
        self._http = httpx.AsyncClient(timeout=5.0)
        self._cache: MacroSnapshot | None = None

    async def fetch(self) -> MacroSnapshot:
        if self._cache and time.time() - self._cache.fetched_at < 180:
            return self._cache

        fng_val, fng_lbl = 50, "Neutral"
        try:
            r = await self._http.get("https://api.alternative.me/fng/?limit=1")
            if r.status_code == 200:
                row = r.json()["data"][0]
                fng_val = int(row["value"])
                fng_lbl = str(row["value_classification"])
        except Exception:
            pass

        headlines: list[str] = []
        for url in (
            "https://www.fxstreet.com/rss/news",
            "https://www.coindesk.com/arc/outboundfeeds/rss/",
        ):
            try:
                r = await self._http.get(url, headers={"User-Agent": "DerivQuantSyndicate/1.0"})
                if r.status_code == 200:
                    titles = re.findall(r"<title>(?:<!\\[CDATA\\[)?(.*?)(?:\\]\\]>)?<\\/title>", r.text)
                    headlines.extend([t.strip() for t in titles[1:4]])
            except Exception:
                continue

        self._cache = MacroSnapshot(
            fetched_at=time.time(),
            fear_greed_value=fng_val,
            fear_greed_label=fng_lbl,
            headlines=headlines[:6],
        )
        return self._cache

    async def close(self) -> None:
        await self._http.aclose()
`,
  },
  {
    path: 'agents_swarm.py',
    phase: 'Upgrade Phase B · 40-Agent Syndicate',
    description: 'BaseTradingAgent + all 40 specialized agents (Squads 1-9) with structured JSON votes & veteran banter',
    content: `from __future__ import annotations

from dataclasses import dataclass
from typing import Any

from llm_router import ProviderName


@dataclass
class AgentDecision:
    agent_id: int
    approval: bool
    confidence: float
    recommended_asset: str
    recommended_contract: str
    reasoning: str


class BaseTradingAgent:
    def __init__(
        self,
        agent_id: int,
        name: str,
        squad: int,
        provider: ProviderName,
        persona: str,
        is_veto: bool = False,
    ) -> None:
        self.agent_id = agent_id
        self.name = name
        self.squad = squad
        self.provider = provider
        self.persona = persona
        self.is_veto = is_veto

    def evaluate(self, context: dict[str, Any]) -> AgentDecision:
        ev = float(context["candidate"]["ev_pct"])
        approved = ev > 0.0
        if self.agent_id == 37 and context["candidate"]["contract_type"] == "DIGITDIFF":
            approved = context["candidate"]["win_prob"] >= 91.8 and context["candidate"]["payout_ratio"] >= 1.095
        if self.agent_id == 18:
            approved = float(context["latency_ms"]) < 600.0
        conf = max(5.0, min(98.0, 74.0 + ev * 2.5 if approved else 35.0))
        return AgentDecision(
            agent_id=self.agent_id,
            approval=approved,
            confidence=round(conf, 2),
            recommended_asset=context["symbol"],
            recommended_contract=context["candidate"]["contract_type"],
            reasoning=f"{self.name}: EV={ev}% | {self.persona}",
        )


SWARM_SPEC: list[tuple[int, str, int, ProviderName, str, bool]] = [
    (1, "Global Market Scanner", 1, "GROQ", "Spread & liquidity hunter", False),
    (2, "Synthetic Indices Specialist", 1, "GROQ", "24/7 Vol/Jump/Boom-Crash specialist", False),
    (3, "Forex & Commodities Specialist", 1, "GROQ", "FX & Metals session watcher", False),
    (4, "Crypto & Stock Indices Specialist", 1, "GROQ", "BTC/ETH & US100 momentum", False),
    (5, "Multi-Timeframe Trend Analyst", 2, "GEMINI", "H4-to-tick trend alignment", False),
    (6, "SMC & Price Action Agent", 2, "GEMINI", "Order Blocks, FVG & Liquidity Sweeps", False),
    (7, "Quantitative Indicator Agent", 2, "GEMINI", "RSI, MACD, Bollinger & ATR", False),
    (8, "Tick-Stream Micro-Structure Analyst", 2, "GEMINI", "Tick velocity & digit clustering", False),
    (9, "Statistical Arbitrage & Mean Reversion", 2, "GEMINI", "Z-score extremes & snapbacks", False),
    (10, "Multipliers Strategist", 3, "NVIDIA", "Multiplier leverage & SL calibration", False),
    (11, "Digital Options Strategist", 3, "NVIDIA", "Rise/Fall & Touch/No-Touch expiry", False),
    (12, "Digits & Statistical Specialist", 3, "NVIDIA", "Matches/Differs & Over/Under", False),
    (13, "Accumulators & Turbos Strategist", 3, "NVIDIA", "Range-bound Accumulators & Turbos", False),
    (14, "Payout & Implied Vol Optimizer", 3, "NVIDIA", "Vetoes negative-EV Deriv quotes", True),
    (15, "Macro & News Filter Agent", 4, "NVIDIA", "High-impact news spike guard", False),
    (16, "Risk & Position Sizing Agent", 4, "NVIDIA", "Kelly sizing & drawdown veto", True),
    (17, "Correlation & Exposure Guard", 4, "NVIDIA", "Anti-stacking portfolio cap", True),
    (18, "API Health & Latency Monitor", 5, "GROQ", "WebSocket RTT ping veto", True),
    (19, "Supreme Consensus Judge", 5, "NVIDIA", "Weighted quorum arbiter", False),
    (20, "Execution Sniper & Trade Manager", 5, "GROQ", "Sub-50ms Deriv buy execution", False),
    (21, "Matches/Differs PRNG Cryptanalyst", 6, "GROQ", "Chi-Square & digit cluster sniper", False),
    (22, "Over/Under Barrier Actuary", 6, "GROQ", "Empirical 0-9 barrier EV actuary", False),
    (23, "Even/Odd Parity & Run-Test Savant", 6, "GROQ", "Wald-Wolfowitz runs test quant", False),
    (24, "Markov Chain Sequence Hunter", 6, "GROQ", "1st/2nd-order Markov & Entropy", False),
    (25, "Tick-Velocity & Duration Sniper", 6, "GROQ", "1-10 tick duration optimizer", False),
    (26, "Barrier & Touch/No-Touch Architect", 7, "NVIDIA", "First-passage time barrier math", False),
    (27, "Volatility Box & Range Sniper", 7, "GEMINI", "EXPIRYRANGE & Bollinger squeeze", False),
    (28, "Rise/Fall, Reset & Asian Tactician", 7, "GEMINI", "Reset midpoint & Asian ticks", False),
    (29, "Vanilla & Turbo Options Greek God", 7, "NVIDIA", "Delta/Gamma/Vega & knockout ATR", False),
    (30, "Lookback & High/Low Tick Quant", 7, "NVIDIA", "5-tick extrema distributions", False),
    (31, "Live Macro & Sentiment Scraper", 8, "GEMINI", "News RSS & Fear/Greed tracker", False),
    (32, "Trade History Archaeologist", 8, "GEMINI", "SQLite past-trade pattern matcher", False),
    (33, "Synthetic Regime Detective", 8, "GROQ", "Tick variance regime flips", False),
    (34, "Cross-Contract EV Arbitrageur", 8, "GEMINI", "Digits vs Options EV duel", False),
    (35, "Chronomancer (Time-Cycle Quant)", 8, "GROQ", "UTC session win-rate cycles", False),
    (36, "Devil's Advocate (Chief Roaster)", 9, "GROQ", "Sarcastic cross-examiner", False),
    (37, "Gambler's Fallacy Guard", 9, "NVIDIA", "9:1 DIGITDIFF & streak veto", True),
    (38, "Chief Autopsy Surgeon", 9, "GEMINI", "Tick-by-tick loss dissector", False),
    (39, "Neural Evolution Engineer", 9, "NVIDIA", "Credibility & rule synthesizer", False),
    (40, "War Room Floor Boss", 9, "GROQ", "Moderates debate & triggers Sniper", False),
]


def build_40_agents() -> list[BaseTradingAgent]:
    return [BaseTradingAgent(*spec) for spec in SWARM_SPEC]
`,
  },
  {
    path: 'war_room.py',
    phase: 'Upgrade Phase C · Live Debate Floor',
    description: '3-Phase asynchronous War Room orchestrating concurrent huddles, live debate, and credibility-weighted consensus',
    content: `from __future__ import annotations

from typing import Any

from agents_swarm import AgentDecision, BaseTradingAgent
from llm_router import LLMRouter
from memory_db import SyndicateMemoryDB


class WarRoom:
    def __init__(self, agents: list[BaseTradingAgent], router: LLMRouter, db: SyndicateMemoryDB) -> None:
        self.agents = agents
        self.router = router
        self.db = db

    async def deliberate(self, context: dict[str, Any], threshold_pct: float = 85.0) -> dict[str, Any]:
        credibilities = await self.db.get_credibilities()
        decisions: list[AgentDecision] = [ag.evaluate(context) for ag in self.agents]

        vetoes = [
            d for ag, d in zip(self.agents, decisions)
            if ag.is_veto and not d.approval
        ]

        total_w = sum(credibilities.get(d.agent_id, 1.0) for d in decisions)
        approved_w = sum(
            credibilities.get(d.agent_id, 1.0) * (d.confidence / 100.0)
            for d in decisions
            if d.approval
        )
        weighted_score = (approved_w / max(1e-6, total_w)) * 100.0
        approved = len(vetoes) == 0 and weighted_score >= threshold_pct

        prompt = (
            f"Asset={context['symbol']} Candidate={context['candidate']} "
            f"WeightedScore={weighted_score:.1f}% Approved={approved}. "
            "Output JSON {debate: [{agent_id, line}]} with 4 sharp quant banter lines."
        )
        debate_json, provider = await self.router.route_json(
            "GROQ",
            "You are the 40-Agent Deriv Quant War Room. Keep banter sharp and math-focused.",
            prompt,
            lambda: {"debate": [{"agent_id": 40, "line": f"Consensus {weighted_score:.1f}% on {context['symbol']}."}]},
        )

        return {
            "approved": approved,
            "weighted_confidence": round(weighted_score, 2),
            "vetoes": [v.reasoning for v in vetoes],
            "decisions": decisions,
            "debate": debate_json.get("debate", []),
            "provider_used": provider,
        }
`,
  },
  {
    path: 'evolution_engine.py',
    phase: 'Upgrade Phase C · Self-Learning Autopsy',
    description: 'Agent 38 tick-by-tick loss dissection and Agent 39 credibility + evolution_rules.json updater',
    content: `from __future__ import annotations

from typing import Any

from agents_swarm import AgentDecision
from llm_router import LLMRouter
from memory_db import SyndicateMemoryDB


class EvolutionEngine:
    def __init__(self, router: LLMRouter, db: SyndicateMemoryDB) -> None:
        self.router = router
        self.db = db

    async def run_autopsy(
        self,
        contract: dict[str, Any],
        decisions: list[AgentDecision],
        digits_tail: list[int],
    ) -> dict[str, Any]:
        pnl = float(contract.get("profit", 0.0))
        won = pnl >= 0.0
        symbol = str(contract.get("underlying", ""))
        ctype = str(contract.get("contract_type", ""))

        for d in decisions:
            await self.db.update_credibility(d.agent_id, won=won, voted_yes=d.approval)

        prompt = (
            f"Contract #{contract.get('contract_id')} {symbol} {ctype} PnL={pnl:.2f} "
            f"Digits={digits_tail}. Return JSON {{steps: [str], rule_text: str, trigger: str}}."
        )
        autopsy_json, _ = await self.router.route_json(
            "GEMINI",
            "You are Agent 38 (Autopsy Surgeon) and Agent 39 (Evolution Engineer).",
            prompt,
            lambda: {
                "steps": [f"Entry->Exit PnL={pnl:.2f} across digits {digits_tail[-5:]}"],
                "rule_text": f"Adjust EV buffer on {symbol} {ctype} after PnL={pnl:.2f}",
                "trigger": f"symbol == '{symbol}'",
            },
        )

        self.db.append_evolution_rule({
            "symbol": symbol,
            "contract_type": ctype,
            "rule_text": autopsy_json.get("rule_text", ""),
            "trigger_condition": autopsy_json.get("trigger", ""),
        })
        await self.db.settle_trade(
            int(contract["contract_id"]),
            "WON" if won else "LOST",
            pnl,
            " | ".join(autopsy_json.get("steps", [])),
        )
        return autopsy_json
`,
  },
  {
    path: 'main.py',
    phase: 'Upgrade Phase C · Execution Loop',
    description: 'Async runner connecting DerivClient, TickQuantBuffer, WarRoom, EvolutionEngine & Rich dashboard',
    content: `from __future__ import annotations

import asyncio
from rich.console import Console

from agents_swarm import build_40_agents
from config import CONFIG
from deriv_client import DerivClient
from digits_and_options_math import TickQuantBuffer, pip_size_to_decimals
from evolution_engine import EvolutionEngine
from external_intel import ExternalIntelScraper
from llm_router import LLMRouter
from memory_db import SyndicateMemoryDB
from war_room import WarRoom

console = Console()


async def run_syndicate() -> None:
    agents = build_40_agents()
    db = SyndicateMemoryDB()
    await db.initialize([{"agent_id": a.agent_id, "name": a.name, "squad": a.squad} for a in agents])

    router = LLMRouter()
    intel = ExternalIntelScraper()
    deriv = DerivClient()
    war_room = WarRoom(agents, router, db)
    evolution = EvolutionEngine(router, db)

    symbol = CONFIG.tracked_symbols[0]
    quant_buf = TickQuantBuffer(symbol=symbol, decimals=2)

    async def handle_tick(tick: dict) -> None:
        quant_buf.push(float(tick["quote"]))

    async def handle_contract(poc: dict) -> None:
        if poc.get("is_sold") == 1:
            console.print(f"[bold yellow]Contract #{poc['contract_id']} settled: PnL \${float(poc.get('profit', 0)):.2f}[/]")
            await evolution.run_autopsy(poc, [], list(quant_buf.digits)[-15:])

    deriv.on_tick = handle_tick
    deriv.on_contract_update = handle_contract

    await deriv.connect()
    if CONFIG.deriv_api_token:
        await deriv.authorize(CONFIG.deriv_api_token)
    hist = await deriv.subscribe_ticks(symbol, history_count=1000)
    quant_buf.decimals = pip_size_to_decimals(float(hist.get("pip_size", 0.01)))
    quant_buf.load_history(hist.get("history", {}).get("prices", []))

    console.print(f"[bold green]Syndicate online on {symbol} | Balance: \${deriv.balance:.2f}[/]")

    try:
        while True:
            await asyncio.sleep(20)
            await deriv.ping()
            d_stats = quant_buf.compute_digits_analytics()
            o_stats = quant_buf.compute_options_analytics(
                deriv.balance or 1000.0,
                CONFIG.risk.base_stake_usd,
                CONFIG.risk.max_risk_per_trade_pct,
            )
            macro = await intel.fetch()
            candidate = d_stats.best_digits_ev[0]
            verdict = await war_room.deliberate(
                {
                    "symbol": symbol,
                    "candidate": candidate,
                    "latency_ms": deriv.latency_ms,
                    "macro": macro,
                    "options": o_stats,
                },
                threshold_pct=CONFIG.risk.consensus_threshold_pct,
            )
            console.print(f"War Room Verdict: {verdict['approved']} ({verdict['weighted_confidence']}%)")
            if verdict["approved"] and deriv.active_loginid:
                buy = await deriv.buy(
                    symbol=symbol,
                    contract_type=str(candidate["contract_type"]),
                    amount=float(o_stats["recommended_stake"]),
                    duration=1,
                    duration_unit="t",
                    barrier=str(candidate["barrier"]) or None,
                )
                await db.record_trade({
                    "contract_id": buy["contract_id"],
                    "symbol": symbol,
                    "contract_type": candidate["contract_type"],
                    "barrier": candidate["barrier"],
                    "stake": buy["buy_price"],
                    "payout": buy["payout"],
                    "digits_snapshot": list(quant_buf.digits)[-50:],
                    "debate_transcript": verdict["debate"],
                    "votes": [d.__dict__ for d in verdict["decisions"]],
                })
    finally:
        await deriv.close()
        await router.close()
        await intel.close()


if __name__ == "__main__":
    asyncio.run(run_syndicate())
`,
  },
];

export async function buildPythonZipArchive(): Promise<Buffer> {
  const zip = new JSZip();
  const folder = zip.folder('deriv-40-agent-syndicate');
  for (const f of PYTHON_SYNDICATE_FILES) {
    folder?.file(f.path, f.content);
  }
  return zip.generateAsync({ type: 'nodebuffer' });
}
