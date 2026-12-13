"""Persistent AniList and MAL indexes for https://anikotoapi.site/recent-anime."""
from __future__ import annotations

import json
import os
import re
import subprocess
import tempfile
import threading
import time
from collections import deque
from dataclasses import dataclass
from email.utils import parsedate_to_datetime
from pathlib import Path

SEED = Path(__file__).with_name("anikoto-index.json")
INDEX = Path(os.getenv("ANIKOTO_INDEX_PATH", Path(tempfile.gettempdir()) / "madmax-anikoto.json"))
REFRESH = 6 * 3600
FULL_REFRESH = 7 * 86400
_lock = threading.Lock()
_calls = deque()
_resume = 0


class CatalogIndex(dict):
    """Keep the original AniList lookup API and publish both directions together."""

    def __init__(self):
        super().__init__()
        self.by_mal = {}


_index = CatalogIndex()
_metadata_calls = deque()
_metadata_resume = 0


@dataclass(frozen=True)
class Placement:
    series: int
    upstream_ani: int | None
    upstream_mal: int
    local_mal: int | None
    title: str
    count: int
    first: int
    last: int
    offset: int


# Verified against the public /series episode lists. Re-check each placement
# at lookup time so a catalog split or reassignment invalidates the override.
PLACEMENTS = {
    99147: Placement(1585, 99147, 35760, 35760, "Attack on Titan Season 3", 22, 1, 12, 0),
    104578: Placement(1585, 99147, 35760, 38524, "Attack on Titan Season 3", 22, 1, 10, 12),
    146984: Placement(6476, 146984, 51535, 51535, "Attack on Titan: The Final Season Part 3", 2, 1, 1, 0),
    162314: Placement(6476, 146984, 51535, None, "Attack on Titan: The Final Season Part 3", 2, 1, 1, 1),
    # The catalog's AniList-tagged record is the Sibling's Bond compilation.
    101922: Placement(1551, None, 38000, 38000, "Demon Slayer: Kimetsu no Yaiba", 26, 1, 26, 0),
    # AniList's 13-episode count includes the Guardian Fitz special (episode 0)
    # first. This player starts at The Brokenhearted Mage.
    146065: Placement(6537, 146065, 51179, 51179, "Mushoku Tensei: Jobless Reincarnation Season 2", 12, 2, 13, -1),
}


class RateLimited(Exception):
    pass


def request(path):
    with _lock:
        now = time.monotonic()
        while _calls and now - _calls[0] >= 120:
            _calls.popleft()
        if now < _resume or len(_calls) >= 48:
            raise RateLimited
        _calls.append(now)
    payload = _request_json("https://anikotoapi.site" + path)
    if payload["ok"] is not True:
        raise ValueError("Anikoto API error")
    return payload


def _request_json(url, *, query=None, timeout=7):
    global _resume, _metadata_resume
    args = ["-H", "Content-Type: application/json", "--data", json.dumps(query)] if query else []
    result = subprocess.run(
        ["curl", "-q", "--silent", "--show-error", "--max-time", str(timeout),
         "--dump-header", "-", *args, url],
        capture_output=True, timeout=timeout + 1,
    )
    if result.returncode == 28:
        raise TimeoutError
    result.check_returncode()
    headers, _, body = result.stdout.partition(b"\r\n\r\n")
    while body.startswith(b"HTTP/"):
        headers, _, body = body.partition(b"\r\n\r\n")
    status = int(headers.split()[1])
    if status in (429, 503, 403):
        delay = 3600 if status == 403 else 120
        retry = re.search(rb"(?im)^retry-after:\s*([^\r\n]+)", headers)
        if retry:
            value = retry[1].decode().strip()
            try:
                wait = int(value) if value.isdigit() else parsedate_to_datetime(value).timestamp() - time.time()
                delay = max(delay, wait)
            except (ValueError, OverflowError):
                pass
        with _lock:
            if query:
                _metadata_resume = max(_metadata_resume, time.monotonic() + delay)
            else:
                _resume = max(_resume, time.monotonic() + delay)
        raise RateLimited
    if status != 200:
        raise OSError("Anikoto HTTP error")
    return json.loads(body)


_MEDIA_FIELDS = """id idMal format title { english romaji native } synonyms
                   startDate { year month day } season episodes"""


def _metadata(query, variables):
    with _lock:
        now = time.monotonic()
        while _metadata_calls and now - _metadata_calls[0] >= 60:
            _metadata_calls.popleft()
        if now < _metadata_resume or len(_metadata_calls) >= 20:
            raise RateLimited
        _metadata_calls.append(now)
    response = _request_json("https://graphql.anilist.co", timeout=4, query={
        "query": query.replace("MEDIA_FIELDS", _MEDIA_FIELDS), "variables": variables
    })
    if response.get("errors"):
        raise ValueError("AniList metadata unavailable")
    return response["data"]


def request_mal_identity(mal_id):
    """Only a unique anime cross-reference can establish a MAL identity."""
    data = _metadata("""query ($mal: Int!) {
      Page(perPage: 2) { media(type: ANIME, idMal: $mal) { MEDIA_FIELDS } }
    }""", {"mal": mal_id})
    records = data["Page"]["media"]
    if not isinstance(records, list):
        raise ValueError("Invalid AniList result")
    if len(records) != 1 or positive(records[0]["idMal"]) != mal_id:
        return None
    return records[0]


def request_anilist_identity(anilist_id):
    data = _metadata("""query ($id: Int!) {
      Media(id: $id, type: ANIME) { MEDIA_FIELDS }
    }""", {"id": anilist_id})
    media = data["Media"]
    if media is None or positive(media["id"]) != anilist_id:
        return None
    return media


def positive(value):
    if isinstance(value, bool) or not re.fullmatch(r"[1-9][0-9]{0,9}", str(value)):
        raise ValueError("Invalid catalog ID")
    return int(value)


def optional_positive(value):
    """Validate an optional ID; numeric zero is invalid, not absent."""
    return None if value is None else positive(value)


def upstream_optional_id(value):
    """Treat absent upstream IDs (null or empty string) as no ID."""
    return None if value is None or value == "" else optional_positive(value)


def build_index(rows):
    """Each row is [provider ID, AniList ID or null, MAL ID or null]."""
    seen = set()
    index = CatalogIndex()
    for series, ani, mal in rows:
        series = positive(series)
        if series in seen:
            raise ValueError("Duplicate provider ID")
        seen.add(series)
        ani = optional_positive(ani)
        mal = optional_positive(mal)
        if ani:
            index.setdefault(ani, []).append((series, mal))
        if mal:
            index.by_mal.setdefault(mal, []).append((series, ani))
    if not index and not index.by_mal:
        raise ValueError("Empty Anikoto index")
    return index


def synchronize(previous, fetch=request, pause=time.sleep):
    # Stop after crossing the last known update watermark. Periodic full scans
    # also reconcile deletions and changes to older records.
    now = int(time.time())
    full = not previous or now - previous["full"] >= FULL_REFRESH
    watermark = "" if full else previous.get("watermark", "")
    newest = watermark
    rows = {}
    page = 1
    while True:
        payload = fetch(f"/recent-anime?page={page}&per_page=100")
        paging = payload["pagination"]
        batch = payload["data"]
        if page == 1:
            total = positive(paging["total"])
            size = positive(paging["per_page"])
            pages = (total + size - 1) // size
        # JSON booleans are Python ints, so reject them explicitly before the
        # numeric comparisons; otherwise page=True can masquerade as page 1.
        if (any(isinstance(paging[name], bool)
                for name in ("page", "total", "per_page", "total_pages"))
                or paging["page"] != page or paging["total_pages"] != pages
                or paging["total"] != total
                or positive(paging["per_page"]) != size
                or len(batch) != min(size, total - (page - 1) * size)):
            raise ValueError("Incomplete Anikoto pagination")
        for row in batch:
            series = positive(row["id"])
            updated = row["updated_at"]
            if not re.fullmatch(r"\d{4}-\d{2}-\d{2}(?: \d{2}:\d{2}:\d{2})?", updated):
                raise ValueError("Invalid Anikoto update timestamp")
            parsed = [series, upstream_optional_id(row.get("ani_id")),
                      upstream_optional_id(row.get("mal_id"))]
            if series in rows:
                if rows[series] != parsed:
                    raise ValueError("Catalog changed during pagination")
            else:
                rows[series] = parsed
            newest = max(newest, updated)
        if page == pages:
            full = True
            break
        # Equal timestamps can span a page boundary; only stop once no row on
        # the page is at or beyond the watermark.
        if watermark and all(row["updated_at"] < watermark for row in batch):
            for old in previous["rows"]:
                rows.setdefault(old[0], old)
            break
        page += 1
        pause(3.2)
    return {"updated": now, "full": now if full else previous["full"],
            "watermark": newest, "rows": list(rows.values())}


def publish(snapshot, path):
    global _index
    index = build_index(snapshot["rows"])
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, mode="w", delete=False) as tmp:
        try:
            json.dump(snapshot, tmp, separators=(",", ":"))
            tmp.flush()
            os.fsync(tmp.fileno())
            tmp.close()
            os.replace(tmp.name, path)
        finally:
            Path(tmp.name).unlink(missing_ok=True)
    _index = index


def _load_initial(seed_path=None, index_path=None):
    """Load the bundled index unless a newer saved snapshot is valid."""
    seed_path = SEED if seed_path is None else seed_path
    index_path = INDEX if index_path is None else index_path
    seed = json.loads(Path(seed_path).read_text())
    index = build_index(seed["rows"])
    try:
        saved = json.loads(Path(index_path).read_text())
        watermark = saved.get("watermark")
        updated = saved["updated"]
        full = saved["full"]
        # JSON booleans are Python ints; only real numeric timestamps count.
        if (isinstance(updated, (int, float)) and not isinstance(updated, bool)
                and isinstance(full, (int, float)) and not isinstance(full, bool)
                and seed["updated"] < updated <= time.time()
                and 0 < full <= updated
                and isinstance(watermark, str)
                and (not watermark or re.fullmatch(
                    r"\d{4}-\d{2}-\d{2}(?: \d{2}:\d{2}:\d{2})?", watermark))):
            index = build_index(saved["rows"])
            seed = saved
    except (OSError, ValueError, TypeError, KeyError, AttributeError):
        pass
    return seed, index


def start():
    global _index
    seed, _index = _load_initial()

    def worker(snapshot):
        delay = 120
        while True:
            time.sleep(max(0, snapshot["updated"] + REFRESH - time.time()))
            try:
                updated = synchronize(snapshot)
                publish(updated, INDEX)
                snapshot = updated
                delay = 120
            except (RateLimited, OSError, ValueError, TypeError, KeyError, IndexError,
                    subprocess.SubprocessError, AttributeError) as exc:
                print(f"Anikoto sync deferred ({type(exc).__name__})", flush=True)
                time.sleep(delay)
                delay = min(REFRESH, delay * 2)

    threading.Thread(target=worker, args=(seed,), daemon=True).start()


def lookup(anilist_id):
    return _index.get(int(anilist_id), [])


def catalog():
    """Pin one published snapshot for all lookups in a request."""
    return _index


def lookup_ids(anilist_id, mal_id):
    index = catalog()
    return index.get(anilist_id, []), index.by_mal.get(mal_id, [])
