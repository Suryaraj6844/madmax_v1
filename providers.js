(function (global) {
  'use strict';

  /**
   * Provider registry containing ZokoAnime and MegaPlay (SUB/DUB),
   * and MULTI AUDIO providers (Yenime, AnimeSalt, Anikoto).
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
    anikoto: {
      id: 'anikoto',
      name: 'Anikoto',
      shortName: 'Anikoto',
      origin: 'https://megaplay.buzz',
      supportedAudio: ['sub', 'dub'],
      multiAudio: true,
      supportsHsub: false,
      asyncResolve: true,
      supports: { autoNext: true, telemetry: true }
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
        autoNext: true,
        autoSkip: false,
        telemetry: true,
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

  const SERVER_ORDER = ['zoko', 'megaplay', 'yenime', 'animesalt', 'anikoto'];

  function supportsAudio(serverId, audio) {
    const provider = Object.hasOwn(PROVIDERS, serverId) ? PROVIDERS[serverId] : null;
    if (!provider) return false;
    // HSUB is a Zoko-specific SUB preference, not a global audio mode.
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

  // All provider paths share the same ID and episode validation. Explicit
  // fractional episodes remain supported only by adapters that advertise them.
  function positiveId(value) {
    if (!['number', 'string'].includes(typeof value) || String(value).trim() !== String(value) || !/^[1-9][0-9]{0,9}$/.test(String(value))) return null;
    const n = Number(value);
    return Number.isSafeInteger(n) ? n : null;
  }

  function requestIdentity(anime, episode, fractional = false) {
    const aniId = positiveId(anime?.id);
    const malId = positiveId(anime?.idMal);
    const pattern = fractional ? /^[0-9]{1,10}(?:\.[0-9]{1,16})?$/ : /^[1-9][0-9]{0,9}(?:\.0{1,16})?$/;
    if (!aniId || (anime.type && anime.type !== 'ANIME') || anime.status === 'NOT_YET_RELEASED' || !['number', 'string'].includes(typeof episode) || String(episode).trim() !== String(episode) || !pattern.test(String(episode))) return null;
    const ep = Number(episode);
    if (!Number.isFinite(ep) || ep <= 0 || ep > 9999999999 || (!fractional && !Number.isSafeInteger(ep))) return null;
    if (fractional) {
      const canonical = value => String(value).replace(/^0+(?=\d)/, '').replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
      if (canonical(episode) !== canonical(ep)) return null;
    }
    const total = anime.episodes === 0 || anime.episodes === '0' ? 0 : positiveId(anime.episodes);
    const next = positiveId(anime.nextAiringEpisode?.episode);
    const bounds = [total, next === null ? null : next - 1].filter(n => n !== null);
    if (bounds.some(n => ep > n)) return null;
    return { aniId, malId, ep };
  }

  /** Construct the existing documented adapter URL contracts. */
  function makeUrls(anime, epNumber, options = {}) {
    const request = requestIdentity(anime, epNumber);
    if (!request) return null;
    options = options || {};
    const { aniId, malId, ep } = request;
    const validMal = malId !== null;
    const audio = options.audio ?? 'sub';
    if (!['sub', 'dub'].includes(audio)) return null;

    const zokoTrack = audio === 'sub' && options.zokoTrack === 'hsub' ? 'hsub' : audio;

    const autoPlayFlag = options.autoPlay ? 1 : 0;
    const autoSkipFlag = options.autoSkip ? 1 : 0;
    const autoNextFlag = options.autoNext ? 1 : 0;

    // 1. ZokoAnime (documented numeric flags: autoplay, asi, autonext; tracks: sub|hsub|dub)
    const zokoQuery = `autoplay=${autoPlayFlag}&asi=${autoSkipFlag}&autonext=${autoNextFlag}&color=8b5cf6`;
    const aniUrl = `https://zokoanime.video/stream/ani/${aniId}/${ep}/${zokoTrack}?${zokoQuery}`;
    const malUrl = validMal
      ? `https://zokoanime.video/stream/mal/${malId}/${ep}/${zokoTrack}?${zokoQuery}`
      : null;

    // 2. MegaPlay (https://megaplay.buzz/stream/{ani|mal}/{id}/{episode}/{sub|dub})
    const megaplayAniUrl = `https://megaplay.buzz/stream/ani/${aniId}/${ep}/${audio}`;
    const megaplayMalUrl = validMal
      ? `https://megaplay.buzz/stream/mal/${malId}/${ep}/${audio}`
      : null;

    // Yenime accepts a starting preference and manages available tracks itself.
    const preference = audio === 'dub' ? '?dub=1' : '';
    const yenimeAniUrl = `https://player.yenime.net/anime/ani/${aniId}/${ep}${preference}`;
    const yenimeMalUrl = validMal
      ? `https://player.yenime.net/anime/mal/${malId}/${ep}${preference}`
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
    if (!Object.hasOwn(PROVIDERS, serverId)) return { url: null, errorCode: 'UNKNOWN_PROVIDER' };
    if (PROVIDERS[serverId].asyncResolve) return { url: null, errorCode: 'ASYNC_RESOLVE_REQUIRED', async: true };
    if (!['anilist', 'mal'].includes(route)) return { url: null, errorCode: 'INVALID_REQUEST' };
    if (!urls) return { url: null, errorCode: 'MISSING_METADATA' };
    const keys = { zoko: ['aniUrl', 'malUrl'], megaplay: ['megaplayAniUrl', 'megaplayMalUrl'], yenime: ['yenimeAniUrl', 'yenimeMalUrl'] };
    if (route === 'mal' && !positiveId(anime?.idMal)) return { url: null, errorCode: 'MISSING_MAL_ID' };
    const url = urls[keys[serverId][route === 'mal' ? 1 : 0]];
    const id = positiveId(route === 'mal' ? anime?.idMal : anime?.id);
    const path = `${serverId === 'yenime' ? 'anime' : 'stream'}/${route === 'mal' ? 'mal' : 'ani'}/${id}/`;
    const prefix = `${PROVIDERS[serverId].origin}/${path}`;
    const suffix = typeof url === 'string' && url.startsWith(prefix) ? url.slice(prefix.length) : '';
    const contract = serverId === 'zoko'
      ? /^[1-9][0-9]{0,9}\/(sub|hsub|dub)\?autoplay=[01]&asi=[01]&autonext=[01]&color=8b5cf6$/
      : serverId === 'megaplay'
        ? /^[1-9][0-9]{0,9}\/(sub|dub)$/
        : /^[1-9][0-9]{0,9}(?:\?dub=1)?$/;
    if (!id || suffix.trim() !== suffix || !contract.test(suffix)) {
      return { url: null, errorCode: route === 'mal' && !url ? 'MISSING_MAL_ID' : 'MISSING_METADATA' };
    }
    return { url, errorCode: null };
  }

  const failure = (errorCode, error) => ({ ok: false, errorCode, error });
  const aborted = () => ({ ok: false, errorCode: 'ABORTED', aborted: true });

  // Accept only the configured embed host and route; never trust a response's
  // claimed origin or an arbitrary URL from an upstream response.
  function saltEmbed(url) {
    return typeof url === 'string' && !/[\s\\\x00-\x1f\x7f]/.test(url) && /^https:\/\/ravok\.buzz\/video\/[A-Za-z0-9_-]+\/?(?:\?[^\s#]*)?$/.test(url);
  }
  function anikotoEmbed(url, audio) {
    return typeof url === 'string' && /^https:\/\/megaplay\.buzz\/stream\/s-2\/[0-9]+\/(sub|dub)$/.test(url) && url.endsWith('/' + audio);
  }

  const ANIMESALT_CACHE_TTL_MS = 15 * 60 * 1000;
  const animeSaltResolveCache = new Map();

  /**
   * Independent asynchronous resolver for AnimeSalt via local /api/animesalt/resolve.
   * Uses the exact selected season AniList ID and local episode number without modifying
   * ZokoAnime, MegaPlay, or Yenime URL contracts.
   */
  async function resolveAnimeSalt(anime, epNumber, options = {}) {
    options = options || {};
    const externalSignal = options.signal || null;
    if (externalSignal?.aborted) return aborted();
    const request = requestIdentity(anime, epNumber);
    if (!request) return failure('INVALID_REQUEST', 'Invalid season ID or episode number.');
    const { aniId, ep: epInput } = request;
    if (global.location?.protocol === 'file:') return failure('BACKEND_UNAVAILABLE', 'Start MADMAX using its Python server.');

    const safeText = (value, length) => typeof value === 'string' ? value.slice(0, length) : '';
    const format = safeText(anime.format, 24).toUpperCase();
    const title = safeText(anime.title?.english, 200) || safeText(anime.title?.romaji, 200);
    const romaji = safeText(anime.title?.romaji, 200);
    const year = positiveId(anime.startDate?.year);
    const cacheKey = JSON.stringify([aniId, epInput, format, title, romaji, year]);
    const cached = animeSaltResolveCache.get(cacheKey);
    if (cached && Date.now() - cached.at < ANIMESALT_CACHE_TTL_MS) {
      return { ...cached.value, cached: true };
    }

    const requestedTimeout = Number(options.timeoutMs);
    const timeoutMs = Number.isFinite(requestedTimeout) && requestedTimeout > 0 ? Math.min(requestedTimeout, 30000) : 12000;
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
    if (year) params.set('year', year);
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

      const contentType = resp.headers?.get?.('content-type')?.toLowerCase() || '';
      if (!contentType.includes('application/json')) {
        return {
          ok: false,
          errorCode: 'BACKEND_UNAVAILABLE',
          error: 'AnimeSalt lookup service is not active on this server. Launch via ./start.sh.'
        };
      }

      const data = await resp.json().catch(() => null);
      if (externalSignal?.aborted) return aborted();
      if (timedOut) return failure('PROVIDER_TIMEOUT', 'AnimeSalt lookup timed out.');
      if (!data || typeof data !== 'object' || Array.isArray(data)) {
        return { ok: false, errorCode: 'PROVIDER_UPSTREAM_ERROR', error: 'Invalid response from AnimeSalt resolver.' };
      }

      if (!resp.ok || data.success !== true || !data.embedUrl) {
        return {
          ok: false,
          errorCode: typeof data.errorCode === 'string' ? data.errorCode : 'PROVIDER_UPSTREAM_ERROR',
          error: typeof data.error === 'string' ? data.error : 'AnimeSalt embed is unavailable for this episode.'
        };
      }

      // Ensure resolved response strictly matches requested season & episode identity
      if (
        data.mapping?.anilistId !== aniId ||
        data.mapping?.episode !== epInput || !saltEmbed(data.embedUrl) ||
        (data.embedOrigin != null && data.embedOrigin !== PROVIDERS.animesalt.origin)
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
        embedOrigin: PROVIDERS.animesalt.origin,
        mapping: data.mapping
      };
      if (data.noStore === true) return out;
      if (animeSaltResolveCache.size >= 128) animeSaltResolveCache.delete(animeSaltResolveCache.keys().next().value);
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

  async function resolveAnikoto(anime, episode, options = {}) {
    const { audio = 'auto', signal } = options || {};
    if (signal?.aborted) return aborted();
    if (!['auto', 'sub', 'dub'].includes(audio)) return failure('UNAVAILABLE_AUDIO', 'Unsupported Anikoto audio selection.');
    const request = requestIdentity(anime, episode, true);
    if (!request) return failure('INVALID_REQUEST', 'Invalid season ID or episode number.');
    if (global.location?.protocol === 'file:') return failure('BACKEND_UNAVAILABLE', 'Start MADMAX using its Python server.');
    const { aniId, malId, ep } = request;
    // Do not discard a supplied but malformed MAL identity.
    if (anime.idMal != null && anime.idMal !== '' && malId === null) return failure('INVALID_REQUEST', 'Invalid MAL ID.');
    const params = new URLSearchParams({ anilistId: String(aniId), episode: String(ep), audio });
    if (malId !== null) params.set('malId', String(malId));
    const timeout = AbortSignal.timeout(12000);
    try {
      const response = await fetch(`/api/anikoto/resolve?${params}`, {
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        headers: { Accept: 'application/json' }
      });
      if (signal?.aborted) return aborted();
      if (timeout.aborted) return failure('PROVIDER_TIMEOUT', 'Anikoto lookup timed out.');
      if (!response.headers?.get?.('content-type')?.toLowerCase().includes('application/json')) {
        return failure('BACKEND_UNAVAILABLE', 'Start MADMAX with its Python server to use Anikoto.');
      }
      const result = await response.json().catch(() => null);
      if (signal?.aborted) return aborted();
      if (timeout.aborted) return failure('PROVIDER_TIMEOUT', 'Anikoto lookup timed out.');
      if (!result || typeof result !== 'object' || Array.isArray(result)) return failure('PROVIDER_UPSTREAM_ERROR', 'Invalid Anikoto response.');
      if (!response.ok || result.success !== true) return failure(typeof result.errorCode === 'string' ? result.errorCode : 'PROVIDER_UPSTREAM_ERROR', typeof result.error === 'string' ? result.error : 'Anikoto resolution failed.');
      const selected = result.mapping?.audio;
      if (result.mapping?.anilistId !== aniId || result.mapping?.episode !== ep || !['sub', 'dub'].includes(selected) ||
          (audio !== 'auto' && selected !== audio) || !anikotoEmbed(result.embedUrl, selected)) {
        return failure('MISMATCHED_IDENTITY', 'Anikoto returned a different season, episode or audio track.');
      }
      return { ok: true, url: result.embedUrl, audio: selected, mapping: result.mapping };
    } catch {
      if (signal?.aborted) return aborted();
      if (timeout.aborted) return failure('PROVIDER_TIMEOUT', 'Anikoto lookup timed out. Please retry or switch servers.');
      return failure('NETWORK_ERROR', 'Could not reach the Anikoto resolver.');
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
    const provider = Object.hasOwn(PROVIDERS, activeServer) ? PROVIDERS[activeServer] : null;
    if (!provider || !event || event.origin !== provider.origin) return null;

    let data = event.data;
    if (data === 'PLAYER_READY') data = { type: 'PLAYER_READY' };
    if (typeof data === 'string') {
      try {
        data = JSON.parse(data);
      } catch {
        return null;
      }
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null;

    let type;
    if (activeServer === 'megaplay' || activeServer === 'anikoto') {
      type = data.event || data.type;
      if (type === 'PLAYER_READY') type = 'ready';
      if (!['ready', 'time', 'watching-log', 'complete', 'error'].includes(type)) return null;
    } else if (activeServer === 'yenime' && data.type === 'PLAYER_EVENT') {
      const payload = data.data && typeof data.data === 'object' ? data.data : data;
      type = payload.event || data.event;
      if (!['play', 'pause', 'seek', 'timeupdate', 'ended', 'error'].includes(type)) return null;
      data = payload;
    } else if (activeServer === 'zoko' && data.channel === 'zokoanime') {
      type = data.type;
      if (!['ready', 'play', 'pause', 'seek', 'timeupdate', 'time', 'watching-log', 'ended', 'complete', 'error', 'skipped', 'fullscreen'].includes(type)) return null;
    } else {
      return null;
    }
    return { provider: activeServer, type, data };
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
    resolveAnikoto,
    postZokoCommand,
    parseProviderMessage
  };
})(window);
