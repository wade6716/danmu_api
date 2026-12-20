import { globals } from '../configs/globals.js';
import { convertChineseNumber, extractEpisodeNumberFromTitle, extractEpisodeTitle } from './common-util.js';

// =====================
// 集元数据、平台规范名与非正片识别工具
// =====================

// 外部规范平台名映射表（内部标签/别名 -> 规范平台名）
const CANONICAL_PLATFORM_MAP = {
  bilibili: 'bilibili',
  bilibili1: 'bilibili',
  bili: 'bilibili',
  b站: 'bilibili',
  qq: 'qq',
  tencent: 'qq',
  tx: 'qq',
  腾讯: 'qq',
  iqiyi: 'iqiyi',
  qiyi: 'iqiyi',
  爱奇艺: 'iqiyi',
  youku: 'youku',
  优酷: 'youku',
  mgtv: 'mgtv',
  imgo: 'mgtv',
  mango: 'mgtv',
  芒果: 'mgtv',
  bahamut: 'bahamut',
  baha: 'bahamut',
  gamer: 'bahamut',
  巴哈姆特: 'bahamut',
  migu: 'migu',
  sohu: 'sohu',
  leshi: 'leshi',
  xigua: 'xigua',
  renren: 'renren',
  hanjutv: 'hanjutv',
  maiduidui: 'maiduidui',
  aiyifan: 'aiyifan',
  hongguo: 'hongguo',
  dandan: 'dandan',
  animeko: 'animeko',
  custom: 'custom',
  other_server: 'other'
};

// 规范平台名/别名 -> danmu_api 内部平台标签（与 Envs.ALLOWED_PLATFORMS 对齐）
const INTERNAL_PLATFORM_MAP = {
  bilibili: 'bilibili1',
  bilibili1: 'bilibili1',
  bili: 'bilibili1',
  qq: 'qq',
  tencent: 'qq',
  tx: 'qq',
  iqiyi: 'qiyi',
  qiyi: 'qiyi',
  youku: 'youku',
  mgtv: 'imgo',
  imgo: 'imgo',
  mango: 'imgo',
  bahamut: 'bahamut',
  baha: 'bahamut',
  gamer: 'bahamut',
  migu: 'migu',
  sohu: 'sohu',
  leshi: 'leshi',
  xigua: 'xigua',
  renren: 'renren',
  hanjutv: 'hanjutv',
  maiduidui: 'maiduidui',
  aiyifan: 'aiyifan',
  hongguo: 'hongguo',
  dandan: 'dandan',
  animeko: 'animeko',
  custom: 'custom'
};

// 细分非正片分类正则
const PREVIEW_TYPE_REGEX = /(?:预告(?!(?:函|信|书|犯))|先导(?:片|预告)?|抢先(?:看|版|集|篇)?|片花|试看版?|超前(?:看|营业|vlog)?|(?:^|[\s】\]])(?:pv|trailer)\d*(?:[\s:：.\-]|$))/i;
const OVA_TYPE_REGEX = /(?:^|[\s】\](\[（])(?:ova|oad)\d*(?:[\s:：.\-)\]）]|$)/i;
const SP_TYPE_REGEX = /(?:(?:^|[\s】\](\[（])(?:sp|special|s\d+)\d*(?:[\s:：.\-)\]）]|$)|特别篇|特番|番外(?:篇|特辑)?|总集篇)/i;
const EXTRA_TYPE_REGEX = /(?:花絮|彩蛋|幕后|特辑|加更(?:版|篇)?|纯享|直拍|专访|采访|访谈|未播(?:片段)?|删减片段|精编|速看|解说|盘点|回顾|集锦|混剪|陪看|直播|vlog|reaction|op\d*|ed\d*|片尾曲|主题曲|插曲|ost|mv|制作|拍摄|探班|杀青|发布会|企划|福利篇)/i;

/**
 * 将单个平台字符串映射为外部规范平台名（如 bilibili1 -> bilibili, qiyi -> iqiyi, imgo -> mgtv）
 * 支持以 & / ＆ 连接的聚合平台标签
 * @param {string|null|undefined} rawPlatform
 * @returns {string}
 */
export function normalizeCanonicalPlatform(rawPlatform) {
  if (!rawPlatform || typeof rawPlatform !== 'string') return '';
  const parts = rawPlatform
    .split(/[&＆]/)
    .map(s => s.trim())
    .filter(Boolean)
    .map(part => {
      const lower = part.toLowerCase();
      if (CANONICAL_PLATFORM_MAP[lower]) return CANONICAL_PLATFORM_MAP[lower];
      if (lower.includes('韩小圈') || lower.includes('极速版')) return 'hanjutv';
      return lower;
    });
  return [...new Set(parts)].join('&');
}

/**
 * 将平台字符串（外部规范名或内部名）映射为 danmu_api 内部平台标签（与 ALLOWED_PLATFORMS 对齐）
 * 支持 & 连接的合并平台
 * @param {string|null|undefined} rawPlatform
 * @returns {string}
 */
export function toInternalPlatformKey(rawPlatform) {
  if (!rawPlatform || typeof rawPlatform !== 'string') return '';
  const parts = rawPlatform
    .split(/[&＆]/)
    .map(s => s.trim())
    .filter(Boolean)
    .map(part => {
      const lower = part.toLowerCase();
      return INTERNAL_PLATFORM_MAP[lower] || lower;
    });
  return [...new Set(parts)].join('&');
}

/**
 * 从 URL 推导规范平台名
 * @param {string} url
 * @returns {string}
 */
export function inferCanonicalPlatformFromUrl(url) {
  const s = String(url || '').toLowerCase();
  if (!s) return '';
  if (s.includes('.qq.com')) return 'qq';
  if (s.includes('.iqiyi.com')) return 'iqiyi';
  if (s.includes('.mgtv.com')) return 'mgtv';
  if (s.includes('.youku.com')) return 'youku';
  if (s.includes('.bilibili.com') || s.includes('b23.tv')) return 'bilibili';
  if (s.includes('.miguvideo.com')) return 'migu';
  if (s.includes('.sohu.com')) return 'sohu';
  if (s.includes('.le.com')) return 'leshi';
  if (s.includes('.douyin.com') || s.includes('.ixigua.com')) return 'xigua';
  if (s.includes('.mddcloud.com.cn')) return 'maiduidui';
  if (s.includes('.yfsp.tv')) return 'aiyifan';
  if (s.includes('hongguo:') || s.includes('hongguoduanju.com')) return 'hongguo';
  if (s.includes('ani.gamer.com.tw')) return 'bahamut';
  if (/(?:bgm|bangumi)\.(?:tv|lol)\/ep\/|chii\.in\/ep\//.test(s)) return 'animeko';
  return '';
}

/**
 * 将多种格式的时长值统一解析为整数秒（无效值返回 null）
 * 支持：数字秒、毫秒（> 6 小时按毫秒折算）、"MM:SS"、"HH:MM:SS" 字符串
 * @param {number|string|null|undefined} rawDuration
 * @returns {number|null}
 */
export function parseDurationToSeconds(rawDuration) {
  if (rawDuration === null || rawDuration === undefined || rawDuration === '') return null;

  if (typeof rawDuration === 'number') {
    if (!Number.isFinite(rawDuration) || rawDuration <= 0) return null;
    const secs = rawDuration > 6 * 60 * 60 ? rawDuration / 1000 : rawDuration;
    return Math.round(secs);
  }

  const str = String(rawDuration).trim();
  if (!str) return null;

  // 支持 HH:MM:SS 或 MM:SS
  if (/^\d{1,2}:\d{2}(?::\d{2})?$/.test(str)) {
    const parts = str.split(':').map(n => parseInt(n, 10));
    if (parts.some(n => Number.isNaN(n))) return null;
    let total = 0;
    if (parts.length === 3) {
      total = parts[0] * 3600 + parts[1] * 60 + parts[2];
    } else if (parts.length === 2) {
      total = parts[0] * 60 + parts[1];
    }
    return total > 0 ? total : null;
  }

  // 支持纯数字或带小数字符串
  const num = Number(str);
  if (!Number.isFinite(num) || num <= 0) return null;
  const secs = num > 6 * 60 * 60 ? num / 1000 : num;
  return Math.round(secs);
}

/**
 * 识别单集类型：main | preview | extra | sp | ova
 * 结合上游原生字段、标题结构与全局过滤规则综合判定
 * @param {string} title - 集标题
 * @param {Object} [hints] - 上游原生线索 { isTrailer, contentType, badge, explicitType }
 * @returns {'main'|'preview'|'extra'|'sp'|'ova'}
 */
export function classifyEpisodeType(title, hints = {}) {
  const validTypes = new Set(['main', 'preview', 'extra', 'sp', 'ova']);
  if (hints?.explicitType && validTypes.has(hints.explicitType)) {
    return hints.explicitType;
  }
  if (hints?.isTrailer === true || hints?.isTrailer === '1' || hints?.isTrailer === 1) {
    return 'preview';
  }
  if (hints?.badge && /(?:预告|pv|先导|花絮)/i.test(String(hints.badge))) {
    return /(?:预告|pv|先导)/i.test(String(hints.badge)) ? 'preview' : 'extra';
  }

  const rawTitle = String(title || '').trim();
  // 剥离前置【平台】标签，避免标签词干扰判断
  const cleanTitle = rawTitle.replace(/^【[^】]+】\s*/, '').trim();
  if (!cleanTitle) return 'main';

  if (PREVIEW_TYPE_REGEX.test(cleanTitle)) return 'preview';
  if (OVA_TYPE_REGEX.test(cleanTitle)) return 'ova';
  if (SP_TYPE_REGEX.test(cleanTitle)) return 'sp';
  if (EXTRA_TYPE_REGEX.test(cleanTitle)) return 'extra';

  // 回退使用全局 episodeTitleFilter 兜底判定
  if (globals.episodeTitleFilter && globals.episodeTitleFilter.test(rawTitle)) {
    return 'extra';
  }

  return 'main';
}

/**
 * 从集标题提取规范正片数字集号；非正片（preview/extra/sp/ova）返回 null
 * @param {string} episodeTitle
 * @param {string} [episodeType='main']
 * @returns {number|null}
 */
export function extractCanonicalEpisodeNumber(episodeTitle, episodeType = 'main') {
  if (episodeType && episodeType !== 'main') return null;
  if (!episodeTitle || typeof episodeTitle !== 'string') return null;

  const clean = episodeTitle.replace(/^【[^】]+】\s*/, '').trim();
  if (!clean) return null;

  const num = extractEpisodeNumberFromTitle(clean);
  if (num !== null && Number.isFinite(num) && num > 0) return num;

  // 支持中文数字集号（如 "第一集"、"第十二话"、"第三期"）
  const cnMatch = clean.match(/第\s*([零一二三四五六七八九十百壹貳參肆伍陸柒捌玖拾]+)\s*[集话話回期]/);
  if (cnMatch) {
    const parsed = convertChineseNumber(cnMatch[1]);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }

  // 支持 "第N期" 阿拉伯数字
  const qiMatch = clean.match(/第\s*(\d+)\s*期/);
  if (qiMatch) {
    const parsed = parseInt(qiMatch[1], 10);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }

  return null;
}

/**
 * 基于同剧正片时长中位数检测异常短时长分集（如混排的预告片、抢先看、短花絮）
 * 原地补充或更新每项的 episodeType，不会误杀本身就是短剧/泡面番的作品
 * @param {Array<{title?: string, duration?: number|null, episodeType?: string}>} episodes
 * @returns {Array}
 */
export function detectShortOutlierEpisodes(episodes) {
  if (!Array.isArray(episodes) || episodes.length < 3) return episodes;

  // 收集当前判定为正片且有有效时长的样本
  const mainDurations = episodes
    .filter(ep => (!ep.episodeType || ep.episodeType === 'main') && Number.isFinite(ep.duration) && ep.duration > 0)
    .map(ep => ep.duration)
    .sort((a, b) => a - b);

  if (mainDurations.length < 3) return episodes;

  const mid = Math.floor(mainDurations.length / 2);
  const medianDuration = mainDurations.length % 2 === 1
    ? mainDurations[mid]
    : (mainDurations[mid - 1] + mainDurations[mid]) / 2;

  // 短剧/泡面番（中位数 < 10 分钟）不启用短时长降标，防止误杀正片
  if (medianDuration < 600) return episodes;

  const threshold = Math.min(300, medianDuration * 0.3);
  for (const ep of episodes) {
    if ((!ep.episodeType || ep.episodeType === 'main') && Number.isFinite(ep.duration) && ep.duration > 0 && ep.duration < threshold) {
      ep.episodeType = ep.duration <= 150 ? 'preview' : 'extra';
    }
  }

  return episodes;
}

/**
 * 从单集标题/链接/所属源综合推导规范平台名
 * @param {string} episodeTitle
 * @param {string} [url]
 * @param {string} [animeSource]
 * @returns {string}
 */
export function resolveCanonicalEpisodePlatform(episodeTitle, url = '', animeSource = '') {
  const fromTitle = episodeTitle ? extractEpisodeTitle(episodeTitle) : null;
  if (fromTitle) {
    return normalizeCanonicalPlatform(fromTitle);
  }
  const fromUrl = inferCanonicalPlatformFromUrl(url);
  if (fromUrl) return fromUrl;
  return normalizeCanonicalPlatform(animeSource);
}

/**
 * 将匹配打分总分归一化为 0~1 的置信度值（保留 2 位小数）
 * 规则：prefer 特权命中（>= 10000）直接映射至 0.99；常规分数区间 [0, 1800] 平滑映射到 [0.1, 0.98]
 * @param {number|null|undefined} totalScore
 * @returns {number}
 */
export function computeMatchConfidence(totalScore) {
  if (typeof totalScore !== 'number' || !Number.isFinite(totalScore)) return 0.5;
  if (totalScore >= 10000) return 0.99;
  if (totalScore <= 0) return 0.1;
  // 典型高置信命中在 1200~1900，阈值 MIN_MATCH_CONFIDENCE_SCORE=250 对应约 0.35
  const normalized = 0.1 + 0.88 * (1 - Math.exp(-totalScore / 850));
  return Math.round(Math.min(0.98, Math.max(0.1, normalized)) * 100) / 100;
}
