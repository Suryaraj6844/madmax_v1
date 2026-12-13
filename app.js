(function (global) {
  'use strict';

  const Storage = global.MadMaxStorage;
  const API = global.MadMaxAPI;
  const Series = global.MadMaxSeries;
  const Providers = global.MadMaxProviders;

  const $ = (id) => document.getElementById(id);

  // A small resident collection keeps the home screen useful while the live catalog loads.
  const staffPicks = [
    [1, 'Cowboy Bebop', 'bebop', 1998, 26, ['Action', 'Sci-Fi'], 'Spike Spiegel and the Bebop crew chase bounties across the solar system, one bad payday at a time.'],
    [205, 'Samurai Champloo', 'champloo', 2004, 26, ['Action', 'Adventure'], 'Two rival swordsmen join Fuu on her search for a samurai who smells of sunflowers.'],
    [47, 'Akira', 'akira', 1988, 1, ['Action', 'Sci-Fi'], 'A motorcycle gang is drawn into a battle over a terrifying psychic power in Neo-Tokyo.'],
    [30, 'Neon Genesis Evangelion', 'evangelion', 1995, 26, ['Mecha', 'Drama'], 'Summoned to Tokyo-3 by his father, Shinji becomes the pilot of Evangelion Unit-01.'],
    [199, 'Spirited Away', 'spirited-away', 2001, 1, ['Adventure', 'Fantasy'], 'Chihiro enters a bathhouse for spirits in a bid to save her parents and find her way home.'],
    [6, 'Trigun', 'trigun', 1998, 26, ['Action', 'Adventure'], 'A huge bounty follows Vash the Stampede across a desert planet, much to the dismay of two insurance agents.']
  ].map(([id, name, image, seasonYear, episodes, genres, description]) => ({
    id, title: { english: name }, seasonYear, episodes, genres, description,
    format: episodes === 1 ? 'MOVIE' : 'TV', status: 'FINISHED',
    coverImage: { large: `assets/${image}.webp` },
    bannerImage: id === 1 ? 'assets/bebop-banner.webp' : null
  }));

  const state = {
    currentView: 'home',
    homeData: null,
    heroSlides: [],
    heroIndex: 0,
    heroTimer: null,

    browse: {
      search: '',
      genre: '',
      year: '',
      season: '',
      format: '',
      status: '',
      sort: 'POPULARITY_DESC',
      page: 1,
      items: [],
      seenCanonicalIds: new Set(),
      seenMemberIds: new Set(),
      pageInfo: null,
      abortController: null,
      debounceTimer: null
    },

    details: {
      anime: null,
      seriesGroup: null,
      activeSeasonIndex: 0,
      seasonCache: {},
      ranges: null,
      currentRange: null,
      abortController: null,
      expandedSynopsis: false
    },

    watch: {
      anime: null,
      seriesGroup: null,
      episodes: [],
      currentEpisode: 1,
      ranges: null,
      currentRange: null,
      audio: 'sub',
      anikotoAudio: 'auto',
      zokoTrack: 'sub',
      server: 'zoko',
      internalRoute: 'anilist',
      serverStatuses: {},
      sessionCounter: 0,
      activeSession: null,
      resolveController: null,
      autoNextTimer: null,
      skipToastTimer: null,
      theaterMode: false,
      focusMode: false,
      abortController: null
    },

    schedule: {
      days: [],
      activeDayIndex: 0,
      entries: [],
      countdownTimer: null,
      abortController: null
    },

    library: {
      activeTab: 'continue'
    },

    quickSearch: {
      timer: null,
      abortController: null,
      items: [],
      activeIndex: -1,
      lastQuery: ''
    }
  };

  /* ================= Utilities & Toasts ================= */
  function showToast(message, isError = false) {
    const container = $('toastContainer');
    if (!container) return;
    const toast = document.createElement('div');
    toast.className = `toast${isError ? ' error' : ''}`;
    toast.textContent = message;
    container.appendChild(toast);
    setTimeout(() => {
      toast.remove();
    }, 3400);
  }

  function prefersReducedMotion() {
    const prefs = Storage.getPrefs();
    if (prefs.reducedEffects) return true;
    return Boolean(global.matchMedia && global.matchMedia('(prefers-reduced-motion: reduce)').matches);
  }

  function applyPreferencesToBody() {
    const prefs = Storage.getPrefs();
    document.body.classList.toggle('reduced-effects', Boolean(prefs.reducedEffects));
  }

  function renderCardSkeletons(container, count = 12) {
    container.innerHTML = '';
    const frag = document.createDocumentFragment();
    for (let i = 0; i < count; i++) {
      const skel = document.createElement('div');
      skel.className = 'card-skeleton';
      skel.innerHTML = `
        <div class="card-skeleton-poster skeleton"></div>
        <div class="card-skeleton-lines">
          <div class="skel-line skeleton"></div>
          <div class="skel-line short skeleton"></div>
        </div>
      `;
      frag.appendChild(skel);
    }
    container.appendChild(frag);
  }

  function createErrorBanner(err, onRetry) {
    const wrap = document.createElement('div');
    const title = document.createElement('h3');
    const desc = document.createElement('p');
    const retryBtn = document.createElement('button');
    retryBtn.type = 'button';
    retryBtn.className = 'btn btn-primary';
    retryBtn.textContent = 'Try Again';
    retryBtn.addEventListener('click', onRetry);

    if (err?.code === 'NETWORK_ERROR') {
      title.textContent = 'Connection Issue';
    } else if (err?.code === 'RATE_LIMITED') {
      title.textContent = 'Catalog Busy';
    } else {
      title.textContent = 'Unable to Load Content';
    }
    desc.textContent = err?.message || 'An unexpected error occurred while fetching anime metadata.';

    wrap.append(title, desc, retryBtn);
    return wrap;
  }

  /* ================= Unified Series Helpers & Reusable Card ================= */
  function isSeriesGroup(item) {
    return Boolean(item && Array.isArray(item.seasons) && item.primary && item.canonicalId);
  }

  function extractShortSeasonBadge(seasonLabel) {
    if (!seasonLabel) return '';
    const m = /^Season\s+(\d+)/i.exec(seasonLabel);
    if (m) return `S${m[1]}`;
    return seasonLabel.length <= 8 ? seasonLabel : seasonLabel.slice(0, 8);
  }

  function buildWatchSeriesMeta() {
    const anime = state.watch.anime;
    const group = state.watch.seriesGroup;
    if (!anime) return null;
    if (!group) {
      return {
        canonicalId: anime.canonicalId || anime.id,
        canonicalTitle: anime.canonicalTitle || API.getTitle(anime),
        memberIds: anime.seasonIds || [anime.id],
        seasonCount: anime.seasonCount || 1
      };
    }
    const seasonObj = group.seasons.find((s) => Number(s.id) === Number(anime.id));
    return {
      canonicalId: group.canonicalId,
      canonicalTitle: group.canonicalTitle,
      memberIds: group.memberIds,
      seasonCount: group.seasonCount,
      totalKnownEpisodes: group.totalKnownEpisodes,
      seasonLabel: seasonObj?._seasonLabel || null
    };
  }

  function formatGroupEpisodeLabel(group) {
    if (group.totalKnownEpisodes > 0) {
      return `${group.totalKnownEpisodes}${group.hasUnknownTotals ? '+' : ''} eps`;
    }
    if (group.releasedEpisodes > 0) return `${group.releasedEpisodes} eps released`;
    const primary = group.primary;
    if (primary.status === 'RELEASING') return 'Airing';
    if (primary.status === 'NOT_YET_RELEASED') return 'Upcoming';
    return '';
  }

  function createAnimeCard(input, options = {}) {
    const group = isSeriesGroup(input) ? input : null;
    const anime = group ? group.primary : input;
    const title = group ? group.canonicalTitle : (anime.canonicalTitle || API.getTitle(anime));
    const poster = anime.coverImage?.extraLarge || anime.coverImage?.large || anime.coverImage?.medium || '';
    const navTargetId = options.directWatchEp
      ? anime.id
      : (group ? group.canonicalId : (anime.canonicalId || anime.id));
    const score = group ? group.averageScore : anime.averageScore;
    const seasonCount = group ? group.seasonCount : (Number(anime.seasonCount) || 1);

    const card = document.createElement('article');
    card.className = `anime-card${group ? ' is-series' : ''}`;
    card.tabIndex = 0;
    card.setAttribute('role', 'button');
    card.setAttribute('aria-label', title);

    const posterWrap = document.createElement('div');
    posterWrap.className = 'card-poster-wrap';

    if (poster) {
      const img = document.createElement('img');
      img.loading = 'lazy';
      img.decoding = 'async';
      img.alt = title;
      const reveal = () => img.classList.add('is-loaded');
      img.addEventListener('load', reveal, { once: true });
      img.addEventListener('error', () => {
        reveal();
        posterWrap.classList.add('poster-missing');
      }, { once: true });
      img.src = poster;
      if (img.complete) reveal();
      posterWrap.appendChild(img);
    } else {
      posterWrap.classList.add('poster-missing');
    }

    const topBadges = document.createElement('div');
    topBadges.className = 'card-top-badges';

    if (options.badgeEpLabel) {
      const epBadge = document.createElement('span');
      epBadge.className = 'card-badge badge-ep';
      epBadge.textContent = options.badgeEpLabel;
      topBadges.appendChild(epBadge);
    } else if (score) {
      const scoreBadge = document.createElement('span');
      scoreBadge.className = 'card-badge badge-score';
      scoreBadge.textContent = `★ ${(score / 10).toFixed(1)}`;
      topBadges.appendChild(scoreBadge);
    }

    if ((seasonCount > 1 || (group && anime.format !== 'MOVIE')) && !options.directWatchEp && !options.badgeEpLabel) {
      const sBadge = document.createElement('span');
      sBadge.className = 'card-badge badge-season';
      sBadge.textContent = `${seasonCount} Season${seasonCount === 1 ? '' : 's'}`;
      topBadges.appendChild(sBadge);
    } else if (anime.format && !options.badgeEpLabel) {
      const fmtBadge = document.createElement('span');
      fmtBadge.className = 'card-badge badge-format';
      fmtBadge.textContent = API.formatMediaType(anime.format);
      topBadges.appendChild(fmtBadge);
    }
    posterWrap.appendChild(topBadges);

    const hoverLayer = document.createElement('div');
    hoverLayer.className = 'card-hover-layer';
    const hoverInner = document.createElement('span');
    hoverInner.className = 'card-hover-inner';
    const playCircle = document.createElement('span');
    playCircle.className = 'card-play-circle';
    playCircle.innerHTML = '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>';
    const hoverLabel = document.createElement('span');
    hoverLabel.className = 'card-hover-label';
    hoverLabel.textContent = options.hoverLabel
      || (options.directWatchEp ? `Resume Ep ${options.directWatchEp}` : 'View Details');
    hoverInner.append(playCircle, hoverLabel);
    hoverLayer.appendChild(hoverInner);
    posterWrap.appendChild(hoverLayer);

    if (options.onRemove) {
      const removeBtn = document.createElement('button');
      removeBtn.type = 'button';
      removeBtn.className = 'card-quick-action remove-action';
      removeBtn.title = options.removeTitle || 'Remove';
      removeBtn.setAttribute('aria-label', options.removeTitle || 'Remove');
      removeBtn.textContent = '✕';
      removeBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        options.onRemove(input);
      });
      posterWrap.appendChild(removeBtn);
    } else if (options.showWatchlistToggle !== false) {
      const wlTarget = group || anime;
      const saved = Storage.isInWatchlist(wlTarget);
      const bmBtn = document.createElement('button');
      bmBtn.type = 'button';
      bmBtn.className = `card-quick-action${saved ? ' saved' : ''}`;
      bmBtn.title = saved ? 'Remove from Watchlist' : 'Add to Watchlist';
      bmBtn.setAttribute('aria-label', bmBtn.title);
      bmBtn.innerHTML = saved
        ? '<svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor"><path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"/></svg>'
        : '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"/></svg>';
      bmBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const res = Storage.toggleWatchlist(wlTarget);
        showToast(res.added ? `Added "${title}" to Watchlist` : `Removed "${title}" from Watchlist`);
        if (state.currentView === 'home') {
          renderHomeRails();
        } else if (state.currentView === 'library') {
          renderLibrary();
        }
        bmBtn.classList.toggle('saved', res.added);
        bmBtn.title = res.added ? 'Remove from Watchlist' : 'Add to Watchlist';
        bmBtn.setAttribute('aria-label', bmBtn.title);
        bmBtn.innerHTML = res.added
          ? '<svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor"><path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"/></svg>'
          : '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"/></svg>';
      });
      posterWrap.appendChild(bmBtn);
    }

    if (typeof options.progressPercent === 'number' && options.progressPercent > 0) {
      const bar = document.createElement('div');
      bar.className = 'card-progress-bar';
      const fill = document.createElement('div');
      fill.className = 'card-progress-fill';
      fill.style.width = `${Math.min(100, Math.max(4, options.progressPercent))}%`;
      bar.appendChild(fill);
      posterWrap.appendChild(bar);
    }

    const body = document.createElement('div');
    body.className = 'card-body';

    const titleEl = document.createElement('div');
    titleEl.className = 'card-title';
    titleEl.textContent = title;

    const metaEl = document.createElement('div');
    metaEl.className = 'card-meta';
    const metaParts = [];
    if (options.subtitle) {
      metaParts.push(options.subtitle);
    } else if (group) {
      if (group.firstYear) metaParts.push(String(group.firstYear));
      const epStr = formatGroupEpisodeLabel(group);
      if (epStr) metaParts.push(epStr);
      if (options.showGenres && group.genres?.length) {
        metaParts.push(group.genres.slice(0, 2).join(', '));
      }
    } else {
      if (anime.seasonYear) metaParts.push(String(anime.seasonYear));
      if (anime.aggregateEpisodes) metaParts.push(`${anime.aggregateEpisodes} eps`);
      else if (anime.episodes) metaParts.push(`${anime.episodes} eps`);
      else if (anime.status === 'RELEASING') metaParts.push('Airing');
      else if (anime.status === 'NOT_YET_RELEASED') metaParts.push('Upcoming');
      if (options.relationLabel) metaParts.unshift(options.relationLabel);
    }
    metaEl.textContent = metaParts.join(' · ') || 'Anime';

    body.append(titleEl, metaEl);
    card.append(posterWrap, body);

    const openTarget = () => {
      if (options.directWatchEp) {
        navigate(`#/watch/${anime.id}/${options.directWatchEp}`);
      } else {
        navigate(`#/anime/${navTargetId}`);
      }
    };

    card.addEventListener('click', openTarget);
    card.addEventListener('keydown', (e) => {
      if (e.target === card && (e.key === 'Enter' || e.key === ' ')) {
        e.preventDefault();
        openTarget();
      }
    });

    return card;
  }

  /* ================= Router & View Switching ================= */
  function navigate(hash) {
    if (global.location.hash === hash) {
      handleRouteChange();
    } else {
      global.location.hash = hash;
    }
  }

  function updateNavHighlight(activeRoute) {
    document.querySelectorAll('[data-nav]').forEach((el) => {
      el.classList.toggle('active', el.dataset.nav === activeRoute);
    });
  }

  function hideAllViews() {
    ['viewHome', 'viewBrowse', 'viewDetails', 'viewWatch', 'viewSchedule', 'viewLibrary'].forEach((id) => {
      $(id).classList.add('hidden');
    });
  }

  function stopHeroAutoAdvance() {
    if (state.heroTimer) {
      clearInterval(state.heroTimer);
      state.heroTimer = null;
    }
  }

  function stopScheduleCountdown() {
    if (state.schedule.countdownTimer) {
      clearInterval(state.schedule.countdownTimer);
      state.schedule.countdownTimer = null;
    }
  }

  function handleRouteChange() {
    const rawHash = global.location.hash || '#/';
    const clean = rawHash.startsWith('#') ? rawHash.slice(1) : rawHash;
    const [pathPart, queryPart] = clean.split('?');
    const segments = pathPart.split('/').filter(Boolean);
    const params = new URLSearchParams(queryPart || '');

    closeMobileNav();
    closeQuickSearchDropdown();

    let nextView = 'home';
    if (segments[0] === 'browse') nextView = 'browse';
    else if (segments[0] === 'schedule') nextView = 'schedule';
    else if (segments[0] === 'library') nextView = 'library';
    else if (segments[0] === 'anime' && segments[1]) nextView = 'details';
    else if (segments[0] === 'watch' && segments[1]) nextView = 'watch';

    if (state.currentView === 'watch' && nextView !== 'watch') {
      stopWatchPlayback();
    }
    if (nextView !== 'home') {
      stopHeroAutoAdvance();
    }
    if (nextView !== 'schedule') {
      stopScheduleCountdown();
    }

    state.currentView = nextView;
    hideAllViews();

    if (nextView === 'home') {
      updateNavHighlight('home');
      $('viewHome').classList.remove('hidden');
      loadHomeView();
    } else if (nextView === 'browse') {
      updateNavHighlight('browse');
      $('viewBrowse').classList.remove('hidden');
      loadBrowseView(params);
    } else if (nextView === 'schedule') {
      updateNavHighlight('schedule');
      $('viewSchedule').classList.remove('hidden');
      loadScheduleView();
    } else if (nextView === 'library') {
      updateNavHighlight('library');
      $('viewLibrary').classList.remove('hidden');
      renderLibrary();
    } else if (nextView === 'details') {
      updateNavHighlight('');
      $('viewDetails').classList.remove('hidden');
      loadDetailsView(Number(segments[1]));
    } else if (nextView === 'watch') {
      updateNavHighlight('');
      $('viewWatch').classList.remove('hidden');
      const animeId = Number(segments[1]);
      const rawEpisode = segments[2];
      const ep = rawEpisode === undefined ? null
        : (/^\d+(?:\.\d+)?$/.test(rawEpisode) ? Number(rawEpisode) : NaN);
      loadWatchView(animeId, ep, params);
    }

    if (!state.watch.focusMode) {
      global.scrollTo({ top: 0, behavior: 'auto' });
    }
  }

  /* ================= Home View & Hero Carousel ================= */
  async function loadHomeView() {
    if (state.homeData) {
      renderHeroBanner();
      renderHomeRails();
      startHeroAutoAdvance();
      return;
    }

    $('homeError').classList.add('hidden');
    state.heroSlides = staffPicks;
    renderHeroBanner();
    renderHomeRails();
    startHeroAutoAdvance();

    try {
      const data = await API.fetchHomeData();
      state.homeData = data;
      const withBanner = data.hero.filter((m) => Boolean(m.bannerImage));
      const liveSlides = (withBanner.length >= 4 ? withBanner : data.hero).filter((m) => m.id !== staffPicks[0].id);
      if (liveSlides.length) {
        state.heroSlides = [staffPicks[0], ...liveSlides.slice(0, 5)];
        state.heroIndex = 0;
      }

      renderHeroBanner();
      renderHomeRails();
      startHeroAutoAdvance();
    } catch (err) {
      const errBox = $('homeError');
      errBox.innerHTML = '';
      errBox.appendChild(createErrorBanner(err, () => {
        state.homeData = null;
        loadHomeView();
      }));
      errBox.classList.remove('hidden');
    }
  }

  function startHeroAutoAdvance() {
    stopHeroAutoAdvance();
    if (state.currentView !== 'home' || prefersReducedMotion() || state.heroSlides.length <= 1) return;
    state.heroTimer = setInterval(() => {
      if (state.currentView === 'home' && !document.hidden && !$('heroBanner').matches(':hover, :focus-within')) {
        state.heroIndex = (state.heroIndex + 1) % state.heroSlides.length;
        renderHeroBanner();
      }
    }, 11000);
  }

  function renderHeroBanner() {
    const container = $('heroBanner');
    if (!state.heroSlides.length) {
      container.innerHTML = '';
      return;
    }

    const anime = state.heroSlides[state.heroIndex] || state.heroSlides[0];
    const title = API.getTitle(anime);
    const hasBanner = Boolean(anime.bannerImage);
    const posterUrl = anime.coverImage?.extraLarge || anime.coverImage?.large || anime.coverImage?.medium || '';
    const coverColor = anime.coverImage?.color || '';
    const inWatchlist = Storage.isInWatchlist(anime.id);
    const historyEntry = Storage.getAnimeHistory(anime.id);
    const startEp = historyEntry?.watchedEpisode || historyEntry?.lastSelectedEpisode || 1;
    const isUpcoming = anime.status === 'NOT_YET_RELEASED';

    container.style.setProperty(
      '--hero-accent',
      /^#[0-9a-f]{6}$/i.test(coverColor) ? coverColor : 'var(--accent)'
    );
    const focusedControl = container.contains(document.activeElement) ? document.activeElement : null;
    const focusedNavLabel = focusedControl?.closest('.hero-nav-controls') ? focusedControl.getAttribute('aria-label') : null;
    container.innerHTML = '';
    const slide = document.createElement('div');
    slide.className = 'hero-slide';

    const bg = document.createElement('div');
    bg.className = `hero-backdrop${hasBanner ? '' : ' poster-fallback'}`;
    if (hasBanner) bg.style.backgroundImage = `url("${anime.bannerImage}")`;

    const scrim = document.createElement('div');
    scrim.className = 'hero-scrim';

    const content = document.createElement('div');
    content.className = 'hero-content';

    const box = document.createElement('div');
    box.className = 'hero-spotlight-box';

    const rankBadge = document.createElement('div');
    rankBadge.className = 'hero-rank-badge';
    rankBadge.innerHTML = '<svg viewBox="0 0 24 24" width="15" height="15" fill="currentColor" aria-hidden="true"><path d="m12 1 2.9 7.5L22 12l-7.1 3.1L12 23l-3.1-7.9L2 12l6.9-3.5z"/></svg> In the spotlight';

    const h1 = document.createElement('h1');
    h1.className = 'hero-title';
    if (anime === staffPicks[0]) {
      h1.append('Cowboy ');
      const secondLine = document.createElement('span');
      secondLine.textContent = 'Bebop';
      h1.appendChild(secondLine);
    } else {
      h1.textContent = title;
    }

    const metaRow = document.createElement('div');
    metaRow.className = 'hero-meta-row';
    if (anime.averageScore) {
      const s = document.createElement('span');
      s.className = 'meta-pill score';
      s.textContent = `★ ${(anime.averageScore / 10).toFixed(1)}`;
      metaRow.appendChild(s);
    }
    if (anime.format) {
      const f = document.createElement('span');
      f.className = 'meta-pill accent';
      f.textContent = API.formatMediaType(anime.format);
      metaRow.appendChild(f);
    }
    if (anime.seasonYear) {
      const y = document.createElement('span');
      y.className = 'meta-pill';
      y.textContent = String(anime.seasonYear);
      metaRow.appendChild(y);
    }
    const epCount = anime.episodes
      ? `${anime.episodes} Episode${anime.episodes === 1 ? '' : 's'}`
      : (anime.nextAiringEpisode?.episode ? `${Math.max(1, anime.nextAiringEpisode.episode - 1)} Released` : API.formatStatus(anime.status));
    const epPill = document.createElement('span');
    epPill.className = 'meta-pill';
    epPill.textContent = epCount;
    if (anime.format !== 'MOVIE') metaRow.appendChild(epPill);

    const genresWrap = document.createElement('div');
    genresWrap.className = 'hero-genres';
    (anime.genres || []).slice(0, 4).forEach((g) => {
      const tag = document.createElement('span');
      tag.className = 'hero-genre-tag';
      tag.textContent = g;
      genresWrap.appendChild(tag);
    });

    const desc = document.createElement('p');
    desc.className = 'hero-desc';
    desc.textContent = API.cleanDescription(anime.description);

    const actions = document.createElement('div');
    actions.className = 'hero-actions';

    const watchBtn = document.createElement('button');
    watchBtn.type = 'button';
    watchBtn.className = 'btn btn-primary btn-lg';
    watchBtn.innerHTML = `<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><path d="M8 5v14l11-7z"/></svg> <span></span>`;
    watchBtn.querySelector('span').textContent = isUpcoming
      ? 'View Details'
      : (historyEntry?.watchedEpisode ? `Continue Ep ${startEp}` : 'Watch Now');
    watchBtn.addEventListener('click', () => {
      if (isUpcoming) navigate(`#/anime/${anime.id}`);
      else navigate(`#/watch/${anime.id}/${startEp}`);
    });

    const listBtn = document.createElement('button');
    listBtn.type = 'button';
    listBtn.className = `btn btn-glass btn-lg${inWatchlist ? ' in-list' : ''}`;
    listBtn.textContent = inWatchlist ? '✓ Watchlist' : '+ Watchlist';
    listBtn.setAttribute('aria-pressed', String(inWatchlist));
    listBtn.addEventListener('click', () => {
      const res = Storage.toggleWatchlist(anime);
      listBtn.classList.toggle('in-list', res.added);
      listBtn.textContent = res.added ? '✓ Watchlist' : '+ Watchlist';
      listBtn.setAttribute('aria-pressed', String(res.added));
      showToast(res.added ? `Added "${title}" to Watchlist` : `Removed "${title}" from Watchlist`);
      renderHomeRails();
    });

    const infoBtn = document.createElement('button');
    infoBtn.type = 'button';
    infoBtn.className = 'btn btn-ghost btn-lg';
    infoBtn.setAttribute('aria-label', `View details for ${title}`);
    infoBtn.title = 'Anime details';
    infoBtn.innerHTML = '<svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 11v6m0-10v1"/></svg>';
    infoBtn.addEventListener('click', () => navigate(`#/anime/${anime.id}`));

    actions.append(watchBtn, listBtn);
    if (!isUpcoming) actions.append(infoBtn);
    box.append(rankBadge, h1, metaRow, genresWrap, desc, actions);
    content.appendChild(box);

    if (!hasBanner && posterUrl) {
      const artCard = document.createElement('aside');
      artCard.className = 'hero-art-card';
      artCard.setAttribute('aria-hidden', 'true');

      const artFrame = document.createElement('div');
      artFrame.className = 'hero-art-frame';

      const artImg = document.createElement('img');
      artImg.src = posterUrl;
      artImg.alt = '';
      artImg.loading = 'eager';
      artImg.decoding = 'async';

      artFrame.appendChild(artImg);
      artCard.appendChild(artFrame);
      content.appendChild(artCard);
    } else {
      content.classList.add('no-art');
    }

    // Carousel navigation
    const navControls = document.createElement('div');
    navControls.className = 'hero-nav-controls';

    const prevBtn = document.createElement('button');
    prevBtn.type = 'button';
    prevBtn.className = 'hero-arrow-btn';
    prevBtn.setAttribute('aria-label', 'Previous featured anime');
    prevBtn.innerHTML = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.4"><polyline points="15 18 9 12 15 6"></polyline></svg>';
    prevBtn.addEventListener('click', () => {
      state.heroIndex = (state.heroIndex - 1 + state.heroSlides.length) % state.heroSlides.length;
      renderHeroBanner();
      startHeroAutoAdvance();
    });

    const dotsWrap = document.createElement('div');
    dotsWrap.className = 'hero-dots';
    state.heroSlides.forEach((_, idx) => {
      const dot = document.createElement('button');
      dot.type = 'button';
      dot.className = `hero-dot${idx === state.heroIndex ? ' active' : ''}`;
      dot.setAttribute('aria-current', String(idx === state.heroIndex));
      dot.setAttribute('aria-label', `Featured slide ${idx + 1}`);
      dot.addEventListener('click', () => {
        state.heroIndex = idx;
        renderHeroBanner();
        startHeroAutoAdvance();
      });
      dotsWrap.appendChild(dot);
    });

    const nextBtn = document.createElement('button');
    nextBtn.type = 'button';
    nextBtn.className = 'hero-arrow-btn';
    nextBtn.setAttribute('aria-label', 'Next featured anime');
    nextBtn.innerHTML = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.4"><polyline points="9 18 15 12 9 6"></polyline></svg>';
    nextBtn.addEventListener('click', () => {
      state.heroIndex = (state.heroIndex + 1) % state.heroSlides.length;
      renderHeroBanner();
      startHeroAutoAdvance();
    });

    const position = document.createElement('span');
    position.className = 'hero-position';
    position.textContent = `${String(state.heroIndex + 1).padStart(2, '0')} / ${String(state.heroSlides.length).padStart(2, '0')}`;
    navControls.append(position, dotsWrap, prevBtn, nextBtn);
    slide.append(bg, scrim, content, navControls);


    container.appendChild(slide);
    if (focusedNavLabel) {
      Array.from(navControls.querySelectorAll('button')).find((btn) => btn.getAttribute('aria-label') === focusedNavLabel)?.focus({ preventScroll: true });
    }
  }

  function createRailSection(title, items, options = {}) {
    if (!items || items.length === 0) return null;

    const section = document.createElement('section');
    section.className = 'rail-section';

    const header = document.createElement('div');
    header.className = 'rail-header';

    const titleWrap = document.createElement('div');
    titleWrap.className = 'rail-title-wrap';
    titleWrap.innerHTML = '<span class="rail-accent-bar"></span>';
    const h2 = document.createElement('h2');
    h2.className = 'rail-title';
    h2.textContent = title;
    titleWrap.appendChild(h2);

    const actions = document.createElement('div');
    actions.className = 'rail-actions';
    if (options.moreHref) {
      const more = document.createElement('a');
      more.className = 'rail-more-link';
      more.href = options.moreHref;
      more.textContent = options.moreLabel || 'View All';
      actions.appendChild(more);
    }

    const leftBtn = document.createElement('button');
    leftBtn.type = 'button';
    leftBtn.className = 'rail-scroll-btn';
    leftBtn.setAttribute('aria-label', `Scroll ${title} left`);
    leftBtn.innerHTML = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.4"><polyline points="15 18 9 12 15 6"></polyline></svg>';

    const rightBtn = document.createElement('button');
    rightBtn.type = 'button';
    rightBtn.className = 'rail-scroll-btn';
    rightBtn.setAttribute('aria-label', `Scroll ${title} right`);
    rightBtn.innerHTML = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.4"><polyline points="9 18 15 12 9 6"></polyline></svg>';

    actions.append(leftBtn, rightBtn);
    header.append(titleWrap, actions);

    const track = document.createElement('div');
    track.className = 'rail-track';

    items.forEach((item) => {
      const cardOpts = typeof options.cardOptions === 'function' ? options.cardOptions(item) : {};
      track.appendChild(createAnimeCard(item, cardOpts));
    });

    leftBtn.addEventListener('click', () => {
      track.scrollBy({ left: -Math.max(320, track.clientWidth * 0.78), behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
    });
    rightBtn.addEventListener('click', () => {
      track.scrollBy({ left: Math.max(320, track.clientWidth * 0.78), behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
    });

    section.append(header, track);
    return section;
  }

  function renderHomeRails() {
    const container = $('homeRails');
    container.innerHTML = '';
    const frag = document.createDocumentFragment();

    const continueList = Storage.getContinueWatching();
    if (continueList.length > 0) {
      const cw = createRailSection('Continue Watching', continueList, {
        moreHref: '#/library',
        moreLabel: 'Manage',
        cardOptions: (item) => {
          const sTag = (item.seasonCount > 1 && item.seasonLabel) ? `${extractShortSeasonBadge(item.seasonLabel)} · ` : '';
          return {
            badgeEpLabel: `${sTag}Ep ${item.watchedEpisode}`,
            progressPercent: item.progressPercent || 5,
            directWatchEp: item.watchedEpisode,
            subtitle: item.durationSeconds
              ? `${sTag}Ep ${item.watchedEpisode} · ${Math.floor(item.progressSeconds / 60)}m / ${Math.floor(item.durationSeconds / 60)}m`
              : `${sTag}Episode ${item.watchedEpisode}`,
            removeTitle: 'Remove from Continue Watching',
            onRemove: (entry) => {
              Storage.removeHistoryEntry(entry.seasonIds || entry.id);
              renderHomeRails();
              showToast(`Removed "${entry.canonicalTitle || API.getTitle(entry)}" from history`);
            }
          };
        }
      });
      if (cw) frag.appendChild(cw);
    }

    const watchlist = Storage.getWatchlist();
    if (watchlist.length > 0) {
      const wl = createRailSection('My Watchlist', watchlist, {
        moreHref: '#/library',
        moreLabel: 'View Library'
      });
      if (wl) frag.appendChild(wl);
    }

    frag.appendChild(createRailSection('MadMax Picks', staffPicks));
    const data = state.homeData;
    if (data) {
      const groupList = (list) => (Series ? Series.groupMediaList(list || []) : (list || []));
      const seasonTitle = `Popular This Season (${data.season.charAt(0) + data.season.slice(1).toLowerCase()} ${data.year})`;
      const rails = [
        createRailSection('Trending Now', groupList(data.trending), { moreHref: '#/browse?sort=TRENDING_DESC' }),
        createRailSection(seasonTitle, groupList(data.seasonal), { moreHref: `#/browse?season=${data.season}&year=${data.year}` }),
        createRailSection('Recently Updated', data.recentlyUpdated, {
          moreHref: '#/browse?status=RELEASING&sort=TRENDING_DESC',
          cardOptions: (item) => ({
            badgeEpLabel: item.latestAiredEpisode ? `Ep ${item.latestAiredEpisode}` : null,
            subtitle: [
              item.seasonYear || null,
              item.latestAiredEpisode ? `Latest Ep ${item.latestAiredEpisode}` : 'Airing'
            ].filter(Boolean).join(' · ')
          })
        }),
        createRailSection('Upcoming Anime', data.upcoming, { moreHref: '#/browse?status=NOT_YET_RELEASED' }),
        createRailSection('Top Rated', groupList(data.topRated), { moreHref: '#/browse?sort=SCORE_DESC' }),
        createRailSection('Popular Movies', data.movies, { moreHref: '#/browse?format=MOVIE' })
      ];
      rails.forEach((el) => { if (el) frag.appendChild(el); });
    }

    container.appendChild(frag);
  }

  /* ================= Browse View ================= */
  async function initBrowseControls() {
    const yearSelect = $('filterYear');
    if (yearSelect.options.length <= 1) {
      const currentYear = new Date().getFullYear() + 1;
      for (let y = currentYear; y >= 1975; y--) {
        const opt = document.createElement('option');
        opt.value = String(y);
        opt.textContent = String(y);
        yearSelect.appendChild(opt);
      }
    }

    const genreSelect = $('filterGenre');
    if (genreSelect.options.length <= 1) {
      const genres = await API.fetchGenres();
      genres.forEach((g) => {
        const opt = document.createElement('option');
        opt.value = g;
        opt.textContent = g;
        genreSelect.appendChild(opt);
      });
    }
  }

  async function loadBrowseView(urlParams) {
    await initBrowseControls();

    const b = state.browse;
    b.search = urlParams.get('q') || '';
    b.genre = urlParams.get('genre') || '';
    b.year = urlParams.get('year') || '';
    b.season = urlParams.get('season') || '';
    b.format = urlParams.get('format') || '';
    b.status = urlParams.get('status') || '';
    b.sort = urlParams.get('sort') || (b.search ? 'SEARCH_MATCH' : 'POPULARITY_DESC');

    $('browseSearchInput').value = b.search;
    $('filterGenre').value = b.genre;
    $('filterYear').value = b.year;
    $('filterSeason').value = b.season;
    $('filterFormat').value = b.format;
    $('filterStatus').value = b.status;
    $('filterSort').value = b.sort;

    fetchBrowsePage(1, false);
  }

  function syncBrowseHash() {
    const b = state.browse;
    const p = new URLSearchParams();
    if (b.search.trim()) p.set('q', b.search.trim());
    if (b.genre) p.set('genre', b.genre);
    if (b.year) p.set('year', b.year);
    if (b.season) p.set('season', b.season);
    if (b.format) p.set('format', b.format);
    if (b.status) p.set('status', b.status);
    if (b.sort && b.sort !== 'POPULARITY_DESC') p.set('sort', b.sort);
    const qs = p.toString();
    const targetHash = `#/browse${qs ? `?${qs}` : ''}`;
    if (global.location.hash !== targetHash) {
      history.replaceState(null, '', targetHash);
    }
  }

  function renderActiveFilterChips() {
    const b = state.browse;
    const container = $('activeFilterChips');
    container.innerHTML = '';

    const entries = [
      { key: 'search', label: 'Search', value: b.search.trim() },
      { key: 'genre', label: 'Genre', value: b.genre },
      { key: 'year', label: 'Year', value: b.year },
      { key: 'season', label: 'Season', value: b.season },
      { key: 'format', label: 'Format', value: b.format ? API.formatMediaType(b.format) : '' },
      { key: 'status', label: 'Status', value: b.status ? API.formatStatus(b.status) : '' }
    ].filter((e) => Boolean(e.value));

    if (entries.length === 0) {
      container.classList.add('hidden');
      return;
    }

    entries.forEach((item) => {
      const chip = document.createElement('span');
      chip.className = 'filter-chip';
      const txt = document.createElement('span');
      txt.textContent = `${item.label}: ${item.value}`;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.setAttribute('aria-label', `Remove ${item.label} filter`);
      btn.textContent = '✕';
      btn.addEventListener('click', () => {
        b[item.key] = '';
        if (item.key === 'search') $('browseSearchInput').value = '';
        if (item.key === 'genre') $('filterGenre').value = '';
        if (item.key === 'year') $('filterYear').value = '';
        if (item.key === 'season') $('filterSeason').value = '';
        if (item.key === 'format') $('filterFormat').value = '';
        if (item.key === 'status') $('filterStatus').value = '';
        syncBrowseHash();
        fetchBrowsePage(1, false);
      });
      chip.append(txt, btn);
      container.appendChild(chip);
    });

    container.classList.remove('hidden');
  }

  async function fetchBrowsePage(page = 1, append = false) {
    const b = state.browse;
    if (b.abortController) b.abortController.abort();
    const controller = new AbortController();
    b.abortController = controller;
    b.page = page;

    renderActiveFilterChips();
    $('browseError').classList.add('hidden');
    $('browseEmpty').classList.add('hidden');

    if (!append) {
      b.items = [];
      b.seenCanonicalIds = new Set();
      b.seenMemberIds = new Set();
      $('browsePagination').classList.add('hidden');
      $('browseCount').classList.add('hidden');
      renderCardSkeletons($('browseGrid'), 12);
    } else {
      $('browseLoadMoreBtn').disabled = true;
      $('browseLoadMoreBtn').textContent = 'Loading…';
    }

    try {
      const res = await API.browseAnime({
        page,
        search: b.search,
        genre: b.genre,
        year: b.year,
        season: b.season,
        format: b.format,
        status: b.status,
        sort: b.sort
      }, { signal: controller.signal });

      if (controller.signal.aborted) return;

      const query = b.search.trim();
      let grouped = Series
        ? Series.groupMediaList(res.media, { query })
        : res.media;

      if (Series && query && b.sort === 'SEARCH_MATCH') {
        const matched = grouped.filter((g) => g.hasMatch);
        if (matched.length > 0) {
          grouped = matched;
        }
        grouped.sort((a, bGroup) => (bGroup.relevanceScore || 0) - (a.relevanceScore || 0));
      }

      const freshGroups = [];
      for (const item of grouped) {
        if (Series && isSeriesGroup(item)) {
          const seenCanonical = b.seenCanonicalIds.has(item.canonicalId);
          const seenAnyMember = item.memberIds.some((id) => b.seenMemberIds.has(id));
          if (seenCanonical || seenAnyMember) continue;
          b.seenCanonicalIds.add(item.canonicalId);
          item.memberIds.forEach((id) => b.seenMemberIds.add(id));
          freshGroups.push(item);
        } else if (item?.id && !b.seenMemberIds.has(item.id)) {
          b.seenMemberIds.add(item.id);
          freshGroups.push(item);
        }
      }

      b.items = append ? b.items.concat(freshGroups) : freshGroups;
      b.pageInfo = res.pageInfo;

      const grid = $('browseGrid');
      if (!append) grid.innerHTML = '';

      if (b.items.length === 0) {
        $('browseEmpty').classList.remove('hidden');
        $('browsePagination').classList.add('hidden');
        $('browseCount').classList.add('hidden');
        return;
      }

      const frag = document.createDocumentFragment();
      freshGroups.forEach((item) => {
        frag.appendChild(createAnimeCard(item, { showGenres: Boolean(query) }));
      });
      grid.appendChild(frag);

      if (b.items.length > 0) {
        const suffix = query ? 'matching series' : 'series & titles';
        const totalHint = b.pageInfo?.total && !query ? ` (${b.pageInfo.total.toLocaleString()} AniList entries)` : '';
        $('browseCount').textContent = `${b.items.length} ${suffix}${totalHint}`;
        $('browseCount').classList.remove('hidden');
      }

      if (b.pageInfo?.hasNextPage) {
        $('browsePagination').classList.remove('hidden');
        $('browsePageInfo').textContent = `Page ${b.pageInfo.currentPage}${b.pageInfo.lastPage ? ` of ${b.pageInfo.lastPage}` : ''}`;
      } else {
        $('browsePagination').classList.add('hidden');
      }
    } catch (err) {
      if (err?.code === 'ABORTED') return;
      if (!append) $('browseGrid').innerHTML = '';
      const errBox = $('browseError');
      errBox.innerHTML = '';
      errBox.appendChild(createErrorBanner(err, () => fetchBrowsePage(page, append)));
      errBox.classList.remove('hidden');
    } finally {
      $('browseLoadMoreBtn').disabled = false;
      $('browseLoadMoreBtn').textContent = 'Load More';
    }
  }

  function resetBrowseFilters() {
    const b = state.browse;
    b.search = '';
    b.genre = '';
    b.year = '';
    b.season = '';
    b.format = '';
    b.status = '';
    b.sort = 'POPULARITY_DESC';
    $('browseSearchInput').value = '';
    $('filterGenre').value = '';
    $('filterYear').value = '';
    $('filterSeason').value = '';
    $('filterFormat').value = '';
    $('filterStatus').value = '';
    $('filterSort').value = 'POPULARITY_DESC';
    syncBrowseHash();
    fetchBrowsePage(1, false);
  }

  /* ================= Anime Details View (Unified Series) ================= */
  async function loadDetailsView(animeId) {
    if (state.details.abortController) state.details.abortController.abort();
    const controller = new AbortController();
    state.details.abortController = controller;
    state.details.expandedSynopsis = false;
    state.details.seriesGroup = null;
    state.details.seasonCache = {};
    state.details.activeSeasonIndex = 0;

    $('detailsError').classList.add('hidden');
    $('detailsContent').classList.add('hidden');
    $('detailsLoading').innerHTML = '<div class="hero-skeleton skeleton" style="height:360px;border-radius:16px;"></div>';
    $('detailsLoading').classList.remove('hidden');

    try {
      const media = await API.fetchAnimeDetails(animeId, { signal: controller.signal });
      if (controller.signal.aborted) return;

      state.details.anime = media;
      state.details.seasonCache[media.id] = media;

      const group = Series
        ? await Series.resolveSeriesGroup(media, (ids) => API.fetchMediaBatch(ids, { signal: controller.signal }), {
          seedFullMedia: media
        })
        : {
          canonicalId: media.id,
          canonicalTitle: API.getTitle(media),
          primary: media,
          seasons: [{ ...media, _seasonNumber: 1, _seasonLabel: 'Season 1' }],
          memberIds: [media.id],
          relatedExtras: [],
          firstYear: media.seasonYear || media.startDate?.year || null,
          seasonCount: 1,
          totalKnownEpisodes: typeof media.episodes === 'number' ? media.episodes : 0,
          releasedEpisodes: API.parseActualEpisodes(media).length,
          hasUnknownTotals: typeof media.episodes !== 'number',
          averageScore: media.averageScore || null,
          genres: media.genres || []
        };

      if (controller.signal.aborted) return;

      if (Series && Storage.syncSeriesMetadata) {
        Storage.syncSeriesMetadata(group);
      }

      const requestedIdx = group.seasons.findIndex((s) => Number(s.id) === Number(animeId));
      state.details.seriesGroup = group;
      state.details.activeSeasonIndex = requestedIdx >= 0 ? requestedIdx : 0;

      renderDetailsView(group, state.details.activeSeasonIndex);
    } catch (err) {
      if (err?.code === 'ABORTED') return;
      $('detailsLoading').classList.add('hidden');
      const errBox = $('detailsError');
      errBox.innerHTML = '';
      errBox.appendChild(createErrorBanner(err, () => loadDetailsView(animeId)));
      errBox.classList.remove('hidden');
    }
  }

  function formatSeasonEpisodeOverview(seasonMedia) {
    const released = API.parseActualEpisodes(seasonMedia).length;
    const planned = typeof seasonMedia.episodes === 'number' ? seasonMedia.episodes : null;
    if (seasonMedia.status === 'NOT_YET_RELEASED') {
      if (seasonMedia.nextAiringEpisode?.airingAt) {
        return `Unreleased · Ep ${seasonMedia.nextAiringEpisode.episode} in ${API.formatCountdown(seasonMedia.nextAiringEpisode.airingAt)}`;
      }
      return planned ? `${planned} episodes planned · Upcoming` : 'Upcoming · Episode count TBA';
    }
    if (planned && released >= planned) {
      return `${planned} ${planned === 1 ? 'Episode' : 'Episodes'} · Released`;
    }
    if (planned && released < planned) {
      return `${released} released of ${planned} planned`;
    }
    if (released > 0) {
      return `${released} released · Total TBA`;
    }
    return 'Episode count TBA';
  }

  function renderDetailsView(group, initialSeasonIdx = 0) {
    $('detailsLoading').classList.add('hidden');
    $('detailsContent').classList.remove('hidden');

    const primary = group.primary || state.details.anime;
    const selectedSeason = group.seasons[initialSeasonIdx] || primary;
    const displayTitle = group.canonicalTitle || API.getTitle(primary);
    const altTitle = API.getAltTitle(primary);
    const poster = primary.coverImage?.extraLarge || primary.coverImage?.large || primary.coverImage?.medium
      || selectedSeason.coverImage?.extraLarge || selectedSeason.coverImage?.large || '';
    const banner = primary.bannerImage || selectedSeason.bannerImage;

    $('detailsBannerImg').style.backgroundImage = banner ? `url("${banner}")` : 'none';
    $('detailsPoster').src = poster;
    $('detailsPoster').alt = displayTitle;
    $('detailsTitle').textContent = displayTitle;
    $('detailsAltTitle').textContent = altTitle;
    $('detailsAltTitle').classList.toggle('hidden', !altTitle);

    const badges = $('detailsBadges');
    badges.innerHTML = '';
    const epPillText = (() => {
      if (group.seasonCount > 1) {
        if (group.totalKnownEpisodes > 0) {
          return `${group.totalKnownEpisodes}${group.hasUnknownTotals ? '+' : ''} Known Eps`;
        }
        return group.releasedEpisodes > 0 ? `${group.releasedEpisodes} Released Eps` : 'Episodes TBA';
      }
      if (typeof primary.episodes === 'number') return `${primary.episodes} Episodes`;
      const rel = API.parseActualEpisodes(primary).length;
      return rel > 0 ? `${rel} Released · Total TBA` : 'Episodes TBA';
    })();

    const pills = [
      group.averageScore ? { text: `★ ${(group.averageScore / 10).toFixed(1)} (${group.averageScore}%)`, cls: 'score' } : null,
      primary.format ? { text: API.formatMediaType(primary.format), cls: 'accent' } : null,
      group.seasonCount > 1 ? { text: `${group.seasonCount} Seasons`, cls: 'accent' } : null,
      group.firstYear ? { text: String(group.firstYear), cls: '' } : null,
      { text: epPillText, cls: '' },
      primary.status && group.seasonCount === 1 ? { text: API.formatStatus(primary.status), cls: '' } : null,
      primary.duration ? { text: `${primary.duration} min/ep`, cls: '' } : null
    ].filter(Boolean);
    pills.forEach((p) => {
      const span = document.createElement('span');
      span.className = `meta-pill ${p.cls}`.trim();
      span.textContent = p.text;
      badges.appendChild(span);
    });

    const genresWrap = $('detailsGenres');
    genresWrap.innerHTML = '';
    const genres = group.genres?.length ? group.genres : (primary.genres || []);
    genres.forEach((g) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'genre-chip';
      btn.textContent = g;
      btn.addEventListener('click', () => navigate(`#/browse?genre=${encodeURIComponent(g)}`));
      genresWrap.appendChild(btn);
    });

    const studiosLine = $('detailsStudios');
    const studioSource = primary.studios?.edges?.length ? primary : (state.details.seasonCache[selectedSeason.id] || primary);
    const studioNames = (studioSource.studios?.edges || [])
      .sort((a, b) => Number(b.isMain) - Number(a.isMain))
      .map((e) => e.node?.name)
      .filter(Boolean);
    const uniqueStudios = Array.from(new Set(studioNames));
    studiosLine.innerHTML = '';
    if (uniqueStudios.length > 0) {
      const label = document.createElement('span');
      label.textContent = 'Studios: ';
      const strong = document.createElement('strong');
      strong.textContent = uniqueStudios.join(', ');
      studiosLine.append(label, strong);
      studiosLine.classList.remove('hidden');
    } else {
      studiosLine.classList.add('hidden');
    }

    const continueEntry = Storage.getSeriesContinueEntry ? Storage.getSeriesContinueEntry(group) : null;
    const playableSeason = group.seasons.find((s) => API.parseActualEpisodes(state.details.seasonCache[s.id] || s).length > 0);
    const watchBtn = $('detailsWatchBtn');
    const notice = $('detailsUpcomingNotice');

    if (continueEntry && (continueEntry.watchedEpisode || continueEntry.lastSelectedEpisode)) {
      const epNum = continueEntry.watchedEpisode || continueEntry.lastSelectedEpisode || 1;
      const sTag = group.seasonCount > 1 && continueEntry.seasonLabel ? `${extractShortSeasonBadge(continueEntry.seasonLabel)} · ` : '';
      watchBtn.disabled = false;
      notice.classList.add('hidden');
      $('detailsWatchLabel').textContent = continueEntry.watchedEpisode
        ? `Continue ${sTag}Ep ${epNum}`
        : `Resume ${sTag}Ep ${epNum}`;
      watchBtn.onclick = () => navigate(`#/watch/${continueEntry.id}/${epNum}`);
    } else if (playableSeason) {
      const fullSeason = state.details.seasonCache[playableSeason.id] || playableSeason;
      const firstEp = API.parseActualEpisodes(fullSeason)[0]?.number || 1;
      watchBtn.disabled = false;
      notice.classList.add('hidden');
      $('detailsWatchLabel').textContent = 'Watch Now';
      watchBtn.onclick = () => navigate(`#/watch/${playableSeason.id}/${firstEp}`);
    } else {
      watchBtn.disabled = true;
      $('detailsWatchLabel').textContent = selectedSeason.status === 'NOT_YET_RELEASED' ? 'Not Yet Released' : 'No Episodes Available';
      notice.classList.remove('hidden');
      if (selectedSeason.nextAiringEpisode?.airingAt) {
        const localDate = new Date(selectedSeason.nextAiringEpisode.airingAt * 1000).toLocaleString();
        notice.textContent = `Episode ${selectedSeason.nextAiringEpisode.episode} is scheduled to air on ${localDate} (${API.formatCountdown(selectedSeason.nextAiringEpisode.airingAt)}).`;
      } else {
        notice.textContent = 'No released episodes are verified yet for this series.';
      }
    }

    const updateWatchlistBtn = () => {
      const inList = Storage.isInWatchlist(group);
      $('detailsWatchlistBtn').classList.toggle('in-list', inList);
      $('detailsWatchlistLabel').textContent = inList ? 'In Watchlist' : 'Add to Watchlist';
    };
    updateWatchlistBtn();
    $('detailsWatchlistBtn').onclick = () => {
      const res = Storage.toggleWatchlist(group);
      updateWatchlistBtn();
      showToast(res.added ? `Added "${displayTitle}" to Watchlist` : `Removed "${displayTitle}" from Watchlist`);
    };

    const descText = API.cleanDescription(primary.description || selectedSeason.description);
    const descEl = $('detailsDescription');
    const toggleBtn = $('detailsSynopsisToggle');
    descEl.textContent = descText;
    if (descText.length > 300) {
      descEl.classList.add('clamped');
      toggleBtn.classList.remove('hidden');
      toggleBtn.textContent = 'Read more';
      toggleBtn.onclick = () => {
        state.details.expandedSynopsis = !state.details.expandedSynopsis;
        descEl.classList.toggle('clamped', !state.details.expandedSynopsis);
        toggleBtn.textContent = state.details.expandedSynopsis ? 'Show less' : 'Read more';
      };
    } else {
      descEl.classList.remove('clamped');
      toggleBtn.classList.add('hidden');
    }

    renderDetailsSeriesSection(group, initialSeasonIdx);
    renderDetailsRelatedAndExtras(group);
  }

  function renderDetailsSeriesSection(group, activeIdx = 0) {
    const sec = $('detailsSeriesSection');
    const tabsWrap = $('detailsSeasonTabs');
    if (!group || !group.seasons?.length) {
      sec.classList.add('hidden');
      return;
    }

    sec.classList.remove('hidden');
    const metaLabel = group.seasonCount > 1
      ? `${group.seasonCount} Seasons · ${group.totalKnownEpisodes > 0 ? `${group.totalKnownEpisodes}${group.hasUnknownTotals ? '+' : ''} Eps` : 'Episode counts vary'}`
      : formatSeasonEpisodeOverview(state.details.seasonCache[group.seasons[0].id] || group.seasons[0]);
    $('detailsSeasonMeta').textContent = metaLabel;

    tabsWrap.innerHTML = '';
    if (group.seasons.length > 1) {
      tabsWrap.classList.remove('hidden');
      group.seasons.forEach((season, idx) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.role = 'tab';
        btn.className = `details-season-tab${idx === activeIdx ? ' active' : ''}`;
        btn.setAttribute('aria-selected', idx === activeIdx ? 'true' : 'false');
        btn.title = API.getTitle(season);

        const nameSpan = document.createElement('span');
        nameSpan.textContent = season._seasonLabel || `Season ${idx + 1}`;
        const countSpan = document.createElement('span');
        countSpan.className = 'season-tab-ep';
        if (season.status === 'NOT_YET_RELEASED') {
          countSpan.textContent = 'Upcoming';
        } else if (typeof season.episodes === 'number') {
          countSpan.textContent = `${season.episodes} ep`;
        } else {
          countSpan.textContent = 'TBA';
        }

        btn.append(nameSpan, countSpan);
        btn.addEventListener('click', () => {
          selectDetailsSeason(idx);
        });
        tabsWrap.appendChild(btn);
      });
    } else {
      tabsWrap.classList.add('hidden');
    }

    selectDetailsSeason(activeIdx);
  }

  async function selectDetailsSeason(idx) {
    const group = state.details.seriesGroup;
    if (!group || !group.seasons[idx]) return;
    state.details.activeSeasonIndex = idx;

    const tabs = $('detailsSeasonTabs').querySelectorAll('.details-season-tab');
    tabs.forEach((el, i) => {
      el.classList.toggle('active', i === idx);
      el.setAttribute('aria-selected', i === idx ? 'true' : 'false');
    });

    const seasonStub = group.seasons[idx];
    const cached = state.details.seasonCache[seasonStub.id];
    renderDetailsSeasonContent(cached || seasonStub, !cached);

    if (!cached) {
      const controller = state.details.abortController;
      try {
        const fullMedia = await API.fetchAnimeDetails(seasonStub.id, { signal: controller?.signal });
        if (controller?.signal?.aborted || state.details.activeSeasonIndex !== idx) return;
        state.details.seasonCache[seasonStub.id] = fullMedia;
        renderDetailsSeasonContent(fullMedia, false);
      } catch (err) {
        if (err?.code === 'ABORTED') return;
        renderDetailsSeasonContent(seasonStub, false);
      }
    }
  }

  function renderDetailsSeasonContent(seasonMedia, isFetching) {
    const summaryEl = $('detailsSeasonBanner');
    const seasonTitle = API.getTitle(seasonMedia);
    const releasedEps = API.parseActualEpisodes(seasonMedia);
    const overview = formatSeasonEpisodeOverview(seasonMedia);

    summaryEl.innerHTML = '';
    const left = document.createElement('div');
    const strong = document.createElement('strong');
    strong.textContent = seasonTitle;
    const meta = document.createElement('span');
    meta.textContent = ` · ${[
      API.formatMediaType(seasonMedia.format),
      seasonMedia.seasonYear || seasonMedia.startDate?.year || null,
      overview
    ].filter(Boolean).join(' · ')}`;
    left.append(strong, meta);
    summaryEl.appendChild(left);

    if (releasedEps.length > 0) {
      const hist = Storage.getAnimeHistory(seasonMedia.id);
      const startEp = hist?.watchedEpisode || hist?.lastSelectedEpisode || releasedEps[0].number;
      const playBtn = document.createElement('button');
      playBtn.type = 'button';
      playBtn.className = 'btn btn-sm btn-primary';
      playBtn.textContent = hist?.watchedEpisode ? `Continue Ep ${startEp}` : `Watch Ep ${startEp}`;
      playBtn.addEventListener('click', () => navigate(`#/watch/${seasonMedia.id}/${startEp}`));
      summaryEl.appendChild(playBtn);
    }

    const toolsEl = $('detailsEpisodeTools');
    const pillsEl = $('detailsRangePills');
    const gridEl = $('detailsEpisodesGrid');

    if (isFetching && !state.details.seasonCache[seasonMedia.id]) {
      toolsEl.classList.add('hidden');
      gridEl.className = 'details-episodes-grid';
      gridEl.innerHTML = '<div class="quick-search-loading"><span class="spinner"></span><span>Loading season episodes…</span></div>';
      return;
    }

    const ranges = API.computeRanges(releasedEps);
    state.details.ranges = ranges;

    const renderRangeSlice = (epsSlice) => {
      const useCompact = epsSlice.length > 40 || !epsSlice.some((e) => e.title && e.title !== `Episode ${e.label}`);
      gridEl.className = `details-episodes-grid${useCompact ? ' compact' : ''}`;
      gridEl.innerHTML = '';

      if (releasedEps.length === 0) {
        const msg = document.createElement('div');
        msg.className = 'quick-search-empty';
        if (seasonMedia.nextAiringEpisode?.airingAt) {
          msg.textContent = `Episode ${seasonMedia.nextAiringEpisode.episode} airs ${new Date(seasonMedia.nextAiringEpisode.airingAt * 1000).toLocaleString()} (${API.formatCountdown(seasonMedia.nextAiringEpisode.airingAt)}).`;
        } else {
          msg.textContent = seasonMedia.status === 'NOT_YET_RELEASED'
            ? 'This season has not aired yet.'
            : 'No released episodes are verified yet.';
        }
        gridEl.appendChild(msg);
        return;
      }

      const watchedSet = Storage.getWatchedEpisodes(seasonMedia.id);
      const frag = document.createDocumentFragment();

      epsSlice.forEach((epObj) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        const isWatched = watchedSet.has(epObj.number);
        btn.className = `details-ep-card${isWatched ? ' watched' : ''}`;
        btn.addEventListener('click', () => navigate(`#/watch/${seasonMedia.id}/${epObj.number}`));

        const numRow = document.createElement('div');
        numRow.className = 'details-ep-num-row';
        numRow.innerHTML = `<span>${useCompact ? epObj.label : `Episode ${epObj.label}`}</span>${isWatched ? '<span>✓</span>' : ''}`;
        btn.appendChild(numRow);

        if (!useCompact && epObj.title && epObj.title !== `Episode ${epObj.label}`) {
          const titleDiv = document.createElement('div');
          titleDiv.className = 'details-ep-title';
          titleDiv.textContent = epObj.title;
          btn.appendChild(titleDiv);
        }
        frag.appendChild(btn);
      });

      const isLastRange = !ranges || epsSlice === ranges[ranges.length - 1].episodes;
      if (isLastRange && seasonMedia.nextAiringEpisode?.episode && seasonMedia.nextAiringEpisode.episode > releasedEps[releasedEps.length - 1].number) {
        const nextNum = seasonMedia.nextAiringEpisode.episode;
        const upcomingCard = document.createElement('div');
        upcomingCard.className = 'details-ep-card unreleased';
        upcomingCard.innerHTML = `<div class="details-ep-num-row"><span>Ep ${nextNum}</span><span>Soon</span></div>${useCompact ? '' : `<div class="details-ep-title">Airs in ${API.formatCountdown(seasonMedia.nextAiringEpisode.airingAt)}</div>`}`;
        frag.appendChild(upcomingCard);
      }

      gridEl.appendChild(frag);
    };

    if (!ranges) {
      toolsEl.classList.add('hidden');
      pillsEl.innerHTML = '';
      renderRangeSlice(releasedEps);
    } else {
      toolsEl.classList.remove('hidden');
      pillsEl.innerHTML = '';
      ranges.forEach((r, idx) => {
        const pill = document.createElement('button');
        pill.type = 'button';
        pill.className = `details-range-pill${idx === 0 ? ' active' : ''}`;
        pill.textContent = r.label;
        pill.addEventListener('click', () => {
          pillsEl.querySelectorAll('.details-range-pill').forEach((p) => p.classList.remove('active'));
          pill.classList.add('active');
          renderRangeSlice(r.episodes);
        });
        pillsEl.appendChild(pill);
      });
      renderRangeSlice(ranges[0].episodes);
    }
  }

  function formatRelationType(rel) {
    const map = {
      PREQUEL: 'Prequel',
      SEQUEL: 'Sequel',
      SIDE_STORY: 'Side Story',
      SPIN_OFF: 'Spin-Off',
      PARENT: 'Parent Story',
      ALTERNATIVE: 'Alternative',
      SUMMARY: 'Summary / Recap',
      ADAPTATION: 'Adaptation',
      CHARACTER: 'Character'
    };
    return map[rel] || rel || 'Related';
  }

  function renderDetailsRelatedAndExtras(group) {
    const primary = group.primary || state.details.anime;
    const memberSet = new Set(group.memberIds || []);
    const extras = Array.isArray(group.relatedExtras) ? group.relatedExtras : [];
    const extraSet = new Set(extras.map((x) => Number(x.id)));

    const extrasWrap = $('detailsExtrasWrap');
    extrasWrap.innerHTML = '';
    if (extras.length > 0) {
      const rail = createRailSection('Related Movies, Specials & Spinoffs', extras, {
        cardOptions: (item) => ({ relationLabel: item._relationLabel || formatRelationType(item._relationType) })
      });
      if (rail) {
        extrasWrap.appendChild(rail);
        extrasWrap.classList.remove('hidden');
      } else {
        extrasWrap.classList.add('hidden');
      }
    } else {
      extrasWrap.classList.add('hidden');
    }

    const otherRelated = (primary.relations?.edges || [])
      .filter((e) => e?.node && e.node.type === 'ANIME' && !e.node.isAdult)
      .filter((e) => !memberSet.has(Number(e.node.id)) && !extraSet.has(Number(e.node.id)))
      .map((e) => ({ ...e.node, _relationLabel: formatRelationType(e.relationType) }));

    const relationsContainer = $('detailsRelationsWrap');
    relationsContainer.innerHTML = '';
    if (otherRelated.length > 0) {
      const rail = createRailSection('Other Related Entries', otherRelated, {
        cardOptions: (item) => ({ relationLabel: item._relationLabel })
      });
      if (rail) {
        relationsContainer.appendChild(rail);
        relationsContainer.classList.remove('hidden');
      } else {
        relationsContainer.classList.add('hidden');
      }
    } else {
      relationsContainer.classList.add('hidden');
    }

    const recsContainer = $('detailsRecsWrap');
    const recs = (primary.recommendations?.nodes || [])
      .map((n) => n?.mediaRecommendation)
      .filter((m) => m && !m.isAdult);

    recsContainer.innerHTML = '';
    if (recs.length > 0) {
      const rail = createRailSection('Recommended Anime', recs);
      if (rail) {
        recsContainer.appendChild(rail);
        recsContainer.classList.remove('hidden');
      } else {
        recsContainer.classList.add('hidden');
      }
    } else {
      recsContainer.classList.add('hidden');
    }
  }

  function renderRelatedAndRecommendations(anime, relationsContainer, recsContainer) {
    const related = (anime.relations?.edges || [])
      .filter((e) => e?.node && e.node.type === 'ANIME' && !e.node.isAdult)
      .map((e) => ({ ...e.node, _relationLabel: formatRelationType(e.relationType) }));

    relationsContainer.innerHTML = '';
    if (related.length > 0) {
      const rail = createRailSection('Related Seasons & Editions', related, {
        cardOptions: (item) => ({ relationLabel: item._relationLabel })
      });
      if (rail) {
        relationsContainer.appendChild(rail);
        relationsContainer.classList.remove('hidden');
      } else {
        relationsContainer.classList.add('hidden');
      }
    } else {
      relationsContainer.classList.add('hidden');
    }

    const recs = (anime.recommendations?.nodes || [])
      .map((n) => n?.mediaRecommendation)
      .filter((m) => m && !m.isAdult);

    recsContainer.innerHTML = '';
    if (recs.length > 0) {
      const rail = createRailSection('Recommended Anime', recs);
      if (rail) {
        recsContainer.appendChild(rail);
        recsContainer.classList.remove('hidden');
      } else {
        recsContainer.classList.add('hidden');
      }
    } else {
      recsContainer.classList.add('hidden');
    }
  }

  /* ================= Watch View (Highest Priority) ================= */
  function clearWatchTimers() {
    const session = state.watch.activeSession;
    if (session) {
      if (session.connectTimeout) clearTimeout(session.connectTimeout);
      if (session.verifyTimeout) clearTimeout(session.verifyTimeout);
    }
    if (state.watch.autoNextTimer) {
      clearInterval(state.watch.autoNextTimer);
      state.watch.autoNextTimer = null;
    }
    if (state.watch.skipToastTimer) {
      clearTimeout(state.watch.skipToastTimer);
      state.watch.skipToastTimer = null;
    }
  }

  function cancelPendingProviderResolution() {
    if (state.watch.resolveController) {
      state.watch.resolveController.abort();
      state.watch.resolveController = null;
    }
  }

  function stopWatchPlayback() {
    state.watch.sessionCounter += 1;
    cancelPendingProviderResolution();
    clearWatchTimers();
    state.watch.activeSession = null;

    if (state.watch.abortController) {
      state.watch.abortController.abort();
      state.watch.abortController = null;
    }

    const frame = $('playerFrame');
    if (frame) {
      frame.src = 'about:blank';
    }

    if (state.watch.focusMode) {
      state.watch.focusMode = false;
      document.body.classList.remove('focus-mode');
      $('focusBtn')?.setAttribute('aria-pressed', 'false');
    }
    if (state.watch.theaterMode) {
      state.watch.theaterMode = false;
      $('watchLayout')?.classList.remove('theater-mode');
      $('theaterBtn')?.setAttribute('aria-pressed', 'false');
    }
    if (document.fullscreenElement) {
      document.exitFullscreen?.().catch(() => {});
    }
  }

  function renderWatchSeasonBar() {
    const bar = $('watchSeasonBar');
    const pills = $('watchSeasonPills');
    const group = state.watch.seriesGroup;
    const activeAnimeId = Number(state.watch.anime?.id);

    if (!group || !group.seasons || group.seasons.length <= 1) {
      bar.classList.add('hidden');
      pills.innerHTML = '';
      return;
    }

    pills.innerHTML = '';
    group.seasons.forEach((season, idx) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.role = 'tab';
      const isCurrent = Number(season.id) === activeAnimeId;
      const isUpcoming = season.status === 'NOT_YET_RELEASED';
      btn.className = `watch-season-pill${isCurrent ? ' active' : ''}${isUpcoming ? ' upcoming' : ''}`;
      btn.setAttribute('aria-selected', isCurrent ? 'true' : 'false');
      btn.textContent = season._seasonLabel || `Season ${idx + 1}`;
      const epCountText = typeof season.episodes === 'number' ? `${season.episodes} eps` : API.formatStatus(season.status);
      btn.title = `${API.getTitle(season)} (${epCountText})`;

      btn.addEventListener('click', () => {
        if (isCurrent) return;
        switchWatchSeason(season);
      });
      pills.appendChild(btn);
    });

    bar.classList.remove('hidden');
  }

  function switchWatchSeason(season, explicitEp = null) {
    if (!season || !season.id) return;
    state.watch.sessionCounter += 1;
    cancelPendingProviderResolution();
    clearWatchTimers();
    state.watch.activeSession = null;
    const frame = $('playerFrame');
    if (frame) frame.src = 'about:blank';

    const lastEp = Storage.getLastSelectedEpisode(season.id);
    const targetEp = explicitEp ?? lastEp ?? 1;
    const targetHash = `#/watch/${season.id}/${targetEp}`;
    if (global.location.hash !== targetHash) {
      history.replaceState(null, '', targetHash);
    }

    const q = new URLSearchParams();
    if (state.watch.server !== 'anikoto' && state.watch.audio) q.set('audio', state.watch.audio);
    if (state.watch.server) q.set('server', state.watch.server);
    loadWatchView(season.id, targetEp, q);
  }

  async function resolveWatchSeriesGroup(media, signal) {
    if (!Series) return;
    try {
      const group = await Series.resolveSeriesGroup(
        media,
        (ids) => API.fetchMediaBatch(ids, { signal }),
        { seedFullMedia: media }
      );
      if (signal.aborted || Number(state.watch.anime?.id) !== Number(media.id)) return;
      state.watch.seriesGroup = group;
      Storage.syncSeriesMetadata?.(group);
      renderWatchSeasonBar();

      const inList = Storage.isInWatchlist(group);
      const wlBtn = $('watchWatchlistBtn');
      if (wlBtn) {
        wlBtn.classList.toggle('in-list', inList);
        wlBtn.textContent = inList ? '✓ In Watchlist' : '+ Watchlist';
      }
    } catch (_) {
      // Single-season watch fallback remains unaffected
    }
  }

  async function loadWatchView(animeId, requestedEp, urlParams) {
    $('watchFileWarning').classList.toggle('hidden', global.location.protocol !== 'file:');
    $('watchPageError').classList.add('hidden');
    $('watchWorkspace').classList.add('hidden');
    $('watchLoading').innerHTML = '<div class="hero-skeleton skeleton" style="height:460px;border-radius:16px;"></div>';
    $('watchLoading').classList.remove('hidden');

    if (state.watch.abortController) state.watch.abortController.abort();
    state.watch.sessionCounter += 1;
    cancelPendingProviderResolution();
    clearWatchTimers();
    state.watch.activeSession = null;
    $('playerFrame').src = 'about:blank';

    const controller = new AbortController();
    state.watch.abortController = controller;

    try {
      const media = await API.fetchAnimeDetails(animeId, { signal: controller.signal, forceRefresh: false });
      if (controller.signal.aborted) return;

      const prefs = Storage.getPrefs();
      const history = Storage.getAnimeHistory(media.id);

      const sameTitle = state.watch.anime?.id === media.id;
      state.watch.anime = media;
      state.watch.episodes = API.parseActualEpisodes(media);
      state.watch.internalRoute = 'anilist';
      state.watch.serverStatuses = {};

      if (state.watch.seriesGroup && state.watch.seriesGroup.memberIds.includes(Number(media.id))) {
        renderWatchSeasonBar();
      } else {
        state.watch.seriesGroup = null;
        $('watchSeasonBar').classList.add('hidden');
        resolveWatchSeriesGroup(media, controller.signal);
      }

      let audio = urlParams.get('audio') || history?.audio || prefs.preferredAudio || 'sub';
      if (audio !== 'sub' && audio !== 'dub') audio = 'sub';

      let server = urlParams.get('server') || history?.server || prefs.preferredServer || 'zoko';
      if (!Providers.PROVIDERS[server]) server = 'zoko';
      if (!Providers.supportsAudio(server, audio)) {
        const eligible = Providers.getServersForAudio(audio);
        server = eligible[0]?.id || 'zoko';
      }

      state.watch.audio = audio;
      state.watch.server = server;
      // Playback choices belong to this title. History records the resolved player only.
      const defaultMode = sameTitle ? state.watch.anikotoAudio : prefs.anikotoAudio;
      state.watch.anikotoAudio = Storage.normalizeAnikotoAudio(
        server === 'anikoto' && urlParams.has('audio') ? urlParams.get('audio') : defaultMode
      );
      state.watch.zokoTrack = prefs.zokoTrack === 'hsub' ? 'hsub' : 'sub';

      $('watchLoading').classList.add('hidden');
      $('watchWorkspace').classList.remove('hidden');

      renderWatchInfo(media);
      renderRelatedAndRecommendations(media, $('watchRelationsWrap'), $('watchRecsWrap'));

      if (state.watch.episodes.length === 0) {
        renderWatchUnavailableEpisodes(media);
        return;
      }

      const targetEp = requestedEp ?? history?.watchedEpisode ?? history?.lastSelectedEpisode ?? state.watch.episodes[0].number;
      state.watch.currentEpisode = targetEp;
      initWatchEpisodeSelector(state.watch.episodes, targetEp);
      playEpisode(targetEp, state.watch.internalRoute, state.watch.server);
    } catch (err) {
      if (err?.code === 'ABORTED') return;
      $('watchLoading').classList.add('hidden');
      const errBox = $('watchPageError');
      errBox.innerHTML = '';
      errBox.appendChild(createErrorBanner(err, () => loadWatchView(animeId, requestedEp, urlParams)));
      errBox.classList.remove('hidden');
    }
  }

  function renderWatchUnavailableEpisodes(media) {
    $('rangeContainer').classList.add('hidden');
    $('episodeListContainer').innerHTML = '';
    $('epCountLabel').textContent = '0 released';
    $('nextAiringHint').classList.add('hidden');

    const emptyBox = $('episodeEmpty');
    emptyBox.classList.remove('hidden');
    if (media.status === 'NOT_YET_RELEASED') {
      emptyBox.textContent = 'This anime has not aired yet. No verified episodes are available.';
    } else {
      emptyBox.textContent = 'No released episodes were found for this title.';
    }

    setServerStatus('unavailable', 'No episodes released');
    renderServerButtons();
    updateWatchControlsUI();

    showPlayerOverlay({
      title: media.status === 'NOT_YET_RELEASED' ? 'Not Yet Aired' : 'Episode Unavailable',
      message: media.nextAiringEpisode?.airingAt
        ? `Episode ${media.nextAiringEpisode.episode} is scheduled to air in ${API.formatCountdown(media.nextAiringEpisode.airingAt)}.`
        : 'No playable released episodes are currently available for this title.',
      actions: [
        { label: 'Back to Anime Details', primary: true, onClick: () => navigate(`#/anime/${media.id}`) }
      ]
    });
  }

  function renderWatchInfo(anime) {
    const title = API.getTitle(anime);
    const alt = API.getAltTitle(anime);
    const poster = anime.coverImage?.large || anime.coverImage?.medium || '';

    $('watchAnimeTitleCrumb').textContent = title;
    $('watchBackDetailsBtn').onclick = () => navigate(`#/anime/${anime.id}`);
    $('watchFullDetailsBtn').onclick = () => navigate(`#/anime/${anime.id}`);

    $('watchInfoPoster').src = poster;
    $('watchInfoPoster').alt = title;
    $('watchInfoTitle').textContent = title;
    $('watchInfoSubTitle').textContent = alt;
    $('watchInfoSubTitle').classList.toggle('hidden', !alt);
    $('watchInfoDesc').textContent = API.cleanDescription(anime.description);

    const meta = $('watchInfoMeta');
    meta.innerHTML = '';
    [
      anime.averageScore ? { text: `★ ${(anime.averageScore / 10).toFixed(1)}`, cls: 'score' } : null,
      anime.format ? { text: API.formatMediaType(anime.format), cls: 'accent' } : null,
      anime.seasonYear ? { text: String(anime.seasonYear), cls: '' } : null,
      anime.status ? { text: API.formatStatus(anime.status), cls: '' } : null
    ].filter(Boolean).forEach((p) => {
      const span = document.createElement('span');
      span.className = `meta-pill ${p.cls}`.trim();
      span.textContent = p.text;
      meta.appendChild(span);
    });

    const syncWatchlistBtn = () => {
      const target = state.watch.seriesGroup || anime;
      const inList = Storage.isInWatchlist(target);
      $('watchWatchlistBtn').classList.toggle('in-list', inList);
      $('watchWatchlistBtn').textContent = inList ? '✓ In Watchlist' : '+ Watchlist';
    };
    syncWatchlistBtn();
    $('watchWatchlistBtn').onclick = () => {
      const target = state.watch.seriesGroup || anime;
      const displayName = state.watch.seriesGroup?.canonicalTitle || title;
      const res = Storage.toggleWatchlist(target);
      syncWatchlistBtn();
      showToast(res.added ? `Added "${displayName}" to Watchlist` : `Removed "${displayName}" from Watchlist`);
    };
  }

  /* ================= Episode Selector (Watch Page) ================= */
  function initWatchEpisodeSelector(episodes, targetEp) {
    $('episodeLoading').classList.add('hidden');
    $('episodeEmpty').classList.add('hidden');
    $('episodeError').classList.add('hidden');
    $('epSearchFeedback').classList.add('hidden');

    $('epCountLabel').textContent = `${episodes.length} ${episodes.length === 1 ? 'episode' : 'episodes'}`;

    const anime = state.watch.anime;
    if (anime?.status === 'RELEASING' && anime.nextAiringEpisode?.episode) {
      $('nextAiringHint').textContent = `Episode ${anime.nextAiringEpisode.episode} scheduled in ${API.formatCountdown(anime.nextAiringEpisode.airingAt)}`;
      $('nextAiringHint').classList.remove('hidden');
    } else {
      $('nextAiringHint').classList.add('hidden');
    }

    state.watch.ranges = API.computeRanges(episodes);
    if (!state.watch.ranges) {
      $('rangeContainer').classList.add('hidden');
      state.watch.currentRange = null;
      renderWatchEpisodesList(episodes, targetEp);
    } else {
      $('rangeContainer').classList.remove('hidden');
      renderWatchRangeMenu();
      const matching = state.watch.ranges.find((r) => r.episodes.some((e) => e.number === targetEp)) || state.watch.ranges[0];
      selectWatchRange(matching);
    }
  }

  function renderWatchRangeMenu() {
    const menu = $('rangeDropdownMenu');
    menu.innerHTML = '';
    (state.watch.ranges || []).forEach((r) => {
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'range-item';
      item.textContent = r.label;
      item.addEventListener('click', (e) => {
        e.stopPropagation();
        selectWatchRange(r);
        closeWatchRangeMenu();
      });
      menu.appendChild(item);
    });
  }

  function selectWatchRange(r) {
    state.watch.currentRange = r;
    $('rangeLabel').textContent = r.label;
    $('rangeDropdownMenu').querySelectorAll('.range-item').forEach((item) => {
      item.classList.toggle('active', item.textContent.trim() === r.label);
    });
    renderWatchEpisodesList(r.episodes, state.watch.currentEpisode);
    scrollActiveEpisodeIntoView();
  }

  function ensureRangeForWatchEpisode(epNumber) {
    if (!state.watch.ranges || !state.watch.ranges.length) return;
    if (state.watch.currentRange?.episodes.some((e) => e.number === epNumber)) return;
    const match = state.watch.ranges.find((r) => r.episodes.some((e) => e.number === epNumber));
    if (match) selectWatchRange(match);
  }

  function closeWatchRangeMenu() {
    $('rangeDropdownMenu').classList.add('hidden');
    $('rangeDropdownBtn').setAttribute('aria-expanded', 'false');
  }

  function renderWatchEpisodesList(episodesList, activeEpNumber) {
    const container = $('episodeListContainer');
    const prefs = Storage.getPrefs();
    const hasRichInfo = episodesList.some((e) => e.thumbnail || (e.title && e.title !== `Episode ${e.label}`));
    const useDetailed = prefs.episodeView === 'detailed' || (prefs.episodeView !== 'compact' && hasRichInfo && episodesList.length <= 24);

    container.className = `episode-list-container ${useDetailed ? 'detailed-list' : 'compact-grid'}`;
    container.innerHTML = '';

    const watchedSet = state.watch.anime ? Storage.getWatchedEpisodes(state.watch.anime.id) : new Set();
    const frag = document.createDocumentFragment();

    episodesList.forEach((epObj) => {
      const isActive = epObj.number === activeEpNumber;
      const isWatched = watchedSet.has(epObj.number);
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.dataset.ep = String(epObj.number);
      btn.className = `ep-item-btn ${useDetailed ? 'ep-item-row' : 'ep-item-compact'}${isActive ? ' active' : ''}${isWatched ? ' watched' : ''}`;
      btn.title = epObj.title || `Episode ${epObj.label}`;
      btn.setAttribute('aria-label', `Episode ${epObj.label}${epObj.title ? ': ' + epObj.title : ''}`);

      if (useDetailed) {
        if (epObj.thumbnail) {
          const thumb = document.createElement('img');
          thumb.className = 'ep-thumb';
          thumb.loading = 'lazy';
          thumb.src = epObj.thumbnail;
          thumb.alt = '';
          btn.appendChild(thumb);
        }
        const textWrap = document.createElement('div');
        textWrap.className = 'ep-row-text';
        const num = document.createElement('div');
        num.className = 'ep-row-num';
        num.textContent = `Episode ${epObj.label}${isWatched ? ' · Watched' : ''}`;
        const titleEl = document.createElement('div');
        titleEl.className = 'ep-row-title';
        titleEl.textContent = epObj.title || `Episode ${epObj.label}`;
        textWrap.append(num, titleEl);
        btn.appendChild(textWrap);
      } else {
        btn.textContent = epObj.label;
      }

      btn.addEventListener('click', () => {
        playEpisode(epObj.number, state.watch.internalRoute, state.watch.server);
      });

      frag.appendChild(btn);
    });

    container.appendChild(frag);
  }

  function updateActiveWatchEpisodeHighlight(epNumber) {
    const container = $('episodeListContainer');
    container.querySelectorAll('.ep-item-btn').forEach((btn) => {
      btn.classList.toggle('active', Number(btn.dataset.ep) === epNumber);
    });
  }

  function scrollActiveEpisodeIntoView() {
    const container = $('episodeListContainer');
    const activeBtn = container.querySelector('.ep-item-btn.active');
    if (activeBtn) {
      activeBtn.scrollIntoView({
        behavior: prefersReducedMotion() ? 'auto' : 'smooth',
        block: 'nearest',
        inline: 'nearest'
      });
    }
  }

  function jumpToWatchEpisodeByNumber() {
    const raw = $('epSearchInput').value.trim();
    const feedback = $('epSearchFeedback');
    const num = Number(raw);

    if (!/^\d+(?:\.\d+)?$/.test(raw) || !Number.isFinite(num) || num <= 0) {
      feedback.textContent = 'Enter a valid episode number.';
      feedback.classList.remove('hidden');
      return;
    }

    const exists = state.watch.episodes.find((e) => e.number === num);
    if (!exists) {
      feedback.textContent = `Episode ${num} is not released or unavailable for this title.`;
      feedback.classList.remove('hidden');
      return;
    }

    feedback.classList.add('hidden');
    $('epSearchInput').value = '';
    playEpisode(num, state.watch.internalRoute, state.watch.server);
  }

  /* ================= Server UI, Player Controls & Background Playback ================= */
  function setServerStatus(statusKey, message) {
    const pill = $('serverStatusPill');
    const text = $('serverStatusText');
    if (!pill || !text) return;
    pill.className = `server-status-pill state-${statusKey}`;
    text.textContent = message;
  }

  function showPlayerOverlay({ title, message, spinner = false, actions = [] }) {
    const overlay = $('playerOverlay');
    overlay.innerHTML = '';

    if (spinner) {
      const sp = document.createElement('div');
      sp.className = 'spinner';
      overlay.appendChild(sp);
    }

    if (title) {
      const h3 = document.createElement('h3');
      h3.textContent = title;
      overlay.appendChild(h3);
    }
    if (message) {
      const p = document.createElement('p');
      p.textContent = message;
      overlay.appendChild(p);
    }

    if (actions.length > 0) {
      const actionsRow = document.createElement('div');
      actionsRow.className = 'overlay-actions';
      actions.forEach((act) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `btn btn-sm ${act.primary ? 'btn-primary' : 'btn-secondary'}`;
        btn.textContent = act.label;
        btn.addEventListener('click', act.onClick);
        actionsRow.appendChild(btn);
      });
      overlay.appendChild(actionsRow);
    }

    overlay.classList.remove('hidden');
  }

  function hidePlayerOverlay() {
    $('playerOverlay').classList.add('hidden');
    $('playerOverlay').innerHTML = '';
  }

  function showSkipToast(text) {
    const toast = $('playerSkipToast');
    toast.textContent = text;
    toast.classList.remove('hidden');
    if (state.watch.skipToastTimer) clearTimeout(state.watch.skipToastTimer);
    state.watch.skipToastTimer = setTimeout(() => {
      toast.classList.add('hidden');
    }, 3000);
  }

  function renderServerButtons() {
    const subRow = $('subServerButtons');
    const dubRow = $('dubServerButtons');
    const multiRow = $('multiServerButtons');
    subRow.innerHTML = '';
    dubRow.innerHTML = '';
    multiRow.innerHTML = '';

    const activeServer = state.watch.server;
    const activeAudio = state.watch.audio;

    const automatic = activeServer === 'anikoto' && state.watch.anikotoAudio === 'auto';
    $('audioAutoBtn').classList.toggle('hidden', activeServer !== 'anikoto');
    $('audioAutoBtn').classList.toggle('active', automatic);
    $('audioAutoBtn').setAttribute('aria-pressed', String(automatic));
    $('audioSubBtn').classList.toggle('active', activeAudio === 'sub');
    $('audioDubBtn').classList.toggle('active', activeAudio === 'dub');

    const showHsub = activeServer === 'zoko' && activeAudio === 'sub';
    $('zokoHsubBtn').classList.toggle('hidden', !showHsub);
    $('zokoHsubBtn').classList.toggle('active', state.watch.zokoTrack === 'hsub');

    const makeServerBtn = (provider, groupAudio) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      const isMulti = Boolean(provider.multiAudio);
      const isSelected = isMulti
        ? activeServer === provider.id
        : (activeServer === provider.id && activeAudio === groupAudio);
      const statusKey = isMulti ? `${provider.id}_multi` : `${provider.id}_${groupAudio}`;
      const status = isSelected ? (state.watch.serverStatuses[statusKey] || 'idle') : 'idle';
      btn.className = `server-btn state-${status}${isSelected ? ' active' : ''}`;
      btn.innerHTML = `<span class="server-btn-state"></span><span></span>`;
      btn.querySelectorAll('span')[1].textContent = provider.name;
      btn.addEventListener('click', () => {
        if (!isMulti && groupAudio) {
          state.watch.audio = groupAudio;
          Storage.updatePrefs({ preferredAudio: groupAudio, preferredServer: provider.id });
        } else {
          Storage.updatePrefs({ preferredServer: provider.id });
        }
        state.watch.server = provider.id;
        state.watch.internalRoute = 'anilist';
        playEpisode(state.watch.currentEpisode, 'anilist', provider.id);
      });
      return btn;
    };

    Providers.getServersForAudio('sub').forEach((p) => subRow.appendChild(makeServerBtn(p, 'sub')));
    Providers.getServersForAudio('dub').forEach((p) => dubRow.appendChild(makeServerBtn(p, 'dub')));
    Providers.getMultiAudioServers().forEach((p) => multiRow.appendChild(makeServerBtn(p, null)));
  }

  function updateWatchControlsUI() {
    const prefs = Storage.getPrefs();
    const episodes = state.watch.episodes;
    const currentIdx = episodes.findIndex((e) => e.number === state.watch.currentEpisode);
    const hasEpisodes = episodes.length > 0;

    $('prevEpBtn').disabled = !hasEpisodes || currentIdx <= 0;
    $('nextEpBtn').disabled = !hasEpisodes || currentIdx === -1 || currentIdx >= episodes.length - 1;

    const provider = Providers.PROVIDERS[state.watch.server];
    const supports = provider?.supports || {};

    const syncToggle = (id, supported, enabled) => {
      const btn = $(id);
      if (!btn) return;
      btn.classList.toggle('hidden', !supported);
      btn.setAttribute('aria-pressed', enabled ? 'true' : 'false');
    };

    syncToggle('toggleAutoPlay', Boolean(supports.autoPlay), Boolean(prefs.autoPlay));
    syncToggle('toggleAutoNext', Boolean(supports.autoNext), Boolean(prefs.autoNext));
    syncToggle('toggleAutoSkip', Boolean(supports.autoSkip), Boolean(prefs.autoSkip));
  }

  function hideServerNotice() {
    $('serverNoticeBanner').classList.add('hidden');
    $('serverNoticeBanner').innerHTML = '';
  }

  function showServerNotice(message, actions = []) {
    const box = $('serverNoticeBanner');
    box.innerHTML = '';
    const span = document.createElement('span');
    span.textContent = message;
    box.appendChild(span);

    if (actions.length) {
      const actWrap = document.createElement('div');
      actWrap.className = 'controls-group';
      actions.forEach((a) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'btn btn-sm btn-secondary';
        b.textContent = a.label;
        b.addEventListener('click', a.onClick);
        actWrap.appendChild(b);
      });
      box.appendChild(actWrap);
    }

    box.classList.remove('hidden');
  }

  function updateWatchEpisodeText(epNumber) {
    const epObj = state.watch.episodes.find((e) => e.number === epNumber);
    const epLabel = epObj ? epObj.label : String(epNumber);
    const epTitle = epObj?.title && epObj.title !== `Episode ${epLabel}` ? ` — ${epObj.title}` : '';
    $('watchEpCrumb').textContent = `Episode ${epLabel}`;
    $('watchNowPlayingEp').textContent = `Episode ${epLabel}${epTitle}`;
  }

  function getAlternateServerAction() {
    const sameAudioAlt = Providers.getServersForAudio(state.watch.audio).find((p) => p.id !== state.watch.server);
    const nextServer = sameAudioAlt
      || Providers.getMultiAudioServers().find((p) => p.id !== state.watch.server)
      || Providers.SERVER_ORDER.map((id) => Providers.PROVIDERS[id]).find((p) => p && p.id !== state.watch.server);
    if (!nextServer) return null;
    return {
      label: `Switch to ${nextServer.name}`,
      primary: true,
      onClick: () => {
        state.watch.server = nextServer.id;
        state.watch.internalRoute = 'anilist';
        playEpisode(state.watch.currentEpisode, 'anilist', nextServer.id);
      }
    };
  }

  function canTryMal(session) {
    const anime = state.watch.anime;
    return session && session === state.watch.activeSession &&
      session.route === 'anilist' && !session.started && !session.endedHandled &&
      !Providers.PROVIDERS[session.server].asyncResolve &&
      anime?.id === session.animeId && Number.isSafeInteger(anime.idMal) && anime.idMal > 0 &&
      !session.triedMal;
  }

  function tryMal(session) {
    if (!canTryMal(session)) return false;
    session.triedMal = true;
    showToast('Trying the MyAnimeList ID for this episode');
    playEpisode(session.episode, 'mal', session.server);
    return true;
  }

  function buildErrorActions() {
    const actions = [
      {
        label: 'Retry',
        primary: true,
        onClick: () => playEpisode(state.watch.currentEpisode, state.watch.internalRoute, state.watch.server)
      }
    ];

    const alt = getAlternateServerAction();
    if (alt) {
      alt.primary = false;
      actions.push(alt);
    }
    return actions;
  }

  /**
   * Core playback controller reusing synchronous makeUrls() for Zoko/MegaPlay/Yenime
   * and independent async lookup for AnimeSalt and Anikoto while enforcing strict session identity.
   */
  async function playEpisode(epNumber, route = null, server = null) {
    const anime = state.watch.anime;
    if (!anime) return;

    cancelPendingProviderResolution();
    clearWatchTimers();
    hideServerNotice();

    state.watch.activeSession = null;
    const ep = Number(epNumber);
    const epExists = Number.isFinite(ep) && ep > 0 && state.watch.episodes.some((e) => e.number === ep);
    if (!epExists) {
      $('playerFrame').src = 'about:blank';
      setServerStatus('unavailable', 'Episode unavailable');
      showServerNotice(`Episode ${ep} is not released or unavailable for this title.`);
      showPlayerOverlay({
        title: 'Episode Unavailable',
        message: `Episode ${ep} is not part of the verified released episodes for this anime.`
      });
      return;
    }

    if (route) state.watch.internalRoute = route;
    if (server) state.watch.server = server;

    const activeServer = state.watch.server;
    if (activeServer === 'anikoto') {
      state.watch.anikotoAudio = Storage.normalizeAnikotoAudio(state.watch.anikotoAudio);
    }
    const activeAudio = state.watch.audio;
    state.watch.currentEpisode = ep;

    const provider = Providers.PROVIDERS[activeServer];
    const statusKey = provider?.multiAudio ? `${activeServer}_multi` : `${activeServer}_${activeAudio}`;

    // Never silently substitute SUB when DUB is requested for track-specific servers
    if (!Providers.supportsAudio(activeServer, activeAudio)) {
      $('playerFrame').src = 'about:blank';
      const dubServers = Providers.getServersForAudio('dub');
      state.watch.serverStatuses[statusKey] = 'unavailable';
      setServerStatus('unavailable', `${provider?.name || 'Server'} does not support ${activeAudio.toUpperCase()}`);
      renderServerButtons();
      updateWatchControlsUI();

      showServerNotice(`${provider?.name || 'This server'} does not support ${activeAudio.toUpperCase()} audio.`, dubServers.slice(0, 2).map((p) => ({
        label: `Play ${p.name} (DUB)`,
        onClick: () => playEpisode(ep, 'anilist', p.id)
      })));

      showPlayerOverlay({
        title: 'Requested Audio Unavailable',
        message: `${provider?.name || 'Selected server'} does not support ${activeAudio.toUpperCase()}.`,
        actions: dubServers.slice(0, 2).map((p, idx) => ({
          label: `Use ${p.name} (DUB)`,
          primary: idx === 0,
          onClick: () => playEpisode(ep, 'anilist', p.id)
        }))
      });
      return;
    }

    const prefs = Storage.getPrefs();
    let syncResolvedUrl = null;
    if (!provider?.asyncResolve) {
      const urls = Providers.makeUrls(anime, ep, {
        audio: activeAudio,
        zokoTrack: state.watch.zokoTrack,
        autoPlay: prefs.autoPlay,
        autoSkip: prefs.autoSkip,
        autoNext: prefs.autoNext
      });

      const resolved = Providers.resolveServerUrl(urls, activeServer, state.watch.internalRoute, anime);
      if (!resolved.url) {
        $('playerFrame').src = 'about:blank';
        const msgMap = {
          MISSING_MAL_ID: 'Alternate catalog mapping is unavailable for this title. Try another server.',
          UNAVAILABLE_AUDIO: `${provider?.name || 'Server'} does not support ${activeAudio.toUpperCase()}.`,
          MISSING_METADATA: 'This server requires a valid anime ID and a supported episode number.',
          UNKNOWN_PROVIDER: 'Selected playback server is unrecognized.',
          INVALID_REQUEST: 'Invalid provider request.'
        };
        state.watch.serverStatuses[statusKey] = 'failed';
        setServerStatus('failed', 'Source unavailable');
        renderServerButtons();
        showPlayerOverlay({
          title: 'Playback Unavailable',
          message: msgMap[resolved.errorCode] || 'Unable to resolve playback stream.',
          actions: buildErrorActions()
        });
        return;
      }
      syncResolvedUrl = resolved.url;
    }

    // Update URL cleanly without triggering full view re-mount
    const targetHash = `#/watch/${anime.id}/${ep}`;
    if (global.location.hash !== targetHash) {
      history.replaceState(null, '', targetHash);
    }

    // Persist selected episode/preferences without marking episode watched
    if (activeServer !== 'anikoto') {
      Storage.setLastSelectedEpisode(anime, ep, activeAudio, activeServer, buildWatchSeriesMeta());
    }

    updateWatchEpisodeText(ep);
    ensureRangeForWatchEpisode(ep);
    updateActiveWatchEpisodeHighlight(ep);
    scrollActiveEpisodeIntoView();

    const sessionId = ++state.watch.sessionCounter;
    const session = {
      id: sessionId,
      server: activeServer,
      audio: activeAudio,
      route: state.watch.internalRoute,
      animeId: anime.id,
      episode: ep,
      statusKey,
      triedMal: false,
      expectedOrigin: provider.origin,
      endedHandled: false,
      connectTimeout: null,
      verifyTimeout: null
    };
    state.watch.activeSession = session;

    session.phase = provider.asyncResolve ? 'resolving' : 'connecting';
    state.watch.serverStatuses[statusKey] = 'connecting';
    setServerStatus(
      'connecting',
      provider?.asyncResolve ? `Resolving ${provider.name}…` : `Connecting to ${provider.name}…`
    );
    renderServerButtons();
    updateWatchControlsUI();

    showPlayerOverlay({
      spinner: true,
      title: `Connecting to ${provider.name}`,
      message: provider?.asyncResolve
        ? `Resolving Episode ${ep} embed mapping…`
        : (provider.multiAudio ? `Loading Episode ${ep}…` : `Loading Episode ${ep} (${activeAudio.toUpperCase()})…`)
    });

    const previousFrame = $('playerFrame');
    let targetEmbedUrl = syncResolvedUrl;

    if (provider?.asyncResolve) {
      // Clear previous frame cleanly so rapid switches cannot show stale playback while resolving
      if (previousFrame.getAttribute('src') !== 'about:blank') {
        previousFrame.src = 'about:blank';
      }
      const rController = new AbortController();
      state.watch.resolveController = rController;

      const res = activeServer === 'anikoto'
        ? await Providers.resolveAnikoto(anime, ep, { audio: state.watch.anikotoAudio, signal: rController.signal })
        : await Providers.resolveAnimeSalt(anime, ep, { signal: rController.signal });
      if (rController.signal.aborted || state.watch.activeSession?.id !== sessionId) {
        return;
      }
      if (state.watch.resolveController === rController) {
        state.watch.resolveController = null;
      }

      if (!res || !res.ok || !res.url) {
        const isUnavail = [
          'MISSING_MAPPING',
          'MISSING_EPISODE_MAPPING',
          'CONFLICTING_MAPPING',
          'MISMATCHED_IDENTITY',
          'EMBED_NOT_FOUND'
        ].includes(res?.errorCode);
        if (res?.errorCode === 'EMBED_NOT_FOUND') session.phase = 'unavailable';
        else session.phase = isUnavail ? 'mapping-error' : 'network-error';
        const stateName = isUnavail ? 'unavailable' : 'failed';
        const titleMap = {
          MISSING_MAPPING: `Not Mapped on ${provider.name}`,
          MISSING_EPISODE_MAPPING: 'Episode Outside Season Mapping',
          CONFLICTING_MAPPING: `Ambiguous ${provider.name} Mapping`,
          EMBED_NOT_FOUND: `Episode Unavailable on ${provider.name}`,
          BACKEND_UNAVAILABLE: 'Local Resolver Required',
          PROVIDER_TIMEOUT: `${provider.name} Timed Out`
        };
        const statusShort = isUnavail ? `Unavailable on ${provider.name}` : `${provider.name} resolution failed`;
        state.watch.serverStatuses[statusKey] = stateName;
        setServerStatus(stateName, statusShort);
        renderServerButtons();
        showPlayerOverlay({
          title: titleMap[res?.errorCode] || `${provider.name} Unavailable`,
          message: res?.error || 'Could not resolve an authorized embed for this episode. Try another server.',
          actions: buildErrorActions()
        });
        return;
      }

      if (activeServer === 'anikoto') setAnikotoPlayerAudio(session, res.audio);
      session.expectedOrigin = res.embedOrigin || provider.origin;
      targetEmbedUrl = res.url;
    }

    if (state.watch.activeSession?.id !== sessionId) return;
    mountPlayerFrame(session, targetEmbedUrl);
  }

  function setAnikotoPlayerAudio(session, audio) {
    state.watch.audio = audio;
    session.audio = audio;
    Storage.setLastSelectedEpisode(state.watch.anime, session.episode, audio, 'anikoto', buildWatchSeriesMeta());
    renderServerButtons();
  }

  async function switchAnikotoAudio(value) {
    const watch = state.watch;
    if (watch.server !== 'anikoto') return;
    const mode = Storage.normalizeAnikotoAudio(value);
    const current = watch.activeSession;
    cancelPendingProviderResolution();
    hideServerNotice();
    if (!current?.frame || current.phase === 'failed' || current.phase === 'network-error') {
      watch.anikotoAudio = mode;
      return playEpisode(watch.currentEpisode, 'anilist', 'anikoto');
    }
    if (mode === current.audio || mode === watch.anikotoAudio) {
      watch.anikotoAudio = mode;
      renderServerButtons();
      return;
    }

    // Keep the active iframe, its telemetry and its history until the replacement is verified.
    const controller = new AbortController();
    watch.resolveController = controller;
    const result = await Providers.resolveAnikoto(watch.anime, current.episode, {
      audio: mode, signal: controller.signal
    });
    if (controller.signal.aborted || watch.resolveController !== controller || watch.activeSession !== current) return;
    watch.resolveController = null;
    if (!result?.ok || !result.url) {
      const message = result?.errorCode === 'EMBED_NOT_FOUND' && mode !== 'auto'
        ? `Anikoto ${mode.toUpperCase()} is unavailable for episode ${current.episode}.`
        : result?.error || 'Could not switch Anikoto audio.';
      showServerNotice(message);
      return;
    }

    watch.anikotoAudio = mode;
    if (result.audio === current.audio) {
      renderServerButtons();
      return;
    }
    clearWatchTimers();
    const session = {
      id: ++watch.sessionCounter, server: current.server, route: current.route,
      animeId: current.animeId, episode: current.episode, statusKey: current.statusKey,
      expectedOrigin: current.expectedOrigin, endedHandled: false
    };
    watch.activeSession = session;
    watch.serverStatuses[session.statusKey] = 'connecting';
    setAnikotoPlayerAudio(session, result.audio);
    mountPlayerFrame(session, result.url);
  }

  function mountPlayerFrame(session, targetEmbedUrl) {
    const previousFrame = $('playerFrame');
    const provider = Providers.PROVIDERS[session.server];

    // A new browsing context gives each session a unique postMessage source.
    const frame = previousFrame.cloneNode(false);
    session.frame = frame;
    session.phase = 'connecting';
    setServerStatus('connecting', `Connecting to ${provider.name}…`);
    frame.addEventListener('load', () => handlePlayerFrameLoad(session), { once: true });
    frame.addEventListener('error', () => connectionFailed(session), { once: true });
    session.connectTimeout = setTimeout(() => connectionFailed(session), 12000);
    frame.src = targetEmbedUrl;
    previousFrame.replaceWith(frame);
  }

  function connectionFailed(session) {
    if (session !== state.watch.activeSession || session.phase !== 'connecting') return;
    if (tryMal(session)) return;
    session.phase = 'network-error';
    state.watch.serverStatuses[session.statusKey] = 'failed';
    setServerStatus('failed', 'Player connection failed');
    renderServerButtons();
    showPlayerOverlay({
      title: 'Connection Failed',
      message: 'The player did not respond. Retry or switch servers.',
      actions: buildErrorActions()
    });
  }

  function handlePlayerFrameLoad(session) {
    if (session !== state.watch.activeSession || !['connecting', 'network-error'].includes(session.phase)) return;
    clearTimeout(session.connectTimeout);
    const provider = Providers.PROVIDERS[session.server];
    session.phase = 'unverified';
    hidePlayerOverlay();
    state.watch.serverStatuses[session.statusKey] = 'idle';
    setServerStatus('idle', `${provider.name} frame loaded · playback unverified`);
    renderServerButtons();
    if (session.server === 'zoko') {
      Providers.postZokoCommand(session.frame, {
        type: 'fullscreen',
        active: document.fullscreenElement === $('playerFrameWrap')
      });
    }
    // A silent document may be an HTTP 200 error or a player awaiting user input.
    session.verifyTimeout = setTimeout(() => {
      if (session !== state.watch.activeSession || session.phase !== 'unverified') return;
      if (['zoko', 'megaplay'].includes(session.server) && tryMal(session)) return;
      if (canTryMal(session)) {
        showServerNotice('No player response. If playback has not started, try the alternate ID.', [
          { label: 'Try Alternate Source', onClick: () => tryMal(session) }
        ]);
      }
    }, 7000);
  }

  function handlePlayerMessage(event) {
    const session = state.watch.activeSession;
    const frame = $('playerFrame');
    if (!session || !frame?.contentWindow || session.frame !== frame ||
        event.source !== frame.contentWindow || event.origin !== session.expectedOrigin ||
        session.endedHandled || session.phase === 'failed') return;
    const parsed = Providers.parseProviderMessage(event, session.server);
    if (!parsed) return;
    const msg = parsed.data;
    const provider = Providers.PROVIDERS[session.server];

    function updateStatus(phase, message) {
      clearTimeout(session.connectTimeout);
      clearTimeout(session.verifyTimeout);
      hideServerNotice();
      hidePlayerOverlay();
      session.phase = phase;
      state.watch.serverStatuses[session.statusKey] = phase;
      setServerStatus(phase, message);
      renderServerButtons();
    }

    switch (parsed.type) {
      case 'ready':
        if (!session.started) updateStatus('ready', `${provider.name} ready`);
        if (session.server === 'zoko') {
          Providers.postZokoCommand(frame, {
            type: 'fullscreen', active: document.fullscreenElement === $('playerFrameWrap')
          });
        }
        break;
      case 'play':
        session.started = true;
        session.paused = false;
        updateStatus('playing', `Playing on ${provider.name}`);
        break;
      case 'pause':
        session.paused = true;
        updateStatus('ready', `Paused · ${provider.name}`);
        break;
      case 'seek':
      case 'timeupdate':
      case 'time':
      case 'watching-log': {
        const numericTime = value => typeof value === 'number' || (typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value)) ? Number(value) : NaN;
        const pos = numericTime(msg.position ?? msg.currentTime ?? msg.time);
        const dur = numericTime(msg.duration);
        if (!Number.isFinite(pos) || pos <= 0 || !Number.isFinite(dur) || dur < pos) return;
        if (parsed.type !== 'seek' && !session.paused && !session.started) {
          session.started = true;
          updateStatus('playing', `Playing on ${provider.name}`);
        }
        const second = Math.floor(pos);
        if (pos >= 5 && session.started && session.savedSecond !== second) {
          session.savedSecond = second;
          Storage.recordPlaybackProgress(state.watch.anime, session.episode, pos, dur,
            session.audio, session.server, buildWatchSeriesMeta());
        }
        break;
      }
      case 'ended':
      case 'complete':
        // An isolated completion event is not evidence of watched playback.
        if (!session.started) return;
        session.endedHandled = true;
        updateStatus('ready', `${provider.name} · Episode finished`);
        Storage.markEpisodeCompleted(state.watch.anime, session.episode, session.audio, session.server, buildWatchSeriesMeta());
        renderWatchEpisodesList(state.watch.currentRange?.episodes || state.watch.episodes, session.episode);
        if (Storage.getPrefs().autoNext && msg.auto_next !== false) triggerAutoNextCountdown();
        break;
      case 'error': {
        const blocked = msg.reason === 'sandboxed';
        if (!blocked && tryMal(session)) return;
        updateStatus('failed', `${provider.name} playback error`);
        showPlayerOverlay({
          title: blocked ? 'Embedding Blocked' : 'Playback Error',
          message: blocked ? 'The player blocked embedding.' : `${provider.name} could not play this episode.`,
          actions: buildErrorActions()
        });
        break;
      }
      case 'skipped':
        showSkipToast(`Auto-skipped ${msg.name || 'segment'}`);
        break;
      case 'fullscreen': {
        const wrap = $('playerFrameWrap');
        if (msg.request === 'enter' && wrap && !document.fullscreenElement) {
          wrap.requestFullscreen?.().then(
            () => Providers.postZokoCommand(frame, { type: 'fullscreen', active: document.fullscreenElement === wrap }),
            () => Providers.postZokoCommand(frame, { type: 'fullscreen', active: false })
          );
        } else if (msg.request === 'exit' && document.fullscreenElement) {
          document.exitFullscreen?.().then(
            () => Providers.postZokoCommand(frame, { type: 'fullscreen', active: false }),
            () => Providers.postZokoCommand(frame, { type: 'fullscreen', active: document.fullscreenElement === wrap })
          );
        }
        break;
      }
    }
  }

  function triggerAutoNextCountdown() {
    const episodes = state.watch.episodes;
    const idx = episodes.findIndex((e) => e.number === state.watch.currentEpisode);
    if (idx === -1) return;

    if (idx >= episodes.length - 1) {
      const group = state.watch.seriesGroup;
      const animeId = Number(state.watch.anime?.id);
      if (!group || !group.seasons) return;
      const sIdx = group.seasons.findIndex((s) => Number(s.id) === animeId);
      if (sIdx === -1 || sIdx >= group.seasons.length - 1) return;

      const nextSeason = group.seasons[sIdx + 1];
      const nextLabel = nextSeason._seasonLabel || `Season ${sIdx + 2}`;
      const isReleased = nextSeason.status === 'FINISHED' || nextSeason.status === 'RELEASING'
        || API.parseActualEpisodes(nextSeason).length > 0;

      if (isReleased) {
        showPlayerOverlay({
          title: `End of Season — Up Next: ${nextLabel}`,
          message: `${API.getTitle(nextSeason)} · Episode 1 is available.`,
          actions: [
            {
              label: `Play ${nextLabel} · Ep 1`,
              primary: true,
              onClick: () => {
                clearWatchTimers();
                hidePlayerOverlay();
                switchWatchSeason(nextSeason, 1);
              }
            },
            {
              label: 'Stay Here',
              primary: false,
              onClick: () => {
                clearWatchTimers();
                hidePlayerOverlay();
              }
            }
          ]
        });
      } else {
        showPlayerOverlay({
          title: 'Season Complete',
          message: `${nextLabel} (${API.getTitle(nextSeason)}) has not aired yet.`,
          actions: [
            {
              label: 'Dismiss',
              primary: true,
              onClick: () => hidePlayerOverlay()
            }
          ]
        });
      }
      return;
    }

    const nextEp = episodes[idx + 1].number;
    let remaining = 3;

    const renderCountdown = () => {
      showPlayerOverlay({
        title: `Up Next: Episode ${nextEp}`,
        message: `Starting automatically in ${remaining}s…`,
        actions: [
          {
            label: 'Play Now',
            primary: true,
            onClick: () => {
              clearWatchTimers();
              playEpisode(nextEp, state.watch.internalRoute, state.watch.server);
            }
          },
          {
            label: 'Cancel',
            primary: false,
            onClick: () => {
              clearWatchTimers();
              hidePlayerOverlay();
            }
          }
        ]
      });
    };

    renderCountdown();
    state.watch.autoNextTimer = setInterval(() => {
      remaining -= 1;
      if (remaining <= 0) {
        clearWatchTimers();
        playEpisode(nextEp, state.watch.internalRoute, state.watch.server);
      } else {
        renderCountdown();
      }
    }, 1000);
  }

  /* ================= Schedule View ================= */
  function buildScheduleDays() {
    const days = [];
    const now = new Date();
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);

    for (let i = 0; i < 7; i++) {
      const start = new Date(startOfToday.getTime() + i * 86400000);
      const end = new Date(start.getTime() + 86400000 - 1);
      const dayLabel = i === 0
        ? 'Today'
        : (i === 1 ? 'Tomorrow' : start.toLocaleDateString(undefined, { weekday: 'long' }));
      const dateLabel = start.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
      days.push({
        index: i,
        dayLabel,
        dateLabel,
        startSec: Math.floor(start.getTime() / 1000),
        endSec: Math.floor(end.getTime() / 1000)
      });
    }
    return days;
  }

  async function loadScheduleView() {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'local time';
    $('scheduleTimezone').textContent = tz;

    state.schedule.days = buildScheduleDays();
    renderScheduleDayTabs();

    if (state.schedule.entries.length > 0) {
      renderScheduleForActiveDay();
      startScheduleCountdown();
      return;
    }

    if (state.schedule.abortController) state.schedule.abortController.abort();
    const controller = new AbortController();
    state.schedule.abortController = controller;

    $('scheduleError').classList.add('hidden');
    $('scheduleEmpty').classList.add('hidden');
    $('scheduleGrid').innerHTML = '';
    for (let i = 0; i < 6; i++) {
      const skel = document.createElement('div');
      skel.className = 'skeleton';
      skel.style.height = '126px';
      $('scheduleGrid').appendChild(skel);
    }

    try {
      const firstDay = state.schedule.days[0];
      const lastDay = state.schedule.days[state.schedule.days.length - 1];
      const entries = await API.fetchWeeklySchedule(firstDay.startSec, lastDay.endSec, { signal: controller.signal });
      if (controller.signal.aborted) return;

      state.schedule.entries = entries;
      renderScheduleDayTabs();
      renderScheduleForActiveDay();
      startScheduleCountdown();
    } catch (err) {
      if (err?.code === 'ABORTED') return;
      $('scheduleGrid').innerHTML = '';
      const errBox = $('scheduleError');
      errBox.innerHTML = '';
      errBox.appendChild(createErrorBanner(err, () => {
        state.schedule.entries = [];
        loadScheduleView();
      }));
      errBox.classList.remove('hidden');
    }
  }

  function renderScheduleDayTabs() {
    const tabs = $('scheduleDayTabs');
    tabs.innerHTML = '';

    state.schedule.days.forEach((d) => {
      const count = state.schedule.entries.filter((e) => e.airingAt >= d.startSec && e.airingAt <= d.endSec).length;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `day-tab${d.index === state.schedule.activeDayIndex ? ' active' : ''}`;
      btn.innerHTML = `<span class="day-tab-name"></span><span class="day-tab-date"></span>`;
      btn.querySelector('.day-tab-name').textContent = d.dayLabel;
      btn.querySelector('.day-tab-date').textContent = state.schedule.entries.length ? `${d.dateLabel} · ${count}` : d.dateLabel;
      btn.addEventListener('click', () => {
        state.schedule.activeDayIndex = d.index;
        renderScheduleDayTabs();
        renderScheduleForActiveDay();
      });
      tabs.appendChild(btn);
    });
  }

  function renderScheduleForActiveDay() {
    const day = state.schedule.days[state.schedule.activeDayIndex];
    const grid = $('scheduleGrid');
    grid.innerHTML = '';
    if (!day) return;

    const list = state.schedule.entries.filter((e) => e.airingAt >= day.startSec && e.airingAt <= day.endSec);
    if (list.length === 0) {
      $('scheduleEmpty').classList.remove('hidden');
      return;
    }
    $('scheduleEmpty').classList.add('hidden');

    const frag = document.createDocumentFragment();
    list.forEach((entry) => {
      const anime = entry.media;
      const title = API.getTitle(anime);
      const poster = anime.coverImage?.large || anime.coverImage?.medium || '';
      const airDate = new Date(entry.airingAt * 1000);
      const localTime = airDate.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
      const aired = entry.airingAt * 1000 <= Date.now();

      const card = document.createElement('article');
      card.className = 'schedule-card';
      card.tabIndex = 0;

      if (poster) {
        const img = document.createElement('img');
        img.loading = 'lazy';
        img.src = poster;
        img.alt = title;
        card.appendChild(img);
      }

      const body = document.createElement('div');
      body.className = 'schedule-card-body';

      const timeRow = document.createElement('div');
      timeRow.className = 'schedule-time-row';
      const timeEl = document.createElement('span');
      timeEl.className = 'schedule-local-time';
      timeEl.textContent = localTime;

      const cdEl = document.createElement('span');
      cdEl.className = `schedule-countdown${aired ? ' aired' : ''}`;
      cdEl.dataset.airingAt = String(entry.airingAt);
      cdEl.textContent = aired ? 'Aired (Broadcast)' : `In ${API.formatCountdown(entry.airingAt)}`;

      timeRow.append(timeEl, cdEl);

      const titleEl = document.createElement('div');
      titleEl.className = 'schedule-card-title';
      titleEl.textContent = title;

      const subEl = document.createElement('div');
      subEl.className = 'schedule-card-sub';
      subEl.textContent = `Episode ${entry.episode} · ${aired ? 'Check providers for availability' : 'Scheduled broadcast'}`;

      body.append(timeRow, titleEl, subEl);
      card.appendChild(body);

      card.addEventListener('click', () => navigate(`#/anime/${anime.id}`));
      card.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          navigate(`#/anime/${anime.id}`);
        }
      });
      frag.appendChild(card);
    });

    grid.appendChild(frag);
  }

  function startScheduleCountdown() {
    stopScheduleCountdown();
    state.schedule.countdownTimer = setInterval(() => {
      if (state.currentView !== 'schedule') return;
      document.querySelectorAll('.schedule-countdown[data-airing-at]').forEach((el) => {
        const epoch = Number(el.dataset.airingAt);
        const aired = epoch * 1000 <= Date.now();
        el.classList.toggle('aired', aired);
        el.textContent = aired ? 'Aired (Broadcast)' : `In ${API.formatCountdown(epoch)}`;
      });
    }, 30000);
  }

  /* ================= My Library View ================= */
  function renderLibrary() {
    const continueList = Storage.getContinueWatching();
    const watchlist = Storage.getWatchlist();
    const historyList = Storage.getRecentlyWatched();

    $('libCountContinue').textContent = String(continueList.length);
    $('libCountWatchlist').textContent = String(watchlist.length);
    $('libCountHistory').textContent = String(historyList.length);

    document.querySelectorAll('.lib-tab').forEach((tab) => {
      tab.classList.toggle('active', tab.dataset.libTab === state.library.activeTab);
    });

    $('libraryConfirmClear').classList.add('hidden');

    const activeTab = state.library.activeTab;
    const grid = $('libraryGrid');
    grid.innerHTML = '';

    let items = [];
    if (activeTab === 'continue') items = continueList;
    else if (activeTab === 'watchlist') items = watchlist;
    else items = historyList;

    $('libraryClearTabBtn').classList.toggle('hidden', items.length === 0);

    if (items.length === 0) {
      $('libraryEmpty').classList.remove('hidden');
      const titles = {
        continue: ['No anime in progress', 'Watch an episode on a telemetry-enabled server to track your progress here.'],
        watchlist: ['Your watchlist is empty', 'Bookmark any anime to save it for later.'],
        history: ['No watch history yet', 'Episodes you play with verified playback progress appear here.']
      };
      const [h, d] = titles[activeTab];
      $('libraryEmptyTitle').textContent = h;
      $('libraryEmptyDesc').textContent = d;
      return;
    }

    $('libraryEmpty').classList.add('hidden');
    const frag = document.createDocumentFragment();

    items.forEach((item) => {
      const sTag = (item.seasonCount > 1 && item.seasonLabel) ? `${extractShortSeasonBadge(item.seasonLabel)} · ` : '';
      const displayName = item.canonicalTitle || API.getTitle(item);
      const cardOpts = activeTab === 'watchlist'
        ? {
            removeTitle: 'Remove from Watchlist',
            onRemove: (entry) => {
              Storage.removeFromWatchlist(entry);
              renderLibrary();
              showToast(`Removed "${displayName}" from Watchlist`);
            }
          }
        : {
            badgeEpLabel: `${sTag}Ep ${item.watchedEpisode}`,
            progressPercent: item.progressPercent || 0,
            directWatchEp: item.watchedEpisode,
            subtitle: `${sTag}Episode ${item.watchedEpisode}${item.progressPercent ? ` · ${item.progressPercent}%` : ''}`,
            removeTitle: 'Remove from History',
            onRemove: (entry) => {
              Storage.removeHistoryEntry(entry.seasonIds || entry.id);
              renderLibrary();
              showToast(`Removed "${displayName}" from history`);
            }
          };

      frag.appendChild(createAnimeCard(item, cardOpts));
    });

    grid.appendChild(frag);
  }

  /* ================= Expandable Navbar Search ================= */
  function openQuickSearch() {
    $('navSearchWrap').classList.add('expanded');
    $('navSearchToggle').setAttribute('aria-expanded', 'true');
    $('navSearchInput').focus();
    $('navSearchInput').select();
  }

  function closeQuickSearchDropdown() {
    $('navSearchDropdown').classList.add('hidden');
    state.quickSearch.activeIndex = -1;
  }

  function collapseQuickSearchIfEmpty() {
    closeQuickSearchDropdown();
    if (!$('navSearchInput').value.trim()) {
      $('navSearchWrap').classList.remove('expanded');
      $('navSearchToggle').setAttribute('aria-expanded', 'false');
    }
  }

  function updateQuickSearchSelection(nextIdx) {
    const dropdown = $('navSearchDropdown');
    const options = Array.from(dropdown.querySelectorAll('[role="option"]'));
    if (!options.length) {
      state.quickSearch.activeIndex = -1;
      return;
    }
    const max = options.length - 1;
    let clamped = nextIdx;
    if (clamped > max) clamped = 0;
    if (clamped < -1) clamped = max;
    state.quickSearch.activeIndex = clamped;

    options.forEach((el, idx) => {
      const active = idx === clamped;
      el.classList.toggle('active-option', active);
      el.setAttribute('aria-selected', active ? 'true' : 'false');
      if (active) el.scrollIntoView({ block: 'nearest' });
    });
  }

  async function runQuickSearch(queryText) {
    const dropdown = $('navSearchDropdown');
    const q = queryText.trim();
    $('navSearchClear').classList.toggle('hidden', !q);
    state.quickSearch.lastQuery = q;
    state.quickSearch.items = [];
    state.quickSearch.activeIndex = -1;

    if (!q) {
      closeQuickSearchDropdown();
      return;
    }

    if (state.quickSearch.abortController) state.quickSearch.abortController.abort();
    const controller = new AbortController();
    state.quickSearch.abortController = controller;

    dropdown.setAttribute('role', 'listbox');
    dropdown.innerHTML = '<div class="quick-search-loading"><span class="spinner"></span><span>Searching catalog…</span></div>';
    dropdown.classList.remove('hidden');

    try {
      const rawResults = await API.quickSearchAnime(q, { signal: controller.signal });
      if (controller.signal.aborted || state.quickSearch.lastQuery !== q) return;

      const grouped = Series ? Series.groupMediaList(rawResults, { query: q }) : rawResults;
      const suggestions = (Series
        ? (grouped.filter((g) => g.hasMatch).length > 0 ? grouped.filter((g) => g.hasMatch) : grouped)
        : grouped
      ).slice(0, 7);

      state.quickSearch.items = suggestions;
      dropdown.innerHTML = '';

      if (suggestions.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'quick-search-empty';
        empty.textContent = `No anime found for "${q}"`;
        dropdown.appendChild(empty);
      } else {
        suggestions.forEach((entry) => {
          const isGroup = isSeriesGroup(entry);
          const anime = isGroup ? entry.primary : entry;
          const title = isGroup ? entry.canonicalTitle : API.getTitle(anime);
          const altTitle = API.getAltTitle(anime);
          const poster = anime.coverImage?.large || anime.coverImage?.medium || '';
          const targetId = isGroup ? entry.canonicalId : anime.id;

          const item = document.createElement('button');
          item.type = 'button';
          item.className = 'quick-search-item';
          item.setAttribute('role', 'option');
          item.setAttribute('aria-selected', 'false');

          if (poster) {
            const img = document.createElement('img');
            img.src = poster;
            img.alt = '';
            item.appendChild(img);
          }

          const meta = document.createElement('div');
          meta.className = 'quick-search-meta';

          const titleRow = document.createElement('div');
          titleRow.className = 'quick-search-title-row';
          const tEl = document.createElement('div');
          tEl.className = 'quick-search-title';
          tEl.textContent = title;
          titleRow.appendChild(tEl);

          if (isGroup && entry.seasonCount > 1) {
            const sBadge = document.createElement('span');
            sBadge.className = 'quick-search-seasons';
            sBadge.textContent = `${entry.seasonCount} Seasons`;
            titleRow.appendChild(sBadge);
          }
          meta.appendChild(titleRow);

          if (altTitle && altTitle !== title) {
            const altEl = document.createElement('div');
            altEl.className = 'quick-search-alt';
            altEl.textContent = altTitle;
            meta.appendChild(altEl);
          }

          const sEl = document.createElement('div');
          sEl.className = 'quick-search-sub';
          const epStr = isGroup ? formatGroupEpisodeLabel(entry) : (anime.episodes ? `${anime.episodes} eps` : null);
          sEl.textContent = [
            API.formatMediaType(anime.format),
            isGroup ? entry.firstYear : anime.seasonYear,
            epStr,
            (isGroup ? entry.averageScore : anime.averageScore)
              ? `★ ${((isGroup ? entry.averageScore : anime.averageScore) / 10).toFixed(1)}`
              : null
          ].filter(Boolean).join(' · ');
          meta.appendChild(sEl);

          item.appendChild(meta);
          item.addEventListener('click', () => {
            closeQuickSearchDropdown();
            navigate(`#/anime/${targetId}`);
          });
          dropdown.appendChild(item);
        });
      }

      const footer = document.createElement('button');
      footer.type = 'button';
      footer.className = 'quick-search-footer';
      footer.setAttribute('role', 'option');
      footer.setAttribute('aria-selected', 'false');
      footer.textContent = `View all results for "${q}" →`;
      footer.addEventListener('click', () => {
        closeQuickSearchDropdown();
        navigate(`#/browse?q=${encodeURIComponent(q)}`);
      });
      dropdown.appendChild(footer);
      dropdown.classList.remove('hidden');
    } catch (err) {
      if (err?.code === 'ABORTED') return;
      dropdown.innerHTML = `<div class="quick-search-error">${err.message || 'Search failed. Try again.'}</div>`;
      dropdown.classList.remove('hidden');
    }
  }

  /* ================= Preferences Modal ================= */
  function openPrefsModal() {
    const prefs = Storage.getPrefs();
    document.querySelectorAll('[data-pref-audio]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.prefAudio === prefs.preferredAudio);
    });
    document.querySelectorAll('[data-pref-zoko-track]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.prefZokoTrack === prefs.zokoTrack);
    });
    $('prefServerSelect').value = prefs.preferredServer;
    $('prefAnikotoAudio').value = prefs.anikotoAudio;
    $('prefAutoPlay').checked = Boolean(prefs.autoPlay);
    $('prefAutoNext').checked = Boolean(prefs.autoNext);
    $('prefAutoSkip').checked = Boolean(prefs.autoSkip);
    $('prefReducedEffects').checked = Boolean(prefs.reducedEffects);
    $('prefsModal').classList.remove('hidden');
  }

  function closePrefsModal() {
    $('prefsModal').classList.add('hidden');
  }

  function closeMobileNav() {
    $('mobileNavDrawer').classList.add('hidden');
    $('mobileMenuBtn').setAttribute('aria-expanded', 'false');
  }

  /* ================= Event Bindings ================= */
  function bindEvents() {
    global.addEventListener('hashchange', handleRouteChange);
    global.addEventListener('message', handlePlayerMessage);

    // Fullscreen sync for ZokoAnime across episode changes
    document.addEventListener('fullscreenchange', () => {
      if (state.currentView === 'watch' && state.watch.server === 'zoko') {
        Providers.postZokoCommand($('playerFrame'), {
          type: 'fullscreen',
          active: document.fullscreenElement === $('playerFrameWrap')
        });
      }
    });


    // Mobile nav drawer
    $('mobileMenuBtn').addEventListener('click', (e) => {
      e.stopPropagation();
      const drawer = $('mobileNavDrawer');
      const open = drawer.classList.contains('hidden');
      drawer.classList.toggle('hidden', !open);
      $('mobileMenuBtn').setAttribute('aria-expanded', open ? 'true' : 'false');
    });

    // Navbar search
    $('navSearchToggle').addEventListener('click', (e) => {
      e.stopPropagation();
      openQuickSearch();
    });

    $('navSearchInput').addEventListener('input', (e) => {
      clearTimeout(state.quickSearch.timer);
      const val = e.target.value;
      $('navSearchClear').classList.toggle('hidden', !val.trim());
      if (!val.trim()) {
        if (state.quickSearch.abortController) state.quickSearch.abortController.abort();
        closeQuickSearchDropdown();
        return;
      }
      state.quickSearch.timer = setTimeout(() => runQuickSearch(val), 300);
    });

    $('navSearchInput').addEventListener('keydown', (e) => {
      const dropdown = $('navSearchDropdown');
      const dropdownOpen = !dropdown.classList.contains('hidden');
      if (e.key === 'ArrowDown' && dropdownOpen) {
        e.preventDefault();
        updateQuickSearchSelection(state.quickSearch.activeIndex + 1);
        return;
      }
      if (e.key === 'ArrowUp' && dropdownOpen) {
        e.preventDefault();
        updateQuickSearchSelection(state.quickSearch.activeIndex <= 0 ? -1 : state.quickSearch.activeIndex - 1);
        return;
      }
      if (e.key === 'Enter') {
        const options = dropdownOpen ? dropdown.querySelectorAll('[role="option"]') : [];
        if (dropdownOpen && state.quickSearch.activeIndex >= 0 && options[state.quickSearch.activeIndex]) {
          e.preventDefault();
          options[state.quickSearch.activeIndex].click();
          return;
        }
        const q = e.target.value.trim();
        closeQuickSearchDropdown();
        if (q) navigate(`#/browse?q=${encodeURIComponent(q)}`);
      }
    });

    $('navSearchClear').addEventListener('click', () => {
      $('navSearchInput').value = '';
      $('navSearchClear').classList.add('hidden');
      closeQuickSearchDropdown();
      $('navSearchInput').focus();
    });

    document.addEventListener('click', (e) => {
      if (!$('navSearchWrap').contains(e.target)) {
        collapseQuickSearchIfEmpty();
      }
      if (!$('rangeContainer').contains(e.target)) {
        closeWatchRangeMenu();
      }
      if (!$('topNav').contains(e.target)) {
        closeMobileNav();
      }
    });

    // Browse controls
    $('browseSearchInput').addEventListener('input', (e) => {
      state.browse.search = e.target.value;
      clearTimeout(state.browse.debounceTimer);
      state.browse.debounceTimer = setTimeout(() => {
        syncBrowseHash();
        fetchBrowsePage(1, false);
      }, 360);
    });

    [
      ['filterGenre', 'genre'],
      ['filterYear', 'year'],
      ['filterSeason', 'season'],
      ['filterFormat', 'format'],
      ['filterStatus', 'status'],
      ['filterSort', 'sort']
    ].forEach(([elId, key]) => {
      $(elId).addEventListener('change', (e) => {
        state.browse[key] = e.target.value;
        syncBrowseHash();
        fetchBrowsePage(1, false);
      });
    });

    $('resetFiltersBtn').addEventListener('click', resetBrowseFilters);
    $('emptyClearFiltersBtn').addEventListener('click', resetBrowseFilters);
    $('browseLoadMoreBtn').addEventListener('click', () => {
      if (state.browse.pageInfo?.hasNextPage) {
        fetchBrowsePage((state.browse.pageInfo.currentPage || 1) + 1, true);
      }
    });

    // Watch Page controls
    $('rangeDropdownBtn').addEventListener('click', (e) => {
      e.stopPropagation();
      const menu = $('rangeDropdownMenu');
      const open = menu.classList.contains('hidden');
      menu.classList.toggle('hidden', !open);
      $('rangeDropdownBtn').setAttribute('aria-expanded', open ? 'true' : 'false');
    });

    $('epSearchGoBtn').addEventListener('click', jumpToWatchEpisodeByNumber);
    $('epSearchInput').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') jumpToWatchEpisodeByNumber();
    });

    $('epLayoutToggleBtn').addEventListener('click', () => {
      const container = $('episodeListContainer');
      const currentlyDetailed = container.classList.contains('detailed-list');
      const nextLayout = currentlyDetailed ? 'compact' : 'detailed';
      Storage.updatePrefs({ episodeView: nextLayout });
      renderWatchEpisodesList(
        state.watch.currentRange ? state.watch.currentRange.episodes : state.watch.episodes,
        state.watch.currentEpisode
      );
      scrollActiveEpisodeIntoView();
    });

    $('retryEpisodesBtn').addEventListener('click', () => {
      if (state.watch.anime) {
        loadWatchView(state.watch.anime.id, state.watch.currentEpisode, new URLSearchParams());
      }
    });

    $('prevEpBtn').addEventListener('click', () => {
      const idx = state.watch.episodes.findIndex((e) => e.number === state.watch.currentEpisode);
      if (idx > 0) {
        playEpisode(state.watch.episodes[idx - 1].number, state.watch.internalRoute, state.watch.server);
      }
    });

    $('nextEpBtn').addEventListener('click', () => {
      const idx = state.watch.episodes.findIndex((e) => e.number === state.watch.currentEpisode);
      if (idx !== -1 && idx < state.watch.episodes.length - 1) {
        playEpisode(state.watch.episodes[idx + 1].number, state.watch.internalRoute, state.watch.server);
      }
    });

    const handleAudioPreferenceChange = (nextAudio) => {
      if (state.watch.server === 'anikoto') {
        switchAnikotoAudio(nextAudio);
        return;
      }
      if (state.watch.audio === nextAudio) return;
      state.watch.audio = nextAudio;
      Storage.updatePrefs({ preferredAudio: nextAudio });

      if (Providers.PROVIDERS[state.watch.server]?.multiAudio) {
        if (state.watch.activeSession) state.watch.activeSession.audio = nextAudio;
        if (state.watch.anime) {
          Storage.setLastSelectedEpisode(state.watch.anime, state.watch.currentEpisode, nextAudio, state.watch.server, buildWatchSeriesMeta());
        }
        renderServerButtons();
        showToast(`Saved ${nextAudio.toUpperCase()} preference — switch audio inside ${Providers.PROVIDERS[state.watch.server].name}`);
        return;
      }

      playEpisode(state.watch.currentEpisode, 'anilist', state.watch.server);
    };

    $('audioAutoBtn').addEventListener('click', () => switchAnikotoAudio('auto'));
    $('audioSubBtn').addEventListener('click', () => handleAudioPreferenceChange('sub'));
    $('audioDubBtn').addEventListener('click', () => handleAudioPreferenceChange('dub'));

    $('zokoHsubBtn').addEventListener('click', () => {
      const next = state.watch.zokoTrack === 'hsub' ? 'sub' : 'hsub';
      state.watch.zokoTrack = next;
      Storage.updatePrefs({ zokoTrack: next });
      playEpisode(state.watch.currentEpisode, state.watch.internalRoute, 'zoko');
    });

    // Feature preference toggles on watch bar
    [
      ['toggleAutoPlay', 'autoPlay', true],
      ['toggleAutoNext', 'autoNext', false],
      ['toggleAutoSkip', 'autoSkip', false]
    ].forEach(([btnId, prefKey, requiresReload]) => {
      $(btnId).addEventListener('click', () => {
        const prefs = Storage.getPrefs();
        const nextVal = !prefs[prefKey];
        Storage.updatePrefs({ [prefKey]: nextVal });
        updateWatchControlsUI();

        if (state.watch.server === 'zoko' && !requiresReload) {
          Providers.postZokoCommand($('playerFrame'), {
            type: prefKey === 'autoSkip' ? 'autoskip' : 'autonext',
            on: nextVal
          });
          showToast(`${prefKey === 'autoSkip' ? 'Auto Skip' : 'Auto Next'} ${nextVal ? 'enabled' : 'disabled'}`);
        } else if (state.watch.anime && state.watch.episodes.length > 0) {
          playEpisode(state.watch.currentEpisode, state.watch.internalRoute, state.watch.server);
        }
      });
    });

    $('retryPlayerBtn').addEventListener('click', () => {
      if (state.watch.anime && state.watch.episodes.length > 0) {
        playEpisode(state.watch.currentEpisode, state.watch.internalRoute, state.watch.server);
      }
    });

    $('theaterBtn').addEventListener('click', () => {
      state.watch.theaterMode = !state.watch.theaterMode;
      $('watchLayout').classList.toggle('theater-mode', state.watch.theaterMode);
      $('theaterBtn').setAttribute('aria-pressed', state.watch.theaterMode ? 'true' : 'false');
      $('theaterBtn').classList.toggle('active', state.watch.theaterMode);
    });

    const toggleFocusMode = (forceState = null) => {
      state.watch.focusMode = forceState !== null ? forceState : !state.watch.focusMode;
      document.body.classList.toggle('focus-mode', state.watch.focusMode);
      $('focusBtn').setAttribute('aria-pressed', state.watch.focusMode ? 'true' : 'false');
      $('focusBtn').classList.toggle('active', state.watch.focusMode);
    };

    $('focusBtn').addEventListener('click', () => toggleFocusMode());
    $('exitFocusBtn').addEventListener('click', () => toggleFocusMode(false));

    $('fullscreenBtn').addEventListener('click', () => {
      const wrap = $('playerFrameWrap');
      if (!wrap) return;
      if (document.fullscreenElement) {
        document.exitFullscreen?.().catch(() => {});
      } else {
        wrap.requestFullscreen?.().catch(() => {
          showToast('Fullscreen is blocked by browser permissions.', true);
        });
      }
    });

    // Library tabs & clear confirmation
    document.querySelectorAll('.lib-tab').forEach((tab) => {
      tab.addEventListener('click', () => {
        state.library.activeTab = tab.dataset.libTab;
        renderLibrary();
      });
    });

    $('libraryClearTabBtn').addEventListener('click', () => {
      const box = $('libraryConfirmClear');
      const tab = state.library.activeTab;
      const label = tab === 'watchlist' ? 'watchlist' : 'watch history';
      box.innerHTML = '';
      const txt = document.createElement('span');
      txt.textContent = `Clear your entire ${label}? This cannot be undone.`;
      const confirmBtn = document.createElement('button');
      confirmBtn.type = 'button';
      confirmBtn.className = 'btn btn-sm btn-primary';
      confirmBtn.textContent = 'Confirm Clear';
      confirmBtn.addEventListener('click', () => {
        if (tab === 'watchlist') Storage.clearWatchlist();
        else Storage.clearHistory();
        box.classList.add('hidden');
        renderLibrary();
        showToast(`Cleared ${label}`);
      });
      const cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.className = 'btn btn-sm btn-ghost';
      cancelBtn.textContent = 'Cancel';
      cancelBtn.addEventListener('click', () => box.classList.add('hidden'));

      const btns = document.createElement('div');
      btns.className = 'controls-group';
      btns.append(confirmBtn, cancelBtn);
      box.append(txt, btns);
      box.classList.remove('hidden');
    });

    // Preferences Modal
    $('prefsBtn').addEventListener('click', openPrefsModal);
    $('closePrefsBtn').addEventListener('click', closePrefsModal);
    $('prefsModal').addEventListener('click', (e) => {
      if (e.target === $('prefsModal')) closePrefsModal();
    });

    document.querySelectorAll('[data-pref-audio]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const audio = btn.dataset.prefAudio;
        Storage.updatePrefs({ preferredAudio: audio });
        document.querySelectorAll('[data-pref-audio]').forEach((b) => {
          b.classList.toggle('active', b.dataset.prefAudio === audio);
        });
      });
    });

    document.querySelectorAll('[data-pref-zoko-track]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const track = btn.dataset.prefZokoTrack;
        Storage.updatePrefs({ zokoTrack: track });
        state.watch.zokoTrack = track;
        document.querySelectorAll('[data-pref-zoko-track]').forEach((b) => {
          b.classList.toggle('active', b.dataset.prefZokoTrack === track);
        });
      });
    });

    $('prefAnikotoAudio').addEventListener('change', (event) => {
      const mode = Storage.normalizeAnikotoAudio(event.target.value);
      Storage.updatePrefs({ anikotoAudio: mode });
      event.target.value = mode;
    });

    $('prefServerSelect').addEventListener('change', (e) => {
      const server = e.target.value;
      Storage.updatePrefs({ preferredServer: server });
      openPrefsModal();
    });

    [
      ['prefAutoPlay', 'autoPlay'],
      ['prefAutoNext', 'autoNext'],
      ['prefAutoSkip', 'autoSkip'],
      ['prefReducedEffects', 'reducedEffects']
    ].forEach(([id, key]) => {
      $(id).addEventListener('change', (e) => {
        Storage.updatePrefs({ [key]: e.target.checked });
        if (key === 'reducedEffects') {
          applyPreferencesToBody();
          if (state.currentView === 'home') startHeroAutoAdvance();
        }
        if (state.currentView === 'watch') updateWatchControlsUI();
      });
    });

    $('prefClearHistoryBtn').addEventListener('click', () => {
      Storage.clearHistory();
      showToast('Watch history cleared');
      if (state.currentView === 'home') renderHomeRails();
      if (state.currentView === 'library') renderLibrary();
    });

    $('prefClearWatchlistBtn').addEventListener('click', () => {
      Storage.clearWatchlist();
      showToast('Watchlist cleared');
      if (state.currentView === 'home') renderHomeRails();
      if (state.currentView === 'library') renderLibrary();
    });

    // Global Keyboard Shortcuts: '/' to focus search, 'Escape' to close overlays
    global.addEventListener('keydown', (e) => {
      const active = document.activeElement;
      const isTyping = active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.tagName === 'SELECT');

      if (e.key === '/' && !isTyping) {
        e.preventDefault();
        openQuickSearch();
      } else if (e.key === 'Escape') {
        if (!$('prefsModal').classList.contains('hidden')) {
          closePrefsModal();
          return;
        }
        if (!$('navSearchDropdown').classList.contains('hidden') || $('navSearchWrap').classList.contains('expanded')) {
          $('navSearchInput').value = '';
          $('navSearchClear').classList.add('hidden');
          collapseQuickSearchIfEmpty();
          $('navSearchInput').blur();
          return;
        }
        if (!$('mobileNavDrawer').classList.contains('hidden')) {
          closeMobileNav();
          return;
        }
        if (!$('rangeDropdownMenu').classList.contains('hidden')) {
          closeWatchRangeMenu();
          return;
        }
        if (state.watch.focusMode) {
          toggleFocusMode(false);
        }
      }
    });
  }

  /* ================= Init & Public Compatibility Bridge ================= */
  function init() {
    applyPreferencesToBody();
    bindEvents();
    handleRouteChange();
  }

  // Expose makeUrls & playEpisode cleanly for regression verification & integration
  global.makeUrls = function (animeArg, epArg, optionsArg) {
    return Providers.makeUrls(animeArg || state.watch.anime, epArg ?? state.watch.currentEpisode, optionsArg || {
      audio: state.watch.audio,
      zokoTrack: state.watch.zokoTrack,
      autoPlay: Storage.getPrefs().autoPlay,
      autoSkip: Storage.getPrefs().autoSkip,
      autoNext: Storage.getPrefs().autoNext
    });
  };
  global.playEpisode = playEpisode;
  global.MadMaxApp = { state, navigate, playEpisode, stopWatchPlayback };

  document.addEventListener('DOMContentLoaded', init);
})(window);
