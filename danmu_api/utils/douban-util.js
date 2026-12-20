import { log } from './log-util.js'
import {httpGet, httpPost} from "./http-util.js";
import { globals } from '../configs/globals.js';

// ---------------------
// 豆瓣 API 工具方法
// ---------------------

// 豆瓣 API GET 请求
async function doubanApiGet(url) {
  const doubanApi = "https://m.douban.com/rexxar/api/v2";
  const headers = {
    "Referer": "https://m.douban.com/movie/",
    "Content-Type": "application/json",
    "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/91.0.4472.124 Safari/537.36"
  };

  if (globals.doubanCookie) {
    headers["Cookie"] = globals.doubanCookie;
  }

  try {
    const response = await httpGet(`${doubanApi}${url}`, {
      method: 'GET',
      headers
    });
    if (response.status != 200) return null;

    return response;
  } catch (error) {
    log("error", "[system] [douban] GET API error:", {
      message: error.message,
      name: error.name,
      stack: error.stack,
    });
    return null;
  }
}

// 豆瓣 API POST 请求
async function doubanApiPost(url, data={}) {
  const doubanApi = "https://api.douban.com/v2";

  try {
    const response = await httpPost(`${doubanApi}${url}`,
        JSON.stringify({...data, apikey: "0ac44ae016490db2204ce0a042db2916"}), {
      method: 'GET',
      headers: {
        "Referer": "https://api.douban.com",
        "Content-Type": "application/json",
        "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/91.0.4472.124 Safari/537.36"
      }
    });
    if (response.status != 200) return null;

    return response;
  } catch (error) {
    log("error", "[system] [douban] POST API error:", {
      message: error.message,
      name: error.name,
      stack: error.stack,
    });
    return null;
  }
}

// 使用 豆瓣 API 查询片名
export async function searchDoubanTitles(keyword, count = 20) {
  const url = `/search?q=${keyword}&start=0&count=${count}&type=movie`;
  return await doubanApiGet(url);
}

// 使用 豆瓣 公开 API 查询片名
export async function searchDoubanTitlesByPublic(keyword, count = 20) {
  const url = `/movie/search`;
  const data = { q: keyword, start: 0, count: count };
  return await doubanApiPost(url, data);
}

// 使用 豆瓣 API 查询详情
export async function getDoubanDetail(doubanId) {
  const url = `/movie/${doubanId}?for_mobile=1`;
  return await doubanApiGet(url);
}

// 通过 imdbId 使用 豆瓣 API 查询 doubanInfo
export async function getDoubanInfoByImdbId(imdbId) {
  const url = `/movie/imdb/${imdbId}`;
  return await doubanApiPost(url);
}

const DOUBAN_PROVIDER_META_CACHE = new Map();
const DOUBAN_PROVIDER_META_TTL_MS = 30 * 60 * 1000;
const DOUBAN_PROVIDER_META_MAX_SIZE = 200;

export function clearDoubanProviderMetaCache() {
  DOUBAN_PROVIDER_META_CACHE.clear();
}

/**
 * 通过外部 providerIds（douban / imdb）按需解析豆瓣中文片名、原名、别名与年份
 * @param {Object} providerIds - { douban, imdb }
 * @returns {Promise<{doubanId: string, title: string, originalTitle: string, aliases: string[], year: number|null, isMovie: boolean}|null>}
 */
export async function getDoubanMetaByProviderIds(providerIds) {
  if (!providerIds || typeof providerIds !== 'object') return null;
  const doubanIdRaw = providerIds.douban ? String(providerIds.douban).trim() : '';
  const imdbIdRaw = providerIds.imdb ? String(providerIds.imdb).trim() : '';
  if (!doubanIdRaw && !imdbIdRaw) return null;

  const cacheKey = `${doubanIdRaw}|${imdbIdRaw}`;
  const cached = DOUBAN_PROVIDER_META_CACHE.get(cacheKey);
  if (cached && (Date.now() - cached.timestamp) < DOUBAN_PROVIDER_META_TTL_MS) {
    return cached.data;
  }

  try {
    let targetDoubanId = doubanIdRaw;
    if (!targetDoubanId && imdbIdRaw) {
      const imdbResp = await getDoubanInfoByImdbId(imdbIdRaw);
      const imdbData = typeof imdbResp?.data === 'string' ? JSON.parse(imdbResp.data) : imdbResp?.data;
      const extracted = imdbData?.id ? String(imdbData.id).split('/').pop() : '';
      if (extracted && /^\d+$/.test(extracted)) {
        targetDoubanId = extracted;
      }
    }

    if (!targetDoubanId) {
      DOUBAN_PROVIDER_META_CACHE.set(cacheKey, { data: null, timestamp: Date.now() });
      return null;
    }

    const detailResp = await getDoubanDetail(targetDoubanId);
    const detail = typeof detailResp?.data === 'string' ? JSON.parse(detailResp.data) : detailResp?.data;
    if (!detail || !detail.title) {
      DOUBAN_PROVIDER_META_CACHE.set(cacheKey, { data: null, timestamp: Date.now() });
      return null;
    }

    const aliasSet = new Set();
    if (detail.title) aliasSet.add(String(detail.title).trim());
    if (detail.original_title) aliasSet.add(String(detail.original_title).trim());
    if (Array.isArray(detail.aka)) {
      detail.aka.forEach(a => {
        const s = String(a || '').trim();
        if (s) aliasSet.add(s);
      });
    }

    const parsedYear = detail.year && /^\d{4}$/.test(String(detail.year)) ? parseInt(detail.year, 10) : null;
    const meta = {
      doubanId: targetDoubanId,
      title: String(detail.title).trim(),
      originalTitle: String(detail.original_title || '').trim(),
      aliases: [...aliasSet],
      year: parsedYear,
      isMovie: detail.type === 'movie' || detail.is_tv === false
    };

    if (DOUBAN_PROVIDER_META_CACHE.size >= DOUBAN_PROVIDER_META_MAX_SIZE) {
      const oldestKey = DOUBAN_PROVIDER_META_CACHE.keys().next().value;
      DOUBAN_PROVIDER_META_CACHE.delete(oldestKey);
    }
    DOUBAN_PROVIDER_META_CACHE.set(cacheKey, { data: meta, timestamp: Date.now() });
    return meta;
  } catch (error) {
    log('warn', `[system] [douban] 按 providerIds 解析豆瓣元数据失败: ${error.message}`);
    return null;
  }
}
