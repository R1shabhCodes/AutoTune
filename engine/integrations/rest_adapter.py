"""
engine/integrations/rest_adapter.py
REST API Connector implementing BaseRAGAdapter for remote or independently running RAG services.
Includes connection timeouts, retries, SSRF validation, API key auth, and structured error reporting.
"""
import http.client
import json
import socket
import ssl
import time
import urllib.parse
import urllib.request
import urllib.error
from typing import Dict, Any, Optional
from engine.integrations.base_adapter import BaseRAGAdapter
from engine.integrations.validation import is_safe_external_url, resolve_and_validate_url
from engine.security import is_hosted_environment
from engine.integrations.schemas.protocol import (
    ManifestResponse,
    HealthResponse,
    QueryRequest,
    QueryResponse,
    ConfigValidationRequest,
    ConfigValidationResponse,
    ConfigApplyRequest,
    ConfigApplyResponse,
    ConfigRestoreRequest,
    ConfigRestoreResponse,
    IndexRebuildRequest,
    IndexRebuildResponse,
    QueryLatency,
    QueryContext,
    ManifestCapabilities
)


class _SSRFBlockedError(ValueError):
    """Raised when an outbound request or HTTP redirect violates SSRF policy."""


class _PinnedHTTPConnection(http.client.HTTPConnection):
    """HTTPConnection that connects directly to a pre-validated IP while keeping Host headers intact."""

    def __init__(self, host, pinned_ip: str, **kwargs):
        super().__init__(host, **kwargs)
        self._pinned_ip = pinned_ip

    def connect(self):
        self.sock = socket.create_connection(
            (self._pinned_ip, self.port),
            self.timeout,
            self.source_address,
        )
        if self._tunnel_host:
            self._tunnel()


class _PinnedHTTPSConnection(http.client.HTTPSConnection):
    """HTTPSConnection that connects to a pre-validated IP while preserving TLS SNI and cert verification."""

    def __init__(self, host, pinned_ip: str, **kwargs):
        super().__init__(host, **kwargs)
        self._pinned_ip = pinned_ip

    def connect(self):
        sock = socket.create_connection(
            (self._pinned_ip, self.port),
            self.timeout,
            self.source_address,
        )
        if self._tunnel_host:
            self.sock = sock
            self._tunnel()
        self.sock = self._context.wrap_socket(sock, server_hostname=self.host)


class _PinnedHTTPHandler(urllib.request.HTTPHandler):
    """HTTPHandler enforcing pinned-IP connections."""

    def __init__(self, pinned_ips: Dict[str, str]):
        super().__init__()
        self._pinned_ips = pinned_ips

    def http_open(self, req):
        pinned_ip = self._pinned_ips.get(req.host.lower())
        if not pinned_ip:
            raise _SSRFBlockedError(f"Refused unvalidated HTTP connection to '{req.host}'.")

        def _conn_factory(host, **kwargs):
            return _PinnedHTTPConnection(host, pinned_ip=pinned_ip, **kwargs)

        return self.do_open(_conn_factory, req)


class _PinnedHTTPSHandler(urllib.request.HTTPSHandler):
    """HTTPSHandler enforcing pinned-IP connections with full TLS hostname verification."""

    def __init__(self, pinned_ips: Dict[str, str], context: Optional[ssl.SSLContext] = None):
        if context is None:
            context = ssl.create_default_context()
        super().__init__(context=context, check_hostname=True)
        self._pinned_ips = pinned_ips

    def https_open(self, req):
        pinned_ip = self._pinned_ips.get(req.host.lower())
        if not pinned_ip:
            raise _SSRFBlockedError(f"Refused unvalidated HTTPS connection to '{req.host}'.")

        def _conn_factory(host, **kwargs):
            return _PinnedHTTPSConnection(host, pinned_ip=pinned_ip, **kwargs)

        return self.do_open(
            _conn_factory,
            req,
            context=self._context,
        )


class _SafeRedirectHandler(urllib.request.HTTPRedirectHandler):
    """HTTPRedirectHandler that validates and pins every redirect hop against SSRF rules."""

    max_redirections = 3
    max_repeats = 2

    def __init__(self, allow_localhost: bool, pinned_ips: Dict[str, str]):
        super().__init__()
        self.allow_localhost = allow_localhost
        self._pinned_ips = pinned_ips

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        resolved_url = urllib.parse.urljoin(req.full_url, newurl)
        is_safe, err_msg, pinned_ip = resolve_and_validate_url(
            resolved_url,
            allow_localhost=self.allow_localhost,
            resolve_dns=True,
        )
        if not is_safe or not pinned_ip:
            raise _SSRFBlockedError(f"Blocked redirect target '{resolved_url}': {err_msg}")

        new_req = super().redirect_request(req, fp, code, msg, headers, newurl)
        if new_req is not None:
            self._pinned_ips[new_req.host.lower()] = pinned_ip
            orig_netloc = urllib.parse.urlparse(req.full_url).netloc.lower()
            next_netloc = urllib.parse.urlparse(new_req.full_url).netloc.lower()
            if orig_netloc != next_netloc:
                new_req.remove_header("Authorization")
        return new_req


class RestRAGAdapter(BaseRAGAdapter):
    """
    Connects to an external RAG application over HTTP/HTTPS conforming to the AutoTune protocol.
    """
    def __init__(
        self,
        base_url: str,
        api_key: Optional[str] = None,
        timeout: float = 10.0,
        max_retries: int = 2,
        allow_localhost: Optional[bool] = None
    ):
        self.base_url = base_url.rstrip("/")
        self.api_key = api_key
        self.timeout = timeout
        self.max_retries = max_retries
        if allow_localhost is None:
            allow_localhost = not is_hosted_environment()
        self.allow_localhost = allow_localhost

        # Pre-validate base URL against SSRF including DNS resolution
        is_safe, msg = is_safe_external_url(
            self.base_url,
            allow_localhost=self.allow_localhost,
            resolve_dns=True,
        )
        if not is_safe:
            raise ValueError(f"Insecure endpoint URL: {msg}")

        self._cached_manifest: Optional[ManifestResponse] = None

    def _make_request(
        self,
        method: str,
        endpoint: str,
        data: Optional[Dict[str, Any]] = None,
        timeout_override: Optional[float] = None
    ) -> Dict[str, Any]:
        """Executes an HTTP request with retry logic, pinned-IP SSRF checks, and credential protection."""
        url = f"{self.base_url}{endpoint}"
        is_safe, err_msg, pinned_ip = resolve_and_validate_url(
            url,
            allow_localhost=self.allow_localhost,
            resolve_dns=True,
        )
        if not is_safe or not pinned_ip:
            raise ValueError(f"Insecure endpoint URL: {err_msg}")

        t_out = timeout_override or self.timeout

        headers = {
            "Content-Type": "application/json",
            "Accept": "application/json",
            "User-Agent": "AutoTune-UniversalAdapter/2.0"
        }
        if self.api_key:
            headers["Authorization"] = f"Bearer {self.api_key}"

        payload_bytes = json.dumps(data).encode("utf-8") if data is not None else None
        parsed_url = urllib.parse.urlparse(url)
        pinned_ips: Dict[str, str] = {parsed_url.netloc.lower(): pinned_ip}
        opener = urllib.request.build_opener(
            _PinnedHTTPHandler(pinned_ips),
            _PinnedHTTPSHandler(pinned_ips),
            _SafeRedirectHandler(self.allow_localhost, pinned_ips),
        )

        last_error = None
        for attempt in range(self.max_retries + 1):
            try:
                req = urllib.request.Request(url, data=payload_bytes, headers=headers, method=method)
                with opener.open(req, timeout=t_out) as res:
                    body = res.read().decode("utf-8")
                    return json.loads(body) if body.strip() else {}
            except _SSRFBlockedError:
                raise
            except urllib.error.HTTPError as e:
                err_body = e.read().decode("utf-8") if e.fp else ""
                last_error = f"HTTP {e.code}: {e.reason} - {err_body}"
                if e.code in (400, 401, 403, 404, 422):
                    # Client errors are not retried
                    break
            except urllib.error.URLError as e:
                last_error = f"Connection error: {str(e.reason)}"
            except Exception as e:
                last_error = f"Request exception: {str(e)}"

            if attempt < self.max_retries:
                time.sleep(0.5 * (attempt + 1))

        raise RuntimeError(f"REST request to {endpoint} failed after {self.max_retries + 1} attempts: {last_error}")

    def health_check(self) -> HealthResponse:
        try:
            data = self._make_request("GET", "/autotune/health")
            return HealthResponse.model_validate(data)
        except Exception as e:
            return HealthResponse(status="unhealthy", message=str(e))

    def get_manifest(self) -> ManifestResponse:
        if self._cached_manifest is not None:
            return self._cached_manifest
        data = self._make_request("GET", "/autotune/manifest")
        self._cached_manifest = ManifestResponse.model_validate(data)
        return self._cached_manifest

    def get_config(self) -> Dict[str, Any]:
        data = self._make_request("GET", "/autotune/config")
        return data.get("config", data)

    def validate_config(self, config: Dict[str, Any]) -> ConfigValidationResponse:
        manifest = self.get_manifest()
        if not manifest.capabilities.validate_config:
            # Fallback client-side validation against manifest parameters
            errors = []
            for k, v in config.items():
                if k not in manifest.parameters:
                    errors.append(f"Unknown parameter '{k}' not declared in manifest.")
            return ConfigValidationResponse(valid=(len(errors) == 0), errors=errors, normalized_config=config)

        try:
            data = self._make_request("POST", "/autotune/config/validate", data={"config": config})
            return ConfigValidationResponse.model_validate(data)
        except Exception as e:
            return ConfigValidationResponse(valid=False, errors=[str(e)])

    def apply_config(self, config: Dict[str, Any]) -> ConfigApplyResponse:
        manifest = self.get_manifest()
        if not manifest.capabilities.apply_config:
            return ConfigApplyResponse(
                success=False,
                message=f"Application '{manifest.application}' is in observe mode and does not support dynamic config updates."
            )
        data = self._make_request("POST", "/autotune/config/apply", data={"config": config})
        return ConfigApplyResponse.model_validate(data)

    def restore_config(self, config: Dict[str, Any]) -> ConfigRestoreResponse:
        manifest = self.get_manifest()
        if not manifest.capabilities.restore_config and not manifest.capabilities.apply_config:
            return ConfigRestoreResponse(success=False, message="Application does not support configuration restoration.")
        
        endpoint = "/autotune/config/restore" if manifest.capabilities.restore_config else "/autotune/config/apply"
        data = self._make_request("POST", endpoint, data={"config": config})
        return ConfigRestoreResponse(
            success=data.get("success", True),
            active_config=data.get("active_config", config),
            message=data.get("message")
        )

    def query(self, question: str, config_override: Optional[Dict[str, Any]] = None) -> QueryResponse:
        payload = {"question": question, "config_override": config_override}
        t_start = time.time()
        try:
            data = self._make_request("POST", "/autotune/query", data=payload)
            elapsed_ms = (time.time() - t_start) * 1000
            resp = QueryResponse.model_validate(data)
            if resp.latency is None:
                resp.latency = QueryLatency(total_ms=round(elapsed_ms, 1))
            return resp
        except Exception as e:
            elapsed_ms = (time.time() - t_start) * 1000
            return QueryResponse(
                question=question,
                answer="Error: Failed to query external RAG endpoint.",
                contexts=[],
                latency=QueryLatency(total_ms=round(elapsed_ms, 1)),
                error=str(e)
            )

    def rebuild_index(self, config: Optional[Dict[str, Any]] = None) -> IndexRebuildResponse:
        manifest = self.get_manifest()
        if not manifest.capabilities.rebuild_index:
            return IndexRebuildResponse(success=False, message="Application does not support index rebuilding.")
        data = self._make_request("POST", "/autotune/index/rebuild", data={"config": config})
        return IndexRebuildResponse.model_validate(data)

