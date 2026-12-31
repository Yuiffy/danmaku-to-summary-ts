"""Try the project OpenAI credential only for recognized GPT provider calls."""
from copy import deepcopy
import json
from pathlib import Path
from urllib.parse import urlsplit

import requests
from usage_journal import measured_post

SECRET = Path(__file__).resolve().parents[2] / "config" / "secret.json"
ENDPOINTS = {"/v1/chat/completions", "/v1/responses", "/v1/images/edits", "/v1/images/generations"}


def primary_key(authorization):
    try:
        keys = json.loads(SECRET.read_text(encoding="utf-8-sig"))
        providers = keys.get("providers", {})
        primary = providers.get("yuiffy-openai-api-provider", {})
        tuzi = keys.get("tuZi", {})
        known = [providers.get("daiYu", {}).get("apiKey"), keys.get("qqbot", {}).get("apiKey"),
                 tuzi.get("apiKey"), tuzi.get("textApiKey")]
        if primary.get("enabled") is True and any(k and authorization == f"Bearer {k}" for k in known):
            return primary.get("apiKey")
    except (OSError, ValueError, AttributeError):
        return None


def official_payload(payload):
    result = deepcopy(payload)
    if "max_tokens" in result:
        result.setdefault("max_completion_tokens", result.pop("max_tokens"))
    for field in ("thinking", "prompt_cache_options"):
        result.pop(field, None)
    if result["model"].startswith(("gpt-5", "gpt-6")):
        result.pop("temperature", None)
    for message in result.get("messages") or result.get("input") or []:
        if isinstance(message, dict) and isinstance(message.get("content"), list):
            for block in message["content"]:
                if isinstance(block, dict):
                    block.pop("prompt_cache_breakpoint", None)
    return result


def model_post(url, **kwargs):
    attempted = False
    endpoint = urlsplit(url).path
    field = "json" if "json" in kwargs else "data"
    payload = kwargs[field]
    if endpoint in ENDPOINTS and str(payload.get("model")).lower().startswith("gpt-"):
        key = primary_key(kwargs["headers"].get("Authorization"))
        if key:
            files = kwargs.get("files", [])
            positions = [(part[1], part[1].tell()) for _, part in files]
            try:
                attempted = True
                response = measured_post(requests.post, "https://api.openai.com" + endpoint, allow_redirects=False,
                                         headers={"Authorization": "Bearer " + key},
                                         timeout=kwargs["timeout"], files=files or None,
                                         **{field: official_payload(payload)})
                if 200 <= response.status_code < 300:
                    return response
                response.close()
            except requests.RequestException:
                pass
            finally:
                for stream, pos in positions:
                    stream.seek(pos)
    return measured_post(requests.post, url, fallback=attempted, **kwargs)
