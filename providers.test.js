const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const context = { window: {} };
for (const file of ['api.js', 'providers.js']) {
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), context);
}
const { MadMaxProviders: providers, MadMaxAPI: api } = context.window;

test('Anikoto saved audio accepts only auto, sub and dub', () => {
  const values = new Map();
  const localStorage = {
    getItem: key => values.get(key),
    setItem: (key, value) => values.set(key, value)
  };
  const env = { window: { localStorage } };
  vm.runInNewContext(fs.readFileSync('storage.js', 'utf8'), env);
  const storage = env.window.MadMaxStorage;
  const key = 'madmax_v2_prefs';
  assert.equal(storage.getPrefs().anikotoAudio, 'auto');
  for (const value of ['sub', 'dub', 'auto', 'DUB', 'hsub', 'hi', '', null, true, ['dub']]) {
    const expected = ['auto', 'sub', 'dub'].includes(value) ? value : 'auto';
    localStorage.setItem(key, JSON.stringify({ preferredAudio: 'dub', anikotoAudio: value }));
    assert.equal(storage.getPrefs().anikotoAudio, expected);
    assert.equal(JSON.parse(localStorage.getItem(key)).anikotoAudio, expected);
    assert.equal(storage.getPrefs().preferredAudio, 'dub');
    assert.equal(storage.updatePrefs({ anikotoAudio: value }).anikotoAudio, expected);
  }
});

test('Anikoto rejects a mismatched episode, explicit track or player URL', async () => {
  const mapping = { anilistId: 154587, episode: 2, audio: 'sub' };
  const fixture = { success: true, embedUrl: 'https://megaplay.buzz/stream/s-2/55/sub', mapping };
  const env = { window: {}, URLSearchParams, AbortSignal, fetch: async () => Response.json(fixture) };
  vm.runInNewContext(fs.readFileSync('providers.js', 'utf8'), env);
  const resolve = env.window.MadMaxProviders.resolveAnikoto;
  const anime = { id: 154587 };
  assert.equal((await resolve(anime, 1)).errorCode, 'MISMATCHED_IDENTITY');
  assert.equal((await resolve(anime, 2, { audio: 'dub' })).errorCode, 'MISMATCHED_IDENTITY');
  assert.equal((await resolve(anime, 2, { audio: 'hi' })).errorCode, 'UNAVAILABLE_AUDIO');
  assert.equal((await resolve(anime, 2)).audio, 'sub');
  mapping.audio = 'dub';
  assert.equal((await resolve(anime, 2)).errorCode, 'MISMATCHED_IDENTITY');
});

test('episode boundaries and explicit streaming episode numbers', () => {
  const anime = { id: 154587, episodes: 28 };
  for (const ep of [0, -1, 1.5, 29, NaN, null, Infinity, 'bad']) {
    assert.equal(providers.makeUrls(anime, ep), null);
  }
  assert.equal(providers.makeUrls({ ...anime, nextAiringEpisode: { episode: 5 } }, 5), null);
  const episodes = api.parseActualEpisodes({
    streamingEpisodes: [{ title: 'Episode 13' }, { title: 'Episode 13.5' }]
  });
  assert.deepEqual(Array.from(episodes, ep => ep.number), [13, 13.5]);
});

test('AniList and MAL routes keep the selected episode and audio', () => {
  const entries = [
    [154587, 52991], [7785, 7785], [112151, 40456], [129874, 49926],
    [142329, 47778], [180894, 59787], [214260, 61619], [127720, 45576],
    [171018, 57334], [158871, 53876], [170068, 56885], [99147, 35760]
  ];
  for (const [id, idMal] of entries) {
    const anime = { id, idMal, episodes: 1 };
    for (const audio of ['sub', 'dub']) {
      const urls = providers.makeUrls(anime, 1, { audio });
      for (const server of ['zoko', 'megaplay', 'yenime']) {
        for (const route of ['anilist', 'mal']) {
          const url = new URL(providers.resolveServerUrl(urls, server, route, anime).url);
          const key = route === 'mal' ? 'mal/' + idMal : 'ani/' + id;
          if (server === 'yenime') {
            assert.equal(url.pathname, '/anime/' + key + '/1');
            assert.equal(url.search, audio === 'dub' ? '?dub=1' : '');
          } else {
            assert.equal(url.pathname, '/stream/' + key + '/1/' + audio);
          }
        }
      }
    }
    assert.match(providers.makeUrls(anime, 1, { zokoTrack: 'hsub' }).aniUrl, /\/hsub\?/);
    assert.match(providers.makeUrls(anime, 1, { audio: 'dub', zokoTrack: 'hsub' }).aniUrl, /\/dub\?/);
  }
});

test('origin and message contracts', () => {
  for (const server of ['megaplay', 'anikoto']) {
    const origin = providers.PROVIDERS[server].origin;
    for (const data of [{ event: 'PLAYER_READY' }, { type: 'PLAYER_READY' }, 'PLAYER_READY']) {
      assert.equal(providers.parseProviderMessage({ origin, data }, server).type, 'ready');
    }
    assert.equal(providers.parseProviderMessage({ origin, data: '{"event":"error"}' }, server).type, 'error');
    assert.equal(providers.parseProviderMessage({ origin: origin + '.invalid', data: { event: 'complete' } }, server), null);
  }
  assert.equal(providers.parseProviderMessage({ origin: providers.PROVIDERS.yenime.origin, data: { event: 'ended' } }, 'yenime'), null);
});

// Run the actual app in an isolated Chromium profile with deterministic HTTP 200
// error documents in place of third-party frames and a local AniList fixture.
function browserFixtures() {
  const media = { id: 154587, idMal: 52991, title: { english: 'Frieren' }, format: 'TV', episodes: 28, status: 'FINISHED' };
  const subOnly = { ...media, id: 207674, idMal: 63468, title: { english: 'SUB-only fixture' }, episodes: 12 };
  const reply = data => Response.json(data);
  const nativeTimers = window.setTimeout;
  window.setTimeout = (fn, delay, ...args) => nativeTimers(fn, delay === 7000 ? 200 : delay, ...args);
  window.fetch = async (url, options) => {
    if (url.startsWith('https://graphql.anilist.co')) {
      const query = JSON.parse(options.body);
      if (!query.query.includes('type: ANIME')) throw Error('Expected anime-only query');
      const selected = query.variables?.id === subOnly.id ? subOnly : media;
      return reply({ data: { Media: selected, Page: { media: [media, media, media] } } });
    }
    if (url.startsWith('/api/animesalt/')) {
      if (new URL(url, location.href).searchParams.get('episode') === '4') {
        return reply({ success: true, embedUrl: 'https://ravok.buzz/video/sample',
          mapping: { anilistId: media.id, episode: 4 } });
      }
      window.saltSignal = options.signal;
      return new Promise(resolve => { window.finishSalt = () => resolve(reply({ success: false })); });
    }
    if (url.startsWith('/api/anikoto/')) {
      const params = new URL(url, location.href).searchParams;
      window.playerTrack = params.get('audio');
      const episode = Number(params.get('episode'));
      const anilistId = Number(params.get('anilistId'));
      const available = anilistId === subOnly.id || episode === 8 ? ['sub'] : ['dub', 'sub'];
      const audio = window.playerTrack === 'auto' ? available[0] : window.playerTrack;
      if (window.delayNextAudio) {
        window.delayNextAudio = false;
        window.delayedSignal = options.signal;
        // Deliberately complete after cancellation to exercise the stale-result guard.
        await new Promise(resolve => { window.releaseAudio = resolve; });
      }
      if (!available.includes(audio)) return reply({ success: false, errorCode: 'EMBED_NOT_FOUND' });
      return reply({ success: true, embedUrl: 'https://megaplay.buzz/stream/s-2/55/' + audio,
        mapping: { anilistId, episode, audio } });
    }
    throw Error('Unexpected fetch ' + url);
  };
  const frameSrc = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'src');
  Object.defineProperty(HTMLIFrameElement.prototype, 'src', {
    ...frameSrc,
    set(url) {
      this.dataset.target = url;
      frameSrc.set.call(this, url === 'about:blank' ? url : '/error-page');
    }
  });
}

async function browserChecks() {
  const check = (condition, message) => { if (!condition) throw Error(message); };
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const until = async (predicate, label) => {
    for (let i = 0; i < 200; i++) {
      if (predicate()) return;
      await sleep(25);
    }
    throw Error(label);
  };
  const el = id => document.getElementById(id);
  const watch = MadMaxApp.state.watch;
  const session = () => watch.activeSession;
  const source = () => el('playerFrame').contentWindow;
  const send = (data, from = source(), origin = session().expectedOrigin) =>
    window.dispatchEvent(new MessageEvent('message', { data, source: from, origin }));
  await until(() => session()?.route === 'mal', 'silent Zoko document did not recover');
  check(el('playerFrame').dataset.target.includes('/mal/52991/1/dub'), 'Zoko DUB fallback');
  await sleep(400);
  check(session().phase === 'unverified', 'silent fallback must stay unverified');
  check(!MadMaxStorage.getAnimeHistory(154587).watchedEpisode, 'unverified playback recorded');
  const rows = id => Array.from(el(id).querySelectorAll('button'), b => b.textContent);
  check(rows('multiServerButtons').join() === 'Yenime,AnimeSalt,Anikoto', 'multi-audio buttons');
  for (const row of ['subServerButtons', 'dubServerButtons']) {
    check(rows(row).join() === 'ZokoAnime,MegaPlay', 'audio-specific buttons');
  }
  await playEpisode(2, 'anilist', 'zoko');
  send({ channel: 'zokoanime', type: 'error' });
  check(session().route === 'mal', 'Zoko player error');
  send({ channel: 'zokoanime', type: 'ready' });
  await sleep(250);
  check(session().phase === 'ready', 'Zoko readiness');
  await playEpisode(2, 'anilist', 'megaplay');
  await until(() => session()?.route === 'mal', 'silent MegaPlay document did not recover');
  await playEpisode(2, 'anilist', 'megaplay');
  const stale = source();
  send({ event: 'PLAYER_READY' });
  check(session().phase === 'ready', 'handshake');
  send({ event: 'complete' });
  send({ event: 'time', time: [10], duration: 100 });
  send({ event: 'time', time: true, duration: 100 });
  check(!session().endedHandled && !session().started, 'isolated completion and malformed time ignored');
  check(!MadMaxStorage.getWatchedEpisodes(154587).has(2), 'unverified episode not marked complete');
  send({ event: 'error' });
  check(session().route === 'mal', 'empty error fallback');
  send({ event: 'complete' }, stale);
  send({ event: 'complete' }, source(), 'https://invalid.example');
  check(!session().endedHandled, 'stale or forged event');
  send({ event: 'error' });
  check(session().phase === 'failed', 'bounded retries');
  await playEpisode(3, 'anilist', 'megaplay');
  send({ event: 'time', time: 55, duration: 100 });
  send({ event: 'error' });
  check(session().route === 'anilist' && session().phase === 'failed', 'retry after playback');
  check(MadMaxStorage.getAnimeHistory(154587).progressSeconds === 55, 'saved progress');
  await playEpisode(4, 'anilist', 'animesalt');
  await until(() => session()?.phase === 'unverified', 'external player load status');
  await sleep(300);
  check(session().phase === 'unverified' && session().route === 'anilist', 'silent external player');
  await playEpisode(4, 'anilist', 'yenime');
  send({ type: 'PLAYER_EVENT', data: { event: 'error' } });
  check(session().route === 'mal' && el('playerFrame').dataset.target.endsWith('/4?dub=1'), 'Yenime alternate');
  const yen = (event, currentTime) => send({ type: 'PLAYER_EVENT', data: { event, currentTime, duration: 100 } });
  yen('play', 0);
  yen('timeupdate', 18);
  yen('pause', 18);
  yen('seek', 22);
  check(watch.serverStatuses.yenime_multi === 'ready', 'paused multi status');
  check(MadMaxStorage.getAnimeHistory(154587).progressSeconds === 22, 'Yenime seek');
  yen('ended', 100);
  yen('ended', 100);
  check(MadMaxStorage.getWatchedEpisodes(154587).has(4), 'completion');
  await until(() => session()?.episode === 5, 'auto-next');
  check(location.hash === '#/watch/154587/5', 'episode route');
  el('prevEpBtn').click();
  check(session().episode === 4, 'previous episode');
  el('nextEpBtn').click();
  check(session().episode === 5, 'next episode');
  const pending = playEpisode(6, 'anilist', 'animesalt');
  await playEpisode(7, 'anilist', 'anikoto');
  check(window.saltSignal.aborted && window.playerTrack === 'auto', 'cancellation and auto mode');
  check(el('playerFrame').dataset.target.endsWith('/55/dub'), 'native DUB player preferred');
  window.finishSalt();
  await pending;
  send({ event: 'time', time: 10, duration: 100 });
  check(session().episode === 7 && watch.serverStatuses.anikoto_multi === 'playing', 'stale resolver');
  check(MadMaxStorage.getAnimeHistory(154587).progressSeconds === 10, 'Anikoto progress');
  send({ event: 'complete' });
  send({ event: 'complete' });
  check(MadMaxStorage.getWatchedEpisodes(154587).has(7), 'Anikoto completion');
  await until(() => session()?.episode === 8 && session().frame, 'Anikoto auto-next');
  check(watch.server === 'anikoto' && location.hash === '#/watch/154587/8', 'Anikoto auto-next route');
  check(session().audio === 'sub' && watch.audio === 'sub' && el('audioSubBtn').classList.contains('active'),
    'automatic SUB selection reflected in watch controls');
  check(MadMaxStorage.getAnimeHistory(154587).audio === 'sub', 'resolved SUB saved to history');
  await playEpisode(9, 'anilist', 'anikoto');
  check(window.playerTrack === 'auto' && session().audio === 'dub', 'automatic choice stays episode-specific');
  el('audioSubBtn').click();
  await until(() => session()?.frame && session().audio === 'sub', 'explicit SUB player switch');
  check(window.playerTrack === 'sub' && el('playerFrame').dataset.target.endsWith('/55/sub'), 'explicit SUB');
  el('audioDubBtn').click();
  await until(() => session()?.frame && session().audio === 'dub', 'explicit DUB player switch');
  await playEpisode(8, 'anilist', 'anikoto');
  check(window.playerTrack === 'dub' && session().phase === 'unavailable', 'explicit DUB unavailable');
  check(el('playerFrame').src === 'about:blank' && watch.audio === 'dub', 'no silent SUB player');
  await playEpisode(29, 'anilist', 'zoko');
  check(!session() && el('playerFrame').src === 'about:blank', 'unreleased episode');
  check((await MadMaxAPI.quickSearchAnime('Frieren'))[0].id === 154587, 'search fixture');
  location.hash = '#/watch/154587/0';
  await sleep(100);
  check(!session(), 'invalid route coerced to episode 1');
}

async function anikotoChecks() {
  const watch = MadMaxApp.state.watch;
  const el = id => document.getElementById(id);
  const click = id => el(id).click();
  const check = (condition, message) => { if (!condition) throw Error(message); };
  const tick = () => new Promise(resolve => setTimeout(resolve, 20));
  const until = async (predicate, label) => {
    for (let i = 0; i < 250; i++) {
      if (predicate()) return;
      await tick();
    }
    throw Error(label);
  };
  const history = () => MadMaxStorage.getAnimeHistory(watch.anime.id);
  const active = audio => watch.activeSession?.frame === el('playerFrame') &&
    watch.activeSession.audio === audio && watch.audio === audio &&
    el(audio === 'sub' ? 'audioSubBtn' : 'audioDubBtn').classList.contains('active') &&
    el('playerFrame').dataset.target.endsWith('/' + audio) && history().audio === audio;
  const automatic = () => watch.anikotoAudio === 'auto' && el('audioAutoBtn').getAttribute('aria-pressed') === 'true';
  const navigate = async (id, query = '') => {
    const previous = watch.activeSession;
    location.hash = '#/watch/' + id + '/1?server=anikoto' + query;
    await until(() => watch.activeSession !== previous && watch.activeSession?.animeId === id &&
      watch.activeSession.frame, 'loading ' + id + query);
  };
  const chooseServer = (row, name) => Array.from(el(row).querySelectorAll('button'))
    .find(button => button.textContent === name).click();

  await until(() => active('dub') && automatic(), 'initial AUTO player');
  check(!el('audioAutoBtn').classList.contains('hidden'), 'AUTO accessible on Anikoto');
  click('audioSubBtn');
  await until(() => active('sub') && !automatic(), 'explicit SUB');
  chooseServer('dubServerButtons', 'MegaPlay');
  check(el('audioAutoBtn').classList.contains('hidden'), 'AUTO hidden on other servers');
  chooseServer('multiServerButtons', 'Anikoto');
  await until(() => active('sub') && window.playerTrack === 'sub', 'title choice survives provider switch');
  click('audioAutoBtn');
  await until(() => automatic() && active('dub'), 'return to AUTO');
  click('audioDubBtn');
  check(watch.anikotoAudio === 'dub' && MadMaxStorage.getPrefs().anikotoAudio === 'auto', 'DUB stays local');

  await navigate(207674);
  check(active('sub') && automatic() && window.playerTrack === 'auto', 'unrelated SUB-only title');
  const frame = el('playerFrame');
  const session = watch.activeSession;
  window.dispatchEvent(new MessageEvent('message', {
    source: frame.contentWindow, origin: session.expectedOrigin, data: { event: 'time', time: 42, duration: 100 }
  }));
  check(session.phase === 'playing' && history().progressSeconds === 42, 'SUB playback fixture');
  const saved = JSON.stringify(history());
  window.delayNextAudio = true;
  click('audioDubBtn');
  check(active('sub') && frame === el('playerFrame') && automatic(), 'pending DUB preserves player');
  window.releaseAudio();
  await until(() => !watch.resolveController, 'unavailable DUB response');
  check(watch.activeSession === session && frame === el('playerFrame') && active('sub') && automatic(),
    'failed switch preserves the SUB session');
  check(!el('audioDubBtn').classList.contains('active') && JSON.stringify(history()) === saved,
    'failed switch preserves active pills and history');
  check(/DUB.*unavailable/i.test(el('serverNoticeBanner').textContent), 'accurate unavailable message');

  await navigate(154587, '&audio=sub');
  check(active('sub') && !automatic(), 'strict URL choice');
  const original = el('playerFrame');
  window.delayNextAudio = true;
  click('audioDubBtn');
  click('audioSubBtn');
  check(window.delayedSignal.aborted, 'pending audio cancelled on reselection');
  window.releaseAudio();
  await tick();
  check(el('playerFrame') === original && active('sub'), 'late DUB ignored after reselection');
  window.delayNextAudio = true;
  click('audioDubBtn');
  chooseServer('subServerButtons', 'MegaPlay');
  const other = el('playerFrame');
  window.releaseAudio();
  await tick();
  check(window.delayedSignal.aborted && watch.server === 'megaplay' && el('playerFrame') === other,
    'late Anikoto result ignored after provider switch');

  el('prefAnikotoAudio').value = 'dub';
  el('prefAnikotoAudio').dispatchEvent(new Event('change'));
  document.querySelector('[data-pref-audio="sub"]').click();
  check(MadMaxStorage.getPrefs().anikotoAudio === 'dub', 'independent persistent Anikoto preference');
  await navigate(207674, '&audio=hsub');
  check(active('sub') && automatic(), 'invalid URL overrides even a saved DUB default with AUTO');
  await navigate(154587);
  check(active('dub') && window.playerTrack === 'dub' && !automatic(), 'deliberate DUB preference');
  await navigate(207674, '&audio=');
  check(active('sub') && automatic(), 'empty URL selection normalizes to AUTO');
}

const delay = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

function signalBrowser(browser, signal) {
  if (!browser.pid) return;
  try {
    // Chromium helpers inherit the dedicated process group created below, so
    // a negative PID shuts down this browser only, never other browsers.
    if (process.platform === 'win32') browser.kill(signal);
    else process.kill(-browser.pid, signal);
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
  }
}

function waitForExit(browser, milliseconds) {
  if (!browser.pid || browser.exitCode !== null || browser.signalCode !== null) {
    return Promise.resolve();
  }
  return new Promise(resolve => {
    const done = () => {
      clearTimeout(timer);
      browser.removeListener('exit', done);
      resolve();
    };
    const timer = setTimeout(done, milliseconds);
    browser.once('exit', done);
  });
}

async function waitForProcessGroup(pid, milliseconds) {
  if (!pid || process.platform === 'win32') return;
  const deadline = Date.now() + milliseconds;
  while (Date.now() < deadline) {
    try {
      process.kill(-pid, 0);
    } catch (error) {
      if (error.code === 'ESRCH') return;
      throw error;
    }
    await delay(50);
  }
}

async function stopBrowser(browser) {
  if (!browser || !browser.pid) return;
  signalBrowser(browser, 'SIGTERM');
  await waitForExit(browser, 3000);
  // Kill the whole group even if the parent exited first, then wait until no
  // renderer or helper still has the profile directory open.
  signalBrowser(browser, 'SIGKILL');
  await waitForProcessGroup(browser.pid, 3000);
}

async function removeProfile(directory) {
  const retryable = new Set(['ENOTEMPTY', 'EBUSY', 'EPERM', 'EMFILE', 'ENFILE']);
  for (let attempt = 0; ; attempt += 1) {
    try {
      fs.rmSync(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      return;
    } catch (error) {
      if (attempt >= 20 || !retryable.has(error.code)) throw error;
      await delay(100);
    }
  }
}

async function runBrowser(t, checks, route) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'madmax-test-'));
  const html = fs.readFileSync('index.html', 'utf8').replace('</head>', `<script>
    const report = window.fetch.bind(window);
    (${browserFixtures})();
    addEventListener('DOMContentLoaded', () => (${checks})().then(
      () => report('/result', { method: 'POST', body: 'passed' }),
      error => report('/result', { method: 'POST', body: error.stack })
    ));
    </script></head>`);
  let finish;
  const result = new Promise(resolve => { finish = resolve; });
  const server = http.createServer((req, res) => {
    if (req.url === '/result') {
      let message = '';
      req.on('data', chunk => { message += chunk; });
      req.on('end', () => {
        res.end('ok');
        finish(message);
      });
      return;
    }
    const file = req.url.slice(1);
    if (/^(api|app|series|providers|storage)\.js$|^style\.css$/.test(file)) {
      res.setHeader('Content-Type', file.endsWith('js') ? 'text/javascript' : 'text/css');
      // Keep the fixture offline, including the production Google Fonts import.
      res.end(fs.readFileSync(file, 'utf8').replace(/^@import .*?;$/m, ''));
    } else {
      res.setHeader('Content-Type', 'text/html');
      res.end(file === '' ? html : 'Unavailable');
    }
  }).listen(0, '127.0.0.1');
  t.after(async () => {
    clearTimeout(timeout);
    await stopBrowser(browser);
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
    await removeProfile(profile);
  });
  await new Promise(resolve => server.once('listening', resolve));
  const browser = spawn(process.env.CHROME_BIN || 'brave', [
    '--headless', '--disable-gpu', '--disable-background-networking', '--user-data-dir=' + profile,
    '--window-size=390,850', '--disable-background-timer-throttling', '--disable-renderer-backgrounding',
    'http://127.0.0.1:' + server.address().port + route
  ], { stdio: 'ignore', detached: process.platform !== 'win32' });
  browser.on('error', error => finish(error.message));
  const timeout = setTimeout(() => finish('Browser test timed out'), 30000);
  assert.equal(await result, 'passed');
}

test('watch UI, fallback, navigation, search, history and cancellation in Chromium', async t => {
  await runBrowser(t, browserChecks, '/#/watch/154587/1?server=zoko&audio=dub');
});

test('Anikoto AUTO, scoped audio, safe switching and stale results in Chromium', async t => {
  await runBrowser(t, anikotoChecks, '/#/watch/154587/1?server=anikoto');
});
