"""Offline public-catalog replays. No browser or third-party playback required."""
import json
import os
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import Mock, patch

import animesalt as salt
import server
from offline_tests import setUpModule


def markup(slug, title, year, seasons, latest):
    kind = "series" if seasons else "movies"
    body = f'<link rel="canonical" href="{salt.BASE}/{kind}/{slug}/"><h1>{title}</h1><div>{year}</div>'
    for season, start, end, count in seasons:
        body += f'<a class="season-btn" data-season="{season}">Season {season} • {start}-{end} ({count})</a>'
    return body + f'<a href="{salt.BASE}/episode/{slug}-{latest}/">Latest</a>'


class CatalogTests(unittest.TestCase):
    def setUp(self):
        fixture = json.loads((Path(__file__).parent / "fixtures/animesalt-catalog-v1.json").read_text())
        self.media, self.page = fixture["media"], fixture["provider"]
        self.now = 1800000000
        self.seed = server.load_mapping_index()
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.directory = Path(folder.name)
        self.fetch = Mock(side_effect=self.serve)
        self.catalog = self.open()
        self.results = [self.media]
        self.slug = "test-fixture"
        self.requests = []
        for ctx in (patch.object(server, "salt_catalog", return_value=self.catalog),
                    patch.dict(os.environ, ANIMESALT_AUTHORIZED_EMBEDS="")):
            ctx.start()
            self.addCleanup(ctx.stop)

    def open(self):
        return salt.Catalog(self.seed, server.normalize_mapping_index, self.directory,
                            self.fetch, lambda: self.now)

    def serve(self, url, query=None):
        self.requests.append(url)
        if url == salt.ANILIST:
            if "id" in query["variables"]:
                return json.dumps({"data": {"Media": self.media}})
            return json.dumps({"data": {"Page": {"pageInfo": {"hasNextPage": False}, "media": self.results}}})
        if url == salt.SITEMAP:
            return ('<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">' +
                    ''.join(f'<sitemap><loc>{salt.BASE}/{k}-sitemap1.xml</loc></sitemap>'
                            for k in ("series", "movies")) + '</sitemapindex>')
        if salt.MAP.fullmatch(url):
            kind = salt.MAP.fullmatch(url)[1]
            path = salt.BASE + "/" + kind + "/"
            return f'<urlset><url><loc>{path}</loc></url><url><loc>{path}{self.slug}/</loc></url></urlset>'
        self.assertTrue(salt.PAGE.fullmatch(url), url)
        return markup(**self.page)

    def sync(self):
        self.catalog.refresh(pause=lambda _: None)

    def resolve(self, episode=1, **fields):
        return server.resolve_animesalt_episode(204389, episode, **fields)

    def debut(self, movie=False):
        self.media.update(title={"english": "Test Fixture", "romaji": "Test Fixture"}, format="MOVIE" if movie else "TV",
                          episodes=1 if movie else 12, relations={"edges": []})
        self.page.update(title="Test Fixture", slug=self.slug, year=2026,
                         seasons=[] if movie else [[1, 1, 12, 12]], latest="1x12")
        self.sync()

    def test_observed_sequel_range_is_not_playback(self):
        for ep in (1, 9):
            status, data = self.resolve(ep)
            self.assertEqual((status, data["errorCode"]), (404, "EMBED_NOT_AUTHORIZED"))
            self.assertEqual((data["mapping"]["season"], data["mapping"]["mappedEpisode"]), (2, ep))
            self.assertNotIn("embedUrl", data)
        for ep in (10, 12, 13):
            self.assertEqual(self.resolve(ep)[1]["errorCode"], "MISSING_EPISODE_MAPPING")
        self.assertEqual(self.fetch.call_count, 2)

    def test_debut_and_movie(self):
        for movie in [False, True]:
            with self.subTest(movie=movie):
                self.now += salt.TTL
                self.debut(movie)
                data = self.resolve()[1]
                self.assertEqual(data["mapping"]["isMovie"], movie)
                self.assertEqual(data["mapping"]["saltId"], self.slug)
                self.assertEqual(self.resolve(2)[1].get("errorCode"),
                                 "MISSING_EPISODE_MAPPING" if movie else "EMBED_NOT_AUTHORIZED")

    def test_seed_and_overlapping_offsets_never_replaced(self):
        original = salt.digest(self.seed)
        self.catalog.lookup(204389)
        self.assertIs(self.catalog.lookup(180523), self.seed)
        self.assertEqual(salt.digest(self.seed), original)
        self.assertEqual(server.pick_animesalt_mapping(self.seed, 104578, 1)[0]["mappedEpisode"], 13)
        self.assertEqual(self.catalog.diagnostics()["discoveredIds"], 1)

    def test_real_destination_collision(self):
        self.debut()
        self.page["slug"] = self.slug = "a-wild-last-boss-appeared"
        self.page["title"] = self.media["title"]["english"] = "A Wild Last Boss Appeared!"
        self.sync()
        self.assertEqual(self.resolve()[1]["errorCode"], "CONFLICTING_MAPPING")
        self.assertFalse(self.catalog.records)
        self.assertEqual(self.catalog.lookup(180523)["by_id"]["180523"][0]["season"], 1)

    def test_sitemap_failure_keeps_last_good_snapshot(self):
        self.sync()
        old = self.catalog.snapshot
        self.fetch.side_effect = lambda *args: '<sitemapindex/>'
        with self.assertRaises(ValueError):
            self.sync()
        self.assertEqual(self.open().snapshot, old)
        self.fetch.side_effect = self.serve
        self.slug = "changed"
        with patch("os.replace", side_effect=OSError), self.assertRaises(OSError):
            self.sync()
        self.assertEqual(self.catalog.snapshot, old)
        self.assertEqual(self.open().snapshot, old)

    def test_cache_invalidation(self):
        self.debut()
        self.resolve()
        self.fetch.reset_mock()
        self.assertIn("204389", self.open().lookup(204389)["by_id"])
        self.fetch.assert_not_called()
        self.now += salt.TTL
        self.assertEqual(self.catalog.diagnostics()["staleIds"], 1)
        self.resolve()
        self.assertEqual(self.fetch.call_count, 3)
        self.slug = "replacement"
        self.sync()
        self.assertEqual(self.resolve()[1]["errorCode"], "MISSING_MAPPING")

    def test_failure_and_stale_catalog(self):
        self.debut()
        self.now += salt.DAY
        self.assertEqual(self.resolve()[1]["errorCode"], "STALE_CATALOG")
        self.fetch.side_effect = TimeoutError
        self.assertEqual(self.resolve()[0], 504)

    def test_no_speculative_season_or_part(self):
        for changes in [dict(type="MANGA"), dict(id=204390), dict(episodes=False),
                        dict(status="NOT_YET_RELEASED"), dict(format="MOVIE"),
                        dict(title={"english": "Test Fixture Part 2"}), dict(relations={"edges": []})]:
            with self.subTest(changes=changes), patch.dict(self.media, changes):
                self.now += 301
                self.assertNotIn("mapping", self.resolve()[1])

    def test_provider_disagreement(self):
        for changes in [dict(title="Another Series"), dict(year=2015), dict(slug="somewhere-else"),
                        dict(latest="1x9"), dict(seasons=[[2, 13, 21, 9]]),
                        dict(seasons=[[1, 1, 12, 12], [2, 1, 13, 13]])]:
            with self.subTest(changes=changes), patch.dict(self.page, changes):
                self.now += 301
                self.assertNotIn("mapping", self.resolve()[1])

    def test_ambiguous_debut_and_negative_cache(self):
        self.debut()
        self.results.append(dict(self.media, id=9999))
        self.assertEqual(self.resolve()[1]["errorCode"], "CONFLICTING_MAPPING")
        self.results.pop()
        self.fetch.reset_mock()
        self.assertEqual(self.resolve()[0], 409)
        self.fetch.assert_not_called()
        self.now += 301
        self.assertIn("mapping", self.resolve()[1])

    def test_caller_cannot_override_evidence(self):
        for fields in [dict(title="Another show"), dict(year=2025), dict(anime_format="MOVIE")]:
            self.assertEqual(self.resolve(**fields)[1]["errorCode"], "MISMATCHED_IDENTITY")

    def test_explicit_grant_exact_binding_revocation_and_expiry(self):
        entry = dict(mapping=self.resolve()[1]["mapping"], expires=2000000000, source="authorized fixture",
                     embedUrl="https://ravok.buzz/video/fixture")
        path = self.directory / "grants.json"
        with patch.dict(os.environ, ANIMESALT_AUTHORIZED_EMBEDS=str(path)), patch("server.time.time", return_value=1800000000):
            for entries, expected in [([entry], 200), ([], 404), ([entry, entry], 409),
                                      ([dict(entry, expires=1)], 404),
                                      ([dict(entry, embedUrl="https://example.invalid/fixture")], 503)]:
                path.write_text(json.dumps(dict(version=1, entries=entries)))
                status, data = self.resolve()
                self.assertEqual(status, expected)
                if status == 200:
                    self.assertTrue(data["noStore"])
                    self.assertEqual(self.resolve(2)[0], 404)
                else:
                    self.assertNotIn("embedUrl", data)

    def test_concurrent_misses_are_coalesced(self):
        with ThreadPoolExecutor(4) as pool:
            responses = list(pool.map(self.resolve, [1, 2, 3, 4]))
        self.assertTrue(all(data["errorCode"] == "EMBED_NOT_AUTHORIZED" for _, data in responses))
        self.assertEqual(self.fetch.call_count, 2)

    def test_no_redirect_or_injected_destinations(self):
        for url in ["https://fake.invalid/series/test/", salt.BASE + "/episode/test-1x1/",
                    salt.BASE + "/series/../../", salt.BASE + "/wp-admin/"]:
            with self.assertRaises(ValueError):
                salt.PublicMetadata()(url)

    def test_new_season_can_follow_a_verified_debut(self):
        self.debut()
        self.resolve()
        original_expiry = self.catalog.records["204389"]["expires"]
        self.now += 60
        self.media.update(id=555123, title=dict(english="Test Fixture Season 2"),
                          relations=dict(edges=[dict(relationType="PREQUEL", node=dict(type="ANIME", id=204389))]))
        self.page.update(seasons=[[1, 1, 12, 12], [2, 1, 3, 3]], latest="2x3")
        result = self.catalog.lookup(555123)
        self.assertEqual(result["evidence"]["555123"]["expires"], original_expiry)
        self.assertEqual(result["by_id"]["555123"][0]["endEpisode"], 3)
        self.now = original_expiry
        self.assertEqual(self.open().diagnostics()["staleIds"], 2)

    def test_conflicting_discoveries_quarantine_both(self):
        self.debut()
        self.resolve()
        self.media["id"] = 555123
        with self.assertRaises(salt.Failure) as conflict:
            self.catalog.lookup(555123)
        self.assertEqual(conflict.exception.code, "CONFLICTING_MAPPING")
        self.assertEqual(self.resolve()[1]["errorCode"], "CONFLICTING_MAPPING")
        self.assertEqual(self.open().diagnostics()["discoveredIds"], 0)

    def test_corrupt_evidence_cannot_be_reused(self):
        self.resolve()
        p = self.directory / "verified.json"
        data = json.loads(p.read_text())
        data["payload"]["204389"]["ranges"][0][2] = 12
        p.write_text(json.dumps(data))
        self.assertEqual(self.open().diagnostics()["discoveredIds"], 0)
        self.assertEqual(self.open().lookup(204389)["by_id"]["204389"][0]["endEpisode"], 9)

    def test_rate_limit_prevents_retries_and_is_per_origin(self):
        fetch = salt.PublicMetadata()
        with patch("subprocess.run") as request, patch("time.monotonic", return_value=1) as clock:
            request.return_value.returncode = 0
            request.return_value.stdout = b"HTTP/2 429\r\nRetry-After: 300\r\n\r\n{}"
            for at in (1, 200):
                clock.return_value = at
                with self.assertRaises(salt.Failure) as failure:
                    fetch(salt.SITEMAP)
                self.assertEqual(failure.exception.code, "CATALOG_RATE_LIMITED")
            self.assertEqual(request.call_count, 1)
            request.return_value.stdout = b"HTTP/2 200\r\n\r\n{}"
            self.assertEqual(fetch(salt.ANILIST, {"query": "fixture"}), "{}")
            clock.return_value = 302
            self.assertEqual(fetch(salt.SITEMAP), "{}")

    def test_partial_range_and_release_date(self):
        self.media["nextAiringEpisode"] = {"episode": 5}
        self.assertEqual(self.resolve(5)[1]["errorCode"], "MISSING_EPISODE_MAPPING")
        self.now += salt.TTL
        self.media["startDate"]["year"] = 2100
        self.assertEqual(self.resolve(1)[1]["errorCode"], "UNRELEASED")

    def test_untrusted_sitemap_locations_are_never_followed(self):
        self.fetch.side_effect = lambda *args: (
            '<sitemapindex><sitemap><loc>https://external.invalid/series-sitemap.xml</loc></sitemap></sitemapindex>')
        with self.assertRaises(ValueError):
            self.sync()
        self.assertEqual(self.fetch.call_count, 1)
