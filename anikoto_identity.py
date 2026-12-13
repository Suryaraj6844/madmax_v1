"""Evidence policy for Anikoto. No I/O, catalog mutations or player selection."""
from __future__ import annotations

import html
import calendar
import re
import unicodedata
from dataclasses import dataclass
from datetime import date, datetime

from anikoto import positive, upstream_optional_id


@dataclass(frozen=True)
class Candidate:
    series: int
    ani: int | None
    mal: int | None

    @classmethod
    def from_series(cls, anime):
        return cls(positive(anime["id"]), upstream_optional_id(anime.get("ani_id")),
                   upstream_optional_id(anime.get("mal_id")))


_ABSENT = {"", "?", "unknown", "not available", "n/a"}
_SEASONS = ("WINTER", "SPRING", "SUMMER", "FALL")
_FORMATS = {"TV": "series", "TV_SHORT": "series", "ONA": "series",
            "TV SPECIAL": "special", "SPECIAL": "special", "OVA": "ova",
            "MOVIE": "movie", "MUSIC": "music"}
_EDITION = re.compile(r"\b(uncensored|uncen|uncut|recap|director['’]?s cut|extended edition)\b")
_MEDIUM_TAG = re.compile(r"[\[(]\s*(ova|movie|special)\s*[\])]")
_PART = re.compile(r"\b(season|part|cour)\s*0*([0-9]+)\b")


def _text(value):
    if value is None:
        return ""
    if not isinstance(value, str):
        raise ValueError("Malformed identity text")
    return unicodedata.normalize("NFKC", html.unescape(value)).casefold().strip()


@dataclass(frozen=True)
class Title:
    key: str
    parts: frozenset
    editions: frozenset


def _titles(values):
    """Keep edition markers attached to the title that supplied them."""
    result = set()
    for value in values:
        text = _text(value)
        editions = frozenset(_EDITION.findall(text) + _MEDIUM_TAG.findall(text))
        text = re.sub(r"\(\s*(tv|sub|dub)\s*\)", " ", text)
        text = re.sub(r"\b(\d+)(?:st|nd|rd|th)\s+(season|part|cour)\b", r"\2 \1", text)
        text = re.sub(r"\bs(\d+)\b", r"season \1", text)
        text = _PART.sub(r"\1 \2", text)
        key = "".join(c for c in text if c.isalnum())
        if key:
            result.add(Title(key, frozenset(_PART.findall(text)), editions))
    return frozenset(result)


def _markers(titles, attr):
    return frozenset().union(*(getattr(t, attr) for t in titles))


def _compatible_alias(alias, parts, editions):
    # An explicit canonical marker is not erased or contradicted by an alias.
    # An alias can supply a missing season marker, but not a new edition.
    return (alias.editions <= editions and
            all((kind, number) in parts or not any(k == kind for k, _ in parts)
                for kind, number in alias.parts))


def _format(value):
    key = _text(value).upper()
    if not key:
        return None
    if key not in _FORMATS:
        raise ValueError("Unknown anime format")
    return _FORMATS[key]


def _provider_formats(anime):
    terms = anime.get("terms_by_type")
    types = terms.get("type") if terms is not None else None
    if types is None:
        return set()
    if not isinstance(types, list) or any(not _text(t) for t in types):
        raise ValueError("Invalid provider types")
    return {_format(t) for t in types}


def _season(value):
    key = _text(value)
    if key in _ABSENT:
        return None
    if key.upper() not in _SEASONS:
        raise ValueError("Invalid release season")
    return key.upper()


def _year(value):
    if isinstance(value, str) and _text(value) in _ABSENT:
        return None
    year = upstream_optional_id(value)
    if year is not None and not 1000 <= year <= 9999:
        raise ValueError("Invalid release year")
    return year


@dataclass(frozen=True)
class PartialDate:
    year: int
    month: int | None = None
    day: int | None = None

    def __post_init__(self):
        if not 1000 <= self.year <= 9999:
            raise ValueError("Invalid date year")
        if self.month is not None and not 1 <= self.month <= 12:
            raise ValueError("Invalid month")
        if self.day is not None and not 1 <= self.day <= 31:
            raise ValueError("Invalid day")
        if self.day is not None and self.month is None:
            raise ValueError("Day without month")
        # Bounds are used for comparison only, never as claimed exact dates.
        date(self.year, self.month or 1, self.day or 1)

    @property
    def lower(self):
        return date(self.year, self.month or 1, self.day or 1)

    @property
    def upper(self):
        month = self.month or 12
        return date(self.year, month, self.day or calendar.monthrange(self.year, month)[1])

    @property
    def exact(self):
        return self.lower if self.day is not None else None

    def overlaps(self, other):
        return self.lower <= other.upper and other.lower <= self.upper


def _premiere(start):
    if not isinstance(start, dict):
        raise ValueError("Invalid release date")
    year = _year(start.get("year"))
    month = upstream_optional_id(start.get("month"))
    day = upstream_optional_id(start.get("day"))
    if (month and month > 12) or (day and day > 31) or (day and not month):
        raise ValueError("Invalid premiere")
    if not year:
        if month and day:
            date(2000, month, day)  # validate components, no inferred year
        return None, month
    return PartialDate(year, month, day), month


def _aired(value):
    def parse(text):
        text = text.strip()
        if text in _ABSENT:
            return None
        if re.fullmatch(r"[0-9]{4}", text):
            return PartialDate(int(text))
        if re.fullmatch(r"[0-9]{4}-[0-9]{2}", text):
            return PartialDate(*map(int, text.split("-")))
        if re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", text):
            return PartialDate(*map(int, text.split("-")))
        for pattern, full in (("%b %d, %Y", True), ("%B %d, %Y", True),
                              ("%b %Y", False), ("%B %Y", False)):
            try:
                parsed = datetime.strptime(text, pattern)
            except ValueError:
                continue
            return PartialDate(parsed.year, parsed.month, parsed.day if full else None)
        raise ValueError("Invalid aired date")

    first, _, last = _text(value).partition(" to ")
    start, end = parse(first), parse(last)
    # Known zero-date sentinel, not evidence of a release endpoint.
    if end and end.exact == date(1899, 11, 30):
        end = None
    if start and end and start.lower > end.upper:
        raise ValueError("Invalid release interval")
    return start, end


@dataclass(frozen=True)
class Identity:
    ani: int
    mal: int | None
    titles: frozenset
    parts: frozenset
    editions: frozenset
    medium: str | None
    premiere: PartialDate | None
    month: int | None
    season: str | None
    episodes: int | None

    @property
    def year(self):
        return self.premiere.year if self.premiere else None

    @classmethod
    def from_media(cls, media):
        if media.get("type", "ANIME") != "ANIME":
            raise ValueError("Expected anime metadata")
        primary = media.get("title", {})
        aliases = media.get("synonyms", [])
        if not isinstance(primary, dict) or not isinstance(aliases, list):
            raise ValueError("Invalid anime titles")
        canonical = _titles(primary.values())
        parts, editions = _markers(canonical, "parts"), _markers(canonical, "editions")
        if any(len({n for k, n in parts if k == kind}) > 1 for kind, _ in parts):
            raise ValueError("Conflicting authoritative titles")
        synonyms = frozenset(t for t in _titles(aliases) if _compatible_alias(t, parts, editions))
        # Two aliases making different claims about an otherwise unspecified
        # season/part are not a reliable source for that marker.
        alias_parts = _markers(synonyms, "parts")
        disputed = {kind for kind, _ in alias_parts
                    if len({n for k, n in alias_parts if k == kind}) > 1}
        synonyms = frozenset(t for t in synonyms if not any(k in disputed for k, _ in t.parts))
        premiere, month = _premiere(media.get("startDate", {}))
        return cls(positive(media["id"]), upstream_optional_id(media.get("idMal")),
                   canonical | synonyms, parts, editions, _format(media.get("format")),
                   premiere, month, _season(media.get("season")),
                   upstream_optional_id(media.get("episodes")))

    def release_matches(self, year, season, start, end):
        if self.year and year and year != self.year:
            return False
        if self.premiere and start:
            exact, actual = self.premiere.exact, start.exact
            if exact and actual:
                if abs((actual - exact).days) <= 1:
                    return True
                # Retain the reviewed stale-start exception only with exact dates
                # and independent matching year, season and closed interval.
                return bool(year == self.year and season and season == self.season
                            and (start.year != year or _SEASONS[(start.month - 1) // 3] != season)
                            and end and end.exact and actual < exact <= end.exact)
            if not self.premiere.overlaps(start):
                return False
        if not self.premiere and self.month and start and start.month and self.month != start.month:
            return False
        if start and year and start.year != year:
            return False
        return not (season and self.season and season != self.season)


def _title_matches(identity, titles):
    """A shared title must corroborate its own edition, not a global alias union."""
    if not titles or not identity.titles:
        return False
    parts, editions = _markers(titles, "parts"), _markers(titles, "editions")
    if editions != identity.editions:
        return False
    if any(len({n for k, n in parts if k == kind}) > 1 for kind, _ in parts):
        return False
    # A canonical numbered season cannot be downgraded to a bare base alias.
    # Where the primary title omits numbers, an exact matching trusted alias
    # can establish them, without borrowing markers from another alias.
    for provider in titles:
        for authoritative in identity.titles:
            if provider.key != authoritative.key:
                continue
            expected = identity.parts | authoritative.parts
            if parts == expected and provider.parts == expected:
                return True
    return False


def assess(identity, anime, *, require_details):
    """Return contradiction or None; insufficient evidence is a typed rejection."""
    titles = _titles(anime.get(k) for k in ("title", "alternative", "native"))
    shared = _title_matches(identity, titles)
    if titles and identity.titles and not shared:
        return ("different season, part or edition" if
                {t.key for t in titles} & {t.key for t in identity.titles} else "different title")
    formats = _provider_formats(anime)
    if formats and identity.medium and formats != {identity.medium}:
        return "different format"
    count = upstream_optional_id(anime.get("episodes"))
    if count and identity.episodes and count != identity.episodes:
        return "different episode count"
    # An already established contradiction should not be masked by a broken
    # optional date field on that same candidate.
    year, season = _year(anime.get("year")), _season(anime.get("season"))
    start, end = _aired(anime.get("aired"))
    if not identity.release_matches(year, season, start, end):
        return "different release"
    if not identity.medium or (titles and not identity.titles):
        raise Rejected("CONFLICTING_MAPPING", "Incomplete authoritative anime metadata.")
    if require_details and not (shared and formats and identity.year and (year or start)):
        raise Rejected("CONFLICTING_MAPPING", "Insufficient title, format or release evidence.")
    return None


class Rejected(Exception):
    def __init__(self, code, message, status=409):
        super().__init__(message)
        self.code, self.status = code, status


def candidates(index, ani, mal):
    """Preserve both raw tags. Only a verified MAL link can displace a wrong tag."""
    direct = [Candidate(s, ani, m) for s, m in index.get(ani, ())]
    linked = [Candidate(s, a, mal) for s, a in index.by_mal.get(mal, ())]
    if not direct and not linked:
        raise Rejected("MISSING_MAPPING", "No Anikoto mapping for this season.", 404)
    if len(direct) > 1 or len(linked) > 1:
        if mal and not set(direct).intersection(linked):
            raise Rejected("CONFLICTING_MAPPING", "No catalog entry corroborates both IDs.")
        return sorted(set(direct + linked), key=lambda row: row.series)
    if linked:
        if direct and direct != linked and direct[0].mal is None:
            raise Rejected("CONFLICTING_MAPPING", "The catalog IDs point to different entries.")
        return linked
    if mal and direct[0].mal not in (None, mal):
        raise Rejected("MISMATCHED_IDENTITY", "Anikoto MAL ID mismatch.")
    return direct


def check_series(candidate, series, identity, *, placement, duplicate):
    """Check live tags against their snapshot before considering any override."""
    anime = series["anime"]
    if Candidate.from_series(anime) != candidate:
        return "catalog tags changed"
    if placement:
        # These reviewed series can merge entries or omit an opening special.
        # Compare provider data with the reviewed upstream edition, not local totals.
        formats = _provider_formats(anime)
        if identity and formats and identity.medium and formats != {identity.medium}:
            return "different format"
        if (anime.get("title") != placement.title or len(series["episodes"]) != placement.count
                or upstream_optional_id(anime.get("episodes")) not in (None, placement.count)):
            return "reviewed placement changed"
        return None
    if candidate.mal and identity.mal and candidate.mal != identity.mal:
        return "different MAL ID"
    if candidate.ani != identity.ani and (not identity.mal or candidate.mal != identity.mal):
        return "no verified ID"
    if duplicate and candidate.ani not in (None, identity.ani):
        return "conflicting AniList ID"
    return assess(identity, anime, require_details=duplicate or candidate.ani != identity.ani)
