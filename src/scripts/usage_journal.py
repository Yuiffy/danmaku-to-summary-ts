"""Daily model receipts. Never persist request bodies, messages, keys or URLs."""
from datetime import datetime, timezone, timedelta
from pathlib import Path
import json
import os
import re
import sys
import time
from urllib.parse import urlsplit


def number(value):
    return value if type(value) is int and value >= 0 else None


def safe(value):
    return value if isinstance(value, str) and re.fullmatch(r"[\w.-]{1,90}", value) and not value.startswith("sk-") else "unknown"


def record(flow, provider, model, status, result=None, fallback=False):
    if "unittest" in sys.modules or "PYTEST_CURRENT_TEST" in os.environ:
        return
    try:
        data = result or {}
        usage = data.get("usage") or {}
        inputs = usage.get("input_tokens_details") or usage.get("prompt_tokens_details") or {}
        outputs = usage.get("output_tokens_details") or usage.get("completion_tokens_details") or {}
        now = time.time()
        event = dict(at=int(now * 1000), flow=safe(flow), provider=safe(provider), model=safe(model),
                     responseModel=safe(data["model"]) if data.get("model") else None,
                     status=status, fallback=fallback,
                     promptTokens=number(usage.get("input_tokens", usage.get("prompt_tokens"))),
                     completionTokens=number(usage.get("output_tokens", usage.get("completion_tokens"))),
                     cachedTokens=number(inputs.get("cached_tokens", usage.get("prompt_cache_hit_tokens"))),
                     reasoningTokens=number(outputs.get("reasoning_tokens")),
                     cacheWriteTokens=number(inputs.get("cache_write_tokens")),
                     cacheWrite12hTokens=number((inputs.get("cache_write_tokens_details") or {}).get("ttl_12h_tokens")),
                     totalTokens=number(usage.get("total_tokens")))
        root = Path(os.environ.get("DANMAKU_PROJECT_ROOT") or Path(__file__).resolve().parents[2])
        folder = root / "data/runtime/ai-usage" / datetime.fromtimestamp(now, timezone(timedelta(hours=8))).date().isoformat()
        folder.mkdir(parents=True, exist_ok=True)
        with (folder / f"python-{os.getpid()}.jsonl").open("a", encoding="utf-8") as stream:
            stream.write(json.dumps(event, separators=(",", ":")) + "\n")
    except Exception:
        print("[ai-usage] accounting record unavailable", file=sys.stderr)


def measured_post(send, url, fallback=False, **kwargs):
    host = urlsplit(url).hostname
    provider = {"api.openai.com": "yuiffy-openai-api-provider", "api.tu-zi.com": "tuZi",
                "localhost": "sub2api", "127.0.0.1": "sub2api", "api.deepseek.com": "deepSeek",
                "open.bigmodel.cn": "zai"}.get(host, "other")
    model = (kwargs.get("json") or kwargs.get("data") or {}).get("model")
    flow = "comic-image" if "/images/" in url or str(model).startswith("gpt-image") else "comic-text"
    try:
        response = send(url, **kwargs)
    except Exception:
        record(flow, provider, model, 0, fallback=fallback)
        raise
    data = None
    if 200 <= response.status_code < 300:
        try:
            data = response.json()
        except ValueError:
            pass
    record(flow, provider, model, response.status_code, data, fallback)
    return response


def gemini_receipt(model, response):
    usage = getattr(response, "usage_metadata", None)
    record("comic-text", "gemini", model, 200, {"usage": {
        "input_tokens": getattr(usage, "prompt_token_count", None),
        "output_tokens": getattr(usage, "candidates_token_count", None),
        "total_tokens": getattr(usage, "total_token_count", None),
        "input_tokens_details": {"cached_tokens": getattr(usage, "cached_content_token_count", None)},
        "output_tokens_details": {"reasoning_tokens": getattr(usage, "thoughts_token_count", None)}}})
