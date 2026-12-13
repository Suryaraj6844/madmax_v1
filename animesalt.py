"""AnimeSalt public catalog metadata. Never fetch players, episode pages or media here."""
from __future__ import annotations

import hashlib
import html
import json
import logging
import os
import re
import subprocess
import sys
import tempfile
import threading
import time
import unicodedata
import xml.etree.ElementTree as ET
from collections import deque
from datetime import date, datetime, timezone
from email.utils import parsedate_to_datetime
from html.parser import HTMLParser
from pathlib import Path
from urllib.parse import unquote, urlparse

BASE = "https://animesalt.cx"
SITEMAP = BASE + "/sitemap_index.xml"
ANILIST = "https://graphql.anilist.co"
SCHEMA = 1
DAY = 86400
TTL = 6 * 3600
SLUG = r"(?:[\w.-]|%[\da-fA-F]{2})+"
MAP = re.compile(re.escape(BASE) + r"/(series|movies)-sitemap(\d*)\.xml")
PAGE = re.compile(re.escape(BASE) + rf"/(series|movies)/({SLUG})/")
SEASON = re.compile(r"\s+(?:season\s+(\d+)|(\d+)(?:st|nd|rd|th)\s+season|s(\d+))$", re.I)
PART = re.compile(r"\b(?:part|cour|recap|special|ova|compilation)\b", re.I)


class Failure(Exception):
    def __init__(self, code, message, status=409):
        super().__init__(message)
        self.code, self.status = code, status


def key(text):
    text = unicodedata.normalize("NFKC", html.unescape(text)).casefold()
    return "".join(c for c in text if c.isalnum())


def digest(obj):
    return hashlib.sha256(json.dumps(obj, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def slug_key(slug):
    return key(unquote(slug))


def valid_slug(slug):
    return (isinstance(slug, str) and re.fullmatch(SLUG, slug) and slug_key(slug)
            and re.fullmatch(r"[\w.\-【】½’×♀☆]+", unquote(slug)))


_LOGGER = logging.getLogger("madmax.animesalt")
if not _LOGGER.handlers:
    _handler = logging.StreamHandler(sys.stderr)
    _handler.setFormatter(logging.Formatter("%(levelname)s %(name)s: %(message)s"))
    _LOGGER.addHandler(_handler)
    _LOGGER.setLevel(logging.INFO)
    _LOGGER.propagate = False

_TLS_CURL_CODES = frozenset({35, 51, 53, 54, 58, 59, 60, 66, 77, 80, 82, 83, 90, 91, 96})
_TRANSPORT_CURL_CODES = frozenset({16, 18, 52, 55, 56, 92})
_LOGGED_HEADERS = ("server", "cf-mitigated", "cf-ray", "retry-after", "content-type")


def _clean_log_text(value, *, limit=160):
    """Strip control characters and bound length for safe single-line logging."""
    if isinstance(value, (bytes, bytearray)):
        value = bytes(value).decode("utf-8", "replace")
    elif not isinstance(value, str):
        return ""
    return re.sub(r"[\x00-\x1f\x7f]+", " ", value).strip()[:limit]


def _safe_url_for_log(url):
    """Retain scheme, host and path only; drop any query or fragment."""
    text = _clean_log_text(url, limit=200)
    try:
        parsed = urlparse(text)
        if parsed.scheme and parsed.netloc:
            return f"{parsed.scheme}://{parsed.netloc}{parsed.path or '/'}"[:160]
    except ValueError:
        pass
    return text[:160]


def classify_curl_error(returncode):
    """Map curl exit codes to DNS, connect, TLS, timeout, transport or generic curl categories."""
    if returncode == 28:
        return "timeout"
    if returncode in (5, 6):
        return "dns"
    if returncode == 7:
        return "connect"
    if returncode in _TLS_CURL_CODES:
        return "tls"
    if returncode in _TRANSPORT_CURL_CODES:
        return "transport"
    return "curl_error"


def split_http_response(raw):
    """Split curl --dump-header output into status code, final headers and body bytes."""
    if not isinstance(raw, (bytes, bytearray)):
        raise ValueError("Invalid HTTP response buffer")
    data = bytes(raw)
    sep = b"\r\n\r\n" if b"\r\n\r\n" in data else b"\n\n"
    headers, found, body = data.partition(sep)
    while found and body.startswith(b"HTTP/"):
        sep = b"\r\n\r\n" if b"\r\n\r\n" in body else b"\n\n"
        headers, found, body = body.partition(sep)
    if not found:
        raise ValueError("Missing HTTP header terminator")
    parts = headers.split(None, 2)
    if len(parts) < 2 or not parts[1].isascii() or not parts[1].isdigit():
        raise ValueError("Malformed HTTP status line")
    status = int(parts[1])
    if not 100 <= status <= 599:
        raise ValueError("Out-of-range HTTP status")
    return status, headers, body


def header_summary(headers):
    """Extract an allowlist of sanitized diagnostic HTTP response headers."""
    if not isinstance(headers, (bytes, bytearray)):
        return {}
    fields = {}
    for line in bytes(headers).decode("latin1").splitlines()[1:]:
        name, sep, value = line.partition(":")
        if sep:
            fields[name.strip().lower()] = value.strip()
    summary = {}
    for name in _LOGGED_HEADERS:
        val = _clean_log_text(fields.get(name, ""), limit=80)
        if val:
            summary[name.replace("-", "_")] = val
    if "location" in fields:
        loc = _safe_url_for_log(fields["location"])
        if loc:
            summary["location"] = loc
    return summary


def log_upstream_failure(*, stage, category, url="", **fields):
    """Emit one sanitized diagnostic warning for an AnimeSalt upstream failure."""
    ordered = [f"stage={_clean_log_text(stage, limit=32)}", f"category={_clean_log_text(category, limit=32)}"]
    if url:
        ordered.append(f"url={_safe_url_for_log(url)}")
    for name, value in fields.items():
        if value is None or value == "" or value == b"":
            continue
        if isinstance(value, int) and not isinstance(value, bool):
            text = str(value)
        else:
            raw = value if isinstance(value, (bytes, bytearray, str)) else str(value)
            text = _clean_log_text(raw, limit=200)
        if text:
            ordered.append(f"{name}={text}")
    _LOGGER.warning("AnimeSalt upstream failure %s", " ".join(ordered))


class PublicMetadata:
    """Only the advertised sitemap, public catalog entries and AniList anime metadata."""
    def __init__(self):
        self.lock = threading.Lock()
        self.calls = deque()
        self.resume = {}

    def __call__(self, url, query=None):
        if not ((query and url == ANILIST) or (query is None and
                (url == SITEMAP or MAP.fullmatch(url) or PAGE.fullmatch(url)))):
            raise ValueError("Unexpected metadata destination")
        origin = ANILIST if query else BASE
        with self.lock:
            now = time.monotonic()
            while self.calls and self.calls[0] <= now - 60:
                self.calls.popleft()
            if self.resume.get(origin, 0) > now or len(self.calls) >= 20:
                raise Failure("CATALOG_RATE_LIMITED", "Metadata requests paused. Retry later.", 503)
            self.calls.append(now)
        args = ["curl", "-q", "--silent", "--show-error", "--max-time", "3", "--max-filesize",
                "4000000", "--dump-header", "-", "--user-agent", "MadMaxCatalog/1.0"]
        if query:
            args += ["-H", "Content-Type: application/json", "--data", json.dumps(query)]
        try:
            result = subprocess.run([*args, url], timeout=4, capture_output=True)
            if result.returncode == 28:
                log_upstream_failure(stage="catalog", category="timeout", url=url, curl_rc=28, stderr=result.stderr)
                raise Failure("PROVIDER_TIMEOUT", "Catalog metadata request timed out.", 504)
            result.check_returncode()
        except FileNotFoundError:
            log_upstream_failure(stage="catalog", category="missing_dependency", url=url, dep="curl")
            raise
        except subprocess.TimeoutExpired as exc:
            log_upstream_failure(stage="catalog", category="timeout", url=url, stderr=getattr(exc, "stderr", b""))
            raise
        except subprocess.CalledProcessError as exc:
            log_upstream_failure(
                stage="catalog",
                category=classify_curl_error(exc.returncode),
                url=url,
                curl_rc=exc.returncode,
                stderr=exc.stderr,
            )
            raise
        status, headers, body = split_http_response(result.stdout)
        meta = header_summary(headers)
        if status in (403, 429, 503):
            log_upstream_failure(stage="catalog", category="http_status", url=url, http_status=status, curl_rc=0,
                                 body_len=len(body), **meta)
            retry = re.search(rb"(?im)^retry-after:\s*([^\r\n]+)", headers)
            wait = 3600 if status == 403 else 120
            if retry:
                value = retry[1].decode().strip()
                try:
                    delay = int(value) if value.isdigit() else parsedate_to_datetime(value).timestamp() - time.time()
                    wait = max(wait, delay)
                except (ValueError, OverflowError):
                    pass
            with self.lock:
                self.resume[origin] = max(self.resume.get(origin, 0), time.monotonic() + wait)
            raise Failure("CATALOG_RATE_LIMITED", "Metadata access paused by provider.", 503)
        if status != 200:
            log_upstream_failure(stage="catalog", category="http_status", url=url, http_status=status, curl_rc=0,
                                 body_len=len(body), **meta)
            raise Failure("CATALOG_UNAVAILABLE", "Catalog metadata unavailable.", 503)
        return body.decode("utf-8")


def locations(xml, root, tag):
    if "<!DOCTYPE" in xml or "<!ENTITY" in xml:
        raise ValueError("Unsupported sitemap declaration")
    tree = ET.fromstring(xml)
    if tree.tag.split("}")[-1] != root:
        raise ValueError("Invalid sitemap")
    rows = tree.findall("{*}" + tag)
    if not rows:
        raise ValueError("Empty sitemap")
    return [row.findtext("{*}loc", "") for row in rows]


def sync(fetch, pause):
    maps = [url for url in locations(fetch(SITEMAP), "sitemapindex", "sitemap") if MAP.fullmatch(url)]
    if not maps or len(set(maps)) != len(maps) or len(maps) > 16:
        raise ValueError("Incomplete or oversized sitemap index")
    catalog = {"series": [], "movies": []}
    for kind in catalog:
        pages = sorted(int(m[2] or 1) for m in map(MAP.fullmatch, maps) if m[1] == kind)
        if not pages or pages != list(range(1, len(pages) + 1)):
            raise ValueError("Missing catalog sitemap")
    for url in maps:
        pause(2)
        kind = MAP.fullmatch(url)[1]
        for location in locations(fetch(url), "urlset", "url"):
            if location == f"{BASE}/{kind}/":
                continue  # Archive landing page, not a catalog record.
            match = PAGE.fullmatch(location)
            if not match or match[1] != kind:
                raise ValueError("Unexpected catalog URL")
            catalog[kind].append(match[2])
    for kind, slugs in catalog.items():
        if not slugs or len(slugs) != len(set(slugs)):
            raise ValueError("Empty or duplicate catalog entries")
        catalog[kind] = sorted(slugs)
    return catalog


class Listing(HTMLParser):
    """Read public heading, release label, visible season totals and declared links."""
    def __init__(self):
        super().__init__()
        self.canonical, self.titles, self.years, self.seasons, self.links = [], [], [], {}, set()
        self.heading = self.season = False
        self.div = 0
        self.text = []

    def handle_starttag(self, tag, attrs):
        fields = dict(attrs)
        if tag == "link" and fields.get("rel") == "canonical":
            self.canonical.append(fields.get("href"))
        if tag == "h1":
            self.heading, self.text = True, []
        if tag == "div":
            self.div += 1
        if tag == "a":
            self.links.add(fields.get("href"))
            if "season-btn" in fields.get("class", "").split():
                self.season, self.text = int(fields["data-season"]), []

    def handle_data(self, text):
        if self.heading or self.season:
            self.text.append(text)
        elif self.div and re.fullmatch(r"(?:19|20)\d\d", text.strip()):
            self.years.append(int(text))

    def handle_endtag(self, tag):
        if tag == "div":
            self.div = max(0, self.div - 1)
        if tag == "h1" and self.heading:
            self.titles.append("".join(self.text).strip())
            self.heading = False
        if tag == "a" and self.season:
            m = re.fullmatch(r"Season\s+(\d+)\s*•\s*(\d+)\s*[-–]\s*(\d+)\s*\((\d+)\)",
                             "".join(self.text).strip(), re.I)
            if not m or int(m[1]) != self.season or self.season in self.seasons:
                raise ValueError("Ambiguous provider season label")
            self.seasons[self.season] = tuple(map(int, m.groups()[1:]))
            self.season = False


def metadata(fetch, ani, today):
    query = """query ($id: Int!) {
      Media(id: $id, type: ANIME) {
        id idMal type title { english romaji native } format episodes status
        startDate { year month day } nextAiringEpisode { episode }
        relations { edges { relationType node { id type } } }
      }
    }"""
    result = json.loads(fetch(ANILIST, {"query": query, "variables": {"id": ani}}))
    if result.get("errors"):
        raise Failure("METADATA_UNAVAILABLE", "AniList could not verify this entry.", 503)
    media = result["data"]["Media"]
    if not media or media["type"] != "ANIME" or type(media["id"]) is not int or media["id"] != ani:
        raise Failure("MISMATCHED_IDENTITY", "Expected the requested AniList anime.")
    if media.get("idMal") is not None and (type(media["idMal"]) is not int or media["idMal"] <= 0):
        raise Failure("MISMATCHED_IDENTITY", "Malformed MAL cross-reference.")
    if media["format"] not in ("TV", "TV_SHORT", "ONA", "MOVIE"):
        raise Failure("INCONCLUSIVE_MAPPING", "This edition needs a reviewed placement.")
    start = media["startDate"]
    if not all(type(start.get(field)) is int for field in ("year", "month", "day")):
        raise Failure("INCONCLUSIVE_MAPPING", "Incomplete release date.")
    premiere = date(start["year"], start["month"], start["day"])
    if premiere > today or media["status"] not in ("RELEASING", "FINISHED"):
        raise Failure("UNRELEASED", "No confirmed anime release yet.", 404)
    count = media["episodes"]
    if type(count) is not int or count <= 0:
        raise Failure("INCONCLUSIVE_MAPPING", "Episode boundaries are not established.")
    return media, premiere


def identify(media, premiere, seed, catalog):
    titles = [t for t in media["title"].values() if t]
    if not titles or any(PART.search(t) for t in titles):
        raise Failure("INCONCLUSIVE_MAPPING", "Parts and special editions require review.")
    seasons, names, numbered = set(), set(), set()
    for title in titles:
        match = SEASON.search(title)
        if match:
            seasons.add(int(next(x for x in match.groups() if x)))
            numbered.add(key(title[:match.start()].strip(" :–-")))
        names.add(key(SEASON.sub("", title).strip(" :–-")))
    if len(seasons) > 1 or not all(names):
        raise Failure("CONFLICTING_MAPPING", "Incompatible season aliases.")
    movie = media["format"] == "MOVIE"
    season = next(iter(seasons), 1)
    previous = [str(e["node"]["id"]) for e in media["relations"]["edges"]
                if e["relationType"] == "PREQUEL" and e["node"]["type"] == "ANIME"]
    if season > 1:
        if movie or len(previous) != 1:
            raise Failure("INCONCLUSIVE_MAPPING", "No unique preceding season.")
        prior = seed["evidence"].get(previous[0])
        if (not prior or previous[0] not in seed["by_id"] or prior["format"] not in ("TV", "TV_SHORT", "ONA")
                or not any(r[0] == season - 1 for r in prior["ranges"])
                or prior["year"] > premiere.year
                or not numbered.intersection(key(SEASON.sub("", t)) for t in (prior["title"], prior.get("romaji") or ""))):
            raise Failure("INCONCLUSIVE_MAPPING", "No trusted match for the preceding season.")
        slug = prior["slug"]
        roots = {v["year"] for k, v in seed["evidence"].items()
                 if k in seed["by_id"] and v["slug"] == slug and any(r[0] == 1 for r in v["ranges"])}
        if len(roots) != 1:
            raise Failure("INCONCLUSIVE_MAPPING", "No unique series premiere.")
        return slug, season, next(iter(roots)), numbered, previous[0]
    if previous or season != 1 or (movie and media["episodes"] != 1):
        raise Failure("INCONCLUSIVE_MAPPING", "Unverified sequel or movie numbering.")
    if not catalog:
        raise Failure("CATALOG_UNAVAILABLE", "AnimeSalt catalog has not been synchronized.", 503)
    options = [s for s in catalog["movies" if movie else "series"] if slug_key(s) in names]
    if not options:
        raise Failure("MISSING_MAPPING", "No exact AnimeSalt catalog candidate.", 404)
    if len(options) != 1:
        raise Failure("CONFLICTING_MAPPING", "Multiple AnimeSalt title candidates.")
    if not valid_slug(options[0]):
        raise Failure("INCONCLUSIVE_MAPPING", "Unsupported AnimeSalt path.")
    return options[0], None if movie else 1, premiere.year, names, None


def unique_debut(fetch, media, year, title):
    """A new slug has no reviewed ID anchor. Reject incomplete or ambiguous search results."""
    query = """query ($title: String!) {
      Page(perPage: 25) {
        pageInfo { hasNextPage }
        media(type: ANIME, search: $title) { id title { english romaji native } startDate { year } format }
      }
    }"""
    result = json.loads(fetch(ANILIST, {"query": query, "variables": {"title": title}}))
    if result.get("errors"):
        raise Failure("METADATA_UNAVAILABLE", "AniList title verification failed.", 503)
    page = result["data"]["Page"]
    matches = {item["id"] for item in page["media"]
               if item["startDate"]["year"] in (None, year)
               and (item["format"] == "MOVIE") == (media["format"] == "MOVIE")
               and key(title) in {key(t) for t in item["title"].values() if t}}
    if page["pageInfo"]["hasNextPage"] is not False or matches != {media["id"]}:
        raise Failure("CONFLICTING_MAPPING", "No unique title, format and year match.")


def discover(fetch, ani, seed, catalog, today):
    media, premiere = metadata(fetch, ani, today)
    slug, season, year, names, prior = identify(media, premiere, seed, catalog)
    kind = "movies" if season is None else "series"
    url = f"{BASE}/{kind}/{slug}/"
    listing = Listing()
    listing.feed(fetch(url))
    listing.close()
    if (listing.canonical != [url] or len(listing.titles) != 1
            or key(listing.titles[0]) not in names or set(listing.years) != {year}):
        raise Failure("MISMATCHED_IDENTITY", "Catalog title, canonical URL or premiere year disagrees.")
    end = 1
    if season is not None:
        if season not in listing.seasons:
            raise Failure("MISSING_MAPPING", "This season is not in the public listing.", 404)
        first, end, count = listing.seasons[season]
        if first != 1 or end != count or count < 1 or end > media["episodes"]:
            raise Failure("INCONCLUSIVE_MAPPING", "Season numbering requires a reviewed offset.")
        if f"{BASE}/episode/{slug}-{season}x{end}/" not in listing.links:
            raise Failure("INCONCLUSIVE_MAPPING", "Public listing does not confirm this season boundary.")
        if prior:
            ranges = seed["by_id"][prior]
            if (len(ranges) != 1 or ranges[0]["startEpisode"] != 1 or ranges[0]["episodeOffset"] != 0
                    or listing.seasons.get(season - 1) != (1, ranges[0]["endEpisode"], ranges[0]["endEpisode"])):
                raise Failure("CONFLICTING_MAPPING", "Previous season numbering cannot be corroborated.")
        elif len(listing.seasons) > 1 and end != media["episodes"]:
            raise Failure("INCONCLUSIVE_MAPPING", "Incomplete season in a multi-season listing.")
    if not prior:
        unique_debut(fetch, media, year, listing.titles[0])
    upcoming = media.get("nextAiringEpisode")
    if upcoming:
        end = min(end, upcoming["episode"] - 1)
    if end < 1:
        raise Failure("UNRELEASED", "No released episodes confirmed.", 404)
    # No inferred continuation, episode subtraction, or automatic split-cour offsets.
    return dict(type="ANIME", title=media["title"].get("english") or media["title"]["romaji"],
                romaji=media["title"].get("romaji") or "", year=premiere.year, format=media["format"],
                episodes=media["episodes"], slug=slug, ranges=[[season, 1, end, 0]],
                premiere=premiere.isoformat(), malId=media.get("idMal"), prequel=prior,
                source=url, authority=ANILIST, catalogYear=year)


def read(path):
    try:
        data = json.loads(path.read_text(encoding="utf8"))
        if (type(data["version"]) is int and data["version"] == SCHEMA
                and isinstance(data["payload"], dict) and digest(data["payload"]) == data["sha256"]):
            return data["payload"]
    except (OSError, ValueError, KeyError, TypeError):
        pass
    return {}


def publish(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, delete=False) as tmp:
        try:
            json.dump(dict(version=SCHEMA, sha256=digest(data), payload=data), tmp)
            tmp.flush()
            os.fsync(tmp.fileno())
            tmp.close()
            os.replace(tmp.name, path)
        finally:
            Path(tmp.name).unlink(missing_ok=True)


class Catalog:
    """A reviewed, immutable base plus an expiring, reproducible evidence overlay."""
    def __init__(self, seed, normalize, directory=None, fetch=None, clock=time.time):
        self.seed, self.normalize, self.clock = seed, normalize, clock
        self.fetch = fetch or PublicMetadata()
        self.directory = Path(directory or os.getenv("ANIMESALT_CACHE_DIR") or
                              Path(os.getenv("XDG_CACHE_HOME") or Path.home() / ".cache") / "madmax/animesalt")
        self.lock = threading.Lock()
        self.lookup_lock = threading.Lock()
        self.negative = {}
        self.seed_hash = digest([seed["by_id"], seed["evidence"]])
        self.snapshot = read(self.directory / "catalog.json")
        self.records = read(self.directory / "verified.json")
        self.last_error = None

    def fresh(self, record, ttl):
        return (isinstance(record, dict) and type(record.get("checked")) is int
                and 0 <= self.clock() - record["checked"] < ttl)

    def refresh(self, pause=time.sleep):
        pages = sync(self.fetch, pause)
        snapshot = dict(checked=int(self.clock()), pages=pages, source=SITEMAP)
        with self.lock:
            publish(self.directory / "catalog.json", snapshot)
            self.snapshot = snapshot
            self.negative.clear()
            self.last_error = None

    def start(self):
        def worker():
            while True:
                if not self.fresh(self.snapshot, DAY):
                    try:
                        self.refresh()
                    except (Failure, OSError, subprocess.SubprocessError, ValueError, ET.ParseError) as exc:
                        self.last_error = str(exc)
                        if not isinstance(exc, (Failure, subprocess.SubprocessError)):
                            log_upstream_failure(
                                stage="catalog_sync",
                                category="parse_error" if isinstance(exc, (ValueError, ET.ParseError)) else "os_error",
                                url=SITEMAP,
                                err=type(exc).__name__,
                            )
                time.sleep(3600)
        threading.Thread(target=worker, daemon=True, name="animesalt-catalog").start()

    def revision(self):
        return digest([SCHEMA, self.seed_hash, self.snapshot.get("pages")])

    def active(self):
        revision = self.revision()
        current = {k: v for k, v in self.records.items() if self.fresh(v, TTL)
                   and v.get("revision") == revision and k not in self.seed["by_id"]}
        # A discovered sequel cannot outlive the evidence for its predecessor.
        return {k: v for k, v in current.items() if type(v.get("expires")) is int
                and self.clock() < v["expires"] <= v["checked"] + TTL}

    def checked_index(self, records):
        pairs = list(self.seed["by_id"].items())
        evidence = dict(self.seed["evidence"])
        for k, row in records.items():
            evidence[k] = row
            pairs.append((k, [dict(saltId=row["slug"], season=s, startEpisode=a, endEpisode=b,
                                   episodeOffset=o) for s, a, b, o in row["ranges"]]))
        # Cross-check every destination interval, including collisions with the seed.
        return self.normalize(pairs, evidence)

    def lookup(self, ani):
        k = str(ani)
        if k in self.seed["by_id"] or k in self.seed["conflicts"]:
            return self.seed
        if not self.lookup_lock.acquire(timeout=2):
            raise Failure("CATALOG_BUSY", "Another catalog lookup is in progress.", 503)
        try:
            with self.lock:
                records = self.active()
                if k in records:
                    return self.checked_index(records)
                miss = self.negative.get(k)
                if miss and self.clock() < miss[0]:
                    raise Failure(*miss[1])
                snapshot = self.snapshot
                revision = self.revision()
            pages = snapshot.get("pages") if self.fresh(snapshot, DAY) else None
            try:
                trusted = self.checked_index(records) if records else self.seed
                today = datetime.fromtimestamp(self.clock(), timezone.utc).date()
                proof = discover(self.fetch, ani, trusted, pages, today)
            except Failure as exc:
                if exc.code == "CATALOG_UNAVAILABLE" and snapshot and not pages:
                    raise Failure("STALE_CATALOG", "AnimeSalt catalog refresh required.", 503) from exc
                if exc.status < 500:
                    with self.lock:
                        if len(self.negative) >= 256:
                            self.negative.pop(next(iter(self.negative)))
                        self.negative[k] = self.clock() + 300, (exc.code, str(exc), exc.status)
                raise
            with self.lock:
                if revision != self.revision():
                    raise Failure("STALE_CATALOG", "Catalog changed during identity verification.", 503)
                checked_at = int(self.clock())
                expires = checked_at + TTL
                if proof["prequel"] in records:
                    expires = min(expires, records[proof["prequel"]]["expires"])
                if expires <= checked_at:
                    raise Failure("STALE_CATALOG", "Prequel evidence has expired.", 503)
                proof.update(checked=checked_at, expires=expires, revision=revision)
                records[k] = proof
                checked = self.checked_index(records)
                if k in checked["conflicts"]:
                    # Quarantine both new claims rather than privileging the first lookup.
                    collisions = set(checked["conflicts"]) & self.records.keys()
                    if collisions:
                        for other in collisions | {k}:
                            self.negative[other] = checked_at + TTL, (
                                "CONFLICTING_MAPPING", "Conflicting catalog identities.", 409)
                        remaining = {i: v for i, v in records.items() if i not in collisions and i != k}
                        publish(self.directory / "verified.json", remaining)
                        self.records = remaining
                    raise Failure("CONFLICTING_MAPPING", "Provider episode range conflicts with an existing mapping.")
                publish(self.directory / "verified.json", records)
                self.records = records
                return checked
        except (TimeoutError, subprocess.TimeoutExpired) as exc:
            raise Failure("PROVIDER_TIMEOUT", "Catalog lookup timed out.", 504) from exc
        except (ValueError, KeyError, TypeError, AttributeError, IndexError, OSError, subprocess.SubprocessError) as exc:
            raise Failure("CATALOG_UNAVAILABLE", "Cannot verify AnimeSalt catalog metadata.", 503) from exc
        finally:
            self.lookup_lock.release()

    def diagnostics(self):
        with self.lock:
            pages = self.snapshot.get("pages", {})
            records = self.active()
            checked = self.checked_index(records)
            reviewed = {r["slug"] for r in self.seed["evidence"].values()}
            urls = {s for group in pages.values() for s in group}
            return dict(reviewedIds=len(self.seed["by_id"]), reviewedSlugs=len(reviewed),
                        discoveredIds=len(records), catalogPages=sum(map(len, pages.values())),
                        catalogChecked=self.snapshot.get("checked"), catalogFresh=self.fresh(self.snapshot, DAY),
                        catalogUnmatched=len(urls - reviewed - {r["slug"] for r in records.values()}),
                        unsupportedPaths=sum(not valid_slug(s) for s in urls),
                        staleIds=len(self.records)-len(records), rejected=checked["conflicts"],
                        lastError=self.last_error)
