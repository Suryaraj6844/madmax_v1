#!/usr/bin/env python3
"""
Minimal local static server and authorized AnimeSalt episode-to-embed resolver for MADMAX.
Uses Python stdlib only (no third-party packages).
AnimeSalt mapping schema and dataset adapted from Zenkai (MIT License, Copyright (c) 2026 Nyyrox).
"""

import argparse
import http.server
import json
import os
import re
import socket
import socketserver
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from urllib.parse import urlparse, parse_qs, unquote

BASE_DIR = Path(__file__).resolve().parent
MAPPING_PATH = BASE_DIR / "anime-mapping.json"
ANIMESALT_BASE = "https://animesalt.cx"
USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
)

CACHE_TTL_SECONDS = 1800
CACHE_MAX_ITEMS = 500
UPSTREAM_TIMEOUT_SECONDS = 8.0

SLUG_RE = re.compile(r"^[a-z0-9%._-]+$", re.I)
OPT0_RE = re.compile(r'<div[^>]+id=["\'](?:options?|opt)-0["\'][^>]*>([\s\S]*?)</div>', re.I)
IFRAME_RE = re.compile(r"<iframe\b[^>]*>", re.I)
DATA_SRC_RE = re.compile(r'data-src=["\']([^"\']+)["\']', re.I)
SRC_RE = re.compile(r'\bsrc=["\']([^"\']+)["\']', re.I)
RAVOK_HOST_RE = re.compile(r"^(?:[a-z0-9-]+\.)?ravok\.[a-z]{2,}$", re.I)

_CACHE_LOCK = threading.Lock()
_EMBED_CACHE = {}
_MAPPING_LOCK = threading.Lock()
_MAPPING_INDEX = None


def _normalize_slug_tokens(raw_text):
    decoded = unquote(str(raw_text or "")).lower()
    cleaned = re.sub(r"[^a-z0-9]+", " ", decoded).strip()
    return [tok for tok in cleaned.split() if tok]


def _canonical_slug_identity(salt_id):
    return unquote(str(salt_id or "")).strip().lower()


def normalize_mapping_index(raw_pairs):
    """
    Loads raw JSON (key, value) pairs into a whitespace-normalized mapping index
    while detecting duplicate-key merges and per-startEpisode conflicts.
    """
    merged_by_id = {}
    whitespace_keys = []
    duplicate_keys = []

    for raw_key, raw_val in raw_pairs:
        raw_str = str(raw_key)
        clean_key = raw_str.strip()
        if not clean_key:
            continue
        if raw_str != clean_key:
            whitespace_keys.append(raw_str)

        entries = raw_val if isinstance(raw_val, list) else ([raw_val] if isinstance(raw_val, dict) else [])
        valid_entries = []
        for entry in entries:
            if not isinstance(entry, dict):
                continue
            salt_id = str(entry.get("saltId") or "").strip()
            if not salt_id or not SLUG_RE.match(urllib.parse.quote(salt_id, safe="%-._~")):
                continue
            start_ep_raw = entry.get("startEpisode", 1)
            try:
                start_ep = max(1, int(start_ep_raw if start_ep_raw is not None else 1))
            except (TypeError, ValueError):
                continue

            season_raw = entry.get("season", 1)
            season = None
            if season_raw is not None:
                try:
                    season = int(season_raw)
                except (TypeError, ValueError):
                    season = None

            offset = None
            if entry.get("episodeOffset") is not None:
                try:
                    offset = int(entry.get("episodeOffset"))
                except (TypeError, ValueError):
                    offset = None

            valid_entries.append({
                "saltId": salt_id,
                "season": season,
                "startEpisode": start_ep,
                "episodeOffset": offset,
            })

        if clean_key in merged_by_id:
            duplicate_keys.append(clean_key)
            merged_by_id[clean_key].extend(valid_entries)
        else:
            merged_by_id[clean_key] = valid_entries

    conflicts = {}
    normalized_by_id = {}

    for k, entries in merged_by_id.items():
        buckets = {}
        for e in entries:
            st = e["startEpisode"]
            buckets.setdefault(st, []).append(e)

        deduped_list = []
        key_conflicts = []
        for st, group in buckets.items():
            seen_sigs = {}
            distinct = []
            for e in group:
                sig = (_canonical_slug_identity(e["saltId"]), e["season"], e["episodeOffset"])
                if sig not in seen_sigs:
                    seen_sigs[sig] = e
                    distinct.append(e)
                else:
                    # Prefer ASCII/clean slug variant if percent-encoding matches
                    prev = seen_sigs[sig]
                    if "%" in prev["saltId"] and "%" not in e["saltId"]:
                        idx = distinct.index(prev)
                        distinct[idx] = e
                        seen_sigs[sig] = e
            if len(distinct) > 1:
                key_conflicts.append({"startEpisode": st, "candidates": distinct})
            deduped_list.extend(distinct)

        if key_conflicts:
            conflicts[k] = key_conflicts
        normalized_by_id[k] = deduped_list

    return {
        "by_id": normalized_by_id,
        "conflicts": conflicts,
        "whitespace_keys": whitespace_keys,
        "duplicate_keys": duplicate_keys,
    }


def _json_pairs_hook(pairs):
    # Entry dicts carry 'saltId'; top-level mapping maps AniList keys -> arrays/dicts.
    if pairs and "saltId" in {p[0] for p in pairs}:
        return dict(pairs)
    return ("__ROOT_PAIRS__", pairs)


def load_mapping_index(mapping_path=MAPPING_PATH):
    global _MAPPING_INDEX
    with _MAPPING_LOCK:
        if _MAPPING_INDEX is not None and mapping_path == MAPPING_PATH:
            return _MAPPING_INDEX
        if not Path(mapping_path).is_file():
            idx = normalize_mapping_index([])
        else:
            raw_text = Path(mapping_path).read_text(encoding="utf-8")
            parsed = json.loads(raw_text, object_pairs_hook=_json_pairs_hook)
            pairs = parsed[1] if isinstance(parsed, tuple) and parsed[0] == "__ROOT_PAIRS__" else list(parsed.items())
            idx = normalize_mapping_index(pairs)
        if mapping_path == MAPPING_PATH:
            _MAPPING_INDEX = idx
        return idx


def _score_candidate_against_titles(candidate, title="", romaji=""):
    slug_tokens = set(_normalize_slug_tokens(candidate.get("saltId")))
    if not slug_tokens:
        return 0.0
    title_tokens_list = []
    if title:
        title_tokens_list.append(set(_normalize_slug_tokens(title)))
    if romaji:
        title_tokens_list.append(set(_normalize_slug_tokens(romaji)))

    best = 0.0
    for t_tokens in title_tokens_list:
        if not t_tokens:
            continue
        overlap = len(slug_tokens & t_tokens)
        if overlap == 0:
            continue
        # Dice similarity favors specific exact title slug match
        score = (2.0 * overlap) / (len(slug_tokens) + len(t_tokens))
        if score > best:
            best = score
    return best


def pick_animesalt_mapping(index, anilist_id, episode=1, title="", romaji="", anime_format=""):
    """
    Resolves exact mapping for (anilist_id, episode) without substituting unrelated seasons/episodes.
    Returns (mapping_dict, None) on success or (None, (http_status, error_code, error_message)) on failure.
    """
    key = str(int(anilist_id)).strip()
    entries = index.get("by_id", {}).get(key)
    if not entries:
        return None, (
            404,
            "MISSING_MAPPING",
            "No verified AnimeSalt mapping exists for this anime.",
        )

    eligible = [e for e in entries if episode >= e["startEpisode"]]
    if not eligible:
        return None, (
            404,
            "MISSING_EPISODE_MAPPING",
            f"Episode {episode} is outside the verified AnimeSalt mapping range for this season.",
        )

    max_start = max(e["startEpisode"] for e in eligible)
    candidates = [e for e in eligible if e["startEpisode"] == max_start]

    if len(candidates) == 1:
        picked = candidates[0]
    else:
        scored = [
            (cand, _score_candidate_against_titles(cand, title, romaji))
            for cand in candidates
        ]
        scored.sort(key=lambda x: x[1], reverse=True)
        top_cand, top_score = scored[0]
        second_score = scored[1][1]
        if top_score >= 0.45 and top_score > second_score + 0.05:
            picked = top_cand
        else:
            return None, (
                409,
                "CONFLICTING_MAPPING",
                "Conflicting AnimeSalt mappings exist for this AniList ID.",
            )

    start_ep = picked["startEpisode"]
    if picked["episodeOffset"] is not None:
        mapped_ep = episode + int(picked["episodeOffset"])
    else:
        mapped_ep = episode - start_ep + 1

    if mapped_ep < 1:
        return None, (
            404,
            "MISSING_EPISODE_MAPPING",
            "Computed episode number is invalid for this AnimeSalt season mapping.",
        )

    season_raw = picked.get("season")
    is_movie = (season_raw is None or season_raw == 0)
    season = None if is_movie else int(season_raw)

    # Note: Even if an anime format is MOVIE, honor numeric TV season when explicitly mapped as >= 1,
    # otherwise encode movie path for null/0 season entries.
    if str(anime_format or "").upper() == "MOVIE" and season is None:
        is_movie = True

    return {
        "anilistId": int(anilist_id),
        "episode": int(episode),
        "saltId": picked["saltId"],
        "season": season,
        "mappedEpisode": int(mapped_ep),
        "isMovie": is_movie,
    }, None


def _encode_slug_path(salt_id):
    # Preserve valid pre-encoded sequences or clean UTF-8 slug safely
    raw = str(salt_id).strip()
    if "%" in raw:
        return raw
    return urllib.parse.quote(raw, safe="-._~")


def is_authorized_ravok_url(raw_url):
    if not raw_url or not isinstance(raw_url, str):
        return None
    u = raw_url.strip()
    if not u or u.lower() == "about:blank":
        return None
    if u.startswith("//"):
        u = "https:" + u
    try:
        parsed = urlparse(u)
    except ValueError:
        return None
    if parsed.scheme not in ("https", "http"):
        return None
    host = (parsed.hostname or "").lower()
    if not RAVOK_HOST_RE.match(host):
        return None
    if "/video/" not in parsed.path or len(parsed.path.strip("/").split("/")) < 2:
        return None
    normalized = parsed._replace(scheme="https").geturl()
    return normalized


def _extract_attr_src(tag_html):
    m = DATA_SRC_RE.search(tag_html)
    if m and m.group(1).strip().lower() != "about:blank":
        return m.group(1).strip()
    m = SRC_RE.search(tag_html)
    if m and m.group(1).strip().lower() != "about:blank":
        return m.group(1).strip()
    return None


def extract_ravok_embed_from_html(html):
    """Extracts the provider-assigned Ravok iframe URL without touching direct video streams."""
    if not html:
        return None

    # 1. Inspect #options-0 / #opt-0 block first
    m_opt0 = OPT0_RE.search(html)
    if m_opt0:
        for ifr in IFRAME_RE.finditer(m_opt0.group(1)):
            candidate = _extract_attr_src(ifr.group(0))
            auth_url = is_authorized_ravok_url(candidate)
            if auth_url:
                return auth_url

    # 2. Scan all iframes in episode page for authorized Ravok embed URL
    for ifr in IFRAME_RE.finditer(html):
        candidate = _extract_attr_src(ifr.group(0))
        auth_url = is_authorized_ravok_url(candidate)
        if auth_url:
            return auth_url

    return None


def resolve_animesalt_episode(anilist_id, episode=1, title="", romaji="", anime_format="", fetcher=None, index=None):
    """
    Validates, maps, checks TTL cache, and fetches the authorized Ravok embed URL for an episode.
    Returns (status_code, payload_dict).
    """
    mapping_index = index if index is not None else load_mapping_index()
    mapped, err = pick_animesalt_mapping(
        mapping_index,
        anilist_id=anilist_id,
        episode=episode,
        title=title,
        romaji=romaji,
        anime_format=anime_format,
    )
    if err:
        status, code, msg = err
        return status, {"success": False, "errorCode": code, "error": msg}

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
            f"{ANIMESALT_BASE}/anime/{encoded_salt}/",
        ]
    else:
        slug = f"{encoded_salt}-{mapped['season']}x{mapped['mappedEpisode']}"
        candidate_urls = [f"{ANIMESALT_BASE}/episode/{slug}/"]

    def default_fetch(url):
        req = urllib.request.Request(
            url,
            headers={
                "User-Agent": USER_AGENT,
                "Referer": f"{ANIMESALT_BASE}/",
                "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
            },
        )
        with urllib.request.urlopen(req, timeout=UPSTREAM_TIMEOUT_SECONDS) as resp:
            return resp.status, resp.read().decode("utf-8", "ignore")

    do_fetch = fetcher or default_fetch
    saw_timeout = False
    saw_upstream_error = False

    for page_url in candidate_urls:
        try:
            status_code, html = do_fetch(page_url)
        except urllib.error.HTTPError as he:
            if he.code == 404:
                continue
            saw_upstream_error = True
            continue
        except (TimeoutError, socket.timeout):
            saw_timeout = True
            continue
        except urllib.error.URLError as ue:
            if isinstance(ue.reason, (TimeoutError, socket.timeout)):
                saw_timeout = True
            else:
                saw_upstream_error = True
            continue
        except Exception:
            saw_upstream_error = True
            continue

        if status_code != 200 or not html or len(html) < 200:
            if status_code and status_code >= 500:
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

    def do_GET(self):
        parsed = urlparse(self.path)
        if parsed.path == "/api/animesalt/resolve":
            self._handle_animesalt_resolve(parsed)
            return

        # Restrict hidden/internal server files from static exposure
        clean_path = unquote(parsed.path or "/")
        base_name = os.path.basename(clean_path.rstrip("/"))
        if clean_path.startswith("/.") or base_name in ("server.py",):
            self.send_error(403, "Forbidden")
            return

        try:
            super().do_GET()
        except (BrokenPipeError, ConnectionResetError):
            pass

    def _handle_animesalt_resolve(self, parsed):
        qs = parse_qs(parsed.query, keep_blank_values=False)
        raw_id = (qs.get("anilistId") or [""])[0].strip()
        raw_ep = (qs.get("episode") or ["1"])[0].strip()
        title = (qs.get("title") or [""])[0][:200]
        romaji = (qs.get("romaji") or [""])[0][:200]
        anime_format = (qs.get("format") or [""])[0][:24]

        if not raw_id.isdigit() or int(raw_id) <= 0:
            self._send_json(
                400,
                {
                    "success": False,
                    "errorCode": "INVALID_REQUEST",
                    "error": "A valid positive integer anilistId is required.",
                },
            )
            return

        if not raw_ep.isdigit() or int(raw_ep) <= 0:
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
            episode=int(raw_ep),
            title=title,
            romaji=romaji,
            anime_format=anime_format,
        )
        self._send_json(status, payload, max_age=300 if status == 200 else 0)


class ThreadingMadMaxServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def main():
    parser = argparse.ArgumentParser(description="MADMAX Local Server")
    parser.add_argument("--port", type=int, default=int(os.environ.get("PORT", "8000")))
    parser.add_argument("--host", default="127.0.0.1")
    args = parser.parse_args()

    load_mapping_index()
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
