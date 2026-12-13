"""Offline regression matrix for the same identity reached through different indexes."""
import hashlib
import json
import unittest
from pathlib import Path
from unittest.mock import patch

import anikoto
import server
from offline_tests import setUpModule



FIXTURE = json.loads((Path(__file__).parent / "fixtures/anikoto-identity-v1.json").read_text())
MEDIA, ANIME, PATHS = FIXTURE["authority"], FIXTURE["provider"], FIXTURE["paths"]


def series(sid, ani, mal, fields, numbers):
    return {"anime": dict(ANIME, id=sid, ani_id=ani, mal_id=mal) | fields,
            "episodes": [dict(number=n, episode_embed_id=100+i,
                              embed_url={"sub": f"https://megaplay.buzz/stream/s-2/{100+i}/sub"})
                         for i, n in enumerate(numbers)]}


class IdentityMatrix(unittest.TestCase):
    def setUp(self):
        self.addCleanup(server.clear_cache)

    def resolve(self, path, *, provider=None, authority=None, numbers=(1, 2), episode="1",
                second=None, reverse=False):
        server.clear_cache()
        a, m = MEDIA["id"], MEDIA["idMal"]
        tag = {"fallback": None, "stale": 991002}.get(path, a)
        rows = [[41, tag, m]]
        library = {41: series(41, tag, m, provider or {}, numbers)}
        if path.startswith("duplicate"):
            rows.append([42, a, m])
            library[42] = series(42, a, m, {"title": "Atlas Recap"} if second is None else second, numbers)
        if reverse:
            rows.reverse()
        media = MEDIA | (authority or {})
        with patch.object(anikoto, "_index", anikoto.build_index(rows)), \
                patch.object(anikoto, "request_mal_identity", return_value=media), \
                patch.object(anikoto, "request_anilist_identity", return_value=media), \
                patch.object(server, "anikoto_get", side_effect=lambda p: library[int(p.split("/")[-1])]) as get:
            status, result = server.resolve_anikoto_episode(
                str(a), episode, "auto", "" if path in ("ani", "duplicate-ani") else str(m))
            self.fetches = get.call_count
        if status == 200:
            self.assertEqual(result["mapping"]["seriesId"], 41)
            self.assertEqual(result["mapping"]["mappedEpisode"], float(episode))
        else:
            self.assertNotIn("embedUrl", result)
        return status, result.get("errorCode")

    def matrix(self, accepted, **kwargs):
        for path in PATHS:
            with self.subTest(path=path, case=kwargs):
                status, code = self.resolve(path, **kwargs)
                if accepted:
                    self.assertEqual((status, code), (200, None))
                else:
                    self.assertIn(status, (404, 409, 502))

    def test_normalized_aliases(self):
        for title in ["Atlas S02", "ATLAS season ２", "Map &amp; Compass Season 2"]:
            self.matrix(True, provider={"title": title})

    def test_format_compatibility(self):
        for media, upstream in [("TV", "ONA"), ("ONA", "TV"), ("TV_SHORT", "TV"),
                                ("SPECIAL", "TV Special")]:
            self.matrix(True, authority={"format": media}, provider={"terms_by_type": {"type": [upstream]}})

    def test_cross_medium_and_edition(self):
        for fmt in ("OVA", "Movie", "Special", "Music"):
            self.matrix(False, provider={"terms_by_type": {"type": [fmt]}})
        for suffix in (" (Recap)", " (Uncensored)", " Director's Cut"):
            self.matrix(False, provider={"title": ANIME["title"] + suffix, "alternative": ANIME["title"]})

    def test_contradictory_fields(self):
        for changes in [dict(title="Unrelated"), dict(title="Atlas Season 3", alternative="Atlas"),
                        dict(title="Atlas"), dict(title="Atlas Season 2 Part 2", native="Atlas"),
                        dict(year=2023), dict(episodes="3"), dict(ani_id=2), dict(mal_id=4), dict(id=9)]:
            self.matrix(False, provider=changes)

    def test_dates(self):
        self.matrix(True, provider={"aired": "Jan 5, 2024 to Jun 2, 2024"})
        for changes in [dict(aired="May 30, 2024 to Jun 2, 2024"),
                        dict(aired="Jan 5, 2024 to Feb 2, 2024"),
                        dict(aired="?", season="winter"), dict(aired="Feb 31, 2024 to ?")]:
            self.matrix(False, provider=changes)

    def test_authoritative_boundary_even_when_list_contains_extra_episode(self):
        self.matrix(False, numbers=(1, 2, 3), episode="3")
        self.matrix(False, authority={"episodes": "2"}, numbers=(1, 2, 3), episode="3")
        self.matrix(True, numbers=("2.00",), episode="2")
        self.matrix(False, numbers=("2.00", 2), episode="2")

    def test_ambiguous_in_either_order(self):
        for reverse in (True, False):
            self.assertEqual(self.resolve("duplicate", second={}, reverse=reverse), (409, "CONFLICTING_MAPPING"))
            self.assertEqual(self.resolve("duplicate", reverse=reverse)[0], 200)
            self.assertEqual(self.fetches, 2)

    def test_malformed_provider(self):
        for fields in [dict(episodes=True), dict(episodes="many"), dict(ani_id=False),
                       dict(title=123), dict(terms_by_type={"type": "TV"}), dict(year="20XX")]:
            self.matrix(False, provider=fields)

    def test_malformed_authority(self):
        for fields in [dict(type="MANGA"), dict(episodes=False), dict(episodes="2.5"),
                       dict(id=True), dict(synonyms="Atlas"), dict(startDate={"year": 2024, "month": 13}),
                       dict(title=[]), dict(format="NOVEL")]:
            self.matrix(False, authority=fields)

    def test_saved_replays(self):
        self.assertEqual(FIXTURE["schemaVersion"], 1)
        for case in FIXTURE["replays"]:
            self.assertEqual(len(case["baseline"]), len(PATHS))
            self.matrix(case["accept"], **case["input"])

    def test_provider_count_still_bounds_an_unfinished_release(self):
        self.matrix(False, authority={"episodes": None}, numbers=(3,), episode="3")
        self.matrix(True, authority={"episodes": None}, provider={"episodes": ""}, numbers=(2,), episode="2")

    def test_inconclusive_second_candidate_cannot_break_a_tie(self):
        for reverse in (False, True):
            result = self.resolve("duplicate", second={"year": None, "aired": "?"}, reverse=reverse)
            self.assertEqual(result, (409, "CONFLICTING_MAPPING"))

    def test_direct_sparse_fields_and_stronger_fallback_requirement(self):
        missing = dict(title="", year=None, season="", aired="?", terms_by_type={})
        for path in PATHS:
            status, _ = self.resolve(path, provider=missing)
            self.assertEqual(status, 200 if path in ("ani", "pair") else 409, path)
        self.matrix(False, provider=missing | {"episodes": "4"})

    def test_alias_does_not_hide_conflicting_sequel_or_part(self):
        for title in ("Other Season 2", "Atlas 3rd Season", "Atlas S2 Cour 2", "Atlas S2 (OVA)"):
            self.matrix(False, provider={"title": title, "alternative": "Atlas"})
        self.matrix(True, authority={"title": {"english": "Atlas Season 2 Part 2"}},
                    provider={"title": "Atlas S02 2nd Part"})

    def test_verified_premiere_outweighs_rounded_quarter(self):
        self.matrix(True, provider={"aired": "2024-04-06", "season": "winter"})
        self.matrix(False, provider={"aired": "2024-04-06", "year": 2025})

    def test_no_candidate_io_for_out_of_range_episode(self):
        for path in PATHS:
            self.assertNotEqual(self.resolve(path, episode="3")[0], 200)
            self.assertEqual(self.fetches, 0)

    def test_invalid_ids_and_episodes(self):
        for ani, mal, ep in [(True, 2, 1), (1, False, 1), ("01", "", 1), ("", "", 1),
                             (1, 0, 1), (1, " 2 ", 1), (1, "", True), (1, "", "1e4")]:
            with self.subTest(ani=ani, mal=mal, ep=ep):
                self.assertEqual(server.resolve_anikoto_episode(ani, ep, "auto", mal)[0], 400)


class EvidenceTests(unittest.TestCase):
    def setUp(self):
        server.clear_cache()
        self.addCleanup(server.clear_cache)

    def test_snapshot_provenance_and_partition(self):
        audit = json.loads(anikoto.SEED.with_name("anikoto-mal-audit.json").read_text())
        raw = anikoto.SEED.read_bytes()
        snapshot = json.loads(raw)
        self.assertEqual(audit["schemaVersion"], 1)
        self.assertEqual(hashlib.sha256(raw).hexdigest(), audit["catalogSha256"])
        self.assertEqual(snapshot["updated"], audit["catalogUpdated"])
        catalog = {s: (a, m) for s, a, m in snapshot["rows"]}
        self.assertEqual((len(snapshot["rows"]), len(catalog)), (9949, 9949))
        for sid, (ani, mal, verified) in audit["recovered"].items():
            self.assertEqual(catalog[int(sid)], (ani, mal))
            self.assertNotEqual(ani, verified)
        for rule in anikoto.PLACEMENTS.values():
            self.assertEqual(catalog[rule.series], (rule.upstream_ani, rule.upstream_mal))
        groups = audit["unresolvedSeries"]
        self.assertEqual(audit["unresolvedCounts"], {k: len(v) for k, v in groups.items()})
        classes = audit["unresolvedEvidenceClasses"]
        self.assertCountEqual([group for keys in classes.values() for group in keys], list(groups))
        unresolved = [sid for ids in groups.values() for sid in ids]
        self.assertEqual(len(unresolved), len(set(unresolved)))
        self.assertTrue(set(unresolved) <= catalog.keys())
        self.assertFalse(set(unresolved).intersection(map(int, audit["recovered"])))
        self.assertEqual(len(unresolved) + audit["corroboratedAfter"], len(catalog))
        self.assertEqual(audit["corroboratedBefore"] + len(audit["recovered"]), audit["corroboratedAfter"])

    def test_negative_expires_and_timeouts_are_not_cached(self):
        with patch("server.time.monotonic", return_value=0) as clock, \
                patch.object(anikoto, "request_mal_identity", side_effect=[None, TimeoutError, MEDIA]) as fetch:
            for at in (0, 30):
                clock.return_value = at
                with self.assertRaises(server.identity.Rejected):
                    server._anikoto_identity(991001, 881001, reverse=True)
            self.assertEqual(fetch.call_count, 1)
            clock.return_value = 61
            with self.assertRaises(TimeoutError):
                server._anikoto_identity(991001, 881001, reverse=True)
            self.assertEqual(server._anikoto_identity(991001, 881001, reverse=True).episodes, 2)
            self.assertEqual(fetch.call_count, 3)

    def test_cached_positive_is_revalidated_after_expiry(self):
        with patch("server.time.monotonic", return_value=0) as clock, \
                patch.object(anikoto, "request_mal_identity", side_effect=[MEDIA, MEDIA | {"id": 991002}]) as fetch:
            for _ in range(2):
                self.assertEqual(server._anikoto_identity(991001, 881001, reverse=True).ani, 991001)
            clock.return_value = server.CACHE_TTL_SECONDS
            with self.assertRaises(server.identity.Rejected):
                server._anikoto_identity(991001, 881001, reverse=True)
            self.assertEqual(fetch.call_count, 2)

    def test_raw_tags_rechecked_for_duplicate_without_refetch(self):
        a, m = 991001, 881001
        rows = [[41, a, m], [42, a, None]]
        library = {41: series(41, a, m, {"mal_id": 881002}, [1]),
                   42: series(42, a, None, {"title": "Atlas Recap"}, [1])}
        with patch.object(anikoto, "_index", anikoto.build_index(rows)), \
                patch.object(anikoto, "request_anilist_identity", return_value=MEDIA), \
                patch.object(server, "anikoto_get", side_effect=lambda p: library[int(p.split("/")[-1])]):
            self.assertEqual(server.resolve_anikoto_episode(str(a), "1", "auto", str(m))[0], 409)

    def test_reviewed_shift_checks_local_boundary_before_mapping(self):
        authority = MEDIA | dict(id=104578, idMal=38524, episodes=10)
        data = series(1585, 99147, 35760, dict(title="Attack on Titan Season 3", episodes=22), range(1, 23))
        with patch.object(anikoto, "request_anilist_identity", return_value=authority), \
                patch.object(server, "anikoto_get", return_value=data):
            status, result = server.resolve_anikoto_episode("104578", "10", "auto", "38524")
            self.assertEqual(status, 200)
            self.assertEqual(result["mapping"]["mappedEpisode"], 22)
            server.clear_cache()
            authority["episodes"] = 9
            self.assertEqual(server.resolve_anikoto_episode("104578", "10", "auto", "38524")[0], 404)

    def test_offline_guard(self):
        import socket
        import subprocess
        with self.assertRaisesRegex(AssertionError, "Unexpected offline I/O"):
            subprocess.run(["curl", "--version"])
        with self.assertRaisesRegex(AssertionError, "Unexpected offline I/O"):
            socket.getaddrinfo("localhost", 80)

    def test_omitted_mal_rechecks_displaced_tag_against_unique_reverse_link(self):
        index = anikoto.build_index([[41, 991001, 881002], [42, None, 881001]])
        data = series(42, None, 881001, {}, [1])
        for reverse, expected in [(None, 409), (MEDIA | {"episodes": 3}, 409), (MEDIA, 200)]:
            server.clear_cache()
            with patch.object(anikoto, "_index", index), \
                    patch.object(anikoto, "request_anilist_identity", return_value=MEDIA), \
                    patch.object(anikoto, "request_mal_identity", return_value=reverse) as check, \
                    patch.object(server, "anikoto_get", return_value=data) as fetch:
                status, result = server.resolve_anikoto_episode("991001", "1", "auto")
                self.assertEqual(status, expected)
                check.assert_called_once_with(881001)
                if expected == 200:
                    self.assertEqual(result["mapping"]["seriesId"], 42)
                    fetch.assert_called_once_with("/series/42")
                else:
                    fetch.assert_not_called()

    def test_request_pins_index_during_publication(self):
        before = anikoto.build_index([[41, 991001, 881001]])
        after = anikoto.build_index([[42, 991001, 881001]])

        def publish(_):
            anikoto._index = after
            return MEDIA

        with patch.object(anikoto, "_index", before), \
                patch.object(anikoto, "request_anilist_identity", side_effect=publish), \
                patch.object(server, "anikoto_get", side_effect=lambda path: series(
                    int(path.split("/")[-1]), 991001, 881001, {}, [1])):
            for sid in (41, 42):
                status, result = server.resolve_anikoto_episode("991001", "1", "auto")
                self.assertEqual(status, 200)
                self.assertEqual(result["mapping"]["seriesId"], sid)

    def test_malformed_identity_does_not_poison_cache(self):
        with patch.object(anikoto, "request_anilist_identity", side_effect=[MEDIA | {"episodes": True}, MEDIA]):
            with self.assertRaises(ValueError):
                server._anikoto_identity(991001, None)
            self.assertEqual(server._anikoto_identity(991001, None).episodes, 2)

    def test_anilist_query_normalizes_ids_and_respects_metadata_budget(self):
        with patch.object(anikoto, "_metadata_calls", anikoto.deque()), \
                patch.object(anikoto, "_metadata_resume", 0), patch.object(anikoto, "_request_json") as fetch, \
                patch("time.monotonic", return_value=100):
            fetch.return_value = {"data": {"Media": MEDIA | dict(id="991001", idMal="881001")}}
            self.assertEqual(server._anikoto_identity(991001, None).mal, 881001)
            self.assertIn("type: ANIME", fetch.call_args.kwargs["query"]["query"])
            anikoto._metadata_calls.extend([100] * 19)
            with self.assertRaises(anikoto.RateLimited):
                anikoto.request_mal_identity(881001)
            self.assertEqual(fetch.call_count, 1)
