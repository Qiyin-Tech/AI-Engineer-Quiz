# 交付说明（SUBMISSION）

## 1. 仓库与提交

- Fork：<https://github.com/zhi-ac/AI-Engineer-Quiz>
- 分支：`feature/search-filter-export`
- 最终 commit SHA：见本分支最新提交（包含本文件）
- 基线：`3aa137c`（上游 `main`），未 squash / amend / rebase，作业历史完整保留。

提交序列（均可在分支历史中查看）：

| commit | 内容 |
| --- | --- |
| `61951f9` | fix(web): 请求超时与登录/网络错误提示（作业开始前工作区已有改动，单独提交以免混入） |
| `c7eaac1` | feat(search): 组合标签/集合/媒体筛选、稳定排序、分页与 CSV 导出 |
| `2b56128` | feat(web): 筛选面板、生效条件、分页、导出下载 |
| `deb3228` | test: 覆盖组合筛选、稳定分页、导出一致性、改后查询 |
| `19514ac` | docs: 技术方案 `TECH_PLAN.md` |

## 2. 运行与验证

### 环境准备（干净环境可复现）

```bash
uv venv --python 3.12
uv pip install -e '.[dev]'
export KEEPSTACK_AI_ENABLED=false
export KEEPSTACK_OCR_ENABLED=false
uv run --no-sync python -m keepstack seed
uv run --no-sync python -m keepstack
```

打开 <http://localhost:8000>，登录 `admin` / `admin`。

### 自动化测试

```bash
uv run --no-sync python -m pytest -q
```

实测结果：**35 passed, 2 skipped**（跳过的 2 个为可选本地 CLIP 模型 / Tesseract OCR 用例，与本作业无关）。

新增测试在 `tests/test_search_export.py`，`tests/conftest.py` 在任何 `keepstack` 导入前把 `KEEPSTACK_DATA_DIR` 指向临时目录并关闭 AI/OCR，套件不读写项目真实 `data/`。

覆盖矩阵：

| 行为 | 用例 |
| --- | --- |
| 组合筛选 | 集合 + `harbor` + `approved,campaign` − `internal` 精确命中；逐步收窄；空白/纯符号关键词；重复标签幂等；包含与排除冲突返回空；标签大小写；`deleted` 不出现；媒体类型过滤 |
| 多页 | 12 条相同 `created_at` 按 5/页翻完 = 全集且无重复；关键词下 `oldest`/`newest` 顺序；超末页返回空；`page=0/abc`、`page_size=0/1000` → 422；旧 `limit/offset` 兼容 |
| 导出一致性 | 表头固定 7 列；导出行数 = 列表 `total`（不受当前页限制）；升/降序与列表全量顺序一致；未鉴权 401；零结果仅表头；中文、逗号、双引号、换行往返解析一致；BOM 存在；tags 以 `;` 连接 |
| 修改后一致 | PATCH 标题/描述后旧词不命中、新词命中；增删标签后包含/排除结果变化；导出同步反映修改 |

### 页面验收步骤（手工）

1. 登录后进入 Library，在 Collection 选 `Harbor Campaign`，Include tags 依次输入 `approved`、`campaign`（回车），Exclude tags 输入 `internal`（回车），顶部搜索框输入 `harbor`，排序选 `Oldest first`。
2. 页面显示生效条件标签（`Collection: Harbor Campaign`、`+approved`、`+campaign`、`−internal`），可逐项点掉或 `Clear all`。
3. 列表底部显示 `Page 1 of N · X matching assets`，上一页/下一页与每页条数可用；修改筛选或排序回到第 1 页。
4. 点击 `Export CSV (X)` 下载，内容为全部匹配素材（非当前页）；断开网络或 401 时 toast 提示 `Export failed: ...`。
5. 打开任意素材抽屉修改标题/描述/标签保存，下一次搜索/筛选/导出立即反映。

> 说明：`seed` 生成 24 个演示素材与 3 个集合，不含 `harbor/approved/campaign/internal` 场景；上述场景可用测试中的 `harbor_scene` fixture 复现，或按测试 `_make_asset` 方式写入。实测时另用一次性脚本在种子库上追加了 5 条 Harbor Campaign 素材（1 条带 `internal`、1 条缺 `approved`），页面验证筛选结果恰为 3 条、导出 3 行且顺序一致。

## 3. 实现要点与取舍

### 后端

- **统一查询构造**：`keepstack/search.py` 的 `_build_asset_query()` 生成 where/params，列表、`count_matches()`、`export_rows()` 共用，保证列表总数与导出一致。
- **筛选语义**：包含标签用 `IN + GROUP BY HAVING COUNT(DISTINCT name) = N`（天然幂等）；排除标签用 `NOT EXISTS`（任一命中即排除）；集合用 `EXISTS`；标签名查询前再 `strip().lower()`，沿用写入时的小写规范化；包含与排除有交集直接短路为空结果。
- **关键词**：沿用原 `_fts_query` 清洗与 `"term"*` 前缀匹配；仅标点/空白导致清洗后为空时视为"不限制关键词"，不再触发 FTS `MATCH ''` 报错。
- **排序**：`SORTS` 全部追加 `a.id` 作为 tie-break（`newest: created_at DESC, id DESC`；`oldest: created_at ASC, id ASC` 等），保证全序，相同 `created_at` 跨页不重不漏；移除了原「有关键词时用 `bm25()` 覆盖所选排序」的行为，以满足"有关键词时也遵守所选排序"。
- **分页**：新增 `page` / `page_size`（`page≥1`、`1≤page_size≤200`，非法参数 FastAPI 返回 422），响应增加 `page`、`page_size`、`total_pages`；保留 `limit/offset` 兼容旧调用方；COUNT 与分页 SELECT 放在同一读事务（`BEGIN`）内。
- **CSV 导出**：`GET /api/assets/export.csv` 注册在 `/api/assets/{uuid}` 之前；复用 `require_user` Bearer 鉴权；`StreamingResponse` + 标准库 `csv` 逐行输出全部匹配；`utf-8-sig`（BOM，Excel 打开中文正常）+ CRLF + 最小引用；零结果输出仅表头；`Content-Disposition: attachment`；响应头 `X-Total-Count`；写 `asset.export` 审计。
- **导出列与格式**：`uuid,title,description,filename,media_type,tags,created_at`；`tags` 为按名称排序、以英文分号 `;` 连接的字符串（如 `approved;campaign;print`），无标签为空串；`description` 为 NULL 输出空。
- **修改后一致性**：沿用现有 `PATCH /api/assets/{uuid}` 与标签增删后的 `reindex_fts`；顺手为删除标签补了 `reindex_embedding`（原缺失，不影响本次验收）。
- **范围外缺陷（仅记录，未改）**：
  - `update_asset` 的审计 `detail` 记录的是请求体全部 key 而非实际修改字段；
  - `app.py` 启动钩子仍用已弃用的 `@app.on_event`；
  - `more_like` / 语义搜索仅作 tie-break 稳定化排序，未做相关性优化。

### 前端（原生 JS，无构建）

- 状态增加 `includeTags/excludeTags/page/pageSize/total/totalPages/collections`；筛选或排序变化统一 `page=1`。
- 筛选面板：集合下拉、媒体类型下拉、包含/排除标签输入（Enter 或逗号确认，带 `datalist` 建议与可移除 chip）；侧栏媒体/标签 facet 仍可点击（标签点击切换"包含"，计数明确标注 "all assets"，不冒充匹配数）。
- 生效条件条：chips 逐项清除 + `Clear all`。
- 请求竞态：全局递增 `librarySeq` + `AbortController` 取消上一路列表请求，过期响应直接丢弃。
- 错误/空态：列表失败显示错误条（401 提示重新登录）；有筛选无结果显示专门文案；`empty` 与错误互斥。
- 导出：`fetch` 带 Bearer 拉取 blob → `URL.createObjectURL` → 临时 `<a download>`；从 `Content-Disposition` 解析文件名；401/网络/HTTP 错误均有 toast；按钮在请求期间禁用防重复点击。
- 隐藏语义搜索入口（移除 `#search-mode` 下拉）；后端 `mode` 参数保留兼容。
- 集合页点击卡片进入 Library 时同步集合下拉与条件条。

### 新增组件与成本

未新增任何运行时依赖（CSV 用标准库，测试用已有 `pytest` / `httpx`），未改数据库 schema。新增的 `tests/conftest.py` 仅影响测试进程。

## 4. 已知限制与未完成项

- 导出按当前匹配全量取行后流式输出，适合清单级数据；未做后台异步导出或超大结果分片（题目已明确不要求异步导出）。
- 不提供跨请求快照一致性：分页与导出的一致性仅在数据不变时成立（题目已豁免）。
- 相关性与 bm25 排序未作为排序选项提供（题目不要求相关性优化）；`sort=name`/`largest` 保留但非验收重点。
- 未处理 Excel 公式注入（字段以 `= + - @` 开头时不加前缀），以保持字段原值；如需可按开关启用。
- CSV 的 tags 分隔符固定为 `;`；若标签名本身含 `;` 会无法区分（现有标签无此限制，且未在需求内）。
- 语义搜索入口已隐藏，其服务端逻辑保留未删。
- 页面手动验收时使用了一次性脚本向 `data/` 追加演示条目；`data/` 已被 `.gitignore` 忽略，未提交。
