# 技术方案：素材组合筛选、排序分页与 CSV 导出

> 对应题目：`README.md`（AI 应用开发工程师测试题：素材检索与结果导出）
> 基线：`main` @ `3aa137c`（Keepstack：FastAPI + SQLite/FTS5 + 原生 JS）
> 说明：`web/app.js` 已有一份未提交的时间请求超时/错误提示改动，开工前先确认归属（提交或 stash），避免混入作业提交。

---

## 1. 任务要做什么（需求拆解）

要改造现有 Keepstack 素材管理应用，支撑这条业务链路：

> 在某集合中搜索 `harbor`，同时带 `approved` + `campaign` 标签，排除 `internal` 标签 → 按创建时间排序 → 分页浏览 → 导出**全部**匹配结果 CSV。

四块交付物：

| # | 能力 | 关键点 |
|---|------|--------|
| 1 | 组合筛选 | 关键词（FTS 原语义，空白=不限）、集合（可选）、包含标签（AND，多值）、排除标签（OR，任一命中即排除）、媒体类型（保留并作用于导出）；条件取交集；仅 `active`；标签完整名称匹配、沿用大写转小写；重复标签幂等；同一标签既包含又排除 → 空结果；页面展示生效条件、可修改/清除 |
| 2 | 排序与分页 | 创建时间升/降序，**有关键词时也服从所选排序**；上一页/下一页 + 总数；稳定排序（相同 `created_at` 不跨页重复/遗漏）；改条件回第一页；快速切换以最新条件为准；空结果/加载失败/非法分页/特殊字符妥善处理 |
| 3 | CSV 导出 | 当前搜索页入口；导出全部匹配、筛选与排序和列表一致、不受当前页限制；列含 `uuid,title,description,filename,media_type,tags,created_at`；中文/逗号/引号/换行安全；零结果仍有表头；沿用登录鉴权；页面可下载、失败有提示；仅清单不含文件 |
| 4 | 改后一致 | 通过已有入口改标题/描述/标签后，下一次查询与导出立即反映 |
| 5 | 验证与交付 | 自动化测试覆盖组合筛选、多页、相同创建时间、导出一致性、改后查询；可复现数据；`SUBMISSION.md`；保留上游历史、不 squash/rebase |

范围外：语义搜索（可隐藏入口）、相关性优化、新权限体系、异步导出、实时订阅、线上部署、跨请求快照。

---

## 2. 现状问题清单（读代码定位）

| 位置 | 现状 | 影响 |
|------|------|------|
| `keepstack/search.py:62-65` | 单标签 `tag` 用 JOIN 实现 | 不支持多标签 AND / 排除 |
| `keepstack/search.py:71` | `ORDER BY bm25(asset_fts)` 覆盖 `sort` | 有关键词时排序选项失效（违反需求 2） |
| `keepstack/search.py:19-24, 78` | 仅按 `created_at` / `title` 排，无 tie-break | 相同 `created_at` 跨页可能重复/遗漏 |
| `keepstack/search.py:33-44` | 仅 `limit/offset`，无 `page` 概念、无参数校验 | 非法分页（负数/0/超大/非整数）未处理 |
| `keepstack/app.py:176-190` | `list_assets` 参数已暴露 `tag/collection_id/media_type/sort` | 可扩展，但缺 include/exclude 与导出路由 |
| `keepstack/app.py:200` | `GET /api/assets/{uuid}` 通配单段路径 | 新增导出路由**必须注册在它之前**，否则 `export.csv` 被当 uuid |
| `keepstack/app.py:240,304,317` | PATCH 资产、增删标签后调用 `reindex_fts` | 改后一致性基础已有；但 `description` 不在 `_card()`，需在导出查询单独取 |
| `keepstack/search.py:29` | `_fts_query` 过滤非字母数字，纯符号/空白得到空串 | 空串仍会走 `MATCH ''` 报错，需把"无有效词项"按不限制关键词处理 |
| `web/app.js:109-120` | 固定 `limit=120`，无分页；`tag` 单选；无错误处理；无条件展示；导出缺失 | 前端需重做筛选区 + 分页 + 导出 |
| `web/app.js:104-106` | 防抖输入、无请求竞态处理 | 快速切换可能旧响应覆盖新结果 |
| `web/index.html:34-37` | 暴露 Semantic 模式 | 题目允许隐藏，只保留关键词 |
| `keepstack/seed.py` | 24 条种子数据、无 harbor/approved/campaign 场景 | 需补可复现验收数据（测试 fixture + 可选 seed 增强） |

---

## 3. 总体设计

**核心原则：一个查询构造器，列表、总数、导出三处共用。** 避免"列表一套 SQL、导出另一套"导致不一致。

```
           ┌──────────────────────────────┐
  HTTP ───▶│ build_asset_query(...)       │──▶ (where_sql, params, order_sql)
           └──────────────┬───────────────┘
                          │
        ┌─────────────────┼──────────────────┐
        ▼                 ▼                  ▼
   COUNT(*)          分页 SELECT         导出 SELECT + tags 聚合
   total         items(当前页)        iter rows → CSV 流式输出
```

- 分层：`search.py` 负责参数规范化 + SQL 构造 + 列表/导出数据访问；`app.py` 只做参数接收、鉴权、CSV 响应；`web/` 负责状态、展示、下载。
- 不新增依赖（CSV 用标准库 `csv`，测试用已有 `pytest` + `httpx`/`TestClient`）。
- 不新增表、不改 schema；仅利用已有索引，必要时补复合索引（可选）。

---

## 4. 后端设计

### 4.1 查询参数契约（`GET /api/assets`）

| 参数 | 类型 | 默认 | 说明 |
|------|------|------|------|
| `q` | str | `""` | 关键词；`strip()` 后为空或清洗后无有效词项 → 不加 FTS 条件 |
| `collection_id` | int? | 无 | 集合 ID；空/不传 = 不限 |
| `include_tags` | str 重复或逗号分隔 | 无 | 含全部；`include_tags=approved&include_tags=campaign`；去空、trim、lower、去重 |
| `exclude_tags` | str 重复或逗号分隔 | 无 | 排除任一；同上规范化 |
| `media_type` | str? | 无 | 保留现有 |
| `sort` | enum | `newest` | `newest`/`oldest`（主验收）；`name`/`largest` 保留；未知值回退 `newest` 或 422（选回退并记录） |
| `page` | int ≥1 | `1` | 非法 → 422 |
| `page_size` | int 1..100 | `24` | 非法 → 422 |
| `limit`/`offset` | int | — | 兼容旧调用方与现有测试；`page` 优先，两者互斥时以 `page` 为准 |
| `mode` | str | `keyword` | 保留参数；`semantic` 入口在前端隐藏 |

参数解析放在 `search.py`（或轻量 `query.py`）的 `normalize_filters()`，App 层用 FastAPI `Query(ge=1)` 做基础校验并捕获解析错误返回 422；**不在 SQL 里拼用户字符串**，全部参数化。

标签解析：`_parse_tags(value)` 支持重复 query key 和逗号分隔两种风格，`value.strip().lower()`，忽略空串，保序去重。

### 4.2 组合筛选 SQL

用 `EXISTS` / `NOT EXISTS` 子查询而不是多表 JOIN，避免一素材多标签时行放大、COUNT 重复：

```sql
-- 基础
WHERE a.status = 'active'
  [AND a.media_type = ?]
  [AND a.id IN (SELECT rowid FROM asset_fts WHERE asset_fts MATCH ?)]        -- 关键词
  [AND EXISTS (SELECT 1 FROM collection_assets ca
               WHERE ca.asset_id = a.id AND ca.collection_id = ?)]            -- 集合
  -- 包含全部（去重后 N 个）：
  AND a.id IN (
      SELECT at.asset_id FROM asset_tags at JOIN tags t ON t.id = at.tag_id
      WHERE t.name IN (?, ?, ...)
      GROUP BY at.asset_id
      HAVING COUNT(DISTINCT t.name) = ?
  )
  -- 排除任一：
  AND NOT EXISTS (
      SELECT 1 FROM asset_tags at JOIN tags t ON t.id = at.tag_id
      WHERE at.asset_id = a.id AND t.name IN (?, ?)
  )
```

- **冲突短路**：规范化后 `include ∩ exclude` 非空 → 直接返回 `total=0, items=[]`（并让导出输出仅表头），不必查库。
- 重复标签：`IN` + `COUNT(DISTINCT)` 天然幂等。
- 大小写：写入时标签已统一 `strip().lower()`（`app.py:296`、`ingest.py:24`），查询侧再 lower 一次。
- 媒体类型/集合无匹配：自然返回空，不特判。
- 关键词特殊字符：沿用 `_fts_query` 清洗规则；若清洗后为空串，视为"不限制关键词"（而非 `MATCH ''` 报错）。

### 4.3 排序稳定性

```python
ORDER_BY = {
    "newest": "a.created_at DESC, a.id DESC",
    "oldest": "a.created_at ASC, a.id ASC",
    "name":   "a.title ASC, a.id ASC",
    "largest":"a.size DESC, a.id DESC",
}
```

- `id` 唯一，保证全序 → 相同 `created_at` 下分页不重不漏。
- **移除** `bm25` 覆盖排序的行为（需求明确"有关键词时也遵守所选排序"）；相关性排序不在验收范围。
- `created_at` 为 `now_iso()` UTC ISO 字符串（`audit.py:16`），字典序等价时间序；若存在带/不带时区的历史脏数据需说明（种子与入库均同一函数生成，可接受）。

### 4.4 分页

- `total` 与 `items` 在同一线程连接中执行；为减少"计数与分页之间不一致"窗口，用 `BEGIN` 读事务包住两条 SELECT（成本几乎为零，数据不变验收也稳）。
- 响应增加：`page`, `page_size`, `total`, `total_pages`（`ceil(total/page_size)`，0 条时 0 或 1，约定返回 0 并前端显示 "0 / 0"），`items`, `facets`。
- 非法参数：`page=0/-1/abc`、`page_size=0/1000/abc` → FastAPI 422 JSON；前端构造 URL 用整数并 clamp，且把非 2xx 渲染为错误态。
- 请求页超出末页：返回空 `items`、正确 `total`，不报错。
- `facets`：沿用现有全局统计（不与当前筛选联动），按题目要求**不标为当前匹配数**——前端统计文案改为 "All assets"，匹配数单独来自 `total`。

### 4.5 CSV 导出

- 路由：`GET /api/assets/export.csv`，**注册在 `/api/assets/{uuid}` 之前**；`Depends(require_user)` 复用现有 Bearer 鉴权。
- 查询：`search.export_rows(filters)`，与列表共用 `_build_query()` 的 where/order，**不传 limit/offset**；一次查询取全量行，附带 tags：
  ```sql
  SELECT a.uuid, a.title, a.description, a.filename, a.media_type, a.created_at,
         (SELECT GROUP_CONCAT(t.name, ';')
            FROM (SELECT t2.name FROM asset_tags at2 JOIN tags t2 ON t2.id = at2.tag_id
                  WHERE at2.asset_id = a.id ORDER BY t2.name) t
         ) AS tags
  FROM assets a WHERE <same where> ORDER BY <same order>
  ```
  tags 用 `;` 连接、按名称排序（格式写入 `SUBMISSION.md` 与接口文档）。`description` 允许 NULL → 输出空串。
- CSV 生成（标准库 `csv.writer`，`lineterminator="\r\n"`，默认最小引用，自动处理逗号/引号/换行）：
  - 编码 `utf-8-sig`（带 BOM，Excel 直接打开中文不乱码）；表头固定 `uuid,title,description,filename,media_type,tags,created_at`，零结果也输出表头；
  - 响应 `Content-Type: text/csv; charset=utf-8`，`Content-Disposition: attachment; filename="keepstack-assets-<UTC时间戳>.csv"`（ASCII 文件名避免头编码问题）；
  - 数据量预期为清单级（可控内存），用 `StreamingResponse` + 生成器逐行 yield，天然流式且内存小；
  - 记录一条审计 `asset.export`（数量、筛选摘要），沿用现有 `audit.log`。
- 可选安全项：Excel 公式注入（字段以 `= + - @` 开头）加 `'` 前缀——属数据保真取舍，默认**不启用**并在限制中说明；若 reviewer 关注可加开关。
- 鉴权失败：未带/过期 token → 401（前端 `api()` 拦截 401 登出）。

### 4.6 修改后一致性

- `PATCH /api/assets/{uuid}` 已 `UPDATE assets` → `reindex_fts`（title/description/alt_text 入索引）→ 已验证。
- `POST/DELETE tags` 已 `reindex_fts`；标签筛选直接查 `asset_tags/tags` 实时表，不依赖缓存。
- 需补/验证点：
  1. `update_asset` 当前 `reindex_fts` 在事务提交后调用，OK；但 `status` 若被 PATCH 成非 active，会被 `status='active'` 过滤，符合要求。
  2. `remove_tag` 只 reindex FTS，未 reindex embedding——语义搜索不验收，但顺手补一行 `reindex_embedding` 保持一致（低成本）。
  3. 前端保存/改标签后当前已有 `loadLibrary()` 刷新；需确保导出按钮读取的是最新 state（导出请求现算 query 参数，天然一致）。
- 加测试锁定：改标题/描述/标签后，旧关键词不再命中、新关键词命中、标签筛选结果变化、导出内容同步变化。

---

## 5. 前端设计（`web/`，原生 JS 无构建）

### 5.1 状态模型

```js
state = {
  token, user,
  q, collectionId, includeTags: [], excludeTags: [], media: null,
  sort: "newest", page: 1, pageSize: 24,
  total: 0, totalPages: 0, lastSeq: 0, loading: false, error: null,
}
```

- 所有筛选/排序变更走 `applyFilterChange()`：`state.page = 1` 后 `loadLibrary()`；翻页只改 `page`。
- 标签输入：两个输入框 + "添加"（Enter/逗号分隔），下方可移除 chip；已有 Top tags 点击可选"加入包含/排除"（或保持点击=媒体/标签筛选并改造为小菜单，简单起见：侧栏标签点击切换包含，Shift+点击或右键排除，UI 上给两个小按钮 `+` / `−`）。
- 生效条件条：chips 展示 `关键词: harbor`、`集合: xxx`、`包含: approved, campaign`、`排除: internal`、`类型: image`，每个 `×` 可单独移除，另设"清除全部"。空条件时隐藏。

### 5.2 列表请求与竞态

- `api()` 支持外部 `signal`；每次 `loadLibrary()` 自增 `seq` 并 abort 上一请求；响应返回时 `seq !== state.lastSeq` 则丢弃。
- 搜索输入 250ms 防抖；下拉/按钮立即触发。
- 错误态：请求失败在内容区显示错误条（可重试），不把旧结果冒充新结果；空结果显示 "没有符合条件的素材"（区分于"暂无素材"）。
- 加载中显示轻量 loading，按钮禁用防重复点击。

### 5.3 分页控件

- 列表底部：`上一页` / `第 X / Y 页` / `下一页`，旁注 `共 N 条匹配`；到边界禁用按钮。
- 每页条数：24（可选下拉 24/48/96，改变时回第一页）。

### 5.4 导出

- 按钮文案：`导出全部匹配 (N)`，位于结果标题右侧；`N` 取 `state.total`（数据不变前提下与导出条数一致）。
- 下载实现：`fetch("/api/assets/export.csv?" + params, { headers: { Authorization } })` → 检查 `res.ok` → `res.blob()` → `URL.createObjectURL` → 临时 `<a download>` 点击 → `revokeObjectURL`；从 `Content-Disposition` 解析文件名，失败回退本地生成。
- 失败提示：401 → 登出并提示重新登录；网络/超时/5xx → toast 错误（`导出失败：...`）；按钮恢复可用。不能用裸 `<a href>`，因为鉴权头在 localStorage 的 Bearer 中。

### 5.5 其他

- 隐藏 `#search-mode` 的 Semantic 选项（或整个 select 移除只留关键词），后端 `mode` 参数保留兼容。
- 侧栏统计标题改为 "Media type (all assets)" / "Top tags (all assets)"，避免被理解为当前匹配数。
- 集合页点击卡片进入 Library 时，把 `state.collectionId` 设置好并在条件条展示，同时清空标签/媒体，回第一页。
- 轻度样式补充：筛选面板、chip、分页条复用现有 CSS 变量与 `.btn/.chip` 风格，不引入框架。

---

## 6. 测试方案

### 6.1 测试基础设施

- 新增 `tests/test_filter_export.py`（或在 `conftest.py` 统一测试环境变量与临时数据目录，注意现有 `tests/test_core.py` 在模块顶层设置 `KEEPSTACK_DATA_DIR`，`config` 首次 import 生效；方案：新增 `tests/conftest.py` 在收集前设置 env 指向临时目录，保留 `test_core.py` 不动且兼容）。
- API 层测试用 `fastapi.testclient.TestClient`（`httpx` 已是 dev 依赖）；`app` import 时 startup 事件建 admin，登录拿 token 后所有请求带 `Authorization`。
- 确定性数据工厂 `make_asset(...)`：
  - 用 PIL 生成不同颜色小图，经 `ingest.ingest_stream(..., run_ai=False)` 入库；
  - 直接 `UPDATE assets SET created_at=?, title=?, description=? WHERE id=?` 精确控制时间与文本（并 `reindex_fts`）；
  - 通过 `POST /api/assets/{uuid}/tags` 或直接写 `asset_tags` 打标签（走 API 更贴近验收）；
  - `POST /api/collections` + `POST /api/collections/{id}/assets` 建集合；
  - 批次可复现：固定列表定义，`KEEPSTACK_AI_ENABLED=false`、`KEEPSTACK_OCR_ENABLED=false`；如需演示数据可加 `python -m keepstack seed --scenario harbor`（可选，不强制）。
- 独立测试模块对真实 `data/` 无副作用；不提交 `data/`、`*.db`、上传文件（检查 `.gitignore`，必要时补规则）。

### 6.2 用例矩阵

| 模块 | 用例 |
|------|------|
| 组合筛选 | 场景复现：集合内 `harbor` + approved + campaign + 排除 internal，精确命中；只配部分条件逐步收窄；仅空白 `q` = 不限制；仅符号 `q="!!!"` 不报错；标签重复=同结果；include 与 exclude 同标签 → total 0；标签大小写 `APPROVED` 命中；`deleted` 素材不出现；媒体类型过滤生效 |
| 排序 | `oldest`/`newest` 顺序正确；**带 `q` 时仍按所选排序**；`sort` 未知值回退 |
| 分页 | 总页数/总数正确；翻完所有页收集 uuid = 全集、无重复；数据不变下相同 `created_at` 连续两条落在页边界时不重不漏；超出末页返回空且 total 正确；`page=0/abc/page_size=0/1000` → 422；`page_size` 生效 |
| 导出一致性 | 表头完全等于 7 列；导出行数 = 列表 `total`（> 一页时仍全量）；顺序与 `page_size=1000` 全量列表一致；未带 token → 401；零结果仅表头（含 `\r\n`）；中文、逗号、双引号、换行字段经 `csv.reader` 往返相等；tags 格式 `a;b;c`；`description` 为 NULL 输出空 |
| 修改后一致 | PATCH 标题/描述后：旧关键词不命中、新关键词命中、导出 title/description 更新；加标签后 include 命中、删除后 exclude 命中；改标签后列表与导出同步 |
| 前端手测/JS | 条件条展示与单项移除；翻页边界禁用；快速切换条件最终为新结果（可加手动步骤到 SUBMISSION）；导出下载成功/断网/401 提示 |

### 6.3 回归

`uv run --no-sync python -m pytest -q` 全绿；现有 `test_search`/`test_xmp` 等不因排序改动失败（`test_semantic_search_returns_ranked_results` 走语义分支不受影响）。

---

## 7. 交付与提交计划

1. **准备**：确认当前 `web/app.js` 未提交改动的归属（建议单独 commit 或 stash）；从 `main` 切分支 `feature/search-filter-export`；不 rebase/amend/squash。
2. **commit 粒度**（每步可测试）：
   - `fix(search): stable sort with id tie-break and honour sort with keyword`
   - `feat(search): combine include/exclude tags, collection, media filters`
   - `feat(api): paginated search response with page/page_size and validation`
   - `feat(export): authenticated CSV export of all matching assets`
   - `feat(web): filter panel, active condition chips, pagination`
   - `feat(web): export button with download and error handling`
   - `test: cover combined filters, paging, ties, export parity, post-edit`
   - `docs: add SUBMISSION.md`
3. **`SUBMISSION.md`**：Fork 链接/分支/最终 SHA、运行与验证命令、实测结果（测试数、示例导出片段）、主要取舍（排序去掉 bm25、tags `;` 分隔、UTF-8 BOM、page 参数兼容 limit/offset、公式注入未处理等）、限制与未完成项。
4. 不上传本地 `data/`、数据库、上传文件、凭据、虚拟环境。

---

## 8. 风险与取舍

| 点 | 取舍 |
|----|------|
| 关键词相关性排序 | 需求要求关键词时也服从时间排序，故移除 bm25 默认覆盖；如需相关性可选加 `sort=relevance`，不在验收内，先不做 |
| 全量导出内存 | 清单级数据，`StreamingResponse` + 生成器已够；不引入后台任务 |
| 分页一致性 | 单请求内读事务保证 count/list 一致；跨请求不提供快照（题目已豁免） |
| 导出鉴权方式 | 用 fetch + Bearer + Blob 下载，避免把 token 放 URL；代价是不能直接右键另存，需经由按钮 |
| CSV 格式 | `utf-8-sig` + `\r\n` + 最小引用；tags `;` 连接排序；在交付说明注明 |
| 现有 bug 范围 | 只修影响本题的（排序、空关键词、竞态、分页校验）；范围外发现记录到 SUBMISSION |

---

## 9. 实施步骤（约 4 小时）

1. 0:00–0:20 环境跑通（venv、pytest、seed）+ 分支与基线 commit。
2. 0:20–1:20 后端：filter 规范化 + SQL 构造重构 + 排序稳定 + 分页/校验。
3. 1:20–1:50 后端：CSV 导出路由（注意路由顺序）+ 审计。
4. 1:50–2:50 前端：状态/条件条/筛选控件/分页/竞态/错误态。
5. 2:50–3:10 前端：导出按钮与失败提示、隐藏语义入口、facets 文案。
6. 3:10–3:50 自动化测试补齐 + 手动验收业务场景（seed 或 fixture 建 harbor 数据）。
7. 3:50–4:00 `SUBMISSION.md`、git 历史检查、最终 SHA。

---

## 10. 完成定义（DoD）

- 业务链路（集合 + harbor + approved + campaign − internal，按创建时间排序，多页浏览，导出全量 CSV）在页面上可完整走通。
- 列表、总数、导出三处结果一致；相同创建时间分页不重不漏；带关键词排序生效。
- 修改标题/描述/标签后，查询与导出同步变化。
- 非法分页参数返回 4xx；空结果、网络失败、401、特殊字符均有明确界面反馈。
- `pytest -q` 全绿，新增用例覆盖题目列出的五类关键行为；`SUBMISSION.md` 完成。
