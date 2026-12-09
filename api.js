(function (global) {
  'use strict';

  const ANILIST_ENDPOINT = 'https://graphql.anilist.co';
  const DEFAULT_TTL_MS = 5 * 60 * 1000;
  const SCHEDULE_TTL_MS = 2 * 60 * 1000;

  const cache = new Map();
  const inflight = new Map();

  const FALLBACK_GENRES = [
    'Action', 'Adventure', 'Comedy', 'Drama', 'Ecchi', 'Fantasy',
    'Horror', 'Mahou Shoujo', 'Mecha', 'Music', 'Mystery', 'Psychological',
    'Romance', 'Sci-Fi', 'Slice of Life', 'Sports', 'Supernatural', 'Thriller'
  ];

  const CARD_FIELDS = `
    id
    idMal
    title { romaji english native }
    synonyms
    coverImage { extraLarge large medium color }
    bannerImage
    format
    episodes
    season
    seasonYear
    startDate { year month day }
    endDate { year month day }
    status
    genres
    averageScore
    popularity
    isAdult
    nextAiringEpisode { episode airingAt timeUntilAiring }
  `;

  const RELATION_NODE_FIELDS = `
    id
    idMal
    type
    format
    status
    episodes
    seasonYear
    startDate { year month day }
    isAdult
    genres
    averageScore
    popularity
    title { romaji english native }
    coverImage { extraLarge large medium }
  `;

  const SEARCH_CARD_FIELDS = `
    ${CARD_FIELDS}
    relations {
      edges {
        relationType(version: 2)
        node {
          ${RELATION_NODE_FIELDS}
        }
      }
    }
  `;

  function createApiError(code, message, detail = null) {
    const err = new Error(message);
    err.code = code;
    err.detail = detail;
    return err;
  }

  function getCached(key) {
    const hit = cache.get(key);
    if (!hit) return null;
    if (Date.now() > hit.expiresAt) {
      cache.delete(key);
      return null;
    }
    return hit.value;
  }

  function setCached(key, value, ttlMs = DEFAULT_TTL_MS) {
    cache.set(key, {
      value,
      expiresAt: Date.now() + ttlMs
    });
  }

  async function graphql(query, variables = {}, options = {}) {
    const {
      signal,
      cacheKey = null,
      ttlMs = DEFAULT_TTL_MS,
      dedupeKey = null
    } = options;

    if (cacheKey) {
      const cached = getCached(cacheKey);
      if (cached) return cached;
    }

    if (dedupeKey && inflight.has(dedupeKey) && !signal) {
      return inflight.get(dedupeKey);
    }

    const runFetch = async () => {
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        throw createApiError('NETWORK_ERROR', 'You appear to be offline. Check your connection and try again.');
      }

      let response;
      try {
        response = await fetch(ANILIST_ENDPOINT, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Accept': 'application/json'
          },
          body: JSON.stringify({ query, variables }),
          signal
        });
      } catch (err) {
        if (err && err.name === 'AbortError') {
          throw createApiError('ABORTED', 'Request cancelled');
        }
        throw createApiError('NETWORK_ERROR', 'Could not reach AniList catalog. Check your network connection.', err);
      }

      if (response.status === 429) {
        throw createApiError('RATE_LIMITED', 'AniList API rate limit reached. Wait a few seconds and retry.');
      }
      if (!response.ok) {
        throw createApiError('API_ERROR', `Catalog request failed (HTTP ${response.status}).`);
      }

      let payload;
      try {
        payload = await response.json();
      } catch (err) {
        throw createApiError('API_ERROR', 'Received an unreadable response from AniList.', err);
      }

      if (Array.isArray(payload?.errors) && payload.errors.length > 0) {
        const msg = payload.errors[0]?.message || 'AniList returned an error.';
        throw createApiError('API_ERROR', msg, payload.errors);
      }

      if (!payload?.data) {
        throw createApiError('MISSING_METADATA', 'AniList returned empty metadata.');
      }

      if (cacheKey) {
        setCached(cacheKey, payload.data, ttlMs);
      }
      return payload.data;
    };

    const promise = runFetch();
    if (dedupeKey && !signal) {
      inflight.set(dedupeKey, promise);
      promise.finally(() => {
        if (inflight.get(dedupeKey) === promise) {
          inflight.delete(dedupeKey);
        }
      });
    }
    return promise;
  }

  function getCurrentSeason(date = new Date()) {
    const month = date.getMonth() + 1;
    const year = date.getFullYear();
    let season = 'WINTER';
    if (month >= 4 && month <= 6) season = 'SPRING';
    else if (month >= 7 && month <= 9) season = 'SUMMER';
    else if (month >= 10) season = 'FALL';
    return { season, year };
  }

  async function fetchHomeData() {
    const { season, year } = getCurrentSeason();
    const cacheKey = `home_${season}_${year}`;
    const cached = getCached(cacheKey);
    if (cached) return cached;

    const query = `query ($season: MediaSeason, $year: Int) {
      hero: Page(page: 1, perPage: 10) {
        media(type: ANIME, isAdult: false, sort: TRENDING_DESC) {
          ${CARD_FIELDS}
          description(asHtml: false)
        }
      }
      trending: Page(page: 1, perPage: 16) {
        media(type: ANIME, isAdult: false, sort: TRENDING_DESC) {
          ${SEARCH_CARD_FIELDS}
        }
      }
      seasonal: Page(page: 1, perPage: 16) {
        media(type: ANIME, isAdult: false, season: $season, seasonYear: $year, sort: POPULARITY_DESC) {
          ${SEARCH_CARD_FIELDS}
        }
      }
      recentAiring: Page(page: 1, perPage: 36) {
        airingSchedules(notYetAired: false, sort: TIME_DESC) {
          id
          airingAt
          episode
          media {
            ${CARD_FIELDS}
          }
        }
      }
      upcoming: Page(page: 1, perPage: 16) {
        media(type: ANIME, isAdult: false, status: NOT_YET_RELEASED, sort: POPULARITY_DESC) {
          ${CARD_FIELDS}
        }
      }
      topRated: Page(page: 1, perPage: 16) {
        media(type: ANIME, isAdult: false, sort: SCORE_DESC) {
          ${SEARCH_CARD_FIELDS}
        }
      }
      movies: Page(page: 1, perPage: 16) {
        media(type: ANIME, isAdult: false, format: MOVIE, sort: POPULARITY_DESC) {
          ${CARD_FIELDS}
        }
      }
    }`;

    const data = await graphql(query, { season, year }, { dedupeKey: cacheKey });

    // Deduplicate recent airing episodes by anime ID while preserving most recently aired order
    const seenRecent = new Set();
    const recentlyUpdated = [];
    for (const sched of data.recentAiring?.airingSchedules || []) {
      const media = sched?.media;
      if (!media || media.isAdult || seenRecent.has(media.id)) continue;
      seenRecent.add(media.id);
      recentlyUpdated.push({
        ...media,
        latestAiredEpisode: sched.episode,
        latestAiredAt: sched.airingAt
      });
      if (recentlyUpdated.length >= 16) break;
    }

    const result = {
      season,
      year,
      hero: (data.hero?.media || []).filter((m) => m && !m.isAdult),
      trending: (data.trending?.media || []).filter((m) => m && !m.isAdult),
      seasonal: (data.seasonal?.media || []).filter((m) => m && !m.isAdult),
      recentlyUpdated,
      upcoming: (data.upcoming?.media || []).filter((m) => m && !m.isAdult),
      topRated: (data.topRated?.media || []).filter((m) => m && !m.isAdult),
      movies: (data.movies?.media || []).filter((m) => m && !m.isAdult)
    };

    setCached(cacheKey, result, DEFAULT_TTL_MS);
    return result;
  }

  async function fetchGenres() {
    const cached = getCached('genres');
    if (cached) return cached;
    try {
      const data = await graphql('query { GenreCollection }', {}, { dedupeKey: 'genres' });
      const list = (data.GenreCollection || []).filter((g) => g && g !== 'Hentai');
      const result = list.length ? list : FALLBACK_GENRES;
      setCached('genres', result, 30 * 60 * 1000);
      return result;
    } catch {
      return FALLBACK_GENRES;
    }
  }

  async function fetchPopularCatalogIndex({ signal } = {}) {
    const cacheKey = 'popular_catalog_v1';
    const cached = getCached(cacheKey);
    if (cached) return cached;

    const query = `query {
      p1: Page(page: 1, perPage: 50) { media(type: ANIME, isAdult: false, sort: POPULARITY_DESC) { ${SEARCH_CARD_FIELDS} } }
      p2: Page(page: 2, perPage: 50) { media(type: ANIME, isAdult: false, sort: POPULARITY_DESC) { ${SEARCH_CARD_FIELDS} } }
      p3: Page(page: 3, perPage: 50) { media(type: ANIME, isAdult: false, sort: POPULARITY_DESC) { ${SEARCH_CARD_FIELDS} } }
    }`;

    const data = await graphql(query, {}, { signal, dedupeKey: cacheKey });
    const merged = new Map();
    for (const page of Object.values(data || {})) {
      for (const m of page?.media || []) {
        if (m && !m.isAdult && !merged.has(m.id)) merged.set(m.id, m);
      }
    }
    const list = Array.from(merged.values());
    setCached(cacheKey, list, 60 * 60 * 1000);
    return list;
  }

  async function fetchTypoFallbackCandidates(searchText, { signal } = {}) {
    const outMap = new Map();
    try {
      const catalog = await fetchPopularCatalogIndex({ signal });
      const scorer = global.MadMaxSeries?.scoreAnimeMatch;
      if (scorer) {
        const matched = catalog
          .map((m) => ({ m, s: scorer(m, searchText) }))
          .filter((x) => x.s >= 320)
          .sort((a, b) => b.s - a.s)
          .slice(0, 30)
          .map((x) => x.m);
        matched.forEach((m) => outMap.set(m.id, m));
      } else {
        catalog.forEach((m) => outMap.set(m.id, m));
      }
    } catch (err) {
      if (err?.code === 'ABORTED' || err?.code === 'RATE_LIMITED' || err?.code === 'NETWORK_ERROR') throw err;
    }

    if (outMap.size >= 3) {
      return Array.from(outMap.values());
    }

    const tokens = searchText.trim().split(/\s+/).filter((t) => t.length >= 3);
    const probes = [];
    for (const tok of tokens) {
      const prefix = tok.slice(0, 3);
      if (prefix.length >= 3 && !probes.includes(prefix)) probes.push(prefix);
      if (probes.length >= 4) break;
    }
    for (const tok of tokens) {
      if (probes.length >= 4) break;
      if (tok.length >= 4 && !probes.includes(tok)) probes.push(tok);
    }
    if (probes.length === 0) return Array.from(outMap.values());

    const varDefs = probes.map((_, i) => `$p${i}: String`).join(', ');
    const fields = probes.map((_, i) => `
      p${i}: Page(page: 1, perPage: 15) {
        media(search: $p${i}, type: ANIME, isAdult: false, sort: POPULARITY_DESC) {
          ${SEARCH_CARD_FIELDS}
        }
      }
    `).join('\n');

    const vars = {};
    probes.forEach((p, i) => { vars[`p${i}`] = p; });

    try {
      const data = await graphql(`query (${varDefs}) { ${fields} }`, vars, { signal });
      for (const page of Object.values(data || {})) {
        for (const m of page?.media || []) {
          if (m && !m.isAdult && !outMap.has(m.id)) outMap.set(m.id, m);
        }
      }
      return Array.from(outMap.values());
    } catch (err) {
      if (err?.code === 'ABORTED' || err?.code === 'RATE_LIMITED' || err?.code === 'NETWORK_ERROR') throw err;
      return Array.from(outMap.values());
    }
  }

  async function quickSearchAnime(searchText, { signal } = {}) {
    const q = (searchText || '').trim();
    if (!q) return [];
    const cacheKey = `quick_v2_${q.toLowerCase()}`;
    const cached = getCached(cacheKey);
    if (cached) return cached;

    const query = `query ($search: String) {
      Page(page: 1, perPage: 20) {
        media(search: $search, type: ANIME, isAdult: false, sort: SEARCH_MATCH) {
          ${SEARCH_CARD_FIELDS}
        }
      }
    }`;

    const data = await graphql(query, { search: q }, { signal });
    let items = (data.Page?.media || []).filter((m) => m && !m.isAdult);

    if (items.length < 3) {
      const extra = await fetchTypoFallbackCandidates(q, { signal });
      const byId = new Map(items.map((m) => [m.id, m]));
      extra.forEach((m) => { if (!byId.has(m.id)) byId.set(m.id, m); });
      items = Array.from(byId.values());
    }

    setCached(cacheKey, items, 3 * 60 * 1000);
    return items;
  }

  async function browseAnime(filters = {}, { signal } = {}) {
    const page = Number(filters.page) || 1;
    const perPage = Number(filters.perPage) || (filters.search ? 30 : 24);
    const variables = { page, perPage };
    const search = (filters.search || '').trim();
    if (search) variables.search = search;
    if (filters.genre) variables.genre = filters.genre;
    if (filters.year) variables.seasonYear = Number(filters.year);
    if (filters.season) variables.season = filters.season;
    if (filters.format) variables.format = filters.format;
    if (filters.status) variables.status = filters.status;

    let sort = filters.sort || (search ? 'SEARCH_MATCH' : 'POPULARITY_DESC');
    if (!search && sort === 'SEARCH_MATCH') sort = 'POPULARITY_DESC';
    variables.sort = [sort];

    const cacheKey = `browse_v2_${JSON.stringify(variables)}`;
    const cached = getCached(cacheKey);
    if (cached) return cached;

    const query = `query (
      $page: Int,
      $perPage: Int,
      $search: String,
      $genre: String,
      $seasonYear: Int,
      $season: MediaSeason,
      $format: MediaFormat,
      $status: MediaStatus,
      $sort: [MediaSort]
    ) {
      Page(page: $page, perPage: $perPage) {
        pageInfo {
          total
          currentPage
          lastPage
          hasNextPage
        }
        media(
          type: ANIME,
          isAdult: false,
          search: $search,
          genre: $genre,
          seasonYear: $seasonYear,
          season: $season,
          format: $format,
          status: $status,
          sort: $sort
        ) {
          ${SEARCH_CARD_FIELDS}
        }
      }
    }`;

    const data = await graphql(query, variables, { signal });
    let media = (data.Page?.media || []).filter((m) => m && !m.isAdult);
    const pageInfo = data.Page?.pageInfo || { currentPage: page, hasNextPage: false, total: 0, lastPage: 1 };

    if (search && page === 1 && media.length < 3 && !filters.genre && !filters.year && !filters.season && !filters.format && !filters.status) {
      const extra = await fetchTypoFallbackCandidates(search, { signal });
      const byId = new Map(media.map((m) => [m.id, m]));
      extra.forEach((m) => { if (!byId.has(m.id)) byId.set(m.id, m); });
      media = Array.from(byId.values());
    }

    const result = { pageInfo, media };
    setCached(cacheKey, result, 3 * 60 * 1000);
    return result;
  }

  async function fetchMediaBatch(ids, { signal } = {}) {
    const cleanIds = Array.from(new Set((ids || []).map(Number).filter((n) => Number.isInteger(n) && n > 0)));
    if (cleanIds.length === 0) return [];

    const missing = [];
    const results = [];
    for (const id of cleanIds) {
      const cached = getCached(`batch_node_${id}`);
      if (cached) results.push(cached);
      else missing.push(id);
    }

    if (missing.length > 0) {
      const query = `query ($ids: [Int]) {
        Page(page: 1, perPage: 25) {
          media(id_in: $ids, type: ANIME, isAdult: false) {
            ${SEARCH_CARD_FIELDS}
          }
        }
      }`;
      const data = await graphql(query, { ids: missing }, { signal });
      for (const m of data.Page?.media || []) {
        if (m && !m.isAdult) {
          setCached(`batch_node_${m.id}`, m, DEFAULT_TTL_MS);
          results.push(m);
        }
      }
    }
    return results;
  }

  async function fetchAnimeDetails(animeId, { signal, forceRefresh = false } = {}) {
    const id = Number(animeId);
    if (!id || Number.isNaN(id)) {
      throw createApiError('MISSING_METADATA', 'Invalid anime identifier.');
    }

    const cacheKey = `detail_${id}`;
    if (!forceRefresh) {
      const cached = getCached(cacheKey);
      if (cached) return cached;
    }

    const query = `query ($id: Int) {
      Media(id: $id, type: ANIME) {
        ${CARD_FIELDS}
        description(asHtml: false)
        duration
        startDate { year month day }
        studios {
          edges {
            isMain
            node { id name }
          }
        }
        streamingEpisodes {
          title
          thumbnail
          url
          site
        }
        relations {
          edges {
            relationType(version: 2)
            node {
              ${RELATION_NODE_FIELDS}
            }
          }
        }
        recommendations(perPage: 14, sort: RATING_DESC) {
          nodes {
            mediaRecommendation {
              id
              idMal
              type
              format
              status
              episodes
              seasonYear
              averageScore
              isAdult
              title { romaji english native }
              coverImage { large medium }
            }
          }
        }
      }
    }`;

    const data = await graphql(query, { id }, {
      signal,
      dedupeKey: forceRefresh ? null : cacheKey
    });

    if (!data?.Media) {
      throw createApiError('MISSING_METADATA', 'No metadata returned for this anime.');
    }
    setCached(cacheKey, data.Media, DEFAULT_TTL_MS);
    return data.Media;
  }

  async function fetchWeeklySchedule(startSec, endSec, { signal } = {}) {
    const cacheKey = `schedule_${startSec}_${endSec}`;
    const cached = getCached(cacheKey);
    if (cached) return cached;

    const query = `query ($page: Int, $greater: Int, $lesser: Int) {
      Page(page: $page, perPage: 50) {
        pageInfo { hasNextPage currentPage }
        airingSchedules(airingAt_greater: $greater, airingAt_lesser: $lesser, sort: TIME) {
          id
          airingAt
          timeUntilAiring
          episode
          media {
            ${CARD_FIELDS}
          }
        }
      }
    }`;

    const items = [];
    let page = 1;
    let hasNext = true;

    while (hasNext && page <= 3) {
      const data = await graphql(query, { page, greater: startSec, lesser: endSec }, { signal });
      const batch = data.Page?.airingSchedules || [];
      for (const entry of batch) {
        if (entry?.media && !entry.media.isAdult) {
          items.push(entry);
        }
      }
      hasNext = Boolean(data.Page?.pageInfo?.hasNextPage);
      page += 1;
    }

    setCached(cacheKey, items, SCHEDULE_TTL_MS);
    return items;
  }

  /* ================= Preserved Episode Parsing Logic ================= */
  function parseActualEpisodes(media) {
    if (!media) return [];
    if (media.status === 'NOT_YET_RELEASED') return [];

    // 1) Work out how many released episodes exist
    let count = null;
    if (media.status === 'RELEASING' && media.nextAiringEpisode?.episode) {
      count = Math.max(0, media.nextAiringEpisode.episode - 1);
      if (count === 0) return [];
    } else if (typeof media.episodes === 'number' && media.episodes > 0) {
      count = media.episodes;
    }

    // Parse streamingEpisodes into {number, item} pairs (used only for titles/thumbnails)
    const streaming = [];
    if (Array.isArray(media.streamingEpisodes)) {
      media.streamingEpisodes.forEach((item, index) => {
        let epNum = null;
        const titleMatch = item.title?.match(/(?:Episode|Session|Ep\.?|Act)\s*(\d+(?:\.\d+)?)/i);
        if (titleMatch) {
          epNum = parseFloat(titleMatch[1]);
        } else if (item.url) {
          const urlMatch = item.url.match(/episode-(\d+(?:\.\d+)?)/i);
          if (urlMatch) epNum = parseFloat(urlMatch[1]);
        }
        if (epNum === null) {
          const leadMatch = item.title?.match(/^(\d+(?:\.\d+)?)\b/);
          if (leadMatch) epNum = parseFloat(leadMatch[1]);
        }
        if (epNum === null) epNum = index + 1;
        streaming.push({ number: epNum, item });
      });
    }

    // 2) Known episode count -> always 1..count
    if (count) {
      const numbersFit = streaming.length > 0 && streaming.every((s) => s.number >= 1 && s.number <= count);
      const titleMap = new Map();
      if (numbersFit) {
        streaming.forEach((s) => {
          if (!titleMap.has(s.number)) titleMap.set(s.number, s.item);
        });
      }

      const episodes = [];
      for (let i = 1; i <= count; i++) {
        const info = titleMap.get(i);
        episodes.push({
          id: i,
          number: i,
          label: String(i),
          title: info?.title || `Episode ${i}`,
          thumbnail: info?.thumbnail || null,
          url: info?.url || null
        });
      }
      return episodes;
    }

    // 3) Unknown count -> fall back to streaming list, re-based so it starts at episode 1
    if (streaming.length > 0) {
      const map = new Map();
      streaming.forEach((s) => {
        if (!map.has(s.number)) map.set(s.number, s.item);
      });
      const sorted = Array.from(map.keys()).sort((a, b) => a - b);
      const offset = sorted[0] > 1 ? sorted[0] - 1 : 0;
      return sorted.map((n) => {
        const info = map.get(n);
        const num = n - offset;
        return {
          id: num,
          number: num,
          label: String(num),
          title: info?.title || `Episode ${num}`,
          thumbnail: info?.thumbnail || null,
          url: info?.url || null
        };
      });
    }

    return [];
  }

  function computeRanges(availableEpisodes) {
    if (!availableEpisodes || availableEpisodes.length <= 24) {
      return null;
    }
    const step = availableEpisodes.length <= 50 ? 25 : 50;
    const ranges = [];
    for (let i = 0; i < availableEpisodes.length; i += step) {
      const chunk = availableEpisodes.slice(i, i + step);
      const firstEp = chunk[0];
      const lastEp = chunk[chunk.length - 1];
      ranges.push({
        startNumber: firstEp.number,
        endNumber: lastEp.number,
        label: `${firstEp.label}–${lastEp.label}`,
        episodes: chunk
      });
    }
    return ranges;
  }

  /* ================= Safe Formatting Helpers ================= */
  function getTitle(anime) {
    if (!anime || !anime.title) return 'Untitled';
    return anime.title.english || anime.title.romaji || anime.title.native || 'Untitled';
  }

  function getAltTitle(anime) {
    if (!anime || !anime.title) return '';
    const primary = getTitle(anime);
    const romaji = anime.title.romaji;
    if (romaji && romaji !== primary) return romaji;
    return anime.title.native && anime.title.native !== primary ? anime.title.native : '';
  }

  function cleanDescription(raw) {
    if (!raw || typeof raw !== 'string') return 'No synopsis available for this title.';
    const text = raw
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/p>/gi, '\n')
      .replace(/<[^>]*>/g, '')
      .replace(/&amp;/g, '&')
      .replace(/&quot;/g, '"')
      .replace(/&#0?39;|&apos;/g, "'")
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&nbsp;/g, ' ')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
    return text || 'No synopsis available for this title.';
  }

  function formatStatus(status) {
    const labels = {
      FINISHED: 'Finished',
      RELEASING: 'Airing',
      NOT_YET_RELEASED: 'Upcoming',
      CANCELLED: 'Cancelled',
      HIATUS: 'Hiatus'
    };
    return labels[status] || status || 'Unknown';
  }

  function formatMediaType(format) {
    const labels = {
      TV: 'TV',
      TV_SHORT: 'TV Short',
      MOVIE: 'Movie',
      SPECIAL: 'Special',
      OVA: 'OVA',
      ONA: 'ONA',
      MUSIC: 'Music'
    };
    return labels[format] || format || 'Anime';
  }

  function formatCountdown(targetEpochSec) {
    const diff = Math.floor(targetEpochSec - Date.now() / 1000);
    if (diff <= 0) return 'Aired';
    const days = Math.floor(diff / 86400);
    const hours = Math.floor((diff % 86400) / 3600);
    const mins = Math.floor((diff % 3600) / 60);
    if (days > 0) return `${days}d ${hours}h`;
    if (hours > 0) return `${hours}h ${mins}m`;
    return `${Math.max(1, mins)}m`;
  }

  global.MadMaxAPI = {
    FALLBACK_GENRES,
    getCurrentSeason,
    fetchHomeData,
    fetchGenres,
    quickSearchAnime,
    browseAnime,
    fetchAnimeDetails,
    fetchMediaBatch,
    fetchWeeklySchedule,
    parseActualEpisodes,
    computeRanges,
    getTitle,
    getAltTitle,
    cleanDescription,
    formatStatus,
    formatMediaType,
    formatCountdown
  };
})(window);
