const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync('providers.js', 'utf8');
const anime = { id: 154587, idMal: 52991, episodes: 12, type: 'ANIME' };
function setup(fetch = async () => { throw Error('Unexpected fetch'); }, location) {
  const env = { window: { location }, fetch, URLSearchParams, AbortController, AbortSignal, setTimeout, clearTimeout };
  vm.runInNewContext(source, env);
  return env.window.MadMaxProviders;
}
const salt = { success: true, embedUrl: 'https://ravok.buzz/video/fixture', embedOrigin: 'https://ravok.buzz', mapping: { anilistId: anime.id, episode: 2 } };
const anikoto = { success: true, embedUrl: 'https://megaplay.buzz/stream/s-2/55/sub', mapping: { anilistId: anime.id, episode: 2, audio: 'sub' } };

test('all five adapters reject malformed request identities before any I/O', async () => {
  let calls = 0;
  const p = setup(async () => { calls++; throw Error('Unexpected fetch'); });
  const invalid = [true, false, [], [1], {}, '1\n', '1e2', ' 1', 0, -1, null, Infinity, 10000000000];
  for (const id of invalid) {
    const input = { ...anime, id };
    assert.equal(p.makeUrls(input, 1), null);
    assert.equal((await p.resolveAnimeSalt(input, 1)).errorCode, 'INVALID_REQUEST');
    assert.equal((await p.resolveAnikoto(input, 1)).errorCode, 'INVALID_REQUEST');
  }
  for (const ep of [...invalid, 13]) {
    assert.equal(p.makeUrls(anime, ep), null);
    assert.equal((await p.resolveAnimeSalt(anime, ep)).errorCode, 'INVALID_REQUEST');
    assert.equal((await p.resolveAnikoto(anime, ep)).errorCode, 'INVALID_REQUEST');
  }
  for (const input of [{ ...anime, type: 'MANGA' }, { ...anime, status: 'NOT_YET_RELEASED' }, { ...anime, episodes: 0 }, { ...anime, nextAiringEpisode: { episode: 1 } }]) {
    assert.equal(p.makeUrls(input, 1), null);
    assert.equal((await p.resolveAnimeSalt(input, 1)).errorCode, 'INVALID_REQUEST');
    assert.equal((await p.resolveAnikoto(input, 1)).errorCode, 'INVALID_REQUEST');
  }
  assert.equal(calls, 0);
});

test('direct routes never substitute an ID, provider, track or arbitrary destination', () => {
  const p = setup();
  const urls = p.makeUrls(anime, 2, {audio:'dub', zokoTrack:'hsub'});
  for (const [provider, ani, mal] of [['zoko','aniUrl','malUrl'], ['megaplay','megaplayAniUrl','megaplayMalUrl'], ['yenime','yenimeAniUrl','yenimeMalUrl']]) {
    assert.equal(p.resolveServerUrl(urls, provider, 'anilist', anime).url, urls[ani]);
    assert.equal(p.resolveServerUrl(urls, provider, 'mal', anime).url, urls[mal]);
    assert.equal(p.resolveServerUrl(urls, provider, 'unexpected', anime).errorCode, 'INVALID_REQUEST');
    assert.equal(p.resolveServerUrl(urls, provider, 'mal', {...anime,idMal:null}).errorCode, 'MISSING_MAL_ID');
    for (const url of ['https://example.invalid/anything', urls[ani].replace('/ani/', '/mal/'), urls[ani].replace('/154587/', '/154588/'), urls[ani]+'\n', urls[ani].replace('/2', '/0')]) {
      assert.equal(p.resolveServerUrl({...urls,[ani]:url}, provider, 'anilist', anime).url, null, url);
    }
  }
  for (const provider of ['constructor', '__proto__', 'toString', 'unknown']) {
    assert.equal(p.supportsAudio(provider, 'sub'), false);
    assert.equal(p.resolveServerUrl(urls, provider, 'anilist', anime).errorCode, 'UNKNOWN_PROVIDER');
  }
  for (const provider of p.SERVER_ORDER) {
    assert.equal(p.supportsAudio(provider, 'hi'), false);
    assert.equal(p.supportsAudio(provider, 'hsub'), false);
  }
  assert.match(p.makeUrls(anime, 1, {zokoTrack:'hsub'}).aniUrl, /\/hsub\?/);
  assert.match(urls.aniUrl, /\/dub\?/);
});

test('both known episode ceilings apply to every adapter', async () => {
  const p = setup();
  const released = {...anime, episodes: 3, nextAiringEpisode:{episode:20}};
  assert.equal(p.makeUrls(released, 4), null);
  assert.equal((await p.resolveAnimeSalt(released,4)).errorCode, 'INVALID_REQUEST');
  assert.equal((await p.resolveAnikoto(released,4)).errorCode, 'INVALID_REQUEST');
});

test('async adapters reject forged host, identity, route and origin', async () => {
  for (const url of ['https://example.invalid/video/fixture','https://ravok.buzz.example.invalid/video/fixture','https://ravok.buzz@evil.invalid/video/fixture','https://ravok.buzz:444/video/fixture','javascript:alert(1)','https://ravok.buzz/video/../secret','https://ravok.buzz/video/fixture\n']) {
    const p = setup(async () => Response.json({...salt,embedUrl:url}));
    assert.equal((await p.resolveAnimeSalt(anime,2)).errorCode,'MISMATCHED_IDENTITY',url);
  }
  for (const url of ['https://evil.invalid/sub','https://megaplay.buzz/stream/s-2/55/dub','https://megaplay.buzz.example.invalid/stream/s-2/55/sub','https://megaplay.buzz/stream/ani/55/2/sub']) {
    const p = setup(async () => Response.json({...anikoto,embedUrl:url}));
    assert.equal((await p.resolveAnikoto(anime,2)).errorCode,'MISMATCHED_IDENTITY',url);
  }
  for (const fixture of [{...salt,embedOrigin:'https://evil.invalid'},{...salt,mapping:{...salt.mapping,episode:true}},{...salt,mapping:{...salt.mapping,anilistId:'154587'}}]) {
    const p = setup(async()=>Response.json(fixture));
    assert.equal((await p.resolveAnimeSalt(anime,2)).errorCode,'MISMATCHED_IDENTITY');
  }
  assert.equal((await setup(async()=>Response.json(salt)).resolveAnimeSalt(anime,2)).ok,true);
  assert.equal((await setup(async()=>Response.json(anikoto)).resolveAnikoto(anime,'2.0')).ok,true);
});

test('cache hits and late JSON responses respect cancellation', async () => {
  let calls = 0;
  const p = setup(async()=>{calls++; return Response.json(salt);});
  assert.equal((await p.resolveAnimeSalt(anime,2)).ok,true);
  assert.equal((await p.resolveAnimeSalt(anime,2)).cached,true);
  const controller = new AbortController(); controller.abort();
  assert.equal((await p.resolveAnimeSalt(anime,2,{signal:controller.signal})).errorCode,'ABORTED');
  assert.equal((await p.resolveAnikoto(anime,2,{signal:controller.signal})).errorCode,'ABORTED');
  assert.equal(calls,1);
  for (const [method,fixture] of [['resolveAnimeSalt',salt],['resolveAnikoto',anikoto]]) {
    const c = new AbortController();
    const p2 = setup(async()=>({ok:true,headers:new Headers({'content-type':'application/json'}),json:async()=>{c.abort();return fixture;}}));
    assert.equal((await p2[method](anime,2,{signal:c.signal})).errorCode,'ABORTED');
  }
});

test('timeout remains a timeout even if fetch ignores abort', async () => {
  const p = setup(async()=>{await new Promise(r=>setTimeout(r,20)); return Response.json(salt);});
  assert.equal((await p.resolveAnimeSalt(anime,2,{timeoutMs:1})).errorCode,'PROVIDER_TIMEOUT');
});

test('malformed backend responses never become successful resolutions', async () => {
  for (const [method,fixture] of [['resolveAnimeSalt',salt],['resolveAnikoto',anikoto]]) {
    for (const body of [null, [], {...fixture,success:'true'}, {...fixture,success:false,ok:true}]) {
      const result = await setup(async()=>Response.json(body))[method](anime,2);
      assert.equal(result.ok,false);
    }
    const invalid = await setup(async()=>new Response('{',{headers:{'Content-Type':'application/json'}}))[method](anime,2);
    assert.equal(invalid.errorCode,'PROVIDER_UPSTREAM_ERROR');
    const file = await setup(undefined,{protocol:'file:'})[method](anime,2);
    assert.equal(file.errorCode,'BACKEND_UNAVAILABLE');
  }
});

test('Anikoto preserves explicit audio and exact fractional episode metadata', async () => {
  let called = 0;
  const p = setup(async (url)=>{
    called++;
    const params = new URL(url,'https://local.invalid').searchParams;
    assert.equal(params.get('episode'),'1.5');
    assert.equal(params.get('audio'),'sub');
    assert.equal(params.get('malId'),String(anime.idMal));
    return Response.json({...anikoto,mapping:{...anikoto.mapping,episode:1.5}});
  });
  assert.equal((await p.resolveAnikoto(anime,'1.50',{audio:'sub'})).ok,true);
  for (const idMal of [false,0,'0',[],{}]) assert.equal((await p.resolveAnikoto({...anime,idMal},1.5)).errorCode,'INVALID_REQUEST');
  assert.equal((await p.resolveAnikoto(anime,'1.0000000000000001')).errorCode,'INVALID_REQUEST');
  assert.equal(called,1);
});

test('provider messages must have a recognized origin and event contract', () => {
  const p = setup();
  const origin = p.PROVIDERS.zoko.origin;
  for (const data of [null, [], 'invalid', {channel:'zokoanime',type:'arbitrary'}, {type:'ready'}]) assert.equal(p.parseProviderMessage({origin,data},'zoko'),null);
  assert.equal(p.parseProviderMessage({origin,data:{channel:'zokoanime',type:'skipped'}},'zoko').type,'skipped');
  assert.equal(p.parseProviderMessage(null,'zoko'),null);
  assert.equal(p.parseProviderMessage({origin,data:{}},'__proto__'),null);
});

test('AnimeSalt honors noStore when explicit iframe authorization changes', async () => {
  let calls = 0;
  const p = setup(async () => ++calls === 1 ? Response.json({...salt, noStore: true}) :
    Response.json({success: false, errorCode: 'EMBED_NOT_AUTHORIZED'}, {status: 404}));
  assert.equal((await p.resolveAnimeSalt(anime, 2)).ok, true);
  assert.equal((await p.resolveAnimeSalt(anime, 2)).errorCode, 'EMBED_NOT_AUTHORIZED');
  assert.equal(calls, 2);
});
