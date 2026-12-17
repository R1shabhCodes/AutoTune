"""
tests/test_security.py
Security verification suite for AutoTune 2.0 Phase 2 hardening:
- Bearer authentication (AUTOTUNE_ADMIN_TOKEN, fail-closed, 401 checks, public endpoints)
- Sliding-window rate limiting (429 enforcement + Retry-After)
- Explicit CORS allowlist (ALLOWED_ORIGINS parsing, wildcard rejection)
- SSRF hardening (hosted default allow_localhost=False, private/metadata/IPv4-mapped blocks,
  DNS resolution validation, HTTP redirect chain revalidation)
- Demo Mode independence & secret-hygiene static verification
"""

import http.server
import os
import socket
import sys
import threading
import unittest
from unittest.mock import MagicMock, patch

REPO_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
ENGINE_DIR = os.path.join(REPO_ROOT, "engine")
for _p in (REPO_ROOT, ENGINE_DIR):
    if _p not in sys.path:
        sys.path.insert(0, _p)

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from fastapi.testclient import TestClient

from engine import main as engine_main
from engine import security
from engine.integrations.rest_adapter import RestRAGAdapter, _SSRFBlockedError
from engine.integrations.validation import is_safe_external_url


class TestAuthenticationAndEndpoints(unittest.TestCase):
    """Verify AUTOTUNE_ADMIN_TOKEN fail-closed protection on expensive/mutating endpoints."""

    def setUp(self):
        security.rate_limiter.reset()
        engine_main.is_running = False
        self.client = TestClient(engine_main.app)

    def tearDown(self):
        security.rate_limiter.reset()
        engine_main.is_running = False

    def test_missing_or_unset_token_returns_401(self):
        """Protected endpoints fail closed with 401 even if AUTOTUNE_ADMIN_TOKEN is unset."""
        with patch("models.get_env_variable", return_value=None):
            res_run = self.client.post("/run", json={"iterations": 1})
            res_eval = self.client.post("/promotion/evaluate", json={"candidate_config": {}, "baseline_config": {}})
            res_promote = self.client.post("/promotion/promote", json={"candidate_config": {}})
            res_connect = self.client.post("/integrations/connect", json={"base_url": "https://example.com"})
            res_holdout = self.client.get("/holdout_score")

        for res in (res_run, res_eval, res_promote, res_connect, res_holdout):
            self.assertEqual(res.status_code, 401)
            self.assertIn("bearer", res.headers.get("www-authenticate", "").lower())

    def test_invalid_or_malformed_token_returns_401(self):
        with patch("models.get_env_variable", return_value="super-secret-admin-token"):
            for bad_headers in (
                {},
                {"Authorization": "Basic abcdef"},
                {"Authorization": "Bearer "},
                {"Authorization": "Bearer wrong-token"},
            ):
                res = self.client.post("/run", json={"iterations": 1}, headers=bad_headers)
                self.assertEqual(res.status_code, 401)

    def test_authorized_admin_requests_succeed(self):
        headers = {"Authorization": "Bearer super-secret-admin-token"}

        def fake_env(key, default=None):
            if key == "AUTOTUNE_ADMIN_TOKEN":
                return "super-secret-admin-token"
            return default

        mock_adapter = MagicMock()
        mock_adapter.apply_config.return_value = MagicMock(success=True, message="Applied cleanly")
        mock_registry = MagicMock()
        mock_registry.get_adapter.return_value = mock_adapter

        with (
            patch("models.get_env_variable", side_effect=fake_env),
            patch.object(engine_main, "run_optimization_wrapper"),
            patch("engine.integrations.get_adapter_registry", return_value=mock_registry),
            patch("engine.optimizer.promotion_manager.PromotionManager.evaluate_promotion_readiness", return_value={"qualified": True}),
            patch("eval_harness.evaluate_holdout", return_value={"aggregate_score": 0.75, "results": []}),
        ):
            res_run = self.client.post("/run", json={"iterations": 1}, headers=headers)
            self.assertEqual(res_run.status_code, 200)
            self.assertEqual(res_run.json()["status"], "started")

            res_eval = self.client.post(
                "/promotion/evaluate",
                json={"candidate_config": {"top_k": 3}, "baseline_config": {"top_k": 2}},
                headers=headers,
            )
            self.assertEqual(res_eval.status_code, 200)
            self.assertTrue(res_eval.json()["qualified"])

            res_promote = self.client.post(
                "/promotion/promote",
                json={"candidate_config": {"top_k": 3}},
                headers=headers,
            )
            self.assertEqual(res_promote.status_code, 200)
            self.assertEqual(res_promote.json()["status"], "promoted")

            res_holdout = self.client.get("/holdout_score", headers=headers)
            self.assertEqual(res_holdout.status_code, 200)
            self.assertEqual(res_holdout.json()["score"], 0.75)

    def test_public_read_only_endpoints_stay_accessible_without_auth(self):
        fake_prov = {
            "ollama_available": False,
            "optimizer_model": "qwen2.5:1.5b",
            "optimizer_ready": False,
            "generator_model": "llama3.2:latest",
            "generator_ready": False,
            "available_ollama_models": [],
            "warnings": [],
            "errors": [],
        }
        def fake_env(key, default=None):
            return "super-secret-admin-token" if key == "AUTOTUNE_ADMIN_TOKEN" else default

        with (
            patch("models.get_env_variable", side_effect=fake_env),
            patch("models.validate_provider_setup", return_value=fake_prov),
        ):
            res_health = self.client.get("/health/status")
            self.assertEqual(res_health.status_code, 200)
            payload = res_health.json()
            self.assertIn("auth_required", payload)
            self.assertTrue(payload["admin_configured"])
            self.assertNotIn("super-secret-admin-token", str(payload))

            res_overview = self.client.get("/overview/summary")
            self.assertEqual(res_overview.status_code, 200)

    def test_health_sanitizes_embedded_credentials_in_inference_url(self):
        sanitized = security.sanitize_url_for_display("http://user:secretpass@ollama.internal:11434/api")
        self.assertNotIn("secretpass", sanitized)
        self.assertNotIn("user", sanitized)
        self.assertEqual(sanitized, "http://ollama.internal:11434/api")


class TestRateLimiting(unittest.TestCase):
    """Verify lightweight sliding-window rate limits return HTTP 429 cleanly."""

    def setUp(self):
        security.rate_limiter.reset()
        engine_main.is_running = False
        self.client = TestClient(engine_main.app)

    def tearDown(self):
        security.rate_limiter.reset()
        engine_main.is_running = False

    def test_run_rate_limit_429(self):
        headers = {"Authorization": "Bearer rate-test-token"}

        def fake_env(key, default=None):
            return "rate-test-token" if key == "AUTOTUNE_ADMIN_TOKEN" else default

        with (
            patch("models.get_env_variable", side_effect=fake_env),
            patch.object(engine_main, "run_optimization_wrapper"),
        ):
            for _ in range(5):
                engine_main.is_running = False
                res = self.client.post("/run", json={"iterations": 1}, headers=headers)
                self.assertEqual(res.status_code, 200)

            res_blocked = self.client.post("/run", json={"iterations": 1}, headers=headers)
            self.assertEqual(res_blocked.status_code, 429)
            self.assertIn("retry-after", {k.lower() for k in res_blocked.headers.keys()})

    def test_holdout_and_promotion_evaluate_rate_limits(self):
        headers = {"Authorization": "Bearer rate-test-token"}

        def fake_env(key, default=None):
            return "rate-test-token" if key == "AUTOTUNE_ADMIN_TOKEN" else default

        with (
            patch("models.get_env_variable", side_effect=fake_env),
            patch("eval_harness.evaluate_holdout", return_value={"aggregate_score": 0.5, "results": []}),
            patch("engine.optimizer.promotion_manager.PromotionManager.evaluate_promotion_readiness", return_value={"qualified": False}),
        ):
            for _ in range(10):
                self.assertEqual(self.client.get("/holdout_score", headers=headers).status_code, 200)
                self.assertEqual(
                    self.client.post(
                        "/promotion/evaluate",
                        json={"candidate_config": {"k": 1}, "baseline_config": {"k": 1}},
                        headers=headers,
                    ).status_code,
                    200,
                )

            self.assertEqual(self.client.get("/holdout_score", headers=headers).status_code, 429)
            self.assertEqual(
                self.client.post(
                    "/promotion/evaluate",
                    json={"candidate_config": {"k": 1}, "baseline_config": {"k": 1}},
                    headers=headers,
                ).status_code,
                429,
            )


class TestCORSAllowlist(unittest.TestCase):
    """Verify ALLOWED_ORIGINS comma parsing and wildcard rejection."""

    def test_parse_allowed_origins_explicit_list(self):
        origins = security.parse_allowed_origins(
            "https://autotune-ui.vercel.app/, https://autotune.example.com",
            is_prod=True,
        )
        self.assertEqual(origins, ["https://autotune-ui.vercel.app", "https://autotune.example.com"])

    def test_parse_allowed_origins_rejects_wildcard_in_production(self):
        with self.assertRaises(ValueError):
            security.parse_allowed_origins("*", is_prod=True, reject_wildcard=True)
        with self.assertRaises(ValueError):
            security.parse_allowed_origins("https://*.vercel.app", is_prod=True, reject_wildcard=True)

    def test_get_cors_origins_safe_drops_wildcards_in_hosted_env(self):
        with (
            patch.dict(os.environ, {"RENDER": "true"}, clear=False),
            patch("models.get_env_variable", return_value="*, https://autotune.vercel.app/"),
        ):
            origins = security.get_cors_origins_safe()
            self.assertEqual(origins, ["https://autotune.vercel.app"])
            self.assertNotIn("*", origins)

    def test_cors_middleware_allows_only_allowlisted_origin(self):
        test_app = FastAPI()
        test_app.add_middleware(
            CORSMiddleware,
            allow_origins=["https://trusted.vercel.app"],
            allow_credentials=False,
            allow_methods=["GET", "POST", "OPTIONS"],
            allow_headers=["Authorization", "Content-Type"],
        )

        @test_app.get("/ping")
        def ping():
            return {"ok": True}

        client = TestClient(test_app)
        allowed = client.get("/ping", headers={"Origin": "https://trusted.vercel.app"})
        self.assertEqual(allowed.headers.get("access-control-allow-origin"), "https://trusted.vercel.app")
        self.assertIsNone(allowed.headers.get("access-control-allow-credentials"))

        disallowed = client.get("/ping", headers={"Origin": "https://evil.example.org"})
        self.assertIsNone(disallowed.headers.get("access-control-allow-origin"))


class _RedirectHandler(http.server.BaseHTTPRequestHandler):
    target_url = "http://169.254.169.254/latest/meta-data"

    def do_GET(self):
        self.send_response(302)
        self.send_header("Location", self.target_url)
        self.end_headers()

    def log_message(self, format, *args):
        return


class TestSSRFHardening(unittest.TestCase):
    """Verify SSRF defenses: hosted defaults, private/metadata/IPv4-mapped IPs, DNS, redirects."""

    def test_hosted_environment_disables_localhost_by_default(self):
        with patch.dict(os.environ, {"RENDER": "true"}, clear=False):
            ok_ip, _ = is_safe_external_url("http://127.0.0.1:8001/autotune/health")
            self.assertFalse(ok_ip)

            ok_host, _ = is_safe_external_url("http://localhost:8001/autotune/health")
            self.assertFalse(ok_host)

            with self.assertRaises(ValueError):
                RestRAGAdapter("http://127.0.0.1:8001")

    def test_blocks_private_reserved_metadata_and_ipv4_mapped_ips(self):
        blocked_urls = [
            "http://10.0.0.1:8080",
            "http://192.168.1.50:8080",
            "http://172.16.0.10:8080",
            "http://0.0.0.0:8000",
            "http://169.254.169.254/latest/meta-data",
            "http://metadata.google.internal/computeMetadata/v1/",
            "http://[::ffff:127.0.0.1]:8000",
            "http://[::ffff:169.254.169.254]/",
            "http://sub.localhost:9000",
        ]
        for url in blocked_urls:
            ok, msg = is_safe_external_url(url, allow_localhost=False, resolve_dns=False)
            self.assertFalse(ok, f"Expected SSRF URL to be blocked: {url} (got msg={msg})")

    def test_dns_resolution_blocks_internal_resolved_ip(self):
        fake_addrinfo = [
            (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("127.0.0.1", 443)),
        ]
        with patch("engine.integrations.validation.socket.getaddrinfo", return_value=fake_addrinfo):
            ok, msg = is_safe_external_url("https://rebind.evil.test/v1", allow_localhost=False, resolve_dns=True)
            self.assertFalse(ok)
            self.assertIn("127.0.0.1", msg)

            with self.assertRaises(ValueError):
                RestRAGAdapter("https://rebind.evil.test/v1", allow_localhost=False)

    def test_dns_resolution_allows_public_ip(self):
        fake_addrinfo = [
            (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", 443)),
        ]
        with patch("engine.integrations.validation.socket.getaddrinfo", return_value=fake_addrinfo):
            ok, _ = is_safe_external_url("https://example.com/api", allow_localhost=False, resolve_dns=True)
            self.assertTrue(ok)

    def test_http_redirect_to_metadata_ip_is_blocked(self):
        server = http.server.HTTPServer(("127.0.0.1", 0), _RedirectHandler)
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            adapter = RestRAGAdapter(f"http://127.0.0.1:{port}", allow_localhost=True, max_retries=0)
            with self.assertRaises(_SSRFBlockedError):
                adapter._make_request("GET", "/autotune/health")
        finally:
            server.shutdown()
            server.server_close()

    def test_dns_rebinding_pins_validated_public_ip_on_socket_connect(self):
        """
        Even if DNS changes from public IP to 127.0.0.1 after validation,
        the outbound socket connects strictly to the pinned public IP.
        """
        import ssl
        from engine.integrations.rest_adapter import _PinnedHTTPSHandler

        call_count = {"n": 0}

        def rebinding_getaddrinfo(host, port, *args, **kwargs):
            call_count["n"] += 1
            if call_count["n"] <= 2:
                return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", port))]
            return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("127.0.0.1", port))]

        connected_targets = []
        sni_hostnames = []

        class _FakeSSLSocket:
            def __init__(self):
                self._buf = (
                    b"HTTP/1.1 200 OK\r\n"
                    b"Content-Type: application/json\r\n"
                    b"Content-Length: 21\r\n\r\n"
                    b'{"status": "healthy"}'
                )
                self._pos = 0

            def makefile(self, mode, buffering=None):
                import io
                return io.BytesIO(self._buf)

            def sendall(self, data):
                pass

            def settimeout(self, t):
                pass

            def close(self):
                pass

        def fake_create_connection(address, timeout=None, source_address=None):
            connected_targets.append(address)
            return MagicMock()

        real_handler = _PinnedHTTPSHandler({})
        self.assertTrue(real_handler._context.check_hostname)
        self.assertEqual(real_handler._context.verify_mode, ssl.CERT_REQUIRED)

        with (
            patch("engine.integrations.validation.socket.getaddrinfo", side_effect=rebinding_getaddrinfo),
            patch("engine.integrations.rest_adapter.socket.create_connection", side_effect=fake_create_connection),
            patch.object(ssl.SSLContext, "wrap_socket", side_effect=lambda sock, server_hostname=None: (sni_hostnames.append(server_hostname), _FakeSSLSocket())[1]),
        ):
            adapter = RestRAGAdapter("https://api.example.com", allow_localhost=False, max_retries=0)
            res = adapter.health_check()

        self.assertEqual(res.status, "healthy")
        self.assertEqual(connected_targets, [("93.184.216.34", 443)])
        self.assertEqual(sni_hostnames, ["api.example.com"])

    def test_https_handler_enforces_hostname_verification(self):
        import ssl
        from engine.integrations.rest_adapter import _PinnedHTTPSHandler

        handler = _PinnedHTTPSHandler({"api.example.com": "93.184.216.34"})
        self.assertTrue(handler._context.check_hostname)
        self.assertEqual(handler._context.verify_mode, ssl.CERT_REQUIRED)


class TestTrustedProxyRateLimiting(unittest.TestCase):
    """Verify X-Forwarded-For spoofing cannot bypass rate limits."""

    def setUp(self):
        security.rate_limiter.reset()
        engine_main.is_running = False
        self.client = TestClient(engine_main.app)

    def tearDown(self):
        security.rate_limiter.reset()
        engine_main.is_running = False

    def test_local_ignores_spoofed_xff_headers(self):
        def fake_env(key, default=None):
            if key == "AUTOTUNE_ADMIN_TOKEN":
                return "rate-test-token"
            return default

        with (
            patch.dict(os.environ, {}, clear=False),
            patch("engine.security.is_hosted_environment", return_value=False),
            patch("models.get_env_variable", side_effect=fake_env),
            patch.object(engine_main, "run_optimization_wrapper"),
        ):
            for idx in range(5):
                engine_main.is_running = False
                res = self.client.post(
                    "/run",
                    json={"iterations": 1},
                    headers={
                        "Authorization": "Bearer rate-test-token",
                        "X-Forwarded-For": f"198.51.100.{idx + 1}",
                    },
                )
                self.assertEqual(res.status_code, 200)

            # 6th request with a brand-new spoofed X-Forwarded-For must still be blocked
            res_blocked = self.client.post(
                "/run",
                json={"iterations": 1},
                headers={
                    "Authorization": "Bearer rate-test-token",
                    "X-Forwarded-For": "203.0.113.99",
                },
            )
            self.assertEqual(res_blocked.status_code, 429)

    def test_hosted_proxy_uses_rightmost_hop_and_rejects_malformed_ips(self):
        req_spoofed = MagicMock()
        req_spoofed.client = MagicMock(host="10.0.0.2")
        req_spoofed.headers = {"x-forwarded-for": "9.9.9.9, 198.51.100.42"}

        req_malformed = MagicMock()
        req_malformed.client = MagicMock(host="10.0.0.2")
        req_malformed.headers = {"x-forwarded-for": "9.9.9.9, not-an-ip"}

        with (
            patch("engine.security.is_hosted_environment", return_value=True),
            patch("models.get_env_variable", return_value=None),
        ):
            self.assertEqual(security.get_client_identifier(req_spoofed), "198.51.100.42")
            self.assertEqual(security.get_client_identifier(req_malformed), "10.0.0.2")


class TestDemoModeIndependence(unittest.TestCase):
    """Static verification that Demo Mode requires no backend/auth and clears/avoids tokens."""

    def test_frontend_client_defaults_to_demo_and_clears_invalid_tokens(self):
        client_path = os.path.join(REPO_ROOT, "dashboard", "src", "api", "client.js")
        app_path = os.path.join(REPO_ROOT, "dashboard", "src", "App.jsx")
        with open(client_path, "r", encoding="utf-8") as f:
            source = f.read()
        with open(app_path, "r", encoding="utf-8") as f:
            app_source = f.read()

        self.assertIn("let currentMode = 'demo';", source)
        self.assertIn("requiresAuth: true", source)
        self.assertIn("notifyAuthInvalidated()", source)
        self.assertIn("api.clearAdminToken();", app_source)
        self.assertIn("api.onAuthInvalidated(", app_source)
        self.assertNotIn("localStorage", source)
        self.assertNotIn("sessionStorage", source)
        self.assertNotIn("AUTOTUNE_ADMIN_TOKEN", source)

    def test_demo_fixtures_exist_offline(self):
        demo_dir = os.path.join(REPO_ROOT, "dashboard", "src", "demo")
        expected_files = (
            "index.js",
            "health.json",
            "overview.json",
            "experiments.json",
            "iterations.json",
            "bestConfig.json",
            "adapters.json",
            "adapterDetails.json",
            "questionEvaluations.json",
            "promotionEval.json",
        )
        for fname in expected_files:
            fpath = os.path.join(demo_dir, fname)
            self.assertTrue(os.path.exists(fpath), f"Missing demo fixture file: {fpath}")
            with open(fpath, "r", encoding="utf-8") as f:
                content = f.read()
            self.assertNotIn("AUTOTUNE_ADMIN_TOKEN", content)


if __name__ == "__main__":
    unittest.main()
