# `danmu_api` 客户端对接指南（Protocol v2.1）

本指南面向弹幕播放器与媒体中心客户端（如 **Nocta**、Emby / Jellyfin / Plex 播放器及弹弹play 兼容客户端），说明如何以**零破坏向下兼容**的方式接入 `danmu_api` Protocol v2.1，实现更高的自动匹配命中率、更低的延迟、更少的无效全量弹幕探测以及无重影的多源弹幕播放体验。

> 完整接口字段定义请查阅 [API 接口文档](./API.md)。

---

## 目录

- [1. 接入架构与推荐编排流程](#1-接入架构与推荐编排流程)
- [2. 节点连通性探测与能力协商](#2-节点连通性探测与能力协商)
- [3. Stage 1：结构化自动匹配与零搜索连播](#3-stage-1结构化自动匹配与零搜索连播)
- [4. Stage 2：低置信回退搜番与手动选集](#4-stage-2低置信回退搜番与手动选集)
- [5. 弹幕拉取、防重影与多源来源管理](#5-弹幕拉取防重影与多源来源管理)
- [6. 手动粘贴视频链接与自定义偏移](#6-手动粘贴视频链接与自定义偏移)
- [7. TypeScript 参考实现（可直接复用）](#7-typescript-参考实现可直接复用)
- [8. 推荐超时预算与节点健康度策略](#8-推荐超时预算与节点健康度策略)
- [9. 联调验收命令与常见问题（FAQ）](#9-联调验收命令与常见问题faq)

---

## 1. 接入架构与推荐编排流程

升级到 Protocol v2.1 后，客户端不再需要把 Emby 元数据揉进 `fileName` 字符串，也不再需要为了检查“有没有弹幕/时长对不对”而连续盲拉 4~6 次全量弹幕。

```mermaid
flowchart TD
    A["开始播放媒体项 (Emby/Jellyfin/本地)"] --> B{"命中本地单集/同剧缓存?"}
    B -- "是 (已有 animeId 分集表)" --> F["按 episodeNumber / episodeType 直接定位 episodeId"]
    B -- "否" --> C["检查节点 capabilities (来自 GET /api/config)"]
    C --> D["Stage 1: POST /api/v2/match\n(v2.1 传结构化元数据 + providerIds + videoDuration;\n旧节点自动退化为仅传 fileName)"]
    D --> E{"isMatched 且主候选置信度与时长合格?"}
    E -- "是" --> G["后台/顺便缓存该 animeId 的 /bangumi/:id\n供下一集零搜索连播"]
    G --> H["GET /api/v2/comment/:episodeId\n?format=json&duration=true&targetDuration=<秒>&withRelated=true&chConvert=1"]
    E -- "否 (未命中 / 已知 0 弹幕 / 严重时长偏差)" --> I["Stage 2: GET /api/v2/search/anime\n利用 year / seasonNumber / platforms 筛选"]
    I --> J["GET /api/v2/bangumi/:animeId\n直接用 episodeType=main & parsedEpisodeNumber & videoDuration 选集"]
    J --> H
    F --> H
    H --> K["渲染弹幕 + 展示 sources[] 来源明细\n若有 suggestedOffset 可提示一键偏移校准"]
```

---

## 2. 节点连通性探测与能力协商

### 2.1 URL 拼接规范

将用户配置的 `baseUrl`（去掉末尾 `/`）与可选 `token` 拼接为统一根地址：

```ts
export function buildDanmuEndpoint(baseUrl: string, token: string | undefined, path: string): string {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  const cleanToken = (token || '').trim().replace(/^\/+|\/+$/g, '');
  const cleanPath = path.startsWith('/') ? path : `/${path}`;
  return cleanToken ? `${cleanBase}/${cleanToken}${cleanPath}` : `${cleanBase}${cleanPath}`;
}
```

### 2.2 能力探测与自动降级

在客户端“测试连接”或首次激活节点时调用 `GET /api/config`（超时建议 `4s`），缓存节点能力对象：

- **Token 校验**：
  - `200` 且返回 JSON 中含 `capabilities`：节点在线且支持 Protocol v2.1。
  - 若节点配置了自定义 `TOKEN`，仅靠无 Token 调 `GET /api/config` 也会返回 `200`（用于探测能力）；因此**校验 Token 有效性**建议在拿到 `GET /api/config` 后，对受保护接口（如 `GET /api/cache/animes` 或 `POST /api/v2/match` 发轻量请求）确认非 `401`/`403`。
- **老版本 / 第三方弹弹play 兼容**：
  - 若 `GET /api/config` 返回 `404` 或响应中无 `capabilities` 对象，视作 **v1/标准弹弹play 节点**，将全部能力标记为 `false`，客户端自动退回 `fileName` 协议与旧版正则解析，**零破坏兼容**。

---

## 3. Stage 1：结构化自动匹配与零搜索连播

### 3.1 从 Emby / Jellyfin 元数据构造 `POST /api/v2/match`

以 Emby `EmbyItem` 为例，直接映射为 v2.1 请求体：

| Emby 字段 | `POST /api/v2/match` 字段 | 转换说明 |
| :--- | :--- | :--- |
| `SeriesName`（剧集）或 `Name`（电影） | `title` | 剧集务必传**剧名**而非单集名 |
| `OriginalTitle` | `originalTitle` | 保留日/英原名，便于跨语言别名命中 |
| `Type` | `mediaType` | `"Episode"` → `"episode"`；`"Movie"` → `"movie"` |
| `ProductionYear` | `year` | 整数年份 |
| `ParentIndexNumber` | `season` | 电影省略；`0` 表示 SP/特别篇 |
| `IndexNumber` | `episode` | 电影省略 |
| `IndexNumberEnd` | `episodeEnd` | 多集连体文件时传入 |
| `RunTimeTicks` | `videoDuration` | `Math.round(RunTimeTicks / 10_000_000)`（秒） |
| `ProviderIds` | `providerIds` | 键名转小写：`Tmdb`→`tmdb`、`Imdb`→`imdb`、`Tvdb`→`tvdb`、`Douban`→`douban` |
| 用户偏好平台 | `preferredPlatform` | 直接传规范名如 `"bilibili"` / `"qq"` / `"iqiyi"` / `"mgtv"`，**默认不传 `strictPlatform`** 以享受软加权自动降级 |
| 兼容兜底 | `fileName` | 仍同时传入如 `"三体 S01E01"`，确保即使代理或旧节点也能工作 |

> **关键收益**：
> 1. 传入 `providerIds` 后，服务端可自动把 `Demon Slayer S04E02` 展开为 `鬼灭之刃 柱训练篇`、把长篇年番 `S03E05` 换算为国内平台累计绝对集号，客户端无需再发 4 次串行关键词变体搜索。
> 2. 传入 `videoDuration` 后，服务端在排序阶段直接淘汰删减版、预告片和错集，无需客户端拉全量弹幕验货。

### 3.2 消费 `matches[]` 摘要字段（消除盲拉弹幕）

收到 `POST /api/v2/match` 返回的 `matches[]`（建议传 `maxMatches: 5`）后，客户端按如下顺序筛选，**无需为每个候选都调 `/comment/:id`**：

1. **先做轻量预过滤**：
   - 跳过 `episodeType` 存在且不为 `'main'`（且当前非 SP/特别篇）的候选；
   - 若候选已带 `videoDuration > 0` 且与本地片长偏差超过 `max(90, min(300, localDur * 0.12))`，直接跳过（零网络请求）；
   - 若候选已带 `commentCount === 0`，优先尝试后续候选。
2. **仅对胜出的首位候选发 1 次 `/comment/:episodeId`**；仅当实际返回 `count === 0` 或实测 `videoDuration` 超出偏差阈值时，才探测下一个候选。

### 3.3 同剧下一集零搜索连播

`POST /api/v2/match` 返回的每条命中均包含 `animeId`：

1. 首集匹配成功后，将 `(seriesId, season) -> { animeId, platform }` 存入会话/本地绑定表；
2. 异步或切集时调用一次 `GET /api/v2/bangumi/:animeId` 并缓存该剧分集列表；
3. 播放同一季下一集（如 `E02`）时，直接在缓存的 `bangumi.episodes[]` 中查找 `episodeType === 'main' && parsedEpisodeNumber === nextEpisode`（或匹配相同 `platform`），拿到 `episodeId` 直接拉弹幕，**跳过整套 `match` + `search`**。

---

## 4. Stage 2：低置信回退搜番与手动选集

当 Stage 1 未命中或全部候选校验失败时，进入 Stage 2：

1. 调用 `GET /api/v2/search/anime?keyword=<title>`（若用户手动搜番同样走此接口）；
2. 利用 `animes[]` 新增的摘要字段做精准预排序：
   - 优先匹配 `year === localYear`（S01 或电影）；
   - 优先匹配 `seasonNumber === localSeason`；
   - 通过 `platforms` 展示来源标签，通过 `aliases` 辅助标题比对。
3. 调用 `GET /api/v2/bangumi/:animeId` 获取分集列表：
   - **优先读取结构化字段**：直接过滤 `ep.episodeType === 'main'`，按 `ep.parsedEpisodeNumber` 定位集号，用 `ep.videoDuration` 预检时长，用 `ep.platform` 展示平台徽标；
   - **兼容旧节点回退**：仅当 `ep.episodeType === undefined`（老版本服务端）时，才退回客户端本地正则剥离 `【platform】` 与识别花絮。

---

## 5. 弹幕拉取、防重影与多源来源管理

### 5.1 推荐请求参数

```text
GET /api/v2/comment/:episodeId
  ?format=json
  &duration=true
  &targetDuration=2715
  &withRelated=true
  &chConvert=1
```

- `targetDuration=<本地视频秒数>`：**强烈推荐始终携带**。服务端在合并关联平台弹幕前，会以 `min(90s, max(30s, 8%))` 为门限自动排除时长不匹配的异构版本（例如 B 站港澳台 vs 腾讯删减版），从源头根治“双批次时间轴错位重影”。
- `withRelated=true|false`：默认开启多源融合；若用户在播放器设置中关闭“多源聚合”或只想看单一主源，直接传 `withRelated=false` 即可。
- `chConvert=0|1|2`：根据播放器语言偏好动态传入（`1` 简体 / `2` 繁体 / `0` 保持原文），不会污染服务端缓存。

### 5.2 前端消费 `sources[]` 与 `suggestedOffset`

1. **来源面板展示**：读取响应中的 `sources[]`，在播放器弹幕信息面板列出每个参与源的 `platform`、`videoDuration`、`count`、`included` 状态；被剔除的异构源会带有 `included: false` 与 `filterReason: "duration_mismatch"`，可清晰告知用户为何未合入。
2. **偏移校准提示**：若响应顶层返回非零 `suggestedOffset`（或某个源带有 `suggestedOffset`），且服务端未开启 `AUTO_TIMELINE_ALIGN`，播放器可在弹幕设置中提示“检测到弹幕可能偏移 +Xs，点击一键校正”。
3. **前端按源过滤**：每条弹幕的 `p` 字段第 4 段带有来源标识（如 `[bilibili]`、`[qq]`），可结合 `sources[]` 在播放器侧实现免请求的实时源开关过滤。

---

## 6. 手动粘贴视频链接与自定义偏移

客户端“手动输入视频网页链接加载弹幕”功能可直接对接：

- **单链接直拉**：
  ```text
  GET /api/v2/comment?url=<encodeURIComponent(videoUrl)>&format=json&duration=true&chConvert=1
  ```
- **单链接带时间偏移**：在 `url` 末尾追加 `@-50`（提前 50 秒）或 `@%11`（按全片时长比例缩放），服务端自动识别并应用。
- **多链接手动聚合**：在 `GET /api/v2/search/anime?keyword=<空格分隔的多个链接>` 中传入多个视频链接，服务端自动生成聚合条目供后续拉取。

---

## 7. TypeScript 参考实现（可直接复用）

以下 TypeScript 片段展示了如何以最小改动升级现有弹幕客户端（如 `danmuClient.ts`），同时保持对旧版节点的 100% 自动兼容：

```ts
// 1. Protocol v2.1 类型定义
export interface DanmuCapabilities {
  protocolVersion?: string;
  structuredMatch?: boolean;
  providerIdMatch?: boolean;
  softPlatformWeighting?: boolean;
  episodeMeta?: boolean;
  durationFilter?: boolean;
  timelineAlign?: boolean;
  sourceBreakdown?: boolean;
  chConvert?: boolean;
}

export interface MatchRequestV21 {
  fileName?: string;
  title?: string;
  originalTitle?: string;
  mediaType?: 'episode' | 'movie' | 'tv' | 'anime' | 'variety';
  year?: number;
  seasonYear?: number;
  season?: number;
  seasonName?: string;
  episode?: number;
  episodeEnd?: number | null;
  videoDuration?: number;
  providerIds?: Partial<Record<'tmdb' | 'imdb' | 'tvdb' | 'douban' | 'bangumi', string>>;
  preferredPlatform?: string;
  strictPlatform?: boolean;
  maxMatches?: number;
  timeoutMs?: number;
}

export type EpisodeType = 'main' | 'preview' | 'extra' | 'sp' | 'ova';

export interface MatchCandidateV21 {
  episodeId: number;
  animeId: number;
  animeTitle: string;
  episodeTitle: string;
  type?: string;
  typeDescription?: string;
  shift?: number;
  imageUrl?: string;
  url?: string;
  // v2.1 增量字段（旧节点可能为 undefined）
  platform?: string;
  episodeNumber?: number | null;
  episodeType?: EpisodeType;
  videoDuration?: number | null;
  commentCount?: number | null;
  confidence?: number;
  isFavorite?: boolean;
}

export interface BangumiEpisodeV21 {
  episodeId: number;
  episodeTitle: string;
  episodeNumber: string; // 保持字符串兼容弹弹play
  // v2.1 增量字段
  parsedEpisodeNumber?: number | null;
  episodeType?: EpisodeType;
  platform?: string;
  videoDuration?: number | null;
  commentCount?: number | null;
  url?: string;
}

export interface CommentSourceBreakdown {
  platform: string;
  videoDuration: number | null;
  count: number;
  offsetSec: number;
  included: boolean;
  filterReason?: string;
  suggestedOffset?: number;
}

export interface CommentResponseV21 {
  count: number;
  comments: Array<{ cid: number; p: string; m: string }>;
  videoDuration?: number;
  suggestedOffset?: number;
  sources?: CommentSourceBreakdown[];
}

// 2. 能力探测（按节点缓存）
export async function probeServerCapabilities(
  endpointBuilder: (path: string) => string,
  signal?: AbortSignal
): Promise<DanmuCapabilities> {
  try {
    const res = await fetch(endpointBuilder('/api/config'), { signal });
    if (!res.ok) return {};
    const data = await res.json();
    return (data && typeof data.capabilities === 'object') ? data.capabilities : {};
  } catch {
    return {};
  }
}

// 3. 能力感知的自动匹配请求构造
export function buildMatchPayload(
  meta: MatchRequestV21,
  capabilities: DanmuCapabilities
): Record<string, unknown> {
  // 旧版/第三方节点：退化为仅传 fileName（含 @preferredPlatform）
  if (!capabilities.structuredMatch) {
    const baseName = meta.fileName || [
      meta.title,
      meta.season != null && meta.episode != null
        ? `S${String(meta.season).padStart(2, '0')}E${String(meta.episode).padStart(2, '0')}`
        : ''
    ].filter(Boolean).join(' ');
    const withPlat = meta.preferredPlatform && !baseName.includes('@')
      ? `${baseName} @${meta.preferredPlatform}`
      : baseName;
    return { fileName: withPlat };
  }

  // v2.1 节点：发送完整结构化元数据（同时保留 fileName 便于服务端日志与兼容）
  return {
    fileName: meta.fileName,
    title: meta.title,
    originalTitle: meta.originalTitle,
    mediaType: meta.mediaType,
    year: meta.year,
    seasonYear: meta.seasonYear,
    season: meta.season,
    seasonName: meta.seasonName,
    episode: meta.episode,
    episodeEnd: meta.episodeEnd ?? null,
    videoDuration: meta.videoDuration,
    providerIds: capabilities.providerIdMatch ? meta.providerIds : undefined,
    preferredPlatform: meta.preferredPlatform,
    strictPlatform: meta.strictPlatform ?? false,
    maxMatches: meta.maxMatches ?? 5,
    timeoutMs: meta.timeoutMs
  };
}

// 4. 基于摘要元数据预筛选候选（避免盲拉全量弹幕）
export function filterMatchCandidatesBeforeFetch(
  matches: MatchCandidateV21[],
  localDurationSec?: number,
  allowSpecial = false
): MatchCandidateV21[] {
  const maxDiff = localDurationSec
    ? Math.max(90, Math.min(300, localDurationSec * 0.12))
    : Infinity;

  return matches
    .filter(item => {
      // 剔除服务端已明确标记的非正片
      if (!allowSpecial && item.episodeType && item.episodeType !== 'main') {
        return false;
      }
      // 剔除服务端已返回时长且与本地片长偏差过大的候选
      if (localDurationSec && item.videoDuration && item.videoDuration > 0) {
        if (Math.abs(item.videoDuration - localDurationSec) > maxDiff) {
          return false;
        }
      }
      return true;
    })
    // 已知 0 弹幕缓存的候选降权到队尾，保留兜底机会
    .sort((a, b) => {
      const aEmpty = a.commentCount === 0 ? 1 : 0;
      const bEmpty = b.commentCount === 0 ? 1 : 0;
      return aEmpty - bEmpty;
    });
}

// 5. 能力感知的弹幕拉取 URL 构造
export function buildCommentQueryPath(
  episodeId: number,
  options: {
    localDurationSec?: number;
    withRelated?: boolean;
    chConvert?: 0 | 1 | 2;
  },
  capabilities: DanmuCapabilities
): string {
  const params = new URLSearchParams({
    format: 'json',
    duration: 'true',
    withRelated: String(options.withRelated ?? true)
  });

  if (capabilities.durationFilter && options.localDurationSec && options.localDurationSec > 0) {
    params.set('targetDuration', String(Math.round(options.localDurationSec)));
  }
  if (options.chConvert !== undefined) {
    params.set('chConvert', String(options.chConvert));
  }
  return `/api/v2/comment/${episodeId}?${params.toString()}`;
}
```

---

## 8. 推荐超时预算与节点健康度策略

| 请求阶段 | 客户端推荐超时 | 服务端协同建议 | 失败对节点健康度的影响 |
| :--- | :--- | :--- | :--- |
| `GET /api/config` | `4s` | 内存直返（< 50ms） | 网络错误 / `5xx` 降分 |
| `POST /api/v2/match` | `8s`（带 `timeoutMs: 3500`） | 单源受 `SOURCE_SEARCH_TIMEOUT`（默认 `4000ms`）截断 | `200 + isMatched:false` **不降分**；超时/`502`/`504`/`429` 触发退避 |
| `GET /api/v2/search/anime` | `7s` | Singleflight 合并 + 1min 内存缓存 | `200 + animes:[]` **不降分** |
| `GET /api/v2/bangumi/:id` | `6s` | 内存缓存直返 | `404` 仅触发重新搜索，**不惩罚节点** |
| `GET /api/v2/comment/:id` | `10s` | 缓存命中不计限流 + Singleflight 合并 | `200 + comments:[]` **不降分**；`429`/`502`/`504` 触发故障转移 |
| `GET /api/v2/comment?url=` | `12s` | 同上 | 同上 |

---

## 9. 联调验收命令与常见问题（FAQ）

### 9.1 快速联调 `curl` 命令集

假设服务运行在 `http://127.0.0.1:9321`（如配置了自定义 Token，请在 `/api` 前加上 `/<TOKEN>`）：

```bash
# 1. 检查节点能力协商
curl -s http://127.0.0.1:9321/api/config | jq '.capabilities'

# 2. 结构化自动匹配（无 fileName，含片长与外部 ID）
curl -s -X POST http://127.0.0.1:9321/api/v2/match \
  -H 'Content-Type: application/json' \
  -d '{
    "title": "三体",
    "originalTitle": "Three-Body",
    "mediaType": "episode",
    "year": 2023,
    "season": 1,
    "episode": 1,
    "videoDuration": 2715,
    "providerIds": { "tmdb": "114472" },
    "preferredPlatform": "qq",
    "maxMatches": 3
  }' | jq '{isMatched, matches}'

# 3. 搜番摘要元数据
curl -s "http://127.0.0.1:9321/api/v2/search/anime?keyword=%E4%B8%89%E4%BD%93" \
  | jq '.animes[0] | {animeId, animeTitle, year, seasonNumber, totalEpisodes, platforms, aliases}'

# 4. 获取分集详情（确认 episodeType / parsedEpisodeNumber / videoDuration）
curl -s "http://127.0.0.1:9321/api/v2/bangumi/<ANIME_ID>" \
  | jq '.bangumi.episodes[:3]'

# 5. 带时长门限防重影与繁转简拉取弹幕
curl -s "http://127.0.0.1:9321/api/v2/comment/<EPISODE_ID>?format=json&duration=true&targetDuration=2715&withRelated=true&chConvert=1" \
  | jq '{count, videoDuration, suggestedOffset, sources}'
```

### 9.2 常见问题（FAQ）

1. **为什么 `bangumi.episodes[].episodeNumber` 仍是字符串，而 `matches[].episodeNumber` 是数字？**  
   弹弹play 生态旧客户端（如 Infuse / VidHub / NipaPlay 等）严格要求 `bangumi.episodes[].episodeNumber` 为字符串，因此 `bangumi` 保留该字段为 `string`，同时新增 `parsedEpisodeNumber: number | null` 供新版客户端直接使用。
2. **设置了 `preferredPlatform: "bilibili"`，为什么返回的还是 `qq`？**  
   这是 v2.1 的**软加权自动降级**特性：当 B 站没有该剧版权、该集缺失或服务端缓存已知 B 站为 0 弹幕时，会自动降级返回腾讯正片，避免 Stage 1 返回空。若确实需要强制限死平台，请显式传 `strictPlatform: true`。
3. **传了 `providerIds: { tmdb: "..." }` 为什么没有触发 TMDB 反查？**  
   请确认服务端已配置 `TMDB_API_KEY` 且 `MATCH_USE_TMDB_META` 未关闭；即使未配置 `TMDB_API_KEY`，服务端仍会免费使用本地 Bangumi Data 倒排索引反查 TMDB / Bangumi 别名与季边界。
4. **重启服务或长时间闲置后，`GET /api/v2/bangumi/:id` 或 `/comment/:id` 返回 `404`？**  
   `animeId` 与 `episodeId` 属于服务端运行时缓存分配的映射 ID。客户端遇到 `404` 时不要将节点标记为故障，只需重新发起一次 `POST /api/v2/match` 或 `GET /api/v2/search/anime` 刷新映射即可。
