(function (global) {
  'use strict';

  const MAINLINE_FORMATS = new Set(['TV', 'TV_SHORT', 'ONA']);
  const INCOMPATIBLE_RELATIONS = new Set(['ALTERNATIVE', 'SPIN_OFF', 'CHARACTER', 'SUMMARY', 'SIDE_STORY', 'ADAPTATION']);
  const NON_MAINLINE_KEYWORDS = /\b(spin[- ]?off|chibi|junior high|rock lee|gakuen|sd|parody|abridged|recap|chronicle|summary|alternative|next generations|picture drama|special edition|music)\b/i;
  const FINALE_SPECIAL_KEYWORDS = /\b(final|chapter|chapters|season|part|cour|epilogue|conclusion)\b/i;

  const seriesGroupCache = new Map();

  /* ================= Text Normalization & Fuzzy Relevance ================= */
  function normalizeText(str) {
    if (!str || typeof str !== 'string') return '';
    return str
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[:\-–—\/!?.,'"`☆★×·()\[\]~+]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function generateAcronyms(normTitle) {
    const words = normTitle.split(' ').filter(Boolean);
    if (words.length < 2) return [];
    const full = words.map((w) => w[0]).join('');
    const skip = new Set(['the', 'of', 'a', 'an', 'in', 'on', 'to', 'and', 'no', 'wa', 'ga', 'wo']);
    const compact = words.filter((w) => !skip.has(w)).map((w) => w[0]).join('');
    return Array.from(new Set([full, compact].filter((a) => a.length >= 2)));
  }

  function boundedLevenshtein(a, b, maxDist = 2) {
    const m = a.length;
    const n = b.length;
    if (Math.abs(m - n) > maxDist) return maxDist + 1;
    if (a === b) return 0;

    let prev = new Array(n + 1);
    let curr = new Array(n + 1);
    for (let j = 0; j <= n; j++) prev[j] = j;

    for (let i = 1; i <= m; i++) {
      curr[0] = i;
      let rowMin = curr[0];
      for (let j = 1; j <= n; j++) {
        const cost = a[i - 1] === b[j - 1] ? 0 : 1;
        curr[j] = Math.min(
          prev[j] + 1,
          curr[j - 1] + 1,
          prev[j - 1] + cost
        );
        if (curr[j] < rowMin) rowMin = curr[j];
      }
      if (rowMin > maxDist) return maxDist + 1;
      const tmp = prev;
      prev = curr;
      curr = tmp;
    }
    return prev[n];
  }

  function bigramDice(a, b) {
    if (a.length < 2 || b.length < 2) return 0;
    const mapA = new Map();
    for (let i = 0; i < a.length - 1; i++) {
      const bg = a.slice(i, i + 2);
      mapA.set(bg, (mapA.get(bg) || 0) + 1);
    }
    let matches = 0;
    for (let i = 0; i < b.length - 1; i++) {
      const bg = b.slice(i, i + 2);
      const count = mapA.get(bg) || 0;
      if (count > 0) {
        matches += 1;
        mapA.set(bg, count - 1);
      }
    }
    return (2 * matches) / ((a.length - 1) + (b.length - 1));
  }

  function getCandidateTitles(anime) {
    const items = [];
    if (anime?.title?.english) items.push({ text: anime.title.english, weight: 30 });
    if (anime?.title?.romaji) items.push({ text: anime.title.romaji, weight: 25 });
    if (anime?.title?.native) items.push({ text: anime.title.native, weight: 20, isNative: true });
    if (Array.isArray(anime?.synonyms)) {
      for (const syn of anime.synonyms) {
        if (syn && typeof syn === 'string') items.push({ text: syn, weight: 10 });
      }
    }
    return items;
  }

  function scoreTitleCandidate(rawTitle, qRaw, qNorm, qNoSpace, qTokens, primaryBonus) {
    if (!rawTitle) return 0;
    const rawLower = rawTitle.trim().toLowerCase();
    const qRawLower = qRaw.trim().toLowerCase();

    if (rawLower === qRawLower) return 1000 + primaryBonus;

    const norm = normalizeText(rawTitle);
    if (!norm) {
      // Handle non-Latin scripts (Japanese/Korean/Chinese) where ASCII normalization may empty
      if (rawLower.startsWith(qRawLower)) return 860 + primaryBonus;
      if (rawLower.includes(qRawLower)) return 640 + primaryBonus;
      return 0;
    }

    const noSpace = norm.replace(/\s+/g, '');
    if (norm === qNorm || noSpace === qNoSpace) return 1000 + primaryBonus;

    if (norm.startsWith(qNorm)) {
      const lenPenalty = Math.min(80, Math.max(0, norm.length - qNorm.length) * 0.5);
      return 880 - lenPenalty + primaryBonus;
    }

    if (qNoSpace.length >= 2 && qNoSpace.length <= 8) {
      const acronyms = generateAcronyms(norm);
      if (acronyms.includes(qNoSpace)) return 790 + primaryBonus;
    }

    if (` ${norm} `.includes(` ${qNorm} `)) {
      return 740 + primaryBonus;
    }

    const titleTokens = norm.split(' ').filter(Boolean);
    if (qTokens.length > 0 && titleTokens.length > 0) {
      // Ordered prefix token match (e.g. "solo lev", "att on tit")
      let ti = 0;
      let orderedMatches = 0;
      for (const qt of qTokens) {
        while (ti < titleTokens.length && !titleTokens[ti].startsWith(qt)) ti += 1;
        if (ti < titleTokens.length) {
          orderedMatches += 1;
          ti += 1;
        }
      }
      if (orderedMatches === qTokens.length) {
        return 680 + Math.round((qTokens.length / titleTokens.length) * 40) + primaryBonus;
      }

      // Unordered token prefix match
      const allAnyOrder = qTokens.every((qt) => titleTokens.some((tt) => tt.startsWith(qt)));
      if (allAnyOrder) {
        return 620 + Math.round((qTokens.length / titleTokens.length) * 30) + primaryBonus;
      }
    }

    if (qNoSpace.length >= 3 && noSpace.includes(qNoSpace)) {
      return 530 + primaryBonus;
    }

    // Typo-tolerant token matching via bounded Levenshtein
    if (qTokens.length > 0 && titleTokens.length > 0) {
      let matchedTokens = 0;
      let totalSimilarity = 0;
      for (const qt of qTokens) {
        if (qt.length < 3) {
          const hit = qTokens.length === 1
            ? titleTokens.some((tt) => tt.startsWith(qt))
            : titleTokens.some((tt) => tt === qt);
          if (hit) {
            matchedTokens += 1;
            totalSimilarity += 1;
          }
          continue;
        }
        const maxDist = qt.length <= 4 ? 1 : 2;
        let bestDist = maxDist + 1;
        let bestLen = qt.length;
        for (const tt of titleTokens) {
          if (tt.startsWith(qt)) {
            bestDist = 0;
            bestLen = tt.length;
            break;
          }
          const d = boundedLevenshtein(qt, tt, maxDist);
          if (d < bestDist) {
            bestDist = d;
            bestLen = Math.max(qt.length, tt.length);
          }
        }
        if (bestDist <= maxDist) {
          matchedTokens += 1;
          totalSimilarity += Math.max(0.2, 1 - bestDist / Math.max(1, bestLen));
        }
      }
      if (matchedTokens === qTokens.length) {
        return Math.round(370 + (totalSimilarity / qTokens.length) * 110) + primaryBonus;
      }
      if (matchedTokens > 0 && qTokens.length > 1) {
        const ratio = matchedTokens / qTokens.length;
        if (ratio >= 0.5) {
          return Math.round(280 + ratio * 100) + primaryBonus;
        }
      }
    }

    // Full-string typo check & bigram dice fallback
    if (qNoSpace.length >= 4) {
      const maxFullDist = Math.min(3, Math.ceil(qNoSpace.length * 0.28));
      const fullDist = boundedLevenshtein(qNoSpace, noSpace, maxFullDist);
      if (fullDist <= maxFullDist) {
        return Math.round(350 + (1 - fullDist / Math.max(1, qNoSpace.length)) * 110) + primaryBonus;
      }
      const dice = bigramDice(qNoSpace, noSpace);
      if (dice >= 0.45) {
        return Math.round(220 + dice * 140) + primaryBonus;
      }
    }

    return 0;
  }

  function scoreAnimeMatch(anime, rawQuery) {
    const qNorm = normalizeText(rawQuery);
    const qRaw = (rawQuery || '').trim();
    if (!qRaw) return 0;

    const qNoSpace = qNorm.replace(/\s+/g, '');
    const qTokens = qNorm ? qNorm.split(' ').filter(Boolean) : [];
    const candidates = getCandidateTitles(anime);

    let best = 0;
    for (const c of candidates) {
      const s = scoreTitleCandidate(c.text, qRaw, qNorm, qNoSpace, qTokens, c.weight);
      if (s > best) best = s;
    }

    if (best <= 0) return 0;

    // Popularity & rating only act as a bounded secondary tiebreaker (< 45 pts)
    const popTiebreak = Math.min(32, Math.log10(Math.max(10, anime?.popularity || 10)) * 5.5);
    const scoreTiebreak = ((anime?.averageScore || 0) / 100) * 10;
    return best + popTiebreak + scoreTiebreak;
  }

  /* ================= Series Identity & Mainline Grouping ================= */
  function stripSeasonSuffix(rawTitle) {
    if (!rawTitle || typeof rawTitle !== 'string') return '';
    let s = rawTitle.trim();
    s = s.replace(/\s*\((?:tv|20\d{2}|19\d{2})\)\s*$/i, '').trim();

    let prev;
    do {
      prev = s;
      s = s
        .replace(/,?\s*[-–—:]?\s*(?:the\s+)?final\s+(?:season|chapter|chapters|part).*$/i, '')
        .replace(/,?\s*[-–—:]?\s*(?:season|series)\s+\d+.*$/i, '')
        .replace(/,?\s*[-–—:]?\s*\d+(?:st|nd|rd|th)\s+season.*$/i, '')
        .replace(/,?\s*[-–—:]?\s*(?:part|cour|vol\.?)\s*\d+.*$/i, '')
        .replace(/\s+(?:II|III|IV|V|VI|2nd|3rd|4th)\b(?:\s*[-–—:].*)?$/i, '')
        .replace(/\s+[2-9]$/i, '')
        .trim();
    } while (s !== prev && s.length > 0);

    return normalizeText(s);
  }

  function extractSeriesStems(media) {
    const rawList = [media?.title?.english, media?.title?.romaji].filter(Boolean);
    const stems = new Set();
    for (const raw of rawList) {
      const stem = stripSeasonSuffix(raw);
      if (stem) stems.add(stem);
    }
    return Array.from(stems);
  }

  function extractColonRoots(media) {
    const rawList = [media?.title?.english, media?.title?.romaji].filter(Boolean);
    const roots = new Set();
    for (const raw of rawList) {
      const idx = raw.search(/:\s+/);
      if (idx > 0) {
        const prefix = stripSeasonSuffix(raw.slice(0, idx));
        const wordCount = prefix ? prefix.split(' ').filter(Boolean).length : 0;
        if (prefix.length >= 6 && wordCount >= 2) {
          roots.add(prefix);
        }
      }
    }
    return Array.from(roots);
  }

  function hasAlternativeOrIncompatibleEdge(nodeA, nodeB) {
    const checkEdges = (src, targetId) => {
      const edges = src?.relations?.edges || [];
      for (const e of edges) {
        if (e?.node?.id === targetId && INCOMPATIBLE_RELATIONS.has(e.relationType)) {
          return true;
        }
      }
      return false;
    };
    return checkEdges(nodeA, nodeB.id) || checkEdges(nodeB, nodeA.id);
  }

  function isMainlineCandidateFormat(node, relationType = null, neighbor = null) {
    if (!node || node.type === 'MANGA' || node.isAdult) return false;
    if (MAINLINE_FORMATS.has(node.format)) return true;

    // Allow direct SEQUEL finale SPECIALs (e.g. AoT Final Chapters Special 1/2)
    // and symmetric traversal between two finale SPECIALs sharing the same core stem.
    if (node.format === 'SPECIAL' && neighbor && (MAINLINE_FORMATS.has(neighbor.format) || neighbor.format === 'SPECIAL')) {
      const titleCombo = `${node.title?.english || ''} ${node.title?.romaji || ''}`;
      if (!FINALE_SPECIAL_KEYWORDS.test(titleCombo)) return false;
      const aStems = extractSeriesStems(neighbor);
      const bStems = extractSeriesStems(node);
      if (!aStems.some((sa) => bStems.includes(sa))) return false;
      return relationType === 'SEQUEL' || neighbor.format === 'SPECIAL';
    }
    return false;
  }

  function titlesCompatible(nodeA, nodeB) {
    const stemsA = extractSeriesStems(nodeA);
    const stemsB = extractSeriesStems(nodeB);
    if (stemsA.length === 0 || stemsB.length === 0) return false;

    for (const sa of stemsA) {
      for (const sb of stemsB) {
        if (sa === sb) return true;
      }
    }

    const titleBText = `${nodeB.title?.english || ''} ${nodeB.title?.romaji || ''}`;
    const titleAText = `${nodeA.title?.english || ''} ${nodeA.title?.romaji || ''}`;
    if (NON_MAINLINE_KEYWORDS.test(titleBText) && !NON_MAINLINE_KEYWORDS.test(titleAText)) {
      return false;
    }

    // Strict leading word-prefix match (allows "Naruto" -> "Naruto: Shippuden")
    for (const sa of stemsA) {
      for (const sb of stemsB) {
        const shorter = sa.length <= sb.length ? sa : sb;
        const longer = sa.length <= sb.length ? sb : sa;
        if (shorter.length >= 4 && longer.startsWith(`${shorter} `)) {
          return true;
        }
      }
    }

    // Shared multi-word franchise root before ": " (e.g. "Kimetsu no Yaiba: Mugen Ressha-hen"
    // -> "Kimetsu no Yaiba: Yuukaku-hen"), without falsely merging "Fate/Zero" & "Fate/stay night"
    const rootsA = extractColonRoots(nodeA);
    const rootsB = extractColonRoots(nodeB);
    const setA = new Set([...stemsA, ...rootsA]);
    for (const rb of rootsB) {
      if (setA.has(rb)) return true;
    }
    for (const ra of rootsA) {
      if (stemsB.includes(ra)) return true;
    }

    return false;
  }

  function isValidMainlineEdge(srcNode, targetNode, relationType) {
    if (relationType !== 'PREQUEL' && relationType !== 'SEQUEL') return false;
    if (!srcNode || !targetNode || srcNode.id === targetNode.id) return false;
    if (srcNode.isAdult || (srcNode.type && srcNode.type !== 'ANIME')) return false;
    if (targetNode.isAdult || (targetNode.type && targetNode.type !== 'ANIME')) return false;
    const revRel = relationType === 'SEQUEL' ? 'PREQUEL' : 'SEQUEL';
    if (!isMainlineCandidateFormat(srcNode, revRel, targetNode)) return false;
    if (!isMainlineCandidateFormat(targetNode, relationType, srcNode)) return false;
    if (hasAlternativeOrIncompatibleEdge(srcNode, targetNode)) return false;
    if (!titlesCompatible(srcNode, targetNode)) return false;

    // Guard against branching sequels that are alternatives to each other (e.g. Fate/Zero -> 2006 vs UBW)
    if (relationType === 'SEQUEL') {
      const siblingSequels = (srcNode.relations?.edges || [])
        .filter((e) => e?.relationType === 'SEQUEL' && e.node && e.node.type === 'ANIME' && MAINLINE_FORMATS.has(e.node.format))
        .map((e) => e.node);
      if (siblingSequels.length > 1) {
        const srcStems = extractSeriesStems(srcNode);
        const targetExactMatch = extractSeriesStems(targetNode).some((ts) => srcStems.includes(ts));
        if (!targetExactMatch) return false;
      }
    }

    return true;
  }

  function getChronoTuple(m) {
    const y = m?.startDate?.year || m?.seasonYear || 9999;
    const mo = m?.startDate?.month || 13;
    const d = m?.startDate?.day || 32;
    return [y, mo, d, Number(m?.id) || 0];
  }

  function compareChrono(a, b) {
    const ta = getChronoTuple(a);
    const tb = getChronoTuple(b);
    for (let i = 0; i < ta.length; i++) {
      if (ta[i] !== tb[i]) return ta[i] - tb[i];
    }
    return 0;
  }

  function orderSeasons(seasonsList, nodeMap) {
    if (seasonsList.length <= 1) return seasonsList.slice();
    const ids = new Set(seasonsList.map((s) => s.id));
    const adj = new Map();
    const indeg = new Map();

    for (const s of seasonsList) {
      adj.set(s.id, new Set());
      indeg.set(s.id, 0);
    }

    for (const s of seasonsList) {
      const edges = s.relations?.edges || [];
      for (const e of edges) {
        const tId = e?.node?.id;
        if (!tId || !ids.has(tId)) continue;
        if (e.relationType === 'SEQUEL' && !adj.get(s.id).has(tId)) {
          adj.get(s.id).add(tId);
          indeg.set(tId, (indeg.get(tId) || 0) + 1);
        } else if (e.relationType === 'PREQUEL' && !adj.get(tId).has(s.id)) {
          adj.get(tId).add(s.id);
          indeg.set(s.id, (indeg.get(s.id) || 0) + 1);
        }
      }
    }

    const queue = seasonsList.filter((s) => indeg.get(s.id) === 0).sort(compareChrono);
    const ordered = [];
    const visited = new Set();

    while (queue.length > 0) {
      const curr = queue.shift();
      if (visited.has(curr.id)) continue;
      visited.add(curr.id);
      ordered.push(curr);

      for (const nextId of adj.get(curr.id)) {
        indeg.set(nextId, indeg.get(nextId) - 1);
        if (indeg.get(nextId) === 0) {
          queue.push(nodeMap.get(nextId));
          queue.sort(compareChrono);
        }
      }
    }

    // Fallback for any cycle in AniList graph: append remaining chronologically
    if (ordered.length < seasonsList.length) {
      const rest = seasonsList.filter((s) => !visited.has(s.id)).sort(compareChrono);
      ordered.push(...rest);
    }

    return ordered;
  }

  function deriveSeasonLabel(season, index, totalSeasons, canonicalTitle) {
    if (totalSeasons <= 1) {
      return season.title?.english || season.title?.romaji || 'Season 1';
    }
    const rawTitle = season.title?.english || season.title?.romaji || `Season ${index + 1}`;
    const normCanon = normalizeText(canonicalTitle);
    const normThis = normalizeText(rawTitle);

    if (normThis === normCanon) {
      return `Season ${index + 1}`;
    }

    // Extract clean part/season/arc suffix if it starts with the canonical title
    const lowerRaw = rawTitle.trim();
    const esc = canonicalTitle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const suffixMatch = lowerRaw.match(new RegExp(`^${esc}\\s*[:\\-–—]?\\s*(.+)$`, 'i'));
    if (suffixMatch && suffixMatch[1]) {
      const cleaned = suffixMatch[1].replace(/^[-–—:\s]+/, '').trim();
      if (cleaned) return cleaned;
    }

    return rawTitle;
  }

  function deriveCanonicalTitle(orderedSeasons) {
    if (!orderedSeasons || orderedSeasons.length === 0) return 'Untitled';
    const first = orderedSeasons[0];
    const raw = first.title?.english || first.title?.romaji || first.title?.native || 'Untitled';
    // Strip explicit "Season 1" / "Part 1" suffix if present, preserving clean canonical display title
    const cleaned = raw
      .replace(/,?\s*[-–—:]?\s*(?:season|part)\s*1\b.*$/i, '')
      .trim();
    return cleaned || raw;
  }

  function computeSeriesAggregates(orderedSeasons) {
    let totalKnownEpisodes = 0;
    let releasedEpisodes = 0;
    let hasUnknownTotals = false;
    let firstYear = null;
    let scoreSum = 0;
    let scoreCount = 0;
    const genreSet = new Set();

    for (const s of orderedSeasons) {
      const year = s.seasonYear || s.startDate?.year || null;
      if (year && (!firstYear || year < firstYear)) firstYear = year;

      if (typeof s.averageScore === 'number' && s.averageScore > 0) {
        scoreSum += s.averageScore;
        scoreCount += 1;
      }
      (s.genres || []).forEach((g) => genreSet.add(g));

      if (s.status !== 'NOT_YET_RELEASED') {
        if (s.status === 'RELEASING' && s.nextAiringEpisode?.episode) {
          releasedEpisodes += Math.max(0, s.nextAiringEpisode.episode - 1);
        } else if (typeof s.episodes === 'number' && s.episodes > 0) {
          releasedEpisodes += s.episodes;
        }
      }

      if (typeof s.episodes === 'number' && s.episodes > 0) {
        totalKnownEpisodes += s.episodes;
      } else {
        hasUnknownTotals = true;
      }
    }

    return {
      firstYear,
      seasonCount: orderedSeasons.length,
      totalKnownEpisodes,
      releasedEpisodes,
      hasUnknownTotals,
      averageScore: scoreCount > 0 ? Math.round(scoreSum / scoreCount) : null,
      genres: Array.from(genreSet)
    };
  }

  function formatRelatedLabel(relationType, format) {
    if (relationType === 'SUMMARY') return format === 'MOVIE' ? 'Recap Movie' : 'Recap Special';
    const map = {
      SIDE_STORY: 'Side Story',
      SPIN_OFF: 'Spin-Off',
      ALTERNATIVE: 'Alternate Version',
      PREQUEL: 'Prequel Special',
      SEQUEL: 'Sequel Special',
      PARENT: 'Parent Story',
      CHARACTER: 'Crossover'
    };
    if (format === 'MOVIE' && (!map[relationType] || relationType === 'SIDE_STORY')) return 'Movie';
    return map[relationType] || format || 'Related';
  }

  function collectRelatedExtras(orderedSeasons, allNodesMap) {
    const mainlineIds = new Set(orderedSeasons.map((s) => s.id));
    const extrasMap = new Map();

    for (const season of orderedSeasons) {
      for (const edge of season.relations?.edges || []) {
        const node = edge?.node;
        if (!node || node.isAdult || (node.type && node.type !== 'ANIME')) continue;
        if (mainlineIds.has(node.id)) continue;
        if (edge.relationType === 'ADAPTATION') continue;

        const fullNode = allNodesMap.get(node.id) || node;
        if (!extrasMap.has(node.id)) {
          extrasMap.set(node.id, {
            ...fullNode,
            _relationLabel: formatRelatedLabel(edge.relationType, fullNode.format),
            _relationType: edge.relationType
          });
        }
      }
    }

    return Array.from(extrasMap.values()).sort(compareChrono);
  }

  function buildSeriesGroupObject(orderedSeasons, allNodesMap) {
    const primary = orderedSeasons[0];
    const canonicalTitle = deriveCanonicalTitle(orderedSeasons);
    const agg = computeSeriesAggregates(orderedSeasons);
    const relatedExtras = collectRelatedExtras(orderedSeasons, allNodesMap);

    const seasonsWithLabels = orderedSeasons.map((s, idx) => ({
      ...s,
      _seasonNumber: idx + 1,
      _seasonLabel: deriveSeasonLabel(s, idx, orderedSeasons.length, canonicalTitle)
    }));

    return {
      canonicalId: primary.id,
      canonicalTitle,
      primary,
      seasons: seasonsWithLabels,
      memberIds: seasonsWithLabels.map((s) => s.id),
      relatedExtras,
      ...agg
    };
  }

  /**
   * Groups an existing list of AniList media items (e.g. search/browse results)
   * using their embedded PREQUEL/SEQUEL relations without extra API calls.
   */
  function groupMediaList(mediaList, options = {}) {
    const items = (mediaList || []).filter((m) => m && !m.isAdult);
    if (items.length === 0) return [];

    const itemById = new Map();
    for (const m of items) itemById.set(m.id, m);

    // Union-Find over items present in this batch
    const parent = new Map();
    const find = (id) => {
      if (parent.get(id) !== id) parent.set(id, find(parent.get(id)));
      return parent.get(id);
    };
    const union = (a, b) => {
      const ra = find(a);
      const rb = find(b);
      if (ra !== rb) parent.set(rb, ra);
    };
    for (const m of items) parent.set(m.id, m.id);

    // Build shared relation lookup (including 2-hop connection via a mutual neighbor present in edges)
    for (const m of items) {
      for (const edge of m.relations?.edges || []) {
        const target = edge?.node;
        if (!target || target.isAdult) continue;
        if (itemById.has(target.id) && isValidMainlineEdge(m, itemById.get(target.id), edge.relationType)) {
          union(m.id, target.id);
        }
      }
    }

    // Also link two items in the batch if they point to the same intermediate TV node in their edges
    // (e.g., S1 and S3 in search results when S2 wasn't returned on the page or sits between them)
    const viaNode = new Map();
    for (const m of items) {
      if (!MAINLINE_FORMATS.has(m.format)) continue;
      for (const edge of m.relations?.edges || []) {
        const target = edge?.node;
        if (!target || !isValidMainlineEdge(m, target, edge.relationType)) continue;
        if (!viaNode.has(target.id)) viaNode.set(target.id, []);
        viaNode.get(target.id).push(m.id);
      }
    }
    for (const connectedIds of viaNode.values()) {
      for (let i = 1; i < connectedIds.length; i++) {
        union(connectedIds[0], connectedIds[i]);
      }
    }

    const clusters = new Map();
    for (const m of items) {
      const root = find(m.id);
      if (!clusters.has(root)) clusters.set(root, []);
      clusters.get(root).push(m);
    }

    const groups = [];
    for (const clusterMembers of clusters.values()) {
      const nodesMap = new Map();
      clusterMembers.forEach((m) => nodesMap.set(m.id, m));

      // Include immediate un-fetched mainline PREQUEL/SEQUEL neighbors in season count / aggregate metadata
      // when building cards so "Solo Leveling" shows 2 Seasons / 25 eps even if only S1 was in the batch!
      const anchor = clusterMembers[0];
      if (isMainlineCandidateFormat(anchor)) {
        for (const m of clusterMembers) {
          for (const edge of m.relations?.edges || []) {
            const nb = edge?.node;
            if (!nb || nodesMap.has(nb.id)) continue;
            if (isValidMainlineEdge(m, nb, edge.relationType)) {
              nodesMap.set(nb.id, nb);
            }
          }
        }
      }

      const seasonCandidates = Array.from(nodesMap.values());
      const ordered = orderSeasons(seasonCandidates, nodesMap);
      const group = buildSeriesGroupObject(ordered, nodesMap);

      if (options.query) {
        let maxRelevance = 0;
        let maxMatchTier = 0;
        for (const m of clusterMembers) {
          const s = scoreAnimeMatch(m, options.query);
          if (s > maxRelevance) maxRelevance = s;
        }
        // Also score canonical series title so partial matches rank smoothly
        const canonScore = scoreAnimeMatch({
          title: { english: group.canonicalTitle, romaji: group.primary.title?.romaji, native: group.primary.title?.native },
          popularity: group.primary.popularity,
          averageScore: group.averageScore
        }, options.query);
        group.relevanceScore = Math.max(maxRelevance, canonScore);
        maxMatchTier = group.relevanceScore;
        group.hasMatch = maxMatchTier > 0;
      }

      // Preserve order rank in input array
      group._firstSeenIndex = Math.min(...clusterMembers.map((m) => items.indexOf(m)));
      groups.push(group);
    }

    if (options.query && !options.preserveOrder) {
      groups.sort((a, b) => {
        const diff = (b.relevanceScore || 0) - (a.relevanceScore || 0);
        return diff !== 0 ? diff : a._firstSeenIndex - b._firstSeenIndex;
      });
    }

    return groups;
  }

  /**
   * Resolves the full mainline season graph for a selected anime using bounded BFS
   * and batched `fetchMediaBatch(ids)` requests (cached per series member ID).
   */
  async function resolveSeriesGroup(seedMedia, fetchMediaBatchFn, options = {}) {
    if (!seedMedia || !seedMedia.id) return null;

    if (!options.forceRefresh && seriesGroupCache.has(seedMedia.id)) {
      return seriesGroupCache.get(seedMedia.id);
    }

    const nodeMap = new Map();
    nodeMap.set(seedMedia.id, seedMedia);

    const isSeedMainline = isMainlineCandidateFormat(seedMedia);
    const mainlineMap = new Map();
    mainlineMap.set(seedMedia.id, seedMedia);

    if (isSeedMainline && typeof fetchMediaBatchFn === 'function') {
      const visited = new Set([seedMedia.id]);
      let frontier = [seedMedia];
      const MAX_DEPTH = 10;
      const MAX_NODES = 24;
      const MAX_BATCHES = 9;
      let batches = 0;

      for (let depth = 0; depth < MAX_DEPTH && frontier.length > 0 && mainlineMap.size < MAX_NODES; depth++) {
        const toFetchIds = new Set();
        const queuedFrontier = [];
        for (const curr of frontier) {
          for (const edge of curr.relations?.edges || []) {
            const nb = edge?.node;
            if (!nb) continue;
            if (!nodeMap.has(nb.id)) nodeMap.set(nb.id, nb);
            if (visited.has(nb.id)) continue;
            if (isValidMainlineEdge(curr, nb, edge.relationType)) {
              let incompatibleWithExisting = false;
              for (const existing of mainlineMap.values()) {
                if (hasAlternativeOrIncompatibleEdge(existing, nb)) {
                  incompatibleWithExisting = true;
                  break;
                }
              }
              if (incompatibleWithExisting) continue;
              visited.add(nb.id);
              if (nb.relations?.edges) {
                mainlineMap.set(nb.id, nb);
                queuedFrontier.push(nb);
              } else {
                toFetchIds.add(nb.id);
              }
            }
          }
        }

        if (toFetchIds.size === 0) {
          frontier = queuedFrontier;
          continue;
        }
        if (batches >= MAX_BATCHES) {
          for (const fid of toFetchIds) {
            if (nodeMap.has(fid)) mainlineMap.set(fid, nodeMap.get(fid));
          }
          break;
        }
        batches += 1;
        try {
          const fetched = await fetchMediaBatchFn(Array.from(toFetchIds).slice(0, MAX_NODES), options);
          const nextFrontier = queuedFrontier.slice();
          for (const item of fetched || []) {
            if (!item || item.isAdult) continue;
            nodeMap.set(item.id, item);
            mainlineMap.set(item.id, item);
            nextFrontier.push(item);
          }
          frontier = nextFrontier;
        } catch {
          for (const fid of toFetchIds) {
            if (nodeMap.has(fid)) mainlineMap.set(fid, nodeMap.get(fid));
          }
          break;
        }
      }
    } else if (isSeedMainline) {
      // Offline/local fallback without batch fetcher
      for (const edge of seedMedia.relations?.edges || []) {
        const nb = edge?.node;
        if (nb && isValidMainlineEdge(seedMedia, nb, edge.relationType)) {
          nodeMap.set(nb.id, nb);
          mainlineMap.set(nb.id, nb);
        }
      }
    }

    const ordered = orderSeasons(Array.from(mainlineMap.values()), mainlineMap);
    const group = buildSeriesGroupObject(ordered, nodeMap);

    // Cache under every member season ID for fast repeat navigation
    for (const s of group.seasons) {
      seriesGroupCache.set(s.id, group);
    }
    return group;
  }

  function clearGroupCache() {
    seriesGroupCache.clear();
  }

  global.MadMaxSeries = {
    normalizeText,
    scoreAnimeMatch,
    stripSeasonSuffix,
    extractSeriesStems,
    isValidMainlineEdge,
    groupMediaList,
    resolveSeriesGroup,
    clearGroupCache
  };
})(window);
