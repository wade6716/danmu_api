# LogVar Danmu API 接口文档（Protocol v2.1）

本文档描述 `danmu_api` 对外提供的全部 HTTP 接口、鉴权规则、数据结构与错误语义。  
**Protocol v2.1** 在完全兼容标准弹弹play（dandanplay）v2 协议的基础上，以增量可选字段的方式扩展了结构化元数据匹配、分集摘要信息、多源时长门限防重影、来源明细以及能力协商机制。

> 客户端接入步骤、降级策略与 TypeScript 参考实现，请另见 [客户端对接指南](./INTEGRATION_GUIDE.md)。

---

## 目录

- [1. 协议基础与鉴权](#1-协议基础与鉴权)
- [2. 通用错误码与限流策略](#2-通用错误码与限流策略)
- [3. 核心弹幕接口](#3-核心弹幕接口)
  - [3.1 GET /api/config — 节点配置与能力协商](#31-get-apiconfig--节点配置与能力协商)
  - [3.2 POST /api/v2/match — 自动匹配（结构化 + 兼容 fileName）](#32-post-apiv2match--自动匹配结构化--兼容-filename)
  - [3.3 GET /api/v2/search/anime — 搜索番剧/剧集与链接解析](#33-get-apiv2searchanime--搜索番剧剧集与链接解析)
  - [3.4 GET /api/v2/search/episodes — 按剧名与集号搜索分集](#34-get-apiv2searchepisodes--按剧名与集号搜索分集)
  - [3.5 GET /api/v2/bangumi/:animeId — 获取番剧详情与分集列表](#35-get-apiv2bangumianimeid--获取番剧详情与分集列表)
  - [3.6 GET /api/v2/comment/:commentId — 按分集 ID 拉取弹幕](#36-get-apiv2commentcommentid--按分集-id-拉取弹幕)
  - [3.7 GET /api/v2/comment?url= — 按视频链接直拉弹幕](#37-get-apiv2commenturl--按视频链接直拉弹幕)
  - [3.8 POST /api/v2/segmentcomment — 拉取单分片弹幕](#38-post-apiv2segmentcomment--拉取单分片弹幕)
- [4. 扩展与管理接口速查](#4-扩展与管理接口速查)
  - [4.1 FongMi 影视弹幕接口](#41-fongmi-影视弹幕接口)
  - [4.2 永久收藏缓存接口](#42-永久收藏缓存接口)
  - [4.3 本地弹幕管理接口](#43-本地弹幕管理接口)
  - [4.4 运维、日志与系统配置接口](#44-运维日志与系统配置接口)
- [5. 附录：枚举规范与关键环境变量](#5-附录枚举规范与关键环境变量)

---

## 1. 协议基础与鉴权

### 1.1 Base URL 与 Token 拼接方式

`danmu_api` 采用**路径首段携带 Token** 的鉴权模式（与弹弹play 第三方客户端生态一致）：

```text
无 Token（仅默认 TOKEN=87654321 或公开接口）:
  https://<host>/api/v2/<endpoint>

携带 Token（推荐统一写法）:
  https://<host>/<TOKEN>/api/v2/<endpoint>
```

| 服务端 `TOKEN` 配置 | 无 Token 请求 | 正确 `TOKEN` / `ADMIN_TOKEN` | 错误 Token |
| :--- | :--- | :--- | :--- |
| 默认值 `87654321` | 已知 API 路径放行 | 放行 | 返回 `401 Unauthorized` |
| 自定义非默认值 | 除 `/`、`GET /api/config`（脱敏只读）、`GET /api/v2/favorite/list` 外，其余返回 `401` | 放行 | 返回 `401 Unauthorized` |

> **提示**：服务端具备路径前缀智能规范化能力，若客户端误传 `/api/v2/api/v2/...`、`/v2/...` 或省略 `/api/v2` 前缀（如 `/match`），服务端会自动归并为标准 `/api/v2/...`。

### 1.2 跨域（CORS）

所有接口均返回允许跨域头（`Access-Control-Allow-Origin: *`），`OPTIONS` 预检请求直接返回 `204 No Content`。

---

## 2. 通用错误码与限流策略

### 2.1 HTTP 状态码语义

| HTTP 状态码 | 含义 | 客户端健康度/重试建议 |
| :--- | :--- | :--- |
| `200` | 请求成功（包含“未匹配上”`isMatched: false`、搜不到结果 `animes: []`、该集无弹幕 `comments: []`） | **正常业务响应，不应惩罚节点健康度** |
| `400` | 请求参数缺失、非法 JSON、不支持的 URL 或表单校验失败 | 客户端参数问题，不应重试或熔断节点 |
| `401` | 缺失或错误的 `TOKEN` / `ADMIN_TOKEN` | 提示用户检查 Token，不应自动重发 |
| `403` | 命中 IP 黑名单，或接口要求 `ADMIN_TOKEN` 权限 | 停止重试，提示权限不足 |
| `404` | 指定的 `animeId` / `commentId` / `resourceKey` 在缓存中不存在（可能已被 LRU 淘汰或服务重启） | 重新走搜索/匹配流程刷新 ID |
| `413` | 请求体或上传文件超过大小上限（如本地弹幕 > 10 MB） | 客户端提示文件过大 |
| `429` | 触发单 IP 限流（`RATE_LIMIT_MAX_REQUESTS`） | 触发指数退避或切换备用节点 |
| `501` | 当前部署平台不支持该能力（如 Serverless 平台调用定时刷新） | 禁用对应 UI 入口 |
| `502` | 上游视频平台/数据源异常导致执行失败 | 可短暂重试或故障转移至备用节点 |
| `504` | 上游源或匹配执行超时 | 放宽超时或故障转移至备用节点 |

### 2.2 缓存与限流机制

- **缓存优先不计限流**：`GET /api/v2/comment/:id` 与 `GET /api/v2/comment?url=` 命中内存缓存时直接返回，**不计入**单 IP 每分钟限流次数。
- **并发请求合并（Singleflight）**：同一关键词的并发 `searchAnime`、同一分集 URL 的并发单源或子源弹幕拉取会自动合并为 1 次上游请求，降低触发源站风控风险。
- **单源并发短超时**：搜番阶段每个数据源受 `SOURCE_SEARCH_TIMEOUT`（默认 `4000ms`）独立约束，慢源超时会被优雅跳过，不阻塞已成功返回的其他平台。

---

## 3. 核心弹幕接口

### 3.1 `GET /api/config` — 节点配置与能力协商

用于客户端**连通性测速、Token 校验以及协议能力协商**。即使服务端配置了自定义 `TOKEN`，无 Token 访问 `GET /api/config` 也会返回 `200` 及完整的 `capabilities` 对象（敏感环境变量会被脱敏）；携带正确 Token 时返回完整权限视图。

#### 响应示例（节选）

```json
{
  "message": "Welcome to the LogVar Danmu API server",
  "version": "1.22.0",
  "capabilities": {
    "protocolVersion": "2.1",
    "structuredMatch": true,
    "providerIdMatch": true,
    "softPlatformWeighting": true,
    "episodeMeta": true,
    "durationFilter": true,
    "timelineAlign": true,
    "sourceBreakdown": true,
    "chConvert": true
  },
  "hasAdminToken": true,
  "envs": { "...": "..." }
}
```

#### `capabilities` 字段说明

| 字段 | 类型 | 含义 |
| :--- | :--- | :--- |
| `protocolVersion` | `string` | 协议版本号，当前为 `"2.1"` |
| `structuredMatch` | `boolean` | `POST /api/v2/match` 支持结构化元数据与无 `fileName` 调用 |
| `providerIdMatch` | `boolean` | 支持通过 `providerIds`（TMDB/IMDb/TVDB/豆瓣/Bangumi）扩展别名、季副标题与绝对集号 |
| `softPlatformWeighting` | `boolean` | `preferredPlatform` / `@platform` 默认软加权自动降级，支持 `strictPlatform: true` 硬过滤 |
| `episodeMeta` | `boolean` | `match` / `search/anime` / `bangumi/:id` 返回结构化摘要字段 |
| `durationFilter` | `boolean` | `comment/:id` 支持 `targetDuration` 时长门限过滤异构子源 |
| `timelineAlign` | `boolean` | 支持聚合弹幕波峰互相关偏移估计与 `suggestedOffset` 输出 |
| `sourceBreakdown` | `boolean` | `comment` JSON 响应附带 `sources[]` 来源明细 |
| `chConvert` | `boolean` | `comment` 支持请求级 `chConvert=0\|1\|2` 简繁转换 |

---

### 3.2 `POST /api/v2/match` — 自动匹配（结构化 + 兼容 `fileName`）

根据客户端提供的媒体元数据或文件名，在多平台并发检索、多维综合打分（标题、季号、媒体类型、分集时长、年份、外部 ID 别名、平台偏好、已知弹幕数）后，返回按置信度降序排列的最佳匹配候选。

#### 请求体（JSON）

> **必填约束**：`fileName` 与 `title` **至少提供其一**。若同时传入，显式结构化字段优先于 `fileName` 正则解析结果。所有 v2.1 字段均为可选。

| 字段 | 类型 | 必填 | 说明 |
| :--- | :--- | :--- | :--- |
| `fileName` | `string` | 二选一 | 原始文件名或路径，支持 Emby 命名（如 `庆余年 (2019) - S02E01.mkv`）、字幕组标签（`[ANi] 鬼灭之刃 - 03.mp4`）及 `@platform` 平台偏好后缀 |
| `title` | `string` | 二选一 | 清洗后的主标题（如 `"三体"`） |
| `originalTitle` | `string` | 否 | 原语言标题/英文标题（如 `"Three-Body"`、`"鬼滅の刃"`），用于跨语言别名交叉打分与未命中时的自动回退召回 |
| `mediaType` | `string` | 否 | 媒体类型：`"episode"` \| `"tv"` \| `"series"` \| `"anime"` \| `"movie"` \| `"variety"` \| `"short_drama"`。传 `"movie"` 时强制走电影模式，传 `"episode"` 时强排斥同名电影/OVA |
| `year` | `number` | 否 | 首播年/上映年（如 `2023`）。第 1 季与电影用于区分同名翻拍；第 2 季及以上自动规避 Emby 携带 S01 首播年的年份陷阱 |
| `seasonYear` | `number` | 否 | 当前季的真实播出年份（优先于 `year` 用于 S2+ 续季比对） |
| `season` | `number` | 否 | 季号（正整数，`0` 表示特别篇/SP） |
| `seasonName` | `string` | 否 | 季副标题（如 `"柱训练篇"`、`"游郭篇"`） |
| `episode` | `number` | 否 | 目标集号（正整数） |
| `episodeEnd` | `number` | 否 | 合集/多集连播的结束集号（可选，预留上下文） |
| `episodeCount` | `number` | 否 | 当季总集数（辅助区分单季与全季合集） |
| `videoDuration` | `number` | 否 | 本地视频时长（**秒**，如 `2715`；兼容旧字段 `videoDurationSeconds` / `duration` / `runtimeSeconds` / `runTimeTicks`）。用于粗粒度类型推断与**分集级精确时长重排**（区分删减版、未删减版、预告片与错集） |
| `providerIds` | `object` | 否 | 外部媒体库 ID 集合，支持键：`tmdb`、`imdb`、`tvdb`、`douban`、`bangumi`（字符串或数字）。服务端优先查本地 Bangumi Data 倒排索引，并按配置查 TMDB / 豆瓣解析中文译名、别名、各季副标题及绝对集号映射 |
| `preferredPlatform` | `string` | 否 | 期望优先平台，支持规范名（`bilibili`、`qq`、`iqiyi`、`youku`、`mgtv`、`bahamut` 等）及旧别名（`bilibili1`、`qiyi`、`imgo`、`tencent`），优先级高于 `fileName` 里的 `@platform` |
| `strictPlatform` | `boolean` | 否 | 默认 `false`（**软加权 + 自动降级**：首选平台无版权或已知 0 弹幕时自动降级到其他平台最优正片）；设为 `true` 时做严格硬过滤 |
| `maxMatches` | `number` | 否 | 最多返回候选条数，范围 `1~10`（未传时取服务端环境变量 `MATCH_MAX_RESULTS`，默认 `1`） |
| `timeoutMs` | `number` | 否 | 本次请求的单源搜索超时预算（毫秒，覆盖服务端默认 `SOURCE_SEARCH_TIMEOUT`） |

#### 请求示例

```json
{
  "fileName": "三体 S01E01",
  "title": "三体",
  "originalTitle": "Three-Body",
  "mediaType": "episode",
  "year": 2023,
  "season": 1,
  "episode": 1,
  "videoDuration": 2715,
  "providerIds": {
    "tmdb": "114472",
    "imdb": "tt20242042",
    "tvdb": "402026",
    "douban": "26647087"
  },
  "preferredPlatform": "qq",
  "strictPlatform": false,
  "maxMatches": 5
}
```

#### 响应示例

```json
{
  "errorCode": 0,
  "success": true,
  "errorMessage": "",
  "isMatched": true,
  "matches": [
    {
      "episodeId": 10001,
      "animeId": 81002,
      "animeTitle": "三体(2023)【电视剧】from tencent",
      "episodeTitle": "【qq】 第1集 科学边界",
      "type": "电视剧",
      "typeDescription": "电视剧",
      "shift": 0,
      "imageUrl": "https://...",
      "url": "https://v.qq.com/x/cover/santi/ep1.html",
      "platform": "qq",
      "episodeNumber": 1,
      "episodeType": "main",
      "videoDuration": 2718,
      "commentCount": 120,
      "confidence": 0.92
    }
  ]
}
```

#### `matches[]` 字段说明

| 字段 | 类型 | 说明 |
| :--- | :--- | :--- |
| `episodeId` | `number` | 分集弹幕 ID，用于调用 `GET /api/v2/comment/:episodeId` |
| `animeId` | `number` | 番剧/剧集 ID，可用于调用 `GET /api/v2/bangumi/:animeId` 缓存整剧分集，实现切下集零搜索 |
| `animeTitle` | `string` | 剧集显示标题 |
| `episodeTitle` | `string` | 分集显示标题 |
| `type` / `typeDescription` | `string` | 作品类型与类型描述 |
| `shift` | `number` | 弹幕偏移（秒，通常为 `0`） |
| `imageUrl` | `string` | 封面图链接 |
| `url` | `string` | 源站播放链接（或聚合链接） |
| `platform` | `string` | **v2.1 新增**：规范平台名（如 `"qq"`、`"bilibili"`、`"iqiyi"`，聚合源以 `&` 连接如 `"bilibili&qq"`） |
| `episodeNumber` | `number \| null` | **v2.1 新增**：规范化正片数字集号，非正片为 `null` |
| `episodeType` | `string` | **v2.1 新增**：`"main"` \| `"preview"` \| `"extra"` \| `"sp"` \| `"ova"` |
| `videoDuration` | `number \| null` | **v2.1 新增**：单集时长（秒），若源站列表已提供或缓存命中则直接返回，未知为 `null` |
| `commentCount` | `number \| null` | **v2.1 新增**：若该分集弹幕在服务端缓存中已知条数则直接返回，未缓存为 `null` |
| `confidence` | `number` | **v2.1 新增**：`0 ~ 1` 匹配置信度得分 |
| `isFavorite` | `boolean` | 可选，命中永久收藏缓存时为 `true` |

---

### 3.3 `GET /api/v2/search/anime` — 搜索番剧/剧集与链接解析

按关键词搜索所有已启用数据源，也支持直接传入单个或多个（空格分隔）视频播放链接进行手动链接解析（支持 `@秒数` / `@%秒数` 尾部偏移语法）。

#### 查询参数

| 参数 | 类型 | 必填 | 说明 |
| :--- | :--- | :--- | :--- |
| `keyword` | `string` | 是 | 搜索关键词（自动做全半角与零宽字符归一，以及按配置繁转简）；或视频播放链接 |
| `season` | `number` | 否 | 目标季号（可选，辅助部分源做季预过滤与跨季扩展） |
| `episode` | `number` | 否 | 目标集号（可选） |

#### 响应示例

```json
{
  "errorCode": 0,
  "success": true,
  "errorMessage": "",
  "animes": [
    {
      "animeId": 81101,
      "bangumiId": "81101",
      "animeTitle": "鬼灭之刃 第二季(2021)【动漫】from bilibili",
      "type": "动漫",
      "typeDescription": "动漫",
      "imageUrl": "https://...",
      "startDate": "2021-12-05T00:00:00.000Z",
      "episodeCount": 11,
      "rating": 0,
      "isFavorited": true,
      "source": "bilibili",
      "year": 2021,
      "seasonNumber": 2,
      "totalEpisodes": 11,
      "platforms": ["bilibili"],
      "aliases": ["鬼灭之刃 游郭篇", "Demon Slayer S2"]
    }
  ]
}
```

**v2.1 新增摘要字段**：`year` (`number | null`)、`seasonNumber` (`number | null`)、`totalEpisodes` (`number`)、`platforms` (`string[]`)、`aliases` (`string[]`)。

---

### 3.4 `GET /api/v2/search/episodes` — 按剧名与集号搜索分集

组合执行搜番与分集列表过滤，直接返回匹配剧集及过滤后的分集摘要。

#### 查询参数

| 参数 | 类型 | 必填 | 说明 |
| :--- | :--- | :--- | :--- |
| `anime` | `string` | 是 | 剧名关键词 |
| `episode` | `string` | 否 | `"movie"`（仅保留电影/剧场版）或纯数字集号（如 `"5"`），留空返回全部分集 |

#### 响应示例

```json
{
  "errorCode": 0,
  "success": true,
  "errorMessage": "",
  "animes": [
    {
      "animeId": 81002,
      "animeTitle": "三体(2023)【电视剧】from tencent",
      "type": "电视剧",
      "typeDescription": "电视剧",
      "episodes": [
        {
          "episodeId": 10001,
          "episodeTitle": "【qq】 第1集 科学边界",
          "url": "https://v.qq.com/x/cover/santi/ep1.html"
        }
      ]
    }
  ]
}
```

---

### 3.5 `GET /api/v2/bangumi/:animeId` — 获取番剧详情与分集列表

获取指定 `animeId`（或 `bangumiId`）的完整分集列表。服务端在构建分集时会自动提取主流平台原生时长、识别预告/花絮/SP/OVA，并对长剧集运行**正片中位数异常短时长检测**（避免预告片伪装正片）。

#### 路径参数

- `animeId`：来自 `/api/v2/search/anime` 或 `/api/v2/match` 返回的 `animeId` / `bangumiId`。

#### 响应示例

```json
{
  "errorCode": 0,
  "success": true,
  "errorMessage": "",
  "bangumi": {
    "animeId": 81101,
    "bangumiId": "81101",
    "animeTitle": "测试剧集 第二季(2024)【动漫】from bilibili",
    "imageUrl": "https://...",
    "isOnAir": true,
    "airDay": 1,
    "isFavorited": true,
    "rating": 0,
    "type": "动漫",
    "typeDescription": "动漫",
    "seasons": [
      {
        "id": "season-81101",
        "airDate": "2024-04-01T00:00:00.000Z",
        "name": "Season 1",
        "episodeCount": 2
      }
    ],
    "episodes": [
      {
        "seasonId": "season-81101",
        "episodeId": 8110101,
        "episodeTitle": "【bilibili1】 第1话",
        "episodeNumber": "1",
        "parsedEpisodeNumber": 1,
        "episodeType": "main",
        "platform": "bilibili",
        "videoDuration": 1440,
        "commentCount": null,
        "airDate": "2024-04-01T00:00:00.000Z",
        "url": "https://www.bilibili.com/bangumi/play/ep901"
      },
      {
        "seasonId": "season-81101",
        "episodeId": 8110102,
        "episodeTitle": "【bilibili1】 PV1 预告",
        "episodeNumber": "2",
        "parsedEpisodeNumber": null,
        "episodeType": "preview",
        "platform": "bilibili",
        "videoDuration": 90,
        "commentCount": null,
        "airDate": "2024-04-01T00:00:00.000Z",
        "url": "https://www.bilibili.com/bangumi/play/ep902"
      }
    ]
  }
}
```

> **向下兼容说明**：`episodes[].episodeNumber` 保持 `string` 类型以兼容弹弹play 生态既有客户端；客户端需要规范化正片数字集号时请读取 `parsedEpisodeNumber`（非正片为 `null`）。

---

### 3.6 `GET /api/v2/comment/:commentId` — 按分集 ID 拉取弹幕

拉取指定 `episodeId`（即 `commentId`）的弹幕数据，支持多源聚合时长门限过滤、按需关闭关联源聚合、请求级简繁转换与分片列表模式。

#### 查询参数

| 参数 | 类型 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `format` | `string` | `DANMU_OUTPUT_FORMAT`（默认 `json`） | 输出格式：`json`、`xml`、`artplayer.json`、`baha.json`、`bili.xml`、`danuni.json`、`danuni.binpb`、`ddplay.json`、`dplayer.json`、`vod.json` |
| `duration` | `boolean` | `false` | 传 `true` 或 `1` 且返回 JSON 时，在响应顶层附带 `videoDuration`（秒，获取不到为 `0`） |
| `targetDuration` | `number` | 无 | **v2.1 新增**：客户端本地片源时长（秒）。多源聚合前按时长门限 `min(90s, max(30s, 8%))` 自动剔除异构时长副源，防止双时间轴弹幕重影（全员超限时保底保留最接近的唯一有数据源） |
| `withRelated` | `boolean` | `true` | **v2.1 新增**：设为 `false` 或 `0` 时，聚合源仅拉取首个主源弹幕，不合并关联副源 |
| `chConvert` | `0 \| 1 \| 2` | 服务端配置 | **v2.1 新增**：请求级简繁转换覆盖：`0` 不转换、`1` 繁转简、`2` 简转繁（不影响服务端原始缓存） |
| `segmentflag` | `boolean` | `false` | 传 `true` 或 `1` 时返回分片列表 `segmentList`，配合 `POST /api/v2/segmentcomment` 按需拉片 |

#### JSON 响应示例（`format=json&duration=true&targetDuration=1440&chConvert=1`）

```json
{
  "count": 1248,
  "comments": [
    {
      "cid": 1,
      "p": "10.50,1,16777215,[bilibili]",
      "m": "前方高能"
    }
  ],
  "videoDuration": 1445,
  "suggestedOffset": 0,
  "sources": [
    {
      "platform": "bilibili",
      "videoDuration": 1445,
      "count": 1248,
      "offsetSec": 0,
      "included": true
    },
    {
      "platform": "qq",
      "videoDuration": 1620,
      "count": 850,
      "offsetSec": 0,
      "included": false,
      "filterReason": "duration_mismatch"
    }
  ]
}
```

#### `sources[]` 与 `suggestedOffset` 说明

- `sources[]`（仅 `format=json` 且非分片模式返回）：
  - `platform`：规范平台名
  - `videoDuration`：该子源时长（秒，未知为 `null`）
  - `count`：该子源抓取到的原始弹幕数
  - `offsetSec`：已应用到该子源的累计时间偏移（秒，含手动 `@偏移`、`DANMU_OFFSET`、自动对齐偏移）
  - `included`：是否已合入最终 `comments`
  - `filterReason`（可选）：被剔除原因，目前为 `"duration_mismatch"`
  - `suggestedOffset`（可选）：波峰互相关检测到的副源相对主源时间偏移估计值（秒）
- `suggestedOffset`（响应顶层，仅检测到非零偏移时返回）：首个非零副源偏移估计值，供客户端向用户展示或一键校准（当服务端开启 `AUTO_TIMELINE_ALIGN=true` 且置信度 `>= 0.65` 时会自动完成对齐）。

---

### 3.7 `GET /api/v2/comment?url=` — 按视频链接直拉弹幕

无需先搜番，直接粘贴主流视频网站单集播放页 URL 拉取弹幕（同时兼容路径 `/api/v2/extcomment?url=...`）。

#### 查询参数

| 参数 | 类型 | 必填 | 说明 |
| :--- | :--- | :--- | :--- |
| `url` | `string` | 是 | `http://` 或 `https://` 视频播放页链接（或 `local:<resourceKey>`）；支持链接尾部附加 `@秒数` / `@%秒数` 偏移 |
| `format` | `string` | 否 | 输出格式，同 `3.6` |
| `duration` | `boolean` | 否 | 传 `true` / `1` 且返回 JSON 时附带 `videoDuration`（秒） |
| `chConvert` | `0 \| 1 \| 2` | 否 | 请求级简繁转换，同 `3.6` |
| `segmentflag` | `boolean` | 否 | 是否返回分片列表 |

#### 响应示例

```json
{
  "errorCode": 0,
  "success": true,
  "errorMessage": "",
  "count": 532,
  "comments": [
    { "cid": 1, "p": "12.30,1,16777215,[qq]", "m": "弹幕内容" }
  ],
  "videoDuration": 2715,
  "sources": [
    {
      "platform": "qq",
      "videoDuration": 2715,
      "count": 532,
      "offsetSec": 0,
      "included": true
    }
  ]
}
```

---

### 3.8 `POST /api/v2/segmentcomment` — 拉取单分片弹幕

配合 `segmentflag=true` 使用，请求体直接传入 `segmentList` 中的单个分片对象。

- **查询参数**：`format`（同 `3.6`）
- **请求体（JSON）**：`{ "type": "qq", "segment_start": 0, "segment_end": 300, "url": "..." }`
- **响应**：返回该分片的格式化弹幕（`{ "count": ..., "comments": [...] }` 或 XML）

---

## 4. 扩展与管理接口速查

### 4.1 FongMi 影视弹幕接口

| 方法与路径 | 参数 | 说明 |
| :--- | :--- | :--- |
| `GET \| POST /api/v2/fongmi/danmaku` | `name`（剧名）、`episode`（集号/日期）、`format` | FongMi 影视客户端专用接口，内置剧名/集号/综艺日期清洗 |
| `GET \| POST /danmaku` | 同上 | 短路径别名（兼容部分客户端重复拼接 `/danmaku/api/v2/fongmi/danmaku`） |

### 4.2 永久收藏缓存接口

> 均同时支持 `/api/v2/favorite/*` 与 `/api/favorite/*`。`GET list` 公开只读；写操作受 `TOKEN` / `FAVORITE_REQUIRE_ADMIN` 保护。

| 方法与路径 | 请求体 | 说明 |
| :--- | :--- | :--- |
| `GET /api/v2/favorite/list` | 无 | 获取永久收藏列表与 `favoriteSupported` 状态 |
| `POST /api/v2/favorite/add` | `{ "keyword": "火影忍者" }` 或 `{ "fileName": "火影忍者 S01E01" }` | 将整组搜番结果写入永久收藏缓存 |
| `POST /api/v2/favorite/refresh` | `{ "keyword": "火影忍者" }` | 绕过缓存强制重新拉取并刷新收藏 |
| `POST /api/v2/favorite/schedule` | `{ "keyword": "...", "schedule": { "frequency": "daily"\|"weekly", "time": "03:00", "weekday": 1 } \| null }` | 设置或关闭定时刷新（仅 Node/Docker 部署支持，Serverless 返回 `501`） |
| `POST /api/v2/favorite/remove` | `{ "keyword": "火影忍者" }` | 删除收藏及对应搜索缓存 |

### 4.3 本地弹幕管理接口

> 均同时支持 `/api/v2/local-danmu/*` 与 `/api/local-danmu/*`。需 `TOKEN` 或 `ADMIN_TOKEN`；上传、修改、删除默认需 `ADMIN_TOKEN`（配置 `LOCAL_DANMU_NOT_REQUIRE_ADMIN=true` 后普通 `TOKEN` 可操作）。

| 方法与路径 | 参数 / Body | 说明 |
| :--- | :--- | :--- |
| `POST /api/v2/local-danmu/upload` | `multipart/form-data`: `file`（≤10MB，支持 XML/JSON 等）、`title`、`year`、`type`（`tv`\|`movie`）、`season`、`episode` | 上传并解析本地弹幕文件 |
| `GET /api/v2/local-danmu/list` | 无 | 列出全部本地弹幕资源及按剧季分组 `groups` |
| `GET /api/v2/local-danmu/:resourceKey` | 路径参数 `resourceKey` | 获取单条本地弹幕元数据 |
| `PATCH /api/v2/local-danmu/:resourceKey` | `{ "scope": "resource"\|"group", ... }` | 修改单集或整季分组元数据 |
| `DELETE /api/v2/local-danmu/:resourceKey` | 路径参数 `resourceKey` | 删除本地弹幕资源 |

### 4.4 运维、日志与系统配置接口

| 方法与路径 | 说明 |
| :--- | :--- |
| `GET /` | 内置 Web 管理后台 UI（配置预览、日志查看、弹幕测试、收藏与本地弹幕管理） |
| `GET /api/logs` / `POST /api/logs/clear` | 查看最近 500 行服务日志 / 清空日志缓冲 |
| `GET /api/reqrecords` | 获取最近接口请求记录与今日请求数 |
| `GET /api/cache/animes` | 查看当前内存中的 `animes` 缓存 |
| `POST /api/cache/clear` | 清理缓存（支持空 body 全量清理，或传 `{ "items": ["searchCache", "commentCache", "animes", "bangumiData", ...] }` 按项清理） |
| `POST /api/env/set` \| `/api/env/add` \| `/api/env/del` | 动态修改、新增、删除环境变量配置 |
| `POST /api/deploy` | 触发平台重新部署（Node/Docker 环境下配置自动热生效） |
| `GET /api/cookie/status` \| `POST /api/cookie/qr/generate` \| `qr/check` \| `verify` \| `save` | 视频源 Cookie 状态检测、扫码登录与校验保存 |
| `POST /api/ai/verify` / `POST /api/nipaplay/verify` | 验证 AI 模型或弹弹play 账号连通性 |
| `POST /api/debug/forward-trace` | Forward Widget 远程调试日志上报（必须显式携带 Token，请求体 ≤ 64KB） |

---

## 5. 附录：枚举规范与关键环境变量

### 5.1 规范平台名映射表

v2.1 接口响应中的 `platform` / `platforms[]` / `sources[].platform` 统一输出**外部规范平台名**；请求入参 `preferredPlatform` 与 `@platform` 同时兼容所有别名：

| 响应规范名 | 兼容的请求输入别名 |
| :--- | :--- |
| `bilibili` | `bilibili`、`bilibili1`、`bili`、`b站` |
| `qq` | `qq`、`tencent`、`tx`、`腾讯` |
| `iqiyi` | `iqiyi`、`qiyi`、`爱奇艺` |
| `youku` | `youku`、`优酷` |
| `mgtv` | `mgtv`、`imgo`、`mango`、`芒果` |
| `bahamut` | `bahamut`、`baha`、`gamer`、`巴哈姆特` |
| `migu` / `sohu` / `leshi` / `xigua` / `renren` / `hanjutv` / `maiduidui` / `aiyifan` / `hongguo` / `dandan` / `animeko` / `local` / `custom` / `other` | 原名直接匹配 |

### 5.2 分集类型 `episodeType` 枚举

| 值 | 含义 | 默认是否参与 `match` 自动匹配 |
| :--- | :--- | :--- |
| `main` | 正片 | 是 |
| `preview` | 预告、先导片、抢先看、PV、片花，以及时长远短于同剧正片中位数的短片 | 否（自动排除） |
| `extra` | 花絮、彩蛋、幕后、特辑、加更、纯享、专访、OP/ED、MV | 否（自动排除） |
| `sp` | 特别篇、特番、番外、总集篇 | 仅当 `season === 0` 或标题含 SP/番外时参与 |
| `ova` | OVA / OAD | 仅当 `season === 0` 或标题含 OVA 时参与 |

### 5.3 JSON 弹幕对象格式

```json
{
  "cid": 1,
  "p": "12.34,1,16777215,[bilibili]",
  "m": "弹幕正文"
}
```

- `cid`：单次响应内递增 ID
- `p`：逗号分隔的 4 段属性：`<出现时间(秒)>,<模式(1滚动/4底部/5顶部)>,<十进制RGB颜色>,<来源标识>`
- `m`：弹幕文本

### 5.4 与客户端匹配体验最相关的服务端环境变量

| 环境变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `SOURCE_SEARCH_TIMEOUT` | `4000` | 单数据源并发搜索超时预算（毫秒），防止单个慢源拖垮整次匹配 |
| `MATCH_MAX_RESULTS` | `1` | `POST /api/v2/match` 默认返回候选数上限（客户端传 `maxMatches` 可按请求覆盖） |
| `MATCH_USE_TMDB_META` | `true` | 是否使用 TMDB 元数据增强季副标题与合集绝对集号映射（需配 `TMDB_API_KEY`） |
| `AI_MATCH_MODE` | `always` | AI 精排策略：`always` / `ambiguous`（仅低分或近分多候选触发，推荐省成本提速） / `off` |
| `AUTO_TIMELINE_ALIGN` | `false` | 多源无弹弹play基准时是否自动按波峰互相关结果平移副源时间轴（关闭时仍返回 `suggestedOffset`） |
| `SEARCH_CACHE_MINUTES` | `1` | 搜番结果内存缓存分钟数 |
| `COMMENT_CACHE_MINUTES` | `5` | 弹幕内存缓存分钟数 |
| `RATE_LIMIT_MAX_REQUESTS` | `3` | 单 IP 每分钟未命中缓存的弹幕请求上限（`0` 表示关闭限流） |
