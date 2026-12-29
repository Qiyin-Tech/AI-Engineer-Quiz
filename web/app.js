/* Keepstack single-page client. Vanilla JS, no build step. */
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const state = {
  token: localStorage.getItem("keepstack_token"), user: null,
  q: "", media: null, sort: "newest", collection: null,
  includeTags: [], excludeTags: [],
  page: 1, pageSize: 24, total: 0, totalPages: 0,
  collections: [], lastSeq: 0,
};
let librarySeq = 0;

// ---------- API helper ----------
const API_TIMEOUT_MS = 15000;

async function api(path, opts = {}) {
  const { timeout, skipAuthRedirect, signal, ...rest } = opts;
  const headers = { ...(rest.headers || {}) };
  if (state.token) headers["Authorization"] = "Bearer " + state.token;
  if (rest.json) {
    headers["Content-Type"] = "application/json";
    rest.body = JSON.stringify(rest.json);
    delete rest.json;
    // 带 JSON body 默认 POST，否则 fetch 会以 GET 带 body 直接抛 TypeError
    if (!rest.method) rest.method = "POST";
  }

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout || API_TIMEOUT_MS);
  // 外部 signal（例如列表请求竞态取消）也要能中止本次请求。
  if (signal) {
    if (signal.aborted) ctrl.abort();
    else signal.addEventListener("abort", () => ctrl.abort(), { once: true });
  }
  let res;
  try {
    res = await fetch(path, { ...rest, headers, signal: ctrl.signal });
  } catch (err) {
    clearTimeout(timer);
    if (signal && signal.aborted) {
      const e = new Error("aborted");
      e.aborted = true;
      throw e;
    }
    // fetch 抛错 = 请求根本没发出去或没到达，和"凭据错误"是两回事
    const reason = err && err.name === "AbortError"
      ? `request timed out after ${(timeout || API_TIMEOUT_MS) / 1000}s`
      : `network error: ${err && err.message ? err.message : err}`;
    const e = new Error(reason);
    e.status = 0;
    e.network = true;
    throw e;
  }
  clearTimeout(timer);

  if (res.status === 401 && !skipAuthRedirect) { logout(); throw new Error("unauthorised"); }
  if (!res.ok) {
    let detail = "";
    try { detail = (await res.text()).trim(); } catch {}
    const e = new Error(`HTTP ${res.status}${detail ? `: ${detail}` : ""}`);
    e.status = res.status;
    throw e;
  }
  return res.headers.get("content-type")?.includes("json") ? res.json() : res;
}

function toast(msg, kind = "ok") {
  const t = $("#toast"); t.textContent = msg; t.className = "toast " + kind;
  setTimeout(() => t.classList.add("hidden"), 2600);
}
const fmtBytes = (b) => { if (!b) return "0 B"; const u = ["B","KB","MB","GB","TB"]; const i = Math.floor(Math.log(b)/Math.log(1024)); return (b/Math.pow(1024,i)).toFixed(i?1:0)+" "+u[i]; };
const esc = (s) => (s ?? "").toString().replace(/[&<>"]/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]));

// ---------- auth ----------
$("#login-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const errEl = $("#login-error");
  errEl.classList.add("hidden");
  try {
    const r = await api("/api/auth/login", { json: { username: $("#login-user").value, password: $("#login-pass").value }, skipAuthRedirect: true });
    state.token = r.token; localStorage.setItem("keepstack_token", r.token);
    state.user = r.user; enterApp();
  } catch (err) {
    let msg;
    if (err && err.network) msg = "Network error: the login request could not be sent (" + err.message + "). Check that the server is running and this page can reach it.";
    else if (err && err.status === 401) msg = "Invalid credentials";
    else if (err && err.status === 429) msg = "Too many failed attempts, try again later";
    else msg = "Login failed: " + (err && err.message ? err.message : err);
    errEl.textContent = msg; errEl.classList.remove("hidden");
    console.error("[login]", err);
  }
});
$("#btn-logout").addEventListener("click", logout);
function logout() { localStorage.removeItem("keepstack_token"); state.token = null; state.user = null;
  $("#app").classList.add("hidden"); $("#login").classList.remove("hidden"); }

function enterApp() {
  $("#login").classList.add("hidden"); $("#app").classList.remove("hidden");
  $("#user-label").textContent = `${state.user.username} (${state.user.role})`;
  const isAdmin = state.user.role === "admin";
  $$(".admin-only").forEach(el => el.classList.toggle("hidden", !isAdmin));
  loadCollectionOptions();
  loadLibrary();
}

// ---------- navigation ----------
$$(".nav-item").forEach(btn => btn.addEventListener("click", () => {
  $$(".nav-item").forEach(b => b.classList.remove("active")); btn.classList.add("active");
  const view = btn.dataset.view;
  $$(".view").forEach(v => v.classList.add("hidden"));
  $("#view-" + (view === "library" ? "library" : view)).classList.remove("hidden");
  if (view === "library") loadLibrary();
  if (view === "collections") loadCollections();
  if (view === "dashboard") loadDashboard();
  if (view === "users") loadUsers();
  if (view === "audit") loadAudit();
}));

// ---------- library / search ----------
let searchTimer;
$("#search").addEventListener("input", (e) => {
  state.q = e.target.value;
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => { state.page = 1; loadLibrary(); }, 250);
});
$("#sort").addEventListener("change", (e) => { state.sort = e.target.value; state.page = 1; loadLibrary(); });
$("#f-collection").addEventListener("change", (e) => {
  state.collection = e.target.value || null; state.page = 1; loadLibrary();
});
$("#f-media").addEventListener("change", (e) => {
  state.media = e.target.value || null; state.page = 1; loadLibrary();
});
$("#page-size").addEventListener("change", (e) => {
  state.pageSize = parseInt(e.target.value, 10) || 24; state.page = 1; loadLibrary();
});
$("#pg-prev").addEventListener("click", () => { if (state.page > 1) { state.page -= 1; loadLibrary(); } });
$("#pg-next").addEventListener("click", () => { if (state.page < state.totalPages) { state.page += 1; loadLibrary(); } });
$("#btn-export").addEventListener("click", exportCsv);

function addTag(which, raw) {
  const name = (raw || "").trim().toLowerCase();
  if (!name) return;
  const list = which === "include" ? state.includeTags : state.excludeTags;
  if (!list.includes(name)) list.push(name);
  state.page = 1;
  renderConditionChips();
  loadLibrary();
}
function removeTag(which, name) {
  const list = which === "include" ? state.includeTags : state.excludeTags;
  const i = list.indexOf(name);
  if (i >= 0) list.splice(i, 1);
  state.page = 1;
  renderConditionChips();
  loadLibrary();
}
function wireTagInput(which, inputSel) {
  const input = $(inputSel);
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === ",") {
      e.preventDefault();
      addTag(which, input.value);
      input.value = "";
    }
  });
  input.addEventListener("change", () => {
    if (input.value.trim()) { addTag(which, input.value); input.value = ""; }
  });
}
wireTagInput("include", "#f-include");
wireTagInput("exclude", "#f-exclude");

function renderConditionChips() {
  const chips = [];
  // 集合与媒体类型由下拉框选择，在条件条里同样可清除。
  if (state.collection) {
    const c = state.collections.find(x => String(x.id) === String(state.collection));
    chips.push(chipHtml("collection", "", "Collection: " + (c ? c.name : state.collection), "collection"));
  }
  if (state.media) chips.push(chipHtml("media", "", "Type: " + state.media, "media"));
  state.includeTags.forEach(t => chips.push(chipHtml("include", t, "+" + t, "tag-include")));
  state.excludeTags.forEach(t => chips.push(chipHtml("exclude", t, "−" + t, "tag-exclude")));
  const box = $("#active-conditions");
  box.classList.toggle("hidden", chips.length === 0);
  box.innerHTML = chips.length
    ? `<span class="cond-label">Active filters:</span>${chips.join("")}<button class="btn btn-ghost btn-sm" id="clear-filters">Clear all</button>`
    : "";
  $$("#active-conditions .cond-chip").forEach(el => el.addEventListener("click", () => {
    const { clear, kind, value } = el.dataset;
    if (clear === "collection") { state.collection = null; $("#f-collection").value = ""; }
    else if (clear === "media") { state.media = null; $("#f-media").value = ""; }
    else if (clear === "tag-include") removeTag("include", value);
    else if (clear === "tag-exclude") removeTag("exclude", value);
    state.page = 1;
    renderConditionChips();
    loadLibrary();
  }));
  $("#clear-filters")?.addEventListener("click", clearAllFilters);
}
const chipHtml = (clear, value, label, kind) =>
  `<button class="chip cond-chip" data-clear="${clear}" data-value="${esc(value)}" data-kind="${kind}">${esc(label)}</button>`;

function renderIncludeExcludeChips() {
  $("#include-chips").innerHTML = state.includeTags.map(t =>
    `<span class="tag">${esc(t)}<span class="rm" data-tag="${esc(t)}">&times;</span></span>`).join("");
  $("#exclude-chips").innerHTML = state.excludeTags.map(t =>
    `<span class="tag exclude">${esc(t)}<span class="rm" data-tag="${esc(t)}">&times;</span></span>`).join("");
  $$("#include-chips .rm").forEach(rm => rm.addEventListener("click", () => removeTag("include", rm.dataset.tag)));
  $$("#exclude-chips .rm").forEach(rm => rm.addEventListener("click", () => removeTag("exclude", rm.dataset.tag)));
}

function clearAllFilters() {
  state.q = ""; $("#search").value = "";
  state.media = null; $("#f-media").value = "";
  state.collection = null; $("#f-collection").value = "";
  state.includeTags = []; state.excludeTags = [];
  state.sort = "newest"; $("#sort").value = "newest";
  state.page = 1;
  renderConditionChips();
  loadLibrary();
}

function buildQueryParams(includePaging = true) {
  const p = new URLSearchParams();
  if (state.q && state.q.trim()) p.set("q", state.q);
  p.set("sort", state.sort);
  if (state.media) p.set("media_type", state.media);
  if (state.collection) p.set("collection_id", state.collection);
  state.includeTags.forEach(t => p.append("include_tags", t));
  state.excludeTags.forEach(t => p.append("exclude_tags", t));
  if (includePaging) {
    p.set("page", String(state.page));
    p.set("page_size", String(state.pageSize));
  }
  return p;
}

async function loadLibrary() {
  const seq = ++librarySeq;
  const p = buildQueryParams(true);
  // 取消上一路还在路上的列表请求，避免慢响应覆盖新结果。
  if (state._libAbort) state._libAbort.abort();
  const ctrl = new AbortController();
  state._libAbort = ctrl;
  $("#lib-error").classList.add("hidden");
  try {
    const data = await api("/api/assets?" + p.toString(), { signal: ctrl.signal });
    if (seq !== librarySeq) return; // 已有更新的请求发出，丢弃过期响应
    state.total = data.total || 0;
    state.totalPages = data.total_pages || 0;
    state.page = data.page || state.page;
    state.pageSize = data.page_size || state.pageSize;
    renderFacets(data.facets);
    renderIncludeExcludeChips();
    renderConditionChips();
    renderGrid(data.items || [], state.total);
    renderPager();
    const cnt = $("#btn-export-count");
    if (cnt) cnt.textContent = state.total ? ` (${state.total})` : "";
  } catch (err) {
    if (err && err.aborted) return;
    if (seq !== librarySeq) return;
    const msg = err && err.status === 401
      ? "Session expired, please sign in again."
      : `Failed to load assets: ${(err && err.message) || err}`;
    const box = $("#lib-error");
    box.textContent = msg;
    box.classList.remove("hidden");
    $("#grid").innerHTML = "";
    $("#empty").classList.add("hidden");
    $("#pager").classList.add("hidden");
    $("#result-title").textContent = "Library";
  }
}

function renderPager() {
  const pager = $("#pager");
  pager.classList.toggle("hidden", state.total === 0 && state.page <= 1);
  $("#pg-info").textContent = state.total
    ? `Page ${state.page} of ${state.totalPages} · ${state.total} matching asset${state.total === 1 ? "" : "s"}`
    : "0 matching assets";
  // 数字以服务端 total/total_pages 为准，这里只是展示。
  $("#pg-prev").disabled = state.page <= 1;
  $("#pg-next").disabled = state.page >= state.totalPages;
}

function renderGrid(items, total) {
  const hasFilters = !!(state.q.trim() || state.media || state.collection || state.includeTags.length || state.excludeTags.length);
  $("#result-title").textContent = hasFilters ? `Results (${total})` : `Library (${total})`;
  $("#empty").classList.toggle("hidden", items.length > 0);
  $("#grid").innerHTML = items.map(a => `
    <div class="card" data-uuid="${a.uuid}">
      <img class="thumb" loading="lazy" src="/api/assets/${a.uuid}/thumb" alt="${esc(a.alt_text || a.title)}">
      <div class="meta">
        <span class="title" title="${esc(a.title)}">${esc(a.title)}</span>
        <span class="sub"><span class="badge">${a.media_type}</span><span>${fmtBytes(a.size)}</span></span>
      </div>
    </div>`).join("") || "";
  $$("#grid .card").forEach(c => c.addEventListener("click", () => openAsset(c.dataset.uuid)));
  $("#empty").textContent = hasFilters
    ? "No assets match the current filters. Try clearing a condition."
    : "No assets yet. Click Upload to get started.";
}

function renderFacets(facets) {
  $("#facet-media").innerHTML = (facets.media_types || []).map(m =>
    `<li class="${state.media===m.value?'active':''}" data-media="${esc(m.value)}"><span>${esc(m.value)}</span><span class="count" title="Count across all assets">${m.count}</span></li>`).join("");
  $("#facet-tags").innerHTML = (facets.tags || []).slice(0, 18).map(t =>
    `<li class="${state.includeTags.includes(t.value)?'active':''}" data-tag="${esc(t.value)}"><span>${esc(t.value)}</span><span class="count" title="Count across all assets">${t.count}</span></li>`).join("");
  // 顶部下拉选项也同步，选择框里保留当前值。
  const mediaSel = $("#f-media");
  const current = state.media || "";
  mediaSel.innerHTML = `<option value="">Any type</option>` + (facets.media_types || []).map(m =>
    `<option value="${esc(m.value)}">${esc(m.value)}</option>`).join("");
  mediaSel.value = current;
  const dl = $("#tag-suggestions");
  dl.innerHTML = (facets.tags || []).map(t => `<option value="${esc(t.value)}"></option>`).join("");
  const cur = $("#f-collection");
  cur.innerHTML = `<option value="">Any collection</option>` + state.collections.map(c =>
    `<option value="${c.id}">${esc(c.name)}</option>`).join("");
  cur.value = state.collection || "";
  $$("#facet-media li").forEach(li => li.addEventListener("click", () => {
    state.media = state.media === li.dataset.media ? null : li.dataset.media;
    state.page = 1; renderConditionChips(); loadLibrary();
  }));
  $$("#facet-tags li").forEach(li => li.addEventListener("click", () => {
    const t = li.dataset.tag;
    if (state.includeTags.includes(t)) removeTag("include", t);
    else addTag("include", t);
  }));
}

async function loadCollectionOptions() {
  try {
    const data = await api("/api/collections");
    state.collections = data.collections || [];
  } catch { state.collections = []; }
  const cur = $("#f-collection");
  if (cur) {
    cur.innerHTML = `<option value="">Any collection</option>` + state.collections.map(c =>
      `<option value="${c.id}">${esc(c.name)}</option>`).join("");
    cur.value = state.collection || "";
  }
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url; a.download = filename;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
function filenameFromDisposition(h) {
  if (!h) return null;
  const m = /filename\*?=(?:UTF-8'')?"?([^";\r\n]+)"?/i.exec(h);
  return m ? decodeURIComponent(m[1].trim()) : null;
}

async function exportCsv() {
  const btn = $("#btn-export");
  if (btn.disabled) return;
  const prevText = btn.textContent;
  btn.disabled = true; btn.textContent = "Exporting...";
  const p = buildQueryParams(false); // 导出不带分页参数：全部匹配结果
  try {
    const res = await api("/api/assets/export.csv?" + p.toString(), { timeout: 60000 });
    // api() 对 text/csv 返回原始 Response，需要读 blob
    const blob = await res.blob();
    const name = filenameFromDisposition(res.headers.get("content-disposition"))
      || `keepstack-assets-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "")}Z.csv`;
    downloadBlob(blob, name);
    const n = res.headers.get("x-total-count");
    toast(n !== null ? `Exported ${n} matching asset${n === "1" ? "" : "s"}` : "Export downloaded");
  } catch (err) {
    if (err && err.status === 401) {
      toast("Export failed: session expired, please sign in again", "err");
    } else if (err && err.network) {
      toast("Export failed: network error", "err");
    } else {
      toast("Export failed: " + ((err && err.message) || "unknown error"), "err");
    }
  } finally {
    btn.disabled = false; btn.textContent = prevText;
  }
}

// ---------- asset detail drawer ----------
const drawer = $("#drawer");
$("#drawer-close").addEventListener("click", closeDrawer);
$(".drawer-backdrop").addEventListener("click", closeDrawer);
function closeDrawer() { drawer.classList.add("hidden"); document.body.classList.remove("modal-open"); }

async function openAsset(uuid) {
  drawer.classList.remove("hidden");
  document.body.classList.add("modal-open");
  $("#drawer-body").innerHTML = '<p class="muted">Loading...</p>';
  const [d, meta, sim] = await Promise.all([
    api("/api/assets/" + uuid),
    api("/api/assets/" + uuid + "/metadata"),
    api("/api/assets/" + uuid + "/similar"),
  ]);
  const a = d.asset;
  const canEdit = ["admin","editor","contributor"].includes(state.user.role);
  const preview = a.media_type === "image"
    ? `<img class="detail-preview" src="/api/assets/${uuid}/preview" alt="${esc(a.alt_text||a.title)}">`
    : `<img class="detail-preview" src="/api/assets/${uuid}/thumb" alt="${esc(a.title)}">`;
  const dc = a.dublin_core || {};
  $("#drawer-body").innerHTML = `
    ${preview}
    <h2 class="detail-title">${esc(a.title)}</h2>
    <p class="muted">${a.media_type} &middot; ${a.ext?.toUpperCase()} &middot; ${fmtBytes(a.size)} ${a.width?`&middot; ${a.width}&times;${a.height}`:""}</p>
    <div class="btn-row">
      <a class="btn" href="/api/assets/${uuid}/file" download>Download</a>
      ${canEdit?`<button class="btn" id="d-share">Create share link</button>`:""}
      ${["admin","editor"].includes(state.user.role)?`<button class="btn btn-danger" id="d-delete">Delete</button>`:""}
    </div>

    ${canEdit ? `<div class="detail-section"><h4>Edit metadata</h4>
      <div class="edit-grid">
        <label>Title<input id="e-title" value="${esc(a.title)}"></label>
        <label>Description<textarea id="e-description" rows="2">${esc(a.description)}</textarea></label>
        <label>Alt text (accessibility)<input id="e-alt_text" value="${esc(a.alt_text)}"></label>
        <label>Creator<input id="e-dc_creator" value="${esc(a.dc_creator)}"></label>
        <label>Rights / license<input id="e-rights_statement" value="${esc(a.rights_statement)}"></label>
        <label>Retention until<input id="e-retention_until" type="date" value="${esc((a.retention_until||'').slice(0,10))}"></label>
      </div>
      <div class="btn-row"><button class="btn btn-primary" id="d-save">Save changes</button></div></div>` : ""}

    <div class="detail-section"><h4>Tags</h4>
      <div class="tag-row" id="tag-row">
        ${d.tags.map(t => `<span class="tag ${t.source==='ai'?'ai':''}">${esc(t.name)}${canEdit?`<span class="rm" data-tag="${esc(t.name)}">&times;</span>`:""}</span>`).join("")}
        ${canEdit?`<input class="tag-add" id="tag-add" placeholder="+ add tag">`:""}
      </div></div>

    ${sim.items.length?`<div class="detail-section"><h4>Similar assets</h4>
      <div class="similar-strip">${sim.items.slice(0,8).map(s=>`<img src="/api/assets/${s.uuid}/thumb" data-uuid="${s.uuid}" title="${esc(s.title)}">`).join("")}</div></div>`:""}

    <div class="detail-section"><h4>Dublin Core</h4>
      ${Object.entries(dc).filter(([,v])=>v).map(([k,v])=>`<div class="field-row"><span class="k">${k}</span><span class="v">${esc(v)}</span></div>`).join("")}
      <div class="btn-row"><a class="btn btn-ghost" href="/oai?verb=GetRecord&metadataPrefix=oai_dc&identifier=oai::${a.uuid}" target="_blank">View OAI-PMH XML</a></div>
    </div>

    ${Object.keys(meta.exif||{}).length||Object.keys(meta.iptc||{}).length?`<div class="detail-section"><h4>Embedded metadata (EXIF / IPTC)</h4>
      <div class="kv-scroll">${[...Object.entries(meta.iptc||{}),...Object.entries(meta.exif||{})].slice(0,40).map(([k,v])=>`<div class="field-row"><span class="k">${esc(k)}</span><span class="v">${esc(typeof v==='object'?JSON.stringify(v):v)}</span></div>`).join("")}</div></div>`:""}

    ${d.versions.length?`<div class="detail-section"><h4>Versions</h4>${d.versions.map(v=>`<div class="field-row"><span class="k">v${v.version_no}</span><span class="v">${esc(v.note||'')} &middot; ${fmtBytes(v.size)} &middot; ${(v.created_at||'').slice(0,10)}</span></div>`).join("")}</div>`:""}
  `;

  // wire detail actions
  $$("#drawer-body .similar-strip img").forEach(img => img.addEventListener("click", () => openAsset(img.dataset.uuid)));
  if (canEdit) {
    $("#d-save")?.addEventListener("click", async () => {
      const body = {};
      ["title","description","alt_text","dc_creator","rights_statement","retention_until"].forEach(f => { const el = $("#e-"+f); if (el) body[f] = el.value; });
      await api("/api/assets/"+uuid, { method: "PATCH", json: body });
      toast("Saved"); openAsset(uuid); loadLibrary();
    });
    $("#tag-add")?.addEventListener("keydown", async (e) => {
      if (e.key === "Enter" && e.target.value.trim()) {
        await api("/api/assets/"+uuid+"/tags", { json: { name: e.target.value.trim() } });
        openAsset(uuid);
      }
    });
    $$("#tag-row .rm").forEach(rm => rm.addEventListener("click", async () => {
      await api("/api/assets/"+uuid+"/tags/"+encodeURIComponent(rm.dataset.tag), { method: "DELETE" });
      openAsset(uuid);
    }));
    $("#d-share")?.addEventListener("click", async () => {
      const r = await api("/api/shares", { json: { target_type: "asset", target_id: a.id, permission: "download" } });
      await navigator.clipboard?.writeText(r.url).catch(()=>{});
      toast("Share link copied: " + r.url);
    });
  }
  $("#d-delete")?.addEventListener("click", async () => {
    if (!confirm("Delete this asset?")) return;
    await api("/api/assets/"+uuid, { method: "DELETE" });
    toast("Deleted"); closeDrawer(); loadLibrary();
  });
}

// ---------- upload ----------
const uploadModal = $("#upload-modal");
$("#btn-upload").addEventListener("click", () => { uploadModal.classList.remove("hidden"); document.body.classList.add("modal-open"); });
$("#upload-cancel").addEventListener("click", () => { uploadModal.classList.add("hidden"); document.body.classList.remove("modal-open"); loadLibrary(); });
$(".modal-backdrop").addEventListener("click", () => { uploadModal.classList.add("hidden"); document.body.classList.remove("modal-open"); });
const dz = $("#dropzone"), fileInput = $("#file-input");
dz.addEventListener("click", () => fileInput.click());
dz.addEventListener("dragover", e => { e.preventDefault(); dz.classList.add("drag"); });
dz.addEventListener("dragleave", () => dz.classList.remove("drag"));
dz.addEventListener("drop", e => { e.preventDefault(); dz.classList.remove("drag"); uploadFiles(e.dataTransfer.files); });
fileInput.addEventListener("change", () => uploadFiles(fileInput.files));

async function uploadFiles(files) {
  const list = $("#upload-list");
  for (const file of files) {
    const row = document.createElement("div");
    row.className = "upload-item"; row.innerHTML = `<span>${esc(file.name)}</span><span>uploading...</span>`;
    list.prepend(row);
    const fd = new FormData(); fd.append("files", file); fd.append("run_ai", $("#ai-toggle").checked);
    try {
      const r = await api("/api/assets", { method: "POST", body: fd });
      const created = r.created[0];
      row.classList.add(created.duplicate ? "dup" : "ok");
      row.lastChild.textContent = created.duplicate ? "duplicate (deduped)" : "done";
    } catch (err) { row.classList.add("err"); row.lastChild.textContent = "failed"; }
  }
}

// ---------- collections ----------
async function loadCollections() {
  const data = await api("/api/collections");
  $("#collection-list").innerHTML = data.collections.map(c =>
    `<div class="collection-card" data-id="${c.id}"><span class="n">${esc(c.name)}</span><span class="muted">${c.asset_count} assets</span><span class="muted">${esc(c.description||"")}</span></div>`).join("")
    || '<p class="muted">No collections yet.</p>';
  $$("#collection-list .collection-card").forEach(card => card.addEventListener("click", () => {
    state.collection = card.dataset.id; state.media = null;
    state.includeTags = []; state.excludeTags = [];
    state.page = 1;
    if ($("#f-media")) $("#f-media").value = "";
    if ($("#f-collection")) $("#f-collection").value = state.collection;
    $$(".nav-item").forEach(b => b.classList.remove("active"));
    $('.nav-item[data-view="library"]').classList.add("active");
    $$(".view").forEach(v => v.classList.add("hidden")); $("#view-library").classList.remove("hidden");
    renderConditionChips();
    loadLibrary();
  }));
}
$("#btn-new-collection").addEventListener("click", async () => {
  const name = prompt("Collection name"); if (!name) return;
  await api("/api/collections", { json: { name } }); loadCollections();
});

// ---------- dashboard ----------
async function loadDashboard() {
  const s = await api("/api/stats");
  const cards = [
    ["Total assets", s.total_assets], ["Storage used", fmtBytes(s.total_bytes)],
    ["Saved by dedup", fmtBytes(s.dedup_saved_bytes)], ["Tags", s.tags], ["Collections", s.collections],
    ...Object.entries(s.by_type).map(([k,v]) => [k.charAt(0).toUpperCase()+k.slice(1), v]),
  ];
  $("#stat-cards").innerHTML = cards.map(([l,n]) => `<div class="stat-card"><div class="n">${n}</div><div class="l">${l}</div></div>`).join("");
}
$("#btn-fixity").addEventListener("click", async () => {
  $("#fixity-result").textContent = "Checking...";
  const r = await api("/api/admin/fixity", { method: "POST" });
  $("#fixity-result").textContent = r.ok ? `All ${r.checked} blobs verified. Integrity intact.` : `${r.failures.length} of ${r.checked} failed fixity.`;
});

// ---------- users ----------
async function loadUsers() {
  const data = await api("/api/users");
  $("#user-rows").innerHTML = data.users.map(u =>
    `<tr><td>${esc(u.username)}</td><td>${esc(u.email||"")}</td><td>${u.role}</td><td>${u.is_active?"Yes":"No"}</td><td>${(u.last_login||"").slice(0,16).replace("T"," ")}</td></tr>`).join("");
}
$("#btn-new-user").addEventListener("click", async () => {
  const username = prompt("Username"); if (!username) return;
  const password = prompt("Temporary password"); if (!password) return;
  const role = prompt("Role (admin/editor/contributor/viewer)", "contributor") || "viewer";
  await api("/api/users", { json: { username, password, role } }); loadUsers();
});

// ---------- audit ----------
async function loadAudit() {
  const data = await api("/api/audit");
  $("#audit-rows").innerHTML = data.entries.map(e =>
    `<tr><td>${(e.ts||"").slice(0,19).replace("T"," ")}</td><td>${esc(e.username||"-")}</td><td>${esc(e.action)}</td>
     <td>${esc(e.target_type||"")} ${esc((e.target_id||"").slice(0,8))}</td><td>${esc(e.detail||"")}</td><td>${esc(e.ip||"")}</td></tr>`).join("");
}

// ---------- boot ----------
(async function boot() {
  if (state.token) {
    try { state.user = await api("/api/auth/me"); enterApp(); return; } catch {}
  }
  $("#login").classList.remove("hidden");
})();
