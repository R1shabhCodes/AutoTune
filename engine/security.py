"""
engine/security.py
Security primitives for AutoTune 2.0:
- Bearer token authentication via AUTOTUNE_ADMIN_TOKEN (fail-closed)
- Lightweight bounded in-memory sliding-window rate limiting
- Strict comma-separated ALLOWED_ORIGINS CORS configuration (rejects wildcards in production)
"""

import hmac
import ipaddress
import logging
import os
import threading
import time
import urllib.parse
from collections import OrderedDict, deque
from typing import Dict, List, Optional, Tuple

from fastapi import Header, HTTPException, Request

import models

logger = logging.getLogger("autotune.security")

DEFAULT_LOCAL_ORIGINS = [
    "http://localhost:5173",
    "http://127.0.0.1:5173",
    "http://localhost:4173",
    "http://127.0.0.1:4173",
    "http://localhost:8000",
    "http://127.0.0.1:8000",
]


def is_hosted_environment() -> bool:
    """Detects hosted cloud environments (Render, Railway, Fly, Vercel, or production env)."""
    cloud_markers = ("RENDER", "RENDER_SERVICE_ID", "FLY_APP_NAME", "RAILWAY_ENVIRONMENT", "VERCEL", "K_SERVICE")
    for marker in cloud_markers:
        val = os.environ.get(marker, "").strip().lower()
        if val and val not in ("0", "false", "no"):
            return True
    env_mode = (models.get_env_variable("AUTOTUNE_ENV", "") or "").strip().lower()
    return env_mode in ("prod", "production", "staging")


def get_admin_token() -> Optional[str]:
    """Reads AUTOTUNE_ADMIN_TOKEN from environment or .env. Never hardcoded."""
    raw = models.get_env_variable("AUTOTUNE_ADMIN_TOKEN")
    if not raw:
        return None
    cleaned = raw.strip()
    return cleaned if cleaned else None


def verify_bearer_token(authorization: Optional[str]) -> Tuple[bool, str]:
    """Validates an Authorization: Bearer <token> header against AUTOTUNE_ADMIN_TOKEN."""
    expected = get_admin_token()
    if not expected:
        return False, "Administrative authentication is not configured (AUTOTUNE_ADMIN_TOKEN unset)."

    if not authorization or not isinstance(authorization, str):
        return False, "Missing Authorization header."

    parts = authorization.strip().split(None, 1)
    if len(parts) != 2 or parts[0].lower() != "bearer":
        return False, "Invalid Authorization scheme. Expected 'Bearer <token>'."

    provided = parts[1].strip()
    if not provided:
        return False, "Empty Bearer token."

    if not hmac.compare_digest(provided.encode("utf-8"), expected.encode("utf-8")):
        return False, "Invalid administrative token."

    return True, "Authorized."


def require_admin_auth(authorization: Optional[str] = Header(None)) -> None:
    """FastAPI dependency enforcing AUTOTUNE_ADMIN_TOKEN Bearer authentication."""
    ok, reason = verify_bearer_token(authorization)
    if not ok:
        raise HTTPException(
            status_code=401,
            detail=f"Unauthorized: {reason}",
            headers={"WWW-Authenticate": "Bearer"},
        )


def parse_allowed_origins(
    raw_origins: Optional[str] = None,
    is_prod: Optional[bool] = None,
    reject_wildcard: bool = True,
) -> List[str]:
    """
    Parses comma-separated ALLOWED_ORIGINS into validated origin strings.
    Rejects wildcard ('*') origins in hosted/production environments.
    """
    hosted = is_hosted_environment() if is_prod is None else bool(is_prod)
    raw = models.get_env_variable("ALLOWED_ORIGINS") if raw_origins is None else raw_origins

    if raw is None or not str(raw).strip():
        return [] if hosted else list(DEFAULT_LOCAL_ORIGINS)

    origins: List[str] = []
    for item in str(raw).split(","):
        cleaned = item.strip().rstrip("/")
        if not cleaned:
            continue
        if "*" in cleaned:
            if hosted or reject_wildcard:
                raise ValueError(f"Wildcard CORS origin '{cleaned}' is forbidden.")
            continue
        parsed = urllib.parse.urlparse(cleaned)
        if parsed.scheme not in ("http", "https") or not parsed.netloc:
            raise ValueError(f"Invalid CORS origin '{cleaned}'. Expected http(s)://host[:port].")
        origins.append(f"{parsed.scheme}://{parsed.netloc}")

    # Deduplicate preserving order
    return list(dict.fromkeys(origins))


def get_cors_origins_safe() -> List[str]:
    """
    Resolves CORS origins safely for app startup.
    If ALLOWED_ORIGINS contains a forbidden wildcard in production, logs a warning and drops wildcards
    rather than enabling '*' or crashing module import.
    """
    hosted = is_hosted_environment()
    raw = models.get_env_variable("ALLOWED_ORIGINS")
    try:
        return parse_allowed_origins(raw_origins=raw, is_prod=hosted, reject_wildcard=True)
    except ValueError as e:
        logger.warning(f"CORS configuration warning: {e} Falling back to explicit non-wildcard origins.")
        safe_list: List[str] = []
        if raw:
            for item in str(raw).split(","):
                cleaned = item.strip().rstrip("/")
                if not cleaned or "*" in cleaned:
                    continue
                parsed = urllib.parse.urlparse(cleaned)
                if parsed.scheme in ("http", "https") and parsed.netloc:
                    safe_list.append(f"{parsed.scheme}://{parsed.netloc}")
        return list(dict.fromkeys(safe_list))


def sanitize_url_for_display(url: str) -> str:
    """Strips embedded userinfo (username/password) from URLs before returning telemetry."""
    try:
        parsed = urllib.parse.urlparse(url)
        if parsed.username or parsed.password:
            host_port = parsed.hostname or ""
            if parsed.port:
                host_port = f"{host_port}:{parsed.port}"
            return urllib.parse.urlunparse((parsed.scheme, host_port, parsed.path, "", "", ""))
        return url
    except Exception:
        return "Configured endpoint"


class SlidingWindowRateLimiter:
    """
    Lightweight, bounded-memory sliding-window rate limiter suitable for single-instance Render Free.
    Uses an LRU-bounded OrderedDict of timestamp deques so memory remains O(max_clients).
    """

    def __init__(self, max_clients: int = 2048):
        self.max_clients = max_clients
        self._lock = threading.Lock()
        self._buckets: OrderedDict[Tuple[str, str], deque] = OrderedDict()

    def check(self, bucket: str, client_key: str, max_requests: int, window_seconds: int) -> Tuple[bool, int]:
        now = time.monotonic()
        cutoff = now - window_seconds
        key = (bucket, client_key)

        with self._lock:
            dq = self._buckets.get(key)
            if dq is None:
                dq = deque()
                self._buckets[key] = dq
                if len(self._buckets) > self.max_clients:
                    self._buckets.popitem(last=False)
            else:
                self._buckets.move_to_end(key)

            while dq and dq[0] <= cutoff:
                dq.popleft()

            if len(dq) >= max_requests:
                oldest = dq[0]
                retry_after = max(1, int(window_seconds - (now - oldest)) + 1)
                return False, retry_after

            dq.append(now)
            return True, 0

    def reset(self) -> None:
        with self._lock:
            self._buckets.clear()


rate_limiter = SlidingWindowRateLimiter()


def get_trusted_proxy_count() -> int:
    """
    Returns how many trailing X-Forwarded-For hops belong to trusted reverse proxies.
    Defaults to 1 in hosted environments (e.g., Render single edge proxy) and 0 locally.
    """
    raw = models.get_env_variable("TRUSTED_PROXY_COUNT")
    if raw is not None and str(raw).strip() != "":
        try:
            count = int(str(raw).strip())
            return max(0, count)
        except ValueError:
            logger.warning("Invalid TRUSTED_PROXY_COUNT value; defaulting to 0.")
            return 0
    return 1 if is_hosted_environment() else 0


def _parse_valid_ip(raw_ip: str) -> Optional[str]:
    """Parses and normalizes an IPv4/IPv6 string; returns None if malformed."""
    if not raw_ip or not isinstance(raw_ip, str):
        return None
    cleaned = raw_ip.strip()
    if not cleaned:
        return None
    try:
        return str(ipaddress.ip_address(cleaned))
    except ValueError:
        return None


def get_client_identifier(request: Request) -> str:
    """
    Determines client IP safely.
    - By default (trusted_hops == 0), ignores X-Forwarded-For and uses request.client.host.
    - Behind trusted proxies (e.g. Render with trusted_hops == 1), reads from the
      rightmost untrusted hop so client-prepended X-Forwarded-For values cannot spoof identity.
    - Rejects malformed forwarded IP entries and falls back to request.client.host.
    """
    direct_ip = _parse_valid_ip(request.client.host) if (request.client and request.client.host) else None
    trusted_hops = get_trusted_proxy_count()

    if trusted_hops > 0:
        forwarded = request.headers.get("x-forwarded-for")
        if forwarded:
            parts = [p.strip() for p in forwarded.split(",") if p.strip()]
            if len(parts) >= trusted_hops:
                candidate = _parse_valid_ip(parts[-trusted_hops])
                if candidate is not None:
                    return candidate

    if direct_ip:
        return direct_ip
    if request.client and request.client.host:
        return request.client.host
    return "unknown"


def rate_limit(bucket: str, max_requests: int, window_seconds: int = 60):
    """FastAPI dependency enforcing sliding-window rate limits per endpoint bucket."""
    def _dependency(request: Request) -> None:
        client_key = get_client_identifier(request)
        allowed, retry_after = rate_limiter.check(
            bucket=bucket,
            client_key=client_key,
            max_requests=max_requests,
            window_seconds=window_seconds,
        )
        if not allowed:
            raise HTTPException(
                status_code=429,
                detail=f"Rate limit exceeded for '{bucket}'. Retry after {retry_after} seconds.",
                headers={"Retry-After": str(retry_after)},
            )
    return _dependency
