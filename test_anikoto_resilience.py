"""Regressions for the AGY acceptance audit; synthetic authority is not live evidence."""
import json
import unittest
from pathlib import Path
from unittest.mock import patch

import anikoto
import anikoto_identity as policy
import server
import test_anikoto_identity as historical
from offline_tests import setUpModule

FIXTURE = json.loads((Path(__file__).parent / "fixtures/anikoto-audit-v2.json").read_text())


class ResilienceTests(unittest.TestCase):
    def setUp(self):
        server.clear_cache()
        self.addCleanup(server.clear_cache)
        self.matrix = historical.IdentityMatrix()

    def across_paths(self, expected, **kwargs):
        for path in historical.PATHS:
            with self.subTest(path=path, case=kwargs):
                status, code = self.matrix.resolve(path, **kwargs)
                if expected:
                    self.assertEqual((status, code), (200, None))
                else:
                    self.assertEqual(status, 409)

    def test_reported_partial_dates_preserve_precision(self):
        for row in FIXTURE["reportedDateFields"]:
            with self.subTest(series=row["series"]):
                if "season" in row:
                    self.assertIsNone(policy._season(row["season"]))
                if "aired" in row:
                    start, end = policy._aired(row["aired"])
                    self.assertEqual([start.year, start.month, start.day], row["start"])
                    self.assertIsNone(end)
                    if row["start"][2] is None:
                        self.assertIsNone(start.exact)

    def test_reported_shapes_across_all_six_paths(self):
        for row in FIXTURE["reportedDateFields"]:
            # Replay the exact reported fields with synthetic compatible dates
            # in other fields. This is not a claim of actual series playback.
            year, month, day = row.get("start", [2026, 7, 18])
            month, day = month or 7, day or 18
            season = policy._SEASONS[(month - 1) // 3]
            authority = {"startDate": {"year": year, "month": month, "day": day}, "season": season}
            provider = {"year": year, "season": season, "aired": f"{year}-{month:02d}-{day:02d}"}
            provider.update({k: row[k] for k in ("season", "aired") if k in row})
            self.across_paths(True, authority=authority, provider=provider)

    def test_unknown_seasons_and_dates(self):
        for missing in (None, "", "?", "unknown", "Not Available", "n/a"):
            self.across_paths(True, provider={"season": missing, "aired": missing})
        for path in historical.PATHS:
            status, _ = self.matrix.resolve(path, provider={"year": None, "season": "unknown", "aired": "?"})
            self.assertEqual(status, 200 if path in ("ani", "pair") else 409)

    def test_partial_authority_and_provider_dates_agree_without_invented_day(self):
        self.across_paths(True, authority={"startDate": {"year": 2024, "month": 4}},
                          provider={"aired": "April 2024"})
        self.across_paths(True, authority={"startDate": {"year": 2024}},
                          provider={"aired": "2024"})
        self.across_paths(False, provider={"aired": "2024-05"})
        self.across_paths(False, provider={"aired": "2023"})
        self.across_paths(False, provider={"aired": "2024", "season": "winter"})
        self.across_paths(False, authority={"startDate": {"month": 4}}, provider={"aired": "2024-05"})

    def test_invalid_dates_are_controlled_rejections(self):
        for value in ("2024-00", "2024-13", "2024-04-00", "2024-02-30", "2024-04-06 to 2023-01-01",
                      "2024-04-06 to nonsense", "not a date", True, "0000", "2024-00-01"):
            self.across_paths(False, provider={"aired": value})
        self.across_paths(False, provider={"season": "springish"})

    def test_sentinel_does_not_mask_a_conflicting_start(self):
        self.across_paths(True, provider={"aired": "Apr 6, 2024 to Nov 30, 1899"})
        self.across_paths(False, provider={"aired": "May 6, 2024 to Nov 30, 1899"})

    def test_duplicate_bad_date_isolated_without_guessing(self):
        for order in (True, False):
            # A sibling with an independently contradictory title is eliminated
            # even when its date is malformed. A potentially matching sibling
            # with malformed metadata remains unresolved, never silently skipped.
            self.assertEqual(self.matrix.resolve("duplicate", second={"title": "Atlas Recap", "aired": "bad"},
                                                 reverse=order), (200, None))
            self.assertEqual(self.matrix.resolve("duplicate", second={"aired": "bad"}, reverse=order),
                             (409, "CONFLICTING_MAPPING"))
            self.assertEqual(self.matrix.fetches, 2)

    def test_numbered_synonym_corroborates_its_own_title(self):
        authority = {"title": {"romaji": "Atlas II"}, "synonyms": ["Atlas Season 2"]}
        self.across_paths(True, authority=authority, provider={"title": "Atlas 2nd Season"})
        self.across_paths(False, authority=authority, provider={"title": "Atlas Season 3", "alternative": "Atlas II"})
        self.across_paths(False, authority=authority, provider={"title": "Unrelated Season 2", "alternative": "Atlas II"})
        self.across_paths(False, authority=authority, provider={"title": "Atlas S2 Part 2"})
        self.across_paths(False, authority=authority, provider={"title": "Atlas S2 (Uncensored)"})

    def test_conflicting_synonyms_not_used_as_authority(self):
        authority = {"title": {"romaji": "Atlas II"}, "synonyms": ["Atlas Season 2", "Atlas Season 3"]}
        self.across_paths(False, authority=authority, provider={"title": "Atlas Season 2"})
        self.across_paths(False, authority=authority, provider={"title": "Atlas Season 3"})
        authority = {"title": {"romaji": "Atlas Season 2"}, "synonyms": ["Atlas Season 3"]}
        self.across_paths(False, authority=authority, provider={"title": "Atlas Season 3"})
        self.across_paths(True, authority=authority, provider={"title": "Atlas Season 2"})

    def test_marker_sets_from_different_aliases_are_not_combined(self):
        authority = {"title": {"romaji": "Atlas II"}, "synonyms": ["Atlas Season 2", "Atlas Part 2"]}
        self.across_paths(False, authority=authority, provider={"title": "Atlas S2", "alternative": "Atlas Part 2"})

    def test_shared_mal_direct_pairs_and_omitted_mal_parity(self):
        catalog = json.loads(anikoto.SEED.read_text())["rows"]
        for sid, ani, mal in FIXTURE["sharedMalDirectRows"]:
            self.assertIn([sid, ani, mal], catalog)
            # 6989 alias wording is from the audit; dates/count are synthetic.
            title = "Battle Through the Heavens 5th Season" if sid == 6989 else "Atlas Season 2"
            authority = historical.MEDIA | {"id": ani, "idMal": mal, "title": {"romaji": "Dou Po Cangqiong: Nian Fan" if sid == 6989 else "Atlas II"}, "synonyms": [title]}
            data = historical.series(sid, ani, mal, {"title": title}, [1, 2])
            with self.subTest(series=sid), patch.object(anikoto, "_index", anikoto.build_index(catalog)), \
                    patch.object(anikoto, "request_anilist_identity", return_value=authority) as by_ani, \
                    patch.object(anikoto, "request_mal_identity", return_value=None) as by_mal, \
                    patch.object(server, "anikoto_get", return_value=data):
                server.clear_cache()
                for supplied in (mal, ""):
                    status, result = server.resolve_anikoto_episode(ani, 1, "auto", supplied)
                    self.assertEqual(status, 200, result)
                    self.assertEqual(result["mapping"]["seriesId"], sid)
                by_ani.assert_called_once_with(ani)
                by_mal.assert_not_called()

    def test_other_direct_edition_sharing_mal_never_displaces_requested_ani(self):
        ani, mal = historical.MEDIA["id"], historical.MEDIA["idMal"]
        index = anikoto.build_index([[41, ani, mal], [42, ani + 1, mal]])
        data = historical.series(41, ani, mal, {}, [1])
        with patch.object(anikoto, "_index", index), \
                patch.object(anikoto, "request_anilist_identity", return_value=historical.MEDIA), \
                patch.object(anikoto, "request_mal_identity", side_effect=AssertionError("unneeded reverse lookup")), \
                patch.object(server, "anikoto_get", return_value=data) as fetch:
            self.assertEqual(server.resolve_anikoto_episode(ani, 1, "auto", mal)[0], 200)
            self.assertEqual(server.resolve_anikoto_episode(ani, 2, "auto", mal)[0], 404)
            self.assertTrue(all(call.args == ("/series/41",) for call in fetch.call_args_list))

    def test_unverified_untagged_sibling_cannot_supply_missing_episode(self):
        ani, mal = historical.MEDIA["id"], historical.MEDIA["idMal"]
        index = anikoto.build_index([[41, ani, mal], [42, None, mal]])
        data = historical.series(41, ani, mal, {}, [1])
        with patch.object(anikoto, "_index", index), \
                patch.object(anikoto, "request_anilist_identity", return_value=historical.MEDIA), \
                patch.object(anikoto, "request_mal_identity", return_value=None) as by_mal, \
                patch.object(server, "anikoto_get", return_value=data) as fetch:
            self.assertEqual(server.resolve_anikoto_episode(ani, 1, "auto", mal)[0], 200)
            self.assertEqual(server.resolve_anikoto_episode(ani, 2, "auto", mal)[0], 404)
            by_mal.assert_called_once_with(mal)
            self.assertTrue(all(call.args == ("/series/41",) for call in fetch.call_args_list))

    def test_pure_fallback_still_requires_unique_reverse_link(self):
        ani, mal = historical.MEDIA["id"], historical.MEDIA["idMal"]
        for row in ([41, None, mal], [41, ani + 1, mal]):
            server.clear_cache()
            with patch.object(anikoto, "_index", anikoto.build_index([row])), \
                    patch.object(anikoto, "request_mal_identity", return_value=None) as reverse, \
                    patch.object(server, "anikoto_get") as fetch:
                self.assertEqual(server.resolve_anikoto_episode(ani, 1, "auto", mal)[0], 409)
                reverse.assert_called_once_with(mal)
                fetch.assert_not_called()

    def test_direct_pair_conflicting_mal_rejected_by_ani(self):
        ani, mal = historical.MEDIA["id"], historical.MEDIA["idMal"]
        with patch.object(anikoto, "_index", anikoto.build_index([[41, ani, mal]])), \
                patch.object(anikoto, "request_anilist_identity", return_value=historical.MEDIA | {"idMal": mal + 1}), \
                patch.object(anikoto, "request_mal_identity") as reverse, \
                patch.object(server, "anikoto_get") as fetch:
            self.assertEqual(server.resolve_anikoto_episode(ani, 1, "auto", mal)[0], 409)
            reverse.assert_not_called()
            fetch.assert_not_called()

    def test_8980_reported_fields_with_synthetic_corroborating_metadata(self):
        row = FIXTURE["previouslyWorkingRow"]
        sid, ani, mal = row["series"], row["ani"], row["mal"]
        self.assertIn([sid, ani, mal], json.loads(anikoto.SEED.read_text())["rows"])
        media = historical.MEDIA | {"id": ani, "idMal": mal, "title": {"english": row["title"]},
                                   "synonyms": [], "episodes": 24, "season": "SUMMER",
                                   "startDate": {"year": 2026, "month": 7, "day": 18}}
        data = historical.series(sid, ani, mal, {"title": row["title"], "year": 2026, "season": row["season"],
                                                 "aired": row["aired"], "episodes": "24"}, range(1, 25))
        with patch.object(anikoto, "_index", anikoto.build_index([[sid, ani, mal]])), \
                patch.object(anikoto, "request_anilist_identity", return_value=media), \
                patch.object(server, "anikoto_get", return_value=data):
            for number in (1, 24):
                status, result = server.resolve_anikoto_episode(ani, number, "auto", mal)
                self.assertEqual(status, 200, result)
                self.assertEqual(result["mapping"]["seriesId"], sid)
            self.assertEqual(server.resolve_anikoto_episode(ani, 25, "auto", mal)[0], 404)
