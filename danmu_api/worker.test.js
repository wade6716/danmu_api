// 加载 .env 文件
import dotenv from 'dotenv';
dotenv.config();

import test from 'node:test';
import assert from 'node:assert';
import { handleRequest } from './worker.js';
import { extractTitleSeasonEpisode, getBangumi, getComment, getCommentByUrl, matchAnime, matchSeason, searchAnime, buildSearchAnimeUrl } from "./apis/dandan-api.js";
import { handleFavoriteRefresh } from './apis/favorite-api.js';
import { handleClearCache } from './apis/system-api.js';
import { getRedisCaches, getRedisKey, pingRedis, setRedisKey, setRedisKeyWithExpiry, updateRedisCaches } from "./utils/redis-util.js";
import { getLocalRedisKey, setLocalRedisKey, setLocalRedisKeyWithExpiry } from "./utils/local-redis-util.js";
import { getImdbepisodes } from "./utils/imdb-util.js";
import { clearTmdbSeriesMetaCache, getTMDBChineseTitle, getTmdbJpDetail, searchTmdbTitles } from "./utils/tmdb-util.js";
import { filterBySeasonKeepingMixedTypes, normalizePlatformName } from "./utils/common-util.js";
import { classifyEpisodeType, detectShortOutlierEpisodes, normalizeCanonicalPlatform, parseDurationToSeconds } from "./utils/episode-meta-util.js";
import { estimateCrossSourceOffset, isDurationCompatible, MERGE_DELIMITER } from "./utils/merge-util.js";
import { getDoubanDetail, getDoubanInfoByImdbId, searchDoubanTitles } from "./utils/douban-util.js";
import AIClient from './utils/ai-util.js';
import RenrenSource from "./sources/renren.js";
import HanjutvSource from "./sources/hanjutv.js";
import BahamutSource from "./sources/bahamut.js";
import TencentSource from "./sources/tencent.js";
import IqiyiSource from "./sources/iqiyi.js";
import MangoSource from "./sources/mango.js";
import BilibiliSource from "./sources/bilibili.js";
import YoukuSource from "./sources/youku.js";
import MiguSource from "./sources/migu.js";
import SohuSource from "./sources/sohu.js";
import LeshiSource from "./sources/leshi.js";
import XiguaSource from "./sources/xigua.js";
import MaiduiduiSource from "./sources/maiduidui.js";
import AiyifanSource from "./sources/aiyifan.js";
import HongguoSource, { parseHongguoPlayerUrl } from "./sources/hongguo.js";
import AnimekoSource from "./sources/animeko.js";
import OtherSource from "./sources/other.js";
import { NodeHandler } from "./configs/handlers/node-handler.js";
import { VercelHandler } from "./configs/handlers/vercel-handler.js";
import { NetlifyHandler } from "./configs/handlers/netlify-handler.js";
import { CloudflareHandler } from "./configs/handlers/cloudflare-handler.js";
import { EdgeoneHandler } from "./configs/handlers/edgeone-handler.js";
import { HuggingfaceHandler } from "./configs/handlers/huggingface-handler.js";
import { HandlerFactory } from "./configs/handlers/handler-factory.js";
import { Globals } from "./configs/globals.js";
import { addAnime, addEpisode, getSearchCache, hasSeasonSpecificPreference, isSearchCacheValid, setSearchCache } from "./utils/cache-util.js";
import { addFavorite, listFavorites, loadFavorites, removeFavorite, resolveFavoriteForKeyword, saveFavorites } from './utils/favorite-util.js';
import { candidateMatchesMappingQualifiers, candidateMatchesMappingTitle, parseAutoMatchMappingRules, resolveAutoMatchMapping } from './utils/auto-match-mapping-util.js';
import { HTML_TEMPLATE } from './ui/template.js';
import { apitestJsContent } from './ui/js/apitest.js';
import { systemSettingsJsContent } from './ui/js/systemsettings.js';
import { previewJsContent } from './ui/js/preview.js';
import { convertToAsciiSum } from "./utils/codec-util.js";
import { convertToDanmakuJson, handleDanmusLike } from "./utils/danmu-util.js";
import { Segment, SegmentListResponse } from "./models/dandan-model.js"
import { initBangumiData, searchBangumiData, clearBangumiDataCache } from "./utils/bangumi-data-util.js";

// Mock Request class for testing
class MockRequest {
  constructor(url, options = {}) {
    this.url = url;
    this.method = options.method || 'GET';
    this.headers = new Map(Object.entries(options.headers || {}));
    this.json = options.body ? async () => options.body : undefined;  // 模拟 POST 请求的 body
  }
}

// Helper to parse JSON response
async function parseResponse(response) {
  const text = await response.text();
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function mockJsonResponse(data, url) {
  return {
    ok: true,
    status: 200,
    url,
    headers: new Headers({ 'content-type': 'application/json' }),
    text: async () => JSON.stringify(data),
  };
}

async function withMockFetch(mockFetch, run) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = mockFetch;
  try {
    return await run();
  } finally {
    if (originalFetch === undefined) delete globalThis.fetch;
    else globalThis.fetch = originalFetch;
  }
}

function createSearchResult(anime) {
  return {
    animeId: anime.animeId,
    bangumiId: anime.bangumiId,
    animeTitle: anime.animeTitle,
    type: anime.type,
    typeDescription: anime.typeDescription,
    imageUrl: anime.imageUrl,
    startDate: anime.startDate,
    episodeCount: anime.episodeCount,
    rating: anime.rating,
    isFavorited: anime.isFavorited,
    source: anime.source
  };
}

function resetSearchState() {
  Globals.init({});
  Globals.animes = [];
  Globals.episodeIds = [];
  Globals.episodeNum = 10001;
  Globals.searchCache = new Map();
  Globals.commentCache = new Map();
  Globals.requestHistory = new Map();
  Globals.envs.rateLimitMaxRequests = 0;
  delete Globals.requestAnimeDetailsMap;
}

function resetFavoriteState(env = {}) {
  Globals.init(env);
  Globals.animes = [];
  Globals.episodeIds = [];
  Globals.episodeNum = 10001;
  Globals.searchCache = new Map();
  Globals.commentCache = new Map();
  Globals.favoriteCache = new Map();
  Globals.requestHistory = new Map();
  Globals.localCacheValid = false;
  Globals.localCacheInitialized = false;
}

function createFavoriteAnime(title = '收藏测试', episodeCount = 2, id = 910001) {
  return {
    animeId: id,
    bangumiId: String(id),
    animeTitle: title,
    type: 'tvseries',
    typeDescription: 'TV',
    imageUrl: 'https://example.com/favorite.jpg',
    startDate: '2026-01-01T00:00:00.000Z',
    episodeCount,
    rating: 0,
    isFavorited: true,
    source: 'tencent',
    links: Array.from({ length: episodeCount }, (_, index) => ({
      id: id * 10 + index + 1,
      url: `https://v.qq.com/x/cover/favorite/ep${index + 1}.html`,
      title: `【qq】 第${index + 1}集`
    }))
  };
}

function favoriteSearchResult(anime) {
  const { links, ...result } = anime;
  return result;
}

const urlPrefix = "http://localhost:9321";
const token = "87654321";

test('worker.js API endpoints', async (t) => {
  const renrenSource = new RenrenSource();
  const hanjutvSource = new HanjutvSource();
  const bahamutSource = new BahamutSource();
  const tencentSource = new TencentSource();
  const iqiyiSource = new IqiyiSource();
  const mangoSource = new MangoSource();
  const bilibiliSource = new BilibiliSource();
  const youkuSource = new YoukuSource();
  const miguSource = new MiguSource();
  const sohuSource = new SohuSource();
  const leshiSource = new LeshiSource();
  const xiguaSource = new XiguaSource();
  const maiduiduiSource = new MaiduiduiSource();
  const aiyifanSource = new AiyifanSource();
  const hongguoSource = new HongguoSource();
  const animekoSource = new AnimekoSource();
  const otherSource = new OtherSource();

  await t.test('GET / should return welcome message', async () => {
    const req = new MockRequest(urlPrefix, { method: 'GET' });
    const res = await handleRequest(req);
    const body = await parseResponse(res);

    assert.equal(res.status, 200);
  });

  await t.test('HandlerFactory should support Hugging Face Spaces', async () => {
    const handler = await HandlerFactory.getHandler('huggingface');

    assert(handler instanceof HuggingfaceHandler);
    assert(HandlerFactory.getSupportedPlatforms().includes('huggingface'));
  });

  await t.test('HuggingfaceHandler should call Space variables and restart APIs', async () => {
    const env = {
      DEPLOY_PLATFROM_ACCOUNT: 'hf-user',
      DEPLOY_PLATFROM_PROJECT: 'hf-space',
      DEPLOY_PLATFROM_TOKEN: 'hf-token'
    };
    Globals.init(env);
    const globals = Globals.getConfig();
    const handler = new HuggingfaceHandler();

    await withMockFetch(async (url, options) => {
      if (url === 'https://huggingface.co/api/spaces/hf-user/hf-space/variables' && options.method === 'POST') {
        assert.equal(options.headers.Authorization, 'Bearer hf-token');
        assert.deepEqual(JSON.parse(options.body), { key: 'DANMU_LIMIT', value: '1' });
        return mockJsonResponse({}, url);
      }
      if (url === 'https://huggingface.co/api/spaces/hf-user/hf-space/variables' && options.method === 'DELETE') {
        assert.equal(options.headers.Authorization, 'Bearer hf-token');
        assert.deepEqual(JSON.parse(options.body), { key: 'DANMU_LIMIT' });
        return mockJsonResponse({}, url);
      }
      if (url === 'https://huggingface.co/api/spaces/hf-user/hf-space/restart' && options.method === 'POST') {
        assert.equal(options.headers.Authorization, 'Bearer hf-token');
        return mockJsonResponse({}, url);
      }
      throw new Error(`Unexpected request: ${options.method} ${url}`);
    }, async () => {
      assert.equal(await handler.setEnv('DANMU_LIMIT', 1), true);
      assert.equal(globals.env.DANMU_LIMIT, 1);
      assert.equal(await handler.delEnv('DANMU_LIMIT'), true);
      assert.equal(await handler.deploy(), true);
    });
  });

  await t.test('BilibiliSource should resolve b23.tv short links from redirect location', async () => {
    Globals.init({});
    const source = new BilibiliSource();
    const shortUrl = 'https://b23.tv/BV1GJ411x7h7';
    const targetUrl = 'https://www.bilibili.com/video/BV1GJ411x7h7';
    let seenRedirectMode;

    await withMockFetch(async (url, options) => {
      assert.equal(url, shortUrl);
      seenRedirectMode = options.redirect;
      return {
        ok: false,
        status: 302,
        url: shortUrl,
        headers: new Headers({ location: targetUrl }),
        text: async () => '',
      };
    }, async () => {
      const resolvedUrl = await source.resolveB23Link(shortUrl);
      assert.equal(resolvedUrl, targetUrl);
    });

    assert.equal(seenRedirectMode, 'manual');
  });

  await t.test('buildSearchAnimeUrl should preserve special characters in keyword', async () => {
    const searchUrl = buildSearchAnimeUrl(`${urlPrefix}/api/v2/match`, 'Love & Death', 1, 2);

    assert.equal(searchUrl.pathname, '/api/v2/search/anime');
    assert.equal(searchUrl.searchParams.get('keyword'), 'Love & Death');
    assert.equal(searchUrl.searchParams.get('season'), '1');
    assert.equal(searchUrl.searchParams.get('episode'), '2');
    assert.equal(searchUrl.searchParams.has(' Death'), false);
  });

  await t.test('buildSearchAnimeUrl should derive /search/anime from /search/episodes requests', async () => {
    const searchUrl = buildSearchAnimeUrl(`${urlPrefix}/api/v2/search/episodes?anime=Love%20%26%20Death&episode=2`, 'Love & Death');

    assert.equal(searchUrl.pathname, '/api/v2/search/anime');
    assert.equal(searchUrl.searchParams.get('keyword'), 'Love & Death');
    assert.equal(searchUrl.searchParams.has('season'), false);
    assert.equal(searchUrl.searchParams.has('episode'), false);
  });

  // 测试标题解析
  await t.test('PARSE TitleSeasonEpisode', async () => {
    let title, season, episode;
    ({title, season, episode} = await extractTitleSeasonEpisode("生万物 S02E08"));
    assert(title === "生万物" && season == 2 && episode == 8, `Expected title === "生万物" && season == 2 && episode == 8, but got ${title} ${season} ${episode}`);

    ({title, season, episode} = await extractTitleSeasonEpisode("无忧渡.S02E08.2160p.WEB-DL.H265.DDP.5.1"));
    assert(title === "无忧渡" && season == 2 && episode == 8, `Expected title === "无忧渡" && season == 2 && episode == 8, but got ${title} ${season} ${episode}`);

    // ({title, season, episode} = await extractTitleSeasonEpisode("Blood.River.S02E08"));
    // assert(title === "暗河传" && season == 2 && episode == 8, `Expected title === "暗河传" && season == 2 && episode == 8, but got ${title} ${season} ${episode}`);

    ({title, season, episode} = await extractTitleSeasonEpisode("爱情公寓.ipartment.2009.S02E08.H.265.25fps.mkv"));
    assert(title === "爱情公寓" && season == 2 && episode == 8, `Expected title === "爱情公寓" && season == 2 && episode == 8, but got ${title} ${season} ${episode}`);

    ({title, season, episode} = await extractTitleSeasonEpisode("亲爱的X S02E08"));
    assert(title === "亲爱的X" && season == 2 && episode == 8, `Expected title === "亲爱的X" && season == 2 && episode == 8, but got ${title} ${season} ${episode}`);

    ({title, season, episode} = await extractTitleSeasonEpisode("宇宙Marry Me? S02E08"));
    assert(title === "宇宙Marry Me?" && season == 2 && episode == 8, `Expected title === "宇宙Marry Me?" && season == 2 && episode == 8, but got ${title} ${season} ${episode}`);
  });

  await t.test('auto match mapping table', async t => {
    await t.test('falls back when Unicode property escapes are unavailable', async () => {
      const NativeRegExp = globalThis.RegExp;
      globalThis.RegExp = function (pattern, flags) {
        if (String(pattern).includes('\\p{')) throw new SyntaxError('Unicode property escapes are unavailable');
        return new NativeRegExp(pattern, flags);
      };

      try {
        const compat = await import('./utils/auto-match-mapping-util.js?unicode-properties=unavailable');
        const { rules, warnings } = compat.parseAutoMatchMappingRules('進撃の巨人 S01E01->ＳＰＹ×ＦＡＭＩＬＹ S01E03');

        assert.deepEqual(warnings, []);
        assert.equal(compat.resolveAutoMatchMapping(rules, { title: '進撃の 巨人！', season: 1, episode: 2 }).targetEpisode, 4);
        assert.equal(compat.candidateMatchesMappingTitle({ animeTitle: 'SPY FAMILY' }, rules[0]), true);
      } finally {
        globalThis.RegExp = NativeRegExp;
      }
    });

    await t.test('parses and resolves open, bounded, qualified, and platform rules', () => {
      const { rules, warnings } = parseAutoMatchMappingRules([
        '永生 S05E02->永生 S01E58',
        '永生 S05E02~03->永生 S01E58~59',
        '海贼王 S2E1->航海王(1999)【动漫】 S1E62',
        '航海王 S1E1->航海王 S1E1 @qiyi'
      ].join(';'), Globals.envs.allowedPlatforms);

      assert.deepEqual(warnings, []);
      assert.equal(rules.length, 4);
      assert.equal(resolveAutoMatchMapping(rules, { title: '永生', season: 5, episode: 2 }).bounded, true);
      assert.equal(resolveAutoMatchMapping(rules, { title: '永生', season: 5, episode: 3 }).targetEpisode, 59);
      assert.equal(resolveAutoMatchMapping(rules, { title: '永生', season: 5, episode: 4 }).targetEpisode, 60);
      assert.equal(resolveAutoMatchMapping(rules, { title: '永生', season: 6, episode: 1 }), null);

      const qualified = rules[2];
      assert.equal(qualified.targetTitle, '航海王');
      assert.equal(qualified.targetYear, 1999);
      assert.equal(qualified.targetType, '动漫');
      assert.equal(rules[3].targetPlatform, 'qiyi');
      assert.equal(candidateMatchesMappingQualifiers({
        animeTitle: '航海王(1999)【动漫】from tencent',
        typeDescription: '动漫',
        startDate: '1999-10-20T00:00:00.000Z'
      }, qualified), true);
      assert.equal(candidateMatchesMappingQualifiers({
        animeTitle: '航海王(2000)【动漫】from tencent',
        typeDescription: '动漫',
        startDate: '2000-01-01T00:00:00.000Z'
      }, qualified), false);
      assert.equal(candidateMatchesMappingTitle({ animeTitle: '航海王 第二季(1999)【动漫】from tencent' }, qualified), true);
      assert.equal(candidateMatchesMappingTitle({ animeTitle: '海贼王(1999)【动漫】from tencent' }, qualified), false);

      const boundedOnly = parseAutoMatchMappingRules('永生 S05E02~03->永生 S01E58~59').rules;
      assert.equal(resolveAutoMatchMapping(boundedOnly, { title: '永生', season: 5, episode: 3 }).targetEpisode, 59);
      assert.equal(resolveAutoMatchMapping(boundedOnly, { title: '永生', season: 5, episode: 4 }), null);

      const narutoRule = parseAutoMatchMappingRules('火影忍者 S01E57->火影忍者 疾风传(2007)【日番】 S01E59').rules[0];
      assert.equal(resolveAutoMatchMapping([narutoRule], { title: '火影忍者', season: 1, episode: 57 }).targetEpisode, 59);
      assert.equal(resolveAutoMatchMapping([narutoRule], { title: '火影忍者', season: 1, episode: 58 }).targetEpisode, 60);
      assert.equal(candidateMatchesMappingQualifiers({
        animeTitle: '火影忍者疾风传(2007)【动漫】from 360',
        typeDescription: '动漫',
        startDate: '2007-02-15T00:00:00.000Z'
      }, narutoRule), true);
    });

    await t.test('rejects invalid ranges and keeps declaration order for equal specificity', () => {
      const parsed = parseAutoMatchMappingRules([
        '测试 S01E02~04->测试 S01E10~11',
        '测试 S01E02~03->测试 S01E20~21',
        '测试 S01E02~03->测试 S01E30~31'
      ].join(';'));
      assert.equal(parsed.warnings.length, 1);
      assert.equal(parsed.rules.length, 2);
      assert.equal(resolveAutoMatchMapping(parsed.rules, { title: '测试', season: 1, episode: 2 }).targetEpisode, 20);
    });

    await t.test('uses the latest open-rule transition for repeated source title and season', () => {
      const parsed = parseAutoMatchMappingRules([
        '一念永恒 S01E53->一念永恒 S02E01',
        '一念永恒 S01E107->一念永恒 S03E01',
        '一念永恒 S01E166->一念永恒 完结季 S01E01'
      ].join(';'));

      assert.equal(resolveAutoMatchMapping(parsed.rules, { title: '一念永恒', season: 1, episode: 52 }), null);
      assert.equal(resolveAutoMatchMapping(parsed.rules, { title: '一念永恒', season: 1, episode: 53 }).targetSeason, 2);
      assert.equal(resolveAutoMatchMapping(parsed.rules, { title: '一念永恒', season: 1, episode: 106 }).targetEpisode, 54);
      assert.equal(resolveAutoMatchMapping(parsed.rules, { title: '一念永恒', season: 1, episode: 107 }).targetSeason, 3);
      assert.equal(resolveAutoMatchMapping(parsed.rules, { title: '一念永恒', season: 1, episode: 165 }).targetEpisode, 59);
      assert.equal(resolveAutoMatchMapping(parsed.rules, { title: '一念永恒', season: 1, episode: 166 }).targetTitle, '一念永恒 完结季');
    });

    await t.test('maps match input, honors qualifiers and manual season preference, then falls back to original', async () => {
      const originalSearch = TencentSource.prototype.search;
      const originalHandleAnimes = TencentSource.prototype.handleAnimes;
      const originalGetComments = TencentSource.prototype.getComments;
      const originalAiAsk = AIClient.prototype.ask;
      const originalOrder = Globals.envs.sourceOrderArr;
      const originalAiValid = Globals.aiValid;
      let searchKeywords = [];
      let aiMatchInput = null;
      let scenario = 'open';

      TencentSource.prototype.search = async keyword => {
        searchKeywords.push(keyword);
        return [{ keyword }];
      };
      TencentSource.prototype.handleAnimes = async (_source, title, results, details) => {
        const add = anime => {
          results.push(anime);
          details.set(String(anime.animeId), anime);
        };
        if (scenario === 'fallback' && title === '缺失目标') return;
        if (scenario === 'qualified' && title === '航海王') {
          add(createFavoriteAnime('无关动漫(1999)【动漫】from tencent', 70, 930000));
          add(createFavoriteAnime('航海王(2000)【动漫】from tencent', 70, 930001));
          add(createFavoriteAnime('航海王(1999)【动漫】from tencent', 70, 930002));
          return;
        }
        if (scenario === 'platform') {
          const qqAnime = createFavoriteAnime(title, 2, 930004);
          const qiyiAnime = createFavoriteAnime(title, 2, 930005);
          qiyiAnime.source = 'iqiyi';
          qiyiAnime.links.forEach(link => { link.title = link.title.replace('【qq】', '【qiyi】'); });
          add(qqAnime);
          add(qiyiAnime);
          return;
        }
        if (scenario === 'naruto') {
          if (title === '火影忍者 疾风传') {
            add(createFavoriteAnime('火影忍者疾风传(2007)【动漫】from 360', 70, 930006));
          } else {
            add(createFavoriteAnime('火影忍者(2002)【动漫】from 360', 70, 930007));
          }
          return;
        }
        add(createFavoriteAnime(title, 70, 930003));
      };
      TencentSource.prototype.getComments = async () => [{ p: '1,1,16777215,test', m: 'mapping-test' }];
      Globals.envs.sourceOrderArr = ['tencent'];

      const runMatch = async (env, fileName, useAi = false) => {
        resetFavoriteState(env);
        Globals.envs.sourceOrderArr = ['tencent'];
        Globals.aiValid = useAi;
        const request = new Request('http://localhost/api/v2/match', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ fileName })
        });
        return parseResponse(await matchAnime(new URL(request.url), request, '127.0.0.1'));
      };

      try {
        searchKeywords = [];
        scenario = 'open';
        let body = await runMatch({ AUTO_MATCH_MAPPING_TABLE: '永生 S05E02->永生 S01E58' }, '永生 S05E03');
        assert.equal(body.matches[0].episodeId, 9300030 + 59);
        assert.deepEqual(searchKeywords, ['永生']);
        await getComment(`/api/v2/comment/${body.matches[0].episodeId}`, 'json', false, '127.0.0.1');
        assert.equal(hasSeasonSpecificPreference('永生', 5), false);
        await getComment(`/api/v2/comment/${9300030 + 60}`, 'json', false, '127.0.0.1');
        assert.equal(hasSeasonSpecificPreference('永生', 5), true);
        assert.match(Globals.lastSelectMap.get('永生').offsets['5'], /^3:/);

        body = await runMatch({ AUTO_MATCH_MAPPING_TABLE: '永生 S05E02->永生 S01E58' }, '永生 S06E01');
        assert.equal(body.matches[0].episodeId, 9300030 + 1);
        await getComment(`/api/v2/comment/${body.matches[0].episodeId}`, 'json', false, '127.0.0.1');
        assert.equal(hasSeasonSpecificPreference('永生', 6), false);

        resetFavoriteState({ AUTO_MATCH_MAPPING_TABLE: '永生 S05E02->永生 S01E58' });
        Globals.envs.sourceOrderArr = ['tencent'];
        Globals.lastSelectMap.set('永生', {
          animeIds: [930003],
          preferBySeason: { default: 930003 },
          sourceBySeason: { default: 'tencent' }
        });
        const defaultPreferenceRequest = new Request('http://localhost/api/v2/match', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ fileName: '永生 S05E03' })
        });
        body = await parseResponse(await matchAnime(new URL(defaultPreferenceRequest.url), defaultPreferenceRequest, '127.0.0.1'));
        assert.equal(body.matches[0].episodeId, 9300030 + 59);

        AIClient.prototype.ask = async prompt => {
          aiMatchInput = JSON.parse(prompt);
          return JSON.stringify({ animeIndex: 0 });
        };
        body = await runMatch({ AUTO_MATCH_MAPPING_TABLE: '永生 S05E02->永生 S01E58' }, '永生 S05E03', true);
        assert.equal(body.matches[0].episodeId, 9300030 + 59);
        assert.deepEqual(
          { title: aiMatchInput.title, season: aiMatchInput.season, episode: aiMatchInput.episode },
          { title: '永生', season: 1, episode: 59 }
        );
        AIClient.prototype.ask = originalAiAsk;
        Globals.aiValid = false;

        scenario = 'qualified';
        body = await runMatch({ AUTO_MATCH_MAPPING_TABLE: '海贼王 S02E01->航海王(1999)【动漫】 S01E62' }, '海贼王 S02E01');
        assert.equal(body.matches[0].animeId, 930002);
        assert.equal(body.matches[0].episodeId, 9300020 + 62);

        body = await runMatch({ AUTO_MATCH_MAPPING_TABLE: '海贼王 S02E01->航海王(1998)【动漫】 S01E62' }, '海贼王 S02E01');
        assert.equal(body.matches[0].animeId, 930001);

        scenario = 'platform';
        body = await runMatch({ AUTO_MATCH_MAPPING_TABLE: '航海王 S01E01->航海王 S01E01 @qiyi' }, '航海王 S01E01 @qq');
        assert.equal(body.matches[0].animeId, 930005);

        scenario = 'naruto';
        resetFavoriteState({ AUTO_MATCH_MAPPING_TABLE: '火影忍者 S01E57->火影忍者 疾风传(2007)【日番】 S01E59' });
        Globals.envs.sourceOrderArr = ['tencent'];
        Globals.lastSelectMap.set('火影忍者', {
          animeIds: [930007],
          preferBySeason: { 1: 930007 },
          sourceBySeason: { 1: '360' },
          offsets: { 1: '58:【youku】 第58集' }
        });
        assert.equal(hasSeasonSpecificPreference('火影忍者', 1), false);
        const narutoRequest = new Request('http://localhost/api/v2/match', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ fileName: '火影忍者 S01E58' })
        });
        body = await parseResponse(await matchAnime(new URL(narutoRequest.url), narutoRequest, '127.0.0.1'));
        assert.equal(body.matches[0].animeId, 930006);
        assert.equal(body.matches[0].episodeId, 9300060 + 60);

        scenario = 'open';
        resetFavoriteState({ AUTO_MATCH_MAPPING_TABLE: '永生 S05E02->永生 S01E58' });
        Globals.envs.sourceOrderArr = ['tencent'];
        Globals.lastSelectMap.set('永生', {
          animeIds: [930003],
          preferBySeason: { 5: 930003 },
          sourceBySeason: { 5: 'tencent' },
          offsets: { 5: '2:【qq】 第10集' },
          explicitBySeason: { 5: true }
        });
        assert.equal(hasSeasonSpecificPreference('永生', 5), true);
        const manualRequest = new Request('http://localhost/api/v2/match', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ fileName: '永生 S05E03' })
        });
        body = await parseResponse(await matchAnime(new URL(manualRequest.url), manualRequest, '127.0.0.1'));
        assert.equal(body.matches[0].episodeId, 9300030 + 11);
        assert.equal(Globals.lastSelectMap.get('永生').explicitBySeason['5'], true);

        resetFavoriteState({
          AUTO_MATCH_MAPPING_TABLE: '永生 S05E02->永生 S01E58',
          REMEMBER_LAST_SELECT: 'false'
        });
        Globals.envs.sourceOrderArr = ['tencent'];
        Globals.lastSelectMap.set('永生', {
          animeIds: [930003],
          preferBySeason: { 5: 930003 },
          sourceBySeason: { 5: 'tencent' },
          offsets: { 5: '2:【qq】 第10集' },
          explicitBySeason: { 5: true }
        });
        const disabledPreferenceRequest = new Request('http://localhost/api/v2/match', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ fileName: '永生 S05E03' })
        });
        body = await parseResponse(await matchAnime(new URL(disabledPreferenceRequest.url), disabledPreferenceRequest, '127.0.0.1'));
        assert.equal(body.matches[0].episodeId, 9300030 + 59);

        searchKeywords = [];
        scenario = 'fallback';
        body = await runMatch({ AUTO_MATCH_MAPPING_TABLE: '原始剧 S01E01->缺失目标 S01E01' }, '原始剧 S01E01');
        assert.equal(body.matches[0].animeTitle, '原始剧');
        assert.deepEqual(searchKeywords, ['缺失目标', '原始剧']);
      } finally {
        TencentSource.prototype.search = originalSearch;
        TencentSource.prototype.handleAnimes = originalHandleAnimes;
        TencentSource.prototype.getComments = originalGetComments;
        AIClient.prototype.ask = originalAiAsk;
        Globals.envs.sourceOrderArr = originalOrder;
        Globals.aiValid = originalAiValid;
      }
    });
  });

  await t.test('danmu text conversion should run after normalization and before filtering and grouping', () => {
    const baseEnv = {
      BLOCKED_WORDS: '',
      GROUP_MINUTE: '0',
      DANMU_LIMIT: '0',
      CONVERT_COLOR: 'default'
    };

    Globals.init({ ...baseEnv, DANMU_SIMPLIFIED_TRADITIONAL: 'simplified' });
    const simplified = convertToDanmakuJson([
      { progress: 1000, mode: 1, color: 16777215, content: '來看能不能發彈幕' },
      { p: '2,1,16777215,[test]', m: '繁體彈幕' }
    ], 'bilibili1');
    assert.deepEqual(simplified.map(item => item.m), ['来看能不能发弹幕', '繁体弹幕']);

    Globals.init({
      ...baseEnv,
      DANMU_SIMPLIFIED_TRADITIONAL: 'simplified',
      BLOCKED_WORDS: '/来看/'
    });
    const filtered = convertToDanmakuJson([
      { progress: 1000, mode: 1, color: 16777215, content: '來看' }
    ], 'bilibili1');
    assert.equal(filtered.length, 0);

    Globals.init({
      ...baseEnv,
      DANMU_SIMPLIFIED_TRADITIONAL: 'simplified',
      GROUP_MINUTE: '1'
    });
    const grouped = convertToDanmakuJson([
      { progress: 1000, mode: 1, color: 16777215, content: '來看' },
      { p: '2,1,16777215,[test]', m: '来看' }
    ], 'bilibili1');
    assert.equal(grouped.length, 1);
    assert.match(grouped[0].m, /^来看.*2$/);

    Globals.init({ ...baseEnv, DANMU_SIMPLIFIED_TRADITIONAL: 'traditional' });
    const traditional = convertToDanmakuJson([
      { p: '1,1,16777215,[test]', m: '来看能不能发弹幕' }
    ], 'test');
    assert.equal(traditional[0].m, '來看能不能發彈幕');

    resetSearchState();
  });

  await t.test('Upstash Redis persists favorites without storing search or comment caches', async () => {
    resetFavoriteState({
      UPSTASH_REDIS_REST_URL: 'https://redis.example.com',
      UPSTASH_REDIS_REST_TOKEN: 'test-token',
      LOG_LEVEL: 'error'
    });
    Globals.redisValid = true;
    Globals.redisCacheInitialized = false;
    Globals.lastHashes = {
      animes: null,
      episodeIds: null,
      episodeNum: null,
      lastSelectMap: null,
      reqRecords: null,
      todayReqNum: null,
      favoriteCache: null
    };

    const anime = createFavoriteAnime('Redis cache test');
    Globals.searchCache.set('Redis search', {
      results: [favoriteSearchResult(anime)],
      details: [anime],
      timestamp: Date.now()
    });
    Globals.commentCache.set('https://example.com/video', {
      comments: [{ p: '1,1,16777215,test', m: 'cached' }],
      timestamp: Date.now()
    });
    addFavorite('Redis favorite', [favoriteSearchResult(anime)], [anime]);
    Globals.favoriteCache.get('Redis favorite').timestamp = Date.now() - 24 * 60 * 60 * 1000;
    Globals.lastSelectMap.set('Redis preference', {
      animeIds: [anime.animeId],
      preferBySeason: { 1: anime.animeId },
      sourceBySeason: { 1: 'tencent' },
      explicitBySeason: { 1: true }
    });

    const redisData = new Map();
    const redisCommands = [];
    await withMockFetch(async (_url, options) => {
      const commands = JSON.parse(options.body);
      redisCommands.push(...commands);
      return {
        json: async () => commands.map(command => {
          if (command[0] === 'SET') {
            redisData.set(command[1], command[2]);
            return { result: 'OK' };
          }
          return { result: redisData.get(command[1]) ?? null };
        })
      };
    }, async () => {
      await updateRedisCaches();
      assert.ok(redisData.has('favoriteCache'));
      assert.equal(redisData.has('searchCache'), false);
      assert.equal(redisData.has('commentCache'), false);

      Globals.searchCache = new Map();
      Globals.commentCache = new Map();
      Globals.favoriteCache = new Map();
      Globals.redisCacheInitialized = false;
      await getRedisCaches();
    });

    assert.equal(Globals.searchCache.size, 0);
    assert.equal(Globals.commentCache.size, 0);
    assert.equal(redisCommands.some(command => command[1] === 'searchCache'), false);
    assert.equal(redisCommands.some(command => command[1] === 'commentCache'), false);
    assert.equal(resolveFavoriteForKeyword('Redis favorite')?.entry.results[0].animeId, anime.animeId);
    assert.equal(getSearchCache('Redis favorite')[0].animeId, anime.animeId);
    assert.equal(Globals.lastSelectMap.get('Redis preference').explicitBySeason['1'], true);

    Globals.redisValid = false;
  });

  await t.test('clearing runtime caches preserves favorites and auto match mapping configuration', async () => {
    resetFavoriteState({
      AUTO_MATCH_MAPPING_TABLE: '火影忍者 S01E57->火影忍者 疾风传(2007)【日番】 S01E59',
      LOG_LEVEL: 'error'
    });
    const anime = createFavoriteAnime('火影忍者');
    addFavorite('火影忍者', [favoriteSearchResult(anime)], [anime]);
    Globals.lastSelectMap.set('火影忍者', {
      animeIds: [anime.animeId],
      preferBySeason: { 1: anime.animeId },
      sourceBySeason: { 1: 'tencent' },
      explicitBySeason: { 1: true }
    });

    const response = await handleClearCache();
    const body = await parseResponse(response);
    assert.equal(body.success, true);
    assert.equal(Globals.lastSelectMap.size, 0);
    assert.equal(resolveFavoriteForKeyword('火影忍者')?.entry.results[0].animeId, anime.animeId);
    assert.equal(Globals.envs.autoMatchMappingTable.length, 1);
  });

  await t.test('favorite cache', async t => {
    await t.test('add/list/remove and serialization round trip', () => {
      resetFavoriteState();
      const anime = createFavoriteAnime();
      const entry = addFavorite('收藏测试_S1', [favoriteSearchResult(anime)], [anime]);

      assert.equal(entry.results.length, 1);
      assert.equal(Globals.favoriteCache.size, 1);
      assert.equal(listFavorites()[0].episodeCount, 2);
      assert.equal(listFavorites()[0].lastRefreshAt, entry.lastRefreshAt);
      assert.equal(resolveFavoriteForKeyword('收藏测试剧场版')?.entry, entry);

      const snapshot = saveFavorites();
      Globals.favoriteCache = new Map();
      loadFavorites(JSON.stringify(snapshot));
      assert.deepEqual(saveFavorites(), snapshot);
      assert.equal(removeFavorite('收藏测试 第二季'), true);
      assert.equal(Globals.favoriteCache.size, 0);
    });

    await t.test('favorite entries ignore search TTL, sweep, and count limits', () => {
      resetFavoriteState({ SEARCH_CACHE_MINUTES: '1', LOG_LEVEL: 'error' });
      const anime = createFavoriteAnime();
      const oldTimestamp = Date.now() - 24 * 60 * 60 * 1000;
      addFavorite('收藏测试', [favoriteSearchResult(anime)], [anime]);
      Globals.favoriteCache.get('收藏测试').timestamp = oldTimestamp;
      Globals.searchCache.set('收藏测试', { results: [], details: [], timestamp: oldTimestamp });
      Globals.searchCache.set('普通过期缓存', { results: [], details: [], timestamp: oldTimestamp });

      setSearchCache('新缓存', [], new Map());

      assert.equal(isSearchCacheValid('收藏测试_S9'), true);
      assert.equal(getSearchCache('收藏测试_S9')[0].animeId, anime.animeId);
      assert.equal(Globals.favoriteCache.has('收藏测试'), true);
      assert.equal(Globals.searchCache.has('收藏测试'), true);
      assert.equal(Globals.searchCache.has('普通过期缓存'), false);

      for (let index = 0; index < 510; index++) addFavorite(`无限收藏${index}`, [], []);
      assert.equal(Globals.favoriteCache.size, 511);
    });

    await t.test('search and match short-circuit external sources and expose isFavorite', async () => {
      resetFavoriteState();
      const anime = createFavoriteAnime();
      addFavorite('收藏测试', [favoriteSearchResult(anime)], [anime]);
      let fetchCount = 0;
      const originalFetch = globalThis.fetch;
      globalThis.fetch = async () => {
        fetchCount++;
        throw new Error('favorite hit must not use fetch');
      };

      try {
        const searchResponse = await searchAnime(new URL('http://localhost/api/v2/search/anime?keyword=收藏测试&season=1&episode=2'));
        const searchBody = await parseResponse(searchResponse);
        assert.equal(searchBody.animes[0].animeId, anime.animeId);

        const request = new Request('http://localhost/api/v2/match', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ fileName: '收藏测试 S01E02' })
        });
        const matchBody = await parseResponse(await matchAnime(new URL(request.url), request, '127.0.0.1'));
        assert.equal(matchBody.isMatched, true);
        assert.equal(matchBody.matches[0].episodeId, anime.links[1].id);
        assert.equal(matchBody.matches[0].isFavorite, true);
        assert.equal(fetchCount, 0);
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    await t.test('partial search keyword does not reuse a longer favorite title', async () => {
      resetFavoriteState();
      const favoriteAnime = createFavoriteAnime('火影忍者', 2, 910011);
      const searchAnimeResult = createFavoriteAnime('忍者战士飞影', 2, 910012);
      addFavorite('火影忍者', [favoriteSearchResult(favoriteAnime)], [favoriteAnime]);
      Globals.searchCache.set('忍者', {
        results: [favoriteSearchResult(searchAnimeResult)],
        details: [searchAnimeResult],
        timestamp: Date.now()
      });

      assert.equal(getSearchCache('火影忍者_S1')[0].animeId, favoriteAnime.animeId);
      assert.equal(getSearchCache('忍者')[0].animeId, searchAnimeResult.animeId);

      const response = await searchAnime(new URL('http://localhost/api/v2/search/anime?keyword=忍者'));
      const body = await parseResponse(response);
      assert.equal(body.animes[0].animeId, searchAnimeResult.animeId);
    });

    await t.test('favorite API add/list/remove follows token path normalization', async () => {
      resetFavoriteState();
      const anime = createFavoriteAnime('路由收藏测试');
      Globals.searchCache.set('路由收藏测试_S1', {
        results: [favoriteSearchResult(anime)],
        details: [anime],
        timestamp: Date.now()
      });

      const defaultTokenResponse = await handleRequest(
        new Request('http://localhost/api/v2/favorite/list'),
        {}, 'cloudflare', '127.0.0.1', {}
      );
      assert.equal(defaultTokenResponse.status, 200);

      const customTokenEnv = { TOKEN: 'favorite-user-token' };
      const publicListResponse = await handleRequest(
        new Request('http://localhost/api/v2/favorite/list'),
        customTokenEnv, 'cloudflare', '127.0.0.1', {}
      );
      assert.equal(publicListResponse.status, 200);

      const unauthorizedResponse = await handleRequest(
        new Request('http://localhost/api/v2/favorite/remove', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ keyword: '路由收藏测试' })
        }),
        customTokenEnv, 'cloudflare', '127.0.0.1', {}
      );
      assert.equal(unauthorizedResponse.status, 401);

      const addResponse = await handleRequest(new Request('http://localhost/api/v2/favorite/add', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ fileName: '路由收藏测试 S01E01' })
      }), {}, 'cloudflare', '127.0.0.1', {});
      assert.equal(addResponse.status, 200);
      assert.equal((await parseResponse(addResponse)).isFavorite, true);

      const listResponse = await handleRequest(
        new Request('http://localhost/87654321/api/favorite/list'),
        {}, 'cloudflare', '127.0.0.1', {}
      );
      const listBody = await parseResponse(listResponse);
      assert.equal(listBody.favorites.length, 1);
      assert.equal(listBody.favorites[0].animeTitle, '路由收藏测试');

      const removeResponse = await handleRequest(new Request('http://localhost/87654321/api/favorite/remove', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ keyword: listBody.favorites[0].keyword })
      }), {}, 'cloudflare', '127.0.0.1', {});
      assert.equal(removeResponse.status, 200);
      assert.equal(Globals.favoriteCache.size, 0);
      assert.equal(Globals.searchCache.has('路由收藏测试_S1'), false);
    });

    await t.test('favorite API can require ADMIN_TOKEN', async () => {
      const env = {
        TOKEN: '87654321',
        ADMIN_TOKEN: 'favorite-admin-token',
        FAVORITE_REQUIRE_ADMIN: 'true'
      };
      resetFavoriteState(env);

      const publicListResponse = await handleRequest(
        new Request('http://localhost/api/v2/favorite/list'),
        env, 'cloudflare', '127.0.0.1', {}
      );
      assert.equal(publicListResponse.status, 200);

      const userResponse = await handleRequest(
        new Request('http://localhost/87654321/api/v2/favorite/add', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ keyword: '权限测试' })
        }),
        env, 'cloudflare', '127.0.0.1', {}
      );
      assert.equal(userResponse.status, 403);
      assert.equal((await parseResponse(userResponse)).message, '权限不足');

      const adminResponse = await handleRequest(
        new Request('http://localhost/favorite-admin-token/api/v2/favorite/list'),
        env, 'cloudflare', '127.0.0.1', {}
      );
      assert.equal(adminResponse.status, 200);
      assert.deepEqual((await parseResponse(adminResponse)).favorites, []);
    });

    await t.test('manual favorite keeps the search keyword and uses the first result image', async () => {
      resetFavoriteState();
      const anime = createFavoriteAnime('火影忍者 疾风传', 720, 915001);
      Globals.searchCache.set('火影忍者', {
        results: [favoriteSearchResult(anime)],
        details: [anime],
        timestamp: Date.now()
      });

      const addResponse = await handleRequest(new Request('http://localhost/api/v2/favorite/add', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ keyword: '火影忍者' })
      }), {}, 'cloudflare', '127.0.0.1', {});
      const addBody = await parseResponse(addResponse);
      assert.equal(addResponse.status, 200);
      assert.equal(addBody.keyword, '火影忍者');
      assert.equal(addBody.animeTitle, '火影忍者');
      assert.equal(addBody.imageUrl, anime.imageUrl);

      const listBody = await parseResponse(await handleRequest(
        new Request('http://localhost/api/v2/favorite/list'),
        {}, 'cloudflare', '127.0.0.1', {}
      ));
      assert.equal(listBody.favorites[0].keyword, '火影忍者');
      assert.equal(listBody.favorites[0].animeTitle, '火影忍者');
      assert.equal(listBody.favorites[0].imageUrl, anime.imageUrl);
      assert.equal(listBody.favorites[0].resultsCount, 1);
    });

    await t.test('refresh always performs a new source search and rebuilds the favorite', async () => {
      resetFavoriteState();
      const oldAnime = createFavoriteAnime('刷新测试', 1, 920001);
      const refreshedAnime = createFavoriteAnime('刷新测试', 3, 920002);
      const originalTimestamp = Date.now() - 60_000;
      const favorite = addFavorite('刷新测试', [favoriteSearchResult(oldAnime)], [oldAnime]);
      favorite.timestamp = originalTimestamp;
      favorite.lastRefreshAt = originalTimestamp;

      const originalSearch = TencentSource.prototype.search;
      const originalHandleAnimes = TencentSource.prototype.handleAnimes;
      const originalOrder = Globals.envs.sourceOrderArr;
      let searchCount = 0;
      TencentSource.prototype.search = async () => {
        searchCount++;
        return [{}];
      };
      TencentSource.prototype.handleAnimes = async (_source, _title, results, details) => {
        results.push(refreshedAnime);
        details.set(String(refreshedAnime.animeId), refreshedAnime);
      };
      Globals.envs.sourceOrderArr = ['tencent'];

      try {
        const refreshRequest = new Request('http://localhost/api/v2/favorite/refresh', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ keyword: '刷新测试' })
        });
        const refreshResponse = await handleFavoriteRefresh(refreshRequest, new URL(refreshRequest.url));
        assert.equal(refreshResponse.status, 200);
        assert.equal(searchCount, 1);
        assert.equal(resolveFavoriteForKeyword('刷新测试').entry.results[0].animeId, refreshedAnime.animeId);
        assert.equal(resolveFavoriteForKeyword('刷新测试').entry.details[0].links.length, 3);
        assert.equal(resolveFavoriteForKeyword('刷新测试').entry.timestamp, originalTimestamp);
        assert.ok(resolveFavoriteForKeyword('刷新测试').entry.lastRefreshAt > originalTimestamp);
        assert.equal(listFavorites()[0].lastRefreshAt, resolveFavoriteForKeyword('刷新测试').entry.lastRefreshAt);
      } finally {
        TencentSource.prototype.search = originalSearch;
        TencentSource.prototype.handleAnimes = originalHandleAnimes;
        Globals.envs.sourceOrderArr = originalOrder;
      }
    });

    await t.test('frontend bundle contains working favorite controls', () => {
      assert.match(HTML_TEMPLATE, /id="manual-favorite-btn"/);
      assert.doesNotMatch(HTML_TEMPLATE, /id="auto-favorite-btn"/);
      assert.match(HTML_TEMPLATE, /id="favorite-panel"/);
      assert.match(HTML_TEMPLATE, /switchDanmuTestTab\('favorite'/);
      assert.match(apitestJsContent, /function favoriteManualSearch\(\)/);
      assert.match(apitestJsContent, /function setManualFavoriteButton/);
      assert.match(apitestJsContent, /取消收藏 · /);
      assert.match(apitestJsContent, /removing \? '\/api\/v2\/favorite\/remove'/);
      assert.match(apitestJsContent, /JSON\.stringify\(\{ keyword \}\)/);
      assert.match(apitestJsContent, /\/api\/v2\/favorite\/refresh/);
      assert.match(apitestJsContent, /\/api\/v2\/favorite\/remove/);
      assert.match(apitestJsContent, /最近刷新时间：/);
      assert.doesNotMatch(systemSettingsJsContent, /switchCategory\('favorite'\)/);
      assert.match(systemSettingsJsContent, /const isMergeSourcePairs = currentKey === 'MERGE_SOURCE_PAIRS'/);
      assert.match(systemSettingsJsContent, /preventDuplicateSources && selectedSourceTokens\.has\(value\)/);
      assert.match(systemSettingsJsContent, /String\(element\.dataset\.value \|\| ''\)\.split\('&'\)/);
      assert.doesNotThrow(() => new Function(apitestJsContent));
      assert.doesNotThrow(() => new Function(systemSettingsJsContent));
      assert.doesNotThrow(() => new Function(previewJsContent));
      assert.match(previewJsContent, /AUTO_MATCH_MAPPING_TABLE/);
    });
  });

  await t.test('Emby multi-candidate match optimization', async t => {
    const buildAnime = ({
      animeId,
      animeTitle,
      type = 'tvseries',
      typeDescription = '电视剧',
      startDate = '2020-01-01T00:00:00.000Z',
      episodeCount = 12,
      source = 'tencent',
      platformTag = 'qq',
      aliases = [],
      customLinks = null
    }) => ({
      animeId,
      bangumiId: String(animeId),
      animeTitle,
      type,
      typeDescription,
      imageUrl: 'https://example.com/poster.jpg',
      startDate,
      episodeCount: customLinks ? customLinks.length : episodeCount,
      rating: 0,
      isFavorited: true,
      source,
      aliases,
      links: customLinks || Array.from({ length: episodeCount }, (_, i) => ({
        id: animeId * 1000 + i + 1,
        url: `https://example.com/${animeId}/ep${i + 1}`,
        title: `【${platformTag}】 第${i + 1}集`
      }))
    });

    const runEmbyMatch = async (env, payload, candidatesBySource) => {
      resetFavoriteState({ LOG_LEVEL: 'error', ...env });
      clearTmdbSeriesMetaCache();

      const originalSearch = TencentSource.prototype.search;
      const originalHandleAnimes = TencentSource.prototype.handleAnimes;
      const originalBiliSearch = BilibiliSource.prototype.search;
      const originalBiliHandleAnimes = BilibiliSource.prototype.handleAnimes;

      const makeHandler = (sourceName) => async (_raw, _title, results, details) => {
        const list = candidatesBySource[sourceName] || [];
        for (const item of list) {
          results.push(item);
          details.set(`bangumi:${sourceName}:${item.bangumiId}`, item);
        }
      };

      TencentSource.prototype.search = async (kw) => [{ kw }];
      TencentSource.prototype.handleAnimes = makeHandler('tencent');
      BilibiliSource.prototype.search = async (kw) => [{ kw }];
      BilibiliSource.prototype.handleAnimes = makeHandler('bilibili');

      try {
        const request = new Request('http://localhost/api/v2/match', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload)
        });
        return parseResponse(await matchAnime(new URL(request.url), request, '127.0.0.1'));
      } finally {
        TencentSource.prototype.search = originalSearch;
        TencentSource.prototype.handleAnimes = originalHandleAnimes;
        BilibiliSource.prototype.search = originalBiliSearch;
        BilibiliSource.prototype.handleAnimes = originalBiliHandleAnimes;
      }
    };

    await t.test('parses Emby naming formats including paths, bracket years, and fansub tags', async () => {
      resetSearchState();
      let parsed = await extractTitleSeasonEpisode('凡人修仙传 (2020) - S01E01 - 初入江湖.mkv');
      assert.deepEqual({ title: parsed.title, season: parsed.season, episode: parsed.episode, year: parsed.year }, {
        title: '凡人修仙传', season: 1, episode: 1, year: 2020
      });

      parsed = await extractTitleSeasonEpisode('庆余年 (2019) S02E05.mp4');
      assert.deepEqual({ title: parsed.title, season: parsed.season, episode: parsed.episode, year: parsed.year }, {
        title: '庆余年', season: 2, episode: 5, year: 2019
      });

      parsed = await extractTitleSeasonEpisode('动漫/鬼灭之刃 (2019)/Season 2/[ANi] 鬼灭之刃 - 03 [1080P].mp4');
      assert.deepEqual({ title: parsed.title, season: parsed.season, episode: parsed.episode, year: parsed.year }, {
        title: '鬼灭之刃', season: 2, episode: 3, year: 2019
      });

      parsed = await extractTitleSeasonEpisode('庆余年 第2季 第05集.mp4');
      assert.equal(parsed.title, '庆余年');
      assert.equal(parsed.season, 2);
      assert.equal(parsed.episode, 5);
    });

    await t.test('avoids multi-season year trap when Emby carries S01 premiere year for S02', async () => {
      const s1 = buildAnime({
        animeId: 80101,
        animeTitle: '庆余年(2019)【国产剧】from tencent',
        typeDescription: '国产剧',
        startDate: '2019-11-26T00:00:00.000Z',
        episodeCount: 46
      });
      const s2 = buildAnime({
        animeId: 80102,
        animeTitle: '庆余年第二季(2024)【国产剧】from tencent',
        typeDescription: '国产剧',
        startDate: '2024-05-16T00:00:00.000Z',
        episodeCount: 36
      });

      const body = await runEmbyMatch(
        { SOURCE_ORDER: 'tencent' },
        { fileName: '庆余年 (2019) - S02E01.mkv', videoDuration: 2700 },
        { tencent: [s2, s1] }
      );

      assert.equal(body.isMatched, true);
      assert.equal(body.matches[0].animeId, 80102);
      assert.equal(body.matches[0].episodeId, 80102001);
    });

    await t.test('disambiguates same-title anime vs live-action drama by year, videoDuration, and path/fansub', async () => {
      const anime2020 = buildAnime({
        animeId: 80201,
        animeTitle: '凡人修仙传(2020)【国漫】from bilibili',
        type: 'anime',
        typeDescription: '国漫',
        startDate: '2020-07-25T00:00:00.000Z',
        episodeCount: 24,
        source: 'bilibili',
        platformTag: 'bilibili1'
      });
      const drama2025 = buildAnime({
        animeId: 80202,
        animeTitle: '凡人修仙传(2025)【国产剧】from tencent',
        type: 'tvseries',
        typeDescription: '国产剧',
        startDate: '2025-07-27T00:00:00.000Z',
        episodeCount: 30,
        source: 'tencent',
        platformTag: 'qq'
      });

      // 1. 按年份区分（真人剧在 sourceOrder 靠前的位置，测试年份也能逆转选对）
      let body = await runEmbyMatch(
        { SOURCE_ORDER: 'tencent,bilibili' },
        { fileName: '凡人修仙传 (2020) S01E05.mp4' },
        { tencent: [drama2025], bilibili: [anime2020] }
      );
      assert.equal(body.matches[0].animeId, 80201);

      // 2. 无年份时按 videoDuration 区分（21 分钟命中动漫，45 分钟命中真人剧）
      body = await runEmbyMatch(
        { SOURCE_ORDER: 'tencent,bilibili' },
        { fileName: '凡人修仙传 S01E05.mp4', videoDuration: 1260 },
        { tencent: [drama2025], bilibili: [anime2020] }
      );
      assert.equal(body.matches[0].animeId, 80201);

      body = await runEmbyMatch(
        { SOURCE_ORDER: 'bilibili,tencent' },
        { fileName: '凡人修仙传 S01E05.mp4', videoDuration: 2700 },
        { tencent: [drama2025], bilibili: [anime2020] }
      );
      assert.equal(body.matches[0].animeId, 80202);

      // 3. 按字幕组标签区分
      body = await runEmbyMatch(
        { SOURCE_ORDER: 'tencent,bilibili' },
        { fileName: '[ANi] 凡人修仙传 - 05 [1080P].mp4' },
        { tencent: [drama2025], bilibili: [anime2020] }
      );
      assert.equal(body.matches[0].animeId, 80201);
    });

    await t.test('prevents newer movie or special from hijacking TV series episodes', async () => {
      const movie2025 = buildAnime({
        animeId: 80301,
        animeTitle: '鬼灭之刃 剧场版(2025)【电影】from tencent',
        type: 'movie',
        typeDescription: '电影',
        startDate: '2025-07-18T00:00:00.000Z',
        episodeCount: 1,
        customLinks: [{ id: 80301001, url: 'https://example.com/movie', title: '【qq】 剧场版' }]
      });
      const special2024 = buildAnime({
        animeId: 80302,
        animeTitle: '鬼灭之刃 特别篇1(2024)【动漫】from tencent',
        type: 'anime',
        typeDescription: '动漫',
        startDate: '2024-02-01T00:00:00.000Z',
        episodeCount: 1
      });
      const tv2019 = buildAnime({
        animeId: 80303,
        animeTitle: '鬼灭之刃(2019)【日番】from bilibili',
        type: 'anime',
        typeDescription: '日番',
        startDate: '2019-04-06T00:00:00.000Z',
        episodeCount: 26,
        source: 'bilibili',
        platformTag: 'bilibili1'
      });

      const body = await runEmbyMatch(
        { SOURCE_ORDER: 'tencent,bilibili', PLATFORM_ORDER: 'qq,bilibili1' },
        { fileName: '鬼灭之刃 S01E01.mkv', videoDuration: 1420 },
        { tencent: [movie2025, special2024], bilibili: [tv2019] }
      );

      assert.equal(body.isMatched, true);
      assert.equal(body.matches[0].animeId, 80303);
    });

    await t.test('fixes matchSeason false positives and supports Roman numerals & case-insensitivity', () => {
      assert.equal(matchSeason({ animeTitle: '斗破苍穹之三年之约(2021)' }, '斗破苍穹', 3), false);
      assert.equal(matchSeason({ animeTitle: '仙逆 特别篇2(2024)' }, '仙逆', 2), false);
      assert.equal(matchSeason({ animeTitle: 'OVERLORD II(2018)' }, 'Overlord', 2), true);
      assert.equal(matchSeason({ animeTitle: 'OVERLORD Ⅳ(2022)' }, 'Overlord', 4), true);
    });

    await t.test('uses TMDB season metadata for subtitle seasons and reverse collection mapping', async () => {
      const demonSlayerS1 = buildAnime({
        animeId: 80401,
        animeTitle: '鬼灭之刃(2019)【日番】from bilibili',
        type: 'anime',
        typeDescription: '日番',
        startDate: '2019-04-06T00:00:00.000Z',
        episodeCount: 26,
        source: 'bilibili',
        platformTag: 'bilibili1'
      });
      const demonSlayerYuukaku = buildAnime({
        animeId: 80402,
        animeTitle: '鬼灭之刃 游郭篇(2021)【日番】from bilibili',
        type: 'anime',
        typeDescription: '日番',
        startDate: '2021-12-05T00:00:00.000Z',
        episodeCount: 11,
        source: 'bilibili',
        platformTag: 'bilibili1'
      });

      const fanrenCollection = buildAnime({
        animeId: 80403,
        animeTitle: '凡人修仙传(2020)【国漫】from bilibili',
        type: 'anime',
        typeDescription: '国漫',
        startDate: '2020-07-25T00:00:00.000Z',
        episodeCount: 120,
        source: 'bilibili',
        platformTag: 'bilibili1'
      });

      await withMockFetch(async (url) => {
        if (url.includes('search/tv') && url.includes(encodeURIComponent('鬼灭之刃'))) {
          return mockJsonResponse({
            results: [{ id: 85937, name: '鬼灭之刃', first_air_date: '2019-04-06', genre_ids: [16] }]
          }, url);
        }
        if (url.includes('/tv/85937')) {
          return mockJsonResponse({
            id: 85937,
            name: '鬼灭之刃',
            first_air_date: '2019-04-06',
            genres: [{ id: 16 }],
            seasons: [
              { season_number: 1, name: '第 1 季', air_date: '2019-04-06', episode_count: 26 },
              { season_number: 2, name: '游郭篇', air_date: '2021-12-05', episode_count: 11 }
            ]
          }, url);
        }
        if (url.includes('search/tv') && url.includes(encodeURIComponent('凡人修仙传'))) {
          return mockJsonResponse({
            results: [{ id: 106423, name: '凡人修仙传', first_air_date: '2020-07-25', genre_ids: [16] }]
          }, url);
        }
        if (url.includes('/tv/106423')) {
          return mockJsonResponse({
            id: 106423,
            name: '凡人修仙传',
            first_air_date: '2020-07-25',
            genres: [{ id: 16 }],
            seasons: [
              { season_number: 1, name: '第 1 季', air_date: '2020-07-25', episode_count: 17 },
              { season_number: 2, name: '第 2 季', air_date: '2021-11-14', episode_count: 55 },
              { season_number: 3, name: '第 3 季', air_date: '2023-07-30', episode_count: 48 }
            ]
          }, url);
        }
        throw new Error(`Unexpected TMDB fetch: ${url}`);
      }, async () => {
        // 1. 副标题季匹配（鬼灭之刃 S02E01 -> 游郭篇）
        const res1 = await runEmbyMatch(
          { SOURCE_ORDER: 'bilibili', TMDB_API_KEY: 'mock-tmdb-key', MATCH_USE_TMDB_META: 'true' },
          { fileName: '鬼灭之刃 (2019) S02E01.mkv' },
          { bilibili: [demonSlayerS1, demonSlayerYuukaku] }
        );
        assert.equal(res1.isMatched, true);
        assert.equal(res1.matches[0].animeId, 80402);

        // 2. 反向合集映射（凡人修仙传 S03E05 -> 17 + 55 + 5 = 第77集）
        const res2 = await runEmbyMatch(
          { SOURCE_ORDER: 'bilibili', TMDB_API_KEY: 'mock-tmdb-key', MATCH_USE_TMDB_META: 'true' },
          { fileName: '凡人修仙传 (2020) S03E05.mkv', videoDuration: 1200 },
          { bilibili: [fanrenCollection] }
        );
        assert.equal(res2.isMatched, true);
        assert.equal(res2.matches[0].animeId, 80403);
        assert.equal(res2.matches[0].episodeId, 80403077);
      });
    });

    await t.test('respects AI_MATCH_MODE=ambiguous, enriches prompt context, and caches AI choice', async () => {
      const originalAiAsk = AIClient.prototype.ask;
      let aiCallCount = 0;
      let capturedPrompt = null;

      AIClient.prototype.ask = async (prompt) => {
        aiCallCount++;
        capturedPrompt = JSON.parse(prompt);
        return JSON.stringify({ animeIndex: 1 });
      };

      const clearCandidate = buildAnime({
        animeId: 80501,
        animeTitle: '唯一正片(2024)【国产剧】from tencent',
        typeDescription: '国产剧',
        startDate: '2024-01-01T00:00:00.000Z',
        episodeCount: 24
      });
      const ambiguousA = buildAnime({
        animeId: 80502,
        animeTitle: '暗影传说(2024)【动漫】from tencent',
        type: 'anime',
        typeDescription: '动漫',
        startDate: '2024-01-01T00:00:00.000Z',
        episodeCount: 24
      });
      const ambiguousB = buildAnime({
        animeId: 80503,
        animeTitle: '暗影传说(2024)【动漫】from bilibili',
        type: 'anime',
        typeDescription: '动漫',
        startDate: '2024-01-01T00:00:00.000Z',
        episodeCount: 24,
        source: 'bilibili',
        platformTag: 'bilibili1'
      });

      const originalSearch = TencentSource.prototype.search;
      const originalHandle = TencentSource.prototype.handleAnimes;
      const originalBiliSearch = BilibiliSource.prototype.search;
      const originalBiliHandle = BilibiliSource.prototype.handleAnimes;

      try {
        resetFavoriteState({ SOURCE_ORDER: 'tencent,bilibili', AI_MATCH_MODE: 'ambiguous', LOG_LEVEL: 'error' });
        Globals.aiValid = true;

        TencentSource.prototype.search = async () => [{}];
        BilibiliSource.prototype.search = async () => [{}];

        let scenario = 'clear';
        TencentSource.prototype.handleAnimes = async (_r, _t, res, det) => {
          const item = scenario === 'clear' ? clearCandidate : ambiguousA;
          res.push(item);
          det.set(`bangumi:tencent:${item.bangumiId}`, item);
        };
        BilibiliSource.prototype.handleAnimes = async (_r, _t, res, det) => {
          if (scenario === 'ambiguous') {
            res.push(ambiguousB);
            det.set(`bangumi:bilibili:${ambiguousB.bangumiId}`, ambiguousB);
          }
        };

        // 1. 高置信单候选在 ambiguous 模式下不触发 AI
        let req = new Request('http://localhost/api/v2/match', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ fileName: '唯一正片 (2024) S01E01.mkv' })
        });
        let body = await parseResponse(await matchAnime(new URL(req.url), req, '127.0.0.1'));
        assert.equal(body.matches[0].animeId, 80501);
        assert.equal(aiCallCount, 0);

        // 2. 分差接近的多候选触发 AI，且传递富上下文；连播 E02 命中 AI 缓存
        scenario = 'ambiguous';
        req = new Request('http://localhost/api/v2/match', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ fileName: '暗影传说 (2024) S01E01.mkv', videoDuration: 1500 })
        });
        body = await parseResponse(await matchAnime(new URL(req.url), req, '127.0.0.1'));
        assert.equal(aiCallCount, 1);
        assert.equal(body.matches[0].animeId, 80503);
        assert.equal(capturedPrompt.videoDuration, 1500);
        assert.equal(capturedPrompt.animes[1].sampleEpisodes.length, 3);

        req = new Request('http://localhost/api/v2/match', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ fileName: '暗影传说 (2024) S01E02.mkv', videoDuration: 1500 })
        });
        body = await parseResponse(await matchAnime(new URL(req.url), req, '127.0.0.1'));
        assert.equal(aiCallCount, 1);
        assert.equal(body.matches[0].episodeId, 80503002);
      } finally {
        AIClient.prototype.ask = originalAiAsk;
        TencentSource.prototype.search = originalSearch;
        TencentSource.prototype.handleAnimes = originalHandle;
        BilibiliSource.prototype.search = originalBiliSearch;
        BilibiliSource.prototype.handleAnimes = originalBiliHandle;
        Globals.aiValid = false;
      }
    });

    await t.test('supports MATCH_MAX_RESULTS, prevents default preference cross-season lock, and keeps mixed-type source pre-filter safe', async () => {
      const s1 = buildAnime({
        animeId: 80601,
        animeTitle: '长安十二时辰(2019)【国产剧】from tencent',
        typeDescription: '国产剧',
        startDate: '2019-06-27T00:00:00.000Z',
        episodeCount: 48
      });
      const s2 = buildAnime({
        animeId: 80602,
        animeTitle: '长安十二时辰 第二季(2025)【国产剧】from bilibili',
        typeDescription: '国产剧',
        startDate: '2025-01-01T00:00:00.000Z',
        episodeCount: 24,
        source: 'bilibili',
        platformTag: 'bilibili1'
      });

      // default 偏好指向 S01 时，匹配 S02 不应被误锁回 S01
      resetFavoriteState({ SOURCE_ORDER: 'tencent,bilibili', MATCH_MAX_RESULTS: '3', LOG_LEVEL: 'error' });
      Globals.lastSelectMap.set('长安十二时辰', {
        animeIds: [80601],
        preferBySeason: { default: 80601 },
        sourceBySeason: { default: 'tencent' }
      });

      const originalSearch = TencentSource.prototype.search;
      const originalHandle = TencentSource.prototype.handleAnimes;
      const originalBiliSearch = BilibiliSource.prototype.search;
      const originalBiliHandle = BilibiliSource.prototype.handleAnimes;
      TencentSource.prototype.search = async () => [{}];
      TencentSource.prototype.handleAnimes = async (_r, _t, res, det) => {
        res.push(s1);
        det.set(`bangumi:tencent:${s1.bangumiId}`, s1);
      };
      BilibiliSource.prototype.search = async () => [{}];
      BilibiliSource.prototype.handleAnimes = async (_r, _t, res, det) => {
        res.push(s2);
        det.set(`bangumi:bilibili:${s2.bangumiId}`, s2);
      };

      try {
        const req = new Request('http://localhost/api/v2/match', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ fileName: '长安十二时辰 S02E03.mkv' })
        });
        const body = await parseResponse(await matchAnime(new URL(req.url), req, '127.0.0.1'));
        assert.equal(body.isMatched, true);
        assert.equal(body.matches[0].animeId, 80602);
        assert.equal(body.matches.length, 2);
      } finally {
        TencentSource.prototype.search = originalSearch;
        TencentSource.prototype.handleAnimes = originalHandle;
        BilibiliSource.prototype.search = originalBiliSearch;
        BilibiliSource.prototype.handleAnimes = originalBiliHandle;
      }

      // 混合媒体类型源季预过滤：电视剧第2季不应剪掉无季号动漫年番
      const mixedItems = [
        { title: '凡人修仙传', type: '动漫' },
        { title: '凡人修仙传 第一季', type: '电视剧' },
        { title: '凡人修仙传 第二季', type: '电视剧' }
      ];
      const { items: kept } = filterBySeasonKeepingMixedTypes(mixedItems, 2, x => x.title, x => x.type);
      assert.deepEqual(kept.map(x => `${x.title}:${x.type}`), [
        '凡人修仙传:动漫',
        '凡人修仙传 第二季:电视剧'
      ]);
    });
  });

  await t.test('Nocta protocol v2.1 & matching upgrades', async t => {
    const buildDetailedAnime = ({
      animeId,
      bangumiId = String(animeId),
      animeTitle,
      type = '电视剧',
      typeDescription = type,
      startDate = '2023-01-01T00:00:00.000Z',
      source = 'tencent',
      aliases = [],
      links = []
    }) => ({
      animeId,
      bangumiId,
      animeTitle,
      type,
      typeDescription,
      imageUrl: 'https://img.example.com/poster.jpg',
      startDate,
      episodeCount: links.length,
      rating: 0,
      isFavorited: true,
      source,
      aliases,
      links
    });

    await t.test('supports structured POST /api/v2/match without fileName, duration reranking, and rich summary fields', async () => {
      const cutVersion = buildDetailedAnime({
        animeId: 81001,
        animeTitle: '三体(2023)【电视剧】from bilibili',
        source: 'bilibili',
        aliases: ['Three-Body'],
        links: [
          { name: '1', id: 8100101, title: '【bilibili1】 第1集', url: 'https://www.bilibili.com/bangumi/play/ep101', platform: 'bilibili', duration: 1500, episodeType: 'main', parsedEpisodeNumber: 1 },
          { name: '2', id: 8100102, title: '【bilibili1】 第2集', url: 'https://www.bilibili.com/bangumi/play/ep102', platform: 'bilibili', duration: 1500, episodeType: 'main', parsedEpisodeNumber: 2 }
        ]
      });
      const fullVersion = buildDetailedAnime({
        animeId: 81002,
        animeTitle: '三体(2023)【电视剧】from tencent',
        source: 'tencent',
        aliases: ['Three-Body'],
        links: [
          { name: '1', id: 8100201, title: '【qq】 第1集 科学边界', url: 'https://v.qq.com/x/cover/santi/ep1.html', platform: 'qq', duration: 2718, episodeType: 'main', parsedEpisodeNumber: 1 },
          { name: '2', id: 8100202, title: '【qq】 第2集', url: 'https://v.qq.com/x/cover/santi/ep2.html', platform: 'qq', duration: 2720, episodeType: 'main', parsedEpisodeNumber: 2 }
        ]
      });
      const remakeOld = buildDetailedAnime({
        animeId: 81003,
        animeTitle: '三体(1999)【电影】from tencent',
        type: '电影',
        typeDescription: '电影',
        startDate: '1999-01-01T00:00:00.000Z',
        source: 'tencent',
        links: [
          { name: '1', id: 8100301, title: '【qq】 正片', url: 'https://v.qq.com/x/cover/old/ep1.html', platform: 'qq', duration: 5400, episodeType: 'main', parsedEpisodeNumber: 1 }
        ]
      });

      const originalSearch = TencentSource.prototype.search;
      const originalHandle = TencentSource.prototype.handleAnimes;
      try {
        resetSearchState();
        Globals.init({ SOURCE_ORDER: 'tencent', LOG_LEVEL: 'error', RATE_LIMIT_MAX_REQUESTS: '0' });
        Globals.animes = [];
        Globals.episodeIds = [];
        Globals.searchCache = new Map();
        Globals.commentCache = new Map();
        // 预设 fullVersion 第 1 集有缓存弹幕数
        Globals.commentCache.set('https://v.qq.com/x/cover/santi/ep1.html', {
          comments: Array.from({ length: 120 }, (_, i) => ({ cid: i + 1, p: `${i}.00,1,16777215,[qq]`, m: `弹幕${i}` })),
          timestamp: Date.now()
        });

        TencentSource.prototype.search = async () => [{}];
        TencentSource.prototype.handleAnimes = async (_raw, _kw, res, det) => {
          for (const item of [cutVersion, fullVersion, remakeOld]) {
            res.push(item);
            addAnime(item, det);
          }
        };

        const req = new Request('http://localhost/api/v2/match', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            title: '三体',
            originalTitle: 'Three-Body',
            mediaType: 'episode',
            year: 2023,
            season: 1,
            episode: 1,
            videoDuration: 2715,
            maxMatches: 3
          })
        });
        const res = await matchAnime(new URL(req.url), req, '127.0.0.1');
        assert.equal(res.status, 200);
        const body = await parseResponse(res);
        assert.equal(body.isMatched, true);
        assert.equal(body.matches.length, 2); // 电影 1999 被过滤/低分淘汰
        assert.equal(body.matches[0].animeId, 81002); // 片长 2718s 胜出 1500s 删减版
        assert.equal(body.matches[0].platform, 'qq');
        assert.equal(body.matches[0].episodeNumber, 1);
        assert.equal(body.matches[0].episodeType, 'main');
        assert.equal(body.matches[0].videoDuration, 2718);
        assert.equal(body.matches[0].commentCount, 120);
        assert.ok(body.matches[0].confidence >= 0.7 && body.matches[0].confidence <= 1);
      } finally {
        TencentSource.prototype.search = originalSearch;
        TencentSource.prototype.handleAnimes = originalHandle;
      }
    });

    await t.test('enriches search/anime and bangumi/:id summary fields while keeping bangumi episodeNumber string', async () => {
      const anime = buildDetailedAnime({
        animeId: 81101,
        animeTitle: '测试剧集 第二季(2024)【动漫】from bilibili',
        type: '动漫',
        typeDescription: '动漫',
        startDate: '2024-04-01T00:00:00.000Z',
        source: 'bilibili',
        aliases: ['Test Show S2', '測試劇集'],
        links: [
          { name: '1', id: 8110101, title: '【bilibili1】 第1话', url: 'https://www.bilibili.com/bangumi/play/ep901', platform: 'bilibili', duration: 1440, episodeType: 'main', parsedEpisodeNumber: 1 },
          { name: '2', id: 8110102, title: '【bilibili1】 PV1 预告', url: 'https://www.bilibili.com/bangumi/play/ep902', platform: 'bilibili', duration: 90, episodeType: 'preview', parsedEpisodeNumber: null }
        ]
      });

      const originalSearch = BilibiliSource.prototype.search;
      const originalHandle = BilibiliSource.prototype.handleAnimes;
      try {
        resetSearchState();
        Globals.init({ SOURCE_ORDER: 'bilibili', LOG_LEVEL: 'error', RATE_LIMIT_MAX_REQUESTS: '0' });
        Globals.animes = [];
        Globals.episodeIds = [];
        Globals.searchCache = new Map();
        Globals.commentCache = new Map();

        BilibiliSource.prototype.search = async () => [{}];
        BilibiliSource.prototype.handleAnimes = async (_raw, _kw, res, det) => {
          res.push(anime);
          addAnime(anime, det);
        };

        const searchRes = await searchAnime(new URL('http://localhost/api/v2/search/anime?keyword=测试剧集'));
        const searchBody = await parseResponse(searchRes);
        assert.equal(searchBody.animes.length, 1);
        assert.equal(searchBody.animes[0].year, 2024);
        assert.equal(searchBody.animes[0].seasonNumber, 2);
        assert.equal(searchBody.animes[0].totalEpisodes, 2);
        assert.deepEqual(searchBody.animes[0].platforms, ['bilibili']);
        assert.deepEqual(searchBody.animes[0].aliases, ['Test Show S2', '測試劇集']);

        const bangumiRes = await getBangumi('/api/v2/bangumi/81101');
        const bangumiBody = await parseResponse(bangumiRes);
        assert.equal(bangumiBody.success, true);
        assert.equal(bangumiBody.bangumi.episodes.length, 2);
        // 原 episodeNumber 保持 string 兼容弹弹play生态
        assert.equal(typeof bangumiBody.bangumi.episodes[0].episodeNumber, 'string');
        assert.equal(bangumiBody.bangumi.episodes[0].parsedEpisodeNumber, 1);
        assert.equal(bangumiBody.bangumi.episodes[0].episodeType, 'main');
        assert.equal(bangumiBody.bangumi.episodes[0].platform, 'bilibili');
        assert.equal(bangumiBody.bangumi.episodes[0].videoDuration, 1440);
        assert.equal(bangumiBody.bangumi.episodes[0].commentCount, null);
        assert.equal(bangumiBody.bangumi.episodes[1].episodeType, 'preview');
        assert.equal(bangumiBody.bangumi.episodes[1].parsedEpisodeNumber, null);
      } finally {
        BilibiliSource.prototype.search = originalSearch;
        BilibiliSource.prototype.handleAnimes = originalHandle;
      }
    });

    await t.test('supports canonical platform normalization, soft weighting fallback, zero-comment demotion, and strictPlatform', async () => {
      assert.equal(normalizePlatformName('bilibili'), 'bilibili1');
      assert.equal(normalizePlatformName('iqiyi'), 'qiyi');
      assert.equal(normalizePlatformName('tencent'), 'qq');
      assert.equal(normalizePlatformName('mgtv'), 'imgo');
      assert.equal(normalizeCanonicalPlatform('bilibili1&qiyi'), 'bilibili&iqiyi');

      const qqAnime = buildDetailedAnime({
        animeId: 81201,
        animeTitle: '庆余年(2019)【电视剧】from tencent',
        source: 'tencent',
        links: [
          { name: '1', id: 8120101, title: '【qq】 第1集', url: 'https://v.qq.com/x/cover/qyn/ep1.html', platform: 'qq', duration: 2700, episodeType: 'main', parsedEpisodeNumber: 1 },
          { name: '2', id: 8120102, title: '【qq】 第2集', url: 'https://v.qq.com/x/cover/qyn/ep2.html', platform: 'qq', duration: 2700, episodeType: 'main', parsedEpisodeNumber: 2 }
        ]
      });
      const biliAnime = buildDetailedAnime({
        animeId: 81202,
        animeTitle: '庆余年(2019)【电视剧】from bilibili',
        source: 'bilibili',
        links: [
          { name: '1', id: 8120201, title: '【bilibili1】 第1集', url: 'https://www.bilibili.com/bangumi/play/ep81201', platform: 'bilibili', duration: 2700, episodeType: 'main', parsedEpisodeNumber: 1 },
          { name: '2', id: 8120202, title: '【bilibili1】 第2集', url: 'https://www.bilibili.com/bangumi/play/ep81202', platform: 'bilibili', duration: 2700, episodeType: 'main', parsedEpisodeNumber: 2 }
        ]
      });

      const originalSearch = TencentSource.prototype.search;
      const originalHandle = TencentSource.prototype.handleAnimes;
      try {
        resetSearchState();
        Globals.init({ SOURCE_ORDER: 'tencent', LOG_LEVEL: 'error', RATE_LIMIT_MAX_REQUESTS: '0' });
        Globals.animes = [];
        Globals.episodeIds = [];
        Globals.searchCache = new Map();
        Globals.commentCache = new Map();

        TencentSource.prototype.search = async () => [{}];
        TencentSource.prototype.handleAnimes = async (_raw, _kw, res, det) => {
          for (const item of [qqAnime, biliAnime]) {
            res.push(item);
            addAnime(item, det);
          }
        };

        // 1. 首选规范名 bilibili，正常加权排第一
        let req = new Request('http://localhost/api/v2/match', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ fileName: '庆余年 S01E01 @bilibili', maxMatches: 2 })
        });
        let body = await parseResponse(await matchAnime(new URL(req.url), req, '127.0.0.1'));
        assert.equal(body.matches[0].platform, 'bilibili');

        // 2. 首选 iqiyi 无版权时，默认软加权自动降级返回其他平台正片
        req = new Request('http://localhost/api/v2/match', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ title: '庆余年', season: 1, episode: 1, preferredPlatform: 'iqiyi' })
        });
        body = await parseResponse(await matchAnime(new URL(req.url), req, '127.0.0.1'));
        assert.equal(body.isMatched, true);
        assert.ok(['qq', 'bilibili'].includes(body.matches[0].platform));

        // 3. 显式 strictPlatform: true 时严格硬过滤，返回未匹配
        req = new Request('http://localhost/api/v2/match', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ title: '庆余年', season: 1, episode: 1, preferredPlatform: 'iqiyi', strictPlatform: true })
        });
        body = await parseResponse(await matchAnime(new URL(req.url), req, '127.0.0.1'));
        assert.equal(body.isMatched, false);
        assert.equal(body.matches.length, 0);

        // 4. 首选 bilibili 已知缓存 0 弹幕时，自动降权让有弹幕的 qq 胜出
        Globals.commentCache.set('https://www.bilibili.com/bangumi/play/ep81201', { comments: [], timestamp: Date.now() });
        Globals.commentCache.set('https://v.qq.com/x/cover/qyn/ep1.html', {
          comments: Array.from({ length: 80 }, (_, i) => ({ cid: i + 1, p: `${i}.00,1,16777215,[qq]`, m: `m${i}` })),
          timestamp: Date.now()
        });
        req = new Request('http://localhost/api/v2/match', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ title: '庆余年', season: 1, episode: 1, preferredPlatform: 'bilibili', maxMatches: 2 })
        });
        body = await parseResponse(await matchAnime(new URL(req.url), req, '127.0.0.1'));
        assert.equal(body.matches[0].platform, 'qq');
      } finally {
        TencentSource.prototype.search = originalSearch;
        TencentSource.prototype.handleAnimes = originalHandle;
      }
    });

    await t.test('filters mismatched duration sub-sources, supports withRelated/chConvert/sources, and estimates cross-source offset', async () => {
      // 1. 单元测试时长兼容门限与波峰互相关偏移估计
      assert.equal(isDurationCompatible(1440, 1480).compatible, true);
      assert.equal(isDurationCompatible(1620, 1440).compatible, false);

      // 构造 200 条带显著高能波峰的弹幕，副源整体延迟 +45s
      const refDanmus = [];
      const shiftedDanmus = [];
      const peakCenters = [120, 450, 820, 1150];
      for (let i = 0; i < 200; i++) {
        const center = peakCenters[i % peakCenters.length];
        const t = center + ((i * 7) % 15);
        refDanmus.push({ p: `${t.toFixed(2)},1,16777215,[bilibili]`, m: `A${i}` });
        shiftedDanmus.push({ p: `${(t + 45).toFixed(2)},1,16777215,[qq]`, m: `B${i}` });
      }
      const est = estimateCrossSourceOffset(refDanmus, shiftedDanmus);
      assert.ok(Math.abs(est.offsetSec - 45) <= 5, `Expected offset ~45s, got ${est.offsetSec}`);
      assert.ok(est.confidence >= 0.7, `Expected high confidence, got ${est.confidence}`);

      // 2. 端到端测试 GET /api/v2/comment/:id?targetDuration=1440&duration=true&chConvert=1
      const originalBiliDanmu = BilibiliSource.prototype.getEpisodeDanmu;
      const originalBiliFmt = BilibiliSource.prototype.formatComments;
      const originalBiliSeg = BilibiliSource.prototype.getComments;
      const originalQqDanmu = TencentSource.prototype.getEpisodeDanmu;
      const originalQqFmt = TencentSource.prototype.formatComments;
      const originalQqSeg = TencentSource.prototype.getComments;

      try {
        resetSearchState();
        Globals.init({ LOG_LEVEL: 'error', RATE_LIMIT_MAX_REQUESTS: '0', GROUP_MINUTE: '0' });
        await handleClearCache();

        BilibiliSource.prototype.getEpisodeDanmu = async () => [{ t: 10, m: '繁體測試彈幕' }];
        BilibiliSource.prototype.formatComments = (raw) => raw.map(x => ({ p: `${x.t},1,16777215,[bilibili]`, m: x.m }));
        BilibiliSource.prototype.getComments = async (_url, _plat, seg) => (seg ? { duration: 1445, segmentList: [] } : []);

        TencentSource.prototype.getEpisodeDanmu = async () => [{ t: 15, m: '异构版本弹幕' }];
        TencentSource.prototype.formatComments = (raw) => raw.map(x => ({ p: `${x.t},1,16777215,[qq]`, m: x.m }));
        TencentSource.prototype.getComments = async (_url, _plat, seg) => (seg ? { duration: 1620, segmentList: [] } : []);

        const mergedUrl = `bilibili:https://www.bilibili.com/bangumi/play/ep1${MERGE_DELIMITER}tencent:https://v.qq.com/x/cover/a/b.html`;
        const ep = addEpisode(mergedUrl, '【bilibili1&qq】 第1集');

        // 2a. 带 targetDuration=1440：tencent(1620s) 偏差 180s 被剔除，bilibili(1445s) 保留并繁转简
        const req1 = new Request(`http://localhost/api/v2/comment/${ep.id}?format=json&duration=true&targetDuration=1440&chConvert=1`);
        const res1 = await handleRequest(req1, { LOG_LEVEL: 'error', RATE_LIMIT_MAX_REQUESTS: '0', GROUP_MINUTE: '0' }, 'node', '127.0.0.1');
        const body1 = await parseResponse(res1);
        assert.equal(res1.status, 200);
        assert.equal(body1.videoDuration, 1445);
        assert.equal(body1.count, 1);
        assert.equal(body1.comments[0].m, '繁体测试弹幕');
        assert.equal(body1.sources.length, 2);
        assert.equal(body1.sources[0].platform, 'bilibili');
        assert.equal(body1.sources[0].included, true);
        assert.equal(body1.sources[1].platform, 'qq');
        assert.equal(body1.sources[1].included, false);
        assert.equal(body1.sources[1].filterReason, 'duration_mismatch');

        // 2b. withRelated=false：仅拉主源 bilibili
        const req2 = new Request(`http://localhost/api/v2/comment/${ep.id}?format=json&withRelated=false`);
        const res2 = await handleRequest(req2, { LOG_LEVEL: 'error', RATE_LIMIT_MAX_REQUESTS: '0', GROUP_MINUTE: '0' }, 'node', '127.0.0.1');
        const body2 = await parseResponse(res2);
        assert.equal(body2.sources.length, 1);
        assert.equal(body2.sources[0].platform, 'bilibili');
      } finally {
        BilibiliSource.prototype.getEpisodeDanmu = originalBiliDanmu;
        BilibiliSource.prototype.formatComments = originalBiliFmt;
        BilibiliSource.prototype.getComments = originalBiliSeg;
        TencentSource.prototype.getEpisodeDanmu = originalQqDanmu;
        TencentSource.prototype.formatComments = originalQqFmt;
        TencentSource.prototype.getComments = originalQqSeg;
      }
    });

    await t.test('uses providerIds TMDB lookup for alias/subtitle season recall and detects short outlier trailers', async () => {
      // 1. 异常短时长检测：24 分钟正片列表中 90 秒片花应标为 preview，而 3 分钟短剧不应误杀
      const normalSeriesEps = [
        { title: '【qq】 第1集', duration: 1440, episodeType: 'main' },
        { title: '【qq】 第2集', duration: 1450, episodeType: 'main' },
        { title: '【qq】 第3集', duration: 1435, episodeType: 'main' },
        { title: '【qq】 第4集 精彩先看', duration: 90, episodeType: 'main' }
      ];
      detectShortOutlierEpisodes(normalSeriesEps);
      assert.equal(normalSeriesEps[0].episodeType, 'main');
      assert.equal(normalSeriesEps[3].episodeType, 'preview');

      const shortDramaEps = [
        { title: '【hongguo】 第1集', duration: 180, episodeType: 'main' },
        { title: '【hongguo】 第2集', duration: 175, episodeType: 'main' },
        { title: '【hongguo】 第3集', duration: 190, episodeType: 'main' },
        { title: '【hongguo】 第4集', duration: 120, episodeType: 'main' }
      ];
      detectShortOutlierEpisodes(shortDramaEps);
      assert.equal(shortDramaEps[3].episodeType, 'main');
      assert.equal(parseDurationToSeconds('45:12'), 2712);
      assert.equal(classifyEpisodeType('【qq】 第5集 抢先看'), 'preview');

      // 2. providerIds.tmdb 直查解析中文译名与第 4 季副标题，实现英文/原名输入自动命中
      const s4SubtitleAnime = buildDetailedAnime({
        animeId: 81301,
        animeTitle: '鬼灭之刃 柱训练篇(2024)【动漫】from bilibili',
        type: '动漫',
        typeDescription: '动漫',
        startDate: '2024-05-12T00:00:00.000Z',
        source: 'bilibili',
        links: [
          { name: '1', id: 8130101, title: '【bilibili1】 第1话', url: 'https://www.bilibili.com/bangumi/play/ep81301', platform: 'bilibili', duration: 1500, episodeType: 'main', parsedEpisodeNumber: 1 },
          { name: '2', id: 8130102, title: '【bilibili1】 第2话', url: 'https://www.bilibili.com/bangumi/play/ep81302', platform: 'bilibili', duration: 1500, episodeType: 'main', parsedEpisodeNumber: 2 }
        ]
      });

      const originalSearch = BilibiliSource.prototype.search;
      const originalHandle = BilibiliSource.prototype.handleAnimes;
      const searchedKeywords = [];

      try {
        resetSearchState();
        Globals.init({ SOURCE_ORDER: 'bilibili', TMDB_API_KEY: 'mock-tmdb-key', MATCH_USE_TMDB_META: 'true', LOG_LEVEL: 'error', RATE_LIMIT_MAX_REQUESTS: '0' });
        await handleClearCache();

        BilibiliSource.prototype.search = async (kw) => {
          searchedKeywords.push(kw);
          // 仅中文或季副标题有结果，模拟英文原名国内平台搜不到的场景
          if (kw.includes('鬼灭之刃')) return [{}];
          return [];
        };
        BilibiliSource.prototype.handleAnimes = async (raw, _kw, res, det) => {
          if (raw && raw.length > 0) {
            res.push(s4SubtitleAnime);
            addAnime(s4SubtitleAnime, det);
          }
        };

        const body = await withMockFetch(async (url) => {
          if (String(url).includes('api.tmdb.org/3/tv/85937')) {
            return mockJsonResponse({
              id: 85937,
              name: '鬼灭之刃',
              original_name: '鬼滅の刃',
              genres: [{ id: 16, name: '动画' }],
              first_air_date: '2019-04-06',
              alternative_titles: { results: [{ iso_3166_1: 'CN', title: '鬼灭之刃' }] },
              seasons: [
                { season_number: 1, name: '立志篇', air_date: '2019-04-06', episode_count: 26 },
                { season_number: 2, name: '游郭篇', air_date: '2021-12-05', episode_count: 11 },
                { season_number: 3, name: '锻刀村篇', air_date: '2023-04-09', episode_count: 11 },
                { season_number: 4, name: '柱训练篇', air_date: '2024-05-12', episode_count: 8 }
              ]
            }, String(url));
          }
          throw new Error(`Unexpected fetch: ${url}`);
        }, async () => {
          const req = new Request('http://localhost/api/v2/match', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              title: 'Demon Slayer',
              season: 4,
              episode: 2,
              providerIds: { tmdb: '85937' }
            })
          });
          return parseResponse(await matchAnime(new URL(req.url), req, '127.0.0.1'));
        });

        assert.equal(body.isMatched, true);
        assert.equal(body.matches[0].animeId, 81301);
        assert.equal(body.matches[0].episodeNumber, 2);
        assert.ok(searchedKeywords.some(kw => kw.includes('鬼灭之刃')));
      } finally {
        BilibiliSource.prototype.search = originalSearch;
        BilibiliSource.prototype.handleAnimes = originalHandle;
        clearTmdbSeriesMetaCache();
      }
    });

    await t.test('enforces per-source search timeout, search Singleflight, and exposes GET /api/config capabilities', async () => {
      const fastAnime = buildDetailedAnime({
        animeId: 81401,
        animeTitle: '快速命中剧(2025)【电视剧】from tencent',
        source: 'tencent',
        links: [{ name: '1', id: 8140101, title: '【qq】 第1集', url: 'https://v.qq.com/x/cover/fast/1.html', platform: 'qq', duration: 2400, episodeType: 'main', parsedEpisodeNumber: 1 }]
      });

      const originalQqSearch = TencentSource.prototype.search;
      const originalQqHandle = TencentSource.prototype.handleAnimes;
      const originalBiliSearch = BilibiliSource.prototype.search;
      let qqSearchCalls = 0;

      try {
        resetSearchState();
        Globals.init({ SOURCE_ORDER: 'tencent,bilibili', SOURCE_SEARCH_TIMEOUT: '1500', LOG_LEVEL: 'error', RATE_LIMIT_MAX_REQUESTS: '0' });
        await handleClearCache();

        TencentSource.prototype.search = async () => {
          qqSearchCalls++;
          await new Promise(r => setTimeout(r, 30));
          return [{}];
        };
        TencentSource.prototype.handleAnimes = async (_raw, _kw, res, det) => {
          res.push(fastAnime);
          addAnime(fastAnime, det);
        };
        // 模拟 bilibili 源长时间卡死，验证超时源不阻塞快速源返回（unref 防止拖慢测试进程退出）
        BilibiliSource.prototype.search = () => new Promise(r => {
          const timer = setTimeout(() => r([]), 5000);
          if (typeof timer.unref === 'function') timer.unref();
        });

        const startedAt = Date.now();
        // 同时并发发起两次相同搜索，验证 Singleflight 仅打上游 1 次且受 150ms 预算截断
        const [resA, resB] = await Promise.all([
          searchAnime(new URL('http://localhost/api/v2/search/anime?keyword=快速命中剧'), null, null, null, null, false, { timeoutMs: 150 }),
          searchAnime(new URL('http://localhost/api/v2/search/anime?keyword=快速命中剧'), null, null, null, null, false, { timeoutMs: 150 })
        ]);
        const elapsed = Date.now() - startedAt;
        const bodyA = await parseResponse(resA);
        const bodyB = await parseResponse(resB);

        assert.equal(qqSearchCalls, 1, 'Singleflight should deduplicate concurrent identical searches');
        assert.ok(elapsed < 1000, `Per-source timeout should return fast, elapsed=${elapsed}ms`);
        assert.equal(bodyA.animes.length, 1);
        assert.equal(bodyB.animes.length, 1);
        assert.equal(bodyA.animes[0].animeId, 81401);

        // 验证 GET /api/config 能力声明（无论带 token 还是无 token）
        const configResNoToken = await handleRequest(new Request('http://localhost/api/config'), { TOKEN: 'secret123', LOG_LEVEL: 'error' }, 'node', '127.0.0.1');
        const configBodyNoToken = await parseResponse(configResNoToken);
        assert.equal(configResNoToken.status, 200);
        assert.equal(configBodyNoToken.capabilities?.structuredMatch, true);
        assert.equal(configBodyNoToken.capabilities?.durationFilter, true);
        assert.equal(configBodyNoToken.capabilities?.providerIdMatch, true);
        assert.equal(configBodyNoToken.capabilities?.episodeMeta, true);
        assert.equal(configBodyNoToken.capabilities?.softPlatformWeighting, true);
        assert.equal(configBodyNoToken.capabilities?.sourceBreakdown, true);
      } finally {
        TencentSource.prototype.search = originalQqSearch;
        TencentSource.prototype.handleAnimes = originalQqHandle;
        BilibiliSource.prototype.search = originalBiliSearch;
      }
    });
  });

  // await t.test('GET /api/v2/comment/:id?format=json&duration=true should return segment duration and reuse comment cache', async () => {
  //   Globals.init({});
  //   Globals.animes = [];
  //   Globals.episodeIds = [];
  //   Globals.episodeNum = 10001;
  //   Globals.commentCache = new Map();

  //   const originalTencentGetComments = TencentSource.prototype.getComments;
  //   let commentRequestCount = 0;
  //   let durationRequestCount = 0;

  //   TencentSource.prototype.getComments = async function(url, plat, segmentFlag) {
  //     if (segmentFlag) {
  //       durationRequestCount++;
  //       return {
  //         type: 'qq',
  //         segmentList: [
  //           { type: 'qq', segment_start: 0, segment_end: 60, url: 'mock-1' },
  //           { type: 'qq', segment_start: 60, segment_end: 2760, url: 'mock-2' }
  //         ]
  //       };
  //     }

  //     commentRequestCount++;
  //     return [
  //       { p: '12.3,1,16777215,qq', m: '测试弹幕1' },
  //       { p: '45.6,1,16777215,qq', m: '测试弹幕2' }
  //     ];
  //   };

  //   try {
  //     const episode = addEpisode('https://v.qq.com/x/cover/a/b.html', '【qq】测试样例');
  //     const req = new MockRequest(urlPrefix + '/api/v2/comment/' + episode.id + '?format=json&duration=true', { method: 'GET' });
  //     const res = await handleRequest(req);
  //     const body = await parseResponse(res);
  //     const cachedRes = await handleRequest(req);
  //     const cachedBody = await parseResponse(cachedRes);

  //     assert.equal(res.status, 200);
  //     assert.equal(body.videoDuration, 2760);
  //     assert.equal(body.count, 2);
  //     assert.equal(body.comments.length, 2);
  //     assert.equal(cachedRes.status, 200);
  //     assert.equal(cachedBody.videoDuration, 2760);
  //     assert.equal(commentRequestCount, 1);
  //     assert.equal(durationRequestCount, 2);
  //     assert.equal(Globals.commentCache.size, 1);
  //   } finally {
  //     TencentSource.prototype.getComments = originalTencentGetComments;
  //     Globals.episodeIds = [];
  //     Globals.commentCache = new Map();
  //   }
  // });

  // await t.test('GET /api/v2/comment/:id?format=json&duration=true should use merged max duration', async () => {
  //   Globals.init({});
  //   Globals.animes = [];
  //   Globals.episodeIds = [];
  //   Globals.episodeNum = 10001;
  //   Globals.commentCache = new Map();

  //   const originalTencentGetComments = TencentSource.prototype.getComments;
  //   const originalIqiyiGetComments = IqiyiSource.prototype.getComments;
  //   const originalYoukuGetComments = YoukuSource.prototype.getComments;

  //   TencentSource.prototype.getComments = async function(url, plat, segmentFlag) {
  //     if (segmentFlag) {
  //       return {
  //         type: 'qq',
  //         segmentList: [
  //           { type: 'qq', segment_start: 0, segment_end: 2760, url: 'mock-qq' }
  //         ]
  //       };
  //     }
  //     return [
  //       { p: '12.3,1,16777215,qq', m: '腾讯弹幕' }
  //     ];
  //   };

  //   IqiyiSource.prototype.getComments = async function(url, plat, segmentFlag) {
  //     if (segmentFlag) {
  //       return {
  //         type: 'qiyi',
  //         segmentList: [
  //           { type: 'qiyi', segment_start: 0, segment_end: 1200, url: 'mock-qiyi-1' },
  //           { type: 'qiyi', segment_start: 1200, segment_end: 2682, url: 'mock-qiyi-2' }
  //         ]
  //       };
  //     }
  //     return [
  //       { p: '15.0,1,16777215,qiyi', m: '爱奇艺弹幕' }
  //     ];
  //   };

  //   YoukuSource.prototype.getComments = async function(url, plat, segmentFlag) {
  //     if (segmentFlag) {
  //       return {
  //         type: 'youku',
  //         segmentList: [
  //           { type: 'youku', segment_start: 0, segment_end: 1800, url: 'mock-youku-1' },
  //           { type: 'youku', segment_start: 1800, segment_end: 3000, url: 'mock-youku-2' }
  //         ]
  //       };
  //     }
  //     return [
  //       { p: '18.0,1,16777215,youku', m: '优酷弹幕' }
  //     ];
  //   };

  //   try {
  //     const episode = addEpisode(
  //       'tencent:https://v.qq.com/x/cover/a/b.html$$$iqiyi:https://www.iqiyi.com/v_test.html$$$youku:https://v.youku.com/v_show/id_test.html',
  //       '【qq＆qiyi＆youku】合并测试'
  //     );
  //     const req = new MockRequest(urlPrefix + '/api/v2/comment/' + episode.id + '?format=json&duration=true', { method: 'GET' });
  //     const res = await handleRequest(req);
  //     const body = await parseResponse(res);

  //     assert.equal(res.status, 200);
  //     assert.equal(body.videoDuration, 3000);
  //     assert.ok(Array.isArray(body.comments));
  //   } finally {
  //     TencentSource.prototype.getComments = originalTencentGetComments;
  //     IqiyiSource.prototype.getComments = originalIqiyiGetComments;
  //     YoukuSource.prototype.getComments = originalYoukuGetComments;
  //     Globals.episodeIds = [];
  //     Globals.commentCache = new Map();
  //   }
  // });

  // await t.test('GET /api/v2/comment/:id?format=json&duration=true should prefer explicit duration field', async () => {
  //   Globals.init({});
  //   Globals.animes = [];
  //   Globals.episodeIds = [];
  //   Globals.episodeNum = 10001;
  //   Globals.commentCache = new Map();

  //   const originalBilibiliGetComments = BilibiliSource.prototype.getComments;
  //   BilibiliSource.prototype.getComments = async function(url, plat, segmentFlag) {
  //     if (segmentFlag) {
  //       return new SegmentListResponse({
  //         type: 'bilibili1',
  //         duration: 1312.76,
  //         segmentList: [
  //           { type: 'bilibili1', segment_start: 0, segment_end: 360, url: 'mock-bili-1' },
  //           { type: 'bilibili1', segment_start: 360, segment_end: 720, url: 'mock-bili-2' },
  //           { type: 'bilibili1', segment_start: 720, segment_end: 1080, url: 'mock-bili-3' },
  //           { type: 'bilibili1', segment_start: 1080, segment_end: 1440, url: 'mock-bili-4' }
  //         ]
  //       });
  //     }
  //     return [
  //       { p: '20.0,1,16777215,bilibili1', m: 'B站弹幕1' },
  //       { p: '30.0,1,16777215,bilibili1', m: 'B站弹幕2' }
  //     ];
  //   };

  //   try {
  //     const episode = addEpisode('https://www.bilibili.com/bangumi/play/ep_test.html', '【bilibili】测试样例');
  //     const req = new MockRequest(urlPrefix + '/api/v2/comment/' + episode.id + '?format=json&duration=true', { method: 'GET' });
  //     const res = await handleRequest(req);
  //     const body = await parseResponse(res);

  //     assert.equal(res.status, 200);
  //     assert.equal(body.videoDuration, 1312.76);
  //     assert.equal(body.count, 2);
  //   } finally {
  //     BilibiliSource.prototype.getComments = originalBilibiliGetComments;
  //     Globals.episodeIds = [];
  //     Globals.commentCache = new Map();
  //   }
  // });

  // await t.test('GET /api/v2/bangumi/:id should resolve details from search cache after global eviction', async () => {
  //   Globals.init({});
  //   Globals.animes = [];
  //   Globals.episodeIds = [];
  //   Globals.episodeNum = 10001;
  //   Globals.searchCache = new Map();
  //   Globals.requestHistory = new Map();
  //   Globals.envs.rateLimitMaxRequests = 0;
  //   delete Globals.requestAnimeDetailsMap;

  //   const cachedAnime = {
  //     animeId: 500001,
  //     bangumiId: '500001',
  //     animeTitle: '缓存详情番剧',
  //     type: 'tvseries',
  //     typeDescription: 'TV',
  //     imageUrl: 'https://example.com/poster.jpg',
  //     startDate: '2024-01-01T00:00:00.000Z',
  //     episodeCount: 2,
  //     rating: 0,
  //     isFavorited: true,
  //     source: 'tencent',
  //     links: [
  //       { id: 30001, url: 'https://v.qq.com/x/cover/cache/ep1.html', title: '【qq】 第1集' },
  //       { id: 30002, url: 'https://v.qq.com/x/cover/cache/ep2.html', title: '【qq】 第2集' }
  //     ]
  //   };

  //   Globals.searchCache.set('缓存详情番剧', {
  //     results: [
  //       {
  //         animeId: cachedAnime.animeId,
  //         bangumiId: cachedAnime.bangumiId,
  //         animeTitle: cachedAnime.animeTitle,
  //         type: cachedAnime.type,
  //         typeDescription: cachedAnime.typeDescription,
  //         imageUrl: cachedAnime.imageUrl,
  //         startDate: cachedAnime.startDate,
  //         episodeCount: cachedAnime.episodeCount,
  //         rating: cachedAnime.rating,
  //         isFavorited: cachedAnime.isFavorited,
  //         source: cachedAnime.source
  //       }
  //     ],
  //     details: [cachedAnime],
  //     timestamp: Date.now()
  //   });

  //   const req = new MockRequest(urlPrefix + '/api/v2/bangumi/' + cachedAnime.animeId, { method: 'GET' });
  //   const res = await handleRequest(req);
  //   const body = await parseResponse(res);

  //   assert.equal(res.status, 200);
  //   assert.equal(body.success, true);
  //   assert.equal(body.bangumi.animeTitle, cachedAnime.animeTitle);
  //   assert.equal(body.bangumi.episodes.length, 2);
  //   assert.equal(body.bangumi.episodes[0].episodeId, 30001);
  //   assert.equal(Globals.animes.length, 0);
  //   assert.equal(Globals.episodeIds.length, 0);
  // });

  // await t.test('GET /api/v2/comment/:id should resolve cached episode context after global eviction', async () => {
  //   Globals.init({});
  //   Globals.animes = [];
  //   Globals.episodeIds = [];
  //   Globals.episodeNum = 10001;
  //   Globals.searchCache = new Map();
  //   Globals.commentCache = new Map();
  //   Globals.requestHistory = new Map();
  //   Globals.envs.rateLimitMaxRequests = 0;
  //   delete Globals.requestAnimeDetailsMap;

  //   const cachedAnime = {
  //     animeId: 500002,
  //     bangumiId: '500002',
  //     animeTitle: '缓存弹幕番剧',
  //     type: 'tvseries',
  //     typeDescription: 'TV',
  //     imageUrl: 'https://example.com/poster2.jpg',
  //     startDate: '2024-01-01T00:00:00.000Z',
  //     episodeCount: 1,
  //     rating: 0,
  //     isFavorited: true,
  //     source: 'tencent',
  //     links: [
  //       { id: 31001, url: 'https://v.qq.com/x/cover/cache/comment-ep1.html', title: '【qq】 第1集' }
  //     ]
  //   };

  //   Globals.searchCache.set('缓存弹幕番剧', {
  //     results: [
  //       {
  //         animeId: cachedAnime.animeId,
  //         bangumiId: cachedAnime.bangumiId,
  //         animeTitle: cachedAnime.animeTitle,
  //         type: cachedAnime.type,
  //         typeDescription: cachedAnime.typeDescription,
  //         imageUrl: cachedAnime.imageUrl,
  //         startDate: cachedAnime.startDate,
  //         episodeCount: cachedAnime.episodeCount,
  //         rating: cachedAnime.rating,
  //         isFavorited: cachedAnime.isFavorited,
  //         source: cachedAnime.source
  //       }
  //     ],
  //     details: [cachedAnime],
  //     timestamp: Date.now()
  //   });

  //   const originalTencentGetComments = TencentSource.prototype.getComments;
  //   let requestCount = 0;

  //   TencentSource.prototype.getComments = async function(url, plat, segmentFlag) {
  //     requestCount++;
  //     assert.equal(url, cachedAnime.links[0].url);
  //     assert.equal(plat, 'qq');
  //     assert.equal(segmentFlag, false);
  //     return [
  //       { p: '12.3,1,16777215,qq', m: '缓存弹幕命中' }
  //     ];
  //   };

  //   try {
  //     const req = new MockRequest(urlPrefix + '/api/v2/comment/' + cachedAnime.links[0].id + '?format=json', { method: 'GET' });
  //     const res = await handleRequest(req);
  //     const body = await parseResponse(res);

  //     assert.equal(res.status, 200);
  //     assert.equal(body.count, 1);
  //     assert.equal(body.comments[0].m, '缓存弹幕命中');
  //     assert.equal(requestCount, 1);
  //     assert.equal(Globals.animes.length, 0);
  //     assert.equal(Globals.episodeIds.length, 0);
  //   } finally {
  //     TencentSource.prototype.getComments = originalTencentGetComments;
  //     Globals.commentCache = new Map();
  //   }
  // });
  // await t.test('GET /api/v2/bangumi/:id should prefer latest cached detail snapshot', async () => {
  //   resetSearchState();

  //   const oldAnime = {
  //     animeId: 500003,
  //     bangumiId: "500003",
  //     animeTitle: "旧缓存详情番剧",
  //     type: "tvseries",
  //     typeDescription: "TV",
  //     imageUrl: "https://example.com/old-poster.jpg",
  //     startDate: "2024-01-01T00:00:00.000Z",
  //     episodeCount: 1,
  //     rating: 0,
  //     isFavorited: true,
  //     source: "tencent",
  //     links: [
  //       { id: 32001, url: "https://v.qq.com/x/cover/cache-old/ep1.html", title: "【qq】 旧快照 第1集" }
  //     ]
  //   };

  //   const latestAnime = {
  //     ...oldAnime,
  //     animeTitle: "新缓存详情番剧",
  //     episodeCount: 2,
  //     links: [
  //       { id: 32002, url: "https://v.qq.com/x/cover/cache-new/ep1.html", title: "【qq】 新快照 第1集" },
  //       { id: 32003, url: "https://v.qq.com/x/cover/cache-new/ep2.html", title: "【qq】 新快照 第2集" }
  //     ]
  //   };

  //   Globals.searchCache.set("旧缓存详情番剧", {
  //     results: [createSearchResult(oldAnime)],
  //     details: [oldAnime],
  //     timestamp: Date.now() - 5_000
  //   });
  //   Globals.searchCache.set("新缓存详情番剧", {
  //     results: [createSearchResult(latestAnime)],
  //     details: [latestAnime],
  //     timestamp: Date.now()
  //   });

  //   const req = new MockRequest(urlPrefix + "/api/v2/bangumi/" + latestAnime.animeId, { method: "GET" });
  //   const res = await handleRequest(req);
  //   const body = await parseResponse(res);

  //   assert.equal(res.status, 200);
  //   assert.equal(body.success, true);
  //   assert.equal(body.bangumi.animeTitle, latestAnime.animeTitle);
  //   assert.equal(body.bangumi.episodes.length, 2);
  //   assert.equal(body.bangumi.episodes[0].episodeId, 32002);
  //   assert.equal(body.bangumi.episodes[1].episodeId, 32003);
  // });

  // await t.test('GET /api/v2/search/episodes should keep colliding cached details separated', async () => {
  //   resetSearchState();

  //   const renrenAnime = {
  //     animeId: 888,
  //     bangumiId: "123",
  //     animeTitle: "缓存冲突番剧A",
  //     type: "tvseries",
  //     typeDescription: "TV",
  //     imageUrl: "https://example.com/renren.jpg",
  //     startDate: "2024-01-01T00:00:00.000Z",
  //     episodeCount: 1,
  //     rating: 0,
  //     isFavorited: true,
  //     source: "renren",
  //     links: [
  //       { id: 33001, url: "renren://cache-a-ep1", title: "【renren】 第1集" }
  //     ]
  //   };

  //   const iqiyiAnime = {
  //     animeId: 123,
  //     bangumiId: "999",
  //     animeTitle: "缓存冲突番剧B",
  //     type: "tvseries",
  //     typeDescription: "TV",
  //     imageUrl: "https://example.com/iqiyi.jpg",
  //     startDate: "2024-01-01T00:00:00.000Z",
  //     episodeCount: 1,
  //     rating: 0,
  //     isFavorited: true,
  //     source: "iqiyi",
  //     links: [
  //       { id: 33002, url: "https://www.iqiyi.com/v_cache_b.html", title: "【qiyi】 第1集" }
  //     ]
  //   };

  //   const keyword = "缓存冲突测试";
  //   Globals.searchCache.set(keyword, {
  //     results: [createSearchResult(renrenAnime), createSearchResult(iqiyiAnime)],
  //     details: [renrenAnime, iqiyiAnime],
  //     timestamp: Date.now()
  //   });

  //   const req = new MockRequest(urlPrefix + "/api/v2/search/episodes?anime=" + encodeURIComponent(keyword), { method: "GET" });
  //   const res = await handleRequest(req);
  //   const body = await parseResponse(res);

  //   assert.equal(res.status, 200);
  //   assert.equal(body.success, true);
  //   assert.equal(body.animes.length, 2);

  //   const renrenResult = body.animes.find(item => item.animeId === renrenAnime.animeId);
  //   const iqiyiResult = body.animes.find(item => item.animeId === iqiyiAnime.animeId);

  //   assert.ok(renrenResult);
  //   assert.ok(iqiyiResult);
  //   assert.equal(renrenResult.episodes.length, 1);
  //   assert.equal(renrenResult.episodes[0].episodeId, renrenAnime.links[0].id);
  //   assert.equal(renrenResult.episodes[0].episodeTitle, renrenAnime.links[0].title);
  //   assert.equal(iqiyiResult.episodes.length, 1);
  //   assert.equal(iqiyiResult.episodes[0].episodeId, iqiyiAnime.links[0].id);
  //   assert.equal(iqiyiResult.episodes[0].episodeTitle, iqiyiAnime.links[0].title);
  // });

  // await t.test('GET /api/v2/search/episodes should ignore polluted global detail cache state', async () => {
  //   resetSearchState();

  //   const cachedAnime = {
  //     animeId: 700001,
  //     bangumiId: "700001",
  //     animeTitle: "全局污染回归番剧",
  //     type: "tvseries",
  //     typeDescription: "TV",
  //     imageUrl: "https://example.com/cache-correct.jpg",
  //     startDate: "2024-01-01T00:00:00.000Z",
  //     episodeCount: 1,
  //     rating: 0,
  //     isFavorited: true,
  //     source: "tencent",
  //     links: [
  //       { id: 34001, url: "https://v.qq.com/x/cover/cache-correct/ep1.html", title: "【qq】 正确第1集" }
  //     ]
  //   };

  //   const pollutedAnime = {
  //     ...cachedAnime,
  //     animeTitle: "错误污染番剧",
  //     links: [
  //       { id: 34999, url: "https://v.qq.com/x/cover/cache-polluted/ep1.html", title: "【qq】 错误第1集" }
  //     ]
  //   };

  //   const keyword = "全局污染测试";
  //   Globals.searchCache.set(keyword, {
  //     results: [createSearchResult(cachedAnime)],
  //     details: [cachedAnime],
  //     timestamp: Date.now()
  //   });
  //   Globals.requestAnimeDetailsMap = new Map([
  //     [String(cachedAnime.bangumiId), pollutedAnime],
  //     [String(cachedAnime.animeId), pollutedAnime]
  //   ]);

  //   try {
  //     const req = new MockRequest(urlPrefix + "/api/v2/search/episodes?anime=" + encodeURIComponent(keyword), { method: "GET" });
  //     const res = await handleRequest(req);
  //     const body = await parseResponse(res);

  //     assert.equal(res.status, 200);
  //     assert.equal(body.success, true);
  //     assert.equal(body.animes.length, 1);
  //     assert.equal(body.animes[0].animeId, cachedAnime.animeId);
  //     assert.equal(body.animes[0].episodes[0].episodeId, cachedAnime.links[0].id);
  //     assert.equal(body.animes[0].episodes[0].episodeTitle, cachedAnime.links[0].title);
  //   } finally {
  //     delete Globals.requestAnimeDetailsMap;
  //   }
  // });

  // await t.test('POST /api/v2/match should ignore polluted global anime details and use current search snapshot', async () => {
  //   resetSearchState();

  //   const correctLinks = Array.from({ length: 50 }, (_, index) => ({
  //     id: 35001 + index,
  //     url: `https://www.iqiyi.com/v_match_correct_${index + 1}.html`,
  //     title: `【qiyi】 太平年第${index + 1}集`
  //   }));

  //   const cachedAnime = {
  //     animeId: 700002,
  //     bangumiId: "700002",
  //     animeTitle: "太平年(2024)【TV】from iqiyi",
  //     type: "tvseries",
  //     typeDescription: "TV",
  //     imageUrl: "https://example.com/tp.jpg",
  //     startDate: "2024-01-01T00:00:00.000Z",
  //     episodeCount: 50,
  //     rating: 0,
  //     isFavorited: true,
  //     source: "iqiyi",
  //     links: correctLinks
  //   };

  //   const pollutedAnime = {
  //     ...cachedAnime,
  //     links: correctLinks.map(link => ({ ...link }))
  //   };
  //   pollutedAnime.links[41] = {
  //     id: 35999,
  //     url: "https://www.iqiyi.com/v_match_polluted_45.html",
  //     title: "【qiyi】 太平年第45集 金陵落日"
  //   };

  //   Globals.searchCache.set("太平年", {
  //     results: [createSearchResult(cachedAnime)],
  //     details: [cachedAnime],
  //     timestamp: Date.now()
  //   });
  //   Globals.animes = [pollutedAnime];

  //   const req = {
  //     url: urlPrefix + "/api/v2/match",
  //     async json() {
  //       return {
  //         fileName: "太平年 S01E42"
  //       };
  //     }
  //   };

  //   const res = await matchAnime(new URL(req.url), req, "127.0.0.1");
  //   const body = await parseResponse(res);

  //   assert.equal(res.status, 200);
  //   assert.equal(body.success, true);
  //   assert.equal(body.isMatched, true);
  //   assert.equal(body.matches.length, 1);
  //   assert.equal(body.matches[0].episodeId, cachedAnime.links[41].id);
  //   assert.equal(body.matches[0].episodeTitle, cachedAnime.links[41].title);
  // });

  // await t.test('GET /api/v2/search/anime should filter by request snapshot instead of collided runtime animeId state', async () => {
  //   resetSearchState();

  //   const originalTencentSearch = TencentSource.prototype.search;
  //   const originalTencentHandleAnimes = TencentSource.prototype.handleAnimes;
  //   const originalIqiyiSearch = IqiyiSource.prototype.search;
  //   const originalIqiyiHandleAnimes = IqiyiSource.prototype.handleAnimes;
  //   const originalSourceOrderArr = Array.isArray(Globals.envs.sourceOrderArr) ? [...Globals.envs.sourceOrderArr] : Globals.envs.sourceOrderArr;
  //   const originalEnableAnimeEpisodeFilter = Globals.envs.enableAnimeEpisodeFilter;
  //   const originalEpisodeTitleFilter = Globals.envs.episodeTitleFilter;
  //   const originalAnimeTitleFilter = Globals.envs.animeTitleFilter;

  //   const sharedAnimeId = 880001;
  //   const tencentAnime = {
  //     animeId: sharedAnimeId,
  //     bangumiId: "tx-880001",
  //     animeTitle: "同ID跨源番剧",
  //     type: "tvseries",
  //     typeDescription: "TV",
  //     imageUrl: "",
  //     startDate: "2024-01-01T00:00:00.000Z",
  //     episodeCount: 1,
  //     rating: 0,
  //     isFavorited: false,
  //     source: "tencent",
  //     links: [
  //       { url: "https://v.qq.com/x/cover/collision/ep1.html", title: "【qq】 正片第1集" }
  //     ]
  //   };
  //   const iqiyiAnime = {
  //     animeId: sharedAnimeId,
  //     bangumiId: "iqiyi-880001",
  //     animeTitle: "同ID跨源番剧",
  //     type: "tvseries",
  //     typeDescription: "TV",
  //     imageUrl: "",
  //     startDate: "2024-01-01T00:00:00.000Z",
  //     episodeCount: 1,
  //     rating: 0,
  //     isFavorited: false,
  //     source: "iqiyi",
  //     links: [
  //       { url: "https://www.iqiyi.com/v_collision_extra.html", title: "【qiyi】 花絮" }
  //     ]
  //   };

  //   Globals.envs.sourceOrderArr = ["tencent", "iqiyi"];
  //   Globals.envs.enableAnimeEpisodeFilter = true;
  //   Globals.envs.episodeTitleFilter = /花絮/;
  //   Globals.envs.animeTitleFilter = null;

  //   TencentSource.prototype.search = async () => [createSearchResult(tencentAnime)];
  //   TencentSource.prototype.handleAnimes = async (_results, _queryTitle, curAnimes, detailStore) => {
  //     curAnimes.push(createSearchResult(tencentAnime));
  //     addAnime(tencentAnime, detailStore);
  //   };
  //   IqiyiSource.prototype.search = async () => [createSearchResult(iqiyiAnime)];
  //   IqiyiSource.prototype.handleAnimes = async (_results, _queryTitle, curAnimes, detailStore) => {
  //     curAnimes.push(createSearchResult(iqiyiAnime));
  //     addAnime(iqiyiAnime, detailStore);
  //   };

  //   try {
  //     const req = new MockRequest(urlPrefix + "/api/v2/search/anime?keyword=" + encodeURIComponent("同ID跨源番剧"), { method: "GET" });
  //     const res = await searchAnime(new URL(req.url), null, null, new Map());
  //     const body = await parseResponse(res);

  //     assert.equal(res.status, 200);
  //     assert.equal(body.success, true);
  //     assert.equal(body.animes.length, 1);
  //     assert.equal(body.animes[0].animeId, tencentAnime.animeId);
  //     assert.equal(body.animes[0].source, tencentAnime.source);
  //     assert.equal(body.animes[0].animeTitle, tencentAnime.animeTitle);
  //   } finally {
  //     TencentSource.prototype.search = originalTencentSearch;
  //     TencentSource.prototype.handleAnimes = originalTencentHandleAnimes;
  //     IqiyiSource.prototype.search = originalIqiyiSearch;
  //     IqiyiSource.prototype.handleAnimes = originalIqiyiHandleAnimes;
  //     Globals.envs.sourceOrderArr = Array.isArray(originalSourceOrderArr) ? [...originalSourceOrderArr] : originalSourceOrderArr;
  //     Globals.envs.enableAnimeEpisodeFilter = originalEnableAnimeEpisodeFilter;
  //     Globals.envs.episodeTitleFilter = originalEpisodeTitleFilter;
  //     Globals.envs.animeTitleFilter = originalAnimeTitleFilter;
  //   }
  // });
  // await t.test('Test ai cilent', async () => {
  //   const ai = new AIClient({
  //     apiKey: 'xxxxxxxxxxxxxxxxxxxxx',
  //     baseURL: 'https://open.bigmodel.cn/api/paas/v4', // 换成任意兼容 OpenAI 协议的地址
  //     model: 'GLM-4.7-FlashX',
  //     systemPrompt: '回答尽量简洁',
  //   })

  //   // const answer = await ai.ask('你好')
  //   // console.log(answer);

  //   const status = await ai.verify()
  //   if (status.ok) {
  //     console.log('连接正常:', status)
  //   } else {
  //     console.log('连接失败:', status.error)
  //   }
  // });

  // await t.test('GET tencent danmu', async () => {
  //   const res = await tencentSource.getComments("http://v.qq.com/x/cover/rjae621myqca41h/j0032ubhl9s.html", "qq");
  //   assert(res.length > 2, `Expected res.length > 2, but got ${res.length}`);
  // });

  // await t.test('GET tencent danmu segments', async () => {
  //   const res = await tencentSource.getComments("http://v.qq.com/x/cover/rjae621myqca41h/j0032ubhl9s.html", "qq", true);
  //   assert(res.type === "qq", `Expected res.type === "qq", but got ${res.type === "qq"}`);
  //   assert(res.segmentList.length > 2, `Expected res.segmentList.length > 2, but got ${res.length}`);
  // });

  // await t.test('GET tencent segment danmu', async () => {
  //   const segment = Segment.fromJson({
  //     "type": "qq",
  //     "segment_start": 0,
  //     "segment_end": 60,
  //     "url": "https://dm.video.qq.com/barrage/segment/j0032ubhl9s/t/v1/30000/60000"
  //   });
  //   const res = await tencentSource.getSegmentComments(segment);
  //   assert(res.length > 2, `Expected res.length > 2, but got ${res.length}`);
  // });

  // await t.test('GET iqiyi danmu', async () => {
  //   const res = await iqiyiSource.getComments("https://www.iqiyi.com/v_1ftv9n1m3bg.html", "qiyi");
  //   assert(res.length > 2, `Expected res.length > 2, but got ${res.length}`);
  // });

  // await t.test('GET iqiyi danmu segments', async () => {
  //   const res = await iqiyiSource.getComments("https://www.iqiyi.com/v_1ftv9n1m3bg.html", "qiyi", true);
  //   assert(res.type === "qiyi", `Expected res.type === "qiyi", but got ${res.type === "qiyi"}`);
  //   assert(res.segmentList.length > 2, `Expected res.segmentList.length > 2, but got ${res.length}`);
  // });

  // await t.test('GET iqiyi segment danmu', async () => {
  //   const segment = Segment.fromJson({
  //     "type": "qiyi",
  //     "segment_start": 0,
  //     "segment_end": 60,
  //     "url": "https://cmts.iqiyi.com/bullet/80/00/5284367795028000_300_4.z?rn=0.0123456789123456&business=danmu&is_iqiyi=true&is_video_page=true&tvid=5284367795028000&albumid=2524115110632101&categoryid=2&qypid=010102101000000000"
  //   });
  //   const res = await iqiyiSource.getSegmentComments(segment);
  //   assert(res.length > 2, `Expected res.length > 2, but got ${res.length}`);
  // });

  // await t.test('GET mango danmu', async () => {
  //   const res = await mangoSource.getComments("https://www.mgtv.com/b/771610/23300622.html", "imgo");
  //   assert(res.length > 2, `Expected res.length > 2, but got ${res.length}`);
  // });

  // await t.test('GET mango danmu segments', async () => {
  //   const res = await mangoSource.getComments("https://www.mgtv.com/b/771610/23300622.html", "imgo", true);
  //   assert(res.type === "imgo", `Expected res.type === "imgo", but got ${res.type}`);
  //   assert(res.segmentList.length >= 0, `Expected res.segmentList.length >= 0, but got ${res.segmentList.length}`);
  // });

  // await t.test('GET mango segment danmu', async () => {
  //   const segment = Segment.fromJson({
  //     "type": "imgo",
  //     "segment_start": 0,
  //     "segment_end": 60,
  //     "url": "https://bullet-ali.hitv.com/bullet/tx/2025/12/14/011640/23300622/23.json"
  //   });
  //   const res = await mangoSource.getSegmentComments(segment);
  //   assert(res.length > 2, `Expected res.length > 2, but got ${res.length}`);
  // });

  // await t.test('GET bilibili danmu', async () => {
  //   const res = await bilibiliSource.getComments("https://www.bilibili.com/bangumi/play/ep1231564", "bilibili1");
  //   assert(res.length > 2, `Expected res.length > 2, but got ${res.length}`);
  // });

  // await t.test('GET bilibili danmu segments', async () => {
  //   const res = await bilibiliSource.getComments("https://www.bilibili.com/bangumi/play/ep1231564", "bilibili1", true);
  //   assert(res.type === "bilibili1", `Expected res.type === "bilibili1", but got ${res.type}`);
  //   assert(res.segmentList.length >= 0, `Expected res.segmentList.length >= 0, but got ${res.segmentList.length}`);
  // });

  // await t.test('GET bilibili segment danmu', async () => {
  //   const segment = Segment.fromJson({
  //     "type": "bilibili1",
  //     "segment_start": 0,
  //     "segment_end": 60,
  //     "url": "https://api.bilibili.com/x/v2/dm/web/seg.so?type=1&oid=32131450212&segment_index=2"
  //   });
  //   const res = await bilibiliSource.getSegmentComments(segment);
  //   assert(res.length >= 0, `Expected res.length >= 0, but got ${res.length}`);
  // });

  // await t.test('GET youku danmu', async () => {
  //   const res = await youkuSource.getComments("https://v.youku.com/v_show/id_XNjQ3ODMyNjU3Mg==.html");
  //   assert(res.length > 2, `Expected res.length > 2, but got ${res.length}`);
  // });

  // await t.test('GET youku danmu segments', async () => {
  //   const res = await youkuSource.getComments("https://v.youku.com/v_show/id_XNjQ3ODMyNjU3Mg==.html", "youku", true);
  //   assert(res.type === "youku", `Expected res.type === "youku", but got ${res.type === "youku"}`);
  //   assert(res.segmentList.length >= 0, `Expected res.segmentList.length >= 0, but got ${res.segmentList.length}`);
  // });

  // await t.test('GET youku segment danmu', async () => {
  //   const segment = Segment.fromJson({
  //     "type": "youku",
  //     "segment_start": 0,
  //     "segment_end": 60,
  //     "url": "https://acs.youku.com/h5/mopen.youku.danmu.list/1.0/?jsv=2.5.6&appKey=24679788&t=1765980205381&sign=355caad7d41ec0bf445cce48fce4d93e&api=mopen.youku.danmu.list&v=1.0&type=originaljson&dataType=jsonp&timeout=20000&jsonpIncPrefix=utility",
  //     "data": "{\"ctime\":1765980205380,\"ctype\":10004,\"cver\":\"v1.0\",\"guid\":\"JqbJIT/Q0XMCAXPAGpb9gBcg\",\"mat\":0,\"mcount\":1,\"pid\":0,\"sver\":\"3.1.0\",\"type\":1,\"vid\":\"XNjQ3ODMyNjU3Mg==\",\"msg\":\"eyJjdGltZSI6MTc2NTk4MDIwNTM4MCwiY3R5cGUiOjEwMDA0LCJjdmVyIjoidjEuMCIsImd1aWQiOiJKcWJKSVQvUTBYTUNBWFBBR3BiOWdCY2ciLCJtYXQiOjAsIm1jb3VudCI6MSwicGlkIjowLCJzdmVyIjoiMy4xLjAiLCJ0eXBlIjoxLCJ2aWQiOiJYTmpRM09ETXlOalUzTWc9PSJ9\",\"sign\":\"b94e1d2cf6dc1ffcf80845b0ea82b7ef\"}",
  //     "_m_h5_tk": "d12df59d06f2830de1c681e04285a895_1765985058907",
  //     "_m_h5_tk_enc": "082c6cbbad97b5b48b7798a51933bbfa"
  //   });
  //   const res = await youkuSource.getSegmentComments(segment);
  //   assert(res.length >= 0, `Expected res.length >= 0, but got ${res.length}`);
  // });

  // await t.test('GET migu danmu', async () => {
  //   const res = await miguSource.getComments("https://www.miguvideo.com/p/detail/725117610", "migu");
  //   assert(res.length > 2, `Expected res.length > 2, but got ${res.length}`);
  // });

  // await t.test('GET migu danmu segments', async () => {
  //   const res = await miguSource.getComments("https://www.miguvideo.com/p/detail/725117610", "migu", true);
  //   console.log(res.segmentList);
  //   assert(res.type === "migu", `Expected res.type === "migu", but got ${res.type === "migu"}`);
  //   assert(res.segmentList.length >= 0, `Expected res.segmentList.length >= 0, but got ${res.segmentList.length}`);
  // });

  // await t.test('GET migu segment danmu', async () => {
  //   const segment = Segment.fromJson({
  //     type: 'migu',
  //     segment_start: 0,
  //     segment_end: 300,
  //     url: 'https://webapi.miguvideo.com/gateway/live_barrage/videox/barrage/v2/list/760834922/760835542/0/30/020',
  //   });
  //   const res = await miguSource.getSegmentComments(segment);
  //   assert(res.length >= 0, `Expected res.length >= 0, but got ${res.length}`);
  // });

  // await t.test('GET sohu danmu', async () => {
  //   const res = await sohuSource.getComments("https://film.sohu.com/album/8345543.html");
  //   assert(res.length > 2, `Expected res.length > 2, but got ${res.length}`);
  // });

  // await t.test('GET sohu danmu segments', async () => {
  //   const res = await sohuSource.getComments("https://film.sohu.com/album/8345543.html", "sohu", true);
  //   assert(res.type === "sohu", `Expected res.type === "sohu", but got ${res.type === "sohu"}`);
  //   assert(res.segmentList.length >= 0, `Expected res.segmentList.length >= 0, but got ${res.segmentList.length}`);
  // });

  // await t.test('GET sohu segment danmu', async () => {
  //   const segment = Segment.fromJson({
  //     type: 'sohu',
  //     segment_start: 3000,
  //     segment_end: 3300,
  //     url: 'https://api.danmu.tv.sohu.com/dmh5/dmListAll?act=dmlist_v2&vid=2547437&aid=8345543&pct=2&time_begin=3000&time_end=3300&dct=1&request_from=h5_js',
  //   });
  //   const res = await sohuSource.getSegmentComments(segment);
  //   assert(res.length >= 0, `Expected res.length >= 0, but got ${res.length}`);
  // });

  // await t.test('GET leshi danmu', async () => {
  //   const res = await leshiSource.getComments("https://www.le.com/ptv/vplay/1578861.html");
  //   assert(res.length > 2, `Expected res.length > 2, but got ${res.length}`);
  // });

  // await t.test('GET leshi danmu segments', async () => {
  //   const res = await leshiSource.getComments("https://www.le.com/ptv/vplay/1578861.html", "leshi", true);
  //   assert(res.type === "leshi", `Expected res.type === "leshi", but got ${res.type === "leshi"}`);
  //   assert(res.segmentList.length >= 0, `Expected res.segmentList.length >= 0, but got ${res.segmentList.length}`);
  // });

  // await t.test('GET leshi segment danmu', async () => {
  //   const segment = Segment.fromJson({
  //     type: 'leshi',
  //     segment_start: 1800,
  //     segment_end: 2100,
  //     url: 'https://hd-my.le.com/danmu/list?vid=1578861&start=1800&end=2100&callback=vjs_1768494351290',
  //   });
  //   const res = await leshiSource.getSegmentComments(segment);
  //   assert(res.length >= 0, `Expected res.length >= 0, but got ${res.length}`);
  // });

  // await t.test('GET xigua danmu', async () => {
  //   const res = await xiguaSource.getComments("https://m.ixigua.com/video/6551333775337325060", "xigua");
  //   assert(res.length > 2, `Expected res.length > 2, but got ${res.length}`);
  // });

  // await t.test('GET xigua danmu segments', async () => {
  //   const res = await xiguaSource.getComments("https://m.ixigua.com/video/6551333775341519368", "xigua", true);
  //   assert(res.type === "xigua", `Expected res.type === "xigua", but got ${res.type === "xigua"}`);
  //   assert(res.segmentList.length >= 0, `Expected res.segmentList.length >= 0, but got ${res.segmentList.length}`);
  // });

  // await t.test('GET xigua segment danmu', async () => {
  //   const segment = Segment.fromJson({
  //     type: 'xigua',
  //     segment_start: 1200000,
  //     segment_end: 1500000,
  //     url: 'https://ib.snssdk.com/vapp/danmaku/list/v1/?item_id=6551333775341519368&start_time=1200000&end_time=1500000&format=json'
  //   });
  //   const res = await xiguaSource.getSegmentComments(segment);
  //   assert(res.length >= 0, `Expected res.length >= 0, but got ${res.length}`);
  // });

  // await t.test('GET maiduidui danmu', async () => {
  //   const res = await maiduiduiSource.getComments("https://www.mddcloud.com.cn/video/ff8080817410d5a5017490f5f4d311de.html?num=2&uuid=ff8080817410d5a5017490f5f4d311e0", "maiduidui");
  //   assert(res.length > 2, `Expected res.length > 2, but got ${res.length}`);
  // });

  // await t.test('GET maiduidui danmu segments', async () => {
  //   const res = await maiduiduiSource.getComments("https://www.mddcloud.com.cn/video/ff8080817410d5a5017490f5f4d311de.html?num=2&uuid=ff8080817410d5a5017490f5f4d311e0", "maiduidui", true);
  //   console.log(res.segmentList);
  //   assert(res.type === "maiduidui", `Expected res.type === "maiduidui", but got ${res.type === "maiduidui"}`);
  //   assert(res.segmentList.length >= 0, `Expected res.segmentList.length >= 0, but got ${res.segmentList.length}`);
  // });

  // await t.test('GET maiduidui segment danmu', async () => {
  //   const segment = Segment.fromJson({
  //     type: 'maiduidui',
  //     segment_start: 120,
  //     segment_end: 180,
  //     url: 'https://www.mddcloud.com.cn/video/ff8080817410d5a5017490f5f4d311de.html?num=2&uuid=ff8080817410d5a5017490f5f4d311e0'
  //   });
  //   const res = await maiduiduiSource.getSegmentComments(segment);
  //   assert(res.length >= 0, `Expected res.length >= 0, but got ${res.length}`);
  // });

  // await t.test('GET aiyifan danmu', async () => {
  //   const res = await aiyifanSource.getComments("https://www.yfsp.tv/play/E4si52uysIH?id=dpK7e0uLKe2", "aiyifan");
  //   assert(res.length > 2, `Expected res.length > 2, but got ${res.length}`);
  // });

  // await t.test('GET aiyifan danmu segments', async () => {
  //   const res = await aiyifanSource.getComments("https://www.yfsp.tv/play/E4si52uysIH?id=dpK7e0uLKe2", "aiyifan", true);
  //   console.log(res.segmentList);
  //   assert(res.type === "aiyifan", `Expected res.type === "aiyifan", but got ${res.type === "aiyifan"}`);
  //   assert(res.segmentList.length >= 0, `Expected res.segmentList.length >= 0, but got ${res.segmentList.length}`);
  // });

  // await t.test('GET aiyifan segment danmu', async () => {
  //   const segment = Segment.fromJson({
  //     type: 'aiyifan',
  //     segment_start: 0,
  //     segment_end: 0,
  //     url: 'https://app-m10.tripdata.app/api/video/getBarrage?uniqueKey=https://www.yfsp.tv/play/E4si52uysIH?id=dpK7e0uLKe2'
  //   });
  //   const res = await aiyifanSource.getSegmentComments(segment);
  //   assert(res.length >= 0, `Expected res.length >= 0, but got ${res.length}`);
  // });

  // await t.test('GET hongguo danmu', async () => {
  //   const episodeId = 'hongguo:v1:series-1:vid-1:60';
  //   const originalFetchCommentWindow = hongguoSource.fetchCommentWindow;
  //   hongguoSource.fetchCommentWindow = async (_info, startMs) => ({
  //     comments: startMs === 0
  //       ? [{ commentId: 'comment-1', offsetMs: 1500, text: 'first', diggCount: 7 }]
  //       : [
  //           { commentId: 'comment-1', offsetMs: 1500, text: 'first', diggCount: 7 },
  //           { commentId: 'comment-2', offsetMs: 31500, text: 'second', diggCount: 3 },
  //         ],
  //     nextStart: startMs + 30000,
  //     cursor: `cursor-${startMs}`,
  //     hasMore: true,
  //   });
  //   try {
  //     const res = await hongguoSource.getComments(episodeId, 'hongguo');
  //     assert.equal(res.length, 2);
  //     assert.deepEqual(res.map((item) => item.t), [1.5, 31.5]);
  //     assert.match(res[0].p, /\[hongguo\]$/);
  //   } finally {
  //     hongguoSource.fetchCommentWindow = originalFetchCommentWindow;
  //   }
  // });

  // await t.test('GET hongguo danmu segments', async () => {
  //   const episodeId = 'hongguo:v1:series-1:vid-1:60';
  //   const res = await hongguoSource.getComments(episodeId, 'hongguo', true);
  //   assert.equal(res.type, 'hongguo');
  //   assert.equal(res.duration, 60);
  //   assert.equal(res.segmentList.length, 2);
  //   assert.notEqual(res.segmentList[0].url, res.segmentList[1].url);
  // });

  // await t.test('GET hongguo segment danmu', async () => {
  //   const originalFetchCommentWindow = hongguoSource.fetchCommentWindow;
  //   hongguoSource.fetchCommentWindow = async () => ({
  //     comments: [
  //       { commentId: 'before', offsetMs: 29999, text: 'before', diggCount: 0 },
  //       { commentId: 'inside', offsetMs: 31500, text: 'inside', diggCount: 2 },
  //       { commentId: 'after', offsetMs: 60000, text: 'after', diggCount: 0 },
  //     ],
  //     nextStart: 60000,
  //     cursor: '',
  //     hasMore: false,
  //   });
  //   try {
  //     const segment = Segment.fromJson({
  //       type: 'hongguo',
  //       segment_start: 30,
  //       segment_end: 60,
  //       url: 'hongguo:v1:series-1:vid-1:60#segment=30',
  //     });
  //     const res = await hongguoSource.getSegmentComments(segment);
  //     assert.equal(res.length, 1);
  //     assert.equal(res[0].m, 'inside');
  //     assert.equal(res[0].t, 31.5);
  //   } finally {
  //     hongguoSource.fetchCommentWindow = originalFetchCommentWindow;
  //   }
  // });

  // await t.test('Hongguo player URL should resolve the exact episode', async () => {
  //   const playerUrl = 'https://hongguoduanju.com/player/7572458140411628568/7572460055539223614';
  //   assert.deepEqual(parseHongguoPlayerUrl(playerUrl), {
  //     seriesId: '7572458140411628568',
  //     vid: '7572460055539223614',
  //   });

  //   const source = new HongguoSource();
  //   let requestedSeriesId = '';
  //   let detailRequests = 0;
  //   source.getEpisodes = async (seriesId) => {
  //     detailRequests++;
  //     requestedSeriesId = seriesId;
  //     return {
  //       episodes: [
  //         { index: 1, vid: '7572459982168280126', duration: 150 },
  //         { index: 2, vid: '7572460055539223614', duration: 119 },
  //       ],
  //       imageUrl: '',
  //     };
  //   };

  //   const segments = await source.getComments(playerUrl, 'hongguo', true);
  //   assert.equal(requestedSeriesId, '7572458140411628568');
  //   assert.equal(segments.duration, 119);
  //   assert.equal(segments.segmentList.length, 4);
  //   assert.equal(
  //     segments.segmentList[0].url,
  //     'hongguo:v1:7572458140411628568:7572460055539223614:119#segment=0',
  //   );

  //   source.fetchCommentWindow = async (info) => {
  //     assert.equal(info.vid, '7572460055539223614');
  //     return {
  //       comments: [{ commentId: 'link-comment', offsetMs: 1500, text: '链接弹幕', diggCount: 2 }],
  //       nextStart: 119000,
  //       cursor: '',
  //       hasMore: false,
  //     };
  //   };
  //   const comments = await source.getComments(playerUrl, 'hongguo');
  //   assert.equal(detailRequests, 1);
  //   assert.equal(comments.length, 1);
  //   assert.equal(comments[0].m, '链接弹幕');
  // });

  // await t.test('GET comments by Hongguo player URL should use resolved vid', async () => {
  //   const seriesId = '7572458140411628568';
  //   const vid = '7572460055539223614';
  //   const playerUrl = `https://hongguoduanju.com/player/${seriesId}/${vid}`;
  //   const requestedUrls = [];

  //   const response = await withMockFetch(async (url) => {
  //     requestedUrls.push(String(url));
  //     if (String(url).includes('/novel/player/multi_video_detail/v1/')) {
  //       return mockJsonResponse({
  //         code: 0,
  //         data: {
  //           [seriesId]: {
  //             video_data: {
  //               video_list: [{ vid_index: 1, vid, duration: 119 }],
  //             },
  //           },
  //         },
  //       }, String(url));
  //     }
  //     if (String(url).includes(`/novel/commentapi/comment/list/${vid}/v1/`)) {
  //       return mockJsonResponse({
  //         code: 0,
  //         data: {
  //           data_list: [{
  //             comment: {
  //               comment_id: 'route-comment',
  //               common: { content: { text: '路由弹幕' } },
  //               expand: { offset_time: 1500 },
  //               stat: { digg_count: 3 },
  //             },
  //           }],
  //           common_list_info: { cursor: '', has_more: false },
  //           extra: { next_query_danmaku_list_time: 119000 },
  //         },
  //       }, String(url));
  //     }
  //     throw new Error(`Unexpected Hongguo request: ${url}`);
  //   }, () => getCommentByUrl(playerUrl, 'json', false));

  //   const body = await parseResponse(response);
  //   assert.equal(body.count, 1);
  //   assert.equal(body.comments[0].m, '路由弹幕');
  //   assert(requestedUrls.some((url) => url.includes('/novel/player/multi_video_detail/v1/')));
  //   assert(requestedUrls.some((url) => url.includes(`/novel/commentapi/comment/list/${vid}/v1/`)));
  // });

  // await t.test('GET other_server danmu', async () => {
  //   const res = await otherSource.getComments("https://www.bilibili.com/bangumi/play/ep1231564");
  //   assert(res.length > 2, `Expected res.length > 2, but got ${res.length}`);
  // });

  // await t.test('Hanjutv warmup should retry after failure and share concurrent promise', async () => {
  //   const source = new HanjutvSource();
  //   let attempts = 0;
  //   let finishFirst;
  //   source.buildMobileHeaders = async () => ({ uid: 'stable-uid', headers: {} });
  //   source.warmupMobileIdentity = async () => {
  //     attempts++;
  //     if (attempts === 1) return new Promise(resolve => { finishFirst = resolve; });
  //     return true;
  //   };

  //   const concurrent = [source.ensureMobileIdentityWarmed(), source.ensureMobileIdentityWarmed()];
  //   await new Promise(resolve => setImmediate(resolve));
  //   assert.equal(attempts, 1);
  //   finishFirst(false);
  //   await Promise.all(concurrent);
  //   await source.ensureMobileIdentityWarmed();
  //   await source.ensureMobileIdentityWarmed();
  //   assert.equal(attempts, 2);
  // });

  // await t.test('Hanjutv details should stay fully parallel and preserve candidate order', async () => {
  //   const source = new HanjutvSource();
  //   const candidates = Array.from({ length: 6 }, (_, index) => ({ sid: `sid-${index}`, name: `顺序测试剧${index}` }));
  //   const resolvers = new Map();
  //   const started = [];
  //   const previous = { animes: Globals.animes, episodeIds: Globals.episodeIds, episodeNum: Globals.episodeNum };
  //   Globals.animes = [];
  //   Globals.episodeIds = [];
  //   Globals.episodeNum = 10001;
  //   source.buildAnimePayload = anime => new Promise(resolve => {
  //     started.push(anime.sid);
  //     resolvers.set(anime.sid, resolve);
  //   });
  //   source.sortAndPushAnimesByYear = (items, target) => target.push(...items);

  //   try {
  //     const current = [];
  //     const task = source.handleAnimes(candidates, '顺序测试剧', current, new Map());
  //     await new Promise(resolve => setImmediate(resolve));
  //     assert.deepEqual(started, candidates.map(item => item.sid));
  //     [...candidates].reverse().forEach(anime => {
  //       const index = candidates.indexOf(anime);
  //       resolvers.get(anime.sid)({
  //         summary: { animeId: 900000 + index, bangumiId: String(900000 + index), animeTitle: anime.name, type: '韩剧', typeDescription: '韩剧', imageUrl: '', startDate: '2025-01-01T00:00:00Z', episodeCount: 1, rating: 0, isFavorited: true, source: 'hanjutv' },
  //         links: [{ name: '第1集', url: `hxq:${anime.sid}`, title: '【hanjutv】 第1集' }],
  //       });
  //     });
  //     const expected = candidates.map(item => item.name);
  //     assert.deepEqual((await task).map(item => item.animeTitle), expected);
  //     assert.deepEqual(current.map(item => item.animeTitle), expected);
  //     assert.deepEqual(Globals.animes.map(item => item.animeTitle), expected);
  //   } finally {
  //     Globals.animes = previous.animes;
  //     Globals.episodeIds = previous.episodeIds;
  //     Globals.episodeNum = previous.episodeNum;
  //   }
  // });

  // await t.test('Hanjutv should merge only exact titles and disambiguate duplicate names', async () => {
  //   const source = new HanjutvSource();
  //   const getMergedPairs = (keyword, s5Items, tvItems) => source
  //     .mergeSearchCandidates(keyword, s5Items, tvItems)
  //     .resultList
  //     .filter(item => item._variant === 'merged')
  //     .map(item => [item.sid, item.tvSid])
  //     .sort((left, right) => left[0].localeCompare(right[0]));

  //   const taxi = source.mergeSearchCandidates('模范出租车', [
  //     { sid: 's3', name: '模范出租车3' },
  //     { sid: 's2', name: '模范出租车2' },
  //   ], [
  //     { sid: 't2', name: '模范出租车2' },
  //     { sid: 't3', name: '模范出租车3' },
  //   ]).resultList.filter(item => item._variant === 'merged');
  //   assert.deepEqual(taxi.map(item => [item.name, item.tvSid]), [
  //     ['模范出租车3', 't3'],
  //     ['模范出租车2', 't2'],
  //   ]);

  //   const duplicate = source.mergeSearchCandidates('配对游戏', [
  //     { sid: 's-new', name: '配对游戏', playMode: 100, publishTime: '2025-01-01', lastSerialNo: 6 },
  //     { sid: 's-old', name: '配对游戏', playMode: 101, publishTime: '2024-01-01', lastSerialNo: 63 },
  //   ], [
  //     { sid: 't-old', name: '配对游戏', playMode: 101, publishTime: '2024-01-01', lastSerialNo: 63 },
  //     { sid: 't-new', name: '配对游戏', playMode: 100, publishTime: '2025-01-01', lastSerialNo: 6 },
  //   ]).resultList.filter(item => item._variant === 'merged');
  //   assert.deepEqual(duplicate.map(item => item.tvSid), ['t-new', 't-old']);

  //   const partialS5 = [
  //     { sid: 's-unknown', name: '同名剧', playMode: 100, category: 1 },
  //     { sid: 's-2025', name: '同名剧', playMode: 100, publishTime: '2025-01-01', category: 1 },
  //   ];
  //   const datedTv = [
  //     { sid: 't-2025', name: '同名剧', playMode: 100, publishTime: '2025-01-01', category: 1 },
  //   ];
  //   for (const s5Order of [partialS5, [...partialS5].reverse()]) {
  //     assert.deepEqual(getMergedPairs('同名剧', s5Order, datedTv), [['s-2025', 't-2025']]);
  //   }

  //   const ambiguousS5 = [
  //     { sid: 's-a', name: '歧义剧', playMode: 100, category: 1 },
  //     { sid: 's-b', name: '歧义剧', playMode: 100, category: 1 },
  //   ];
  //   const ambiguousTv = [{ sid: 't-only', name: '歧义剧', playMode: 100, category: 1 }];
  //   assert.deepEqual(getMergedPairs('歧义剧', ambiguousS5, ambiguousTv), []);
  //   assert.deepEqual(getMergedPairs('歧义剧', [...ambiguousS5].reverse(), ambiguousTv), []);

  //   assert.deepEqual(getMergedPairs('待播剧', [
  //     { sid: 's-upcoming', name: '待播剧', playMode: 100, category: 1 },
  //   ], [
  //     { sid: 't-upcoming', name: '待播剧', playMode: 100, category: 1 },
  //   ]), [['s-upcoming', 't-upcoming']]);

  //   const eliminationS5 = [
  //     { sid: 's-known', name: '排除剧', playMode: 100, publishTime: '2025-01-01', category: 1 },
  //     { sid: 's-left', name: '排除剧', playMode: 100, category: 1 },
  //   ];
  //   const eliminationTv = [
  //     { sid: 't-left', name: '排除剧', playMode: 100, category: 1 },
  //     { sid: 't-known', name: '排除剧', playMode: 100, publishTime: '2025-01-01', category: 1 },
  //   ];
  //   const expectedEliminationPairs = [['s-known', 't-known'], ['s-left', 't-left']];
  //   for (const s5Order of [eliminationS5, [...eliminationS5].reverse()]) {
  //     for (const tvOrder of [eliminationTv, [...eliminationTv].reverse()]) {
  //       assert.deepEqual(getMergedPairs('排除剧', s5Order, tvOrder), expectedEliminationPairs);
  //     }
  //   }
  // });

  // await t.test('Hanjutv should parse search-pair years without confusing seconds and milliseconds', () => {
  //   const source = new HanjutvSource();
  //   assert.equal(source.getSearchPairYear({ publishTime: 888768000000 }), 1998);
  //   assert.equal(source.getSearchPairYear({ publishTime: '956678400000' }), 2000);
  //   assert.equal(source.getSearchPairYear({ publishTime: 1735689600 }), 2025);
  //   assert.equal(source.getSearchPairYear({ publishTime: '20250101' }), 2025);
  //   assert.equal(source.getSearchPairYear({ releaseTime: '2025-07-11T00:00:00Z' }), 2025);
  //   assert.equal(source.getSearchPairYear({ publishTime: 0, searchMemo: '1998·韩剧·敬请期待' }), 1998);
  //   assert.equal(source.getSearchPairYear({ publishTime: 'not-a-date' }), null);
  //   assert.equal(source.getSearchPairYear({ publishTime: 253402300800000 }), null);

  //   assert.equal(source.isMergeableSearchPair(
  //     { name: '千禧剧', publishTime: 974788882000 },
  //     { name: '千禧剧', publishTime: 974820151000 },
  //   ), true);
  // });

  // await t.test('GET hanjutv search', async () => {
  //   const res = await hanjutvSource.search("犯罪现场Zero");
  //   assert(res.length > 0, `Expected res.length > 0, but got ${res.length}`);
  // });

  // await t.test('GET hanjutv detail', async () => {
  //   const res = await hanjutvSource.getDetail("Tc9lkfijFSDQ8SiUCB6T");
  //   // assert(res.length > 0, `Expected res.length > 0, but got ${res.length}`);
  // });

  // await t.test('GET hanjutv episodes', async () => {
  //   const res = await hanjutvSource.getEpisodes("4EuRcD6T6y8XEQePtDsf");
  //   assert(res.length > 0, `Expected res.length > 0, but got ${res.length}`);
  // });

  // await t.test('GET hanjutv danmu', async () => {
  //   const res = await hanjutvSource.getEpisodeDanmu("12tY0Ktjzu5TCBrfTolNO");
  //   assert(res.length > 0, `Expected res.length > 0, but got ${res.length}`);
  // });

  // await t.test('GET hanjutv danmu segments', async () => {
  //   const res = await hanjutvSource.getComments("12tY0Ktjzu5TCBrfTolNO", "hanjutv", true);
  //   console.log(res);
  //   assert(res.type === "hanjutv", `Expected res.type === "hanjutv", but got ${res.type === "hanjutv"}`);
  //   assert(res.segmentList.length >= 0, `Expected res.segmentList.length >= 0, but got ${res.segmentList.length}`);
  // });

  // await t.test('GET hanjutv segment danmu', async () => {
  //   const segment = Segment.fromJson({
  //     "type": "hanjutv",
  //     "segment_start": 0,
  //     "segment_end": 30000,
  //     "url": "12tY0Ktjzu5TCBrfTolNO"
  //   });
  //   const res = await hanjutvSource.getSegmentComments(segment);
  //   assert(res.length >= 0, `Expected res.length >= 0, but got ${res.length}`);
  // });

  // await t.test('GET bahamut search', async () => {
  //   const res = await bahamutSource.search("胆大党");
  //   assert(res.length > 0, `Expected res.length > 0, but got ${res.length}`);
  // });

  // await t.test('GET bahamut episodes', async () => {
  //   const res = await bahamutSource.getEpisodes("44243");
  //   assert(res.anime.episodes[0].length > 0, `Expected res.length > 0, but got ${res.length}`);
  // });

  // await t.test('GET bahamut danmu', async () => {
  //   const res = await bahamutSource.getComments("44453");
  //   assert(res.length > 0, `Expected res.length > 0, but got ${res.length}`);
  // });

  // await t.test('GET bahamut danmu segments', async () => {
  //   const res = await bahamutSource.getComments("44453", "bahamut", true);
  //   console.log(res);
  //   assert(res.type === "bahamut", `Expected res.type === "bahamut", but got ${res.type === "bahamut"}`);
  //   assert(res.segmentList.length >= 0, `Expected res.segmentList.length >= 0, but got ${res.segmentList.length}`);
  // });

  // await t.test('GET bahamut segment danmu', async () => {
  //   const segment = Segment.fromJson({
  //     "type": "bahamut",
  //     "segment_start": 0,
  //     "segment_end": 30000,
  //     "url": "44453"
  //   });
  //   const res = await bahamutSource.getSegmentComments(segment);
  //   assert(res.length >= 0, `Expected res.length >= 0, but got ${res.length}`);
  // });

  // // 测试Animeko源
  // await t.test('Animeko Source Search', async () => {
  //   const source = new AnimekoSource();
  //   const result = await source.search("我们不可能成为恋人！绝对不行。 (※似乎可行？)");
  //   console.log(JSON.stringify(result, null, 2));
  //   assert(result.length > 0);
  //
  //   const curAnimes = []; 
  //   await source.handleAnimes(result, "我们不可能成为恋人！绝对不行。 (※似乎可行？)", curAnimes);
  //   assert(curAnimes.length > 0);
  //   
  //   const animeId = result[0].id;
  //   const episodes = await source.getEpisodes(animeId);
  //   
  //   if (episodes && episodes.length > 0) {
  //       const firstEp = episodes.find(e => e.type === 0) || episodes[0];
  //       const testId = firstEp.id;
  //       
  //       console.log(`Testing getSegmentComments with ID: ${testId}`);
  //       
  //       const segment = { 
  //           url: String(testId),
  //           type: 'animeko'
  //       };
  //       
  //       const danmu = await source.getSegmentComments(segment);
  //       
  //       console.log("Danmu count:", danmu ? danmu.length : 0);
  //       assert(Array.isArray(danmu));
  //       
  //       if (danmu.length > 0) {
  //           assert(danmu[0].p !== undefined);
  //           assert(danmu[0].m !== undefined);
  //       }
  //   }
  // });

  // await t.test('GET realistic danmu', async () => {
  //   // tencent
  //   // const keyword = "子夜归";
  //   // iqiyi
  //   // const keyword = "赴山海";
  //   // mango
  //   // const keyword = "锦月如歌";
  //   // bilibili
  //   // const keyword = "国王排名";
  //   // youku
  //   // const keyword = "黑白局";
  //   // renren
  //   // const keyword = "瑞克和莫蒂";
  //   // hanjutv
  //   // const keyword = "请回答1988";
  //   // bahamut
  //   const keyword = "胆大党";
  //
  //   const searchUrl = new URL(`${urlPrefix}/${token}/api/v2/search/anime?keyword=${keyword}`);
  //   const searchRes = await searchAnime(searchUrl);
  //   const searchData = await searchRes.json();
  //   assert(searchData.animes.length > 0, `Expected searchData.animes.length > 0, but got ${searchData.animes.length}`);
  //
  //   const bangumiUrl = new URL(`${urlPrefix}/${token}/api/v2/bangumi/${searchData.animes[0].animeId}`);
  //   const bangumiRes = await getBangumi(bangumiUrl.pathname);
  //   const bangumiData = await bangumiRes.json();
  //   assert(bangumiData.bangumi.episodes.length > 0, `Expected bangumiData.bangumi.episodes.length > 0, but got ${bangumiData.bangumi.episodes.length}`);
  //
  //   const commentUrl = new URL(`${urlPrefix}/${token}/api/v2/comment/${bangumiData.bangumi.episodes[0].episodeId}?withRelated=true&chConvert=1`);
  //   const commentRes = await getComment(commentUrl.pathname);
  //   const commentData = await commentRes.json();
  //   assert(commentData.count > 0, `Expected commentData.count > 0, but got ${commentData.count}`);
  // });

  // // 测试 POST /api/v2/match 接口
  // await t.test('POST /api/v2/match for matching anime', async () => {
  //   // 构造请求体
  //   const requestBody = {
  //     "fileName": "生万物 S01E28",
  //     "fileHash": "1234567890",
  //     "fileSize": 0,
  //     "videoDuration": 0,
  //     "matchMode": "fileNameOnly"
  //   };
  //
  //   // 模拟 POST 请求
  //   const matchUrl = `${urlPrefix}/${token}/api/v2/match`;  // 注意路径与 handleRequest 中匹配
  //   const req = new MockRequest(matchUrl, { method: 'POST', body: requestBody });
  //
  //   // 调用 handleRequest 来处理 POST 请求
  //   const res = await handleRequest(req);
  //
  //   // 解析响应
  //   const responseBody = await parseResponse(res);
  //   console.log(responseBody);
  //
  //   // 验证响应状态
  //   assert.equal(res.status, 200);
  //   assert.deepEqual(responseBody.success, true);
  // });

  // // 测试 GET /api/v2/search/episodes 接口
  // await t.test('GET /api/v2/search/episodes for search episodes', async () => {
  //   // 构造请求体
  //   const requestBody = {
  //     "fileName": "生万物 S01E28",
  //     "fileHash": "1234567890",
  //     "fileSize": 0,
  //     "videoDuration": 0,
  //     "matchMode": "fileNameOnly"
  //   };
  //
  //   const matchUrl = `${urlPrefix}/${token}/api/v2/search/episodes?anime=子夜归`;
  //   const req = new MockRequest(matchUrl, { method: 'GET' });
  //
  //   const res = await handleRequest(req);
  //
  //   // 解析响应
  //   const responseBody = await parseResponse(res);
  //   console.log(responseBody);
  //
  //   // 验证响应状态
  //   assert.equal(res.status, 200);
  //   assert.deepEqual(responseBody.success, true);
  // });

  // 测试upstash redis
  // await t.test('GET redis pingRedis', async () => {
  //   const res = await pingRedis();
  //   assert(res.result === "PONG", `Expected res.result === "PONG", but got ${res.result}`);
  // });
  //
  // await t.test('SET redis setRedisKey', async () => {
  //   const res = await setRedisKey('mykey', 'Hello World');
  //   assert(res.result === "OK", `Expected res.result === "OK", but got ${res.result}`);
  // });
  //
  // await t.test('GET redis getRedisKey', async () => {
  //   const res = await getRedisKey('mykey');
  //   assert(res.result.toString() === "\"Hello World\"", `Expected res.result === "\"Hello World\"", but got ${res.result}`);
  // });
  //
  // await t.test('SET redis setRedisKeyWithExpiry', async () => {
  //   const res = await setRedisKeyWithExpiry('expkey', 'Temporary Value', 10);
  //   assert(res.result === "OK", `Expected res.result === "OK", but got ${res.result}`);
  // });

  // // 测试imdb接口
  // await t.test('GET IMDB episodes', async () => {
  //   const res = await getImdbepisodes("tt2703720");
  //   assert(res.data.episodes.length > 10, `Expected res.data.episodes.length > 10, but got ${res.episodes.length}`);
  // });

  // // 测试tmdb接口
  // await t.test('GET TMDB titles', async () => {
  //   const res = await searchImdbTitles("卧虎藏龙");
  //   assert(res.data.total_results > 4, `Expected res.data.total_results > 4, but got ${res.total_results}`);
  // });

  // // 测试tmdb获取日语详情接口
  // await t.test('GET TMDB JP detail', async () => {
  //   const res = await getTmdbJpDetail("tv", 95396);
  //   assert(res.data.original_name === "Severance", `Expected res.data.Severance === "Severance", but got ${res.data.original_name}`);
  // });

  // // 测试douban获取titles
  // await t.test('GET DOUBAN titles', async () => {
  //   const res = await searchDoubanTitles("卧虎藏龙");
  //   assert(res.data.subjects.items.length > 3, `Expected res.data.subjects.items.length > 3, but got ${res.data.subjects.items.length}`);
  // });

  // // 测试douban获取detail
  // await t.test('GET DOUBAN detail', async () => {
  //   const res = await getDoubanDetail(36448279);
  //   assert(res.data.title === "罗小黑战记2", `Expected res.data.title === "罗小黑战记2", but got ${res.data.title}`);
  // });

  // // 测试douban从imdbId获取doubanInfo
  // await t.test('GET DOUBAN doubanInfo by imdbId', async () => {
  //   const res = await getDoubanInfoByImdbId("tt0071562");
  //   const doubanId = res.data?.id?.split("/")?.pop();
  //   assert(doubanId === "1299131", `Expected doubanId === 1299131, but got ${doubanId}`);
  // });

  // // 测试tmdb获取中文标题
  // await t.test('GET TMDB Chinese title', async () => {
  //   const res = await getTMDBChineseTitle("Blood River", 1, 4);
  //   assert(res === "暗河传", `Expected res === "暗河传", but got ${res}`);
  // });

  // // 测试获取全部环境变量
  // await t.test('Config getAllEnv', async () => {
  //   const handler = new NodeHandler();
  //   const res = handler.getAllEnv();
  //   assert(Number(res.DANMU_LIMIT) === 0, `Expected Number(res.DANMU_LIMIT) === 0, but got ${Number(res.DANMU_LIMIT)}`);
  // });

  // // 测试获取某个环境变量
  // await t.test('Config getEnv', async () => {
  //   const handler = new NodeHandler();
  //   const res = handler.getEnv("DANMU_LIMIT");
  //   assert(Number(res) === 0, `Expected Number(res) === 0, but got ${Number(res)}`);
  // });

  // // 测试Node设置环境变量
  // await t.test('Node Config setEnv', async () => {
  //   const handler = new NodeHandler();
  //   let res = handler.getEnv("DANMU_LIMIT");
  //   assert(Number(res) === 0, `Expected Number(res) === 0, but got ${Number(res)}`);
  //   await handler.setEnv("DANMU_LIMIT", 1);
  //   res = handler.getEnv("DANMU_LIMIT");
  //   assert(Number(res) === 1, `Expected Number(res) === 1, but got ${Number(res)}`);
  //   await handler.setEnv("DANMU_LIMIT", 0);
  // });
  //
  // // 测试Node添加和删除环境变量
  // await t.test('Node Config addEnv and del Env', async () => {
  //   const handler = new NodeHandler();
  //   await handler.addEnv("UPSTASH_REDIS_REST_TOKEN", "xxxx");
  //   let res = handler.getEnv("UPSTASH_REDIS_REST_TOKEN");
  //   assert(res === "xxxx", `Expected res === "xxxx", but got ${res}`);
  //   await handler.delEnv("UPSTASH_REDIS_REST_TOKEN");
  //   res = handler.getEnv("UPSTASH_REDIS_REST_TOKEN");
  //   assert(res === "", `Expected res === "", but got ${res}`);
  // });

  // // 测试Vercel设置环境变量
  // await t.test('Vercel Config setEnv', async () => {
  //   const handler = new VercelHandler();
  //   let res = handler.getEnv("DANMU_LIMIT");
  //   assert(Number(res) === 0, `Expected Number(res) === 0, but got ${Number(res)}`);
  //   await handler.setEnv("DANMU_LIMIT", 1);
  //   res = handler.getEnv("DANMU_LIMIT");
  //   assert(Number(res) === 1, `Expected Number(res) === 1, but got ${Number(res)}`);
  //   await handler.setEnv("DANMU_LIMIT", 0);
  // });
  //
  // // 测试Vercel添加和删除环境变量
  // await t.test('Vercel Config addEnv and del Env', async () => {
  //   const handler = new VercelHandler();
  //   await handler.addEnv("UPSTASH_REDIS_REST_TOKEN", "xxxx");
  //   let res = handler.getEnv("UPSTASH_REDIS_REST_TOKEN");
  //   assert(res === "xxxx", `Expected res === "xxxx", but got ${res}`);
  //   await handler.delEnv("UPSTASH_REDIS_REST_TOKEN");
  //   res = handler.getEnv("UPSTASH_REDIS_REST_TOKEN");
  //   assert(res === "", `Expected res === "", but got ${res}`);
  // });

  // // 测试Vercel项目变量是否生效
  // await t.test('Vercel Check Params', async () => {
  //   const handler = new VercelHandler();
  //   const res = await handler.checkParams("", "", "");
  //   assert(res, `Expected res is true, but got ${res}`);
  // });

  // // 测试Vercel触发部署
  // await t.test('Vercel deploy', async () => {
  //   const handler = new VercelHandler();
  //   const res = await handler.deploy();
  //   assert(res, `Expected res is true, but got ${res}`);
  // });

  // // 测试Netlify设置环境变量
  // await t.test('Netlify Config setEnv', async () => {
  //   const handler = new NetlifyHandler();
  //   let res = handler.getEnv("DANMU_LIMIT");
  //   assert(Number(res) === 0, `Expected Number(res) === 0, but got ${Number(res)}`);
  //   await handler.setEnv("DANMU_LIMIT", 1);
  //   res = handler.getEnv("DANMU_LIMIT");
  //   assert(Number(res) === 1, `Expected Number(res) === 1, but got ${Number(res)}`);
  //   await handler.setEnv("DANMU_LIMIT", 0);
  // });
  //
  // // 测试Netlify添加和删除环境变量
  // await t.test('Netlify Config addEnv and del Env', async () => {
  //   const handler = new NetlifyHandler();
  //   await handler.addEnv("UPSTASH_REDIS_REST_TOKEN", "xxxx");
  //   let res = handler.getEnv("UPSTASH_REDIS_REST_TOKEN");
  //   assert(res === "xxxx", `Expected res === "xxxx", but got ${res}`);
  //   await handler.delEnv("UPSTASH_REDIS_REST_TOKEN");
  //   res = handler.getEnv("UPSTASH_REDIS_REST_TOKEN");
  //   assert(res === "", `Expected res === "", but got ${res}`);
  // });

  // // 测试Netlify项目变量是否生效
  // await t.test('Netlify Check Params', async () => {
  //   const handler = new NetlifyHandler();
  //   const res = await handler.checkParams("", "", "");
  //   assert(res, `Expected res is true, but got ${res}`);
  // });

  // // 测试Netlify触发部署
  // await t.test('Netlify deploy', async () => {
  //   const handler = new NetlifyHandler();
  //   const res = await handler.deploy();
  //   assert(res, `Expected res is true, but got ${res}`);
  // });

  // // 测试Cloudflare设置环境变量
  // await t.test('Cloudflare Config setEnv', async () => {
  //   const handler = new CloudflareHandler();
  //   let res = handler.getEnv("DANMU_LIMIT");
  //   assert(Number(res) === 0, `Expected Number(res) === 0, but got ${Number(res)}`);
  //   await handler.setEnv("DANMU_LIMIT", 1);
  //   res = handler.getEnv("DANMU_LIMIT");
  //   assert(Number(res) === 1, `Expected Number(res) === 1, but got ${Number(res)}`);
  //   await handler.setEnv("DANMU_LIMIT", 0);
  // });

  // // 测试Cloudflare添加和删除环境变量
  // await t.test('Cloudflare Config addEnv and del Env', async () => {
  //   const handler = new CloudflareHandler();
  //   await handler.addEnv("UPSTASH_REDIS_REST_TOKEN", "xxxx");
  //   let res = handler.getEnv("UPSTASH_REDIS_REST_TOKEN");
  //   assert(res === "xxxx", `Expected res === "xxxx", but got ${res}`);
  //   await handler.delEnv("UPSTASH_REDIS_REST_TOKEN");
  //   res = handler.getEnv("UPSTASH_REDIS_REST_TOKEN");
  //   assert(res === "", `Expected res === "", but got ${res}`);
  // });

  // // 测试Cloudflare项目变量是否生效
  // await t.test('Cloudflare Check Params', async () => {
  //   const handler = new CloudflareHandler();
  //   const res = await handler.checkParams("", "", "");
  //   assert(res, `Expected res is true, but got ${res}`);
  // });

  // // 测试Edgeone设置环境变量
  // await t.test('Edgeone Config setEnv', async () => {
  //   const handler = new EdgeoneHandler();
  //   let res = handler.getEnv("DANMU_LIMIT");
  //   assert(Number(res) === 0, `Expected Number(res) === 0, but got ${Number(res)}`);
  //   await handler.setEnv("DANMU_LIMIT", 1);
  //   res = handler.getEnv("DANMU_LIMIT");
  //   assert(Number(res) === 1, `Expected Number(res) === 1, but got ${Number(res)}`);
  //   await handler.setEnv("DANMU_LIMIT", 0);
  // });

  // // 测试Edgeone添加和删除环境变量
  // await t.test('Edgeone Config addEnv and del Env', async () => {
  //   const handler = new EdgeoneHandler();
  //   await handler.addEnv("PROXY_URL", "xxxx");
  //   let res = handler.getEnv("PROXY_URL");
  //   assert(res === "xxxx", `Expected res === "xxxx", but got ${res}`);
  //   await handler.delEnv("PROXY_URL");
  //   res = handler.getEnv("PROXY_URL");
  //   assert(res === "", `Expected res === "", but got ${res}`);
  // });

  // // 测试Edgeone项目变量是否生效
  // await t.test('Edgeone Check Params', async () => {
  //   const handler = new EdgeoneHandler();
  //   const res = await handler.checkParams("", "", "");
  //   assert(res, `Expected res is true, but got ${res}`);
  // });

  // // 测试Edgeone触发部署
  // await t.test('Edgeone deploy', async () => {
  //   const handler = new EdgeoneHandler();
  //   const res = await handler.deploy();
  //   assert(res, `Expected res is true, but got ${res}`);
  // });

  // // 测试 Bangumi Data 本地检索功能与数据结构解析
  // await t.test('searchBangumiData', async () => {
  //   const originalUseBangumiData = Globals.getConfig().useBangumiData;
  //   Globals.getConfig().useBangumiData = true;
  //   try {
  //     // 确保 Bangumi Data 核心数据源加载至内存
  //     await initBangumiData('node', true);
  //     const keyword = '间谍过家家';
  //     const targetSites = ['gamer', 'gamer_hk'];
  //     // 执行本地内存级检索
  //     const results = await searchBangumiData(keyword, targetSites);
  //     assert(Array.isArray(results), `Expected Array.isArray(results) to be true, but got ${typeof results}`);
  //     assert(results.length > 0, `Expected results.length > 0, but got ${results.length}`);
  //     if (results.length > 0) {
  //       assert(results[0].title !== undefined, `Expected results[0].title !== undefined`);
  //       assert(results[0].siteId !== undefined, `Expected results[0].siteId !== undefined`);
  //     }
  //   } finally {
  //     clearBangumiDataCache();
  //     Globals.getConfig().useBangumiData = originalUseBangumiData;
  //   }
  // });

  // // 测试带有季度参数的精确拦截与检索机制
  // await t.test('searchAnimeWithSeason', async () => {
  //   const config = Globals.getConfig();
  //   const originalSourceOrderArr = Array.isArray(config.sourceOrderArr) ? [...config.sourceOrderArr] : config.sourceOrderArr;
  //   config.sourceOrderArr = ['360','iqiyi','dandan','animeko'];
  //   try {
  //     // 构造带有 season 参数的 URL 请求对象以模拟 match 接口的内部下发
  //     const targetUrl = new URL('http://localhost/search/anime?keyword=间谍过家家&season=2');
  //     const response = await searchAnime(targetUrl);
  //     const data = await parseResponse(response);
  //     assert.equal(data.success, true);
  //     assert(Array.isArray(data.animes), `Expected Array.isArray(data.animes) to be true`);
  //     assert(data.animes.length > 0, `Expected data.animes.length > 0, but got ${data.animes.length}`);
  //   } finally {
  //     config.sourceOrderArr = originalSourceOrderArr;
  //   }
  // });

});

// // 测试本地 Redis 功能
// test('local-redis functions', async (t) => {
//   // 测试设置和获取本地 Redis 键值
//   await t.test('setLocalRedisKey and getLocalRedisKey', async () => {
//     try {
//       const testKey = 'test_key_local_redis';
//       const testValue = 'Hello Local Redis';

//       // 设置键值
//       const setResult = await setLocalRedisKey(testKey, testValue);
//       // 验证设置结果
//       assert.ok(setResult.result === 'OK' || setResult.result === 'ERROR', 
//         `setLocalRedisKey returned valid result: ${JSON.stringify(setResult)}`);

//       // 获取键值
//       const getResult = await getLocalRedisKey(testKey);
//       // 验证获取结果（如果 Redis 不可用，可能返回 null）
//       if (getResult !== null) {
//         // 如果返回了结果，验证它是否是我们设置的值（可能是序列化的）
//         assert.ok(typeof getResult === 'string' || getResult === null, 
//           `getLocalRedisKey returned expected type: ${typeof getResult}`);
//       } else {
//         // 如果返回 null，也是可以接受的（表示 Redis 不可用）
//         assert.strictEqual(getResult, null, 'getLocalRedisKey returned null when Redis is not available');
//       }
//     } catch (error) {
//       assert.ok(true, `setLocalRedisKey/getLocalRedisKey handled error gracefully: ${error.message}`);
//     }
//   });

//   // 测试设置带过期时间的本地 Redis 键值
//   await t.test('setLocalRedisKeyWithExpiry', async () => {
//     try {
//       const testKey = 'test_expiry_key_local_redis';
//       const testValue = 'Temporary Value';
//       const expirySeconds = 2; // 2秒过期

//       const setResult = await setLocalRedisKeyWithExpiry(testKey, testValue, expirySeconds);
//       // 验证设置结果
//       assert.ok(setResult.result === 'OK' || setResult.result === 'ERROR', 
//         `setLocalRedisKeyWithExpiry returned valid result: ${JSON.stringify(setResult)}`);
//     } catch (error) {
//       assert.ok(true, `setLocalRedisKeyWithExpiry handled error gracefully: ${error.message}`);
//     }
//   });
// });
