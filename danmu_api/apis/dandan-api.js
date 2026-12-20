import { globals } from '../configs/globals.js';
import { getPageTitle, jsonResponse, httpGet, sourceLogContext, toLogSourceName, runWithHttpCache, httpCacheContext } from '../utils/http-util.js';
import { log } from '../utils/log-util.js'
import { simplized } from '../utils/zh-util.js';
import { setRedisKey, updateRedisCaches } from "../utils/redis-util.js";
import { setLocalRedisKey, updateLocalRedisCaches } from "../utils/local-redis-util.js";
import {
    setCommentCache, addAnime, findAnimeIdByCommentId, findTitleById, findUrlById, getCommentCache, getCachedCommentCount, getEpisodeMetaById, getPreferAnimeId,
    getSearchCache, removeEarliestAnime, resolveAnimeById, resolveAnimeByIdFromDetailStore, setPreferByAnimeId, setPreferForTitle, setSearchCache, storeAnimeIdsToMap, writeCacheToFile,
    updateLocalCaches, setLastSearch, getLastSearch, findAnimeTitleById, findIndexById, hasSeasonSpecificPreference, hasLegacySeasonPreference
} from "../utils/cache-util.js";
import { resolveFavoriteForSearchKeyword } from "../utils/favorite-util.js";
import { formatDanmuResponse, convertToDanmakuJson, applyChConvertIfNeeded } from "../utils/danmu-util.js";
import { resolveOffset, resolveOffsetRule, applyOffset } from "../utils/offset-util.js";
import { filterMappingQualifierCandidates, filterMappingTargetCandidates, resolveAutoMatchMapping } from "../utils/auto-match-mapping-util.js";
import { 
  extractEpisodeTitle, convertChineseNumber, parseFileName, normalizePlatformName, createDynamicPlatformOrder, normalizeSpaces, normalizeSearchKeyword,
  extractYear, extractAnimeYear, titleMatches, extractAnimeInfo, extractEpisodeNumberFromTitle, extractSeasonNumberFromAnimeTitle, extractAnimeTitle
} from "../utils/common-util.js";
import {
  MIN_MATCH_CONFIDENCE_SCORE, analyzeTitleSeason, classifyCandidateMediaType,
  parseMatchContext, scoreAnimeCandidate
} from "../utils/match-score-util.js";
import {
  classifyEpisodeType, computeMatchConfidence, detectShortOutlierEpisodes,
  extractCanonicalEpisodeNumber, inferCanonicalPlatformFromUrl, normalizeCanonicalPlatform,
  resolveCanonicalEpisodePlatform
} from "../utils/episode-meta-util.js";
import { buildTmdbSeasonBoundaries, getTMDBChineseTitle, getTmdbMetaByProviderIds, getTmdbSeasonBoundaries, getTmdbSeriesMatchMeta } from "../utils/tmdb-util.js";
import { getDoubanMetaByProviderIds } from "../utils/douban-util.js";
import { lookupBangumiDataByProviderIds } from "../utils/bangumi-data-util.js";
import { applyMergeLogic, mergeDanmakuList, MERGE_DELIMITER, alignSourceTimelines, isDurationCompatible, estimateCrossSourceOffset } from "../utils/merge-util.js";
import { getHanjutvSourceLabel } from "../utils/hanjutv-util.js";
import AIClient from '../utils/ai-util.js';
import Kan360Source from "../sources/kan360.js";
import VodSource from "../sources/vod.js";
import TmdbSource from "../sources/tmdb.js";
import DoubanSource from "../sources/douban.js";
import RenrenSource from "../sources/renren.js";
import HanjutvSource from "../sources/hanjutv.js";
import BahamutSource from "../sources/bahamut.js";
import DandanSource from "../sources/dandan.js";
import CustomSource from "../sources/custom.js";
import TencentSource from "../sources/tencent.js";
import IqiyiSource from "../sources/iqiyi.js";
import MangoSource from "../sources/mango.js";
import BilibiliSource from "../sources/bilibili.js";
import MiguSource from "../sources/migu.js";
import YoukuSource from "../sources/youku.js";
import SohuSource from "../sources/sohu.js";
import LeshiSource from "../sources/leshi.js";
import XiguaSource from "../sources/xigua.js";
import MaiduiduiSource from "../sources/maiduidui.js";
import AiyifanSource from "../sources/aiyifan.js";
import HongguoSource, { isHongguoPlayerUrl } from "../sources/hongguo.js";
import AnimekoSource from "../sources/animeko.js";
import OtherSource from "../sources/other.js";
import { Anime, AnimeMatch, Episodes, Bangumi } from "../models/dandan-model.js";

// =====================
// 兼容弹弹play接口
// =====================

const kan360Source = new Kan360Source();
const vodSource = new VodSource();
const renrenSource = new RenrenSource();
const hanjutvSource = new HanjutvSource();
const bahamutSource = new BahamutSource();
const dandanSource = new DandanSource();
const customSource = new CustomSource();
const tencentSource = new TencentSource();
const youkuSource = new YoukuSource();
const iqiyiSource = new IqiyiSource();
const mangoSource = new MangoSource();
const bilibiliSource = new BilibiliSource();
const miguSource = new MiguSource();
const sohuSource = new SohuSource();
const leshiSource = new LeshiSource();
const xiguaSource = new XiguaSource();
const maiduiduiSource = new MaiduiduiSource();
const aiyifanSource = new AiyifanSource();
const hongguoSource = new HongguoSource();
const animekoSource = new AnimekoSource();
const otherSource = new OtherSource();
const doubanSource = new DoubanSource(tencentSource, iqiyiSource, youkuSource, bilibiliSource, miguSource);
const tmdbSource = new TmdbSource(doubanSource);

// 用于聚合/单源弹幕请求的去重 Map（Singleflight）
const PENDING_DANMAKU_REQUESTS = new Map();
// 用于并发搜番请求的去重 Map（Singleflight）
const PENDING_SEARCH_REQUESTS = new Map();
// 单 URL 视频时长内存缓存（避免多源聚合和重复探测反复请求源站时长接口）
const URL_DURATION_CACHE = new Map();
const URL_DURATION_CACHE_MAX_SIZE = 500;

function getCachedUrlDuration(url) {
  if (!url || !URL_DURATION_CACHE.has(url)) return null;
  const entry = URL_DURATION_CACHE.get(url);
  const ttlMs = Math.max(1, globals.commentCacheMinutes || 3) * 60 * 1000;
  if (!entry || (Date.now() - entry.timestamp) > ttlMs) {
    URL_DURATION_CACHE.delete(url);
    return null;
  }
  return entry.duration > 0 ? entry.duration : null;
}

function setCachedUrlDuration(url, duration) {
  const normalized = normalizeDurationValue(duration);
  if (!url || normalized <= 0) return;
  if (URL_DURATION_CACHE.size >= URL_DURATION_CACHE_MAX_SIZE) {
    const oldestKey = URL_DURATION_CACHE.keys().next().value;
    URL_DURATION_CACHE.delete(oldestKey);
  }
  URL_DURATION_CACHE.set(url, { duration: Math.round(normalized), timestamp: Date.now() });
}

/**
 * 为单源并发搜索管道包装独立短超时：超时源优雅跳过，绝不阻塞其他已成功返回的平台
 * @param {Promise<any>} taskPromise
 * @param {number} timeoutMs
 * @param {string} sourceKey
 * @returns {Promise<{ timedOut: boolean }>}
 */
function raceWithSourceTimeout(taskPromise, timeoutMs, sourceKey) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return taskPromise.then(() => ({ timedOut: false }));
  }
  let timerId = null;
  const timeoutPromise = new Promise((resolve) => {
    timerId = setTimeout(() => {
      log("warn", `[system] [searchAnime] 源 ${sourceKey} 搜索超时 (${timeoutMs}ms)，跳过该源以保留部分成功结果`);
      resolve({ timedOut: true });
    }, timeoutMs);
  });
  return Promise.race([
    taskPromise.then(() => ({ timedOut: false })),
    timeoutPromise
  ]).finally(() => {
    if (timerId) clearTimeout(timerId);
  });
}

/**
 * 为 search/anime 返回的番剧条目补充结构化摘要字段（year / seasonNumber / totalEpisodes / platforms / aliases）
 * @param {Object} anime
 * @param {Map|null} detailStore
 * @returns {Object}
 */
function enrichAnimeSummary(anime, detailStore = null) {
  const { links, ...pureAnime } = typeof anime?.toJson === 'function' ? anime.toJson() : { ...anime };
  const detailAnime =
    resolveAnimeByIdFromDetailStore(pureAnime?.bangumiId, detailStore, pureAnime?.source) ||
    resolveAnimeByIdFromDetailStore(pureAnime?.animeId, detailStore, pureAnime?.source) ||
    resolveAnimeById(pureAnime?.bangumiId, detailStore, pureAnime?.source) ||
    resolveAnimeById(pureAnime?.animeId, detailStore, pureAnime?.source);

  const year = pureAnime.year ?? extractAnimeYear(pureAnime);
  const seasonNumber = pureAnime.seasonNumber ?? extractSeasonNumberFromAnimeTitle(pureAnime.animeTitle || '').season;
  const totalEpisodes = pureAnime.totalEpisodes ?? pureAnime.episodeCount ?? (Array.isArray(detailAnime?.links) ? detailAnime.links.length : 0);

  const platformSet = new Set();
  const titlePlat = extractPlatformFromTitle(pureAnime.animeTitle || '');
  if (titlePlat) {
    titlePlat.split(/[&＆]/).forEach(p => {
      const canon = normalizeCanonicalPlatform(p);
      if (canon) platformSet.add(canon);
    });
  }
  if (Array.isArray(detailAnime?.links)) {
    for (const link of detailAnime.links) {
      const canon = link.platform || resolveCanonicalEpisodePlatform(link.title, link.url, pureAnime.source);
      if (canon) {
        canon.split('&').forEach(p => { if (p) platformSet.add(p); });
      }
      if (platformSet.size >= 8) break;
    }
  }
  if (platformSet.size === 0 && pureAnime.source) {
    const canon = normalizeCanonicalPlatform(pureAnime.source);
    if (canon) platformSet.add(canon);
  }

  const rawAliases = Array.isArray(pureAnime.aliases) && pureAnime.aliases.length > 0
    ? pureAnime.aliases
    : (Array.isArray(detailAnime?.aliases) ? detailAnime.aliases : []);
  const aliases = [...new Set(rawAliases.filter(a => typeof a === 'string' && a.trim()))];

  return {
    ...pureAnime,
    year: year ?? null,
    seasonNumber: seasonNumber ?? null,
    totalEpisodes,
    platforms: [...platformSet],
    aliases
  };
}

function resolveCommentCacheKey(url) {
  const value = String(url || "");
  if (!globals.hongguoMergeAllEpisodes) return url;
  const containsHongguo = value.includes("hongguo:") || /https?:\/\/(?:www\.)?hongguoduanju\.com(?::\d+)?\/player\//i.test(value);
  return containsHongguo ? `${value}::hongguo-all-episodes` : url;
}

function normalizeDurationValue(rawValue) {
  const duration = Number(rawValue || 0);
  if (!Number.isFinite(duration) || duration <= 0) return 0;
  return duration > 6 * 60 * 60 ? duration / 1000 : duration;
}

function shouldIncludeVideoDuration(queryFormat, includeDuration = false) {
  if (!includeDuration) return false;
  const format = String(queryFormat || globals.danmuOutputFormat || 'json').toLowerCase();
  return format === 'json';
}

function buildDanmuResponse(data, videoDuration = null) {
  if (videoDuration === null) return data;
  return { videoDuration, ...data };
}

function extractDurationFromSegments(segmentResult) {
  const explicitDuration = normalizeDurationValue(segmentResult?.duration || segmentResult?.videoDuration || 0);
  if (explicitDuration > 0) return explicitDuration;

  const segmentList = Array.isArray(segmentResult?.segmentList) ? segmentResult.segmentList : [];
  if (!segmentList.length) return 0;

  let duration = 0;
  segmentList.forEach((segment) => {
    const normalized = normalizeDurationValue(segment?.segment_end || 0);
    if (normalized <= 0) return;
    if (normalized > duration) duration = normalized;
  });

  return duration > 0 ? duration : 0;
}

async function resolveUrlDuration(url) {
  const cachedDuration = getCachedUrlDuration(url);
  if (cachedDuration !== null) return cachedDuration;

  if (String(url || '').startsWith('hongguo:') || isHongguoPlayerUrl(url)) {
    const segmentResult = await sourceLogContext.run('hongguo', () => hongguoSource.getComments(url, 'hongguo', true));
    const dur = extractDurationFromSegments(segmentResult);
    if (dur > 0) setCachedUrlDuration(url, dur);
    return dur;
  }
  if (!/^https?:\/\//i.test(url)) return 0;

  try {
    let targetUrl = url;
    let segmentResult = null;

    if (targetUrl.includes('.qq.com')) {
      segmentResult = await sourceLogContext.run('tencent', () => tencentSource.getComments(targetUrl, 'qq', true));
    } else if (targetUrl.includes('.iqiyi.com')) {
      segmentResult = await sourceLogContext.run('iqiyi', () => iqiyiSource.getComments(targetUrl, 'qiyi', true));
    } else if (targetUrl.includes('.mgtv.com')) {
      segmentResult = await sourceLogContext.run('mango', () => mangoSource.getComments(targetUrl, 'imgo', true));
    } else if (targetUrl.includes('.bilibili.com') || targetUrl.includes('b23.tv')) {
      if (targetUrl.includes('b23.tv')) {
        targetUrl = await sourceLogContext.run('bilibili', () => bilibiliSource.resolveB23Link(targetUrl));
      }
      segmentResult = await sourceLogContext.run('bilibili', () => bilibiliSource.getComments(targetUrl, 'bilibili1', true));
    } else if (targetUrl.includes('.youku.com')) {
      segmentResult = await sourceLogContext.run('youku', () => youkuSource.getComments(targetUrl, 'youku', true));
    } else if (targetUrl.includes('.miguvideo.com')) {
      segmentResult = await sourceLogContext.run('migu', () => miguSource.getComments(targetUrl, 'migu', true));
    } else if (targetUrl.includes('.sohu.com')) {
      segmentResult = await sourceLogContext.run('sohu', () => sohuSource.getComments(targetUrl, 'sohu', true));
    } else if (targetUrl.includes('.le.com')) {
      segmentResult = await sourceLogContext.run('leshi', () => leshiSource.getComments(targetUrl, 'leshi', true));
    } else if (targetUrl.includes('.douyin.com') || targetUrl.includes('.ixigua.com')) {
      segmentResult = await sourceLogContext.run('xigua', () => xiguaSource.getComments(targetUrl, 'xigua', true));
    } else if (targetUrl.includes('.mddcloud.com.cn')) {
      segmentResult = await sourceLogContext.run('maiduidui', () => maiduiduiSource.getComments(targetUrl, 'maiduidui', true));
    } else if (targetUrl.includes('.yfsp.tv')) {
      segmentResult = await sourceLogContext.run('aiyifan', () => aiyifanSource.getComments(targetUrl, 'aiyifan', true));
    }

    const dur = extractDurationFromSegments(segmentResult);
    if (dur > 0) setCachedUrlDuration(url, dur);
    return dur;
  } catch (error) {
    log('warn', `[system] [duration] 获取时长失败: ${error.message}`);
    return 0;
  }
}

function extractMergedUrls(url) {
  return String(url || '')
    .split(MERGE_DELIMITER)
    .map((part) => {
      const firstColonIndex = part.indexOf(':');
      if (firstColonIndex === -1) return part.trim();
      return part.slice(firstColonIndex + 1).trim();
    })
    .filter(Boolean);
}

async function resolveMergedDuration(url) {
  if (!url) return 0;

  try {
    const targetUrls = url.includes(MERGE_DELIMITER) ? extractMergedUrls(url) : [url];
    const durations = await Promise.all(targetUrls.map(resolveUrlDuration));
    return durations.reduce((maxValue, currentValue) => Math.max(maxValue, currentValue || 0), 0);
  } catch (error) {
    log('warn', `[system] [duration] 获取时长失败: ${error.message}`);
    return 0;
  }
}

// 匹配年份函数，优先于季匹配
function matchYear(anime, queryYear) {
  if (!queryYear) {
    return true; // 如果没有查询年份，则视为匹配
  }
  
  const animeYear = extractYear(anime.animeTitle);
  if (!animeYear) {
    return true; // 如果动漫没有年份信息，则视为匹配（允许匹配）
  }
  
  return animeYear === queryYear;
}

export function matchSeason(anime, queryTitle, season) {
  if (!anime || !anime.animeTitle || !queryTitle || season === null || season === undefined) {
    return false;
  }
  // 委托给增强版标题与季号解析引擎（支持罗马数字、大小写无关及衍生词防误判，保持向后兼容返回布尔值）
  const analysis = analyzeTitleSeason(anime.animeTitle, queryTitle, season);
  return Boolean(analysis.seasonMatched && !analysis.isDerivativeMatch);
}

/**
 * 验证指定结果集中是否满足目标集数的需求
 * 依据目标平台偏好，推断核心数据源容量，决定是否需要触发跨季全量检索
 * @param {Array} animesList 动漫列表
 * @param {number|null} querySeason 目标季数
 * @param {number|null} queryEpisode 目标集数
 * @param {Map} requestAnimeDetailsMap 详情缓存字典
 * @param {string|null} targetPlatform 期望优先验证的目标平台
 * @returns {boolean} 是否满足需求
 */
function checkEpisodeSatisfied(animesList, querySeason, queryEpisode, requestAnimeDetailsMap, targetPlatform, unsatisfiedOut = null) {
  if (queryEpisode === null || querySeason === null) return true;

  let targetPlatforms = [];
  if (targetPlatform) {
    targetPlatforms = targetPlatform.split('&').map(s => s.trim().toLowerCase()).filter(s => s);
  }

  if (targetPlatforms.length === 0) {
    targetPlatforms = ['_any_'];
  }

  let allSatisfied = true;
  let anyPlatformHadData = false;

  for (const tPlat of targetPlatforms) {
    let isEpisodeSatisfied = false;
    const seasonCapacities = new Map();
    let platformHasData = false;
    const providedSources = new Set();

    for (const anime of animesList) {
      // 候选平台由番剧身份标签(标题 from 段或 source)与所挂集标签共同决定，使身份名(如tencent)与优选平台名(如qq)不一致但集上挂有目标标签的源也能被正确识别为该平台有数据
      const identityPlatform = extractPlatformFromTitle(anime.animeTitle) || anime.source;
      const bData = getBangumiDataForMatch(anime, requestAnimeDetailsMap);
      const epPlatforms = new Set();
      if (bData?.success && bData.bangumi?.episodes) {
        for (const ep of bData.bangumi.episodes) {
          const epPlat = extractEpisodeTitle(ep.episodeTitle);
          if (epPlat) epPlatforms.add(epPlat);
        }
      }
      const actualPlatform = [...new Set([identityPlatform, ...epPlatforms].filter(Boolean)
          .flatMap(p => p.split(/[&＆]/).map(s => s.trim().toLowerCase())).filter(s => s))].join('&');

      if (tPlat !== '_any_' && getPlatformMatchScore(actualPlatform, tPlat) === 0) {
        continue;
      }

      platformHasData = true;
      providedSources.add(anime.source);

      if (bData?.success && bData.bangumi?.episodes) {
        const validEps = bData.bangumi.episodes.filter(ep => !globals.episodeTitleFilter.test(ep.episodeTitle));
        const filtered = filterSameEpisodeTitle(validEps);

        if (filtered.some(ep => extractEpisodeNumberFromTitle(ep.episodeTitle) === queryEpisode)) {
          isEpisodeSatisfied = true;
          break;
        }

        const candidateTitles = [anime.animeTitle];
        if (anime.aliases && Array.isArray(anime.aliases)) candidateTitles.push(...anime.aliases);

        let sNum = null;
        for (const candTitle of candidateTitles) {
          if (!candTitle) continue;
          const s = extractSeasonNumberFromAnimeTitle(candTitle).season;
          if (s !== null) { sNum = s; break; }
        }
        if (sNum === null) sNum = 1;

        const currentMax = seasonCapacities.get(sNum) || 0;
        if (filtered.length > currentMax) {
          seasonCapacities.set(sNum, filtered.length);
        }
      }
    }

    if (!platformHasData) {
      continue;
    }
    anyPlatformHadData = true;

    if (!isEpisodeSatisfied) {
      let totalValidEpisodes = 0;
      for (const [sNum, capacity] of seasonCapacities) {
        // 仅累加不超过查询季号的容量，防止跳跃季（如别名指示S3但S2缺失）导致虚高
        if (sNum <= querySeason) {
          totalValidEpisodes += capacity;
        }
      }
      if (totalValidEpisodes < queryEpisode) {
        allSatisfied = false;
        if (unsatisfiedOut) {
          for (const s of providedSources) unsatisfiedOut.add(s);
        }
      }
    }
  }

  // 优先平台无匹配数据时回退到不区分平台重新检查全部可用数据
  if (!anyPlatformHadData && targetPlatform) {
    return checkEpisodeSatisfied(animesList, querySeason, queryEpisode, requestAnimeDetailsMap, null);
  }

  return allSatisfied;
}

/**
 * 执行配置数据源的并发请求与解析逻辑
 * 负责将获取的源站数据映射、过滤，并存入目标季度的动漫结果集合中
 * 各源并发执行 handleAnimes，完成后按 SOURCE_ORDER 顺序合并结果，确保优先级
 * @param {Object} resultData 并发请求的原始返回数据集
 * @param {string} queryTitle 搜索关键词
 * @param {Array} targetAnimesList 目标存储列表
 * @param {Map} requestAnimeDetailsMap 详情缓存字典
 * @param {number|null} targetSeason 目标季数
 * @param {string|null} preferAnimeId 优选ID
 * @param {string|null} preferSource 优选源
 */
async function executeSourceHandlers(resultData, queryTitle, targetAnimesList, requestAnimeDetailsMap, targetSeason, preferAnimeId = null, preferSource = null) {
  const {
    vod: animesVodResults, 360: animes360, tmdb: animesTmdb, douban: animesDouban, renren: animesRenren,
    hanjutv: animesHanjutv, bahamut: animesBahamut, dandan: animesDandan, custom: animesCustom,
    tencent: animesTencent, youku: animesYouku, iqiyi: animesIqiyi, imgo: animesImgo, bilibili: animesBilibili,
    migu: animesMigu, sohu: animesSohu, leshi: animesLeshi, xigua: animesXigua, maiduidui: animesMaiduidui,
    aiyifan: animesAiyifan, hongguo: animesHongguo, animeko: animesAnimeko
  } = resultData;

  // 仅处理resultData中存在数据的源，避免将undefined传入handleAnimes
  const activeSourceKeys = globals.sourceOrderArr.filter(key => resultData[key] !== undefined);
  const sourceTasks = [];

  for (const key of activeSourceKeys) {
    const isolatedAnimes = [];
    const isolatedDetailStore = new Map();

    if (key === '360') {
      // 处理360来源
      sourceTasks.push({ key, animes: isolatedAnimes, detailStore: isolatedDetailStore, promise: sourceLogContext.run(toLogSourceName(key), () => kan360Source.handleAnimes(animes360, queryTitle, isolatedAnimes, isolatedDetailStore, targetSeason)) });
    } else if (key === 'vod') {
      // 处理Vod来源（遍历所有VOD服务器的结果，依次在同一隔离容器中处理）
      if (animesVodResults && Array.isArray(animesVodResults)) {
        const vodPromise = sourceLogContext.run(key, () => (async () => {
          for (const vodResult of animesVodResults) {
            if (vodResult && vodResult.list && vodResult.list.length > 0) {
              await vodSource.handleAnimes(vodResult.list, queryTitle, isolatedAnimes, vodResult.serverName, isolatedDetailStore, targetSeason);
            }
          }
        })());
        sourceTasks.push({ key, animes: isolatedAnimes, detailStore: isolatedDetailStore, promise: vodPromise });
      }
    } else if (key === 'tmdb') {
      // 处理TMDB来源
      sourceTasks.push({ key, animes: isolatedAnimes, detailStore: isolatedDetailStore, promise: sourceLogContext.run(key, () => tmdbSource.handleAnimes(animesTmdb, queryTitle, isolatedAnimes, isolatedDetailStore, targetSeason)) });
    } else if (key === 'douban') {
      // 处理Douban来源
      sourceTasks.push({ key, animes: isolatedAnimes, detailStore: isolatedDetailStore, promise: sourceLogContext.run(key, () => doubanSource.handleAnimes(animesDouban, queryTitle, isolatedAnimes, isolatedDetailStore, targetSeason)) });
    } else if (key === 'renren') {
      // 处理Renren来源
      sourceTasks.push({ key, animes: isolatedAnimes, detailStore: isolatedDetailStore, promise: sourceLogContext.run(key, () => renrenSource.handleAnimes(animesRenren, queryTitle, isolatedAnimes, isolatedDetailStore, targetSeason)) });
    } else if (key === 'hanjutv') {
      // 处理Hanjutv来源
      sourceTasks.push({ key, animes: isolatedAnimes, detailStore: isolatedDetailStore, promise: sourceLogContext.run(key, () => hanjutvSource.handleAnimes(animesHanjutv, queryTitle, isolatedAnimes, isolatedDetailStore, targetSeason)) });
    } else if (key === 'bahamut') {
      // 处理Bahamut来源
      sourceTasks.push({ key, animes: isolatedAnimes, detailStore: isolatedDetailStore, promise: sourceLogContext.run(key, () => bahamutSource.handleAnimes(animesBahamut, queryTitle, isolatedAnimes, isolatedDetailStore, targetSeason)) });
    } else if (key === 'dandan') {
      // 处理弹弹play来源
      sourceTasks.push({ key, animes: isolatedAnimes, detailStore: isolatedDetailStore, promise: sourceLogContext.run(key, () => dandanSource.handleAnimes(animesDandan, queryTitle, isolatedAnimes, isolatedDetailStore, targetSeason)) });
    } else if (key === 'custom') {
      // 处理自定义弹幕源来源（handleAnimes签名不含detailStore和querySeason）
      sourceTasks.push({ key, animes: isolatedAnimes, detailStore: isolatedDetailStore, promise: sourceLogContext.run(key, () => customSource.handleAnimes(animesCustom, queryTitle, isolatedAnimes)) });
    } else if (key === 'tencent') {
      // 处理Tencent来源
      sourceTasks.push({ key, animes: isolatedAnimes, detailStore: isolatedDetailStore, promise: sourceLogContext.run(key, () => tencentSource.handleAnimes(animesTencent, queryTitle, isolatedAnimes, isolatedDetailStore, targetSeason)) });
    } else if (key === 'youku') {
      // 处理Youku来源
      sourceTasks.push({ key, animes: isolatedAnimes, detailStore: isolatedDetailStore, promise: sourceLogContext.run(key, () => youkuSource.handleAnimes(animesYouku, queryTitle, isolatedAnimes, isolatedDetailStore, targetSeason)) });
    } else if (key === 'iqiyi') {
      // 处理iQiyi来源
      sourceTasks.push({ key, animes: isolatedAnimes, detailStore: isolatedDetailStore, promise: sourceLogContext.run(key, () => iqiyiSource.handleAnimes(animesIqiyi, queryTitle, isolatedAnimes, isolatedDetailStore, targetSeason)) });
    } else if (key === 'imgo') {
      // 处理Mango来源
      sourceTasks.push({ key, animes: isolatedAnimes, detailStore: isolatedDetailStore, promise: sourceLogContext.run(toLogSourceName(key), () => mangoSource.handleAnimes(animesImgo, queryTitle, isolatedAnimes, isolatedDetailStore, targetSeason)) });
    } else if (key === 'bilibili') {
      // 处理Bilibili来源
      sourceTasks.push({ key, animes: isolatedAnimes, detailStore: isolatedDetailStore, promise: sourceLogContext.run(key, () => bilibiliSource.handleAnimes(animesBilibili, queryTitle, isolatedAnimes, isolatedDetailStore, targetSeason)) });
    } else if (key === 'migu') {
      // 处理Migu来源
      sourceTasks.push({ key, animes: isolatedAnimes, detailStore: isolatedDetailStore, promise: sourceLogContext.run(key, () => miguSource.handleAnimes(animesMigu, queryTitle, isolatedAnimes, isolatedDetailStore, targetSeason)) });
    } else if (key === 'sohu') {
      // 处理Sohu来源
      sourceTasks.push({ key, animes: isolatedAnimes, detailStore: isolatedDetailStore, promise: sourceLogContext.run(key, () => sohuSource.handleAnimes(animesSohu, queryTitle, isolatedAnimes, isolatedDetailStore, targetSeason)) });
    } else if (key === 'leshi') {
      // 处理Leshi来源
      sourceTasks.push({ key, animes: isolatedAnimes, detailStore: isolatedDetailStore, promise: sourceLogContext.run(key, () => leshiSource.handleAnimes(animesLeshi, queryTitle, isolatedAnimes, isolatedDetailStore, targetSeason)) });
    } else if (key === 'xigua') {
      // 处理Xigua来源
      sourceTasks.push({ key, animes: isolatedAnimes, detailStore: isolatedDetailStore, promise: sourceLogContext.run(key, () => xiguaSource.handleAnimes(animesXigua, queryTitle, isolatedAnimes, isolatedDetailStore, targetSeason)) });
    } else if (key === 'maiduidui') {
      // 处理Maiduidui来源
      sourceTasks.push({ key, animes: isolatedAnimes, detailStore: isolatedDetailStore, promise: sourceLogContext.run(key, () => maiduiduiSource.handleAnimes(animesMaiduidui, queryTitle, isolatedAnimes, isolatedDetailStore, targetSeason)) });
    } else if (key === 'aiyifan') {
      // 处理Aiyifan来源
      sourceTasks.push({ key, animes: isolatedAnimes, detailStore: isolatedDetailStore, promise: sourceLogContext.run(key, () => aiyifanSource.handleAnimes(animesAiyifan, queryTitle, isolatedAnimes, isolatedDetailStore, targetSeason)) });
    } else if (key === 'hongguo') {
      // 处理红果短剧来源
      sourceTasks.push({ key, animes: isolatedAnimes, detailStore: isolatedDetailStore, promise: sourceLogContext.run(key, () => hongguoSource.handleAnimes(animesHongguo, queryTitle, isolatedAnimes, isolatedDetailStore, targetSeason)) });
    } else if (key === 'animeko') {
      // 处理Animeko来源
      sourceTasks.push({ key, animes: isolatedAnimes, detailStore: isolatedDetailStore, promise: sourceLogContext.run(key, () => animekoSource.handleAnimes(animesAnimeko, queryTitle, isolatedAnimes, isolatedDetailStore, targetSeason)) });
    }
  }

  // 并发执行所有源的handleAnimes
  const results = await Promise.allSettled(sourceTasks.map(task => task.promise));

  // 按SOURCE_ORDER顺序合并各源的独立结果到目标容器
  // 先处理的源数据优先保留（animeId去重、detailStore键去重）
  const existingAnimeIds = new Set(targetAnimesList.map(a => a.animeId));

  for (let i = 0; i < sourceTasks.length; i++) {
    if (results[i].status === 'rejected') {
      log("error", `[system] [executeSourceHandlers] 源 ${sourceTasks[i].key} 处理失败: ${results[i].reason}`);
      continue;
    }

    const { animes: isolatedAnimes, detailStore: isolatedDetailStore } = sourceTasks[i];

    // 合并动漫结果列表（使用 Set 确保 O(1) 检索，优先源先入为主）
    for (const anime of isolatedAnimes) {
      if (!existingAnimeIds.has(anime.animeId)) {
        targetAnimesList.push(anime);
        existingAnimeIds.add(anime.animeId);
      }
    }

    // 合并详情缓存（键去重，先到先得）
    for (const [key, value] of isolatedDetailStore) {
      if (!requestAnimeDetailsMap.has(key)) {
        requestAnimeDetailsMap.set(key, value);
      }
    }
  }
}

// Extracted function for GET /api/v2/search/anime
export async function searchAnime(url, preferAnimeId = null, preferSource = null, detailStore = null, targetPlatform = null, forceRefresh = false, searchOptions = {}) {
  // 单次搜索请求内启用 HTTP 响应复用缓存: 作为各源通用的请求级复用安全网, 借助 AsyncLocalStorage 做请求级隔离
  if (httpCacheContext.getStore()) {
    return searchAnimeBody(url, preferAnimeId, preferSource, detailStore, targetPlatform, forceRefresh, searchOptions);
  }
  return runWithHttpCache(() => searchAnimeBody(url, preferAnimeId, preferSource, detailStore, targetPlatform, forceRefresh, searchOptions));
}

async function searchAnimeBody(url, preferAnimeId = null, preferSource = null, detailStore = null, targetPlatform = null, forceRefresh = false, searchOptions = {}) {
  let queryTitle = normalizeSearchKeyword(url.searchParams.get("keyword") || "");

  // 搜索词杂音清理：移除画质/配音/版本等杂音词后再提交源站搜索
  if (globals.titleNoiseFilter) {
    queryTitle = queryTitle.replace(globals.titleNoiseFilter, '').trim();
  }

  let querySeason = url.searchParams.get("season");
  querySeason = querySeason ? parseInt(querySeason, 10) : null;
  let queryEpisode = url.searchParams.get("episode");
  queryEpisode = queryEpisode ? parseInt(queryEpisode, 10) : null;
  let tmdbSeasonBoundaries = null;
  log("info", `[system] [searchAnime] Search anime with keyword: ${queryTitle}, target season: ${querySeason}, target episode: ${queryEpisode}`);

  // 关键字为空直接返回，不用多余查询
  if (queryTitle === "") {
    return jsonResponse({
      errorCode: 0,
      success: true,
      errorMessage: "",
      animes: [],
    });
  }

  // 如果启用了搜索关键字繁转简，则进行转换
  if (globals.animeTitleSimplified) {
    const simplifiedTitle = simplized(queryTitle);
    log("info", `[system] [searchAnime] searchAnime converted traditional to simplified: ${queryTitle} -> ${simplifiedTitle}`);
    queryTitle = simplifiedTitle;
  }

  const requestAnimeDetailsMap = detailStore instanceof Map ? detailStore : new Map();
  const cacheKey = querySeason !== null ? `${queryTitle}_S${querySeason}` : queryTitle;

  // 收藏缓存命中后必须直接返回，不能因目标集数判断继续请求外部源。
  if (!forceRefresh && resolveFavoriteForSearchKeyword(cacheKey)) {
    const favoriteResults = getSearchCache(cacheKey, requestAnimeDetailsMap) || [];
    return jsonResponse({
      errorCode: 0,
      success: true,
      errorMessage: "",
      animes: favoriteResults.map(a => enrichAnimeSummary(a, requestAnimeDetailsMap)),
    });
  }

  // 检查普通搜索缓存；刷新收藏时显式跳过所有缓存。
  let cachedResults = forceRefresh ? null : getSearchCache(cacheKey, requestAnimeDetailsMap);

  // 如果带季度的特定缓存未命中，尝试获取不带季度的通用搜索缓存
  if (cachedResults === null && querySeason !== null) {
    const genericCachedResults = getSearchCache(queryTitle, requestAnimeDetailsMap);
    if (genericCachedResults !== null) {
      log("info", `[system] [searchAnime] Cache miss for ${cacheKey}, fallback to generic cache for ${queryTitle}`);
      cachedResults = genericCachedResults;
    }
  }

  if (cachedResults !== null) {
    let satisfied = checkEpisodeSatisfied(cachedResults, querySeason, queryEpisode, requestAnimeDetailsMap, targetPlatform);
    if (satisfied) {
      return jsonResponse({
        errorCode: 0,
        success: true,
        errorMessage: "",
        animes: cachedResults.map(a => enrichAnimeSummary(a, requestAnimeDetailsMap)),
      });
    } else {
      // 当前季度缓存未能满足目标集数，尝试顺延加载后续季度的缓存拼接
      let currentS = querySeason + 1;
      let combinedCachedResults = [...cachedResults];
      let cacheMissed = false;
      
      while (!satisfied && !cacheMissed) {
        const nextCacheKey = `${queryTitle}_S${currentS}`;
        const nextCache = getSearchCache(nextCacheKey, requestAnimeDetailsMap);
        if (nextCache !== null && nextCache.length > 0) {
          combinedCachedResults.push(...nextCache);
          satisfied = checkEpisodeSatisfied(combinedCachedResults, querySeason, queryEpisode, requestAnimeDetailsMap, targetPlatform);
          currentS++;
        } else {
          cacheMissed = true; 
        }
      }
      
      if (satisfied) {
        log("info", `[system] [LogVar-API] Episode ${queryEpisode} satisfied by combining cached seasons S${querySeason} to S${currentS - 1}`);
        return jsonResponse({
          errorCode: 0,
          success: true,
          errorMessage: "",
          animes: combinedCachedResults.map(a => enrichAnimeSummary(a, requestAnimeDetailsMap)),
        });
      }
      log("info", `[system] [LogVar-API] Episode ${queryEpisode} not satisfied in cache. Proceeding to network search.`);
    }
  }

  // Singleflight 并发搜索合并：同一关键词/季/源配置并发请求共享上游抓取结果，避免重复打上游触发限流
  const singleflightKey = !forceRefresh
    ? `${cacheKey}|${queryEpisode ?? ''}|${targetPlatform || ''}|${(globals.sourceOrderArr || []).join(',')}`
    : null;
  if (singleflightKey && PENDING_SEARCH_REQUESTS.has(singleflightKey)) {
    log("info", `[system] [searchAnime] 命中并发 Singleflight 复用: ${singleflightKey}`);
    const sharedPayload = await PENDING_SEARCH_REQUESTS.get(singleflightKey);
    if (sharedPayload?.details instanceof Map) {
      for (const [k, v] of sharedPayload.details) {
        if (!requestAnimeDetailsMap.has(k)) requestAnimeDetailsMap.set(k, v);
      }
    }
    return jsonResponse(sharedPayload.body);
  }

  const curAnimes = [];

  // 多链接合并解析：空格分隔的多个 URL → 聚合弹幕
  const urlRegex = /^(https?:\/\/)?([a-zA-Z0-9-]+\.)+[a-zA-Z]{2,6}(:\d+)?(\/[^\s]*)?$/;
  const spaceSeparatedUrls = queryTitle.split(/\s+/).filter(u => {
    const cleanUrl = u.replace(/@%?-?\d+(?:\.\d+)?$/, '');
    return urlRegex.test(cleanUrl);
  });
  if (spaceSeparatedUrls.length >= 2) {
    const mergeParts = spaceSeparatedUrls.map((singleUrl) => {
      const { source, realId } = resolveSourceAndRealId(singleUrl);
      return source ? `${source}:${realId}` : '';
    }).filter(Boolean);

    if (mergeParts.length >= 2) {
      const mergeUrl = mergeParts.join(MERGE_DELIMITER);

      // 逐链接获取网页标题，不可直连的平台跳过
      const titles = [];
      for (const singleUrl of spaceSeparatedUrls) {
        const { source } = resolveSourceAndRealId(singleUrl);
        if (source === 'animeko') {
          const bgmId = singleUrl.match(/(?:bgm\.tv|bangumi\.tv|bangumi\.lol|chii\.in)\/ep\/(\d+)/);
          titles.push(`【animeko】 BGMEp${bgmId ? bgmId[1] : '?'}`);
        } else if (source === 'bahamut') {
          titles.push(`【bahamut】 BahaSn${singleUrl.match(/sn=(\d+)/)?.[1] || '?'}`);
        } else {
          const pt = await sourceLogContext.run(toLogSourceName(source), () => getPageTitle(singleUrl));
          titles.push(`【${source}】 ${pt}`);
        }
      }
      const mergedTitle = titles.join('＆');

      const tmpAnime = Anime.fromJson({
        "animeId": 0,
        "bangumiId": "0",
        "animeTitle": queryTitle,
        "type": "",
        "typeDescription": "链接合并",
        "imageUrl": "",
        "startDate": "",
        "episodeCount": 1,
        "rating": 0,
        "isFavorited": true
      });

      const links = [{
        "name": "手动合并弹幕",
        "url": mergeUrl,
        "title": mergedTitle
      }];
      curAnimes.push(tmpAnime);
      addAnime(Anime.fromJson({...tmpAnime, links: links}), requestAnimeDetailsMap);
      if (globals.animes.length > globals.MAX_ANIMES) removeEarliestAnime();
      if (globals.localCacheValid && curAnimes.length !== 0) await updateLocalCaches();
      if (globals.redisValid && curAnimes.length !== 0) await updateRedisCaches();
      if (globals.localRedisValid && curAnimes.length !== 0) await updateLocalRedisCaches();
      const responseAnimes = curAnimes.map(({ links, ...pureAnime }) => pureAnime);
      return jsonResponse({
        errorCode: 0,
        success: true,
        errorMessage: "",
        animes: responseAnimes
      });
    }
  }

  // 单链接弹幕解析
  if (urlRegex.test(queryTitle)) {
    const tmpAnime = Anime.fromJson({
      "animeId": 0,
      "bangumiId": "0",
      "animeTitle": queryTitle,
      "type": "",
      "typeDescription": "链接解析",
      "imageUrl": "",
      "startDate": "",
      "episodeCount": 1,
      "rating": 0,
      "isFavorited": true
    });

    let platform = "unknown";
    if (queryTitle.includes(".qq.com")) {
      platform = "qq";
    } else if (queryTitle.includes(".iqiyi.com")) {
      platform = "qiyi";
    } else if (queryTitle.includes(".mgtv.com")) {
      platform = "imgo";
    } else if (queryTitle.includes(".youku.com")) {
      platform = "youku";
    } else if (queryTitle.includes(".bilibili.com") || queryTitle.includes('b23.tv')) {
      platform = "bilibili1";
    } else if (queryTitle.includes('.miguvideo.com')) {
      platform = "migu";
    } else if (queryTitle.includes('.sohu.com')) {
      platform = "sohu";
    } else if (queryTitle.includes('.le.com')) {
      platform = "leshi";
    } else if (queryTitle.includes('.douyin.com') || queryTitle.includes('.ixigua.com')) {
      platform = "xigua";
    } else if (queryTitle.includes('.mddcloud.com.cn')) {
      platform = "maiduidui";
    } else if (queryTitle.includes('.yfsp.tv')) {
      platform = "aiyifan";
    } else if (isHongguoPlayerUrl(queryTitle)) {
      platform = "hongguo";
    } else if (/(?:bgm|bangumi)\.(?:tv|lol)\/ep\/|chii\.in\/ep\//.test(queryTitle)) {
      platform = "animeko";
    } else if (queryTitle.includes('ani.gamer.com.tw')) {
      platform = "bahamut";
    }

    // 提取 animeko/bahamut 的视频标识符（无法直连获取网页标题）
    let extractedId = queryTitle;
    let pageTitle = queryTitle;
    if (platform === 'animeko') {
      const m = queryTitle.match(/(?:bgm\.tv|bangumi\.tv|bangumi\.lol|chii\.in)\/ep\/(\d+)/);
      extractedId = m ? m[1] : queryTitle;
      pageTitle = `BGMEp${extractedId}`;
    } else if (platform === 'bahamut') {
      const m = queryTitle.match(/sn=(\d+)/);
      extractedId = m ? m[1] : queryTitle;
      pageTitle = `BahaSn${extractedId}`;
    } else if (platform === 'hongguo') {
      pageTitle = '红果短剧';
    } else {
      // 将源标识符统一映射到日志标签规范名称
      pageTitle = await sourceLogContext.run(toLogSourceName(platform), () => getPageTitle(queryTitle));
    }

    const links = [{
      "name": "手动解析链接弹幕",
      "url": extractedId,
      "title": `【${platform}】 ${pageTitle}`
    }];
    curAnimes.push(tmpAnime);
    addAnime(Anime.fromJson({...tmpAnime, links: links}), requestAnimeDetailsMap);
    if (globals.animes.length > globals.MAX_ANIMES) removeEarliestAnime();

    // 如果有新的anime获取到，则更新本地缓存
    if (globals.localCacheValid && curAnimes.length !== 0) {
      await updateLocalCaches();
    }
    // 如果有新的anime获取到，则更新redis
    if (globals.redisValid && curAnimes.length !== 0) {
      await updateRedisCaches();
    }
    if (globals.localRedisValid && curAnimes.length !== 0) {
      await updateLocalRedisCaches();
    }

    // 构造响应 DTO：剥离合并产生的 links，确保接口纯净
    const responseAnimes = curAnimes.map(({ links, ...pureAnime }) => pureAnime);

    return jsonResponse({
      errorCode: 0,
      success: true,
      errorMessage: "",
      animes: responseAnimes,
    });
  }

  const executeNetworkSearch = async () => {
  try {
    // 根据 sourceOrderArr 动态构建逐源管道：每个源形成独立的 search → handleAnimes 流水线
    log("info", `[system] [LogVar-API] Search sourceOrderArr: ${globals.sourceOrderArr}`);

    // 存储各源搜索结果的容器，供S2+季度扩展逻辑读取
    const resultData = {};

    // 源Key到对应搜索Promise的映射
    const sourceSearchMap = {};
    for (const source of globals.sourceOrderArr) {
      if (source === "360") sourceSearchMap[source] = sourceLogContext.run(toLogSourceName(source), () => kan360Source.search(queryTitle));
      else if (source === "vod") sourceSearchMap[source] = sourceLogContext.run(toLogSourceName(source), () => vodSource.search(queryTitle, preferAnimeId, preferSource));
      else if (source === "tmdb") sourceSearchMap[source] = sourceLogContext.run(toLogSourceName(source), () => tmdbSource.search(queryTitle));
      else if (source === "douban") sourceSearchMap[source] = sourceLogContext.run(toLogSourceName(source), () => doubanSource.search(queryTitle));
      else if (source === "renren") sourceSearchMap[source] = sourceLogContext.run(toLogSourceName(source), () => renrenSource.search(queryTitle));
      else if (source === "hanjutv") sourceSearchMap[source] = sourceLogContext.run(toLogSourceName(source), () => hanjutvSource.search(queryTitle));
      else if (source === "bahamut") sourceSearchMap[source] = sourceLogContext.run(toLogSourceName(source), () => bahamutSource.search(queryTitle));
      else if (source === "dandan") sourceSearchMap[source] = sourceLogContext.run(toLogSourceName(source), () => dandanSource.search(queryTitle));
      else if (source === "custom") sourceSearchMap[source] = sourceLogContext.run(toLogSourceName(source), () => customSource.search(queryTitle));
      else if (source === "tencent") sourceSearchMap[source] = sourceLogContext.run(toLogSourceName(source), () => tencentSource.search(queryTitle));
      else if (source === "youku") sourceSearchMap[source] = sourceLogContext.run(toLogSourceName(source), () => youkuSource.search(queryTitle));
      else if (source === "iqiyi") sourceSearchMap[source] = sourceLogContext.run(toLogSourceName(source), () => iqiyiSource.search(queryTitle));
      else if (source === "imgo") sourceSearchMap[source] = sourceLogContext.run(toLogSourceName(source), () => mangoSource.search(queryTitle));
      else if (source === "bilibili") sourceSearchMap[source] = sourceLogContext.run(toLogSourceName(source), () => bilibiliSource.search(queryTitle));
      else if (source === "migu") sourceSearchMap[source] = sourceLogContext.run(toLogSourceName(source), () => miguSource.search(queryTitle));
      else if (source === "sohu") sourceSearchMap[source] = sourceLogContext.run(toLogSourceName(source), () => sohuSource.search(queryTitle));
      else if (source === "leshi") sourceSearchMap[source] = sourceLogContext.run(toLogSourceName(source), () => leshiSource.search(queryTitle));
      else if (source === "xigua") sourceSearchMap[source] = sourceLogContext.run(toLogSourceName(source), () => xiguaSource.search(queryTitle));
      else if (source === "maiduidui") sourceSearchMap[source] = sourceLogContext.run(toLogSourceName(source), () => maiduiduiSource.search(queryTitle));
      else if (source === "aiyifan") sourceSearchMap[source] = sourceLogContext.run(toLogSourceName(source), () => aiyifanSource.search(queryTitle));
      else if (source === "hongguo") sourceSearchMap[source] = sourceLogContext.run(toLogSourceName(source), () => hongguoSource.search(queryTitle));
      else if (source === "animeko") sourceSearchMap[source] = sourceLogContext.run(toLogSourceName(source), () => animekoSource.search(queryTitle));
    }

    // 单源并发搜索独立超时预算（超时源优雅跳过，绝不阻塞已成功返回的其他平台）
    const sourceTimeoutMs = Number.isFinite(searchOptions?.timeoutMs)
      ? searchOptions.timeoutMs
      : (Number.isFinite(globals.sourceSearchTimeout) ? globals.sourceSearchTimeout : 4000);

    // 构建逐源管道：每个源 search 完成后，通过 executeSourceHandlers 处理 handleAnimes
    // 传入仅含当前源数据的 resultData，使 executeSourceHandlers 仅处理该源
    const pipelineTasks = globals.sourceOrderArr.map(source => {
      const isolatedAnimes = [];
      const isolatedDetailStore = new Map();
      const rawPipelinePromise = sourceSearchMap[source].then(async searchResult => {
        resultData[source] = searchResult;
        await executeSourceHandlers({ [source]: searchResult }, queryTitle, isolatedAnimes, isolatedDetailStore, querySeason, preferAnimeId, preferSource);
      });
      const pipelinePromise = raceWithSourceTimeout(rawPipelinePromise, sourceTimeoutMs, source);
      return { key: source, animes: isolatedAnimes, detailStore: isolatedDetailStore, promise: pipelinePromise };
    });

    // 并发执行所有逐源管道，每个管道内部 search 完成后立即衔接 handleAnimes
    const pipelineResults = await Promise.allSettled(pipelineTasks.map(task => task.promise));

    // 按SOURCE_ORDER顺序合并各管道的独立结果到目标容器
    // 先处理的源数据优先保留（animeId去重、detailStore键去重）
    const existingAnimeIds = new Set(curAnimes.map(a => a.animeId));

    for (let i = 0; i < pipelineTasks.length; i++) {
      if (pipelineResults[i].status === 'rejected') {
        log("error", `[system] [searchAnime] 源 ${pipelineTasks[i].key} 管道处理失败: ${pipelineResults[i].reason}`);
        continue;
      }
      if (pipelineResults[i].value?.timedOut) {
        continue;
      }

      const { animes: isolatedAnimes, detailStore: isolatedDetailStore } = pipelineTasks[i];

      // 合并动漫结果列表（使用 Set 确保 O(1) 检索，优先源先入为主）
      for (const anime of isolatedAnimes) {
        if (!existingAnimeIds.has(anime.animeId)) {
          curAnimes.push(anime);
          existingAnimeIds.add(anime.animeId);
        }
      }

      // 合并详情缓存（键去重，先到先得）
      for (const [key, value] of isolatedDetailStore) {
        if (!requestAnimeDetailsMap.has(key)) {
          requestAnimeDetailsMap.set(key, value);
        }
      }
    }

    // 缓存首季/默认请求结果，剥离附加链接
    if (curAnimes.length > 0) {
      setSearchCache(cacheKey, curAnimes.map(a => enrichAnimeSummary(a, requestAnimeDetailsMap)), requestAnimeDetailsMap);
    }

    // 判断当前获取的季度是否已包含用户指定的集数
    const unsatisfiedPlatforms = new Set();
    const isEpisodeSatisfied = checkEpisodeSatisfied(curAnimes, querySeason, queryEpisode, requestAnimeDetailsMap, targetPlatform, unsatisfiedPlatforms);

    // 若未包含且用户指定了季度，推导最大季并扩展至后续季以辅助跨季匹配
    if (!isEpisodeSatisfied && querySeason !== null) {
      let maxSeason = querySeason;
      for (const source of globals.sourceOrderArr) {
        const rawAnimes = resultData[source];
        if (Array.isArray(rawAnimes)) {
          for (const item of rawAnimes) {
            const list = (item && Array.isArray(item.list)) ? item.list : [item];
            for (const a of list) {
              if (!a) continue;
              // 用titleMatches过滤与查询无关的条目，仅从相关结果中提取季号
              const testTitle = a.animeTitle || a.title || a.name || a.name_cn || "";
              if (testTitle && !titleMatches(testTitle, queryTitle, null, true, 0.6)) continue;
              const s = extractSeasonNumberFromAnimeTitle(testTitle).season;
              if (s !== null && s > maxSeason) maxSeason = s;
            }
          }
        }
      }

      if (maxSeason > querySeason) {
        log("info", `[system] [LogVar-API] Episode ${queryEpisode} not satisfied in Season ${querySeason}. Parallel mapping to S${querySeason + 1}~S${maxSeason}...`);
        // 依据 bangumi-data 的 TMDB 季边界定位目标集所在季, 跨季扩展直接收敛至目标季并跳过无关中间季, 集数扣减交由 findCrossSeasonEpisodeMap 借 TMDB 边界完成
        let targetSeasons = [];
        if (globals.useBangumiData && queryEpisode) {
          tmdbSeasonBoundaries = await getTmdbSeasonBoundaries(queryTitle);
          if (tmdbSeasonBoundaries && tmdbSeasonBoundaries.length >= 2) {
            for (let i = tmdbSeasonBoundaries.length - 1; i >= 0; i--) {
              const b = tmdbSeasonBoundaries[i];
              if (queryEpisode >= b.startEpisode) {
                targetSeasons = [b.order];
                break;
              }
            }
          }
        }

        const expansionStart = targetSeasons.length > 0 ? Math.min(...targetSeasons) : querySeason + 1;
        const expansionEnd = targetSeasons.length > 0 ? Math.max(...targetSeasons) : maxSeason;

        const expandPromises = [];
        for (const source of globals.sourceOrderArr) {
          if (!resultData[source]) continue;
          // 在PLATFORM_ORDER模式下，跳过已满足平台的对应源；unsatisfied为空时不跳过
          if (targetPlatform && unsatisfiedPlatforms.size > 0 && !unsatisfiedPlatforms.has(source)) continue;
          // 源间并发、源内顺序，防止同源并发导致模块级缓存竞态
          expandPromises.push((async () => {
            const sourceResults = [];
            for (let s = expansionStart; s <= expansionEnd; s++) {
              const seasonAnimes = [];
              await executeSourceHandlers({ [source]: resultData[source] }, queryTitle, seasonAnimes, requestAnimeDetailsMap, s, preferAnimeId, preferSource);
              if (seasonAnimes.length > 0) {
                setSearchCache(`${queryTitle}_S${s}`, seasonAnimes.map(({ links, ...pureAnime }) => pureAnime), requestAnimeDetailsMap);
              }
              sourceResults.push(seasonAnimes);
            }
            return sourceResults;
          })());
        }
        const expandedResults = (await Promise.all(expandPromises)).flat();
        for (const res of expandedResults) {
          curAnimes.push(...res);
        }
      }
    }
  } catch (error) {
    log("error", "[system] [LogVar-API] 发生错误:", error);
  }

  // 执行源合并逻辑（支持常规配对组和自定义规则表触发）
  const hasMergePairs = globals.mergeSourcePairs && globals.mergeSourcePairs.length > 0;
  const hasCustomRules = globals.customMergeRules && globals.customMergeRules.length > 0;
  if (hasMergePairs || hasCustomRules) {
    await applyMergeLogic(curAnimes, requestAnimeDetailsMap);
  }

  storeAnimeIdsToMap(curAnimes, queryTitle);

  // 如果启用了集标题过滤，则为每个动漫添加过滤后的 episodes
  if (globals.enableAnimeEpisodeFilter) {
    const validAnimes = [];
    for (const anime of curAnimes) {
      // 首先检查剧名是否包含过滤关键词
      const animeTitle = anime.animeTitle || '';
      if (globals.animeTitleFilter && globals.animeTitleFilter.test(animeTitle)) {
        log("info", `[searchAnime] Anime ${anime.animeId} filtered by name: ${animeTitle}`);
        continue; // 跳过该动漫
      }

      const animeData =
        resolveAnimeByIdFromDetailStore(anime?.bangumiId, requestAnimeDetailsMap, anime?.source) ||
        resolveAnimeByIdFromDetailStore(anime?.animeId, requestAnimeDetailsMap, anime?.source) ||
        resolveAnimeById(anime?.bangumiId, requestAnimeDetailsMap, anime?.source) ||
        resolveAnimeById(anime?.animeId, requestAnimeDetailsMap, anime?.source);
      if (animeData && animeData.links) {
        let episodesList = animeData.links.map((link, index) => ({
          episodeId: link.id,
          episodeTitle: link.title,
          episodeNumber: index + 1
        }));

        // 应用过滤
        episodesList = episodesList.filter(episode => {
          return !globals.episodeTitleFilter.test(episode.episodeTitle);
        });

        log("info", `[searchAnime] Anime ${anime.animeId} filtered episodes: ${episodesList.length}/${animeData.links.length}`);

        // 只有当过滤后还有有效剧集时才保留该动漫
        if (episodesList.length > 0) {
          validAnimes.push(anime);
        }
      }
    }
    // 用过滤后的动漫列表替换原列表
    curAnimes.length = 0;
    curAnimes.push(...validAnimes);
  }

    // 如果有新的anime获取到，则更新本地缓存
    if (globals.localCacheValid && curAnimes.length !== 0) {
      await updateLocalCaches();
    }
    // 如果有新的anime获取到，则更新redis
    if (globals.redisValid && curAnimes.length !== 0) {
      await updateRedisCaches();
    }
    if (globals.localRedisValid && curAnimes.length !== 0) {
      await updateLocalRedisCaches();
    }

    // 构造响应 DTO：剥离合并产生的 links，并补充结构化摘要字段
    const responseAnimes = curAnimes.map(a => enrichAnimeSummary(a, requestAnimeDetailsMap));

    // 缓存搜索结果
    if (responseAnimes.length > 0) {
      const cacheKey = querySeason !== null ? `${queryTitle}_S${querySeason}` : queryTitle;
      setSearchCache(cacheKey, responseAnimes, requestAnimeDetailsMap);
    }

    return {
      body: {
        errorCode: 0,
        success: true,
        errorMessage: "",
        animes: responseAnimes,
        tmdbSeasonBoundaries,
      },
      details: requestAnimeDetailsMap
    };
  };

  if (singleflightKey) {
    const taskPromise = executeNetworkSearch();
    PENDING_SEARCH_REQUESTS.set(singleflightKey, taskPromise);
    try {
      const payload = await taskPromise;
      return jsonResponse(payload.body);
    } finally {
      PENDING_SEARCH_REQUESTS.delete(singleflightKey);
    }
  }

  const payload = await executeNetworkSearch();
  return jsonResponse(payload.body);

}

export function filterSameEpisodeTitle(filteredTmpEpisodes) {
    const filteredEpisodes = filteredTmpEpisodes.filter((episode, index, episodes) => {
        // 查找当前 episode 标题是否在之前的 episodes 中出现过
        return !episodes.slice(0, index).some(prevEpisode => {
            return prevEpisode.episodeTitle === episode.episodeTitle;
        });
    });
    // 对聚合采集源（如360）中来自不同平台的同名集号做二次去重
    // 同一集号保留首次出现（最早平台）的条目
    const seenNumbers = new Set();
    return filteredEpisodes.filter(ep => {
        const num = extractEpisodeNumberFromTitle(ep.episodeTitle);
        if (num === null) return true;
        if (seenNumbers.has(num)) return false;
        seenNumbers.add(num);
        return true;
    });
}

/**
 * 计算平台匹配得分 (新增函数 - 用于支持合并源模糊匹配和杂质过滤)
 * @param {string} candidatePlatform 候选平台字符串 (e.g., "bilibili&dandan")
 * @param {string} targetPlatform 目标配置字符串 (e.g., "bilibili1&dandan")
 * @returns {number} 得分：越高越好，0表示不匹配
 */
function getPlatformMatchScore(candidatePlatform, targetPlatform) {
  if (!candidatePlatform || !targetPlatform) return 0;
  
  // 预处理：按半角/全角 & 分割，转小写去空格并去重，避免合并标题重复标签抬高杂质长度导致评分失真
  const cParts = [...new Set(candidatePlatform.split(/[&＆]/).map(s => s.trim().toLowerCase()).filter(s => s))];
  const tParts = [...new Set(targetPlatform.split(/[&＆]/).map(s => s.trim().toLowerCase()).filter(s => s))];
  
  let matchCount = 0;

  // 计算交集：统计有多少个目标平台在候选平台中存在
  // 使用 includes 进行模糊匹配，解决部分平台名称差异问题
  for (const tPart of tParts) {
    const isFound = cParts.some(cPart => 
        cPart === tPart || 
        (cPart.includes(tPart) && tPart.length > 2) || 
        (tPart.includes(cPart) && cPart.length > 2)
    );
    if (isFound) {
        matchCount++;
    }
  }
  
  if (matchCount === 0) return 0;

  // 评分公式：基于命中数计算权重，其次考虑候选长度（越短越好，即杂质越少分越高）
  // 示例: Target="bilibili"
  // Candidate="bilibili" -> Match=1, Len=1 -> 1000 - 1 = 999 (Best)
  // Candidate="animeko&bilibili" -> Match=1, Len=2 -> 1000 - 2 = 998 (Valid but lower score)
  return (matchCount * 1000) - cParts.length;
}

// 辅助函数：从标题中提取来源平台列表 (新增函数 - 适配合并源标题格式)
function extractPlatformFromTitle(title) {
    const match = title.match(/from\s+([a-zA-Z0-9&＆]+)/i);
    return match ? match[1] : null;
}

// AI 匹配短时内存缓存（按 globals.envs 实例隔离，既支持运行期连播复用又保证测试重新 init 时自动隔离）
let AI_MATCH_CACHE_BY_ENV = new WeakMap();
const AI_MATCH_CACHE_MAX_SIZE = 200;

function getAiMatchCacheStore() {
  const envKey = globals.envs;
  if (!envKey || typeof envKey !== 'object') {
    return null;
  }
  let store = AI_MATCH_CACHE_BY_ENV.get(envKey);
  if (!store) {
    store = new Map();
    AI_MATCH_CACHE_BY_ENV.set(envKey, store);
  }
  return store;
}

export function clearAiMatchCache() {
  AI_MATCH_CACHE_BY_ENV = new WeakMap();
  URL_DURATION_CACHE.clear();
  SUBSOURCE_RAW_CACHE.clear();
}

// 根据集数匹配episode（返回命中集与命中类型：exact_title / array_index / episode_number）
function findEpisodeWithMeta(filteredEpisodes, episode, targetEpisode, platform = null) {
  if (!filteredEpisodes || filteredEpisodes.length === 0) {
    return { episode: null, matchKind: null };
  }

  // 如果指定了平台，先过滤出该平台的集数（支持合并源模糊匹配）
  let platformEpisodes = filteredEpisodes;
  if (platform) {
    platformEpisodes = filteredEpisodes.filter(ep => {
      const epTitlePlatform = extractEpisodeTitle(ep.episodeTitle);
      return getPlatformMatchScore(epTitlePlatform, platform) > 0;
    });
  }

  if (platformEpisodes.length === 0) {
    return { episode: null, matchKind: null };
  }

  // 策略1：从集标题中提取集数进行匹配（当应用了偏移且 episode !== targetEpisode 时需定位偏移后的集号）
  const expectedTitleNumber = targetEpisode;
  for (const ep of platformEpisodes) {
    const extractedNumber = extractEpisodeNumberFromTitle(ep.episodeTitle);
    if (extractedNumber !== null && extractedNumber === expectedTitleNumber) {
      log("info", `Found episode by title number: ${ep.episodeTitle} (extracted: ${extractedNumber})`);
      return { episode: ep, matchKind: 'exact_title' };
    }
  }

  // 策略2：使用数组索引
  if (targetEpisode >= 1 && platformEpisodes.length >= targetEpisode) {
    const fallbackEp = platformEpisodes[targetEpisode - 1];
    log("info", `Using fallback array index for episode ${targetEpisode}: ${fallbackEp.episodeTitle}`);
    return { episode: fallbackEp, matchKind: 'array_index' };
  }

  // 策略3：使用episodeNumber字段匹配
  for (const ep of platformEpisodes) {
    if (ep.episodeNumber && parseInt(ep.episodeNumber, 10) === targetEpisode) {
      log("info", `Found episode by episodeNumber: ${ep.episodeTitle} (episodeNumber: ${ep.episodeNumber})`);
      return { episode: ep, matchKind: 'episode_number' };
    }
  }

  return { episode: null, matchKind: null };
}

// 兼容旧签名的集数匹配封装
function findEpisodeByNumber(filteredEpisodes, episode, targetEpisode, platform = null) {
  return findEpisodeWithMeta(filteredEpisodes, episode, targetEpisode, platform).episode;
}

/**
 * 提取单条动漫的过滤后有效正片集列表（结合 episodeType 与 episodeTitleFilter）
 * @param {Object} bangumiData
 * @param {boolean} [allowSpecials=false] - 查询 S0 或显式 SP/OVA 时放行特别篇
 */
function getFilteredEpisodesForMatch(bangumiData, allowSpecials = false) {
  if (!bangumiData?.success || !Array.isArray(bangumiData?.bangumi?.episodes)) {
    return [];
  }
  const filteredTmpEpisodes = bangumiData.bangumi.episodes.filter(ep => {
    if (!allowSpecials && ep.episodeType && ep.episodeType !== 'main') {
      return false;
    }
    if (!allowSpecials && globals.episodeTitleFilter.test(ep.episodeTitle)) {
      return false;
    }
    return true;
  });
  return filterSameEpisodeTitle(filteredTmpEpisodes);
}

/**
 * 组装候选条目在特定平台列表下的集数命中情况与平台得分
 * 默认采用“软加权 + 自动降级”，仅在 strictPlatform=true 时做硬过滤
 */
function resolveCandidatePlatformAndEpisode(anime, filteredEpisodes, isMovieMode, season, episode, offsets, dynamicPlatformOrder, isPreferredAnime, strictPlatform = false) {
  const identityPlatform = extractPlatformFromTitle(anime.animeTitle) || anime.source;
  const orderList = Array.isArray(dynamicPlatformOrder) && dynamicPlatformOrder.length > 0 ? dynamicPlatformOrder : [null];
  const explicitTargetPlatform = orderList.find(p => p !== null) || null;
  const hasExplicitPlatform = Boolean(explicitTargetPlatform);

  let matchedEpisode = null;
  let episodeMatchKind = null;
  let matchedPlatform = null;
  let platformRankIndex = -1;
  let platformMatchScore = 0;

  // 严格平台过滤：仅尝试显式目标平台，绝不回退到其他平台
  const activeOrderList = strictPlatform && explicitTargetPlatform ? [explicitTargetPlatform] : orderList;

  if (isMovieMode) {
    if (filteredEpisodes.length === 0) {
      return { matchedEpisode: null, episodeMatchKind: null, matchedPlatform: null, platformRankIndex: -1, platformMatchScore: 0 };
    }
    for (let idx = 0; idx < activeOrderList.length; idx++) {
      const plat = activeOrderList[idx];
      if (plat) {
        const targetEp = filteredEpisodes.find(ep => getPlatformMatchScore(extractEpisodeTitle(ep.episodeTitle) || identityPlatform, plat) > 0);
        if (targetEp) {
          matchedEpisode = targetEp;
          episodeMatchKind = 'exact_title';
          matchedPlatform = plat;
          platformRankIndex = idx;
          break;
        }
      } else if (!matchedEpisode) {
        matchedEpisode = filteredEpisodes[0];
        episodeMatchKind = 'array_index';
        platformRankIndex = idx;
        break;
      }
    }
    if (!matchedEpisode && !strictPlatform && (isPreferredAnime || !hasExplicitPlatform)) {
      matchedEpisode = filteredEpisodes[0];
      episodeMatchKind = 'array_index';
    }
  } else {
    let targetEpisode = episode;
    if (offsets && season !== null && offsets[String(season)] !== undefined) {
      targetEpisode = computeTargetEpisode(offsets, season, episode, filteredEpisodes, targetEpisode);
    }

    // 遍历动态平台顺序，找到第一个真正有分集命中的顺位
    for (let idx = 0; idx < activeOrderList.length; idx++) {
      const plat = activeOrderList[idx];
      const res = findEpisodeWithMeta(filteredEpisodes, episode, targetEpisode, plat);
      if (res.episode) {
        matchedEpisode = res.episode;
        episodeMatchKind = res.matchKind;
        matchedPlatform = plat;
        platformRankIndex = idx;
        break;
      }
    }

    // 默认软加权模式：若首选平台未命中（如无版权或无该集），自动降级到无平台过滤兜底
    if (!matchedEpisode && !strictPlatform) {
      const fallbackRes = findEpisodeWithMeta(filteredEpisodes, episode, targetEpisode, null);
      if (fallbackRes.episode) {
        matchedEpisode = fallbackRes.episode;
        episodeMatchKind = fallbackRes.matchKind;
      }
    }
  }

  if (matchedEpisode) {
    const epPlatform = extractEpisodeTitle(matchedEpisode.episodeTitle);
    const candidatePlatform = [...new Set([identityPlatform, epPlatform].filter(Boolean)
      .flatMap(p => p.split(/[&＆]/).map(s => s.trim().toLowerCase())).filter(Boolean))].join('&');
    const scoringTargetPlatform = matchedPlatform || (hasExplicitPlatform ? explicitTargetPlatform : null);
    if (scoringTargetPlatform) {
      platformMatchScore = getPlatformMatchScore(candidatePlatform, scoringTargetPlatform);
      if (platformMatchScore === 0) {
        platformRankIndex = -1;
        if (strictPlatform) {
          return { matchedEpisode: null, episodeMatchKind: null, matchedPlatform: null, platformRankIndex: -1, platformMatchScore: 0 };
        }
      }
    }
  }

  return {
    matchedEpisode,
    episodeMatchKind,
    matchedPlatform,
    platformRankIndex,
    platformMatchScore
  };
}

async function matchAniAndEpByAi(season, episode, year, searchData, title, req, dynamicPlatformOrder, preferAnimeId, detailStore = null, extraOptions = {}) {
  const aiBaseUrl = globals.aiBaseUrl;
  const aiModel = globals.aiModel;
  const aiApiKey = globals.aiApiKey;
  const aiMatchPrompt = globals.aiMatchPrompt;

  if (!globals.aiValid || !aiMatchPrompt) {
    log("warn", "AI configuration is incomplete, falling back to normal matching");
    return { resEpisode: null, resAnime: null };
  }

  const { matchContext = {}, tmdbMeta = null, offsets = null, rankedCandidates = [] } = extraOptions || {};
  const ruleScoreMap = new Map(rankedCandidates.map(item => [String(item.anime?.animeId), item.totalScore]));

  // 构建 AI 缓存键（连播同一部剧的下一集时直接复用 AI 选中的番剧 ID，避免重复消耗 Token 和耗时）
  const candFingerprint = searchData.animes.map(a => `${a.animeId}:${a.episodeCount || 0}`).join(',');
  const durationBucket = matchContext.videoDuration ? Math.round(matchContext.videoDuration / 300) : 0;
  const aiCacheKey = `${title}|${season ?? ''}|${year ?? ''}|${matchContext.mediaHint || ''}|${durationBucket}|${preferAnimeId || ''}|${candFingerprint}`;
  const aiCacheStore = getAiMatchCacheStore();
  const cachedAiEntry = aiCacheStore ? aiCacheStore.get(aiCacheKey) : null;
  const ttlMs = Math.max(1, globals.searchCacheMinutes || 3) * 60 * 1000;

  let parsedResponse = null;
  if (cachedAiEntry && (Date.now() - cachedAiEntry.timestamp) < ttlMs) {
    parsedResponse = cachedAiEntry.parsedResponse;
    log("info", `[system] [match] 命中 AI 选剧缓存: ${title} -> animeIndex=${parsedResponse?.animeIndex}`);
  }

  const aiClient = new AIClient({
    apiKey: aiApiKey,
    baseURL: aiBaseUrl,
    model: aiModel,
    systemPrompt: aiMatchPrompt
  });

  const tmdbSeasonInfo = tmdbMeta?.seasons?.find(s => s.seasonNumber === season) || null;

  const matchData = {
    title,
    season,
    episode,
    year,
    fileName: matchContext.rawFileName || null,
    videoDuration: matchContext.videoDuration || null,
    mediaHint: matchContext.mediaHint || matchContext.durationHint || null,
    tmdbSeasonInfo: tmdbMeta ? {
      isAnimation: tmdbMeta.isAnimation,
      firstAirYear: tmdbMeta.firstAirYear,
      targetSeason: tmdbSeasonInfo
    } : null,
    dynamicPlatformOrder,
    preferAnimeId,
    animes: searchData.animes.map(anime => {
      const normalizedAnimeTitle = anime.animeTitle || '';
      const match = normalizedAnimeTitle.match(/^(.*?)\(\d{4}\)/);
      const cleanTitle = match ? match[1].trim() : normalizedAnimeTitle.split("(")[0].trim();
      const bData = getBangumiDataForMatch(anime, detailStore);
      const validEps = getFilteredEpisodesForMatch(bData);
      return {
        animeId: anime.animeId,
        animeTitle: cleanTitle,
        rawAnimeTitle: normalizedAnimeTitle,
        aliases: anime.aliases || [],
        type: anime.type,
        typeDescription: anime.typeDescription || anime.type,
        year: extractAnimeYear(anime),
        startDate: anime.startDate || null,
        episodeCount: anime.episodeCount,
        source: anime.source,
        platform: extractPlatformFromTitle(normalizedAnimeTitle) || anime.source,
        ruleScore: ruleScoreMap.get(String(anime.animeId)) ?? null,
        sampleEpisodes: validEps.slice(0, 3).map(ep => ep.episodeTitle)
      };
    })
  };

  try {
    if (!parsedResponse) {
      // userPrompt 传入完整结构化上下文
      const userPrompt = JSON.stringify(matchData, null, 2);

      const aiResponse = await aiClient.ask(userPrompt);
      log("info", `AI match response: ${aiResponse}`);

      try {
        const jsonMatch = aiResponse.match(/```json\s*([\s\S]*?)\s*```|```([\s\S]*?)\s*```|({[\s\S]*})/);
        const jsonString = jsonMatch ? (jsonMatch[1] || jsonMatch[2] || jsonMatch[3]) : aiResponse;
        parsedResponse = JSON.parse(jsonString.trim());
      } catch (parseError) {
        log("error", `Failed to parse AI response: ${parseError.message}`);
        return { resEpisode: null, resAnime: null };
      }

      if (aiCacheStore) {
        if (aiCacheStore.size >= AI_MATCH_CACHE_MAX_SIZE) {
          const oldestKey = aiCacheStore.keys().next().value;
          aiCacheStore.delete(oldestKey);
        }
        aiCacheStore.set(aiCacheKey, { parsedResponse, timestamp: Date.now() });
      }
    }

    const animeIndex = parsedResponse.animeIndex;

    if (animeIndex === null || animeIndex === undefined) {
      return { resEpisode: null, resAnime: null };
    }

    const selectedAnime = searchData.animes[animeIndex];
    if (!selectedAnime) {
      log("error", `AI returned invalid anime index: ${animeIndex}`);
      return { resEpisode: null, resAnime: null };
    }

    const bangumiData = getBangumiDataForMatch(selectedAnime, detailStore);
    if (!bangumiData?.success || !bangumiData?.bangumi?.episodes) {
      return { resEpisode: null, resAnime: null };
    }

    let filteredEpisode = null;
    const isMovieMode = !(season && episode);

    if (!isMovieMode) {
      const filteredEpisodes = getFilteredEpisodesForMatch(bangumiData);
      log("info", "过滤后的集标题", filteredEpisodes.map(ep => ep.episodeTitle));

      const aiTargetEp = Number.isInteger(Number(parsedResponse.targetEpisode)) && Number(parsedResponse.targetEpisode) > 0
        ? Number(parsedResponse.targetEpisode)
        : episode;
      const resolved = resolveCandidatePlatformAndEpisode(
        selectedAnime,
        filteredEpisodes,
        false,
        season,
        aiTargetEp,
        offsets,
        dynamicPlatformOrder,
        false
      );
      filteredEpisode = resolved.matchedEpisode;
    } else {
      const resolved = resolveCandidatePlatformAndEpisode(
        selectedAnime,
        bangumiData.bangumi.episodes,
        true,
        null,
        null,
        null,
        dynamicPlatformOrder,
        false
      );
      filteredEpisode = resolved.matchedEpisode;
    }

    return { resEpisode: filteredEpisode, resAnime: selectedAnime };
  } catch (error) {
    log("error", `AI matching failed: ${error.message}`);
    return { resEpisode: null, resAnime: null };
  }
}

export function getBangumiDataForMatch(anime, detailStore = null) {
  const detailAnime =
    resolveAnimeByIdFromDetailStore(anime?.bangumiId, detailStore, anime?.source) ||
    resolveAnimeByIdFromDetailStore(anime?.animeId, detailStore, anime?.source);

  if (!detailAnime) {
    log("warn", `[matchAnime] Missing request detail snapshot for anime ${anime?.animeId ?? anime?.bangumiId}`);
    return null;
  }

  return buildBangumiData(detailAnime, anime?.bangumiId || anime?.animeId || "");
}

function computeTargetEpisode(offsets, season, episode, filteredEpisodes, targetEpisode) {
  const seasonKey = String(season);
  const match = offsets[seasonKey].match(/^([^:]+):(.+)$/);
  const offsetEpisode = Number(match?.[1]) || 0;
  const offsetEpisodeTitle = match?.[2] || '';
  // 计算本次获取和保存的Episode差值
  const offset = episode - offsetEpisode;
  // 通过offsetEpisodeTitle获取保存的所在集index
  const offsetIndex = filteredEpisodes.findIndex(episode => episode.episodeTitle === offsetEpisodeTitle);
  if (offsetIndex !== -1) {
    // 计算本次获取的目标index
    targetEpisode = offsetIndex + offset + 1;
    log("info", `Applying offset "${offsets[seasonKey]}" for S${season}E${episode} -> ${targetEpisode}`);
  }
  return targetEpisode;
}

/**
 * 跨季集数顺延映射逻辑
 * @param {Object} searchData 搜索结果数据
 * @param {string} title 搜索标题
 * @param {number|null} year 年份
 * @param {number} season 当前季数
 * @param {number} episode 目标集数
 * @param {string|null} platform 平台偏好
 * @param {Map|null} detailStore 详情缓存
 * @returns {Object} 匹配结果 { resEpisode, resAnime }
 */
function findCrossSeasonEpisodeMap(searchData, title, year, season, episode, platform, detailStore) {
  // 仅在当前季集三种匹配策略均未命中时才启动相对顺延溢出机制
  if (!season || !episode) return { resEpisode: null, resAnime: null };

  log("info", `[system] [spillover] 当前季集匹配策略失败 (S${season}E${episode})，正在进行跨季集数映射匹配...`);
  const normalizedTitle = normalizeSpaces(title);
  const seasonMap = new Map();

  for (const anime of searchData.animes) {
    const candidateTitles = [anime.animeTitle];
    if (anime.aliases && Array.isArray(anime.aliases)) candidateTitles.push(...anime.aliases);

    let isBaseMatch = false;
    for (const candTitle of candidateTitles) {
      if (!candTitle) continue;
      if (normalizeSpaces(candTitle).includes(normalizedTitle)) {
        if (!matchYear(anime, year)) continue;
        isBaseMatch = true;
        break;
      }
    }
    if (!isBaseMatch) continue;

    let sNum = null;
    for (const candTitle of candidateTitles) {
      if (!candTitle) continue;
      const s = extractSeasonNumberFromAnimeTitle(candTitle).season;
      if (s !== null) { sNum = s; break; }
    }
    if (sNum === null) sNum = 1;

    const bangumiData = getBangumiDataForMatch(anime, detailStore);
    if (bangumiData?.success && bangumiData?.bangumi?.episodes) {
      const filteredTmpEpisodes = bangumiData.bangumi.episodes.filter(ep => !globals.episodeTitleFilter.test(ep.episodeTitle));
      const filteredEpisodes = filterSameEpisodeTitle(filteredTmpEpisodes);

      if (filteredEpisodes.length > 0) {
        const existing = seasonMap.get(sNum);
        // 同一季号存在多个候选时，保留集数更多的条目（如 TV 系列覆盖剧场版/特别篇）
        if (!existing || filteredEpisodes.length > existing.episodes.length) {
          seasonMap.set(sNum, {
            anime: anime,
            episodes: filteredEpisodes,
            actualPlatform: extractPlatformFromTitle(anime.animeTitle) || anime.source
          });
        }
      }
    }
  }

  // 依据 TMDB 季边界推导「季号 -> 该季标准集数」, 使跨季顺延按剧集标准结构扣减而非依赖单源实际集数
  const boundaries = searchData.tmdbSeasonBoundaries;
  const seasonBoundaryCount = new Map();
  if (Array.isArray(boundaries) && boundaries.length >= 2) {
    for (let i = 0; i < boundaries.length; i++) {
      const cur = boundaries[i];
      const next = boundaries[i + 1];
      seasonBoundaryCount.set(cur.order, next ? next.startEpisode - cur.startEpisode : null);
    }
  }


  let currentTargetEpisode = episode;
  let currentSeason = season;
  let bestRes = { anime: null, episode: null, score: 0 };

  while (seasonMap.has(currentSeason) || seasonBoundaryCount.has(currentSeason)) {
    const seasonData = seasonMap.get(currentSeason);
    // 该季标准集数: 优先取 TMDB 边界推导值, 末季或边界缺失时回退至实际过滤后集数
    const boundaryCount = seasonBoundaryCount.get(currentSeason);

    // 中间季未拉取详情(已被 TMDB 边界跳过)时, 仅按其标准集数扣减以推进到目标季, 不参与实际集标题匹配
    if (!seasonData) {
      if (boundaryCount && boundaryCount > 0) {
        currentTargetEpisode -= boundaryCount;
        currentSeason++;
        continue;
      }
      break;
    }

    const allEps = seasonData.episodes;
    const seasonEpisodeTotal = (boundaryCount && boundaryCount > 0) ? boundaryCount : allEps.length;


    let absoluteMatch = null;
    for (const ep of allEps) {
      const extNum = extractEpisodeNumberFromTitle(ep.episodeTitle);
      if (extNum === episode) { 
        absoluteMatch = ep;
        break;
      }
    }

    if (absoluteMatch) {
      if (platform && getPlatformMatchScore(extractEpisodeTitle(absoluteMatch.episodeTitle), platform) === 0) {
          currentSeason++;
          continue;
      }
      log("info", `[system] [spillover] 跨季溢出查找命中 (按绝对标题数字) -> 所在季：S${currentSeason} 集标题：${absoluteMatch.episodeTitle}`);
      bestRes = {
        anime: seasonData.anime,
        episode: absoluteMatch,
        score: platform ? getPlatformMatchScore(seasonData.actualPlatform, platform) : 1
      };
      break;
    }

    if (currentTargetEpisode <= allEps.length) {
      const targetEp = allEps[currentTargetEpisode - 1];
      if (platform && getPlatformMatchScore(extractEpisodeTitle(targetEp.episodeTitle), platform) === 0) {
        currentSeason++;
        continue;
      }
      log("info", `[system] [spillover] 跨季溢出查找命中 (按相对排位计算) -> 所在季：S${currentSeason} 集标题：${targetEp.episodeTitle}`);
      bestRes = {
        anime: seasonData.anime,
        episode: targetEp,
        score: platform ? getPlatformMatchScore(seasonData.actualPlatform, platform) : 1
      };
      break;
    }

    // 目标集号超出实际集数但仍落在该季 TMDB 标准区间内: 真实集数偏短时返回该季最后一集, 避免无谓顺延至后续季
    if (currentTargetEpisode <= seasonEpisodeTotal) {
      const targetEp = allEps[allEps.length - 1];
      if (platform && getPlatformMatchScore(extractEpisodeTitle(targetEp.episodeTitle), platform) === 0) {
          currentSeason++;
          continue;
      }
      log("info", `[system] [spillover] 跨季溢出查找命中 (按相对排位计算) -> 所在季：S${currentSeason} 集标题：${targetEp.episodeTitle}`);
      bestRes = {
        anime: seasonData.anime,
        episode: targetEp,
        score: platform ? getPlatformMatchScore(seasonData.actualPlatform, platform) : 1
      };
      break;
    }

    log("info", `[system] [spillover] S${currentSeason} 共有 ${seasonEpisodeTotal} 集(已过滤番外)，剩余目标集数为 ${currentTargetEpisode}，映射至 S${currentSeason + 1} 继续查找`);
    currentTargetEpisode -= seasonEpisodeTotal;
    currentSeason++;
  }

  return { resEpisode: bestRes.episode, resAnime: bestRes.anime };
}

/**
 * 反向跨季合集映射（Emby 分季 S03E05 -> 国内平台单条年番/合集累计集号）
 * 仅在常规分季匹配未命中独立续季时启用，依赖 TMDB 季元数据或 bangumi-data 季边界
 */
function findReverseCollectionEpisodeMap(searchData, title, year, season, episode, dynamicPlatformOrder, detailStore, tmdbMeta = null, matchContext = {}) {
  if (!season || season <= 1 || !episode) return { resEpisode: null, resAnime: null, rankedMatches: [] };

  let absoluteEpisode = null;
  if (tmdbMeta && Array.isArray(tmdbMeta.seasons)) {
    const targetSeasonInfo = tmdbMeta.seasons.find(s => s.seasonNumber === season);
    if (targetSeasonInfo && targetSeasonInfo.cumulativeStartEpisode > 1) {
      absoluteEpisode = targetSeasonInfo.cumulativeStartEpisode + episode - 1;
    }
  }
  if (!absoluteEpisode && Array.isArray(searchData?.tmdbSeasonBoundaries)) {
    const boundary = searchData.tmdbSeasonBoundaries.find(b => b.order === season);
    if (boundary && boundary.startEpisode > 1) {
      absoluteEpisode = boundary.startEpisode + episode - 1;
    }
  }

  if (!absoluteEpisode || absoluteEpisode <= episode) {
    return { resEpisode: null, resAnime: null, rankedMatches: [] };
  }

  log("info", `[system] [reverse-collection] 尝试反向合集映射: ${title} S${season}E${episode} -> 合集第 ${absoluteEpisode} 集`);

  const candidates = [];
  for (let idx = 0; idx < searchData.animes.length; idx++) {
    const anime = searchData.animes[idx];
    const candidateTitles = [anime.animeTitle, ...(Array.isArray(anime.aliases) ? anime.aliases : [])].filter(Boolean);
    const analyses = candidateTitles.map(t => analyzeTitleSeason(t, title, season));
    // 必须标题匹配，且不能是明确标明其他季号或衍生篇的条目
    const hasTitle = analyses.some(a => a.titleMatchKind !== 'none' && !a.isDerivativeMatch);
    const hasConflictSeason = analyses.some(a => a.seasonMatchKind === 'conflict');
    if (!hasTitle || hasConflictSeason) continue;

    const bangumiData = getBangumiDataForMatch(anime, detailStore);
    const filteredEpisodes = getFilteredEpisodesForMatch(bangumiData);
    if (filteredEpisodes.length < absoluteEpisode) continue;

    const resolved = resolveCandidatePlatformAndEpisode(
      anime, filteredEpisodes, false, season, absoluteEpisode, null, dynamicPlatformOrder, false, Boolean(matchContext?.strictPlatform)
    );
    if (!resolved.matchedEpisode) continue;

    // 复用打分引擎评估类型、时长与平台顺位（按 S01 视角评判合集年份）
    const scoreRes = scoreAnimeCandidate(
      {
        anime,
        matchedEpisode: resolved.matchedEpisode,
        episodeMatchKind: resolved.episodeMatchKind,
        platformRankIndex: resolved.platformRankIndex,
        platformMatchScore: resolved.platformMatchScore,
        totalValidEpisodes: filteredEpisodes.length,
        isExactSeasonPrefer: false,
        isDefaultPrefer: false,
        sourceOrderIndex: idx
      },
      {
        queryTitle: title,
        season: 1,
        episode: absoluteEpisode,
        year,
        isMovieMode: false,
        matchContext,
        tmdbMeta,
        dynamicPlatformOrder
      }
    );

    if (scoreRes.eligible) {
      candidates.push({
        anime,
        episode: resolved.matchedEpisode,
        totalScore: scoreRes.totalScore,
        breakdown: scoreRes.breakdown
      });
    }
  }

  candidates.sort((a, b) => b.totalScore - a.totalScore);
  if (candidates.length > 0 && candidates[0].totalScore >= MIN_MATCH_CONFIDENCE_SCORE) {
    log("info", `[system] [reverse-collection] 命中合集 "${candidates[0].anime.animeTitle}" -> ${candidates[0].episode.episodeTitle} (score=${candidates[0].totalScore})`);
    return {
      resAnime: candidates[0].anime,
      resEpisode: candidates[0].episode,
      rankedMatches: candidates
    };
  }

  return { resEpisode: null, resAnime: null, rankedMatches: [] };
}

/**
 * 全量候选评估与多维打分排序
 * 代替旧的“单平台贪心 break”机制，解决多季年份陷阱、同名动漫/电视剧混淆、电影截胡剧集与平台倒挂
 */
function evaluateCandidatesWithScoring({
  season,
  episode,
  year,
  searchData,
  title,
  queryAliases = [],
  dynamicPlatformOrder,
  preferAnimeId,
  offsets,
  detailStore,
  matchContext = {},
  tmdbMeta = null,
  strictYear = false,
  strictPlatform = false,
  isSeasonExactPrefer = false
}) {
  const isMovieMode = matchContext.explicitMediaType === 'movie' || !(season !== null && season !== undefined && episode !== null && episode !== undefined);
  const allowSpecials = season === 0 || /(?:sp|ova|oad|特别篇|番外)/i.test(String(title || ''));
  const rankedCandidates = [];

  for (let idx = 0; idx < searchData.animes.length; idx++) {
    const anime = searchData.animes[idx];

    // 显式严格年份过滤通道（用于 AUTO_MATCH_MAPPING_TABLE 的 qualified 阶段）
    if (strictYear && year && !matchYear(anime, year)) {
      log("info", `Year mismatch: anime year ${extractYear(anime.animeTitle)} vs query year ${year}`);
      continue;
    }

    const isPreferMatch = Boolean(
      globals.rememberLastSelect &&
      preferAnimeId != null &&
      (String(anime.bangumiId) === String(preferAnimeId) || String(anime.animeId) === String(preferAnimeId))
    );
    const isExactSeasonPrefer = isPreferMatch && Boolean(isSeasonExactPrefer);
    const isDefaultPrefer = isPreferMatch && !isExactSeasonPrefer;

    const bangumiData = getBangumiDataForMatch(anime, detailStore);
    if (!bangumiData?.success || !Array.isArray(bangumiData?.bangumi?.episodes)) {
      continue;
    }

    const filteredEpisodes = isMovieMode
      ? bangumiData.bangumi.episodes.filter(ep => !ep.episodeType || ep.episodeType === 'main')
      : getFilteredEpisodesForMatch(bangumiData, allowSpecials);

    const candidateEpisodes = filteredEpisodes.length > 0
      ? filteredEpisodes
      : (isMovieMode ? bangumiData.bangumi.episodes : []);

    if (candidateEpisodes.length === 0) continue;

    const resolved = resolveCandidatePlatformAndEpisode(
      anime,
      candidateEpisodes,
      isMovieMode,
      season,
      episode,
      offsets,
      dynamicPlatformOrder,
      isExactSeasonPrefer,
      strictPlatform
    );

    if (!resolved.matchedEpisode) continue;

    const epDuration = resolved.matchedEpisode.videoDuration ?? getCachedUrlDuration(resolved.matchedEpisode.url);
    const cachedCommentCount = getCachedCommentCount(resolveCommentCacheKey(resolved.matchedEpisode.url));

    const scoreRes = scoreAnimeCandidate(
      {
        anime,
        matchedEpisode: resolved.matchedEpisode,
        episodeMatchKind: resolved.episodeMatchKind,
        platformRankIndex: resolved.platformRankIndex,
        platformMatchScore: resolved.platformMatchScore,
        totalValidEpisodes: candidateEpisodes.length,
        isExactSeasonPrefer,
        isDefaultPrefer,
        sourceOrderIndex: idx,
        episodeDuration: epDuration,
        cachedCommentCount
      },
      {
        queryTitle: title,
        queryAliases,
        season,
        episode,
        year,
        isMovieMode,
        matchContext,
        tmdbMeta,
        dynamicPlatformOrder
      }
    );

    if (!scoreRes.eligible) continue;

    rankedCandidates.push({
      anime,
      episode: resolved.matchedEpisode,
      episodeMatchKind: resolved.episodeMatchKind,
      platformRankIndex: resolved.platformRankIndex,
      totalScore: scoreRes.totalScore,
      breakdown: scoreRes.breakdown
    });
  }

  rankedCandidates.sort((a, b) => b.totalScore - a.totalScore);

  if (rankedCandidates.length > 0) {
    const topPreview = rankedCandidates
      .slice(0, 3)
      .map(c => `"${c.anime.animeTitle}"=${c.totalScore}(S:${c.breakdown.season},T:${c.breakdown.mediaType},D:${c.breakdown.duration},Y:${c.breakdown.year},E:${c.breakdown.episode},P:${c.breakdown.platform})`)
      .join(' | ');
    log("info", `[system] [match-score] Top candidates for "${title}" S${season ?? '-'}E${episode ?? '-'}: ${topPreview}`);
  }

  return rankedCandidates;
}

async function matchAniAndEp(season, episode, year, searchData, title, req, platform, preferAnimeId, offsets, detailStore = null, extraOptions = {}) {
  const dynamicOrder = platform ? [platform] : [null];
  const ranked = evaluateCandidatesWithScoring({
    season,
    episode,
    year,
    searchData,
    title,
    dynamicPlatformOrder: dynamicOrder,
    preferAnimeId,
    offsets,
    detailStore,
    ...extraOptions
  });

  const best = ranked.find(item => item.totalScore >= MIN_MATCH_CONFIDENCE_SCORE);
  if (best && (!platform || best.platformRankIndex >= 0)) {
    return { resEpisode: best.episode, resAnime: best.anime };
  }

  if (season && episode) {
    const spilloverRes = findCrossSeasonEpisodeMap(searchData, title, year, season, episode, platform, detailStore);
    if (spilloverRes.resEpisode) {
      return { resEpisode: spilloverRes.resEpisode, resAnime: spilloverRes.resAnime };
    }
  }

  return { resEpisode: null, resAnime: null };
}

async function fallbackMatchAniAndEp(searchData, req, season, episode, year, title, resEpisode, resAnime, offsets, detailStore = null, extraOptions = {}) {
  const { matchContext = {}, tmdbMeta = null, strictYear = false, rankedCandidates = null } = extraOptions || {};
  const evaluated = Array.isArray(rankedCandidates) ? rankedCandidates : evaluateCandidatesWithScoring({
    season,
    episode,
    year,
    searchData,
    title,
    dynamicPlatformOrder: [null],
    preferAnimeId: null,
    offsets,
    detailStore,
    matchContext,
    tmdbMeta,
    strictYear
  });

  // 受控兜底：拒绝明显跨类型冲突（如电影冒充剧集）或严重低分噪音结果
  const isMovieMode = !(season && episode);
  const safeFallback = evaluated.find(item => {
    const mediaCat = classifyCandidateMediaType(item.anime).category;
    if (!isMovieMode && (mediaCat === 'movie' || mediaCat === 'ova')) return false;
    if (isMovieMode && (mediaCat === 'series' || mediaCat === 'variety')) return false;
    return item.totalScore >= 0;
  });

  if (safeFallback) {
    return { resEpisode: safeFallback.episode, resAnime: safeFallback.anime, isSpillover: false };
  }

  // 跨季正向溢出与反向合集兜底查找
  if (season && episode) {
    const spilloverRes = findCrossSeasonEpisodeMap(searchData, title, year, season, episode, null, detailStore);
    if (spilloverRes.resEpisode) {
      return { resEpisode: spilloverRes.resEpisode, resAnime: spilloverRes.resAnime, isSpillover: true };
    }
  }

  return { resEpisode: null, resAnime: null, isSpillover: false };
}

/**
 * 解析单个链接，返回源标识符和用于弹幕获取的 realId
 * @param {string} url
 * @returns {{source: string, realId: string}}
 */
function resolveSourceAndRealId(url) {
  // Animeko: bgm.tv/bangumi.tv/chii.in/bangumi.lol/ep/xxx → animeko:xxx(@offset)
  const bgmMatch = url.match(/(?:bgm\.tv|bangumi\.tv|bangumi\.lol|chii\.in)\/ep\/(\d+)/);
  if (bgmMatch) {
    const offsetMatch = url.match(/@(-?\d+(?:\.\d+)?)$/);
    return { source: 'animeko', realId: bgmMatch[1] + (offsetMatch ? offsetMatch[0] : '') };
  }
  // Bahamut: ani.gamer.com.tw/animeVideo.php?sn=xxx → bahamut:xxx(@offset)
  const bahaMatch = url.match(/ani\.gamer\.com\.tw\/animeVideo\.php\?sn=(\d+)/);
  if (bahaMatch) {
    const offsetMatch = url.match(/@(-?\d+(?:\.\d+)?)$/);
    return { source: 'bahamut', realId: bahaMatch[1] + (offsetMatch ? offsetMatch[0] : '') };
  }
  // 其他平台：直接传递完整 URL
  const source = detectPlatformFromUrl(url);
  return { source, realId: url };
}

/**
 * 根据 URL 域名返回源标识符
 * @param {string} url
 * @returns {string}
 */
function detectPlatformFromUrl(url) {
  if (String(url).startsWith('hongguo:') || isHongguoPlayerUrl(url)) return 'hongguo';
  if (url.includes('.qq.com')) return 'tencent';
  if (url.includes('.iqiyi.com')) return 'iqiyi';
  if (url.includes('.mgtv.com')) return 'imgo';
  if (url.includes('.youku.com')) return 'youku';
  if (url.includes('.bilibili.com') || url.includes('b23.tv')) return 'bilibili';
  if (url.includes('.miguvideo.com')) return 'migu';
  if (url.includes('.sohu.com')) return 'sohu';
  if (url.includes('.le.com')) return 'leshi';
  if (url.includes('.douyin.com') || url.includes('.ixigua.com')) return 'xigua';
  if (url.includes('.mddcloud.com.cn')) return 'maiduidui';
  if (url.includes('.yfsp.tv')) return 'aiyifan';
  return 'unknown';
}

export async function extractTitleSeasonEpisode(cleanFileName) {
  const rawInput = String(cleanFileName || '').trim();
  const segments = rawInput.split(/[\\/]+/).map(s => s.trim()).filter(Boolean);
  const fileNameOnly = segments.length > 0 ? segments[segments.length - 1] : rawInput;

  // 剥离路径前缀中可能附带的年份与季号（兜底用）
  let pathYear = null;
  let pathSeason = null;
  for (let i = 0; i < segments.length - 1; i++) {
    const dir = segments[i];
    const dy = dir.match(/[（(\[]((?:19|20)\d{2})[)）\]]/);
    if (dy && !pathYear) pathYear = parseInt(dy[1], 10);
    const ds = dir.match(/(?:^|\s)(?:Season\s*(\d+)|S(\d+)|第\s*([0-9一二三四五六七八九十]+)\s*季)(?:\s|$)/i);
    if (ds && !pathSeason) {
      pathSeason = convertChineseNumber(ds[1] || ds[2] || ds[3]);
    }
  }

  // 去除前置字幕组/标签方括号（如 "[ANi] "、"【LoliHouse】 "），避免截断后续中文剧名
  const strippedLeadingTag = fileNameOnly.replace(/^(?:\[[^\]]+\]\s*|【[^】]+】\s*)+/, '').trim() || fileNameOnly;

  const seRegex = /^(.+?)[.\s_-]+S(\d+)[.\s_-]*E[Pp]?(\d+)/i;
  const cnSeRegex = /^(.+?)[\s._-]+第\s*([0-9一二三四五六七八九十]+)\s*季[\s._-]*第?\s*(\d+)\s*[集话回]/i;
  const fansubRegex = /^(.+?)\s+-\s+(\d{1,3})(?:\s*(?:\[|【|\(|（|$))/;

  const seMatch = strippedLeadingTag.match(seRegex);
  const cnMatch = !seMatch ? strippedLeadingTag.match(cnSeRegex) : null;
  const fansubMatch = !seMatch && !cnMatch ? strippedLeadingTag.match(fansubRegex) : null;

  let title, season, episode, year;

  const extractCleanYearFromText = (text) => {
    // 优先匹配括号年份 (2020) / （2020） / [2020]
    const bracketYear = text.match(/[（(\[]((?:19|20)\d{2})[)）\]]/);
    if (bracketYear) return parseInt(bracketYear[1], 10);
    const dotYear = text.match(/(?:\.|^|\s)((?:19|20)\d{2})(?:\.|\s|$)/);
    return dotYear ? parseInt(dotYear[1], 10) : null;
  };

  const cleanExtractedTitle = (rawTitlePart) => {
    let t = String(rawTitlePart || '').trim();
    // 剥离括号年份及尾部年份，避免 Emby 的 "剧名 (2020) - " 将括号年份带入搜索词
    t = t
      .replace(/[（(\[]\s*(?:19|20)\d{2}\s*[)）\]]/g, ' ')
      .replace(/[\s._-]+(?:19|20)\d{2}$/g, '')
      .replace(/[\s\-–—_]+$/g, '')
      .trim();

    // 情况1：开头是中文（最常见的中文字幕组及 Emby 刮削文件名）
    const chineseStart = t.match(/^[\u4e00-\u9fa5·]+[^.\r\n]*/);
    if (chineseStart) {
      t = chineseStart[0];
    }
    // 情况2：开头是英文（欧美剧常见，如 Blood.River）
    else if (/^[A-Za-z0-9]/.test(t)) {
      const engMatch = t.match(/^([A-Za-z0-9.&\s'’:-]+?)(?=\.\d{4}|$)/);
      if (engMatch) {
        t = engMatch[1].trim().replace(/[._]/g, ' ');
      }
    }
    // 情况3：中文+英文混排
    else {
      const beforeYear = t.split(/\.(?:19|20)\d{2}|2160p|1080p|720p|H265|iPhone/)[0];
      const chineseInMixed = beforeYear.match(/^[\u4e00-\u9fa5·]+/);
      t = chineseInMixed ? chineseInMixed[0] : beforeYear.trim();
    }

    return t
      .replace(/[（(\[]\s*(?:19|20)\d{2}\s*[)）\]]/g, '')
      .replace(/\.\d{4}$/i, '')
      .replace(/[\s\-–—_]+$/g, '')
      .trim();
  };

  if (seMatch) {
    season = parseInt(seMatch[2], 10);
    episode = parseInt(seMatch[3], 10);
    year = extractCleanYearFromText(strippedLeadingTag) || pathYear || undefined;
    title = cleanExtractedTitle(seMatch[1]);
  } else if (cnMatch) {
    season = convertChineseNumber(cnMatch[2]);
    episode = parseInt(cnMatch[3], 10);
    year = extractCleanYearFromText(strippedLeadingTag) || pathYear || undefined;
    title = cleanExtractedTitle(cnMatch[1]);
  } else if (fansubMatch) {
    season = pathSeason || 1;
    episode = parseInt(fansubMatch[2], 10);
    year = extractCleanYearFromText(strippedLeadingTag) || pathYear || undefined;
    title = cleanExtractedTitle(fansubMatch[1]);
  } else {
    // 没有季集格式（电影或无季集号文件），提取第一个片段作为标题
    const titleRegex = /^([^.\s]+(?:[.\s][^.\s]+)*?)(?:[.\s](?:\d{4}|(?:19|20)\d{2}|\d{3,4}p|S\d+|E\d+|WEB|BluRay|Blu-ray|HDTV|DVDRip|BDRip|x264|x265|H\.?264|H\.?265|AAC|AC3|DDP|TrueHD|DTS|10bit|HDR|60FPS))/i;
    const withoutExt = strippedLeadingTag.replace(/\.(?:mkv|mp4|avi|mov|wmv|flv|rmvb|ts|m2ts|strm)$/i, '');
    const titleMatch = withoutExt.match(titleRegex);

    const rawCandidate = titleMatch ? titleMatch[1].replace(/[._]/g, ' ').trim() : withoutExt;
    title = rawCandidate
      .replace(/[（(\[]\s*(?:19|20)\d{2}\s*[)）\]]/g, '')
      .replace(/[\s\-–—_]+$/g, '')
      .trim();
    season = null;
    episode = null;
    year = extractCleanYearFromText(strippedLeadingTag) || pathYear || undefined;
  }

  // 如果外语标题转换中文开关已开启，则尝试获取中文标题
  if (globals.titleToChinese) {
    // 如果title中包含.，则用空格替换
    title = await getTMDBChineseTitle(title.replace('.', ' '), season, episode);
  }

  log("info", "[system] [match] Parsed title, season, episode, year", {title, season, episode, year});
  return {title, season, episode, year};
}

export function buildSearchAnimeUrl(baseUrl, keyword, season, episode) {
  const searchUrl = new URL(baseUrl);
  const apiPrefix = searchUrl.pathname.replace(/\/(?:match|search\/episodes)$/, '');
  searchUrl.pathname = `${apiPrefix}/search/anime`;
  searchUrl.search = '';
  searchUrl.searchParams.set('keyword', keyword || '');
  if (season !== undefined) {
    searchUrl.searchParams.set('season', season || '');
  }
  if (episode !== undefined) {
    searchUrl.searchParams.set('episode', episode || '');
  }
  return searchUrl;
}

async function selectAnimeMatch({
  season, episode, year, searchData, title, queryAliases = [], req, dynamicPlatformOrder,
  preferAnimeId, offsets, detailStore, matchContext = {}, strictYear = false, strictPlatform = false,
  isSeasonExactPrefer = false, maxResults = 1, preloadedTmdbMeta = null
}) {
  const isMovieMode = matchContext.explicitMediaType === 'movie' || !(season !== null && season !== undefined && episode !== null && episode !== undefined);
  const candidates = Array.isArray(searchData?.animes) ? searchData.animes : [];

  // 优先复用 providerIds 已解析的 TMDB 元数据；否则按需调用 TMDB 季元数据增强
  let tmdbMeta = preloadedTmdbMeta || null;
  if (!tmdbMeta && !isMovieMode && globals.tmdbApiKey && globals.matchUseTmdbMeta && (candidates.length > 1 || (season && season > 1))) {
    tmdbMeta = await getTmdbSeriesMatchMeta(title, year);
  }

  // 1. 执行全量候选多维综合打分排序
  const rankedCandidates = evaluateCandidatesWithScoring({
    season,
    episode,
    year,
    searchData,
    title,
    queryAliases,
    dynamicPlatformOrder,
    preferAnimeId,
    offsets,
    detailStore,
    matchContext,
    tmdbMeta,
    strictYear,
    strictPlatform,
    isSeasonExactPrefer
  });

  // 2. 根据 AI_MATCH_MODE 决定是否调用 AI 精排
  const aiMode = globals.aiMatchMode || 'always';
  const hasAmbiguity =
    rankedCandidates.length === 0 ||
    rankedCandidates[0].totalScore < 700 ||
    (rankedCandidates.length >= 2 && (rankedCandidates[0].totalScore - rankedCandidates[1].totalScore) < 200);

  const shouldUseAi =
    globals.aiValid &&
    aiMode !== 'off' &&
    (aiMode === 'always' || (aiMode === 'ambiguous' && hasAmbiguity));

  if (shouldUseAi) {
    const aiMatchResult = await matchAniAndEpByAi(
      season, episode, year, searchData, title, req, dynamicPlatformOrder, preferAnimeId, detailStore,
      { matchContext, tmdbMeta, offsets, rankedCandidates }
    );
    if (aiMatchResult.resAnime && aiMatchResult.resEpisode) {
      const restMatches = rankedCandidates
        .filter(c => String(c.anime.animeId) !== String(aiMatchResult.resAnime.animeId) && c.totalScore >= MIN_MATCH_CONFIDENCE_SCORE)
        .map(c => ({ anime: c.anime, episode: c.episode, totalScore: c.totalScore }));
      const aiScore = rankedCandidates.find(c => String(c.anime.animeId) === String(aiMatchResult.resAnime.animeId))?.totalScore ?? 1200;
      const rankedMatches = [{ anime: aiMatchResult.resAnime, episode: aiMatchResult.resEpisode, totalScore: aiScore }, ...restMatches].slice(0, maxResults);
      return { resAnime: aiMatchResult.resAnime, resEpisode: aiMatchResult.resEpisode, spilloverMatched: false, rankedMatches };
    }
  }

  // 3. 高置信规则命中直接返回
  const qualifiedRanked = rankedCandidates.filter(c => c.totalScore >= MIN_MATCH_CONFIDENCE_SCORE);
  if (qualifiedRanked.length > 0) {
    // 续季场景中，如果最高分仅命中了“无季号合集”(breakdown.season < 0)且总集数足够做反向换算，先尝试反向合集精准映射
    if (!isMovieMode && season > 1 && qualifiedRanked[0].breakdown.season < 0) {
      const reverseRes = findReverseCollectionEpisodeMap(
        searchData, title, year, season, episode, dynamicPlatformOrder, detailStore, tmdbMeta, matchContext
      );
      if (reverseRes.resAnime && reverseRes.resEpisode) {
        return {
          resAnime: reverseRes.resAnime,
          resEpisode: reverseRes.resEpisode,
          spilloverMatched: true,
          rankedMatches: reverseRes.rankedMatches.slice(0, maxResults).map(c => ({ anime: c.anime, episode: c.episode, totalScore: c.totalScore }))
        };
      }
    }

    const best = qualifiedRanked[0];
    log("info", `[system] [match] Selected "${best.anime.animeTitle}" -> ${best.episode.episodeTitle} (score=${best.totalScore})`);
    return {
      resAnime: best.anime,
      resEpisode: best.episode,
      spilloverMatched: false,
      rankedMatches: qualifiedRanked.slice(0, maxResults).map(c => ({ anime: c.anime, episode: c.episode, totalScore: c.totalScore }))
    };
  }

  // 4. 续季未命中常规候选时，优先尝试双向跨季映射（反向合集映射 & 正向跨季溢出）
  if (!isMovieMode) {
    const reverseRes = findReverseCollectionEpisodeMap(
      searchData, title, year, season, episode, dynamicPlatformOrder, detailStore, tmdbMeta, matchContext
    );
    if (reverseRes.resAnime && reverseRes.resEpisode) {
      return {
        resAnime: reverseRes.resAnime,
        resEpisode: reverseRes.resEpisode,
        spilloverMatched: true,
        rankedMatches: reverseRes.rankedMatches.slice(0, maxResults).map(c => ({ anime: c.anime, episode: c.episode, totalScore: c.totalScore }))
      };
    }

    // 尝试按首选平台顺序做正向跨季顺延映射
    const spilloverPlatforms = strictPlatform
      ? dynamicPlatformOrder.filter(Boolean).slice(0, 1)
      : dynamicPlatformOrder;
    for (const platform of spilloverPlatforms) {
      const spilloverRes = findCrossSeasonEpisodeMap(searchData, title, year, season, episode, platform, detailStore);
      if (spilloverRes.resEpisode) {
        return {
          resAnime: spilloverRes.resAnime,
          resEpisode: spilloverRes.resEpisode,
          spilloverMatched: true,
          rankedMatches: [{ anime: spilloverRes.resAnime, episode: spilloverRes.resEpisode, totalScore: 600 }]
        };
      }
    }
  }

  // 5. 受控兜底（仅允许非严重类型冲突且得分 >= 0 的候选，不再盲目返回错误条目）
  // 严格平台模式下不做无平台回退，避免绕过 strictPlatform 约束
  if (strictPlatform && dynamicPlatformOrder.some(Boolean)) {
    return { resAnime: null, resEpisode: null, spilloverMatched: false, rankedMatches: [] };
  }
  const fallback = await fallbackMatchAniAndEp(
    searchData, req, season, episode, year, title, null, null, offsets, detailStore,
    { matchContext, tmdbMeta, strictYear, rankedCandidates }
  );
  const fallbackScore = rankedCandidates.find(c => c.anime === fallback.resAnime)?.totalScore ?? 200;
  const fallbackMatches = fallback.resAnime && fallback.resEpisode
    ? [{ anime: fallback.resAnime, episode: fallback.resEpisode, totalScore: fallbackScore }]
    : [];

  return {
    resAnime: fallback.resAnime,
    resEpisode: fallback.resEpisode,
    spilloverMatched: fallback.isSpillover,
    rankedMatches: fallbackMatches
  };
}

function createMatchPlatformOrder(preferredPlatform, secondaryPreferredPlatform = null) {
  const dynamicPlatformOrder = createDynamicPlatformOrder(preferredPlatform);
  if (!secondaryPreferredPlatform || secondaryPreferredPlatform === preferredPlatform ||
      !globals.allowedPlatforms.includes(secondaryPreferredPlatform)) {
    return dynamicPlatformOrder;
  }

  const withoutSecondary = dynamicPlatformOrder.filter(platform => platform !== secondaryPreferredPlatform);
  withoutSecondary.splice(preferredPlatform ? 1 : 0, 0, secondaryPreferredPlatform);
  return withoutSecondary;
}

/**
 * 解析外部 providerIds（tmdb / imdb / tvdb / douban / bangumi），返回权威别名、季信息与边界
 * 优先走零延迟本地 Bangumi Data，缺失再按需并发查 TMDB / 豆瓣
 * @param {Object} providerIds
 * @param {string|null} mediaTypeHint
 * @returns {Promise<{ tmdbMeta: Object|null, aliases: string[], primaryTitle: string|null, year: number|null, tmdbSeasonBoundaries: Array|null }>}
 */
async function resolveProviderMetadata(providerIds, mediaTypeHint = null) {
  const empty = { tmdbMeta: null, aliases: [], primaryTitle: null, year: null, tmdbSeasonBoundaries: null };
  if (!providerIds || typeof providerIds !== 'object' || Object.keys(providerIds).length === 0) {
    return empty;
  }

  const aliasSet = new Set();
  let tmdbMeta = null;
  let primaryTitle = null;
  let year = null;
  let tmdbSeasonBoundaries = null;

  // 1. 零延迟本地 Bangumi Data ID 反查（兼容 Forward Widget 打包移除 bangumi-data-util.js 的场景）
  if (globals.useBangumiData && typeof lookupBangumiDataByProviderIds === 'function') {
    const localHit = lookupBangumiDataByProviderIds(providerIds, mediaTypeHint);
    if (localHit) {
      if (localHit.title) primaryTitle = localHit.title;
      localHit.aliases.forEach(a => aliasSet.add(a));
      if (localHit.tmdbMatches?.length >= 2) {
        tmdbSeasonBoundaries = buildTmdbSeasonBoundaries(localHit.tmdbMatches);
      }
      log("info", `[system] [match] 本地 Bangumi-Data 命中 providerIds (${localHit.matchedSite}): title=${localHit.title}, aliases=${localHit.aliases.length}`);
    }
  }

  // 2. 并发按需查询 TMDB / 豆瓣（带内部短超时与 TTL 缓存）
  const tasks = [];
  if (globals.tmdbApiKey && globals.matchUseTmdbMeta && (providerIds.tmdb || providerIds.imdb || providerIds.tvdb)) {
    tasks.push(getTmdbMetaByProviderIds(providerIds, mediaTypeHint).then(res => ({ kind: 'tmdb', data: res })));
  }
  if (providerIds.douban || (!globals.tmdbApiKey && providerIds.imdb)) {
    tasks.push(getDoubanMetaByProviderIds(providerIds).then(res => ({ kind: 'douban', data: res })));
  }

  if (tasks.length > 0) {
    const settled = await Promise.allSettled(tasks);
    for (const item of settled) {
      if (item.status !== 'fulfilled' || !item.value?.data) continue;
      const { kind, data } = item.value;
      if (kind === 'tmdb') {
        tmdbMeta = data;
        if (data.name && !primaryTitle) primaryTitle = data.name;
        if (data.firstAirYear && !year) year = data.firstAirYear;
        (data.aliases || []).forEach(a => aliasSet.add(a));
      } else if (kind === 'douban') {
        if (data.title && !primaryTitle) primaryTitle = data.title;
        if (data.year && !year) year = data.year;
        (data.aliases || []).forEach(a => aliasSet.add(a));
      }
    }
  }

  return {
    tmdbMeta,
    aliases: [...aliasSet],
    primaryTitle,
    year,
    tmdbSeasonBoundaries
  };
}

/**
 * 构建用于多轮别名/季副标题回退召回的搜索词列表（去重保序，最多 2 个回退词）
 */
function buildFallbackSearchKeywords(primaryTitle, season, matchContext, providerMeta) {
  const seen = new Set();
  const addUnique = (list, raw) => {
    const clean = normalizeSearchKeyword(raw || '');
    if (!clean) return;
    const key = normalizeSpaces(simplized(clean)).toLowerCase();
    if (!key || seen.has(key)) return;
    seen.add(key);
    list.push(clean);
  };

  addUnique([], primaryTitle); // 标记主标题已搜索过
  const fallbacks = [];

  // 1. 若存在季副标题（如 "柱训练篇" / "游郭篇"），优先组合主标题 + 季副标题召回
  const tmdbSeasonInfo = providerMeta?.tmdbMeta?.seasons?.find(s => s.seasonNumber === season);
  const seasonName = matchContext?.explicitSeasonName || tmdbSeasonInfo?.name || '';
  if (season && season > 1 && seasonName) {
    const subCore = simplized(seasonName)
      .replace(/第\s*[0-9一二三四五六七八九十百]+\s*[季期部]/g, '')
      .replace(/\b(?:season|s|part)\s*\d+\b/gi, '')
      .trim();
    if (subCore.length >= 2 && !/^(?:正片|全集)$/.test(subCore)) {
      addUnique(fallbacks, `${primaryTitle} ${subCore}`);
    }
  }

  // 2. providerIds 解析出的权威中文译名
  if (providerMeta?.primaryTitle) {
    addUnique(fallbacks, providerMeta.primaryTitle);
  }

  // 3. 简体归一化后的主标题（如果原主标题是繁体且未开全局繁转简）
  const simplifiedPrimary = simplized(primaryTitle || '');
  if (simplifiedPrimary && simplifiedPrimary !== primaryTitle) {
    addUnique(fallbacks, simplifiedPrimary);
  }

  // 4. 客户端传入的 originalTitle 或 providerIds 中的中文别名
  if (matchContext?.originalTitle) {
    addUnique(fallbacks, matchContext.originalTitle);
  }
  if (Array.isArray(providerMeta?.aliases)) {
    for (const alias of providerMeta.aliases) {
      if (fallbacks.length >= 3) break;
      addUnique(fallbacks, alias);
    }
  }

  return fallbacks.slice(0, 2);
}

async function executeMatchAttempt({
  req, title, queryAliases = [], season, episode, year, preferredPlatform, secondaryPreferredPlatform,
  preferAnimeId, preferSource, offsets, mapping, matchContext = {}, isSeasonExactPrefer = false,
  providerMeta = null, maxResults = null
}) {
  const dynamicPlatformOrder = createMatchPlatformOrder(preferredPlatform, secondaryPreferredPlatform);
  const targetPlatform = dynamicPlatformOrder.length > 0 ? dynamicPlatformOrder[0] : null;
  const detailStore = new Map();
  const searchUrl = buildSearchAnimeUrl(req.url, title, season, episode);
  const searchOptions = matchContext.timeoutMs ? { timeoutMs: matchContext.timeoutMs } : {};
  const searchRes = await searchAnime(searchUrl, preferAnimeId, preferSource, detailStore, targetPlatform, false, searchOptions);
  const searchData = await searchRes.json();
  // 若本地 bangumi-data 通过 providerIds 已拿到季边界，补齐到 searchData
  if (!searchData.tmdbSeasonBoundaries && providerMeta?.tmdbSeasonBoundaries) {
    searchData.tmdbSeasonBoundaries = providerMeta.tmdbSeasonBoundaries;
  }
  log("info", `[system] [match] searchData: ${searchData.animes}`);
  log("info", `[system] [match] Dynamic platformOrder: ${dynamicPlatformOrder}`);
  log("info", `[system] [match] Preferred platform: ${preferredPlatform || 'none'}`);

  if (!searchData?.success || !Array.isArray(searchData.animes) || searchData.animes.length === 0) {
    return { resAnime: null, resEpisode: null, spilloverMatched: false, rankedMatches: [], title, season, episode };
  }

  const targetCandidates = mapping ? filterMappingTargetCandidates(searchData.animes, mapping) : searchData.animes;
  if (mapping && targetCandidates.length === 0) {
    return { resAnime: null, resEpisode: null, spilloverMatched: false, rankedMatches: [], title, season, episode };
  }

  const targetSearchData = { ...searchData, animes: targetCandidates };
  const candidatePasses = [];
  if (mapping?.targetYear || mapping?.targetType) {
    const qualified = filterMappingQualifierCandidates(targetCandidates, mapping);
    if (qualified.length > 0) {
      candidatePasses.push({
        searchData: { ...searchData, animes: qualified },
        year: mapping.targetYear || null,
        strictYear: true,
        label: 'qualified'
      });
    }
  }
  candidatePasses.push({ searchData: targetSearchData, year: mapping ? null : year, strictYear: false, label: 'fallback' });

  const resolvedMaxResults = Math.min(10, Math.max(1, Number(maxResults || matchContext.maxMatches || globals.matchMaxResults || 1)));
  const strictPlatform = Boolean(matchContext.strictPlatform);

  for (const pass of candidatePasses) {
    if (mapping && pass.label === 'fallback' && (mapping.targetYear || mapping.targetType)) {
      log('info', `[system] [auto-match-mapping] Relaxing target qualifiers for "${mapping.targetDisplayTitle}" while keeping the target title`);
    }
    const selected = await selectAnimeMatch({
      season,
      episode,
      year: pass.year,
      searchData: pass.searchData,
      title,
      queryAliases,
      req,
      dynamicPlatformOrder,
      preferAnimeId,
      offsets,
      detailStore,
      matchContext,
      strictYear: pass.strictYear,
      strictPlatform,
      isSeasonExactPrefer,
      maxResults: resolvedMaxResults,
      preloadedTmdbMeta: providerMeta?.tmdbMeta || null
    });
    if (selected.resAnime && selected.resEpisode) {
      if (mapping && pass.label === 'qualified') {
        log('info', `[system] [auto-match-mapping] Matched preferred target qualifiers for "${mapping.targetDisplayTitle}"`);
      }
      return { ...selected, title, season, episode };
    }
  }

  return { resAnime: null, resEpisode: null, spilloverMatched: false, rankedMatches: [], title, season, episode };
}

function normalizeMatchTitle(title) {
  let normalized = String(title || '').trim();
  if (globals.animeTitleSimplified) normalized = simplized(normalized);
  if (globals.titleNoiseFilter) normalized = normalized.replace(globals.titleNoiseFilter, '').trim();
  return normalized;
}

function resolveLegacyMatchTitle(title) {
  const mapped = globals.titleMappingTable instanceof Map ? globals.titleMappingTable.get(title) : null;
  if (mapped) log("info", `[system] [match] Title mapped from original: ${title} to: ${mapped}`);
  return normalizeMatchTitle(mapped || title);
}

function findSeasonPreferenceTitle(titles, season) {
  if (!globals.rememberLastSelect) return null;
  for (const title of titles) {
    if (title && hasSeasonSpecificPreference(title, season)) return title;
  }
  return null;
}

function findLegacySeasonPreferenceTitle(titles, season) {
  for (const title of titles) {
    if (title && hasLegacySeasonPreference(title, season)) return title;
  }
  return null;
}

// Extracted function for POST /api/v2/match
export async function matchAnime(url, req, clientIp) {
  let body;
  try {
    // 获取并解析请求体
    body = await req.json();
  } catch (error) {
    log("error", `[system] [match] Failed to parse request body: ${error.message}`);
    return jsonResponse(
      { errorCode: 400, success: false, errorMessage: "Invalid JSON body" },
      400
    );
  }

  try {
    // 验证请求体是否有效
    if (!body || typeof body !== 'object') {
      log("error", "[system] [match] Request body is empty");
      return jsonResponse(
        { errorCode: 400, success: false, errorMessage: "Empty request body" },
        400
      );
    }

    // 向后兼容：允许只传 fileName（旧版）或只传结构化 title（新版），或两者同时传入
    const rawFileName = typeof body.fileName === 'string' ? body.fileName.trim() : '';
    const rawTitle = typeof body.title === 'string' ? body.title.trim() : '';
    if (!rawFileName && !rawTitle) {
      log("error", "[system] [match] Missing fileName or title parameter in request body");
      return jsonResponse(
        { errorCode: 400, success: false, errorMessage: "Missing fileName or title parameter" },
        400
      );
    }

    // 解析 fileName，提取平台偏好；若显式传入 body.preferredPlatform 则优先使用
    const { cleanFileName, preferredPlatform: parsedPlatform } = rawFileName
      ? parseFileName(rawFileName)
      : { cleanFileName: rawTitle, preferredPlatform: '' };
    const explicitPlatform = body.preferredPlatform ? normalizePlatformName(body.preferredPlatform) : '';
    const preferredPlatform = explicitPlatform || parsedPlatform;

    log("info", `[system] [match] Processing anime match for query: ${rawFileName || rawTitle}`);
    log("info", `[system] [match] Parsed cleanFileName: ${cleanFileName}, preferredPlatform: ${preferredPlatform}`);

    const parsed = rawFileName
      ? await extractTitleSeasonEpisode(cleanFileName)
      : { title: rawTitle, season: null, episode: null, year: undefined };
    const matchContext = parseMatchContext(body, rawFileName || rawTitle, cleanFileName, parsed);

    // 显式结构化字段优先于文件名正则解析
    const effectiveRawTitle = matchContext.explicitTitle || parsed.title || rawTitle;
    const isExplicitMovie = matchContext.explicitMediaType === 'movie';
    const originalTitle = normalizeMatchTitle(effectiveRawTitle);
    const originalSeason = isExplicitMovie
      ? null
      : (matchContext.explicitSeason !== null ? matchContext.explicitSeason : parsed.season);
    const originalEpisode = isExplicitMovie
      ? null
      : (matchContext.explicitEpisode !== null ? matchContext.explicitEpisode : parsed.episode);
    let originalYear = matchContext.explicitYear || parsed.year || matchContext.pathYear || undefined;

    // 如有 providerIds（TMDB / IMDb / TVDB / 豆瓣 / Bangumi），提前解析权威元数据与别名集合
    const providerMeta = await resolveProviderMetadata(matchContext.providerIds, matchContext.explicitMediaType);
    if (!originalYear && providerMeta.year) {
      originalYear = providerMeta.year;
    }
    const queryAliases = [...new Set([
      ...(providerMeta.aliases || []),
      matchContext.originalTitle
    ].filter(Boolean))];

    const preferenceTitles = [...new Set([originalTitle, effectiveRawTitle, parsed.title].filter(Boolean))];
    const configuredMapping = resolveAutoMatchMapping(globals.autoMatchMappingTable, {
      title: originalTitle,
      season: originalSeason,
      episode: originalEpisode
    });
    const manualPreferenceTitle = findSeasonPreferenceTitle(preferenceTitles, originalSeason);
    const mapping = manualPreferenceTitle ? null : configuredMapping;
    if (configuredMapping && manualPreferenceTitle) {
      log('info', `[system] [auto-match-mapping] Explicit manual preference for "${manualPreferenceTitle}" S${originalSeason} overrides rule "${configuredMapping.raw}"`);
    } else if (configuredMapping) {
      const legacyPreferenceTitle = findLegacySeasonPreferenceTitle(preferenceTitles, originalSeason);
      if (legacyPreferenceTitle) {
        log('info', `[system] [auto-match-mapping] Ignoring unmarked legacy preference for "${legacyPreferenceTitle}" S${originalSeason}`);
      }
    }

    let attempt;
    let mappingApplied = false;

    if (mapping) {
      const mappedTitle = normalizeMatchTitle(mapping.targetTitle);
      const mappedPlatform = mapping.targetPlatform || preferredPlatform;
      log('info', `[system] [auto-match-mapping] ${originalTitle} S${originalSeason}E${originalEpisode} -> ${mappedTitle} S${mapping.targetSeason}E${mapping.targetEpisode}${mapping.targetPlatform ? ` @${mapping.targetPlatform}` : ''}`);
      attempt = await executeMatchAttempt({
        req,
        title: mappedTitle,
        queryAliases,
        season: mapping.targetSeason,
        episode: mapping.targetEpisode,
        year: mapping.targetYear,
        preferredPlatform: mappedPlatform,
        secondaryPreferredPlatform: mapping.targetPlatform ? preferredPlatform : null,
        preferAnimeId: null,
        preferSource: null,
        offsets: null,
        mapping,
        matchContext,
        isSeasonExactPrefer: false,
        providerMeta
      });
      mappingApplied = Boolean(attempt.resAnime && attempt.resEpisode);
      if (!mappingApplied) {
        log('warn', `[system] [auto-match-mapping] Target failed for "${mapping.raw}", falling back to original match`);
      }
    }

    if (!mappingApplied) {
      const title = manualPreferenceTitle || resolveLegacyMatchTitle(effectiveRawTitle);
      const preferenceKey = manualPreferenceTitle || title;
      const [preferAnimeId, preferSource, offsets, isSeasonExactPrefer] = globals.rememberLastSelect
        ? getPreferAnimeId(preferenceKey, originalSeason)
        : [null, null, null, false];
      log("info", `[system] [match] prefer animeId: ${preferAnimeId} from ${preferSource} (exactSeason=${isSeasonExactPrefer})`);
      attempt = await executeMatchAttempt({
        req,
        title,
        queryAliases,
        season: originalSeason,
        episode: originalEpisode,
        year: originalYear,
        preferredPlatform,
        secondaryPreferredPlatform: null,
        preferAnimeId,
        preferSource,
        offsets,
        mapping: null,
        matchContext,
        isSeasonExactPrefer,
        providerMeta
      });

      // 首轮未命中时，自动使用季副标题 / 权威中文译名 / originalTitle / 简体别名进行服务端回退召回
      if (!attempt.resAnime || !attempt.resEpisode) {
        const fallbackKeywords = buildFallbackSearchKeywords(title, originalSeason, matchContext, providerMeta);
        for (const fallbackKw of fallbackKeywords) {
          log("info", `[system] [match] 主标题 "${title}" 未命中，自动尝试别名/季名回退召回: "${fallbackKw}"`);
          const retryAttempt = await executeMatchAttempt({
            req,
            title: fallbackKw,
            queryAliases: [...new Set([title, ...queryAliases])],
            season: originalSeason,
            episode: originalEpisode,
            year: originalYear,
            preferredPlatform,
            secondaryPreferredPlatform: null,
            preferAnimeId: null,
            preferSource: null,
            offsets: null,
            mapping: null,
            matchContext,
            isSeasonExactPrefer: false,
            providerMeta
          });
          if (retryAttempt.resAnime && retryAttempt.resEpisode) {
            attempt = retryAttempt;
            break;
          }
        }
      }
    }

    const { resAnime, resEpisode, spilloverMatched, rankedMatches = [] } = attempt;

    let resData = {
      "errorCode": 0,
      "success": true,
      "errorMessage": "",
      "isMatched": false,
      "matches": []
    };

    resData["isMatched"] = Boolean(resAnime && resEpisode);

    if (resEpisode) {
      if (clientIp && !spilloverMatched) {
        setLastSearch(clientIp, mappingApplied ? {
          title: originalTitle,
          season: originalSeason,
          episode: originalEpisode,
          episodeId: resEpisode.episodeId,
          autoMatchMappingApplied: true,
          mappingTargetTitle: mapping.targetTitle
        } : {
          title: attempt.title,
          season: attempt.season,
          episode: attempt.episode,
          episodeId: resEpisode.episodeId
        });
      }
      const matchItems = rankedMatches.length > 0
        ? rankedMatches
        : [{ anime: resAnime, episode: resEpisode, totalScore: 1000 }];
      resData["matches"] = matchItems.map(item => {
        const epType = item.episode.episodeType || classifyEpisodeType(item.episode.episodeTitle);
        const epPlatform = item.episode.platform || resolveCanonicalEpisodePlatform(item.episode.episodeTitle, item.episode.url, item.anime.source);
        const epNumber = item.episode.parsedEpisodeNumber !== undefined
          ? item.episode.parsedEpisodeNumber
          : extractCanonicalEpisodeNumber(item.episode.episodeTitle, epType);
        const epDuration = item.episode.videoDuration ?? getCachedUrlDuration(item.episode.url) ?? null;
        const epCommentCount = item.episode.commentCount !== undefined
          ? item.episode.commentCount
          : getCachedCommentCount(resolveCommentCacheKey(item.episode.url));
        const confidence = computeMatchConfidence(item.totalScore);

        return AnimeMatch.fromJson({
          "episodeId": item.episode.episodeId,
          "animeId": item.anime.animeId,
          "animeTitle": item.anime.animeTitle,
          "episodeTitle": item.episode.episodeTitle,
          "type": item.anime.type,
          "typeDescription": item.anime.typeDescription,
          "shift": 0,
          "imageUrl": item.anime.imageUrl,
          "url": item.episode.url || "",
          "platform": epPlatform,
          "episodeNumber": epNumber,
          "episodeType": epType,
          "videoDuration": epDuration,
          "commentCount": epCommentCount,
          "confidence": confidence
        });
      });
    }

    if (resData["matches"] && resData["matches"].length > 0) {
      const favoriteTitle = mappingApplied ? originalTitle : attempt.title;
      const favoriteSeason = mappingApplied ? originalSeason : attempt.season;
      const favoriteKey = favoriteSeason !== null ? `${favoriteTitle}_S${favoriteSeason}` : favoriteTitle;
      if (resolveFavoriteForSearchKeyword(favoriteKey)) {
        resData["matches"] = resData["matches"].map(m => ({ ...m, isFavorite: true }));
      }
    }

    log("info", `[system] [match] resMatchData: ${resData}`);

    // 示例返回
    return jsonResponse(resData);
  } catch (error) {
    // 区分超时（504）与上游/匹配异常（502），避免被误判为 400 请求格式错误
    log("error", `[system] [match] Match execution failed: ${error.message}`);
    const isTimeout = error?.name === 'AbortError' || /timeout|ETIMEDOUT/i.test(String(error?.message || ''));
    const statusCode = isTimeout ? 504 : 502;
    return jsonResponse(
      { errorCode: statusCode, success: false, errorMessage: isTimeout ? "Upstream match timeout" : "Match execution failed", isMatched: false, matches: [] },
      statusCode
    );
  }
}

// Extracted function for GET /api/v2/search/episodes
export async function searchEpisodes(url) {
  let anime = url.searchParams.get("anime");
  const episode = url.searchParams.get("episode") || "";

  // 如果启用了搜索关键字繁转简，则进行转换
  if (globals.animeTitleSimplified) {
    const simplifiedTitle = simplized(anime);
    log("info", `[system] [episodes] searchEpisodes converted traditional to simplified: ${anime} -> ${simplifiedTitle}`);
    anime = simplifiedTitle;
  }

  log("info", `[system] [episodes] Search episodes with anime: ${anime}, episode: ${episode}`);

  if (!anime) {
    log("error", "[system] [episodes] Missing anime parameter");
    return jsonResponse(
      { errorCode: 400, success: false, errorMessage: "Missing anime parameter" },
      400
    );
  }

  // 先搜索动漫
  let searchUrl = buildSearchAnimeUrl(url, anime);
  const requestAnimeDetailsMap = new Map();

  const searchRes = await searchAnime(searchUrl, null, null, requestAnimeDetailsMap);
  const searchData = await searchRes.json();

  if (!searchData.success || !searchData.animes || searchData.animes.length === 0) {
    log("info", "[system] [episodes] No anime found for the given title");
    return jsonResponse({
      errorCode: 0,
      success: true,
      errorMessage: "",
      hasMore: false,
      animes: []
    });
  }

  let resultAnimes = [];

  // 遍历所有找到的动漫，获取它们的集数信息
  for (const animeItem of searchData.animes) {
    const detailAnime =
      resolveAnimeById(animeItem.bangumiId, requestAnimeDetailsMap, animeItem.source) ||
      resolveAnimeById(animeItem.animeId, requestAnimeDetailsMap, animeItem.source);

    let bangumiData = null;
    if (detailAnime) {
      bangumiData = buildBangumiData(detailAnime, animeItem.bangumiId);
    } else {
      const bangumiUrl = new URL(`/bangumi/${animeItem.bangumiId}`, url.origin);
      const bangumiRes = await getBangumi(bangumiUrl.pathname);
      bangumiData = await bangumiRes.json();
    }

    if (bangumiData.success && bangumiData.bangumi && bangumiData.bangumi.episodes) {
      let filteredEpisodes = bangumiData.bangumi.episodes;

      // 根据 episode 参数过滤集数
      if (episode) {
        if (episode === "movie") {
          // 仅保留剧场版结果
          filteredEpisodes = bangumiData.bangumi.episodes.filter(ep =>
            animeItem.typeDescription && (
              animeItem.typeDescription.includes("电影") ||
              animeItem.typeDescription.includes("剧场版") ||
              ep.episodeTitle.toLowerCase().includes("movie") ||
              ep.episodeTitle.includes("剧场版")
            )
          );
        } else if (/^\d+$/.test(episode)) {
          // 纯数字，仅保留指定集数
          const targetEpisode = parseInt(episode);
          filteredEpisodes = bangumiData.bangumi.episodes.filter(ep =>
            parseInt(ep.episodeNumber) === targetEpisode
          );
        }
      }

      // 只有当过滤后还有集数时才添加到结果中
      if (filteredEpisodes.length > 0) {
        resultAnimes.push(Episodes.fromJson({
          animeId: animeItem.animeId,
          animeTitle: animeItem.animeTitle,
          type: animeItem.type,
          typeDescription: animeItem.typeDescription,
          episodes: filteredEpisodes.map(ep => ({
            episodeId: ep.episodeId,
            episodeTitle: ep.episodeTitle,
            url: ep.url || ""
          }))
        }));
      }
    }
  }

  log("info", `[system] [episodes] Found ${resultAnimes.length} animes with filtered episodes`);

  return jsonResponse({
    errorCode: 0,
    success: true,
    errorMessage: "",
    animes: resultAnimes
  });
}

// Extracted function for GET /api/v2/bangumi/:animeId
export async function getBangumi(path, detailStore = null, source = null) {
  const idParam = path.split("/").pop();
  const anime =
    resolveAnimeByIdFromDetailStore(idParam, detailStore, source) ||
    resolveAnimeById(idParam);

  if (!anime) {
    log("error", `[system] [bangumi] Anime with ID ${idParam} not found`);
    return jsonResponse(
      { errorCode: 404, success: false, errorMessage: "Anime not found", bangumi: null },
      404
    );
  }
  return jsonResponse(buildBangumiData(anime, idParam));
}

function buildBangumiData(anime, idParam = "") {
  log("info", `[system] [bangumi] Fetched details for anime ID: ${idParam || anime.bangumiId}`);

  // 构建 episodes 列表并填充结构化摘要元数据（保留原 episodeNumber: string 向下兼容）
  let episodesList = [];
  for (let i = 0; i < anime.links.length; i++) {
    const link = anime.links[i];
    const epTitle = `${link.title}`;
    const epType = link.episodeType || classifyEpisodeType(epTitle);
    const epPlatform = link.platform || resolveCanonicalEpisodePlatform(epTitle, link.url, anime.source);
    const epDuration = link.duration ?? getCachedUrlDuration(link.url) ?? null;
    const parsedEpNum = link.parsedEpisodeNumber !== undefined
      ? link.parsedEpisodeNumber
      : extractCanonicalEpisodeNumber(epTitle, epType);
    const commentCount = getCachedCommentCount(resolveCommentCacheKey(link.url));

    episodesList.push({
      seasonId: `season-${anime.animeId}`,
      episodeId: link.id,
      episodeTitle: epTitle,
      episodeNumber: `${i + 1}`,
      parsedEpisodeNumber: parsedEpNum,
      episodeType: epType,
      platform: epPlatform,
      videoDuration: epDuration,
      duration: epDuration,
      commentCount: commentCount,
      airDate: anime.startDate,
      url: link.url || ""
    });
  }

  // 对存在时长信息的分集运行同剧正片中位数短片兜底检测，并移除临时 duration 字段
  detectShortOutlierEpisodes(episodesList);
  episodesList = episodesList.map(({ duration, ...ep }) => ({
    ...ep,
    parsedEpisodeNumber: ep.episodeType === 'main' ? ep.parsedEpisodeNumber : null
  }));

  // 如果启用了集标题过滤，则应用过滤
  if (globals.enableAnimeEpisodeFilter) {
    episodesList = episodesList.filter(episode => {
      return episode.episodeType === 'main' && !globals.episodeTitleFilter.test(episode.episodeTitle);
    });
    log("info", `[system] [getBangumi] Episode filter enabled. Filtered episodes: ${episodesList.length}/${anime.links.length}`);

    // 如果过滤后没有有效剧集，返回错误
    if (episodesList.length === 0) {
      log("warn", `[system] [getBangumi] No valid episodes after filtering for anime ID ${idParam || anime.bangumiId}`);
      return {
        errorCode: 404,
        success: false,
        errorMessage: "No valid episodes after filtering",
        bangumi: null
      };
    }

    // 重新排序episodeNumber
    episodesList = episodesList.map((episode, index) => ({
      ...episode,
      episodeNumber: `${index+1}`
    }));
  }

  const bangumi = Bangumi.fromJson({
    animeId: anime.animeId,
    bangumiId: anime.bangumiId,
    animeTitle: anime.animeTitle,
    imageUrl: anime.imageUrl,
    isOnAir: true,
    airDay: 1,
    isFavorited: anime.isFavorited,
    rating: anime.rating,
    type: anime.type,
    typeDescription: anime.typeDescription,
    seasons: [
      {
        id: `season-${anime.animeId}`,
        airDate: anime.startDate,
        name: "Season 1",
        episodeCount: anime.episodeCount,
      },
    ],
    episodes: episodesList,
  });

  return {
    errorCode: 0,
    success: true,
    errorMessage: "",
    bangumi: bangumi
  };
}

// 多源聚合的子源原始弹幕缓存（避免不同 targetDuration / withRelated / chConvert 互相污染）
const SUBSOURCE_RAW_CACHE = new Map();
const SUBSOURCE_RAW_CACHE_MAX_SIZE = 500;

function getSubSourceRawCache(key) {
  if (!key || !SUBSOURCE_RAW_CACHE.has(key)) return null;
  const entry = SUBSOURCE_RAW_CACHE.get(key);
  const ttlMs = Math.max(1, globals.commentCacheMinutes || 3) * 60 * 1000;
  if (!entry || (Date.now() - entry.timestamp) > ttlMs) {
    SUBSOURCE_RAW_CACHE.delete(key);
    return null;
  }
  // 返回浅拷贝数组，防止后续对齐/偏移原地修改污染缓存
  return {
    items: entry.items.map(item => ({ ...item })),
    duration: entry.duration ?? null
  };
}

function setSubSourceRawCache(key, items, duration = null) {
  if (!key || !Array.isArray(items)) return;
  if (SUBSOURCE_RAW_CACHE.size >= SUBSOURCE_RAW_CACHE_MAX_SIZE) {
    const oldestKey = SUBSOURCE_RAW_CACHE.keys().next().value;
    SUBSOURCE_RAW_CACHE.delete(oldestKey);
  }
  SUBSOURCE_RAW_CACHE.set(key, {
    items: items.map(item => ({ ...item })),
    duration: duration && duration > 0 ? Math.round(duration) : null,
    timestamp: Date.now()
  });
}

/**
 * 处理聚合源弹幕获取（支持 targetDuration 时长门限过滤、withRelated 开关、通用波峰偏移估计与 sources 明细）
 * @param {string} url 聚合URL
 * @param {string|null} animeTitle
 * @param {number|null} commentId
 * @param {Object} [options] - { targetDuration, withRelated=true, chConvert=null, includeDuration=false }
 * @returns {Promise<{ comments: Array, sources: Array, videoDuration: number|null, suggestedOffset: number }>}
 */
async function fetchMergedComments(url, animeTitle, commentId, options = {}) {
  const {
    targetDuration = null,
    withRelated = true,
    chConvert = null,
    includeDuration = false
  } = options || {};

  const parts = url.split(MERGE_DELIMITER);
  const allPartMetas = parts.map((part) => {
    const firstColonIndex = part.indexOf(':');
    if (firstColonIndex === -1) {
      return {
        realId: '',
        logicalSource: '',
        sourceLabel: '',
        manualOffset: 0,
        manualOffsetPercent: false,
      };
    }

    const sourceName = part.substring(0, firstColonIndex);
    let realId = part.substring(firstColonIndex + 1);
    
    // 提取链接尾部偏移值（@100/@-50 秒数偏移，@%30/@%-11 百分比偏移）
    let manualOffset = 0;
    let manualOffsetPercent = false;
    const percentMatch = realId.match(/@%(-?\d+(?:\.\d+)?)$/);
    if (percentMatch) {
      manualOffset = parseFloat(percentMatch[1]);
      manualOffsetPercent = true;
      realId = realId.substring(0, realId.length - percentMatch[0].length);
    } else {
      const offsetMatch = realId.match(/@(-?\d+(?:\.\d+)?)$/);
      if (offsetMatch) {
        manualOffset = parseFloat(offsetMatch[1]);
        realId = realId.substring(0, realId.length - offsetMatch[0].length);
      }
    }

    if (sourceName !== 'hanjutv') {
      return {
        realId,
        logicalSource: sourceName,
        sourceLabel: sourceName,
        manualOffset,
        manualOffsetPercent,
      };
    }

    return {
      realId,
      logicalSource: 'hanjutv',
      sourceLabel: getHanjutvSourceLabel(realId),
      manualOffset,
      manualOffsetPercent,
    };
  });

  // 当客户端显式传 withRelated=false 时，仅拉取首个主源
  const partMetas = withRelated === false ? allPartMetas.slice(0, 1) : allPartMetas;
  const sourceNames = partMetas.map(meta => meta.logicalSource).filter(Boolean);
  const realIds = partMetas.map(meta => meta.realId);
  const sourceTag = partMetas.map(meta => meta.sourceLabel).filter(Boolean).join('＆');

  log("info", `[merge] 开始获取 [${sourceTag}] 聚合弹幕... (withRelated=${withRelated}, targetDuration=${targetDuration ?? 'none'})`);

  const stats = {};
  const needSubSourceDuration = Boolean(targetDuration || includeDuration || partMetas.length > 1);

  // 1. 构建任务工厂（延迟启动，到分组后再执行；单子源独立缓存与 Singleflight）
  const taskFactories = partMetas.map((meta) => {
    return async () => {
      const sourceName = meta.logicalSource;
      const sourceLabel = meta.sourceLabel || meta.logicalSource;
      const realId = meta.realId;

      if (!sourceName || !realId) return { items: [], duration: null };

      const pendingKey = `${sourceName}:${realId}`;

      // 优先检查子源级原始缓存（支持不同 targetDuration 零成本重算过滤）
      const subCached = getSubSourceRawCache(pendingKey);
      if (subCached) {
        let dur = subCached.duration ?? getCachedUrlDuration(realId);
        if (!dur && needSubSourceDuration && /^https?:\/\//i.test(realId)) {
          dur = (await resolveUrlDuration(realId)) || null;
        }
        stats[sourceLabel] = subCached.items.length;
        return { items: subCached.items, duration: dur };
      }

      // 检查是否有正在进行的相同请求（Singleflight 请求合并）
      if (PENDING_DANMAKU_REQUESTS.has(pendingKey)) {
        log("info", `[merge] 复用正在进行的请求: ${pendingKey}`);
        try {
          const shared = await PENDING_DANMAKU_REQUESTS.get(pendingKey);
          const list = Array.isArray(shared) ? shared : (shared?.items || []);
          const dur = shared?.duration ?? getCachedUrlDuration(realId);
          return { items: list.map(item => ({ ...item })), duration: dur };
        } catch (e) {
          return { items: [], duration: null };
        }
      }

      // 定义请求任务
      const fetchTask = sourceLogContext.run(toLogSourceName(sourceName), async () => {
        let sourceInstance = null;

        if (sourceName === 'renren') sourceInstance = renrenSource;
        else if (sourceName === 'hanjutv') sourceInstance = hanjutvSource;
        else if (sourceName === 'bahamut') sourceInstance = bahamutSource;
        else if (sourceName === 'dandan') sourceInstance = dandanSource;
        else if (sourceName === 'tencent') sourceInstance = tencentSource;
        else if (sourceName === 'youku') sourceInstance = youkuSource;
        else if (sourceName === 'iqiyi') sourceInstance = iqiyiSource;
        else if (sourceName === 'imgo') sourceInstance = mangoSource;
        else if (sourceName === 'bilibili') sourceInstance = bilibiliSource;
        else if (sourceName === 'migu') sourceInstance = miguSource;
        else if (sourceName === 'sohu') sourceInstance = sohuSource;
        else if (sourceName === 'leshi') sourceInstance = leshiSource;
        else if (sourceName === 'xigua') sourceInstance = xiguaSource;
        else if (sourceName === 'maiduidui') sourceInstance = maiduiduiSource;
        else if (sourceName === 'aiyifan') sourceInstance = aiyifanSource;
        else if (sourceName === 'hongguo') sourceInstance = hongguoSource;
        else if (sourceName === 'animeko') sourceInstance = animekoSource;

        if (sourceInstance) {
          try {
            let resolvedId = realId;
            if (sourceName === 'bilibili' && String(resolvedId).includes('b23.tv')) {
              resolvedId = await bilibiliSource.resolveB23Link(resolvedId);
            }
            const durationPromise = (needSubSourceDuration && /^https?:\/\//i.test(resolvedId))
              ? resolveUrlDuration(resolvedId).catch(() => 0)
              : Promise.resolve(getCachedUrlDuration(resolvedId) || 0);

            const [raw, resolvedDur] = await Promise.all([
              sourceInstance.getEpisodeDanmu(resolvedId, parts),
              durationPromise
            ]);
            let formatted = sourceInstance.formatComments(raw);
            log("info", `[${sourceLabel}] 获取弹幕 ${formatted.length} 条`);

            // 应用手动偏移值
            if (meta.manualOffset && formatted && Array.isArray(formatted)) {
              if (meta.manualOffsetPercent) {
                const maxTime = Math.max(...formatted.map(d => parseFloat(String(d.p).split(',')[0]) || 0), 0);
                formatted = applyOffset(formatted, meta.manualOffset, { usePercent: true, videoDuration: maxTime || 1 });
                log("info", `[${sourceLabel}] 应用百分比偏移 ${meta.manualOffset}s (时长=${maxTime}s)`);
              } else {
                formatted = applyOffset(formatted, meta.manualOffset);
                log("info", `[${sourceLabel}] 应用手动偏移 ${meta.manualOffset}s`);
              }
            }

            // 给合并工具里的每一条弹幕打上独立的原始源标签
            if (formatted && Array.isArray(formatted)) {
              formatted.forEach(item => {
                if (!item._sourceLabel) item._sourceLabel = sourceLabel;
              });
            }

            const finalDur = resolvedDur > 0 ? Math.round(resolvedDur) : null;
            if (finalDur) setCachedUrlDuration(realId, finalDur);
            if (formatted.length > 0) {
              setSubSourceRawCache(pendingKey, formatted, finalDur);
            }
            stats[sourceLabel] = formatted.length;
            return { items: formatted, duration: finalDur };
          } catch (e) {
            log("error", `[merge] 获取 ${sourceLabel} 失败: ${e.message}`);
            stats[sourceLabel] = 0;
            return { items: [], duration: null };
          }
        }
        return { items: [], duration: null };
      });

      PENDING_DANMAKU_REQUESTS.set(pendingKey, fetchTask);

      try {
        const res = await fetchTask;
        return {
          items: (res?.items || []).map(item => ({ ...item })),
          duration: res?.duration ?? null
        };
      } finally {
        PENDING_DANMAKU_REQUESTS.delete(pendingKey);
      }
    };
  });

  // 按平台分组执行：同平台串行间隔 1 秒防风控，不同平台并发执行
  const sourceGroups = new Map();
  taskFactories.forEach((factory, i) => {
    const src = partMetas[i]?.logicalSource || 'unknown';
    if (!sourceGroups.has(src)) sourceGroups.set(src, []);
    sourceGroups.get(src).push({ factory, index: i });
  });
  const indexedResults = await Promise.all(
    Array.from(sourceGroups.values()).map(async (group) => {
      const items = [];
      for (let j = 0; j < group.length; j++) {
        items.push({ index: group[j].index, data: await group[j].factory() });
        if (j < group.length - 1) await new Promise(r => setTimeout(r, 1000));
      }
      return items;
    })
  );
  const fetchedEntries = indexedResults.flat().sort((a, b) => a.index - b.index).map(x => x.data);
  const results = fetchedEntries.map(entry => entry.items || []);
  const durations = fetchedEntries.map(entry => entry.duration ?? null);

  // 2. 时长门限过滤异构子源：基准优先使用客户端传入的 targetDuration，其次为主源（第 0 源）时长
  const primaryDuration = durations[0] || durations.find(d => d && d > 0) || null;
  const baseDuration = targetDuration || primaryDuration || null;
  const includedFlags = partMetas.map(() => true);
  const filterReasons = partMetas.map(() => null);

  if (baseDuration && partMetas.length > 1) {
    for (let i = 0; i < partMetas.length; i++) {
      // 无 targetDuration 时主源（index=0）为基准，不自我过滤
      if (!targetDuration && i === 0) continue;
      const srcDur = durations[i];
      if (!srcDur) continue;
      const compat = isDurationCompatible(srcDur, baseDuration);
      if (!compat.compatible) {
        includedFlags[i] = false;
        filterReasons[i] = 'duration_mismatch';
        log("warn", `[merge] [duration-filter] 排除异构子源 ${partMetas[i].sourceLabel}: 时长 ${srcDur}s 与基准 ${baseDuration}s 偏差 ${compat.diffSec}s (> ${compat.maxDiff}s)`);
      }
    }

    // 保底策略：如果所有有弹幕的子源都被时长门限排除了，保留与基准时长最接近的唯一有弹幕源，避免返回空弹幕
    const hasIncludedWithData = includedFlags.some((inc, idx) => inc && results[idx].length > 0);
    if (!hasIncludedWithData) {
      let closestIdx = -1;
      let minDiff = Infinity;
      for (let i = 0; i < partMetas.length; i++) {
        if (results[i].length === 0) continue;
        const diff = durations[i] ? Math.abs(durations[i] - baseDuration) : Infinity;
        if (diff < minDiff) {
          minDiff = diff;
          closestIdx = i;
        }
      }
      if (closestIdx === -1 && results.length > 0) closestIdx = 0;
      if (closestIdx >= 0) {
        includedFlags[closestIdx] = true;
        filterReasons[closestIdx] = null;
        log("info", `[merge] [duration-filter] 全部有数据子源超限，保底保留最接近基准时长的源: ${partMetas[closestIdx].sourceLabel}`);
      }
    }
  }

  // 3. 仅对 included 子源执行时间轴对齐（优先 dandan 文本投票对齐；无 dandan 时做通用波峰互相关偏移估计）
  const appliedOffsets = partMetas.map(meta => meta.manualOffset || 0);
  const suggestedOffsets = partMetas.map(() => 0);

  const includedIndices = [];
  for (let i = 0; i < partMetas.length; i++) {
    if (includedFlags[i]) includedIndices.push(i);
  }

  const includedResults = includedIndices.map(i => results[i]);
  const includedSourceNames = includedIndices.map(i => sourceNames[i]);
  const includedRealIds = includedIndices.map(i => realIds[i]);
  const dandanAlignOffsets = includedIndices.map(() => 0);

  if (includedSourceNames.includes('dandan')) {
    alignSourceTimelines(includedResults, includedSourceNames, includedRealIds, 0.8, 1, dandanAlignOffsets);
    includedIndices.forEach((origIdx, pos) => {
      if (dandanAlignOffsets[pos]) {
        appliedOffsets[origIdx] += dandanAlignOffsets[pos];
      }
    });
  } else if (includedIndices.length >= 2) {
    // 找首个有充足弹幕的 included 源作为参考基准，计算其余副源的波峰互相关偏移
    const refPos = includedResults.findIndex(list => list.length >= 80);
    if (refPos !== -1) {
      const refList = includedResults[refPos];
      for (let pos = 0; pos < includedIndices.length; pos++) {
        if (pos === refPos) continue;
        const origIdx = includedIndices[pos];
        const list = includedResults[pos];
        const est = estimateCrossSourceOffset(refList, list);
        if (est.offsetSec !== 0) {
          suggestedOffsets[origIdx] = est.offsetSec;
          log("info", `[merge] [timeline-est] 检测到 ${partMetas[origIdx].sourceLabel} 相对主源偏移约 ${est.offsetSec}s (confidence=${est.confidence})`);
          if (globals.autoTimelineAlign && est.confidence >= 0.65 && Math.abs(est.offsetSec) >= 5) {
            const shiftSec = -est.offsetSec;
            includedResults[pos] = applyOffset(list, shiftSec);
            results[origIdx] = includedResults[pos];
            appliedOffsets[origIdx] += shiftSec;
            log("info", `[merge] [timeline-est] 已自动对 ${partMetas[origIdx].sourceLabel} 应用对齐偏移 ${shiftSec}s`);
          }
        }
      }
    }
  }

  // 4. 按来源分别应用配置的 DANMU_OFFSET 偏移规则（对齐后、合并前）
  if (globals.danmuOffsetRules?.length > 0 && animeTitle && commentId) {
    const [, , episodeTitle] = findAnimeIdByCommentId(commentId);
    if (episodeTitle) {
      let { baseTitle, season, episode } = extractAnimeInfo(animeTitle, episodeTitle);
      season ||= 1;
      episode ||= findIndexById(commentId) + 1;
      const seasonStr = `S${season.toString().padStart(2, '0')}`;
      const episodeStr = `E${episode.toString().padStart(2, '0')}`;
      for (let pos = 0; pos < includedIndices.length; pos++) {
        const idx = includedIndices[pos];
        const list = results[idx];
        const offsetRule = resolveOffsetRule(globals.danmuOffsetRules, {
          anime: baseTitle,
          season: seasonStr,
          episode: episodeStr,
          source: sourceNames[idx]
        });
        const offset = offsetRule?.offset || 0;
        if (offset !== 0) {
          const targetUrl = realIds[idx];
          const videoDuration = offsetRule?.usePercent ? (durations[idx] || await resolveUrlDuration(targetUrl)) : 0;
          const offsetMode = offsetRule?.usePercent ? '%' : 's';
          log("info", `[merge] 应用偏移 ${offset}${offsetMode} -> ${sourceNames[idx]} (${baseTitle}/${seasonStr}/${episodeStr})${offsetRule?.usePercent ? `, duration=${videoDuration}s` : ''}`);
          results[idx] = applyOffset(list, offset, {
            usePercent: offsetRule?.usePercent,
            videoDuration
          });
          appliedOffsets[idx] += offset;
        }
      }
    }
  }

  // 5. 仅合并 included=true 的子源数据
  let mergedList = [];
  for (const idx of includedIndices) {
    mergedList = mergeDanmakuList(mergedList, results[idx]);
  }

  const includedTag = includedIndices.map(i => partMetas[i].sourceLabel).filter(Boolean).join('＆') || sourceTag;
  const statDetails = Object.entries(stats).map(([k, v]) => `${k}: ${v}`).join(', ');
  log("info", `[merge] 聚合原始数据完成: 总计 ${mergedList.length} 条 (${statDetails})`);

  // 6. 统一处理（去重、过滤、简繁转换、转JSON）
  const comments = convertToDanmakuJson(mergedList, includedTag, { chConvert });

  // 7. 构建来源明细 sources[] 与建议偏移 suggestedOffset
  const sources = partMetas.map((meta, idx) => {
    const entry = {
      platform: normalizeCanonicalPlatform(meta.sourceLabel || meta.logicalSource),
      videoDuration: durations[idx] ?? null,
      count: results[idx]?.length || 0,
      offsetSec: Math.round(appliedOffsets[idx] * 100) / 100,
      included: includedFlags[idx]
    };
    if (filterReasons[idx]) entry.filterReason = filterReasons[idx];
    if (suggestedOffsets[idx]) entry.suggestedOffset = suggestedOffsets[idx];
    return entry;
  });

  const includedDurations = includedIndices.map(i => durations[i]).filter(d => d && d > 0);
  const resolvedVideoDuration = includedDurations.length > 0
    ? includedDurations[0]
    : (durations.find(d => d && d > 0) || null);
  const topSuggestedOffset = suggestedOffsets.find(v => v !== 0) || 0;

  return {
    comments,
    sources,
    videoDuration: resolvedVideoDuration,
    suggestedOffset: topSuggestedOffset
  };
}

// 辅助：判断当前请求是否应输出 JSON 扩展字段（sources / suggestedOffset）
function isJsonOutputFormat(queryFormat) {
  const format = String(queryFormat || globals.danmuOutputFormat || 'json').toLowerCase();
  return format === 'json';
}

// Extracted function for GET /api/v2/comment/:commentId
export async function getComment(path, queryFormat, segmentFlag, clientIp, includeDuration = false, commentOptions = {}) {
  const {
    targetDuration = null,
    withRelated = true,
    chConvert = null
  } = commentOptions || {};

  const commentId = parseInt(path.split("/").pop());
  let animeTitle = findAnimeTitleById(commentId);
  let url = findUrlById(commentId);
  let title = findTitleById(commentId);
  let plat = title ? extractEpisodeTitle(title) : null;
  const epMeta = getEpisodeMetaById(commentId);
  const shouldAttachDuration = shouldIncludeVideoDuration(queryFormat, includeDuration);
  const jsonMode = isJsonOutputFormat(queryFormat);
  const isMergedUrl = Boolean(url && url.includes(MERGE_DELIMITER));

  log("info", "[system] [LogVar-API] comment url...", url);
  log("info", "[system] [LogVar-API] comment title...", title);
  log("info", "[system] [LogVar-API] comment platform...", plat);
  if (!url) {
    log("error", `[system] [LogVar-API] Comment with ID ${commentId} not found`);
    return jsonResponse({ count: 0, comments: [] }, 404);
  }
  log("info", `[system] [LogVar-API] Fetched comment ID: ${commentId}`);

  // 多源聚合 URL：统一由 fetchMergedComments 走子源级缓存与 targetDuration/withRelated/chConvert 动态组合，避免缓存串味
  if (isMergedUrl && !segmentFlag) {
    const mergedResult = await fetchMergedComments(url, animeTitle, commentId, {
      targetDuration,
      withRelated,
      chConvert,
      includeDuration: shouldAttachDuration
    });
    const finalComments = Array.isArray(mergedResult.comments) ? mergedResult.comments : [];
    // 仅在默认参数（无 targetDuration / withRelated=true / 无请求级 chConvert）时写回聚合兼容缓存
    if (finalComments.length > 0 && !targetDuration && withRelated && chConvert === null) {
      setCommentCache(resolveCommentCacheKey(url), finalComments);
    }
    const basePayload = {
      count: finalComments.length,
      comments: finalComments,
      ...(jsonMode ? { sources: mergedResult.sources } : {}),
      ...(jsonMode && mergedResult.suggestedOffset ? { suggestedOffset: mergedResult.suggestedOffset } : {})
    };
    const responseData = buildDanmuResponse(
      basePayload,
      shouldAttachDuration ? (mergedResult.videoDuration ?? await resolveMergedDuration(url)) : null
    );
    return formatDanmuResponse(responseData, queryFormat);
  }

  // 检查单源弹幕缓存
  const cacheKey = resolveCommentCacheKey(url);
  const cachedComments = getCommentCache(cacheKey);
  if (cachedComments !== null) {
    const outputComments = applyChConvertIfNeeded(cachedComments, chConvert);
    const cachedDuration = shouldAttachDuration
      ? (epMeta?.duration || getCachedUrlDuration(url) || await resolveMergedDuration(url))
      : (epMeta?.duration || getCachedUrlDuration(url) || null);
    const canonicalPlat = epMeta?.platform || normalizeCanonicalPlatform(plat) || inferCanonicalPlatformFromUrl(url) || 'unknown';
    const basePayload = {
      count: outputComments.length,
      comments: outputComments,
      ...(jsonMode ? {
        sources: [{
          platform: canonicalPlat,
          videoDuration: cachedDuration || null,
          count: outputComments.length,
          offsetSec: 0,
          included: true
        }]
      } : {})
    };
    const responseData = buildDanmuResponse(
      basePayload,
      shouldAttachDuration ? (cachedDuration || 0) : null
    );
    return formatDanmuResponse(responseData, queryFormat);
  }

  log("info", "[system] [LogVar-API] 开始从本地请求弹幕...", url);
  let danmus = [];
  const durationPromise = shouldAttachDuration
    ? (epMeta?.duration ? Promise.resolve(epMeta.duration) : resolveMergedDuration(url))
    : null;

  // 提取单链接偏移值（@秒数 / @%百分比）
  let singleUrlOffset = 0;
  let singleUrlOffsetPercent = false;
  let cleanUrl = url;
  const percentMatch = url.match(/@%(-?\d+(?:\.\d+)?)$/);
  if (percentMatch) {
    singleUrlOffset = parseFloat(percentMatch[1]);
    singleUrlOffsetPercent = true;
    cleanUrl = url.substring(0, url.length - percentMatch[0].length);
    log("info", `[system] [LogVar-API] 检测到链接百分比偏移: ${singleUrlOffset}s`);
  } else {
    const offsetMatch = url.match(/@(-?\d+(?:\.\d+)?)$/);
    if (offsetMatch) {
      singleUrlOffset = parseFloat(offsetMatch[1]);
      cleanUrl = url.substring(0, url.length - offsetMatch[0].length);
      log("info", `[system] [LogVar-API] 检测到链接偏移: ${singleUrlOffset}s`);
    }
  }

  // 单源抓取（支持 Singleflight 并发去重，防止同一分集并发探测重复打上游）
  const singlePendingKey = !segmentFlag ? `single:${cleanUrl}:${plat || ''}` : null;
  const fetchSingleDanmu = async () => {
    let fetched = [];
    const commentUrl = cleanUrl;

    if (url.includes('.qq.com')) {
      fetched = await sourceLogContext.run('tencent', () => tencentSource.getComments(commentUrl, plat, segmentFlag));
    } else if (url.includes('.iqiyi.com')) {
      fetched = await sourceLogContext.run('iqiyi', () => iqiyiSource.getComments(commentUrl, plat, segmentFlag));
    } else if (url.includes('.mgtv.com')) {
      fetched = await sourceLogContext.run('mango', () => mangoSource.getComments(commentUrl, plat, segmentFlag));
    } else if (url.includes('.bilibili.com') || url.includes('b23.tv')) {
      let resolvedUrl = commentUrl;
      if (resolvedUrl.includes('b23.tv')) {
        resolvedUrl = await sourceLogContext.run('bilibili', () => bilibiliSource.resolveB23Link(resolvedUrl));
      }
      fetched = await sourceLogContext.run('bilibili', () => bilibiliSource.getComments(resolvedUrl, plat, segmentFlag));
    } else if (url.includes('.youku.com')) {
      fetched = await sourceLogContext.run('youku', () => youkuSource.getComments(commentUrl, plat, segmentFlag));
    } else if (url.includes('.miguvideo.com')) {
      fetched = await sourceLogContext.run('migu', () => miguSource.getComments(commentUrl, plat, segmentFlag));
    } else if (url.includes('.sohu.com')) {
      fetched = await sourceLogContext.run('sohu', () => sohuSource.getComments(commentUrl, plat, segmentFlag));
    } else if (url.includes('.le.com')) {
      fetched = await sourceLogContext.run('leshi', () => leshiSource.getComments(commentUrl, plat, segmentFlag));
    } else if (url.includes('.douyin.com') || url.includes('.ixigua.com')) {
      fetched = await sourceLogContext.run('xigua', () => xiguaSource.getComments(commentUrl, plat, segmentFlag));
    } else if (url.includes('.mddcloud.com.cn')) {
      fetched = await sourceLogContext.run('maiduidui', () => maiduiduiSource.getComments(commentUrl, plat, segmentFlag));
    } else if (url.includes('.yfsp.tv')) {
      fetched = await sourceLogContext.run('aiyifan', () => aiyifanSource.getComments(commentUrl, plat, segmentFlag));
    } else if (isHongguoPlayerUrl(commentUrl)) {
      fetched = await sourceLogContext.run('hongguo', () => hongguoSource.getComments(commentUrl, 'hongguo', segmentFlag));
    } else if (/(?:bgm|bangumi)\.(?:tv|lol)\/ep\/|chii\.in\/ep\//.test(url)) {
      const bgmMatch = commentUrl.match(/(?:bgm\.tv|bangumi\.tv|bangumi\.lol|chii\.in)\/ep\/(\d+)/);
      fetched = await sourceLogContext.run('animeko', () => animekoSource.getComments(bgmMatch ? bgmMatch[1] : commentUrl, plat, segmentFlag));
    } else if (url.includes('ani.gamer.com.tw')) {
      const bahaMatch = commentUrl.match(/sn=(\d+)/);
      fetched = await sourceLogContext.run('bahamut', () => bahamutSource.getComments(bahaMatch ? bahaMatch[1] : commentUrl, plat, segmentFlag));
    }

    // 请求其他平台弹幕
    const urlPattern = /^(https?:\/\/)?([\w.-]+)\.([a-z]{2,})(\/.*)?$/i;
    if (!urlPattern.test(url)) {
      if (plat === "renren") {
        fetched = await sourceLogContext.run('renren', () => renrenSource.getComments(url, plat, segmentFlag));
      } else if (plat === "hanjutv") {
        fetched = await sourceLogContext.run('hanjutv', () => hanjutvSource.getComments(url, plat, segmentFlag));
      } else if (plat === "bahamut") {
        fetched = await sourceLogContext.run('bahamut', () => bahamutSource.getComments(url, plat, segmentFlag));
      } else if (plat === "dandan") {
        fetched = await sourceLogContext.run('dandan', () => dandanSource.getComments(url, plat, segmentFlag));
      } else if (plat === "custom") {
        fetched = await sourceLogContext.run('custom', () => customSource.getComments(url, plat, segmentFlag));
      } else if (plat === "animeko") {
        fetched = await sourceLogContext.run('animeko', () => animekoSource.getComments(url, plat, segmentFlag));
      } else if (plat === "hongguo") {
        fetched = await sourceLogContext.run('hongguo', () => hongguoSource.getComments(url, plat, segmentFlag));
      }
    }

    // 如果弹幕为空，则请求第三方弹幕服务器作为兜底
    if ((!fetched || fetched.length === 0) && urlPattern.test(url)) {
      fetched = await sourceLogContext.run('other', () => otherSource.getComments(url, "other_server", segmentFlag));
    }
    return fetched;
  };

  if (singlePendingKey && PENDING_DANMAKU_REQUESTS.has(singlePendingKey)) {
    log("info", `[system] [LogVar-API] 命中单源 Singleflight 复用: ${singlePendingKey}`);
    const shared = await PENDING_DANMAKU_REQUESTS.get(singlePendingKey);
    danmus = Array.isArray(shared) ? shared.map(item => ({ ...item })) : shared;
  } else if (singlePendingKey) {
    const task = fetchSingleDanmu();
    PENDING_DANMAKU_REQUESTS.set(singlePendingKey, task);
    try {
      const res = await task;
      danmus = Array.isArray(res) ? res.map(item => ({ ...item })) : res;
    } finally {
      PENDING_DANMAKU_REQUESTS.delete(singlePendingKey);
    }
  } else {
    danmus = await fetchSingleDanmu();
  }

  // 单链接偏移值应用
  let appliedSingleOffset = 0;
  if (singleUrlOffset !== 0 && danmus && Array.isArray(danmus) && danmus.length > 0) {
    appliedSingleOffset += singleUrlOffset;
    if (singleUrlOffsetPercent) {
      const maxTime = Math.max(...danmus.map(d => parseFloat(String(d.p).split(',')[0]) || 0), 0);
      danmus = applyOffset(danmus, singleUrlOffset, { usePercent: true, videoDuration: maxTime || 1 });
      log("info", `[system] [LogVar-API] 应用链接百分比偏移 ${singleUrlOffset}s (时长=${maxTime}s)`);
    } else {
      danmus = applyOffset(danmus, singleUrlOffset);
      log("info", `[system] [LogVar-API] 应用链接偏移 ${singleUrlOffset}s`);
    }
  }

  const [animeId, source, episodeTitle, animeAliases] = findAnimeIdByCommentId(commentId);
  if (animeId && source) {
    let lastTitle = null;
    let lastSeason = null;
    let offset = null;
    let lastSearchContext = null;

    if (clientIp && globals.rememberLastSelect) {
      const lastSearch = getLastSearch(clientIp);
      if (lastSearch && lastSearch.title && lastSearch.season && lastSearch.episode && episodeTitle) {
        if (Date.now() - lastSearch.timestamp < 180000) {
          lastSearchContext = lastSearch;
          const isAutomaticResult = lastSearch.episodeId !== null && lastSearch.episodeId !== undefined &&
            String(lastSearch.episodeId) === String(commentId);
          if (isAutomaticResult) {
            log('info', `[system] [match] Skip preference write for automatically returned episode ${commentId}`);
          } else {
            lastTitle = lastSearch.title;
            lastSeason = lastSearch.season;
            offset = `${lastSearch.episode}:${episodeTitle}`;
            log("info", `[system] [LogVar-API] Calculated episode offset for IP ${clientIp}: Query E${lastSearch.episode}, Selected ${episodeTitle} -> Offset ${offset} (Season ${lastSeason})`);
          }
        }
      }
    }

    log("info", `[system] [LogVar-API] animeTitle：${animeTitle}; lastTitle：${lastTitle}; titleMatches：${titleMatches(animeTitle, lastTitle, null, true)}`);

    const titleOrAliasMatches = titleMatches(animeTitle, lastTitle, null, true) ||
        (Array.isArray(animeAliases) && animeAliases.some(alias => titleMatches(alias, lastTitle, null, true))) ||
        (lastSearchContext?.autoMatchMappingApplied && (
          titleMatches(animeTitle, lastSearchContext.mappingTargetTitle, null, true) ||
          (Array.isArray(animeAliases) && animeAliases.some(alias => titleMatches(alias, lastSearchContext.mappingTargetTitle, null, true)))
        ));

    if (titleOrAliasMatches && lastTitle) {
      if (lastSearchContext?.autoMatchMappingApplied) {
        log("info", `[system] [auto-match-mapping] Saving explicit mapped-result correction for "${lastTitle}" S${lastSeason}`);
        setPreferForTitle(lastTitle, animeId, source, lastSeason, offset);
      } else {
        log("info", `[system] [match] Saving explicit manual preference for "${lastTitle}" S${lastSeason}`);
        setPreferByAnimeId(animeId, source, lastSeason, offset);
      }
    }

    if (globals.localCacheValid && animeId) {
        writeCacheToFile('lastSelectMap', JSON.stringify(Object.fromEntries(globals.lastSelectMap)));
    }
    if (globals.redisValid && animeId) {
        setRedisKey('lastSelectMap', globals.lastSelectMap).catch(e => log("error", "[system] [LogVar-API] Redis set error", e));
    }
    if (globals.localRedisValid && animeId) {
        setLocalRedisKey('lastSelectMap', globals.lastSelectMap);
    }
  }

  // 应用弹幕时间偏移（合并源已在 fetchMergedComments 中按来源分别应用）
  if (animeTitle && episodeTitle && globals.danmuOffsetRules?.length > 0 && !isMergedUrl) {
    let { baseTitle, season, episode } = extractAnimeInfo(animeTitle, episodeTitle);
    season ||= 1;
    episode ||= findIndexById(commentId) + 1;
    const seasonStr = `S${season.toString().padStart(2, '0')}`;
    const episodeStr = `E${episode.toString().padStart(2, '0')}`;
    const offsetRule = resolveOffsetRule(globals.danmuOffsetRules, {
      anime: baseTitle, season: seasonStr, episode: episodeStr, source
    });
    const offset = offsetRule?.offset || 0;
    if (offset !== 0) {
      const videoDuration = offsetRule?.usePercent ? await resolveUrlDuration(url) : 0;
      log("info", `[system] [LogVar-API] Applying danmu offset: ${offset}${offsetRule?.usePercent ? '%' : 's'} for ${baseTitle}/${seasonStr}/${episodeStr}${offsetRule?.usePercent ? `, duration=${videoDuration}s` : ''}`);
      danmus = applyOffset(danmus, offset, {
        usePercent: offsetRule?.usePercent,
        videoDuration
      });
      appliedSingleOffset += offset;
    }
  }

  // 缓存弹幕结果（按原始简繁状态存入缓存，再应用请求级 chConvert）
  if (!segmentFlag) {
    if (danmus && danmus.comments) danmus = danmus.comments;
    if (!Array.isArray(danmus)) danmus = [];
    if (danmus.length > 0) {
        setCommentCache(cacheKey, danmus);
    }
  }

  const finalComments = !segmentFlag ? applyChConvertIfNeeded(danmus, chConvert) : danmus;
  const resolvedDuration = durationPromise ? await durationPromise : null;
  if (resolvedDuration > 0) setCachedUrlDuration(url, resolvedDuration);
  const canonicalPlat = epMeta?.platform || normalizeCanonicalPlatform(plat) || inferCanonicalPlatformFromUrl(url) || 'unknown';

  const basePayload = {
    count: Array.isArray(finalComments) ? finalComments.length : 0,
    comments: finalComments,
    ...(jsonMode && !segmentFlag ? {
      sources: [{
        platform: canonicalPlat,
        videoDuration: (resolvedDuration || epMeta?.duration || getCachedUrlDuration(url)) || null,
        count: Array.isArray(finalComments) ? finalComments.length : 0,
        offsetSec: appliedSingleOffset,
        included: true
      }]
    } : {})
  };
  const responseData = buildDanmuResponse(basePayload, resolvedDuration);
  return formatDanmuResponse(responseData, queryFormat);
}

// Extracted function for GET /api/v2/comment?url=xxx or /api/v2/extcomment?url=xxx
export async function getCommentByUrl(videoUrl, queryFormat, segmentFlag, includeDuration = false, commentOptions = {}) {
  const { chConvert = null } = commentOptions || {};
  try {
    // 验证URL参数
    if (!videoUrl || typeof videoUrl !== 'string') {
      log("error", "[system] [LogVar-API] Missing or invalid url parameter");
      return jsonResponse(
        { errorCode: 400, success: false, errorMessage: "Missing or invalid url parameter", count: 0, comments: [] },
        400
      );
    }

    videoUrl = videoUrl.trim();

    // 验证URL格式
    if (!videoUrl.startsWith('http')) {
      log("error", "[system] [LogVar-API] Invalid url format, must start with http or https");
      return jsonResponse(
        { errorCode: 400, success: false, errorMessage: "Invalid url format, must start with http or https", count: 0, comments: [] },
        400
      );
    }

    log("info", `[system] [LogVar-API] Processing comment request for URL: ${videoUrl}`);

    let url = videoUrl;
    const shouldAttachDuration = shouldIncludeVideoDuration(queryFormat, includeDuration);
    const jsonMode = isJsonOutputFormat(queryFormat);
    const canonicalPlat = inferCanonicalPlatformFromUrl(url) || 'other';

    // 检查弹幕缓存
    const cacheKey = resolveCommentCacheKey(url);
    const cachedComments = getCommentCache(cacheKey);
    if (cachedComments !== null) {
      const outputComments = applyChConvertIfNeeded(cachedComments, chConvert);
      const cachedDur = shouldAttachDuration ? await resolveMergedDuration(url) : (getCachedUrlDuration(url) || null);
      const responseData = buildDanmuResponse({
        errorCode: 0,
        success: true,
        errorMessage: "",
        count: outputComments.length,
        comments: outputComments,
        ...(jsonMode ? {
          sources: [{
            platform: canonicalPlat,
            videoDuration: cachedDur || null,
            count: outputComments.length,
            offsetSec: 0,
            included: true
          }]
        } : {})
      }, shouldAttachDuration ? (cachedDur || 0) : null);
      return formatDanmuResponse(responseData, queryFormat);
    }

    log("info", "[system] [LogVar-API] 开始从本地请求弹幕...", url);
    let danmus = [];
    const durationPromise = shouldAttachDuration ? resolveMergedDuration(url) : null;

    // 根据URL域名判断平台并获取弹幕
    if (url.includes('.qq.com')) {
      danmus = await sourceLogContext.run('tencent', () => tencentSource.getComments(url, "qq", segmentFlag));
    } else if (url.includes('.iqiyi.com')) {
      danmus = await sourceLogContext.run('iqiyi', () => iqiyiSource.getComments(url, "qiyi", segmentFlag));
    } else if (url.includes('.mgtv.com')) {
      danmus = await sourceLogContext.run('mango', () => mangoSource.getComments(url, "imgo", segmentFlag));
    } else if (url.includes('.bilibili.com') || url.includes('b23.tv')) {
      if (url.includes('b23.tv')) {
        url = await sourceLogContext.run('bilibili', () => bilibiliSource.resolveB23Link(url));
      }
      danmus = await sourceLogContext.run('bilibili', () => bilibiliSource.getComments(url, "bilibili1", segmentFlag));
    } else if (url.includes('.youku.com')) {
      danmus = await sourceLogContext.run('youku', () => youkuSource.getComments(url, "youku", segmentFlag));
    } else if (url.includes('.miguvideo.com')) {
      danmus = await sourceLogContext.run('migu', () => miguSource.getComments(url, "migu", segmentFlag));
    } else if (url.includes('.sohu.com')) {
      danmus = await sourceLogContext.run('sohu', () => sohuSource.getComments(url, "sohu", segmentFlag));
    } else if (url.includes('.le.com')) {
      danmus = await sourceLogContext.run('leshi', () => leshiSource.getComments(url, "leshi", segmentFlag));
    } else if (url.includes('.douyin.com') || url.includes('.ixigua.com')) {
      danmus = await sourceLogContext.run('xigua', () => xiguaSource.getComments(url, "xigua", segmentFlag));
    } else if (url.includes('.mddcloud.com.cn')) {
      danmus = await sourceLogContext.run('maiduidui', () => maiduiduiSource.getComments(url, "maiduidui", segmentFlag));
    } else if (url.includes('.yfsp.tv')) {
      danmus = await sourceLogContext.run('aiyifan', () => aiyifanSource.getComments(url, "aiyifan", segmentFlag));
    } else if (isHongguoPlayerUrl(url)) {
      danmus = await sourceLogContext.run('hongguo', () => hongguoSource.getComments(url, "hongguo", segmentFlag));
    } else {
      const urlPattern = /^(https?:\/\/)?([\w.-]+)\.([a-z]{2,})(\/.*)?$/i;
      if (urlPattern.test(url)) {
        danmus = await sourceLogContext.run('other', () => otherSource.getComments(url, "other_server", segmentFlag));
      }
    }

    if (!Array.isArray(danmus)) danmus = [];
    log("info", `[system] [LogVar-API] Successfully fetched ${danmus.length} comments from URL`);

    // 缓存弹幕结果
    if (danmus.length > 0) {
      setCommentCache(cacheKey, danmus);
    }

    const finalComments = applyChConvertIfNeeded(danmus, chConvert);
    const resolvedDuration = durationPromise ? await durationPromise : null;
    if (resolvedDuration > 0) setCachedUrlDuration(url, resolvedDuration);

    const responseData = buildDanmuResponse({
      errorCode: 0,
      success: true,
      errorMessage: "",
      count: finalComments.length,
      comments: finalComments,
      ...(jsonMode ? {
        sources: [{
          platform: inferCanonicalPlatformFromUrl(url) || canonicalPlat,
          videoDuration: (resolvedDuration || getCachedUrlDuration(url)) || null,
          count: finalComments.length,
          offsetSec: 0,
          included: true
        }]
      } : {})
    }, resolvedDuration);
    return formatDanmuResponse(responseData, queryFormat);
  } catch (error) {
    // 区分超时（504）与上游错误（502），避免误报 500
    log("error", `[system] [LogVar-API] Failed to process comment by URL request: ${error.message}`);
    const isTimeout = error?.name === 'AbortError' || /timeout|ETIMEDOUT/i.test(String(error?.message || ''));
    const statusCode = isTimeout ? 504 : 502;
    return jsonResponse(
      { errorCode: statusCode, success: false, errorMessage: isTimeout ? "Upstream request timeout" : "Upstream fetch failed", count: 0, comments: [] },
      statusCode
    );
  }
}

// Extracted function for GET /api/v2/segmentcomment
export async function getSegmentComment(segment, queryFormat) {
  try {
    let url = segment.url;
    let platform = segment.type;

    // 验证URL参数
    if (!url || typeof url !== 'string') {
      log("error", "[system] [segmentcomment] Missing or invalid url parameter");
      return jsonResponse(
        { errorCode: 400, success: false, errorMessage: "Missing or invalid url parameter", count: 0, comments: [] },
        400
      );
    }

    url = url.trim();

    log("info", `[system] [segmentcomment] Processing segment comment request for URL: ${url}`);

    // 检查弹幕缓存
    const cacheKey = resolveCommentCacheKey(url);
    const cachedComments = getCommentCache(cacheKey);
    if (cachedComments !== null) {
      const responseData = {
        errorCode: 0,
        success: true,
        errorMessage: "",
        count: cachedComments.length,
        comments: cachedComments
      };
      return formatDanmuResponse(responseData, queryFormat);
    }

    log("info", `[system] [segmentcomment] 开始从本地请求分段弹幕... URL: ${url}`);
    let danmus = [];

    // 根据平台调用相应的分段弹幕获取方法
    if (platform === "qq") {
      danmus = await sourceLogContext.run('tencent', () => tencentSource.getSegmentComments(segment));
    } else if (platform === "qiyi") {
      danmus = await sourceLogContext.run('iqiyi', () => iqiyiSource.getSegmentComments(segment));
    } else if (platform === "imgo") {
      danmus = await sourceLogContext.run('mango', () => mangoSource.getSegmentComments(segment));
    } else if (platform === "bilibili1") {
      danmus = await sourceLogContext.run('bilibili', () => bilibiliSource.getSegmentComments(segment));
    } else if (platform === "youku") {
      danmus = await sourceLogContext.run('youku', () => youkuSource.getSegmentComments(segment));
    } else if (platform === "migu") {
      danmus = await sourceLogContext.run('migu', () => miguSource.getSegmentComments(segment));
    } else if (platform === "sohu") {
      danmus = await sourceLogContext.run('sohu', () => sohuSource.getSegmentComments(segment));
    } else if (platform === "leshi") {
      danmus = await sourceLogContext.run('leshi', () => leshiSource.getSegmentComments(segment));
    } else if (platform === "xigua") {
      danmus = await sourceLogContext.run('xigua', () => xiguaSource.getSegmentComments(segment));
    } else if (platform === "maiduidui") {
      danmus = await sourceLogContext.run('maiduidui', () => maiduiduiSource.getSegmentComments(segment));
    } else if (platform === "aiyifan") {
      danmus = await sourceLogContext.run('aiyifan', () => aiyifanSource.getSegmentComments(segment));
    } else if (platform === "hongguo") {
      danmus = await sourceLogContext.run('hongguo', () => hongguoSource.getSegmentComments(segment));
    } else if (platform === "hanjutv") {
      danmus = await sourceLogContext.run('hanjutv', () => hanjutvSource.getSegmentComments(segment));
    } else if (platform === "bahamut") {
      danmus = await sourceLogContext.run('bahamut', () => bahamutSource.getSegmentComments(segment));
    } else if (platform === "renren") {
      danmus = await sourceLogContext.run('renren', () => renrenSource.getSegmentComments(segment));
    } else if (platform === "dandan") {
      danmus = await sourceLogContext.run('dandan', () => dandanSource.getSegmentComments(segment));
    } else if (platform === "animeko") {
      danmus = await sourceLogContext.run('animeko', () => animekoSource.getSegmentComments(segment));
    } else if (platform === "custom") {
      danmus = await sourceLogContext.run('custom', () => customSource.getSegmentComments(segment));
    } else if (platform === "other_server") {
      danmus = await sourceLogContext.run('other', () => otherSource.getSegmentComments(segment));
    }

    log("info", `[system] [segmentcomment] Successfully fetched ${danmus.length} segment comments from URL`);

    // 缓存弹幕结果
    if (danmus.length > 0) {
      setCommentCache(cacheKey, danmus);
    }

    const responseData = {
      errorCode: 0,
      success: true,
      errorMessage: "",
      count: danmus.length,
      comments: danmus
    };
    return formatDanmuResponse(responseData, queryFormat);
  } catch (error) {
    // 处理异常
    log("error", `[system] [segmentcomment] Failed to process segment comment request: ${error.message}`);
    return jsonResponse(
      { errorCode: 500, success: false, errorMessage: "Internal server error", count: 0, comments: [] },
      500
    );
  }
}
