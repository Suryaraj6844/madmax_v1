(function (global) {
  'use strict';

  /**
   * Provider registry containing ZokoAnime (SUB/DUB), MegaPlay (SUB/DUB),
   * and MULTI AUDIO providers (Yenime, AnimeSalt).
   */
  const PROVIDERS = {
    zoko: {
      id: 'zoko',
      name: 'ZokoAnime',
      shortName: 'ZokoAnime',
      origin: 'https://zokoanime.video',
      supportedAudio: ['sub', 'dub'],
      multiAudio: false,
      supportsHsub: true,
      supports: {
        autoPlay: true,
        autoNext: true,
        autoSkip: true,
        telemetry: true,
        fullscreenBridge: true
      }
    },
    megaplay: {
      id: 'megaplay',
      name: 'MegaPlay',
      shortName: 'MegaPlay',
      origin: 'https://megaplay.buzz',
      supportedAudio: ['sub', 'dub'],
      multiAudio: false,
      supportsHsub: false,
      supports: {
        autoPlay: false,
        autoNext: true,
        autoSkip: false,
        telemetry: true,
        fullscreenBridge: false
      }
    },
    yenime: {
      id: 'yenime',
      name: 'Yenime',
      shortName: 'Yenime',
      origin: 'https://player.yenime.net',
      // Yenime manages audio tracks natively inside its embedded player UI.
      supportedAudio: ['sub', 'dub'],
      multiAudio: true,
      supportsHsub: false,
      supports: {
        autoPlay: false,
        autoNext: false,
        autoSkip: false,
        telemetry: false,
        fullscreenBridge: false
      }
    },
    animesalt: {
      id: 'animesalt',
      name: 'AnimeSalt',
      shortName: 'AnimeSalt',
      origin: 'https://ravok.buzz',
      // AnimeSalt / Ravok embeds native multi-audio controls; never append SUB/DUB params.
      supportedAudio: ['sub', 'dub'],
      multiAudio: true,
      asyncResolve: true,
      supportsHsub: false,
      supports: {
        autoPlay: false,
        autoNext: false,
        autoSkip: false,
        telemetry: false,
        fullscreenBridge: false
      }
    }
  };

  const SERVER_ORDER = ['zoko', 'megaplay', 'yenime', 'animesalt'];

  function supportsAudio(serverId, audio) {
    const provider = PROVIDERS[serverId];
    if (!provider) return false;
    if (provider.multiAudio) return true;
    return provider.supportedAudio.includes(audio);
  }

  function getServersForAudio(audio) {
    return SERVER_ORDER
      .filter((id) => !PROVIDERS[id].multiAudio && supportsAudio(id, audio))
      .map((id) => PROVIDERS[id]);
  }

  function getMultiAudioServers() {
    return SERVER_ORDER
      .filter((id) => PROVIDERS[id].multiAudio)
      .map((id) => PROVIDERS[id]);
  }

  /**
   * Background URL resolution for ZokoAnime, MegaPlay, and Yenime.
   * Note on ZokoAnime: live zokoanime.video serves AniList routes at /stream/ani/{id}/{ep}/{track}
   * (while /stream/anilist/... returns HTTP 404 despite docs prose), and accepts numeric
   * autoplay/asi/autonext (0|1) and tracks (sub|hsub|dub) per https://zokoanime.video/docs.
   */
  function makeUrls(anime, epNumber, options = {}) {
    if (!anime || !anime.id) return null;

    const aniId = Number(anime.id);
    const malId = anime.idMal ? Number(anime.idMal) : null;
    const epInput = epNumber === undefined || epNumber === null ? 1 : Number(epNumber);
    const ep = Number.isFinite(epInput) && epInput > 0 ? epInput : 1;

    const validAni = Number.isInteger(aniId) && aniId > 0;
    const validMal = Number.isInteger(malId) && malId > 0;
    const validEp = Number.isFinite(epInput) && epInput > 0;

    const rawLang = options.audio === 'dub' ? 'dub' : 'sub';
    const mpLang = options.audio === undefined || options.audio === null
      ? 'sub'
      : (options.audio === 'sub' || options.audio === 'dub' ? options.audio : null);

    const zokoTrack = rawLang === 'dub'
      ? 'dub'
      : (options.zokoTrack === 'hsub' ? 'hsub' : 'sub');

    const autoPlayFlag = options.autoPlay ? 1 : 0;
    const autoSkipFlag = options.autoSkip ? 1 : 0;
    const autoNextFlag = options.autoNext ? 1 : 0;

    // 1. ZokoAnime (documented numeric flags: autoplay, asi, autonext; tracks: sub|hsub|dub)
    const zokoQuery = `autoplay=${autoPlayFlag}&asi=${autoSkipFlag}&autonext=${autoNextFlag}&color=8b5cf6`;
    const aniUrl = `https://zokoanime.video/stream/ani/${anime.id}/${ep}/${zokoTrack}?${zokoQuery}`;
    const malUrl = anime.idMal
      ? `https://zokoanime.video/stream/mal/${anime.idMal}/${ep}/${zokoTrack}?${zokoQuery}`
      : null;

    // 2. MegaPlay (https://megaplay.buzz/stream/{ani|mal}/{id}/{episode}/{sub|dub})
    const megaplayAniUrl = validAni && validEp && mpLang
      ? `https://megaplay.buzz/stream/ani/${aniId}/${ep}/${mpLang}`
      : null;
    const megaplayMalUrl = validMal && validEp && mpLang
      ? `https://megaplay.buzz/stream/mal/${malId}/${ep}/${mpLang}`
      : null;

    // 3. Yenime (independent multi-audio player; preserve clean URL format with no audio params)
    const yenimeAniUrl = `https://player.yenime.net/anime/ani/${anime.id}/${ep}`;
    const yenimeMalUrl = anime.idMal
      ? `https://player.yenime.net/anime/mal/${anime.idMal}/${ep}`
      : null;

    return {
      aniUrl,
      malUrl,
      megaplayAniUrl,
      megaplayMalUrl,
      yenimeAniUrl,
      yenimeMalUrl
    };
  }

  function resolveServerUrl(urls, serverId, route, anime) {
    if (!urls) return { url: null, errorCode: 'MISSING_METADATA' };
    if (route === 'mal' && !anime?.idMal) {
      return { url: null, errorCode: 'MISSING_MAL_ID' };
    }
    const useMal = route === 'mal' && Boolean(anime?.idMal);

    switch (serverId) {
      case 'zoko':
        return { url: useMal ? urls.malUrl : urls.aniUrl, errorCode: null };
      case 'megaplay': {
        const url = useMal ? urls.megaplayMalUrl : urls.megaplayAniUrl;
        if (!url) return { url: null, errorCode: 'MISSING_METADATA' };
        return { url, errorCode: null };
      }
      case 'yenime':
        return { url: useMal ? urls.yenimeMalUrl : urls.yenimeAniUrl, errorCode: null };
      case 'animesalt':
        return { url: null, errorCode: 'ASYNC_RESOLVE_REQUIRED', async: true };
      default:
        return { url: null, errorCode: 'UNKNOWN_PROVIDER' };
    }
  }

  const ANIMESALT_CACHE_TTL_MS = 15 * 60 * 1000;
  const animeSaltResolveCache = new Map();

  /**
   * Independent asynchronous resolver for AnimeSalt via local /api/animesalt/resolve.
   * Uses the exact selected season AniList ID and local episode number without modifying
   * ZokoAnime, MegaPlay, or Yenime URL contracts.
   */
  async function resolveAnimeSalt(anime, epNumber, options = {}) {
    if (!anime || !anime.id) {
      return { ok: false, errorCode: 'MISSING_METADATA', error: 'Anime metadata is incomplete.' };
    }

    const aniId = Number(anime.id);
    const epInput = epNumber === undefined || epNumber === null ? 1 : Number(epNumber);
    if (!Number.isInteger(aniId) || aniId <= 0 || !Number.isInteger(epInput) || epInput <= 0) {
      return { ok: false, errorCode: 'INVALID_REQUEST', error: 'Invalid season ID or episode number.' };
    }

    if (global.location && global.location.protocol === 'file:') {
      return {
        ok: false,
        errorCode: 'BACKEND_UNAVAILABLE',
        error: 'Start MADMAX using ./start.sh (or python3 server.py) to use AnimeSalt resolution.'
      };
    }

    const format = String(anime.format || '').toUpperCase();
    const title = anime.title?.english || anime.title?.romaji || '';
    const romaji = anime.title?.romaji || '';
    const cacheKey = `${aniId}:${epInput}:${format}`;
    const cached = animeSaltResolveCache.get(cacheKey);
    if (cached && Date.now() - cached.at < ANIMESALT_CACHE_TTL_MS) {
      return { ...cached.value, cached: true };
    }

    const externalSignal = options.signal || null;
    if (externalSignal?.aborted) {
      return { ok: false, errorCode: 'ABORTED', aborted: true };
    }

    const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 12000;
    const ctrl = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      ctrl.abort();
    }, timeoutMs);

    const onExternalAbort = () => ctrl.abort();
    if (externalSignal) {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }

    const params = new URLSearchParams({
      anilistId: String(aniId),
      episode: String(epInput)
    });
    if (format) params.set('format', format);
    if (title) params.set('title', title);
    if (romaji && romaji !== title) params.set('romaji', romaji);

    try {
      const resp = await fetch(`/api/animesalt/resolve?${params.toString()}`, {
        method: 'GET',
        signal: ctrl.signal,
        headers: { Accept: 'application/json' }
      });

      if (externalSignal?.aborted) {
        return { ok: false, errorCode: 'ABORTED', aborted: true };
      }

      const contentType = resp.headers?.get?.('content-type') || '';
      if (!contentType.includes('application/json')) {
        return {
          ok: false,
          errorCode: 'BACKEND_UNAVAILABLE',
          error: 'AnimeSalt lookup service is not active on this server. Launch via ./start.sh.'
        };
      }

      const data = await resp.json().catch(() => null);
      if (!data || typeof data !== 'object') {
        return { ok: false, errorCode: 'PROVIDER_UPSTREAM_ERROR', error: 'Invalid response from AnimeSalt resolver.' };
      }

      if (!resp.ok || !data.success || !data.embedUrl) {
        return {
          ok: false,
          errorCode: data.errorCode || 'EMBED_NOT_FOUND',
          error: data.error || 'AnimeSalt embed is unavailable for this episode.'
        };
      }

      // Ensure resolved response strictly matches requested season & episode identity
      if (
        Number(data.mapping?.anilistId) !== aniId ||
        Number(data.mapping?.episode) !== epInput
      ) {
        return {
          ok: false,
          errorCode: 'MISMATCHED_IDENTITY',
          error: 'Resolved AnimeSalt metadata did not match the requested season and episode.'
        };
      }

      const out = {
        ok: true,
        url: data.embedUrl,
        embedOrigin: data.embedOrigin || PROVIDERS.animesalt.origin,
        mapping: data.mapping
      };
      animeSaltResolveCache.set(cacheKey, { at: Date.now(), value: out });
      return out;
    } catch (err) {
      if (externalSignal?.aborted || (!timedOut && err?.name === 'AbortError')) {
        return { ok: false, errorCode: 'ABORTED', aborted: true };
      }
      if (timedOut) {
        return { ok: false, errorCode: 'PROVIDER_TIMEOUT', error: 'AnimeSalt lookup timed out. Please retry or switch servers.' };
      }
      return { ok: false, errorCode: 'NETWORK_ERROR', error: 'Could not reach the AnimeSalt resolver.' };
    } finally {
      clearTimeout(timer);
      if (externalSignal) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
    }
  }

  function postZokoCommand(frame, payload) {
    if (!frame || !frame.contentWindow) return;
    try {
      frame.contentWindow.postMessage(
        { channel: 'zokoanime', ...payload },
        PROVIDERS.zoko.origin
      );
    } catch {
      // Ignore cross-origin post failures when frame has not mounted
    }
  }

  function parseProviderMessage(event, activeServer) {
    const provider = PROVIDERS[activeServer];
    if (!provider || event.origin !== provider.origin) return null;

    let data = event.data;
    if (activeServer === 'megaplay') {
      if (typeof data === 'string') {
        try {
          data = JSON.parse(data);
        } catch {
          return null;
        }
      }
      if (!data || typeof data !== 'object' || Array.isArray(data)) return null;

      if (data.type === 'watching-log') {
        return {
          provider: 'megaplay',
          type: 'watching-log',
          data
        };
      }

      if (data.channel === 'megacloud' || ['time', 'complete', 'error'].includes(data.event)) {
        const eventType = data.event || data.type;
        if (typeof eventType !== 'string') return null;
        return {
          provider: 'megaplay',
          type: eventType,
          data
        };
      }

      return null;
    }

    if (!data || typeof data !== 'object') return null;

    if (activeServer === 'zoko' && data.channel === 'zokoanime') {
      return {
        provider: 'zoko',
        type: data.type,
        data
      };
    }

    return null;
  }

  global.MadMaxProviders = {
    PROVIDERS,
    SERVER_ORDER,
    supportsAudio,
    getServersForAudio,
    getMultiAudioServers,
    makeUrls,
    resolveServerUrl,
    resolveAnimeSalt,
    postZokoCommand,
    parseProviderMessage
  };
})(window);
