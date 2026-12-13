"""Offline regressions for the common server and reviewed AnimeSalt mapping contract."""
import subprocess
import unittest
from unittest.mock import Mock, patch
import animesalt
import server
from offline_tests import setUpModule


class ProviderHardeningTests(unittest.TestCase):
    def setUp(self):
        server.clear_cache()
        self.addCleanup(server.clear_cache)

    def test_untrusted_embed_destinations(self):
        for url in ('https://ravok.buzz.evil.invalid/video/a', 'https://ravok.xyz/video/a',
                    'https://ravok.buzz@evil.invalid/video/a', 'https://ravok.buzz:444/video/a',
                    'javascript:alert(1)', 'https://ravok.buzz/video/..',
                    'https://ravok.buzz/video/a\\b', 'https://ravok.buzz/video/a#fragment',
                    'https://ravok.buzz/video/a\nother', 'https://ravok.buzz/video/%2f'):
            self.assertIsNone(server.is_authorized_ravok_url(url), url)
        self.assertEqual(server.is_authorized_ravok_url('//ravok.buzz/video/fixture'),
                         'https://ravok.buzz/video/fixture')
        self.assertEqual(server.is_authorized_ravok_url('http://ravok.buzz/video/fixture'),
                         'https://ravok.buzz/video/fixture')

    def test_html_comments_and_spoofed_attributes_not_players(self):
        for html in ('<!-- <iframe src="https://ravok.buzz/video/fake"></iframe> -->',
                     '<script>const x = \'<iframe src="https://ravok.buzz/video/fake">\';</script>',
                     '<iframe data-other-src="https://ravok.buzz/video/fake"></iframe>',
                     '<iframe src="https://ravok.buzz/video/a" src="https://ravok.buzz/video/b"></iframe>'):
            self.assertIsNone(server.extract_ravok_embed_from_html(html))

    def test_ambiguous_declared_iframes_are_not_guessed(self):
        a = '<iframe src="https://ravok.buzz/video/a"></iframe>'
        b = '<iframe src="https://ravok.buzz/video/b"></iframe>'
        self.assertIsNone(server.extract_ravok_embed_from_html(a+b))
        self.assertIsNone(server.extract_ravok_embed_from_html('<div id="opt-0">'+a+b+'</div>'))
        self.assertEqual(server.extract_ravok_embed_from_html(a+a), 'https://ravok.buzz/video/a')
        self.assertEqual(server.extract_ravok_embed_from_html(b+'<div id="opt-0"><div>'+a+'</div></div>'), 'https://ravok.buzz/video/a')

    def test_invalid_salt_requests_never_fetch(self):
        fetch = Mock(side_effect=AssertionError('unexpected fetch'))
        for ani, ep in [(True,1), ('0',1), (154587,True), (154587,1.5), (154587,-1), (154587,0)]:
            status, payload = server.resolve_animesalt_episode(ani, ep, fetcher=fetch)
            self.assertEqual((status,payload['errorCode']), (400,'INVALID_REQUEST'))
        fetch.assert_not_called()

    def test_missing_curl_is_local_configuration_failure(self):
        fetch = Mock(side_effect=FileNotFoundError('curl'))
        status, payload = server.resolve_animesalt_episode(154587, 1, fetcher=fetch)
        self.assertEqual((status,payload['errorCode']), (503,'BACKEND_UNAVAILABLE'))

    def test_short_valid_fixture_and_unambiguous_cache(self):
        fetch = Mock(return_value=(200,'<iframe src="https://ravok.buzz/video/fixture"></iframe>'))
        status, payload = server.resolve_animesalt_episode(154587, 1, fetcher=fetch)
        self.assertEqual(status,200)
        self.assertEqual(payload['embedOrigin'],'https://ravok.buzz')
        self.assertFalse(payload['cached'])
        self.assertTrue(server.resolve_animesalt_episode(154587, 1, fetcher=fetch)[1]['cached'])
        fetch.assert_called_once()

    def test_malformed_evidence_is_rejected_without_crashing(self):
        index = server.load_mapping_index()
        key = '154587'
        for change in ({'episodes':None},{'episodes':True},{'year':True},{'ranges':None},{'slug':None},{'title':7}):
            record = dict(index['evidence'][key], **change)
            self.assertFalse(server.normalize_mapping_index([(key,index['by_id'][key])],{key:record})['by_id'])
        self.assertFalse(server.normalize_mapping_index([(key,index['by_id'][key])],{key:True})['by_id'])

    def test_static_public_allowlist(self):
        public = server.MadMaxRequestHandler.public_path
        for path in ('/', '/index.html', '/app.js', '/providers.js', '/assets/madmax-mark.svg'):
            self.assertTrue(public(path), path)
        for path in ('/.git/config','/server.py','/anikoto-index.json','/fixtures/anikoto-audit-v2.json',
                     '/assets/../server.py','/assets/%2e%2e/server.py','/assets/','/providers.test.js','/test_provider_hardening.py'):
            self.assertFalse(public(path), path)

    def test_animesalt_diagnostics_distinguish_failures_and_sanitize(self):
        cases = [
            ("dns", subprocess.CalledProcessError(6, ["curl"], stderr=b"curl: (6) Could not resolve host: animesalt.cx\n"),
             None, (502, "PROVIDER_UPSTREAM_ERROR"), ("category=dns", "curl_rc=6", "Could not resolve host")),
            ("tls", subprocess.CalledProcessError(60, ["curl"], stderr=b"curl: (60) SSL certificate problem\n"),
             None, (502, "PROVIDER_UPSTREAM_ERROR"), ("category=tls", "curl_rc=60", "SSL certificate problem")),
            ("timeout_rc28", subprocess.CompletedProcess([], 28, b"", b"curl: (28) Operation timed out\n"),
             None, (504, "PROVIDER_TIMEOUT"), ("category=timeout", "curl_rc=28", "Operation timed out")),
            ("timeout_expired", subprocess.TimeoutExpired(["curl"], 9, stderr=b"timed out\r\n"),
             None, (504, "PROVIDER_TIMEOUT"), ("category=timeout", "err=TimeoutExpired")),
            ("missing_curl", FileNotFoundError("No such file"),
             None, (503, "BACKEND_UNAVAILABLE"), ("category=missing_dependency", "dep=curl")),
            ("http_403_cloudflare",
             subprocess.CompletedProcess(
                 [], 0,
                 b"HTTP/2 403\r\nserver: cloudflare\r\ncf-mitigated: challenge\r\ncf-ray: 12345abc-BOM\r\n"
                 b"set-cookie: secret=nope\r\nlocation: https://animesalt.cx/blocked?token=secret#frag\r\n\r\n"
                 b"<html>SECRET_HTML_BODY</html>",
                 b""),
             None, (502, "PROVIDER_UPSTREAM_ERROR"),
             ("category=http_status", "http_status=403", "curl_rc=0", "server=cloudflare",
              "cf_mitigated=challenge", "cf_ray=12345abc-BOM", "location=https://animesalt.cx/blocked")),
        ]
        for label, outcome, _, expected_resp, expected_tokens in cases:
            with self.subTest(label=label):
                server.clear_cache()
                with patch("subprocess.run", side_effect=outcome if isinstance(outcome, BaseException) else None,
                           return_value=None if isinstance(outcome, BaseException) else outcome):
                    with self.assertLogs("madmax.animesalt", level="WARNING") as logs:
                        status, payload = server.resolve_animesalt_episode(154587, 1)
                self.assertEqual((status, payload["errorCode"]), expected_resp)
                joined = "\n".join(logs.output)
                self.assertEqual(len(logs.output), 1)
                for token in expected_tokens:
                    self.assertIn(token, joined)
                for forbidden in ("SECRET_HTML_BODY", "set-cookie", "secret=nope", "token=secret", "#frag", "b'", "b\""):
                    self.assertNotIn(forbidden, joined)

    def test_animesalt_catalog_diagnostics_distinguish_http_and_curl_errors(self):
        meta = animesalt.PublicMetadata()
        with patch("subprocess.run", side_effect=subprocess.CalledProcessError(35, ["curl"], stderr=b"TLS handshake failed\n")):
            with self.assertLogs("madmax.animesalt", level="WARNING") as logs:
                with self.assertRaises(subprocess.CalledProcessError):
                    meta(animesalt.SITEMAP)
        self.assertIn("stage=catalog", logs.output[0])
        self.assertIn("category=tls", logs.output[0])
        self.assertIn("curl_rc=35", logs.output[0])
        self.assertIn("stderr=TLS handshake failed", logs.output[0])
        self.assertNotIn("stderr=b'", logs.output[0])
