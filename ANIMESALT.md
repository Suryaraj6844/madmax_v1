# AnimeSalt catalog and identity

MadMax checks the reviewed ranges in `anime-mapping.json` and
`mapping-evidence.json` first. Their episode offsets and gaps take precedence.
The catalog worker never writes either file. A missing ID can trigger discovery
when AnimeSalt is selected. Loading homepage cards does not trigger discovery.

## Checking coverage

Run from the application directory. The first two commands are offline.
`--sync` refreshes the catalog index. `--discover` checks a single identity,
using a fresh cached result when available.

```sh
python3 -B validate_mapping.py
python3 -B validate_mapping.py --catalog
python3 -B validate_mapping.py --sync
python3 -B validate_mapping.py --discover 204389
python3 -B -m unittest discover
node --test providers.test.js providers.hardening.test.js
```

`reviewedIds` and `discoveredIds` count AniList entries. `catalogPages` counts
series and movie listings, including titles outside MadMax's anime scope.
`catalogUnmatched` counts slugs with no current identity. One listing may serve
many seasons, so adding an ID need not reduce the unmatched count.
`unsupportedPaths` counts URLs excluded by the strict path validator.
These counts do not measure available players, languages or playback.

## Sources and evidence

- [Zenkai](https://github.com/AkaneRaw/zenkai/blob/main/server/mapping.js)
  bundles its mapping. Its season and offset defaults cannot establish new
  identities. MadMax retains its reviewed derivative.
- [AnimeSalt's published sitemap](https://animesalt.cx/sitemap_index.xml)
  identifies catalog URLs. The worker checks the series and movie sitemap
  shards daily in the background, without crawling their pages. No automatic
  redirects or cross-origin catalog requests are allowed.
- On demand, MadMax checks [AniList anime metadata](https://graphql.anilist.co)
  against one public catalog listing. For a debut it requires a unique exact
  normalized slug, matching canonical URL, heading, year, medium and an
  unambiguous AniList title search. Movies require one episode. TV and ONA
  listings use the series path. For a numbered sequel it requires an explicit
  matching prequel, confirmed previous season range and franchise premiere
  year. The series page may lack a separate sequel air date. MadMax checks
  the AniList premiere and release status separately.
- The visible season interval must start at one, be contiguous by its declared
  total and have a public link confirming its end. The episode ceiling also
  respects AniList's total and next airing episode. Split parts, continuous
  numbering, conflicting editions and unknown offsets require review.
- [Jikan](https://github.com/jikan-me/jikan-rest) can corroborate MAL metadata.
  [Anime Offline Database](https://github.com/manami-project/anime-offline-database)
  provides aliases and cross-references. [Fribb](https://github.com/Fribb/anime-lists)
  links identifiers and includes offsets for other services. None establishes
  AnimeSalt numbering or grants iframe permission. They are not automatic
  authorities in the resolver. AniList queries stay on demand, consistent
  with its [usage restrictions](https://docs.anilist.co/guide/terms-of-use).

## Storage and failure behavior

`ANIMESALT_CACHE_DIR` selects a writable directory outside the web root.
The default is `$XDG_CACHE_HOME/madmax/animesalt` or
`~/.cache/madmax/animesalt`. A persistent disk retains it across host replacement.
On ephemeral instances the worker rebuilds it. Use one server process per
cache directory. Run manual refreshes with the server stopped, then restart
to load the published files.

The versioned `catalog.json` and `verified.json` snapshots carry integrity
hashes and are atomically replaced. Verified ranges include their source URL,
authority, premiere, predecessor, check time and expiry in UTC epoch seconds.
A changed catalog, reviewed database or schema invalidates prior discoveries.
Positive evidence lasts at most six hours. A dependent sequel expires with its
predecessor. Ordinary misses are cached for five minutes. Rate limits trigger
backoff. A failed refresh preserves the last snapshot on disk.

`MISSING_MAPPING` means the listing or season is missing.
`INCONCLUSIVE_MAPPING` means the evidence cannot establish an exact range.
`CONFLICTING_MAPPING` and `MISMATCHED_IDENTITY` reject incompatible candidates.
`STALE_CATALOG`, `CATALOG_UNAVAILABLE` and `CATALOG_RATE_LIMITED` indicate
metadata problems. An episode outside a verified interval returns
`MISSING_EPISODE_MAPPING`.

## Playback boundary

Reviewed mappings retain the existing player path. For a newly identified
entry, `EMBED_NOT_AUTHORIZED` returns the verified mapping without a player.
No episode URL is probed to locate a new player.

If a rights holder supplies authorized iframe URLs, the server can read a
private, operator-managed file named by `ANIMESALT_AUTHORIZED_EMBEDS`. This
is a MadMax input format. It grants no rights itself. Use only provider-approved
URLs. The JSON object has `version` equal to 1 and an `entries` array. Each item
requires the complete exact `mapping` from the resolver, `embedUrl` on the
existing HTTPS Ravok allowlist, `source` documenting authorization, and
`expires` as integer UTC epoch seconds. Duplicate, expired, malformed and
mismatched records cannot enable a player. The server reads this file on
each request and disables HTTP and client caching for these results.
