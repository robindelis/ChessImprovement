"""
Tests for hosted AsusRobin backend health, Capacitor Android CORS/origin boundary,
and Direction A + mobile shell frontend contracts.
"""
import os
import unittest
from unittest.mock import patch

import tests.test_setup  # noqa: F401  -- isolates SQLite DB to temp file

from fastapi.testclient import TestClient

from backend.api import app

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
FRONTEND_DIR = os.path.join(REPO_ROOT, "frontend")


class TestHostedHealthAndCors(unittest.TestCase):
    def setUp(self):
        self.client = TestClient(app)

    def test_health_endpoint_returns_expected_telemetry(self):
        res = self.client.get("/api/health")
        self.assertEqual(res.status_code, 200)
        body = res.json()
        self.assertEqual(body["status"], "ok")
        self.assertEqual(body["service"], "chess-repertoire-studio")
        self.assertIn("host", body)
        self.assertIsInstance(body["uptime_seconds"], int)
        self.assertGreaterEqual(body["uptime_seconds"], 0)
        self.assertIsInstance(body["engine_ready"], bool)

    def test_cross_origin_blocked_by_default(self):
        with patch.dict(os.environ, {"CHESS_ALLOWED_ORIGINS": "", "CHESS_ALLOWED_HOSTS": ""}, clear=False):
            res = self.client.get(
                "/api/health",
                headers={
                    "Host": "100.71.130.121:38281",
                    "Origin": "http://localhost",
                    "Sec-Fetch-Site": "cross-site",
                },
            )
            self.assertEqual(res.status_code, 403)

    def test_capacitor_origin_and_asusrobin_host_allowed_when_configured(self):
        env = {
            "CHESS_ALLOWED_ORIGINS": "http://localhost,https://localhost,capacitor://localhost",
            "CHESS_ALLOWED_HOSTS": "100.71.130.121,asusrobin,localhost,127.0.0.1",
            "CHESS_SERVER_LABEL": "asusrobin",
        }
        with patch.dict(os.environ, env, clear=False):
            preflight = self.client.options(
                "/api/settings",
                headers={
                    "Host": "100.71.130.121:38281",
                    "Origin": "http://localhost",
                    "Sec-Fetch-Site": "cross-site",
                    "Access-Control-Request-Method": "POST",
                    "Access-Control-Request-Headers": "content-type",
                },
            )
            self.assertEqual(preflight.status_code, 204)
            self.assertEqual(preflight.headers.get("access-control-allow-origin"), "http://localhost")

            res = self.client.get(
                "/api/health",
                headers={
                    "Host": "100.71.130.121:38281",
                    "Origin": "http://localhost",
                    "Sec-Fetch-Site": "cross-site",
                },
            )
            self.assertEqual(res.status_code, 200)
            self.assertEqual(res.headers.get("access-control-allow-origin"), "http://localhost")
            self.assertEqual(res.headers.get("cross-origin-resource-policy"), "cross-origin")
            self.assertEqual(res.headers.get("vary"), "Origin")
            self.assertEqual(res.json()["host"], "asusrobin")


class TestDirectionAAndMobileContracts(unittest.TestCase):
    def test_index_html_wires_fonts_api_client_status_pill_and_mobile_nav(self):
        with open(os.path.join(FRONTEND_DIR, "index.html"), encoding="utf-8") as fh:
            html = fh.read()
        for needle in (
            "/assets/fonts/fonts.css",
            "/api_client.js",
            'id="backendStatusPill"',
            'id="backendStatusLabel"',
            'id="inputBackendUrl"',
            'id="btnBackendUseAsusRobin"',
            'id="inputBoardTheme"',
            'class="mobile-bottom-nav"',
            'id="mobileBuilderDeckTabs"',
            'id="mobileAnalysisDeckTabs"',
        ):
            self.assertIn(needle, html, f"Missing expected mobile/telemetry hook: {needle}")
        for purged in ('id="navTabPlay"', 'id="viewPlay"', "live_play.js", 'id="mobilePlayLiveDot"'):
            self.assertNotIn(purged, html, f"Purged play hook still present: {purged}")

    def test_mobile_css_locks_viewport_scroll_free(self):
        with open(os.path.join(FRONTEND_DIR, "style.css"), encoding="utf-8") as fh:
            css = fh.read()
        self.assertIn("height: 100dvh;", css)
        self.assertIn("grid-template-columns: repeat(3, 1fr);", css)
        self.assertIn(".mobile-deck-tabs", css)

    def test_self_hosted_fonts_present(self):
        fonts_dir = os.path.join(FRONTEND_DIR, "assets", "fonts")
        self.assertTrue(os.path.isfile(os.path.join(fonts_dir, "fonts.css")))
        for fname in ("space-grotesk-1.woff2", "plus-jakarta-sans-1.woff2", "jetbrains-mono-1.woff2"):
            fpath = os.path.join(fonts_dir, fname)
            self.assertTrue(os.path.isfile(fpath), f"Missing font file {fname}")
            self.assertGreater(os.path.getsize(fpath), 5000, f"Font file {fname} looks empty")


if __name__ == "__main__":
    unittest.main()
