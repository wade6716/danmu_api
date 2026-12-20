import { simplized } from './zh-util.js';
import { normalizeTitleForMatch as normalizeSpaces, convertChineseNumber, extractAnimeYear } from './common-util.js';

// =====================
// Emby 多候选智能匹配与多维打分引擎
// =====================

// 最低可信匹配阈值：正常精确命中在 900+ 以上，错类型/季冲突通常低于 0
export const MIN_MATCH_CONFIDENCE_SCORE = 250;

const ROMAN_SEASON_MAP = {
  I: 1, II: 2, III: 3, IV: 4, V: 5, VI: 6,
  'Ⅰ': 1, 'Ⅱ': 2, 'Ⅲ': 3, 'Ⅳ': 4, 'Ⅴ': 5, 'Ⅵ': 6
};

// 常见动漫字幕组 / 压制组特征
const ANIME_FANSUB_REGEX = /(?:^|[\s._])(?:\[|\(|【)(?:ANi|LoliHouse|Lilith-Raws|NC-Raws|Baha|B-Global|SweetSub|Sakurato|Snow-Raws|Skymoon-Raws|MingY|XKsub|DMG|BeanSub|澄空学园|漫猫字幕社|喵萌奶茶屋|霜庭云花|幻樱字幕组|动漫国|桜都字幕组|绿茶字幕组|轻之国度|星空字幕组|极影字幕社)(?:\]|\)|】)/i;

// 衍生/非正片关键词
const DERIVATIVE_REGEX = /(?:剧场版|劇場版|电影|the\s*movie|movie|film|ova|oad|特别篇|番外|总集篇|精编版?|解说|动态漫画|有声漫|花絮|预告|前篇|后篇|sp\d*)/i;

// 标题前缀杂音标签（用于剥离后再比对标题）
const CANDIDATE_META_SUFFIX_REGEX = /\s*from\s+.+$/i;

/**
 * 将时长归一化为秒（大于 6 小时按毫秒折算）
 * @param {number|string} rawValue - 原始时长
 * @returns {number} 秒数，无效时返回 0
 */
export function normalizeDurationSeconds(rawValue) {
  const duration = Number(rawValue || 0);
  if (!Number.isFinite(duration) || duration <= 0) return 0;
  return duration > 6 * 60 * 60 ? duration / 1000 : duration;
}

/**
 * 识别候选动漫条目的标准化媒体类型与衍生标记
 * @param {Object} anime - 候选动漫对象
 * @returns {{ category: string, isDerivative: boolean, isAnimation: boolean }}
 */
export function classifyCandidateMediaType(anime) {
  if (!anime || typeof anime !== 'object') {
    return { category: 'unknown', isDerivative: false, isAnimation: false };
  }

  const titleRaw = String(anime.animeTitle || '');
  // 提取标题中的【...】标签（去除末尾的 from xxx）
  const tagMatches = [...titleRaw.matchAll(/【([^】]+)】/g)].map(m => m[1]);
  const typeSignals = [
    anime.type,
    anime.typeDescription,
    ...tagMatches
  ].filter(Boolean).join(' ').toLowerCase();

  // 清洗后的纯标题本体用于识别衍生条目
  const cleanTitleBody = titleRaw
    .replace(CANDIDATE_META_SUFFIX_REGEX, '')
    .replace(/【[^】]+】/g, '')
    .replace(/[（(]\d{4}[)）]/g, '')
    .trim();

  const source = String(anime.source || '').toLowerCase();
  const isDerivative = DERIVATIVE_REGEX.test(cleanTitleBody) || /(ova|oad|特别篇|番外|总集篇|精编|动态漫)/.test(typeSignals);

  if (/(ova|oad)/.test(typeSignals) || /\b(?:ova|oad)\b/i.test(cleanTitleBody)) {
    return { category: 'ova', isDerivative: true, isAnimation: true };
  }
  if (/(电影|剧场|movie|film)/.test(typeSignals) || /(?:剧场版|劇場版|the\s*movie)/i.test(cleanTitleBody)) {
    return { category: 'movie', isDerivative, isAnimation: /(动画|动漫|日番|国漫|anime|animation)/.test(typeSignals) };
  }
  if (/(短剧|short)/.test(typeSignals) || source === 'hongguo') {
    return { category: 'short_drama', isDerivative, isAnimation: false };
  }
  if (/(纪录|documentary)/.test(typeSignals)) {
    return { category: 'documentary', isDerivative, isAnimation: false };
  }
  if (/(综艺|真人秀|variety)/.test(typeSignals)) {
    return { category: 'variety', isDerivative, isAnimation: false };
  }
  if (/(日番|番剧|国漫|动漫|动画|tv动画|web动画|anime|animation|bangumi)/.test(typeSignals) || source === 'bahamut' || source === 'animeko') {
    return { category: 'anime', isDerivative, isAnimation: true };
  }
  if (/(电视剧|国产剧|日韩剧|欧美剧|美剧|韩剧|日剧|港剧|台剧|连续剧|真人|tvseries|series|drama|tv)/.test(typeSignals)) {
    return { category: 'series', isDerivative, isAnimation: false };
  }

  return { category: 'unknown', isDerivative, isAnimation: false };
}

/**
 * 规范化请求体中的媒体类型字符串
 * @param {string} rawType - 媒体类型字符串
 * @returns {string|null} 标准类别
 */
function normalizeHintMediaType(rawType) {
  const text = String(rawType || '').trim().toLowerCase();
  if (!text) return null;
  if (/(ova|oad)/.test(text)) return 'ova';
  if (/(电影|剧场|movie|film)/.test(text)) return 'movie';
  if (/(短剧|short)/.test(text)) return 'short_drama';
  if (/(纪录|documentary)/.test(text)) return 'documentary';
  if (/(综艺|真人秀|variety)/.test(text)) return 'variety';
  if (/(动漫|番剧|国漫|日番|动画|anime|animation|bangumi)/.test(text)) return 'anime';
  if (text === 'episode' || text === 'ep') return 'episodic';
  if (/(电视剧|国产剧|美剧|韩剧|日剧|剧集|连续剧|series|drama|tv)/.test(text)) return 'series';
  return null;
}

/**
 * 规范化外部数据源 ID 映射（兼容大小写键名如 Tmdb / tmdb / IMDb / imdb）
 * @param {Object|null|undefined} rawIds
 * @returns {Object}
 */
function normalizeProviderIds(rawIds) {
  if (!rawIds || typeof rawIds !== 'object') return {};
  const result = {};
  const mapKey = (k) => String(k || '').trim().toLowerCase();
  for (const [k, v] of Object.entries(rawIds)) {
    if (v === null || v === undefined) continue;
    const strVal = String(v).trim();
    if (!strVal) continue;
    const nk = mapKey(k);
    if (nk === 'tmdb' || nk === 'tmdbid') result.tmdb = strVal;
    else if (nk === 'imdb' || nk === 'imdbid') result.imdb = strVal;
    else if (nk === 'tvdb' || nk === 'tvdbid') result.tvdb = strVal;
    else if (nk === 'douban' || nk === 'doubanid') result.douban = strVal;
    else if (nk === 'bangumi' || nk === 'bgmid' || nk === 'bangumiid') result.bangumi = strVal;
  }
  return result;
}

/**
 * 从 Emby 文件名/路径及请求体参数中提取多维度上下文信号
 * @param {Object} body - POST /api/v2/match 请求体
 * @param {string} rawFileName - 原始 fileName
 * @param {string} cleanFileName - 去除 @platform 后的文件名
 * @param {Object} parsed - extractTitleSeasonEpisode 解析结果
 * @returns {Object} 上下文对象
 */
export function parseMatchContext(body, rawFileName, cleanFileName, parsed) {
  const rawText = String(rawFileName || '');
  const cleanText = String(cleanFileName || '');
  const segments = rawText.split(/[\\/]+/).map(s => s.trim()).filter(Boolean);
  const dirSegments = segments.length > 1 ? segments.slice(0, -1) : [];
  const fileSegment = segments.length > 0 ? segments[segments.length - 1] : cleanText;

  let mediaHint = null;
  let mediaHintStrength = 'none'; // 'strong' | 'medium' | 'none'
  let pathSeason = null;
  let pathYear = null;

  // 1. 从请求体显式扩展字段获取类型与季元数据（标准客户端不传时为 null）
  const explicitMediaType = normalizeHintMediaType(body?.mediaType);
  if (explicitMediaType) {
    mediaHint = explicitMediaType;
    mediaHintStrength = 'strong';
  }

  // 2. 从目录路径识别类型、系列年份、季号
  for (const dir of dirSegments) {
    if (!mediaHint) {
      if (/(动漫|番剧|国漫|日番|动画|anime|animation|bangumi)/i.test(dir)) {
        mediaHint = 'anime';
        mediaHintStrength = 'strong';
      } else if (/(电视剧|国产剧|美剧|韩剧|日剧|剧集|tv\s*shows?|series|drama)/i.test(dir)) {
        mediaHint = 'series';
        mediaHintStrength = 'strong';
      } else if (/(电影|剧场版|movies?|films?)/i.test(dir)) {
        mediaHint = 'movie';
        mediaHintStrength = 'strong';
      } else if (/(综艺|variety)/i.test(dir)) {
        mediaHint = 'variety';
        mediaHintStrength = 'strong';
      } else if (/(纪录片|documentary)/i.test(dir)) {
        mediaHint = 'documentary';
        mediaHintStrength = 'strong';
      }
    }

    const dirSeasonMatch = dir.match(/(?:^|\s)(?:Season\s*(\d+)|S(\d+)|第\s*([0-9一二三四五六七八九十]+)\s*季)(?:\s|$)/i);
    if (dirSeasonMatch && pathSeason === null) {
      const sVal = dirSeasonMatch[1] || dirSeasonMatch[2] || dirSeasonMatch[3];
      pathSeason = convertChineseNumber(sVal);
    }

    const dirYearMatch = dir.match(/[（(\[]((?:19|20)\d{2})[)）\]]/);
    if (dirYearMatch && pathYear === null) {
      pathYear = parseInt(dirYearMatch[1], 10);
    }
  }

  // 3. 从文件名标签和字幕组特征识别类型
  if (!mediaHint) {
    const tagMatch = fileSegment.match(/(?:【([^】]+)】|\[([^\]]+)\])/g);
    if (tagMatch) {
      for (const tag of tagMatch) {
        const inner = tag.slice(1, -1);
        const norm = normalizeHintMediaType(inner);
        if (norm) {
          mediaHint = norm;
          mediaHintStrength = 'strong';
          break;
        }
      }
    }
  }

  if (!mediaHint && ANIME_FANSUB_REGEX.test(fileSegment)) {
    mediaHint = 'anime';
    mediaHintStrength = 'strong';
  }

  if (!mediaHint && /\b(?:ova|oad)\b|剧场版|劇場版/i.test(fileSegment)) {
    mediaHint = /\b(?:ova|oad)\b/i.test(fileSegment) ? 'ova' : 'movie';
    mediaHintStrength = 'medium';
  }

  // 4. 基于 videoDuration 推导时长类型线索
  const videoDuration = normalizeDurationSeconds(body?.videoDuration);
  const explicitSeason = body?.season !== null && body?.season !== undefined && body?.season !== '' && Number.isInteger(Number(body.season))
    ? Number(body.season)
    : null;
  const explicitEpisode = body?.episode !== null && body?.episode !== undefined && body?.episode !== '' && Number.isInteger(Number(body.episode))
    ? Number(body.episode)
    : null;
  const episodeEnd = body?.episodeEnd !== null && body?.episodeEnd !== undefined && body?.episodeEnd !== '' && Number.isInteger(Number(body.episodeEnd))
    ? Number(body.episodeEnd)
    : null;
  const effectiveSeason = explicitSeason !== null ? explicitSeason : (parsed?.season ?? null);
  const effectiveEpisode = explicitEpisode !== null ? explicitEpisode : (parsed?.episode ?? null);

  let durationHint = null;
  const isEpisodeMode = explicitMediaType === 'movie'
    ? false
    : (effectiveSeason !== null && effectiveEpisode !== null) || explicitMediaType === 'episodic';
  if (videoDuration > 0) {
    if (isEpisodeMode) {
      if (videoDuration <= 600) {
        durationHint = 'short_drama';
      } else if (videoDuration >= 720 && videoDuration <= 1920) {
        // 12 ~ 32 分钟：典型动漫单集时长
        durationHint = 'anime';
      } else if (videoDuration >= 2100 && videoDuration <= 4500) {
        // 35 ~ 75 分钟：典型真人剧/美剧/国产剧单集时长
        durationHint = 'series';
      }
    } else if (videoDuration >= 3600) {
      // 无 S/E 标识且超过 60 分钟：典型电影时长
      durationHint = 'movie';
    }
  }

  const explicitTitle = typeof body?.title === 'string' && body.title.trim() ? body.title.trim() : null;
  const originalTitle = typeof body?.originalTitle === 'string' && body.originalTitle.trim() ? body.originalTitle.trim() : null;
  const explicitYear = Number.isInteger(Number(body?.year)) && Number(body?.year) >= 1900 ? Number(body.year) : null;
  const explicitSeasonYear = Number.isInteger(Number(body?.seasonYear)) && Number(body?.seasonYear) >= 1900 ? Number(body.seasonYear) : null;
  const explicitEpisodeCount = Number.isInteger(Number(body?.episodeCount)) && Number(body?.episodeCount) > 0 ? Number(body.episodeCount) : null;
  const explicitSeasonName = typeof body?.seasonName === 'string' && body.seasonName.trim() ? body.seasonName.trim() : null;
  const providerIds = normalizeProviderIds(body?.providerIds);
  const explicitPreferredPlatform = typeof body?.preferredPlatform === 'string' && body.preferredPlatform.trim()
    ? body.preferredPlatform.trim()
    : null;
  const strictPlatform = body?.strictPlatform === true || body?.strictPlatform === 'true';
  const rawMaxMatches = Number(body?.maxMatches);
  const maxMatches = Number.isInteger(rawMaxMatches) && rawMaxMatches >= 1 ? Math.min(10, rawMaxMatches) : null;
  const rawTimeoutMs = Number(body?.timeoutMs);
  const timeoutMs = Number.isFinite(rawTimeoutMs) && rawTimeoutMs >= 1000 ? Math.min(15000, Math.round(rawTimeoutMs)) : null;

  return {
    rawFileName: rawText,
    explicitTitle,
    originalTitle,
    explicitSeason,
    explicitEpisode,
    episodeEnd,
    videoDuration,
    mediaHint,
    mediaHintStrength,
    explicitMediaType,
    durationHint,
    pathSeason,
    pathYear,
    explicitYear,
    explicitSeasonYear,
    explicitSeasonName,
    explicitEpisodeCount,
    providerIds,
    explicitPreferredPlatform,
    strictPlatform,
    maxMatches,
    timeoutMs
  };
}

/**
 * 清洗标题用于匹配分析：移除来源后缀、类型标记、括号年份及方括号杂音，繁转简并小写
 * @param {string} rawTitle - 原始标题
 * @returns {string} 清洗后标题
 */
function stripTitleForAnalysis(rawTitle) {
  return simplized(String(rawTitle || ''))
    .replace(CANDIDATE_META_SUFFIX_REGEX, '')
    .replace(/【[^】]+】/g, '')
    .replace(/[（(]\s*(?:19|20)\d{2}\s*[)）]/g, '')
    .replace(/[（(]\s*n\/a\s*[)）]/gi, '')
    .replace(/\[[^\]]*(?:版|配|语|字幕|无修|未删减|完整|高清|超清)\]/gi, '')
    .replace(/[（(][^）)]*(?:版|配|语|字幕|无修|未删减|完整|高清|超清)[)）]/gi, '')
    .trim();
}

/**
 * 从季名中剥离通用季号前缀，提取副标题核心词（如 "第2季 游郭篇" -> "游郭篇"）
 * @param {string} seasonName - TMDB 或扩展字段提供的季名
 * @returns {string} 归一化后的核心副标题
 */
function extractSeasonSubtitleCore(seasonName) {
  if (!seasonName) return '';
  const stripped = simplized(String(seasonName))
    .replace(/第\s*[0-9一二三四五六七八九十百]+\s*[季期部]/g, '')
    .replace(/\b(?:season|s|part)\s*\d+\b/gi, '')
    .trim();
  const norm = normalizeSpaces(stripped).toLowerCase();
  // 太短（如单字）或纯通用词不作为副标题特征
  if (norm.length < 2 || /^(?:第.+季|season\d+|s\d+|正片|全集)$/i.test(norm)) {
    return '';
  }
  return norm;
}

/**
 * 从紧跟在查询标题后的后缀文本中提取明确的季号（防止“三年之约”等误判）
 * @param {string} afterTitle - 剥离主标题后的后缀（已保留基础语义，未经 normalizeSpaces 抹掉分隔符）
 * @param {string} normAfterTitle - 经过 normalizeSpaces 并转小写的后缀
 * @returns {number|null} 季号或 null
 */
function extractSeasonFromAfterTitle(afterTitle, normAfterTitle) {
  if (!normAfterTitle) return null;

  // 1. 显式中文季：第X季/期/部（或 "X季/期/部"，排除“部分”）
  const cnSeason = afterTitle.match(/第?\s*([0-9一二三四五六七八九十百壹贰叁肆伍陆柒捌玖拾]+)\s*[季期部](?!分)/);
  if (cnSeason) {
    return convertChineseNumber(cnSeason[1]);
  }

  // 2. 显式英文季：Season X / S X / Part X
  const enSeason = afterTitle.match(/(?:season|part)\s*(\d+)/i) || afterTitle.match(/(?:^|[\s:：\-_])s\s*(\d+)(?=$|[\s:：\-_])/i);
  if (enSeason) {
    return parseInt(enSeason[1], 10);
  }

  // 3. 罗马数字季：单独或位于后缀头部/尾部（兼容 ASCII 与 Unicode 罗马数字）
  const romanMatch = afterTitle.trim().match(/^(?:VI|IV|III|II|I|V|Ⅵ|Ⅳ|Ⅲ|Ⅱ|Ⅰ|Ⅴ)(?=$|[\s:：\-_（(])|\b(VI|IV|III|II|V)\b$/i);
  if (romanMatch) {
    const token = (romanMatch[0] || romanMatch[1] || '').trim().toUpperCase();
    if (ROMAN_SEASON_MAP[token] !== undefined) {
      return ROMAN_SEASON_MAP[token];
    }
  }

  // 4. 后缀整体就是纯 1~2 位数字（如 "庆余年 2" 或 "Overlord 4"，排除 "0"/"00"）
  if (/^\d{1,2}$/.test(normAfterTitle)) {
    const n = parseInt(normAfterTitle, 10);
    return n > 0 ? n : null;
  }

  // 5. 后缀整体就是纯中文数字（如 "庆余年二"，而 "之三年之约" 因含非数字字符不会误命中）
  if (/^[一二三四五六七八九十壹贰叁肆伍陆柒捌玖拾]+$/.test(normAfterTitle)) {
    const n = convertChineseNumber(normAfterTitle);
    return n > 0 ? n : null;
  }

  return null;
}

/**
 * 综合分析候选标题与查询标题/季度的匹配关系
 * 兼容并替代原有脆弱的 matchSeason 正则提取
 * @param {string} rawAnimeTitle - 候选标题或别名
 * @param {string} queryTitle - 查询标题
 * @param {number|null} targetSeason - 目标季度
 * @param {Object} options - 可选参数 { seasonName }
 * @returns {Object} 分析结果
 */
export function analyzeTitleSeason(rawAnimeTitle, queryTitle, targetSeason = null, options = {}) {
  const cleanCandidateRaw = stripTitleForAnalysis(rawAnimeTitle);
  const cleanQueryRaw = stripTitleForAnalysis(queryTitle);

  const normCandidate = normalizeSpaces(cleanCandidateRaw).toLowerCase();
  const normQuery = normalizeSpaces(cleanQueryRaw).toLowerCase();

  if (!normCandidate || !normQuery) {
    return {
      titleMatchKind: 'none',
      detectedSeason: null,
      seasonMatchKind: 'none',
      seasonMatched: false,
      isDerivativeMatch: false,
      afterTitle: ''
    };
  }

  let titleMatchKind = 'none';
  let rawAfter = '';
  let normAfter = '';

  if (normCandidate === normQuery) {
    titleMatchKind = 'exact_base';
  } else if (normCandidate.startsWith(normQuery)) {
    titleMatchKind = 'prefix';
    normAfter = normCandidate.slice(normQuery.length);
    // 在原始清洗串上尝试截取后缀以保留分隔符信息供罗马数字/S2 判断
    const trimmedRaw = cleanCandidateRaw.trim();
    const queryCharsLen = cleanQueryRaw.trim().length;
    if (trimmedRaw.toLowerCase().startsWith(cleanQueryRaw.trim().toLowerCase())) {
      rawAfter = trimmedRaw.slice(queryCharsLen).trim();
    } else {
      rawAfter = normAfter;
    }
  } else if (normCandidate.includes(normQuery)) {
    titleMatchKind = 'contains';
    const idx = normCandidate.indexOf(normQuery);
    normAfter = normCandidate.slice(idx + normQuery.length);
    rawAfter = normAfter;
  }

  if (titleMatchKind === 'none') {
    return {
      titleMatchKind: 'none',
      detectedSeason: null,
      seasonMatchKind: 'none',
      seasonMatched: false,
      isDerivativeMatch: false,
      afterTitle: ''
    };
  }

  // 检测后缀中的衍生/非正片关键词（若查询词本身已包含该衍生词，则不判为衍生干扰）
  const queryHasDerivative = DERIVATIVE_REGEX.test(cleanQueryRaw);
  const afterHasDerivative = !queryHasDerivative && DERIVATIVE_REGEX.test(rawAfter || normAfter);

  const detectedSeason = extractSeasonFromAfterTitle(rawAfter || normAfter, normAfter);

  // 若是 prefix 且刚好在去掉季号后完全等于 queryTitle，也视作 exact_base
  if (titleMatchKind === 'prefix' && detectedSeason !== null) {
    const strippedSeason = normalizeSpaces(
      (rawAfter || normAfter)
        .replace(/第?\s*[0-9一二三四五六七八九十百壹贰叁肆伍陆柒捌玖拾]+\s*[季期部](?!分)/g, '')
        .replace(/(?:season|part|s)\s*\d+/gi, '')
        .replace(/^(?:VI|IV|III|II|I|V|Ⅵ|Ⅳ|Ⅲ|Ⅱ|Ⅰ|Ⅴ)$/i, '')
        .replace(/^[0-9一二三四五六七八九十壹贰叁肆伍陆柒捌玖拾]+$/, '')
    ).toLowerCase();
    if (strippedSeason === '') {
      titleMatchKind = 'exact_base';
    }
  }

  if (targetSeason === null || targetSeason === undefined) {
    return {
      titleMatchKind,
      detectedSeason,
      seasonMatchKind: 'none',
      seasonMatched: !afterHasDerivative,
      isDerivativeMatch: afterHasDerivative,
      afterTitle: normAfter
    };
  }

  // 衍生条目（如 "特别篇2"、"剧场版1"）不能冒充正片季号
  if (afterHasDerivative) {
    return {
      titleMatchKind,
      detectedSeason,
      seasonMatchKind: 'derivative',
      seasonMatched: false,
      isDerivativeMatch: true,
      afterTitle: normAfter
    };
  }

  // 仅允许 exact_base / prefix 进行标准季匹配；contains（如 "新庆余年2"）不直接视为标准季命中
  const canMatchSeason = titleMatchKind === 'exact_base' || titleMatchKind === 'prefix';

  if (canMatchSeason) {
    if (detectedSeason !== null) {
      if (detectedSeason === targetSeason) {
        return {
          titleMatchKind,
          detectedSeason,
          seasonMatchKind: 'explicit',
          seasonMatched: true,
          isDerivativeMatch: false,
          afterTitle: normAfter
        };
      }
      return {
        titleMatchKind,
        detectedSeason,
        seasonMatchKind: 'conflict',
        seasonMatched: false,
        isDerivativeMatch: false,
        afterTitle: normAfter
      };
    }

    // 检查 TMDB 季副标题（如 "游郭篇"）
    const subtitleCore = extractSeasonSubtitleCore(options?.seasonName);
    if (subtitleCore && normAfter && normAfter.includes(subtitleCore)) {
      return {
        titleMatchKind,
        detectedSeason: targetSeason,
        seasonMatchKind: 'subtitle',
        seasonMatched: true,
        isDerivativeMatch: false,
        afterTitle: normAfter
      };
    }

    if (targetSeason === 1 && normAfter === '') {
      return {
        titleMatchKind,
        detectedSeason: 1,
        seasonMatchKind: 's1_implicit',
        seasonMatched: true,
        isDerivativeMatch: false,
        afterTitle: normAfter
      };
    }
  }

  return {
    titleMatchKind,
    detectedSeason,
    seasonMatchKind: detectedSeason !== null && detectedSeason !== targetSeason ? 'conflict' : 'unmarked',
    seasonMatched: false,
    isDerivativeMatch: false,
    afterTitle: normAfter
  };
}

/**
 * 计算候选在多维度下的综合匹配得分
 * @param {Object} candidate - 候选评估对象
 * @param {Object} context - 匹配上下文
 * @returns {{ totalScore: number, breakdown: Object, eligible: boolean }}
 */
export function scoreAnimeCandidate(candidate, context) {
  const {
    anime,
    matchedEpisode = null,
    episodeMatchKind = null, // 'exact_title' | 'episode_number' | 'array_index' | null
    platformRankIndex = -1,  // 在 dynamicPlatformOrder 中的顺位索引，未命中为 -1
    platformMatchScore = 0,
    totalValidEpisodes = 0,
    isExactSeasonPrefer = false,
    isDefaultPrefer = false,
    sourceOrderIndex = 0,
    episodeDuration = null,
    cachedCommentCount = null
  } = candidate;

  const {
    queryTitle,
    queryAliases = [],
    season = null,
    episode = null,
    year = null,
    isMovieMode = false,
    matchContext = {},
    tmdbMeta = null,
    dynamicPlatformOrder = [null]
  } = context;

  const breakdown = {
    prefer: 0,
    title: 0,
    season: 0,
    mediaType: 0,
    duration: 0,
    year: 0,
    episode: 0,
    platform: 0
  };

  if (!anime || !matchedEpisode) {
    return { totalScore: -9999, breakdown, eligible: false };
  }

  // 1. 显式手动偏好（同季或电影模式保留最高优先级；default 回退不再压倒季匹配）
  if (isExactSeasonPrefer || (isMovieMode && isDefaultPrefer)) {
    breakdown.prefer = 50000;
  } else if (isDefaultPrefer) {
    breakdown.prefer = 80;
  }

  // 2. 在主标题与别名中寻找最优的标题+季分析结果（同时支持查询主标题及外部 ID / originalTitle 扩展别名）
  const tmdbSeasonInfo = tmdbMeta?.seasons?.find(s => s.seasonNumber === season) || null;
  const effectiveSeasonName = matchContext.explicitSeasonName || tmdbSeasonInfo?.name || null;

  const candidateTitles = [anime.animeTitle, ...(Array.isArray(anime.aliases) ? anime.aliases : [])].filter(Boolean);
  const effectiveQueries = [...new Set([
    queryTitle,
    matchContext.originalTitle,
    ...(Array.isArray(queryAliases) ? queryAliases : [])
  ].filter(Boolean))];

  let bestAnalysis = null;
  let bestIsPrimary = false;
  let bestQueryIsPrimary = true;
  let bestTitleRank = -1;

  for (let qIdx = 0; qIdx < effectiveQueries.length; qIdx++) {
    const qTitle = effectiveQueries[qIdx];
    const queryPenalty = qIdx === 0 ? 0 : 30;
    for (let i = 0; i < candidateTitles.length; i++) {
      const analysis = analyzeTitleSeason(candidateTitles[i], qTitle, isMovieMode ? null : season, {
        seasonName: effectiveSeasonName
      });
      if (analysis.titleMatchKind === 'none') continue;

      // 计算单条标题的相对质量用于选出最佳代表标题（主标题与别名区分）
      const basePoints =
        analysis.titleMatchKind === 'exact_base' ? (i === 0 ? 500 : 420) :
        analysis.titleMatchKind === 'prefix' ? 350 : 150;
      const seasonBonus =
        analysis.seasonMatchKind === 'explicit' ? 500 :
        analysis.seasonMatchKind === 'subtitle' ? 450 :
        analysis.seasonMatchKind === 's1_implicit' ? 420 :
        analysis.seasonMatchKind === 'unmarked' ? -120 :
        analysis.seasonMatchKind === 'derivative' ? -600 :
        analysis.seasonMatchKind === 'conflict' ? -800 : 0;
      const rank = basePoints + seasonBonus - queryPenalty;

      if (rank > bestTitleRank) {
        bestTitleRank = rank;
        bestAnalysis = analysis;
        bestIsPrimary = i === 0;
        bestQueryIsPrimary = qIdx === 0;
      }
    }
  }

  if (!bestAnalysis) {
    return { totalScore: -9999, breakdown, eligible: false };
  }

  // 电影/无季集精确标题保护：避免 "某电影2" 续作被当作 "某电影" 命中
  if (isMovieMode && episode === null) {
    if (bestAnalysis.titleMatchKind !== 'exact_base' || (bestAnalysis.detectedSeason !== null && bestAnalysis.afterTitle !== '')) {
      return { totalScore: -9999, breakdown, eligible: false };
    }
  }

  // 标题基础分
  if (bestAnalysis.titleMatchKind === 'exact_base') {
    breakdown.title = (bestIsPrimary && bestQueryIsPrimary) ? 500 : 420;
  } else if (bestAnalysis.titleMatchKind === 'prefix') {
    breakdown.title = bestQueryIsPrimary ? 350 : 320;
  } else {
    breakdown.title = 150;
  }

  // 衍生条目惩罚（当用户本身没有搜“剧场版/特别篇/番外/OVA”等词时）
  const mediaInfo = classifyCandidateMediaType(anime);
  const queryHasDerivative = DERIVATIVE_REGEX.test(String(queryTitle || ''));
  if (!queryHasDerivative && (bestAnalysis.isDerivativeMatch || mediaInfo.isDerivative)) {
    breakdown.title -= 600;
  }

  // 3. 季匹配分（剧集模式）
  if (!isMovieMode && season !== null) {
    switch (bestAnalysis.seasonMatchKind) {
      case 'explicit':
        breakdown.season = 500;
        break;
      case 'subtitle':
        breakdown.season = 450;
        break;
      case 's1_implicit':
        breakdown.season = 420;
        break;
      case 'unmarked':
        // S2+ 遇无季号候选（可能是年番合集，也可能是 S1），微扣分让真正的 S2 胜出
        breakdown.season = season > 1 ? -120 : 200;
        break;
      case 'derivative':
        breakdown.season = -600;
        break;
      case 'conflict':
        breakdown.season = -800;
        break;
      default:
        breakdown.season = -150;
    }
  }

  // 4. 媒体类型结构与强媒体提示评分
  const candCat = mediaInfo.category;
  const isConfirmedMovie =
    matchContext.explicitMediaType === 'movie' ||
    matchContext.mediaHint === 'movie' ||
    matchContext.durationHint === 'movie';
  if (!isMovieMode && episode !== null) {
    // 剧集模式强烈排斥电影与 OVA
    if (candCat === 'movie' || candCat === 'ova') {
      breakdown.mediaType -= 900;
    }
  } else if (isMovieMode) {
    if (candCat === 'movie') {
      breakdown.mediaType += isConfirmedMovie ? 350 : 150;
    } else if (isConfirmedMovie && (candCat === 'series' || candCat === 'variety' || candCat === 'short_drama')) {
      breakdown.mediaType -= 700;
    }
  }

  // 结合路径/字幕组/请求字段的媒体提示，以及 TMDB isAnimation 辅助提示
  let effectiveMediaHint = matchContext.mediaHint || null;
  let effectiveHintStrength = matchContext.mediaHintStrength || 'none';
  if ((!effectiveMediaHint || effectiveMediaHint === 'episodic') && tmdbMeta && typeof tmdbMeta.isAnimation === 'boolean') {
    effectiveMediaHint = tmdbMeta.isAnimation ? 'anime' : 'series';
    effectiveHintStrength = 'medium';
  }

  if (effectiveMediaHint && candCat !== 'unknown') {
    const hintWeight = effectiveHintStrength === 'strong' ? 450 : 220;
    if (effectiveMediaHint === 'episodic') {
      if (candCat === 'movie' || candCat === 'ova') {
        breakdown.mediaType -= 450;
      } else {
        breakdown.mediaType += 150;
      }
    } else if (candCat === effectiveMediaHint) {
      breakdown.mediaType += hintWeight;
    } else if (
      (effectiveMediaHint === 'anime' && (candCat === 'series' || candCat === 'variety' || candCat === 'short_drama')) ||
      (effectiveMediaHint === 'series' && (candCat === 'anime' || candCat === 'ova')) ||
      (effectiveMediaHint === 'movie' && candCat !== 'movie')
    ) {
      breakdown.mediaType -= hintWeight;
    }
  }

  // 5. 视频时长线索分（粗粒度类型推导 + 分集级精确时长比对）
  if (matchContext.durationHint && candCat !== 'unknown') {
    const dHint = matchContext.durationHint;
    if (candCat === dHint) {
      breakdown.duration += 280;
    } else if (
      (dHint === 'anime' && candCat === 'series') ||
      (dHint === 'series' && candCat === 'anime') ||
      (dHint === 'short_drama' && (candCat === 'series' || candCat === 'movie'))
    ) {
      breakdown.duration -= 220;
    }
  }

  // 分集级精确时长匹配：直接按客户端片长重排候选（区分删减/未删减版、预告片与错集）
  const candEpDuration = normalizeDurationSeconds(
    episodeDuration ?? matchedEpisode?.videoDuration ?? matchedEpisode?.duration
  );
  if (matchContext.videoDuration > 0 && candEpDuration > 0) {
    const durDiff = Math.abs(candEpDuration - matchContext.videoDuration);
    const durRatio = durDiff / matchContext.videoDuration;
    const maxTolerance = Math.max(90, Math.min(300, matchContext.videoDuration * 0.15));
    if (durRatio <= 0.05 || durDiff <= 45) {
      breakdown.duration += 260;
    } else if (durRatio <= 0.12 || durDiff <= 90) {
      breakdown.duration += 120;
    } else if (durDiff > maxTolerance) {
      breakdown.duration -= 320;
    }
  }

  // 6. 季感知年份分（彻底修复 Emby S02 携带 S01 年份导致的漏匹配）
  const animeYear = extractAnimeYear(anime);
  const queryYear = year || matchContext.explicitYear || matchContext.pathYear || null;

  if (animeYear) {
    if (isMovieMode || season === null || season === 1) {
      if (queryYear) {
        const diff = Math.abs(animeYear - queryYear);
        if (diff === 0) {
          breakdown.year = 400;
        } else if (!isExactSeasonPrefer) {
          // 电影或第 1 季在双方均显式携带年份时严格校验年份一致，防止异年翻拍误匹配
          return { totalScore: -9999, breakdown, eligible: false };
        } else {
          breakdown.year = -350;
        }
      }
    } else {
      // S2+ 续季：优先使用 TMDB 该季的真实播出年或扩展字段 seasonYear
      const targetSeasonYear = matchContext.explicitSeasonYear || tmdbSeasonInfo?.airYear || null;
      if (targetSeasonYear) {
        const diff = Math.abs(animeYear - targetSeasonYear);
        if (diff === 0) breakdown.year = 400;
        else if (diff === 1) breakdown.year = 150;
        else breakdown.year = -250;
      } else if (queryYear) {
        // Emby 通常传入第 1 季首播年：允许续季在首播年及之后的合理跨度内
        const upperBound = queryYear + Math.max(4, (season - 1) * 5 + 4);
        if (animeYear >= queryYear && animeYear <= upperBound) {
          breakdown.year = animeYear > queryYear ? 150 : 100;
        } else if (animeYear === queryYear - 1) {
          breakdown.year = 0;
        } else {
          breakdown.year = -300;
        }
      }
    }
  }

  // 7. 集号匹配精度与正片集数结构分
  if (!isMovieMode && episode !== null) {
    if (episodeMatchKind === 'exact_title') breakdown.episode += 300;
    else if (episodeMatchKind === 'episode_number') breakdown.episode += 180;
    else if (episodeMatchKind === 'array_index') breakdown.episode += 40;

    // 剧集模式下，多集正片（>= 2 集）明显优于单集伪条目/电影片段；本地单集上传按精确集号保留同等优先级
    if (totalValidEpisodes >= 2 || (anime.source === 'local' && episodeMatchKind === 'exact_title')) {
      breakdown.episode += 120;
    }

    // 与 TMDB 或扩展字段提供的当季集数接近时加分
    const expectedEpCount = matchContext.explicitEpisodeCount || tmdbSeasonInfo?.episodeCount || 0;
    if (expectedEpCount > 0 && totalValidEpisodes > 0) {
      const epDiff = Math.abs(totalValidEpisodes - expectedEpCount);
      if (epDiff <= 2) breakdown.episode += 150;
      else if (totalValidEpisodes > expectedEpCount * 2.5 && bestAnalysis.seasonMatchKind === 'unmarked') {
        // 疑似全季大合集且无季号标识
        breakdown.episode -= 40;
      }
    }
  }

  // 已知内存缓存为 0 弹幕的候选降权，促使自动降级到其他有弹幕的平台
  if (cachedCommentCount === 0) {
    breakdown.episode -= 250;
  } else if (typeof cachedCommentCount === 'number' && cachedCommentCount >= 50) {
    breakdown.episode += 30;
  }

  // 8. 平台优先级与 SOURCE_ORDER 顺序微调
  const hasExplicitPlatformOrder = Array.isArray(dynamicPlatformOrder) && dynamicPlatformOrder.some(p => p !== null);
  if (hasExplicitPlatformOrder) {
    if (platformRankIndex >= 0 && platformMatchScore > 0) {
      const rankScore = Math.max(40, 260 - platformRankIndex * 45);
      // 保留最小杂质微调（platformMatchScore = matchCount * 1000 - cParts.length）
      const purityBonus = Math.min(20, Math.max(0, Math.floor((platformMatchScore % 1000) / 50)));
      breakdown.platform = rankScore + purityBonus;
    } else {
      breakdown.platform = 0;
    }
  } else {
    breakdown.platform = Math.max(0, 20 - sourceOrderIndex * 0.5);
  }

  const totalScore =
    breakdown.prefer +
    breakdown.title +
    breakdown.season +
    breakdown.mediaType +
    breakdown.duration +
    breakdown.year +
    breakdown.episode +
    breakdown.platform;

  return { totalScore, breakdown, eligible: true };
}
