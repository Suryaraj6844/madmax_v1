(function (global) {
  'use strict';

  const KEYS = {
    PREFS: 'madmax_v2_prefs',
    WATCHLIST: 'madmax_v2_watchlist',
    HISTORY: 'madmax_v2_history'
  };

  const VALID_SERVERS = new Set(['zoko', 'megaplay', 'yenime', 'animesalt', 'anikoto']);

  const DEFAULT_PREFS = {
    preferredAudio: 'sub',
    anikotoAudio: 'auto',
    preferredServer: 'zoko',
    zokoTrack: 'sub',
    autoPlay: true,
    autoNext: true,
    autoSkip: true,
    reducedEffects: false,
    episodeView: 'auto'
  };

  function safeRead(key, fallback) {
    try {
      const raw = global.localStorage.getItem(key);
      if (!raw) return fallback;
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : fallback;
    } catch {
      return fallback;
    }
  }

  function safeWrite(key, value) {
    try {
      global.localStorage.setItem(key, JSON.stringify(value));
      return true;
    } catch {
      return false;
    }
  }

  function toIdList(val) {
    if (!Array.isArray(val)) return [];
    const seen = new Set();
    const out = [];
    for (const item of val) {
      const n = Number(item);
      if (Number.isInteger(n) && n > 0 && !seen.has(n)) {
        seen.add(n);
        out.push(n);
      }
    }
    return out;
  }

  function normalizeAnimeSummary(anime, seriesMeta) {
    if (!anime) return null;
    const isGroup = Array.isArray(anime.seasons) && anime.primary && anime.canonicalId;
    const base = isGroup ? anime.primary : anime;
    if (!base || !base.id) return null;

    const meta = seriesMeta || (isGroup ? anime : anime._seriesMeta) || {};
    const id = Number(base.id);
    const canonicalId = Number(meta.canonicalId || base.canonicalId || (isGroup ? anime.canonicalId : id)) || id;
    const titleObj = base.title || {};
    const seasonIds = toIdList(
      meta.memberIds || meta.seasonIds || base.seasonIds || (isGroup ? anime.memberIds : [id])
    );
    if (!seasonIds.includes(id)) seasonIds.push(id);
    if (!seasonIds.includes(canonicalId)) seasonIds.unshift(canonicalId);

    const canonicalTitle = meta.canonicalTitle || base.canonicalTitle || (isGroup ? anime.canonicalTitle : null) ||
      titleObj.english || titleObj.romaji || titleObj.native || null;
    const seasonCount = Number(meta.seasonCount || base.seasonCount || seasonIds.length) || 1;
    const rawAgg = typeof meta.totalKnownEpisodes === 'number'
      ? meta.totalKnownEpisodes
      : (typeof meta.aggregateEpisodes === 'number' ? meta.aggregateEpisodes
        : (typeof base.aggregateEpisodes === 'number' ? base.aggregateEpisodes : null));
    const firstYear = Number(meta.firstYear || base.firstYear || base.seasonYear || base.startDate?.year) || null;
    const firstGenres = Array.isArray(meta.genres) && meta.genres.length
      ? meta.genres.slice(0, 5)
      : (Array.isArray(base.genres) ? base.genres.slice(0, 5) : []);

    return {
      id,
      idMal: base.idMal ? Number(base.idMal) : null,
      canonicalId,
      canonicalTitle,
      seasonIds,
      seasonCount,
      aggregateEpisodes: rawAgg,
      seasonLabel: meta.seasonLabel || base._seasonLabel || base.seasonLabel || null,
      title: {
        english: titleObj.english || null,
        romaji: titleObj.romaji || null,
        native: titleObj.native || null
      },
      coverImage: {
        extraLarge: base.coverImage?.extraLarge || base.coverImage?.large || '',
        large: base.coverImage?.large || base.coverImage?.medium || '',
        medium: base.coverImage?.medium || base.coverImage?.large || ''
      },
      format: base.format || null,
      episodes: typeof base.episodes === 'number' ? base.episodes : null,
      seasonYear: firstYear,
      genres: firstGenres,
      averageScore: typeof meta.averageScore === 'number'
        ? meta.averageScore
        : (typeof base.averageScore === 'number' ? base.averageScore : null),
      status: base.status || null
    };
  }

  function extractLookupIds(target) {
    if (target == null) return [];
    if (typeof target === 'number' || typeof target === 'string') {
      const n = Number(target);
      return Number.isInteger(n) && n > 0 ? [n] : [];
    }
    if (Array.isArray(target)) return toIdList(target);
    const ids = new Set();
    for (const key of ['canonicalId', 'id']) {
      if (target[key]) {
        const n = Number(target[key]);
        if (Number.isInteger(n) && n > 0) ids.add(n);
      }
    }
    for (const arrKey of ['memberIds', 'seasonIds']) {
      if (Array.isArray(target[arrKey])) {
        toIdList(target[arrKey]).forEach((n) => ids.add(n));
      }
    }
    if (Array.isArray(target.seasons)) {
      target.seasons.forEach((s) => {
        if (s?.id) ids.add(Number(s.id));
      });
    }
    if (target.primary?.id) ids.add(Number(target.primary.id));
    return Array.from(ids);
  }

  function normalizeAnikotoAudio(value) {
    return ['auto', 'sub', 'dub'].includes(value) ? value : 'auto';
  }

  function sanitizePrefs(prefs) {
    const next = { ...DEFAULT_PREFS, ...prefs };
    let migrated = false;
    const anikotoAudio = normalizeAnikotoAudio(next.anikotoAudio);
    if (next.anikotoAudio !== anikotoAudio) {
      next.anikotoAudio = anikotoAudio;
      migrated = true;
    }
    if (next.preferredAudio !== 'sub' && next.preferredAudio !== 'dub') {
      next.preferredAudio = 'sub';
      migrated = true;
    }
    if (!VALID_SERVERS.has(next.preferredServer)) {
      next.preferredServer = 'zoko';
      migrated = true;
    }
    if (next.zokoTrack !== 'sub' && next.zokoTrack !== 'hsub') {
      next.zokoTrack = 'sub';
      migrated = true;
    }
    return { next, migrated };
  }

  function getPrefs() {
    const stored = safeRead(KEYS.PREFS, {});
    const { next, migrated } = sanitizePrefs(stored);
    if (migrated && stored && Object.keys(stored).length > 0) {
      safeWrite(KEYS.PREFS, next);
    }
    return next;
  }

  function updatePrefs(patch) {
    const { next } = sanitizePrefs({ ...getPrefs(), ...patch });
    safeWrite(KEYS.PREFS, next);
    return next;
  }

  /* ================= Watchlist ================= */
  function matchesWatchlistItem(item, idSet) {
    if (!item) return false;
    if (idSet.has(Number(item.id))) return true;
    if (item.canonicalId && idSet.has(Number(item.canonicalId))) return true;
    if (Array.isArray(item.seasonIds)) {
      for (const sid of item.seasonIds) {
        if (idSet.has(Number(sid))) return true;
      }
    }
    return false;
  }

  function migrateWatchlistEntries(rawList) {
    if (!Array.isArray(rawList)) return [];
    const merged = [];
    let changed = false;

    for (const raw of rawList) {
      if (!raw || !raw.id) {
        changed = true;
        continue;
      }
      const normalized = normalizeAnimeSummary(raw);
      if (!normalized) {
        changed = true;
        continue;
      }
      const entry = {
        ...raw,
        ...normalized,
        addedAt: Number(raw.addedAt) || Date.now()
      };
      const ids = new Set(extractLookupIds(entry));
      const existingIdx = merged.findIndex((m) => matchesWatchlistItem(m, ids));
      if (existingIdx !== -1) {
        changed = true;
        const prev = merged[existingIdx];
        const combinedSeasonIds = toIdList([...(prev.seasonIds || [prev.id]), ...(entry.seasonIds || [entry.id])]);
        merged[existingIdx] = {
          ...prev,
          seasonIds: combinedSeasonIds,
          seasonCount: Math.max(prev.seasonCount || 1, entry.seasonCount || 1, combinedSeasonIds.length),
          canonicalId: prev.canonicalId || entry.canonicalId || prev.id,
          canonicalTitle: prev.canonicalTitle || entry.canonicalTitle,
          addedAt: Math.min(prev.addedAt || Date.now(), entry.addedAt || Date.now())
        };
      } else {
        if (!raw.canonicalId || !Array.isArray(raw.seasonIds)) changed = true;
        merged.push(entry);
      }
    }

    if (changed) {
      safeWrite(KEYS.WATCHLIST, merged);
    }
    return merged;
  }

  function getWatchlist() {
    const list = safeRead(KEYS.WATCHLIST, []);
    return migrateWatchlistEntries(list);
  }

  function isInWatchlist(target) {
    const idSet = new Set(extractLookupIds(target));
    if (!idSet.size) return false;
    return getWatchlist().some((item) => matchesWatchlistItem(item, idSet));
  }

  function toggleWatchlist(anime, seriesMeta) {
    const summary = normalizeAnimeSummary(anime, seriesMeta);
    if (!summary) return { added: false, list: getWatchlist() };
    const isGroup = Array.isArray(anime?.seasons) && anime?.primary && anime?.canonicalId;
    if (isGroup) {
      summary.id = summary.canonicalId;
    }
    const list = getWatchlist();
    const idSet = new Set(extractLookupIds(summary));
    const next = list.filter((item) => !matchesWatchlistItem(item, idSet));
    if (next.length !== list.length) {
      safeWrite(KEYS.WATCHLIST, next);
      return { added: false, list: next };
    }
    const addedList = [{ ...summary, addedAt: Date.now() }, ...list];
    safeWrite(KEYS.WATCHLIST, addedList);
    return { added: true, list: addedList };
  }

  function removeFromWatchlist(target) {
    const idSet = new Set(extractLookupIds(target));
    if (!idSet.size) return getWatchlist();
    const next = getWatchlist().filter((item) => !matchesWatchlistItem(item, idSet));
    safeWrite(KEYS.WATCHLIST, next);
    return next;
  }

  function clearWatchlist() {
    safeWrite(KEYS.WATCHLIST, []);
    return [];
  }

  /* ================= Watch History & Telemetry ================= */
  function getHistoryMap() {
    const map = safeRead(KEYS.HISTORY, {});
    return map && typeof map === 'object' && !Array.isArray(map) ? map : {};
  }

  function getAnimeHistory(animeId) {
    const map = getHistoryMap();
    const entry = map[String(animeId)] || null;
    if (entry && entry.server && !VALID_SERVERS.has(entry.server)) {
      entry.server = 'zoko';
      safeWrite(KEYS.HISTORY, map);
    }
    return entry;
  }

  function getLastSelectedEpisode(animeId) {
    const entry = getAnimeHistory(animeId);
    return entry && entry.lastSelectedEpisode ? Number(entry.lastSelectedEpisode) : null;
  }

  /**
   * Saves user's selected episode/audio/server without fabricating watch progress
   * or marking an episode as watched.
   */
  function setLastSelectedEpisode(anime, episodeNumber, audio, server, seriesMeta) {
    const summary = normalizeAnimeSummary(anime, seriesMeta);
    if (!summary) return null;
    const ep = Number(episodeNumber);
    if (!Number.isFinite(ep) || ep <= 0) return null;
    const map = getHistoryMap();
    const key = String(summary.id);
    const existing = map[key] || {};

    map[key] = {
      ...existing,
      ...summary,
      lastSelectedEpisode: ep,
      audio: audio || existing.audio || 'sub',
      server: server || existing.server || 'zoko',
      watchedEpisodes: Array.isArray(existing.watchedEpisodes) ? existing.watchedEpisodes : [],
      lastSelectedAt: Date.now()
    };

    safeWrite(KEYS.HISTORY, map);
    return map[key];
  }

  /**
   * Persists playback progress only when meaningful player telemetry is available.
   */
  function recordPlaybackProgress(anime, episodeNumber, currentTime, duration, audio, server, seriesMeta) {
    const summary = normalizeAnimeSummary(anime, seriesMeta);
    if (!summary) return null;
    const ep = Number(episodeNumber);
    if (!Number.isFinite(ep) || ep <= 0) return null;
    const pos = Math.max(0, Number(currentTime) || 0);
    const dur = Math.max(0, Number(duration) || 0);

    if (pos < 5) return null;

    const map = getHistoryMap();
    const key = String(summary.id);
    const existing = map[key] || {};
    const watchedSet = new Set(Array.isArray(existing.watchedEpisodes) ? existing.watchedEpisodes : []);
    const percent = dur > 0 ? Math.min(100, Math.round((pos / dur) * 100)) : existing.progressPercent || 0;

    if (dur > 0 && pos / dur >= 0.85) {
      watchedSet.add(ep);
    }

    map[key] = {
      ...existing,
      ...summary,
      lastSelectedEpisode: ep,
      watchedEpisode: ep,
      progressSeconds: Math.floor(pos),
      durationSeconds: Math.floor(dur),
      progressPercent: percent,
      audio: audio || existing.audio || 'sub',
      server: server || existing.server || 'zoko',
      watchedEpisodes: Array.from(watchedSet).sort((a, b) => a - b),
      lastSelectedAt: Date.now(),
      lastWatchedAt: Date.now()
    };

    safeWrite(KEYS.HISTORY, map);
    return map[key];
  }

  function markEpisodeCompleted(anime, episodeNumber, audio, server, seriesMeta) {
    const summary = normalizeAnimeSummary(anime, seriesMeta);
    if (!summary) return null;
    const ep = Number(episodeNumber);
    if (!Number.isFinite(ep) || ep <= 0) return null;
    const map = getHistoryMap();
    const key = String(summary.id);
    const existing = map[key] || {};
    const watchedSet = new Set(Array.isArray(existing.watchedEpisodes) ? existing.watchedEpisodes : []);
    watchedSet.add(ep);

    map[key] = {
      ...existing,
      ...summary,
      lastSelectedEpisode: ep,
      watchedEpisode: ep,
      progressPercent: 100,
      audio: audio || existing.audio || 'sub',
      server: server || existing.server || 'zoko',
      watchedEpisodes: Array.from(watchedSet).sort((a, b) => a - b),
      lastSelectedAt: Date.now(),
      lastWatchedAt: Date.now()
    };

    safeWrite(KEYS.HISTORY, map);
    return map[key];
  }

  function getWatchedEpisodes(animeId) {
    const entry = getAnimeHistory(animeId);
    return new Set(Array.isArray(entry?.watchedEpisodes) ? entry.watchedEpisodes : []);
  }

  /**
   * Enriches legacy watchlist and history records with verified series metadata
   * once a series group is resolved, without erasing any per-season progress.
   */
  function syncSeriesMetadata(group) {
    if (!group || !group.canonicalId || !Array.isArray(group.seasons)) return;
    const memberSet = new Set(extractLookupIds(group));
    if (!memberSet.size) return;

    // 1. Update history entries lazily with canonicalId / seasonIds / seasonLabel
    const map = getHistoryMap();
    let historyChanged = false;
    for (const season of group.seasons) {
      const k = String(season.id);
      if (!map[k]) continue;
      const e = map[k];
      const nextLabel = season._seasonLabel || e.seasonLabel || null;
      if (
        Number(e.canonicalId) !== Number(group.canonicalId) ||
        e.canonicalTitle !== group.canonicalTitle ||
        e.seasonLabel !== nextLabel ||
        (e.seasonCount || 1) !== group.seasonCount
      ) {
        map[k] = {
          ...e,
          canonicalId: Number(group.canonicalId),
          canonicalTitle: group.canonicalTitle || e.canonicalTitle || null,
          seasonIds: group.memberIds.slice(),
          seasonCount: group.seasonCount,
          aggregateEpisodes: typeof group.totalKnownEpisodes === 'number' ? group.totalKnownEpisodes : e.aggregateEpisodes,
          seasonLabel: nextLabel
        };
        historyChanged = true;
      }
    }
    if (historyChanged) safeWrite(KEYS.HISTORY, map);

    // 2. Deduplicate and enrich watchlist entries matching any member of this series
    const rawWl = safeRead(KEYS.WATCHLIST, []);
    if (Array.isArray(rawWl) && rawWl.length) {
      let wlChanged = false;
      const nextWl = [];
      let mergedPrimaryIdx = -1;
      for (const item of rawWl) {
        if (!item) continue;
        if (matchesWatchlistItem(item, memberSet)) {
          wlChanged = true;
          const summary = normalizeAnimeSummary(group) || item;
          if (mergedPrimaryIdx === -1) {
            mergedPrimaryIdx = nextWl.length;
            nextWl.push({
              ...item,
              ...summary,
              id: Number(group.canonicalId),
              addedAt: Number(item.addedAt) || Date.now()
            });
          } else {
            nextWl[mergedPrimaryIdx].addedAt = Math.min(
              nextWl[mergedPrimaryIdx].addedAt || Date.now(),
              Number(item.addedAt) || Date.now()
            );
          }
        } else {
          nextWl.push(item);
        }
      }
      if (wlChanged) safeWrite(KEYS.WATCHLIST, nextWl);
    }
  }

  function dedupeHistoryEntriesBySeries(entries) {
    const bySeries = new Map();
    for (const item of entries) {
      const groupKey = String(item.canonicalId || item.id);
      const prev = bySeries.get(groupKey);
      if (!prev || (item.lastWatchedAt || 0) > (prev.lastWatchedAt || 0)) {
        const mergedSeasonIds = toIdList([
          ...(prev?.seasonIds || []),
          ...(item.seasonIds || []),
          prev?.id,
          item.id
        ]);
        bySeries.set(groupKey, {
          ...item,
          seasonIds: mergedSeasonIds.length ? mergedSeasonIds : [Number(item.id)]
        });
      } else if (prev) {
        prev.seasonIds = toIdList([...(prev.seasonIds || [prev.id]), item.id]);
      }
    }
    return Array.from(bySeries.values()).sort((a, b) => (b.lastWatchedAt || 0) - (a.lastWatchedAt || 0));
  }

  function getSeriesContinueEntry(target) {
    const ids = extractLookupIds(target);
    if (!ids.length) return null;
    const map = getHistoryMap();
    let best = null;
    for (const id of ids) {
      const e = map[String(id)];
      if (!e || (!e.watchedEpisode && !e.lastSelectedEpisode)) continue;
      const scoreTime = e.lastWatchedAt || e.lastSelectedAt || 0;
      if (!best || scoreTime > (best.lastWatchedAt || best.lastSelectedAt || 0)) {
        best = e;
      }
    }
    return best;
  }

  function getContinueWatching() {
    const map = getHistoryMap();
    const raw = Object.values(map)
      .filter((item) => item && item.lastWatchedAt > 0 && item.watchedEpisode)
      .sort((a, b) => (b.lastWatchedAt || 0) - (a.lastWatchedAt || 0));

    return dedupeHistoryEntriesBySeries(raw).filter((item) => {
      const total = item.episodes;
      const doneLast = total && item.watchedEpisode >= total && (item.progressPercent || 0) >= 95;
      return !doneLast;
    });
  }

  function getRecentlyWatched() {
    const map = getHistoryMap();
    const raw = Object.values(map)
      .filter((item) => item && item.lastWatchedAt > 0 && item.watchedEpisode)
      .sort((a, b) => (b.lastWatchedAt || 0) - (a.lastWatchedAt || 0));
    return dedupeHistoryEntriesBySeries(raw);
  }

  function removeHistoryEntry(target) {
    const map = getHistoryMap();
    const ids = extractLookupIds(target);
    if (!ids.length) return getRecentlyWatched();
    ids.forEach((id) => {
      delete map[String(id)];
    });
    safeWrite(KEYS.HISTORY, map);
    return getRecentlyWatched();
  }

  function clearHistory() {
    safeWrite(KEYS.HISTORY, {});
    return [];
  }

  global.MadMaxStorage = {
    normalizeAnikotoAudio,
    getPrefs,
    updatePrefs,
    getWatchlist,
    isInWatchlist,
    toggleWatchlist,
    removeFromWatchlist,
    clearWatchlist,
    getAnimeHistory,
    getLastSelectedEpisode,
    setLastSelectedEpisode,
    recordPlaybackProgress,
    markEpisodeCompleted,
    getWatchedEpisodes,
    getContinueWatching,
    getRecentlyWatched,
    getSeriesContinueEntry,
    syncSeriesMetadata,
    removeHistoryEntry,
    clearHistory
  };
})(window);
