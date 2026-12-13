#!/usr/bin/env python3
"""
MADMAX static server and authorized AnimeSalt and Anikoto iframe resolvers.
Uses Python stdlib and curl.
AnimeSalt mapping schema and dataset adapted from Zenkai (MIT License, Copyright (c) 2026 Nyyrox).
"""

import argparse
import http.server
import json
import os
import re
import socket
import socketserver
import subprocess
import threading
import time
import urllib.error
import urllib.parse
from decimal import Decimal
from html.parser import HTMLParser
from pathlib import Path
from urllib.parse import urlparse, parse_qs, unquote

import anikoto
import anikoto_identity as identity
import animesalt

BASE_DIR = Path(__file__).resolve().parent
MAPPING_PATH = BASE_DIR / "anime-mapping.json"
ANIMESALT_BASE = "https://animesalt.cx"
CACHE_TTL_SECONDS = 1800
ANIKOTO_NEGATIVE_TTL = 60
CACHE_MAX_ITEMS = 500
UPSTREAM_TIMEOUT_SECONDS = 8.0

# Only the currently configured player host is accepted. New hosts require
# explicit review and corresponding frontend configuration.
PUBLIC_FILES = frozenset({"index.html", "style.css", "api.js", "app.js", "series.js", "storage.js", "providers.js"})
PUBLIC_ASSETS = frozenset(p.name for p in (BASE_DIR / "assets").iterdir() if p.is_file())

_CACHE_LOCK = threading.Lock()
_EMBED_CACHE = {}
_MAPPING_LOCK = threading.Lock()
_MAPPING_INDEX = None
_SALT_CATALOG = None
_ANIKOTO_CACHE = {}
_NON_ANIME = set(json.loads((BASE_DIR / "mapping-unresolved.json").read_text())["nonAnimeIds"])


# Coalesce concurrent identical misses without holding the cache lock during I/O.
_FETCH_LOCKS = [threading.Lock() for _ in range(64)]


def _cached_anikoto(key, fetch):
    with _FETCH_LOCKS[hash(key) % len(_FETCH_LOCKS)]:
        with _CACHE_LOCK:
            hit = _ANIKOTO_CACHE.get(key)
            if hit:
                ttl = ANIKOTO_NEGATIVE_TTL if hit[1] is None else CACHE_TTL_SECONDS
                if time.monotonic() - hit[0] < ttl:
                    return hit[1]
        data = fetch()
        with _CACHE_LOCK:
            _ANIKOTO_CACHE.pop(key, None)
            if len(_ANIKOTO_CACHE) >= 64:
                del _ANIKOTO_CACHE[next(iter(_ANIKOTO_CACHE))]
            _ANIKOTO_CACHE[key] = (time.monotonic(), data)
        return data


def anikoto_get(path):
    def fetch():
        data = anikoto.request(path)["data"]
        if not isinstance(data["anime"], dict) or not isinstance(data["episodes"], list):
            raise ValueError("Invalid Anikoto series")
        return data

    return _cached_anikoto(path, fetch)


def episode_number(value):
    text = str(value)
    if re.fullmatch(r"[0-9]{1,10}(?:\.[0-9]{1,16})?", text):
        return Decimal(text)
    return None


def _anikoto_identity(ani, mal, *, reverse=False):
    def fetch():
        media = anikoto.request_mal_identity(mal) if reverse else anikoto.request_anilist_identity(ani)
        return identity.Identity.from_media(media) if media is not None else None

    key = ("mal", mal) if reverse else ("ani", ani)
    evidence = _cached_anikoto(key, fetch)
    if evidence is None:
        raise identity.Rejected("CONFLICTING_MAPPING", "No unique AniList anime matches this ID.")
    if evidence.ani != ani or (mal and evidence.mal != mal):
        raise identity.Rejected("MISMATCHED_IDENTITY", "The requested IDs refer to different anime editions.")
    return evidence


def _anikoto_episode(ani, mal, number):
    """Resolve one exact episode against one index snapshot and one authoritative record."""
    placement = anikoto.PLACEMENTS.get(ani)
    target = number
    if placement:
        if not placement.first <= number <= placement.last or number % 1:
            raise identity.Rejected("MISSING_EPISODE_MAPPING", "Episode outside this Anikoto season.", 404)
        if mal and mal != placement.local_mal:
            raise identity.Rejected("MISMATCHED_IDENTITY", "Anikoto season ID mismatch.")
        target += placement.offset
        candidates = [identity.Candidate(placement.series, placement.upstream_ani, placement.upstream_mal)]
        evidence = _anikoto_identity(ani, mal) if mal else None
    else:
        index = anikoto.catalog()
        candidates = identity.candidates(index, ani, mal)
        direct = any(row.ani == ani for row in candidates)
        # A direct AniList match does not depend on reverse MAL uniqueness.
        # A pure fallback still needs a unique reverse cross-reference.
        evidence = _anikoto_identity(ani, mal, reverse=bool(mal and not direct))
        if not mal and evidence.mal:
            candidates = identity.candidates(index, ani, evidence.mal)
        direct_rows = [row for row in candidates if row.ani == ani]
        if direct_rows:
            # Explicitly different AniList tags in a shared-MAL group cannot
            # corroborate the requested direct edition. Do not query or fetch
            # them merely because the reverse link is shared.
            candidates = [row for row in candidates if row.ani in (ani, None)]
        if any(row.ani != ani for row in candidates) and (direct or not mal):
            # Mixed groups can include distinct AniList entries sharing a MAL
            # ID. They cannot displace a verified direct edition unless the
            # reverse link independently corroborates this exact identity.
            try:
                reverse = _anikoto_identity(ani, evidence.mal, reverse=True)
                if reverse != evidence:
                    raise identity.Rejected("CONFLICTING_MAPPING", "AniList metadata changed during lookup.")
            except identity.Rejected:
                if not direct_rows:
                    raise
                candidates = direct_rows

    duplicate = len(candidates) > 1
    if evidence and evidence.episodes and number > evidence.episodes:
        # Preserve the existing MAL fallback error contract.
        if not placement and not duplicate and candidates[0].ani != ani:
            raise identity.Rejected("MISMATCHED_IDENTITY", "Episode exceeds the verified MAL edition.")
        raise identity.Rejected("MISSING_EPISODE_MAPPING", "Episode outside the verified anime range.", 404)

    available = []
    matched = False
    inconclusive = False
    for candidate in candidates:
        series = anikoto_get(f"/series/{candidate.series}")
        try:
            reason = identity.check_series(candidate, series, evidence, placement=placement, duplicate=duplicate)
        except (ValueError, KeyError, TypeError, AttributeError) as exc:
            if placement:
                raise
            if not duplicate:
                raise identity.Rejected("CONFLICTING_MAPPING", "Malformed provider identity evidence.") from exc
            inconclusive = True
            continue
        except identity.Rejected:
            if not duplicate:
                raise
            inconclusive = True
            continue
        if reason:
            if not duplicate:
                raise identity.Rejected("MISMATCHED_IDENTITY", f"Anikoto identity mismatch ({reason}).")
            continue
        matched = True
        count = anikoto.upstream_optional_id(series["anime"].get("episodes"))
        if count and target > count:
            continue
        episodes = [row for row in series["episodes"] if episode_number(row.get("number")) == target]
        if len(episodes) > 1:
            raise identity.Rejected("MISSING_EPISODE_MAPPING", "Duplicate episode numbers on Anikoto.", 404)
        if episodes:
            available.append((candidate.series, target, episodes[0]))

    if inconclusive:
        raise identity.Rejected("CONFLICTING_MAPPING", "A candidate has inconclusive identity evidence.")
    if not matched:
        raise identity.Rejected("CONFLICTING_MAPPING", "No Anikoto edition corroborates the anime identity.")
    if not available:
        raise identity.Rejected("MISSING_EPISODE_MAPPING", "No matching episode on Anikoto.", 404)
    if len(available) != 1:
        raise identity.Rejected("CONFLICTING_MAPPING", "Several Anikoto editions match this episode.")
    return available[0]


def resolve_anikoto_episode(anilist_id, episode, audio, mal_id=""):
    def failure(status, code, message):
        return status, {"success": False, "errorCode": code, "error": message}

    number = episode_number(episode)
    try:
        ani = anikoto.positive(anilist_id)
        mal = anikoto.upstream_optional_id(mal_id)
        if audio not in ("auto", "sub", "dub") or not number:
            raise ValueError
    except ValueError:
        return failure(400, "INVALID_REQUEST", "Invalid anime ID, episode or player selection.")
    if ani in _NON_ANIME:
        return failure(400, "INVALID_REQUEST", "Expected an anime entry.")
    try:
        series_id, target, row = _anikoto_episode(ani, mal, number)
        # Prefer the native DUB player in auto mode. Both labels describe embeds,
        # not the list of languages available inside the player.
        choices = ("dub", "sub") if audio == "auto" else (audio,)
        for selected in choices:
            embed = (row.get("embed_url") or {}).get(selected)
            if not isinstance(embed, str):
                continue
            match = re.fullmatch(rf"https://megaplay\.buzz/stream/s-2/([0-9]+)/{selected}", embed)
            if match and str(row.get("episode_embed_id", match[1])) == match[1]:
                break
        else:
            label = "player" if audio == "auto" else f"{audio.upper()} player"
            return failure(404, "EMBED_NOT_FOUND", f"No supported Anikoto {label} for this episode.")
    except identity.Rejected as exc:
        return failure(exc.status, exc.code, str(exc))
    except anikoto.RateLimited:
        return failure(503, "RATE_LIMITED", "Anikoto requests are paused. Try again later.")
    except (TimeoutError, subprocess.TimeoutExpired):
        return failure(504, "PROVIDER_TIMEOUT", "Anikoto lookup timed out. Please retry or switch servers.")
    except FileNotFoundError:
        return failure(503, "BACKEND_UNAVAILABLE", "The Anikoto resolver requires curl on the server.")
    except subprocess.CalledProcessError:
        return failure(502, "PROVIDER_UPSTREAM_ERROR", "Anikoto is temporarily unavailable.")
    except (OSError, ValueError, KeyError, TypeError, AttributeError, IndexError):
        return failure(502, "PROVIDER_UPSTREAM_ERROR", "Anikoto returned an invalid response.")

    return 200, {
        "success": True,
        "embedUrl": embed,
        "mapping": {"anilistId": ani, "episode": float(number), "audio": selected,
                    "seriesId": series_id, "mappedEpisode": float(target)},
    }


def _canonical_slug_identity(slug):
    return unquote(slug).casefold()


def normalize_mapping_index(raw_pairs, evidence=None):
    """Reject an entire identity on any ambiguous local or provider range."""
    by_id = {}
    conflicts = {}
    duplicates = []
    whitespace = []
    destinations = {}

    def reject(key, reason):
        conflicts.setdefault(key, []).append(reason)

    for key, rows in raw_pairs:
        if not isinstance(key, str):
            reject(str(key), "invalid key type")
            continue
        if key != key.strip():
            whitespace.append(key)
        if not re.fullmatch(r"[1-9][0-9]{0,9}", key):
            reject(key, "invalid AniList ID")
            continue
        if key in by_id:
            duplicates.append(key)
            reject(key, "duplicate key")
            continue
        by_id[key] = []
        if not isinstance(rows, list) or not rows:
            reject(key, "missing ranges")
            continue
        identity = None
        for row in rows:
            if not isinstance(row, dict) or set(row) != {
                "saltId", "season", "startEpisode", "endEpisode", "episodeOffset"
            }:
                reject(key, "malformed or implicit range")
                continue
            slug = row["saltId"]
            season = row["season"]
            start, end, offset = row["startEpisode"], row["endEpisode"], row["episodeOffset"]
            if (not isinstance(slug, str) or not re.fullmatch(r"(?:[\w.-]|%[0-9a-fA-F]{2})+", slug)
                    or not re.fullmatch(r"[\w.\-【】½’×♀☆]+", unquote(slug)) or unquote(slug) in (".", "..")
                    or any(type(n) is not int for n in (start, end, offset))
                    or not 1 <= start <= end or start + offset < 1
                    or (season is not None and (type(season) is not int or season < 1))
                    or (season is None and (start, end, offset) != (1, 1, 0))):
                reject(key, "invalid slug, season or episode bounds")
                continue
            canonical = _canonical_slug_identity(slug)
            if identity is not None and identity != canonical:
                reject(key, "conflicting series across ranges")
            identity = canonical
            if any(start <= prev["endEpisode"] and prev["startEpisode"] <= end for prev in by_id[key]):
                reject(key, "duplicate or overlapping episode range")
            by_id[key].append(row)

        if evidence is not None:
            record = evidence.get(key)
            if not isinstance(record, dict) or record.get("type") != "ANIME" or record.get("format") not in (
                "TV", "TV_SHORT", "MOVIE", "SPECIAL", "ONA", "OVA"
            ):
                reject(key, "unknown or non-anime ID")
            else:
                spans = [[r["season"], r["startEpisode"], r["endEpisode"], r["episodeOffset"]]
                         for r in by_id[key]]
                if (not isinstance(record.get("title"), str) or not record["title"]
                        or type(record.get("year")) is not int or record["year"] < 1
                        or type(record.get("episodes")) is not int or record["episodes"] < 1
                        or any(r["saltId"] != record.get("slug") for r in by_id[key])
                        or spans != record.get("ranges")
                        or any(r["endEpisode"] > record["episodes"] for r in by_id[key])):
                    reject(key, "unverified title, edition, season or range")

    for key, rows in by_id.items():
        if key in conflicts:
            continue
        for row in rows:
            dest = (_canonical_slug_identity(row["saltId"]), row["season"])
            start = row["startEpisode"] + row["episodeOffset"]
            end = row["endEpisode"] + row["episodeOffset"]
            for left, right, other in destinations.setdefault(dest, []):
                if left <= end and start <= right:
                    reject(key, f"provider range overlaps {other}")
                    reject(other, f"provider range overlaps {key}")
            destinations[dest].append((start, end, key))

    return {
        "by_id": {k: v for k, v in by_id.items() if k not in conflicts},
        "conflicts": conflicts, "whitespace_keys": whitespace, "duplicate_keys": duplicates,
        "evidence": evidence or {},
    }


def _json_pairs_hook(pairs):
    fields = dict(pairs)
    if "saltId" in fields:
        return fields if len(fields) == len(pairs) else None
    return pairs


def load_mapping_index(mapping_path=MAPPING_PATH):
    global _MAPPING_INDEX
    with _MAPPING_LOCK:
        if _MAPPING_INDEX is not None and mapping_path == MAPPING_PATH:
            return _MAPPING_INDEX
        evidence = json.loads((BASE_DIR / "mapping-evidence.json").read_text(encoding="utf8"))
        pairs = json.loads(Path(mapping_path).read_text(encoding="utf8"), object_pairs_hook=_json_pairs_hook)
        index = normalize_mapping_index(pairs, evidence)
        if mapping_path == MAPPING_PATH:
            _MAPPING_INDEX = index
        return index


def salt_catalog():
    global _SALT_CATALOG
    seed = load_mapping_index()
    with _MAPPING_LOCK:
        if _SALT_CATALOG is None:
            _SALT_CATALOG = animesalt.Catalog(seed, normalize_mapping_index)
        return _SALT_CATALOG


def pick_animesalt_mapping(index, anilist_id, episode=1, title="", romaji="", anime_format="", year=None):
    key = str(anilist_id)
    if key in index["conflicts"]:
        return None, (409, "CONFLICTING_MAPPING", "Ambiguous AnimeSalt season mapping.")
    entries = index["by_id"].get(key)
    if not entries:
        return None, (404, "MISSING_MAPPING", "No verified AnimeSalt mapping exists for this anime.")
    record = index.get("evidence", {}).get(key)
    if record:
        def normalize(text):
            return re.sub(r"[\W_]", "", text.casefold())
        aliases = {normalize(t) for t in (record["title"], record.get("romaji", "")) if t}
        if ((year and str(year) != str(record["year"]))
                or (anime_format and anime_format.upper() != record["format"])
                or ((title or romaji) and not aliases.intersection(map(normalize, (title, romaji))))):
            return None, (409, "MISMATCHED_IDENTITY", "AnimeSalt title or edition mismatch.")
    number = episode_number(episode)
    if number and number % 1 == 0:
        episode = int(number)
        for row in entries:
            if row["startEpisode"] <= episode <= row["endEpisode"]:
                return {
                    "anilistId": int(key), "episode": episode, "saltId": row["saltId"],
                    "season": row["season"], "mappedEpisode": episode + row["episodeOffset"],
                    "isMovie": row["season"] is None,
                }, None
    return None, (404, "MISSING_EPISODE_MAPPING", "Episode outside the verified AnimeSalt range.")


def _encode_slug_path(salt_id):
    # Preserve valid pre-encoded sequences or clean UTF-8 slug safely
    raw = str(salt_id).strip()
    if "%" in raw:
        return raw
    return urllib.parse.quote(raw, safe="-._~")


def is_authorized_ravok_url(raw_url):
    if not isinstance(raw_url, str):
        return None
    u = raw_url.strip()
    if any(ch.isspace() or ord(ch) < 32 or ord(ch) == 127 for ch in u) or "\\" in u:
        return None
    if u.startswith("//"):
        u = "https:" + u
    try:
        parsed = urlparse(u)
    except ValueError:
        return None
    if (parsed.scheme not in ("https", "http") or parsed.netloc.lower() != "ravok.buzz"
            or not re.fullmatch(r"/video/[A-Za-z0-9_-]+/?", parsed.path)
            or parsed.params or parsed.fragment):
        return None
    return parsed._replace(scheme="https", netloc="ravok.buzz").geturl()


class _EmbedParser(HTMLParser):
    """Inspect existing iframe declarations; ignore comments and script text."""
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.divs = []
        self.preferred = set()
        self.other = set()

    def handle_starttag(self, tag, attrs):
        fields = dict(attrs)
        if tag == "div":
            self.divs.append(fields.get("id") in ("option-0", "options-0", "opt-0"))
        if tag != "iframe" or len(fields) != len(attrs):
            return
        # Preserve the provider's existing data-src preference. Never accept a
        # src lookalike attribute or choose between ambiguous candidate URLs.
        candidate = fields.get("data-src")
        if not candidate or candidate.strip().lower() == "about:blank":
            candidate = fields.get("src")
        url = is_authorized_ravok_url(candidate)
        if url:
            (self.preferred if any(self.divs) else self.other).add(url)

    def handle_endtag(self, tag):
        if tag == "div" and self.divs:
            self.divs.pop()

    def handle_startendtag(self, tag, attrs):
        self.handle_starttag(tag, attrs)
        self.handle_endtag(tag)


def extract_ravok_embed_from_html(html):
    if not isinstance(html, str) or not html:
        return None
    parser = _EmbedParser()
    parser.feed(html)
    parser.close()
    candidates = parser.preferred or parser.other
    return next(iter(candidates)) if len(candidates) == 1 else None


def resolve_animesalt_episode(anilist_id, episode=1, title="", romaji="", anime_format="", fetcher=None, index=None, year=None):
    """
    Validates, maps, checks TTL cache, and fetches the authorized Ravok embed URL for an episode.
    Returns (status_code, payload_dict).
    """
    try:
        anilist_id = anikoto.positive(anilist_id)
        number = episode_number(episode)
        if not number or number % 1:
            raise ValueError
        episode = int(number)
        if not all(isinstance(v, str) for v in (title, romaji, anime_format)):
            raise ValueError
    except (ValueError, TypeError):
        return 400, {"success": False, "errorCode": "INVALID_REQUEST", "error": "Invalid anime ID or episode."}
    mapping_index = index if index is not None else load_mapping_index()
    key = str(anilist_id)
    discovered = index is None and key not in mapping_index["by_id"] and key not in mapping_index["conflicts"]
    if discovered:
        if anilist_id in _NON_ANIME:
            return 400, {"success": False, "errorCode": "INVALID_REQUEST", "error": "Expected an anime entry."}
        try:
            mapping_index = salt_catalog().lookup(anilist_id)
        except animesalt.Failure as exc:
            return exc.status, {"success": False, "errorCode": exc.code, "error": str(exc)}
    mapped, err = pick_animesalt_mapping(
        mapping_index,
        anilist_id=anilist_id,
        episode=episode,
        title=title,
        romaji=romaji,
        anime_format=anime_format,
        year=year,
    )
    if err:
        status, code, msg = err
        return status, {"success": False, "errorCode": code, "error": msg}

    if discovered:
        return _authorized_salt_embed(mapped)
    with _FETCH_LOCKS[hash((anilist_id, episode)) % len(_FETCH_LOCKS)]:
        return _resolve_salt_embed(mapped, fetcher)


def _authorized_salt_embed(mapped):
    """Discovered pages establish identity only. Never derive new playback URLs from them."""
    manifest = os.getenv("ANIMESALT_AUTHORIZED_EMBEDS")
    missing = {"success": False, "errorCode": "EMBED_NOT_AUTHORIZED", "mapping": mapped,
               "error": "Season identified. No authorized AnimeSalt player for this episode."}
    if not manifest:
        return 404, missing
    try:
        data = json.loads(Path(manifest).read_text(encoding="utf8"))
        if type(data["version"]) is not int or data["version"] != 1 or not isinstance(data["entries"], list):
            raise ValueError
        entries = [entry for entry in data["entries"]
                   if animesalt.digest(entry["mapping"]) == animesalt.digest(mapped)]
        if not entries:
            return 404, missing
        if len(entries) != 1:
            return 409, {**missing, "errorCode": "CONFLICTING_MAPPING", "error": "Ambiguous AnimeSalt embeds."}
        row = entries[0]
        url = is_authorized_ravok_url(row["embedUrl"])
        if not url or url != row["embedUrl"] or not isinstance(row["source"], str) or not row["source"].strip():
            raise ValueError
        if type(row["expires"]) is not int or row["expires"] <= time.time():
            return 404, missing
    except (ValueError, OSError, KeyError, TypeError):
        return 503, {**missing, "errorCode": "BACKEND_UNAVAILABLE", "error": "Invalid AnimeSalt embed manifest."}
    return 200, {"success": True, "provider": "animesalt", "mapping": mapped, "cached": False,
                 "embedUrl": url, "embedOrigin": "https://ravok.buzz", "noStore": True}


def _resolve_salt_embed(mapped, fetcher):
    cache_key = (
        f"{mapped['anilistId']}:{mapped['episode']}:{mapped['saltId']}:"
        f"{mapped['season']}:{mapped['mappedEpisode']}:{mapped['isMovie']}"
    )
    now = time.time()
    with _CACHE_LOCK:
        hit = _EMBED_CACHE.get(cache_key)
        if hit and now - hit["at"] < CACHE_TTL_SECONDS:
            return 200, {**hit["payload"], "cached": True}

    encoded_salt = _encode_slug_path(mapped["saltId"])
    if mapped["isMovie"]:
        candidate_urls = [
            f"{ANIMESALT_BASE}/movies/{encoded_salt}/",
        ]
    else:
        slug = f"{encoded_salt}-{mapped['season']}x{mapped['mappedEpisode']}"
        candidate_urls = [f"{ANIMESALT_BASE}/episode/{slug}/"]

    def default_fetch(url):
        result = subprocess.run(
            ["curl", "-q", "--silent", "--show-error", "--max-time", str(UPSTREAM_TIMEOUT_SECONDS),
             "--dump-header", "-", url],
            capture_output=True, timeout=UPSTREAM_TIMEOUT_SECONDS + 1,
        )
        if result.returncode == 28:
            fetch_meta["logged"] = True
            animesalt.log_upstream_failure(
                stage="embed", category="timeout", url=url,
                ani=mapped["anilistId"], ep=mapped["episode"],
                curl_rc=28, stderr=result.stderr,
            )
            raise TimeoutError
        result.check_returncode()
        status, headers, body = animesalt.split_http_response(result.stdout)
        fetch_meta.update(animesalt.header_summary(headers))
        fetch_meta["curl_rc"] = 0
        fetch_meta["body_len"] = len(body)
        return status, body.decode("utf-8", "replace")

    do_fetch = fetcher or default_fetch
    saw_timeout = False
    saw_upstream_error = False

    for page_url in candidate_urls:
        fetch_meta = {}
        try:
            status_code, html = do_fetch(page_url)
        except urllib.error.HTTPError as he:
            animesalt.log_upstream_failure(
                stage="embed", category="http_status", url=page_url,
                ani=mapped["anilistId"], ep=mapped["episode"], http_status=he.code,
            )
            if he.code == 404:
                continue
            saw_upstream_error = True
            continue
        except FileNotFoundError:
            animesalt.log_upstream_failure(
                stage="embed", category="missing_dependency", url=page_url,
                ani=mapped["anilistId"], ep=mapped["episode"], dep="curl",
            )
            return 503, {"success": False, "errorCode": "BACKEND_UNAVAILABLE", "error": "The AnimeSalt resolver requires curl on the server."}
        except (TimeoutError, subprocess.TimeoutExpired) as exc:
            if not fetch_meta.get("logged"):
                animesalt.log_upstream_failure(
                    stage="embed", category="timeout", url=page_url,
                    ani=mapped["anilistId"], ep=mapped["episode"],
                    err=type(exc).__name__, stderr=getattr(exc, "stderr", b""),
                )
            saw_timeout = True
            continue
        except urllib.error.URLError as ue:
            is_timeout = isinstance(ue.reason, (TimeoutError, socket.timeout))
            animesalt.log_upstream_failure(
                stage="embed", category="timeout" if is_timeout else "transport", url=page_url,
                ani=mapped["anilistId"], ep=mapped["episode"], err=type(ue.reason).__name__,
            )
            if is_timeout:
                saw_timeout = True
            else:
                saw_upstream_error = True
            continue
        except subprocess.CalledProcessError as exc:
            animesalt.log_upstream_failure(
                stage="embed", category=animesalt.classify_curl_error(exc.returncode), url=page_url,
                ani=mapped["anilistId"], ep=mapped["episode"],
                curl_rc=exc.returncode, stderr=exc.stderr,
            )
            saw_upstream_error = True
            continue
        except (OSError, ValueError, TypeError, IndexError) as exc:
            animesalt.log_upstream_failure(
                stage="embed",
                category="parse_error" if isinstance(exc, (ValueError, TypeError, IndexError)) else "os_error",
                url=page_url, ani=mapped["anilistId"], ep=mapped["episode"],
                err=type(exc).__name__, detail=str(exc),
            )
            saw_upstream_error = True
            continue

        meta = {k: v for k, v in fetch_meta.items() if k != "logged"}
        meta.setdefault("body_len", len(html) if isinstance(html, str) else 0)
        if status_code != 200 or not isinstance(html, str) or not html:
            animesalt.log_upstream_failure(
                stage="embed",
                category="empty_body" if status_code == 200 else "http_status",
                url=page_url, ani=mapped["anilistId"], ep=mapped["episode"],
                http_status=status_code, **meta,
            )
            if status_code != 404:
                saw_upstream_error = True
            continue

        embed_url = extract_ravok_embed_from_html(html)
        if embed_url:
            embed_origin = f"https://{urlparse(embed_url).hostname}"
            payload = {
                "success": True,
                "provider": "animesalt",
                "mapping": mapped,
                "embedUrl": embed_url,
                "embedOrigin": embed_origin,
                "cached": False,
            }
            with _CACHE_LOCK:
                if len(_EMBED_CACHE) >= CACHE_MAX_ITEMS:
                    oldest_k = min(_EMBED_CACHE, key=lambda k: _EMBED_CACHE[k]["at"])
                    _EMBED_CACHE.pop(oldest_k, None)
                _EMBED_CACHE[cache_key] = {"at": time.time(), "payload": payload}
            return 200, payload
        animesalt.log_upstream_failure(
            stage="embed", category="missing_embed", url=page_url,
            ani=mapped["anilistId"], ep=mapped["episode"], http_status=status_code, **meta,
        )

    if saw_timeout:
        return 504, {
            "success": False,
            "errorCode": "PROVIDER_TIMEOUT",
            "error": "AnimeSalt took too long to respond.",
            "mapping": mapped,
        }
    if saw_upstream_error:
        return 502, {
            "success": False,
            "errorCode": "PROVIDER_UPSTREAM_ERROR",
            "error": "AnimeSalt is temporarily unreachable.",
            "mapping": mapped,
        }
    return 404, {
        "success": False,
        "errorCode": "EMBED_NOT_FOUND",
        "error": "AnimeSalt does not have an authorized Ravok embed for this episode.",
        "mapping": mapped,
    }


def clear_cache():
    with _CACHE_LOCK:
        _EMBED_CACHE.clear()
        _ANIKOTO_CACHE.clear()


class MadMaxRequestHandler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(BASE_DIR), **kwargs)

    def log_message(self, format, *args):
        # Suppress noisy static asset logging while allowing startup banner
        pass

    def _send_json(self, status_code, payload, max_age=0):
        body = json.dumps(payload).encode("utf-8")
        try:
            self.send_response(status_code)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header(
                "Cache-Control",
                f"public, max-age={max_age}" if max_age > 0 else "no-store",
            )
            self.send_header("X-Content-Type-Options", "nosniff")
            self.end_headers()
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            pass

    @staticmethod
    def public_path(path):
        clean = unquote(path)
        if clean == "/":
            return True
        if clean.startswith("/assets/"):
            return clean[len("/assets/"):] in PUBLIC_ASSETS
        return clean.startswith("/") and clean[1:] in PUBLIC_FILES

    def do_HEAD(self):
        if not self.public_path(urlparse(self.path).path):
            self.send_error(403, "Forbidden")
            return
        super().do_HEAD()

    def do_GET(self):
        parsed = urlparse(self.path)
        if parsed.path in ("/api/anikoto/resolve", "/api/animesalt/resolve"):
            try:
                params = parse_qs(parsed.query, keep_blank_values=True, max_num_fields=12)
                if any(len(values) != 1 for values in params.values()):
                    raise ValueError
            except ValueError:
                self._send_json(400, {"success": False, "errorCode": "INVALID_REQUEST", "error": "Invalid or repeated request parameters."})
                return
            if parsed.path == "/api/anikoto/resolve":
                status, payload = resolve_anikoto_episode(
                    params.get("anilistId", [""])[0], params.get("episode", [""])[0],
                    params.get("audio", [""])[0], params.get("malId", [""])[0],
                )
                self._send_json(status, payload)
            else:
                self._handle_animesalt_resolve(params)
            return

        if not self.public_path(parsed.path):
            self.send_error(403, "Forbidden")
            return
        try:
            super().do_GET()
        except (BrokenPipeError, ConnectionResetError):
            pass

    def _handle_animesalt_resolve(self, qs):
        raw_id = (qs.get("anilistId") or [""])[0].strip()
        raw_ep = (qs.get("episode") or [""])[0].strip()
        title = (qs.get("title") or [""])[0][:200]
        romaji = (qs.get("romaji") or [""])[0][:200]
        anime_format = (qs.get("format") or [""])[0][:24]

        if not re.fullmatch(r"[1-9][0-9]{0,9}", raw_id):
            self._send_json(
                400,
                {
                    "success": False,
                    "errorCode": "INVALID_REQUEST",
                    "error": "A valid positive integer anilistId is required.",
                },
            )
            return

        if not re.fullmatch(r"[1-9][0-9]{0,9}(?:\.0{1,16})?", raw_ep):
            self._send_json(
                400,
                {
                    "success": False,
                    "errorCode": "INVALID_REQUEST",
                    "error": "Episode number must be a positive integer.",
                },
            )
            return

        status, payload = resolve_animesalt_episode(
            anilist_id=int(raw_id),
            episode=int(Decimal(raw_ep)),
            title=title,
            romaji=romaji,
            anime_format=anime_format,
            year=(qs.get("year") or [None])[0],
        )
        self._send_json(status, payload, max_age=300 if status == 200 and not payload.get("noStore") else 0)


class ThreadingMadMaxServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def main():
    parser = argparse.ArgumentParser(description="MADMAX Local Server")
    parser.add_argument("--port", type=int, default=int(os.environ.get("PORT", "8000")))
    parser.add_argument("--host", default="127.0.0.1")
    args = parser.parse_args()

    load_mapping_index()
    salt_catalog().start()
    anikoto.start()
    server = ThreadingMadMaxServer((args.host, args.port), MadMaxRequestHandler)
    print(f"Open http://localhost:{args.port} in your browser (Ctrl+C to stop)", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
