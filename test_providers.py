import json
import subprocess
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import patch

import anikoto
import server
from offline_tests import setUpModule


class AnimeSaltTests(unittest.TestCase):
    def setUp(self):
        self.index = server.load_mapping_index()
        server.clear_cache()

    def test_reviewed_database(self):
        self.assertFalse(self.index["conflicts"])
        self.assertEqual(self.index["by_id"].keys(), self.index["evidence"].keys())
        for key, entries in self.index["by_id"].items():
            for row in entries:
                for ep in [row["startEpisode"], row["endEpisode"]]:
                    result, err = server.pick_animesalt_mapping(self.index, key, ep)
                    self.assertIsNone(err, key)
                    self.assertEqual(result["mappedEpisode"], ep + row["episodeOffset"])

    def test_local_and_continuous_numbering(self):
        for ani, ep, season, upstream in [
            (154587, 28, 1, 28), (21, 891, 19, 891), (21, 892, 20, 892),
            (21, 1089, 21, 1089), (1735, 221, 10, 221), (1735, 222, 11, 222),
            (1735, 500, 22, 500), (19291, 49, 18, 1), (184237, 1, 1, 12),
            (99147, 12, 3, 12), (104578, 1, 3, 13), (146984, 1, 4, 29),
            (162314, 1, 4, 30), (127720, 1, 1, 12), (166873, 1, 2, 14),
            (119661, 1, 2, 14), (129874, 7, 2, 7), (142329, 1, 2, 8),
            (178788, 1, None, 1),
        ]:
            with self.subTest(ani=ani, episode=ep):
                row, err = server.pick_animesalt_mapping(self.index, ani, ep)
                self.assertIsNone(err)
                self.assertEqual((row['season'], row['mappedEpisode']), (season, upstream))

    def test_invalid_or_ambiguous(self):
        for ani, ep in [(170068, 1), (112151, 1), (154587, 29), (21, 0), (21, 0.5),
                        (146984, 2), (99147, 13), (178788, 2), (1735, 501), (184237, 12)]:
            self.assertIsNone(server.pick_animesalt_mapping(self.index, ani, ep)[0])
        for details in [dict(title="KonoSuba"), dict(anime_format="MOVIE"), dict(year=2021)]:
            self.assertIsNone(server.pick_animesalt_mapping(self.index, 146984, 1, **details)[0])

    def test_validation(self):
        row = dict(saltId="a", season=1, startEpisode=1, endEpisode=4, episodeOffset=0)
        later = dict(row, startEpisode=5, endEpisode=8)
        for pairs in [
            [("1", [row, row])], [("1", [row, dict(later, saltId="b")])],
            [("1", [row, dict(later, startEpisode=4)])], [("1", [dict(row, season=0)])],
            [("1", [row]), ("1", [later])], [("1", [row]), ("2", [row])],
            [(" 1", [row])], [("0", [row])], [("1", [dict(row, startEpisode=0)])],
            [("1", [dict(row, episodeOffset=-1)])], [("1", [dict(row, saltId="%2f")])],
        ]:
            self.assertFalse(server.normalize_mapping_index(pairs)["by_id"], pairs)
        for change in [dict(type="MANGA"), dict(format="NOVEL"), dict(year=None)]:
            source = dict(self.index["evidence"]["154587"], **change)
            self.assertFalse(server.normalize_mapping_index(
                [("154587", self.index["by_id"]["154587"])], {"154587": source})["by_id"])
        wrong = dict(self.index["by_id"]["154587"][0], season=2)
        self.assertFalse(server.normalize_mapping_index([("154587", [wrong])], self.index["evidence"])["by_id"])

    def test_cache_and_failures(self):
        def resolve():
            return server.resolve_animesalt_episode(154587, 1, fetcher=fetch)
        with patch("server.time.time", return_value=1) as now, patch("subprocess.run") as fetch:
            fetch.side_effect = TimeoutError
            self.assertEqual(resolve()[0], 504)
            fetch.side_effect = None
            fetch.return_value = 200, " " * 220 + '<iframe src="https://ravok.buzz/video/sample"></iframe>'
            self.assertFalse(resolve()[1]['cached'])
            self.assertTrue(resolve()[1]['cached'])
            now.return_value += server.CACHE_TTL_SECONDS
            self.assertFalse(resolve()[1]['cached'])
            self.assertEqual(fetch.call_count, 3)


class AnikotoTests(unittest.TestCase):
    def setUp(self):
        server.clear_cache()
        self.store = patch.object(anikoto, '_index', anikoto.build_index([[10, 100, 7]]))
        self.store.start()
        self.addCleanup(self.store.stop)

    def resolve_audio(self, tracks, audio="auto", episode=1):
        episodes = []
        for number, available in enumerate(tracks, 1):
            embed_id = 50 + number
            urls = {track: f"https://megaplay.buzz/stream/s-2/{embed_id}/{track}" for track in available}
            episodes.append(dict(number=number, episode_embed_id=embed_id, embed_url=urls))
        data = dict(anime=dict(id=10, ani_id="100", mal_id="7"), episodes=episodes)
        with patch.object(server, "anikoto_get", return_value=data), \
                patch.object(anikoto, "request_anilist_identity", return_value=dict(id=100, idMal=7, format="TV")):
            return server.resolve_anikoto_episode("100", str(episode), audio, "7")

    def test_auto_single_audio_and_native_dub_preference(self):
        for available, selected in [(("sub",), "sub"), (("dub",), "dub"), (("sub", "dub"), "dub")]:
            with self.subTest(available=available):
                status, result = self.resolve_audio([available])
                self.assertEqual(status, 200)
                self.assertEqual(result["mapping"]["audio"], selected)
                self.assertEqual(result["embedUrl"], f"https://megaplay.buzz/stream/s-2/51/{selected}")

    def test_partial_dub_uses_only_requested_episode(self):
        tracks = [("sub", "dub"), ("sub",), ("dub",)]
        status, result = self.resolve_audio(tracks, episode=2)
        self.assertEqual(status, 200)
        self.assertEqual(result["mapping"]["episode"], 2)
        self.assertEqual(result["mapping"]["audio"], "sub")
        self.assertTrue(result["embedUrl"].endswith("/52/sub"))
        self.assertEqual(self.resolve_audio(tracks, "dub", 2)[0], 404)
        self.assertEqual(self.resolve_audio(tracks, episode=4)[1]["errorCode"], "MISSING_EPISODE_MAPPING")

    def test_no_audio_available(self):
        for audio in ("auto", "sub", "dub"):
            status, result = self.resolve_audio([()], audio)
            self.assertEqual(status, 404)
            self.assertEqual(result["errorCode"], "EMBED_NOT_FOUND")
            self.assertNotIn("embedUrl", result)

    def test_explicit_selection_never_changes_language(self):
        for requested, other in [("sub", "dub"), ("dub", "sub")]:
            status, result = self.resolve_audio([("sub", "dub")], requested)
            self.assertEqual(status, 200)
            self.assertEqual(result["mapping"]["audio"], requested)
            self.assertEqual(self.resolve_audio([(other,)], requested)[0], 404)
        self.assertEqual(self.resolve_audio([("dub",)], "hi")[0], 400)

    def test_catalog(self):
        seed = json.loads(anikoto.SEED.read_text())
        idx = anikoto.build_index(seed["rows"])
        self.assertIn((6351, 52991), idx[154587])
        self.assertTrue(any(len(entries) > 1 for entries in idx.values()))
        self.assertIn((4, 132029), idx.by_mal[57334])
        self.assertIn((721, None), idx.by_mal[740])
        self.assertEqual(sum(map(len, idx.by_mal.values())), sum(bool(r[2]) for r in seed["rows"]))

    def test_paginated_persistence_and_incremental_refresh(self):
        def page(path):
            n = 2 if "page=2&" in path else 1
            return {"pagination": dict(page=n, total=2, total_pages=2, per_page=1),
                    "data": [dict(id=n, ani_id=n*100, updated_at=f"2026-01-0{3-n}")]}
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "snapshot.json"
            snapshot = anikoto.synchronize({}, page, lambda _: None)
            anikoto.publish(snapshot, path)
            saved = json.loads(path.read_text())
            self.assertEqual(anikoto.build_index(saved["rows"])[200], [(2, None)])
            saved["watermark"] = "2026-01-03"
            with patch.object(anikoto, 'request', side_effect=page) as fetch:
                updated = anikoto.synchronize(saved, fetch, lambda _: None)
                self.assertEqual(fetch.call_count, 1)
                self.assertEqual(updated["rows"], saved["rows"])
            with self.assertRaises(ValueError):
                anikoto.publish(dict(saved, rows=[[1, 3, None], [1, 4, None]]), path)
            with patch("os.replace", side_effect=OSError), self.assertRaises(OSError):
                anikoto.publish(dict(saved, rows=[[1, 999, None]]), path)
            self.assertEqual(json.loads(path.read_text()), snapshot)
            self.assertEqual(anikoto.lookup(200), [(2, None)])

    def test_mal_index_survives_incremental_update_and_failed_publish(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "snapshot.json"
            snapshot = {"rows": [[10, None, 7], [11, 201, 8]], "full": 100, "watermark": "2026-01-03"}
            anikoto.publish(snapshot, path)
            self.assertEqual(anikoto.lookup_ids(100, 7), ([], [(10, None)]))
            batch = {"pagination": dict(page=1, total=2, total_pages=2, per_page=1),
                     "data": [dict(id=10, ani_id=100, mal_id=9, updated_at="2026-01-02")]}
            with patch("anikoto.time.time", return_value=101):
                update = anikoto.synchronize(snapshot, lambda _: batch, lambda _: None)
            anikoto.publish(update, path)
            self.assertEqual(anikoto.lookup_ids(100, 7), ([(10, 9)], []))
            with patch("os.replace", side_effect=OSError), self.assertRaises(OSError):
                anikoto.publish(snapshot, path)
            self.assertEqual(anikoto.lookup_ids(100, 9), ([(10, 9)], [(10, 100)]))
            self.assertEqual(anikoto.lookup_ids(201, 8), ([(11, 8)], [(11, 201)]))

    def test_exact_episode_and_audio(self):
        url = 'https://megaplay.buzz/stream/s-2/55/dub'
        row = dict(number="01.500", episode_embed_id="55", embed_url={"dub": url})
        data = dict(anime=dict(id=10, ani_id="100", mal_id="7"), episodes=[row])
        with patch.object(server, 'anikoto_get', return_value=data), \
                patch.object(anikoto, "request_anilist_identity", return_value=dict(id=100, idMal=7, format="TV")):
            self.assertEqual(server.resolve_anikoto_episode("100", "1.5", "dub")[1]["embedUrl"], url)
            self.assertEqual(server.resolve_anikoto_episode("100", "1.50", "sub")[0], 404)
            self.assertEqual(server.resolve_anikoto_episode("100", "1.50", "dub", "8")[0], 409)
            for n in ["0", "-1", "", "nan", "1e0"]:
                self.assertEqual(server.resolve_anikoto_episode("100", n, "dub")[0], 400)
            row["episode_embed_id"] = "56"
            self.assertEqual(server.resolve_anikoto_episode("100", "1.5", "dub")[0], 404)
            data["episodes"].append(dict(row, number=1.5))
            self.assertEqual(server.resolve_anikoto_episode("100", "1.5", "dub")[0], 404)
            data["anime"]["ani_id"] = 101
            self.assertEqual(server.resolve_anikoto_episode("100", "1.5", "dub")[0], 409)
            anikoto._index = anikoto.build_index([[10, 100, None], [20, 100, None]])
            server.clear_cache()
            # Duplicate resolution must consult authoritative identity, so keep
            # this lookup deterministic and offline. Neither provider row
            # corroborates the returned identity, which forces a conflict.
            with patch.object(anikoto, "request_anilist_identity",
                              return_value=dict(id=100, idMal=None)) as identity:
                self.assertEqual(server.resolve_anikoto_episode("100", "1.5", "dub")[0], 409)
                identity.assert_called_once_with(100)

    def test_split_and_edition_placements(self):
        for ani, local, series, expected in [
            (99147, 12, 1585, 12), (104578, 1, 1585, 13),
            (146984, 1, 6476, 1), (162314, 1, 6476, 2),
            (101922, 1, 1551, 1), (146065, 2, 6537, 1),
        ]:
            rule = anikoto.PLACEMENTS[ani]
            data = {
                "anime": dict(id=series, ani_id=rule.upstream_ani, mal_id=rule.upstream_mal, title=rule.title),
                "episodes": [dict(number=n, embed_url={"dub": f"https://megaplay.buzz/stream/s-2/{n}/dub"})
                             for n in range(1, rule.count + 1)],
            }
            with patch.object(server, "anikoto_get", return_value=data):
                status, payload = server.resolve_anikoto_episode(str(ani), str(local), "dub")
                self.assertEqual(status, 200, payload)
                self.assertEqual(payload["mapping"]["mappedEpisode"], expected)
                data["anime"]["title"] = "Different edition"
                self.assertEqual(server.resolve_anikoto_episode(str(ani), str(local), "dub")[0], 409)
        self.assertEqual(server.resolve_anikoto_episode("146065", "1", "dub")[0], 404)
        self.assertEqual(server.resolve_anikoto_episode("132029", "1", "dub")[0], 400)

    @staticmethod
    def placement_payload(rule):
        return {
            "anime": dict(id=rule.series, ani_id=str(rule.upstream_ani or ""),
                          mal_id=str(rule.upstream_mal), title=rule.title),
            "episodes": [
                dict(number=number, episode_embed_id=rule.series * 100 + number,
                     embed_url={"dub": f"https://megaplay.buzz/stream/s-2/"
                                        f"{rule.series * 100 + number}/dub"})
                for number in range(1, rule.count + 1)
            ],
        }

    def test_placement_table_matches_audited_provider_series(self):
        expected = {
            99147: (1585, 99147, 35760, 35760, "Attack on Titan Season 3", 22, 1, 12, 0),
            104578: (1585, 99147, 35760, 38524, "Attack on Titan Season 3", 22, 1, 10, 12),
            146984: (6476, 146984, 51535, 51535, "Attack on Titan: The Final Season Part 3", 2, 1, 1, 0),
            162314: (6476, 146984, 51535, None, "Attack on Titan: The Final Season Part 3", 2, 1, 1, 1),
            101922: (1551, None, 38000, 38000, "Demon Slayer: Kimetsu no Yaiba", 26, 1, 26, 0),
            146065: (6537, 146065, 51179, 51179,
                     "Mushoku Tensei: Jobless Reincarnation Season 2", 12, 2, 13, -1),
        }
        actual = {
            ani: (rule.series, rule.upstream_ani, rule.upstream_mal, rule.local_mal,
                  rule.title, rule.count, rule.first, rule.last, rule.offset)
            for ani, rule in anikoto.PLACEMENTS.items()
        }
        self.assertEqual(actual, expected)

    def test_audited_placement_boundaries(self):
        cases = {
            99147: (("1", 1), ("12", 12), ("13", None)),
            104578: (("1", 13), ("10", 22), ("11", None)),
            146984: (("1", 1), ("2", None)),
            162314: (("1", 2), ("2", None)),
            101922: (("1", 1), ("26", 26), ("27", None)),
            # AniList's 13-episode count includes the Guardian Fitz special
            # (episode 0) first; the provider starts at the second entry,
            # The Brokenhearted Mage.
            146065: (("1", None), ("2", 1), ("12", 11), ("13", 12), ("14", None)),
        }
        for ani, checks in cases.items():
            rule = anikoto.PLACEMENTS[ani]
            data = self.placement_payload(rule)
            with patch.object(server, "anikoto_get", return_value=data):
                for episode, target in checks:
                    with self.subTest(ani=ani, episode=episode):
                        status, payload = server.resolve_anikoto_episode(
                            str(ani), episode, "dub")
                        if target is None:
                            self.assertEqual(
                                (status, payload.get("errorCode")),
                                (404, "MISSING_EPISODE_MAPPING"))
                            self.assertNotIn("embedUrl", payload)
                        else:
                            self.assertEqual(status, 200, payload)
                            self.assertEqual(payload["mapping"]["seriesId"], rule.series)
                            self.assertEqual(payload["mapping"]["mappedEpisode"], target)

    def test_mushoku_146065_reported_gap_is_not_a_wrong_substitution(self):
        rule = anikoto.PLACEMENTS[146065]
        data = self.placement_payload(rule)
        media = dict(id=146065, idMal=51179, format="TV", episodes=13, season="SUMMER",
                     startDate={"year": 2023, "month": 7, "day": 3},
                     title={"english": "Mushoku Tensei: Jobless Reincarnation Season 2",
                            "romaji": "Mushoku Tensei II: Isekai Ittara Honki Dasu"})
        with patch.object(server, "anikoto_get", return_value=data), \
                patch.object(anikoto, "request_anilist_identity", return_value=media) as meta:
            status, payload = server.resolve_anikoto_episode("146065", "1", "dub", "51179")
            self.assertEqual((status, payload.get("errorCode")),
                             (404, "MISSING_EPISODE_MAPPING"))
            self.assertNotIn("embedUrl", payload)
            meta.assert_not_called()
            self.assertEqual(server.resolve_anikoto_episode(
                "146065", "2", "dub", "51179")[1]["mapping"]["mappedEpisode"], 1)
            meta.assert_called_once_with(146065)
            # If the provider omits the target episode, never advance to the
            # next one or silently reuse another episode.
            data["episodes"] = [row for row in data["episodes"] if row["number"] != 1]
            status, payload = server.resolve_anikoto_episode("146065", "2", "dub", "51179")
            # Dropping the target also changes the provider's episode count, so
            # either the identity check or the mapping check may reject it;
            # what matters is that it never substitutes the following episode.
            self.assertIn((status, payload.get("errorCode")),
                          ((404, "MISSING_EPISODE_MAPPING"),
                           (409, "MISMATCHED_IDENTITY")))
            self.assertNotIn("embedUrl", payload)

    def test_placement_rejects_wrong_identity_without_replacement(self):
        rule = anikoto.PLACEMENTS[146065]
        for field, value in (("ani_id", "999"), ("mal_id", "999"),
                             ("title", "Different Season")):
            with self.subTest(field=field):
                data = self.placement_payload(rule)
                data["anime"][field] = value
                with patch.object(server, "anikoto_get", return_value=data):
                    status, payload = server.resolve_anikoto_episode("146065", "2", "dub")
                self.assertEqual((status, payload.get("errorCode")),
                                 (409, "MISMATCHED_IDENTITY"))
                self.assertNotIn("embedUrl", payload)
        data = self.placement_payload(rule)
        data["episodes"].pop()
        with patch.object(server, "anikoto_get", return_value=data):
            status, payload = server.resolve_anikoto_episode("146065", "2", "dub")
        self.assertEqual((status, payload.get("errorCode")), (409, "MISMATCHED_IDENTITY"))

    def test_broken_pagination(self):
        broken = {"pagination": dict(page=1, total=2, per_page=1, total_pages=2),
                  "data": [dict(id=1, ani_id=1, updated_at="2026-01-01")]}
        with self.assertRaises(ValueError):
            anikoto.synchronize({}, lambda _: broken, lambda _: None)
        self.assertEqual(anikoto.lookup(100), [(10, 7)])

    def test_incremental_sync_does_not_skip_equal_watermark_records(self):
        watermark = "2026-01-03 12:00:00"
        previous = {"rows": [], "full": 100, "watermark": watermark}
        batches = {
            1: [dict(id=3, ani_id=30, updated_at="2026-01-04 00:00:00"),
                dict(id=4, ani_id=40, updated_at="2026-01-02 00:00:00")],
            2: [dict(id=5, ani_id=50, updated_at=watermark),
                dict(id=6, ani_id=60, updated_at="2026-01-01 00:00:00")],
        }

        def fetch(path):
            page = int(path.split("page=")[1].split("&")[0])
            return {"pagination": dict(page=page, total=4, total_pages=2, per_page=2),
                    "data": batches[page]}

        with patch("anikoto.time.time", return_value=101):
            snapshot = anikoto.synchronize(previous, fetch, lambda _: None)
        self.assertEqual([row[0] for row in snapshot["rows"]], [3, 4, 5, 6])
        self.assertEqual(snapshot["watermark"], "2026-01-04 00:00:00")

    def test_sync_deduplicates_identical_records_and_rejects_conflicts(self):
        def snapshot(data, *, per_page, total, total_pages=1):
            def fetch(path):
                page = int(path.split("page=")[1].split("&")[0])
                return {"pagination": dict(page=page, total=total,
                                           total_pages=total_pages,
                                           per_page=per_page),
                        "data": data[page]}
            return anikoto.synchronize({}, fetch, lambda _: None)

        result = snapshot({1: [
            dict(id=1, ani_id=10, updated_at="2026-01-02"),
            dict(id=1, ani_id=10, updated_at="2026-01-02"),
            dict(id=2, ani_id=20, updated_at="2026-01-01"),
        ]}, per_page=3, total=3)
        self.assertEqual(result["rows"], [[1, 10, None], [2, 20, None]])

        result = snapshot({
            1: [dict(id=1, ani_id=10, updated_at="2026-01-02"),
                dict(id=2, ani_id=20, updated_at="2026-01-02")],
            2: [dict(id=1, ani_id=10, updated_at="2026-01-03")],
        }, per_page=2, total=3, total_pages=2)
        self.assertEqual(result["rows"], [[1, 10, None], [2, 20, None]])
        self.assertEqual(result["watermark"], "2026-01-03")

        with self.assertRaises(ValueError):
            snapshot({1: [
                dict(id=1, ani_id=10, updated_at="2026-01-02"),
                dict(id=1, ani_id=99, updated_at="2026-01-02"),
                dict(id=2, ani_id=20, updated_at="2026-01-01"),
            ]}, per_page=3, total=3)

    def test_zero_ids_are_rejected_in_saved_and_fetched_rows(self):
        for ani_id, mal_id in [(0, None), ("0", None), (None, 0), (None, "0"),
                               (True, None), (None, False), ("abc", None), (None, "abc")]:
            with self.subTest(ani_id=ani_id, mal_id=mal_id):
                with self.assertRaises(ValueError):
                    anikoto.build_index([[1, ani_id, mal_id]])
                row = dict(id=1, updated_at="2026-01-01")
                if ani_id is not None:
                    row["ani_id"] = ani_id
                if mal_id is not None:
                    row["mal_id"] = mal_id
                with self.assertRaises(ValueError):
                    anikoto.synchronize({}, lambda _: {
                        "pagination": dict(page=1, total=1, per_page=1, total_pages=1),
                        "data": [row]}, lambda _: None)

    def test_upstream_empty_ids_are_absent_but_still_indexable(self):
        def snapshot(rows):
            total = len(rows)
            return anikoto.synchronize({}, lambda _: {
                "pagination": dict(page=1, total=total, per_page=max(total, 1),
                                   total_pages=1),
                "data": rows}, lambda _: None)

        result = snapshot([dict(id=1, ani_id="", mal_id=7, updated_at="2026-01-01")])
        self.assertEqual(result["rows"], [[1, None, 7]])
        index = anikoto.build_index(result["rows"])
        self.assertEqual(index.by_mal[7], [(1, None)])
        self.assertEqual(index.get(100), None)

        result = snapshot([dict(id=1, ani_id=100, mal_id="", updated_at="2026-01-01")])
        self.assertEqual(result["rows"], [[1, 100, None]])
        index = anikoto.build_index(result["rows"])
        self.assertEqual(index[100], [(1, None)])
        self.assertEqual(index.by_mal.get(7), None)

        result = snapshot([
            dict(id=1, ani_id="", mal_id="", updated_at="2026-01-01"),
            dict(id=3, ani_id=None, mal_id=None, updated_at="2026-01-01"),
            dict(id=2, ani_id=100, mal_id=7, updated_at="2026-01-01"),
        ])
        self.assertEqual(result["rows"], [[1, None, None], [3, None, None], [2, 100, 7]])
        index = anikoto.build_index(result["rows"])
        self.assertEqual(index[100], [(2, 7)])
        self.assertEqual(index.by_mal[7], [(2, 100)])

        # Saved indexes stay strict; only upstream rows allow empty IDs.
        with self.assertRaises(ValueError):
            anikoto.build_index([[1, "", 7]])

    def test_boolean_pagination_fields_are_rejected(self):
        for field in ("page", "total", "per_page", "total_pages"):
            with self.subTest(field=field):
                paging = dict(page=1, total=1, per_page=1, total_pages=1)
                paging[field] = True
                with self.assertRaises(ValueError):
                    anikoto.synchronize({}, lambda _: {
                        "pagination": paging,
                        "data": [dict(id=1, ani_id=10, updated_at="2026-01-01")]},
                        lambda _: None)

    def test_load_initial_rejects_boolean_saved_timestamps(self):
        with tempfile.TemporaryDirectory() as directory:
            seed_path = Path(directory) / "seed.json"
            index_path = Path(directory) / "index.json"
            seed = {"rows": [[1, 10, None]], "updated": 0, "full": 0,
                    "watermark": "2026-01-01"}
            saved = {"rows": [[2, 20, None]], "updated": 200, "full": 200,
                     "watermark": "2026-02-01"}
            seed_path.write_text(json.dumps(seed))
            for change in (dict(full=True), dict(updated=True, full=1),
                           dict(updated=True, full=True), dict(watermark=True)):
                with self.subTest(change=change):
                    index_path.write_text(json.dumps(dict(saved, **change)))
                    snapshot, index = anikoto._load_initial(seed_path, index_path)
                    self.assertEqual(snapshot, seed)
                    self.assertEqual(index[10], [(1, None)])
                    self.assertEqual(index.get(20), None)

    def test_sync_contract_failures_preserve_last_index(self):
        previous = {"rows": [[1, 10, None]], "full": 100,
                    "watermark": "2026-01-03 00:00:00"}
        first = [dict(id=2, ani_id=20, updated_at="2026-01-04 00:00:00"),
                 dict(id=3, ani_id=30, updated_at="2026-01-04 00:00:00")]

        def page(number, data, *, total=4, total_pages=2, per_page=2):
            return {"pagination": dict(page=number, total=total,
                                       total_pages=total_pages, per_page=per_page),
                    "data": data}

        for mode in ("partial", "rate", "timeout", "per_page", "total"):
            with self.subTest(mode=mode):
                def fetch(path):
                    number = int(path.split("page=")[1].split("&")[0])
                    if number == 1:
                        return page(1, first)
                    if mode == "rate":
                        raise anikoto.RateLimited()
                    if mode == "timeout":
                        raise TimeoutError()
                    if mode == "partial":
                        return page(2, [dict(id=4, ani_id=40,
                                             updated_at="2026-01-04 00:00:00")])
                    if mode == "per_page":
                        return page(2, [dict(id=4, ani_id=40, updated_at="2026-01-04"),
                                        dict(id=5, ani_id=50, updated_at="2026-01-04")],
                                    per_page=1)
                    return page(2, [dict(id=4, ani_id=40, updated_at="2026-01-04"),
                                    dict(id=5, ani_id=50, updated_at="2026-01-04")],
                                total=5, total_pages=3)

                with patch.object(anikoto, "_index",
                                  anikoto.build_index([[10, 100, 7]])), \
                        patch("anikoto.time.time", return_value=101):
                    with self.assertRaises((ValueError, TimeoutError,
                                            anikoto.RateLimited)):
                        anikoto.synchronize(previous, fetch, lambda _: None)
                    self.assertEqual(anikoto.lookup(100), [(10, 7)])

    def test_publish_fsync_failure_preserves_previous_snapshot(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "snapshot.json"
            first = {"rows": [[1, 10, None]], "full": 100,
                     "watermark": "2026-01-01"}
            second = {"rows": [[2, 20, None]], "full": 200,
                      "watermark": "2026-02-01"}
            anikoto.publish(first, path)
            with patch("anikoto.os.fsync", side_effect=OSError):
                with self.assertRaises(OSError):
                    anikoto.publish(second, path)
            self.assertEqual(json.loads(path.read_text()), first)
            self.assertEqual(anikoto.lookup(10), [(1, None)])
            self.assertEqual(anikoto.lookup(20), [])

    def test_load_initial_prefers_only_valid_newer_snapshot(self):
        with tempfile.TemporaryDirectory() as directory:
            seed_path = Path(directory) / "seed.json"
            index_path = Path(directory) / "index.json"
            seed = {"rows": [[1, 10, None]], "updated": 100, "full": 100,
                    "watermark": "2026-01-01"}
            saved = {"rows": [[2, 20, None]], "updated": 200, "full": 200,
                     "watermark": "2026-02-01"}
            seed_path.write_text(json.dumps(seed))
            index_path.write_text(json.dumps(saved))
            snapshot, index = anikoto._load_initial(seed_path, index_path)
            self.assertEqual(snapshot, saved)
            self.assertEqual(index[20], [(2, None)])

            invalid = [
                "{bad",
                "[]",
                '"not-an-object"',
                json.dumps(dict(saved, rows=[[2, 20, None], [2, 20, None]])),
                json.dumps(dict(saved, full=0)),
                json.dumps(dict(saved, updated=seed["updated"])),
                json.dumps(dict(saved, updated=10 ** 12)),
                json.dumps(dict(saved, watermark="not-a-timestamp")),
                json.dumps(dict(saved, watermark=" ")),
            ]
            for contents in invalid:
                with self.subTest(contents=contents[:40]):
                    index_path.write_text(contents)
                    snapshot, index = anikoto._load_initial(seed_path, index_path)
                    self.assertEqual(snapshot, seed)
                    self.assertEqual(index[10], [(1, None)])
                    self.assertEqual(index.get(20), None)

    def test_throttling_and_timeout(self):
        with patch.object(anikoto, "request_anilist_identity", return_value=dict(id=100, idMal=7, format="TV")), \
                patch.object(anikoto, "_resume", 0), patch.object(anikoto, "_calls", anikoto.deque()), \
                patch("subprocess.run") as run, patch("time.monotonic", return_value=10) as now:
            run.return_value = subprocess.CompletedProcess([], 0, b"HTTP/2 429\r\nRetry-After: 300\r\n\r\n{}")
            self.assertEqual(server.resolve_anikoto_episode("100", "1", "dub")[0], 503)
            now.return_value = 200
            self.assertEqual(server.resolve_anikoto_episode("100", "1", "dub")[0], 503)
            self.assertEqual(run.call_count, 1)
            now.return_value = 321
            run.side_effect = TimeoutError
            self.assertEqual(server.resolve_anikoto_episode("100", "1", "dub")[0], 504)

    def test_concurrent_cache(self):
        with patch.object(anikoto, 'request', return_value={"data": {"anime": {}, "episodes": []}}) as get:
            with ThreadPoolExecutor(4) as pool:
                list(pool.map(server.anikoto_get, ['/series/1'] * 10))
            self.assertEqual(get.call_count, 1)

    def test_mal_cross_reference_requires_one_anime(self):
        record = {"id": 100, "idMal": 7}
        with patch.object(anikoto, "_metadata_calls", anikoto.deque()), \
                patch.object(anikoto, "_metadata_resume", 0), patch.object(anikoto, "_request_json") as fetch:
            for items in ([], [record, dict(record, id=101)], [dict(record, idMal=8)], [record]):
                fetch.return_value = {"data": {"Page": {"media": items}}}
                self.assertEqual(anikoto.request_mal_identity(7), record if items == [record] else None)
            query = fetch.call_args.kwargs["query"]
            self.assertIn("type: ANIME", query["query"])
            self.assertEqual(query["variables"], {"mal": 7})
            fetch.return_value["errors"] = [{"message": "Incomplete results"}]
            with self.assertRaises(ValueError):
                anikoto.request_mal_identity(7)


class AnikotoMalTests(unittest.TestCase):
    def setUp(self):
        server.clear_cache()
        self.addCleanup(server.clear_cache)
        self.media = dict(id=101, idMal=7, format="TV", episodes=2, season="SPRING",
                          startDate={"year": 2024}, title={"english": "Fixture Season 2", "romaji": "Fixture"})
        self.anime = dict(id=10, ani_id=None, mal_id="7", title="Fixture 2nd Season", alternative="Fixture",
                          year=2024, season="spring", terms_by_type={"type": ["TV"]}, episodes="2")
        self.episodes = [
            dict(number="1.00", episode_embed_id=50, embed_url={"dub": "https://megaplay.buzz/stream/s-2/50/dub"}),
            dict(number=2, episode_embed_id=51, embed_url={"sub": "https://megaplay.buzz/stream/s-2/51/sub"}),
        ]
        self.index_patch = patch.object(anikoto, "_index", anikoto.build_index([[10, None, 7]]))
        self.index_patch.start()
        self.addCleanup(self.index_patch.stop)
        self.reference = patch.object(anikoto, "request_mal_identity", return_value=self.media)
        self.metadata = self.reference.start()
        self.addCleanup(self.reference.stop)
        self.direct_reference = patch.object(anikoto, "request_anilist_identity", return_value=self.media)
        self.direct_metadata = self.direct_reference.start()
        self.addCleanup(self.direct_reference.stop)
        self.fetch = patch.object(anikoto, "request", return_value={
            "data": {"anime": self.anime, "episodes": self.episodes}
        })
        self.series = self.fetch.start()
        self.addCleanup(self.fetch.stop)

    def resolve(self, episode="1", audio="auto", mal="7"):
        return server.resolve_anikoto_episode("101", episode, audio, mal)

    def test_missing_ani_id_and_cached_audio_switch(self):
        status, data = self.resolve()
        self.assertEqual(status, 200)
        self.assertEqual(data["mapping"]["anilistId"], 101)
        self.assertEqual(data["mapping"]["seriesId"], 10)
        self.assertEqual(data["mapping"]["audio"], "dub")
        self.assertEqual(self.resolve("2")[1]["mapping"]["audio"], "sub")
        self.assertEqual(self.resolve("2", "dub")[0], 404)
        self.metadata.assert_called_once_with(7)
        self.series.assert_called_once_with("/series/10")

    def test_incorrect_provider_ani_id_with_and_without_wrong_direct_hit(self):
        self.anime["ani_id"] = "900"
        for rows in ([[10, 900, 7]], [[10, 900, 7], [11, 101, 8]]):
            anikoto._index = anikoto.build_index(rows)
            status, data = self.resolve()
            self.assertEqual(status, 200)
            self.assertEqual(data["mapping"]["anilistId"], 101)
            self.assertEqual(data["mapping"]["seriesId"], 10)

    def test_conflicting_and_absent_ids(self):
        self.assertEqual(self.resolve(mal="")[0], 404)
        self.assertEqual(self.resolve(mal="8")[0], 404)
        for second in ([11, 500, 7], [11, 101, None]):
            anikoto._index = anikoto.build_index([[10, None, 7], second])
            self.assertEqual(self.resolve()[0], 409)
        self.metadata.assert_not_called()
        self.series.assert_not_called()

    def test_ambiguous_or_wrong_anilist_cross_reference(self):
        for record in [None, dict(self.media, id=102), dict(self.media, idMal=9)]:
            server.clear_cache()
            self.metadata.return_value = record
            self.assertEqual(self.resolve()[0], 409)
        self.series.assert_not_called()

    def test_reject_wrong_title_edition_season_and_episode_range(self):
        for fields in [
            dict(title="Unrelated Season 2", alternative="Unrelated"),
            dict(title="Fixture Season 3"), dict(terms_by_type={"type": ["Movie"]}),
            dict(year=2023), dict(season="winter"), dict(episodes="12"),
            dict(id=11), dict(mal_id="8"), dict(ani_id=103),
        ]:
            with self.subTest(fields=fields), patch.dict(self.anime, fields):
                self.assertEqual(self.resolve()[0], 409)
        self.episodes[0]["number"] = 3
        self.assertEqual(self.resolve()[0], 404)
        self.assertEqual(self.resolve("3")[0], 409)
        self.episodes[0]["number"] = 2
        self.assertEqual(self.resolve("2")[0], 404)

    def test_metadata_failure_is_not_cached_or_replaced_by_a_guess(self):
        self.metadata.side_effect = [TimeoutError, anikoto.RateLimited, self.media]
        self.assertEqual(self.resolve()[0], 504)
        self.assertEqual(self.resolve()[0], 503)
        self.series.assert_not_called()
        self.assertEqual(self.resolve()[0], 200)

    def test_area_88_conflicting_pair_and_verified_tv_fallback(self):
        anikoto._index = anikoto.build_index([[3023, 1488, 284], [643, None, 1488]])
        self.anime.update(id=3023, ani_id="1488", mal_id="284", title="Area 88 (TV)",
                          alternative="Area 88", year=2004, season="winter", episodes="12")
        self.metadata.return_value = dict(id=284, idMal=284, format="TV", episodes=12, season="WINTER",
                                          startDate={"year": 2004}, title={"english": "Area 88 (TV)"})
        self.direct_metadata.return_value = dict(id=1488, idMal=1488, format="OVA")
        status, result = server.resolve_anikoto_episode("1488", "1", "auto", "284")
        self.assertEqual((status, result.get("errorCode")), (409, "MISMATCHED_IDENTITY"))
        self.assertNotIn("embedUrl", result)
        self.series.assert_not_called()

        status, result = server.resolve_anikoto_episode("284", "1", "auto", "284")
        self.assertEqual(status, 200)
        self.assertEqual(result["mapping"]["seriesId"], 3023)
        self.metadata.assert_called_once_with(284)
        self.assertEqual(server.resolve_anikoto_episode("1488", "1", "auto", "284")[0], 409)

    def test_area_88_ova_uses_verified_mal_despite_stale_tv_tag(self):
        anikoto._index = anikoto.build_index([[3023, 1488, 284], [643, None, 1488]])
        self.anime.update(id=643, mal_id="1488", title="Area 88", year=1985, episodes="3",
                          season="winter", terms_by_type={"type": ["OVA"]})
        self.metadata.return_value = dict(id=1488, idMal=1488, format="OVA", episodes=3, season="WINTER",
                                          startDate={"year": 1985}, title={"english": "Area 88"})
        status, result = server.resolve_anikoto_episode("1488", "1", "auto", "1488")
        self.assertEqual(status, 200)
        self.assertEqual(result["mapping"]["seriesId"], 643)
        self.series.assert_called_once_with("/series/643")

    def test_valid_direct_pair_reuses_cached_metadata(self):
        anikoto._index = anikoto.build_index([[10, 101, 7]])
        self.anime["ani_id"] = 101
        self.assertEqual(self.resolve()[0], 200)
        self.assertEqual(self.resolve("2", "sub")[0], 200)
        self.direct_metadata.assert_called_once_with(101)

    def test_direct_pair_rejects_wrong_edition(self):
        anikoto._index = anikoto.build_index([[10, 101, 7]])
        self.anime.update(ani_id=101, terms_by_type={"type": ["OVA"]})
        status, result = self.resolve()
        self.assertEqual((status, result.get("errorCode")), (409, "MISMATCHED_IDENTITY"))

    def test_direct_metadata_failure_does_not_trust_catalog(self):
        anikoto._index = anikoto.build_index([[10, 101, 7]])
        self.anime["ani_id"] = 101
        self.direct_metadata.side_effect = [TimeoutError, anikoto.RateLimited, OSError, self.media]
        for expected in (504, 503, 502):
            status, result = self.resolve()
            self.assertEqual(status, expected)
            self.assertNotIn("embedUrl", result)
        self.series.assert_not_called()
        self.assertEqual(self.resolve()[0], 200)

    def test_direct_mapping_without_optional_mal_needs_no_pair_lookup(self):
        anikoto._index = anikoto.build_index([[10, 101, 7]])
        self.anime["ani_id"] = 101
        with patch.object(anikoto, "request_anilist_identity", return_value=self.media) as by_ani:
            self.assertEqual(self.resolve(mal="")[0], 200)
            by_ani.assert_called_once_with(101)
        self.metadata.assert_not_called()


class AnikotoDuplicateTests(unittest.TestCase):
    """Regression coverage for duplicate AniList/MAL catalog groups."""

    def setUp(self):
        server.clear_cache()
        self.addCleanup(server.clear_cache)

    @staticmethod
    def media(ani, mal, title, year, season, *, fmt="TV", episodes=12, start=None):
        return dict(id=ani, idMal=mal, format=fmt, episodes=episodes, season=season,
                    startDate=start or {"year": year},
                    title={"english": title, "romaji": title})

    @staticmethod
    def series(series_id, ani, mal, title, year, season, *, fmt="TV", episodes=12,
               listed=None, aired=None):
        anime = dict(id=series_id, ani_id=str(ani) if ani else "",
                     mal_id=str(mal) if mal else "", title=title,
                     alternative=title, year=year, season=season,
                     terms_by_type={"type": [fmt]}, episodes=str(episodes))
        if aired:
            anime["aired"] = aired
        rows = []
        for number in range(1, (listed or episodes) + 1):
            embed_id = series_id * 100 + number
            rows.append(dict(
                number=number, episode_embed_id=embed_id,
                embed_url={audio: f"https://megaplay.buzz/stream/s-2/{embed_id}/{audio}"
                           for audio in ("sub", "dub")},
            ))
        return {"anime": anime, "episodes": rows}

    def resolve(self, rows, library, media, ani, mal="", *, episode="1", audio="auto",
                anilist_identity=False):
        anikoto._index = anikoto.build_index(rows)
        with patch.object(anikoto, "request_anilist_identity", return_value=media) as meta, \
                patch.object(anikoto, "request_mal_identity", return_value=media), \
                patch.object(server, "anikoto_get",
                             side_effect=lambda path: library[int(path.rsplit("/", 1)[-1])]):
            result = server.resolve_anikoto_episode(str(ani), episode, audio, str(mal))
        return result, meta

    def test_duplicate_anilist_main_anime_beats_recap(self):
        rows = [[7971, 177474, 58811], [9107, 177474, 58811]]
        library = {
            7971: self.series(7971, 177474, 58811, "Tougen Anki", 2025, "summer", episodes=24),
            9107: self.series(9107, 177474, 58811, "Tougen Anki Recap", 2025, "summer", episodes=2),
        }
        media = self.media(177474, 58811, "TOUGEN ANKI", 2025, "SUMMER", episodes=24)
        (status, data), meta = self.resolve(rows, library, media, 177474, 58811)
        self.assertEqual(status, 200)
        self.assertEqual(data["mapping"]["seriesId"], 7971)
        self.assertEqual(data["mapping"]["audio"], "dub")
        meta.assert_called_once_with(177474)

    def test_stale_premiere_corrected_when_year_season_and_range_agree(self):
        rows = [[7039, 118465, 41946], [5684, 118465, None]]
        library = {
            7039: self.series(7039, 118465, 41946, "World's End Harem", 2022, "winter",
                              episodes=11, aired="Oct 8, 2021 to Mar 18, 2022"),
            5684: self.series(5684, 118465, None, "World's End Harem (Uncensored)",
                              2021, "Fall", episodes=11,
                              aired="Oct 8, 2021 to Mar 18, 2022"),
        }
        media = self.media(118465, 41946, "World's End Harem", 2022, "WINTER",
                           episodes=11, start={"year": 2022, "month": 1, "day": 7})
        (status, data), _ = self.resolve(rows, library, media, 118465, 41946)
        self.assertEqual(status, 200)
        self.assertEqual(data["mapping"]["seriesId"], 7039)

    def test_stale_premiere_still_prefers_canonical_edition(self):
        rows = [[5300, 9300, 7300], [5301, 9300, 7300]]
        library = {
            5300: self.series(5300, 9300, 7300, "Fixture Premiere", 2022, "winter",
                              aired="Oct 8, 2021 to Mar 18, 2022"),
            5301: self.series(5301, 9300, 7300, "Fixture Premiere (Uncensored)",
                              2022, "winter", aired="Oct 8, 2021 to Mar 18, 2022"),
        }
        media = self.media(9300, 7300, "Fixture Premiere", 2022, "WINTER",
                           start={"year": 2022, "month": 1, "day": 7})
        (status, data), _ = self.resolve(rows, library, media, 9300, 7300)
        self.assertEqual(status, 200)
        self.assertEqual(data["mapping"]["seriesId"], 5300)

    def test_stale_premiere_does_not_override_wrong_season(self):
        rows = [[5200, 9200, 7200], [5201, 9200, 7200]]
        library = {
            5200: self.series(5200, 9200, 7200, "Fixture Season", 2022, "fall",
                              aired="Oct 8, 2021 to Mar 18, 2022"),
            5201: self.series(5201, 9200, 7200, "Fixture Season (Uncensored)", 2022, "fall",
                              aired="Oct 8, 2021 to Mar 18, 2022"),
        }
        media = self.media(9200, 7200, "Fixture Season", 2022, "WINTER",
                           start={"year": 2022, "month": 1, "day": 7})
        (status, data), _ = self.resolve(rows, library, media, 9200, 7200)
        self.assertEqual((status, data.get("errorCode")), (409, "CONFLICTING_MAPPING"))

    def test_genuine_release_date_mismatch_is_rejected(self):
        rows = [[5100, 9100, 7100], [5101, 9100, 7100]]
        library = {
            5100: self.series(5100, 9100, 7100, "Fixture Date", 2022, "winter",
                              aired="Oct 8, 2023 to Mar 18, 2024"),
            5101: self.series(5101, 9100, 7100, "Fixture Date", 2022, "winter",
                              aired="Oct 8, 2020 to Mar 18, 2021"),
        }
        media = self.media(9100, 7100, "Fixture Date", 2022, "WINTER",
                           start={"year": 2022, "month": 1, "day": 7})
        (status, data), _ = self.resolve(rows, library, media, 9100, 7100)
        self.assertEqual((status, data.get("errorCode")), (409, "CONFLICTING_MAPPING"))

    def test_stale_premiere_does_not_break_ambiguity_rejection(self):
        rows = [[5400, 9400, 7400], [5401, 9400, 7400]]
        library = {
            5400: self.series(5400, 9400, 7400, "Fixture Ambiguous", 2022, "winter",
                              aired="Oct 8, 2021 to Mar 18, 2022"),
            5401: self.series(5401, 9400, 7400, "Fixture Ambiguous", 2022, "winter",
                              aired="Oct 8, 2021 to Mar 18, 2022"),
        }
        media = self.media(9400, 7400, "Fixture Ambiguous", 2022, "WINTER",
                           start={"year": 2022, "month": 1, "day": 7})
        (status, data), _ = self.resolve(rows, library, media, 9400, 7400)
        self.assertEqual((status, data.get("errorCode")), (409, "CONFLICTING_MAPPING"))

    def test_mal_63396_split_episode_selection(self):
        rows = [[9126, 207084, 63396], [8640, None, 63396]]
        first = self.series(8640, None, 63396, "Playing Sister", 2026, "winter",
                            fmt="ONA", episodes=3, aired="Jan 31, 2026 to ?")
        second = self.series(9126, 207084, 63396, "Playing Sister", 2026, "winter",
                             fmt="ONA", episodes=3, aired="Jan 31, 2026 to ?")
        first["episodes"] = first["episodes"][:1]
        second["episodes"] = second["episodes"][1:2]
        library = {8640: first, 9126: second}
        media = self.media(207084, 63396, "Playing Sister", 2026, "WINTER",
                           fmt="ONA", episodes=3,
                           start={"year": 2026, "month": 1, "day": 31})
        for episode, expected in (("1", 8640), ("2", 9126)):
            with self.subTest(episode=episode):
                (status, data), _ = self.resolve(
                    rows, library, media, 207084, 63396, episode=episode)
                self.assertEqual(status, 200)
                self.assertEqual(data["mapping"]["seriesId"], expected)
        (status, data), _ = self.resolve(rows, library, media, 207084, 63396, episode="3")
        self.assertEqual((status, data.get("errorCode")), (404, "MISSING_EPISODE_MAPPING"))

    def test_duplicate_mal_selects_tv_over_movie_edition(self):
        rows = [[5001, 9001, 7001], [5002, 9001, 7001]]
        library = {
            5001: self.series(5001, 9001, 7001, "Fixture Slayer", 2019, "spring", episodes=26),
            5002: self.series(5002, 9001, 7001, "Fixture Slayer: Sibling's Bond",
                              2019, "winter", fmt="Movie", episodes=1),
        }
        media = self.media(9001, 7001, "Fixture Slayer", 2019, "SPRING", episodes=26)
        (status, data), _ = self.resolve(rows, library, media, 9001, 7001)
        self.assertEqual(status, 200)
        self.assertEqual(data["mapping"]["seriesId"], 5001)

    def test_duplicate_anilist_rejects_wrong_season_candidate(self):
        rows = [[5003, 9002, 7002], [5004, 9002, 7002]]
        library = {
            5003: self.series(5003, 9002, 7002, "Fixture Soldier", 2024, "winter"),
            5004: self.series(5004, 9002, 7002, "Fixture Soldier", 2024, "fall"),
        }
        media = self.media(9002, 7002, "Fixture Soldier", 2024, "WINTER")
        (status, data), _ = self.resolve(rows, library, media, 9002, 7002)
        self.assertEqual(status, 200)
        self.assertEqual(data["mapping"]["seriesId"], 5003)

    def test_genuinely_ambiguous_duplicates_are_rejected(self):
        rows = [[5005, 9003, 7003], [5006, 9003, 7003]]
        library = {
            5005: self.series(5005, 9003, 7003, "Fixture Twin", 2024, "spring"),
            5006: self.series(5006, 9003, 7003, "Fixture Twin", 2024, "spring"),
        }
        media = self.media(9003, 7003, "Fixture Twin", 2024, "SPRING")
        (status, data), _ = self.resolve(rows, library, media, 9003, 7003)
        self.assertEqual((status, data.get("errorCode")), (409, "CONFLICTING_MAPPING"))
        self.assertNotIn("embedUrl", data)

    def test_duplicate_group_rejects_episode_outside_metadata_range(self):
        rows = [[7971, 177474, 58811], [9107, 177474, 58811]]
        library = {
            7971: self.series(7971, 177474, 58811, "Tougen Anki", 2025, "summer", episodes=24),
            9107: self.series(9107, 177474, 58811, "Tougen Anki Recap", 2025, "summer", episodes=2),
        }
        media = self.media(177474, 58811, "TOUGEN ANKI", 2025, "SUMMER", episodes=24)
        (status, data), _ = self.resolve(rows, library, media, 177474, 58811, episode="25")
        self.assertEqual((status, data.get("errorCode")), (404, "MISSING_EPISODE_MAPPING"))

    def test_duplicate_metadata_failures_fail_closed(self):
        rows = [[7971, 177474, 58811], [9107, 177474, 58811]]
        library = {
            7971: self.series(7971, 177474, 58811, "Tougen Anki", 2025, "summer", episodes=24),
            9107: self.series(9107, 177474, 58811, "Tougen Anki Recap", 2025, "summer", episodes=2),
        }
        anikoto._index = anikoto.build_index(rows)
        for failure, expected in [(TimeoutError(), 504), (anikoto.RateLimited(), 503),
                                  (ValueError("bad"), 502), (None, 409)]:
            with self.subTest(failure=type(failure).__name__ if failure else "missing"):
                server.clear_cache()
                with patch.object(anikoto, "request_anilist_identity",
                                  side_effect=failure, return_value=None), \
                        patch.object(server, "anikoto_get") as fetch:
                    status, data = server.resolve_anikoto_episode(
                        "177474", "1", "auto", "58811")
                self.assertEqual(status, expected)
                self.assertNotIn("embedUrl", data)
                fetch.assert_not_called()

    def test_duplicate_group_without_mal_uses_anilist_identity(self):
        rows = [[5001, 9001, 7001], [5002, 9001, None]]
        library = {
            5001: self.series(5001, 9001, 7001, "Fixture Show", 2024, "spring"),
            5002: self.series(5002, 9001, None, "Fixture Show (Uncensored)", 2024, "spring"),
        }
        media = self.media(9001, 7001, "Fixture Show", 2024, "SPRING")
        anikoto._index = anikoto.build_index(rows)
        with patch.object(anikoto, "request_anilist_identity", return_value=media) as by_ani, \
                patch.object(anikoto, "request_mal_identity") as by_mal, \
                patch.object(server, "anikoto_get",
                             side_effect=lambda path: library[int(path.rsplit("/", 1)[-1])]):
            status, data = server.resolve_anikoto_episode("9001", "1", "auto", "")
        self.assertEqual(status, 200)
        self.assertEqual(data["mapping"]["seriesId"], 5001)
        by_ani.assert_called_once_with(9001)
        by_mal.assert_not_called()

    def test_duplicate_resolution_reuses_identity_and_series_cache(self):
        rows = [[7971, 177474, 58811], [9107, 177474, 58811]]
        library = {
            7971: self.series(7971, 177474, 58811, "Tougen Anki", 2025, "summer", episodes=24),
            9107: self.series(9107, 177474, 58811, "Tougen Anki Recap", 2025, "summer", episodes=2),
        }
        media = self.media(177474, 58811, "TOUGEN ANKI", 2025, "SUMMER", episodes=24)
        anikoto._index = anikoto.build_index(rows)
        with patch.object(anikoto, "request_anilist_identity", return_value=media) as meta, \
                patch.object(anikoto, "request",
                             side_effect=lambda path: {"data": library[int(path.rsplit("/", 1)[-1])]}) as fetch:
            first = server.resolve_anikoto_episode("177474", "1", "auto", "58811")
            second = server.resolve_anikoto_episode("177474", "2", "sub", "58811")
        self.assertEqual(first[0], 200)
        self.assertEqual(second[0], 200)
        self.assertEqual(first[1]["mapping"]["seriesId"], 7971)
        self.assertEqual(second[1]["mapping"]["seriesId"], 7971)
        meta.assert_called_once_with(177474)
        self.assertEqual(fetch.call_count, 2)
