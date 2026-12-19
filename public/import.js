// Client-side script-pack importer: images / PDF -> optimized JPEG -> upload assets -> manifest.json
const state = {
  packId: '',
  title: '',
  subtitle: '',
  description: '',
  roleCount: 4,
  roles: [
    { id: 'vampire', name: '角色一', realName: '', files: [], coverFile: null },
    { id: 'demon', name: '角色二', realName: '', files: [], coverFile: null },
    { id: 'doctor', name: '角色三', realName: '', files: [], coverFile: null },
    { id: 'witch', name: '角色四', realName: '', files: [], coverFile: null },
  ],
  seg1: '1-7',
  seg2: '8-11',
  seg3: '12',
  segEnding: '14',
  areasText: 'default|全场|1-999|',
  clues: [],              // { number, round, areaId, title, blob, previewUrl }
  docs: { organizer: [], truth: [], public: [] },
  ap1: 5,
  ap2: 10,
  overwrite: false,
  importing: false,
  progress: 0,
  logs: [],
};

const $ = (s, r = document) => r.querySelector(s);
const esc = s => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function toast(text, err = false) {
  const root = $('#toast-root');
  const el = document.createElement('div');
  el.className = 'toast' + (err ? ' error' : '');
  el.textContent = text;
  root.appendChild(el);
  setTimeout(() => el.remove(), 3200);
}
function log(msg) {
  state.logs.push(`[${new Date().toTimeString().slice(0, 8)}] ${msg}`);
  const box = $('#import-log');
  if (box) { box.textContent = state.logs.join('\n'); box.scrollTop = box.scrollHeight; }
}
function setProgress(p) {
  state.progress = p;
  const bar = $('#import-progress > i');
  if (bar) bar.style.width = `${Math.round(p * 100)}%`;
}

function slugify(s) {
  return String(s || '').trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32);
}
function naturalCompare(a, b) {
  return String(a).localeCompare(String(b), 'zh-CN', { numeric: true, sensitivity: 'base' });
}
function parseRange(str) {
  const out = [];
  for (const part of String(str || '').split(',')) {
    const p = part.trim();
    if (!p) continue;
    const m = p.match(/^(\d+)\s*-\s*(\d+)$/);
    if (m) { const a = Number(m[1]), b = Number(m[2]); for (let i = Math.min(a, b); i <= Math.max(a, b); i++) out.push(i); }
    else if (/^\d+$/.test(p)) out.push(Number(p));
  }
  return out;
}
function parseAreas() {
  const lines = state.areasText.split('\n').map(l => l.trim()).filter(Boolean);
  const areas = [];
  for (const line of lines) {
    const [idRaw, nameRaw, rangeRaw, ownerRaw] = line.split('|').map(x => (x || '').trim());
    let id = slugify(idRaw) || (`area${areas.length + 1}`);
    let numbers = [];
    const range = rangeRaw || '1-999';
    const m = range.match(/^(\d+)\s*-\s*(\d+)$/);
    if (m) { for (let i = Number(m[1]); i <= Number(m[2]); i++) numbers.push(i); }
    else if (/^\d+$/.test(range)) numbers.push(Number(range));
    areas.push({ id, name: nameRaw || id, ownerRole: ownerRaw || null, numbers });
  }
  if (!areas.length) areas.push({ id: 'default', name: '全场', ownerRole: null, numbers: [] });
  return areas;
}
function areaForNumber(num, areas) {
  const a = areas.find(x => x.numbers.includes(num));
  return a ? a.id : areas[0]?.id || 'default';
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------
function render() {
  const app = $('#import-app');
  if (!app) return;
  app.innerHTML = renderForm();
  bindDynamic();
  renderClueTable();
  renderDocsSummary();
  const logBox = $('#import-log');
  if (logBox) logBox.textContent = state.logs.join('\n');
  setProgress(state.progress);
}

function renderForm() {
  const areas = parseAreas();
  return `
  <div class="section">
    <h3><span class="step-num">1</span>基本信息</h3>
    <div class="grid-2">
      <div class="field"><label>剧本包 ID（英文小写/数字，用于 URL 与素材路径）</label><input id="f-pack-id" type="text" value="${esc(state.packId)}" placeholder="例如：kuijing2" /></div>
      <div class="field"><label>剧本标题</label><input id="f-title" type="text" value="${esc(state.title)}" placeholder="例如：我的剧本" /></div>
    </div>
    <div class="field"><label>副标题</label><input id="f-subtitle" type="text" value="${esc(state.subtitle)}" placeholder="例如：4 人半开放 · 仙侠谋杀之谜" /></div>
    <div class="field"><label>简介</label><textarea id="f-desc" rows="2">${esc(state.description)}</textarea></div>
    <div class="row">
      <div class="field" style="width:180px"><label>角色数</label><input id="f-role-count" type="number" min="1" max="10" value="${state.roles.length}" /></div>
      <div class="field" style="width:160px"><label>第一幕 AP</label><input id="f-ap1" type="number" value="${state.ap1}" /></div>
      <div class="field" style="width:160px"><label>第二幕 AP</label><input id="f-ap2" type="number" value="${state.ap2}" /></div>
    </div>
    <div class="table-wrap">
      <table class="import-table">
        <thead><tr><th style="width:160px">角色 ID</th><th style="width:180px">角色名（面具/称号）</th><th style="width:180px">真实姓名（可空）</th><th>操作</th></tr></thead>
        <tbody id="role-defs">
          ${state.roles.map((r, i) => `
            <tr data-role-row="${i}">
              <td><input data-role-field="id" data-i="${i}" value="${esc(r.id)}" /></td>
              <td><input data-role-field="name" data-i="${i}" value="${esc(r.name)}" /></td>
              <td><input data-role-field="realName" data-i="${i}" value="${esc(r.realName)}" /></td>
              <td><button class="btn small danger" data-action="del-role" data-i="${i}">删除</button></td>
            </tr>`).join('')}
        </tbody>
      </table>
    </div>
    <div class="row" style="margin-top:8px"><button class="btn small" data-action="add-role">+ 添加角色</button></div>
  </div>

  <div class="section">
    <h3><span class="step-num">2</span>角色剧本素材（图片或 PDF）</h3>
    <p class="muted-note">每个角色可选择多张图片或一个 PDF。页码按所选文件自然排序后的顺序编号（1 开始）。分幕范围用“1-7,8-11,12,14”这类写法，按页码切分；第 14 页这类结局页用于“结局”图片。第一页会自动作为封面（也可单独指定封面文件）。</p>
    <div class="row" style="margin-bottom:10px">
      <div class="field" style="width:170px"><label>第一幕页码</label><input id="f-seg1" type="text" value="${esc(state.seg1)}" /></div>
      <div class="field" style="width:170px"><label>第二幕页码</label><input id="f-seg2" type="text" value="${esc(state.seg2)}" /></div>
      <div class="field" style="width:170px"><label>第三幕页码</label><input id="f-seg3" type="text" value="${esc(state.seg3)}" /></div>
      <div class="field" style="width:170px"><label>结局页</label><input id="f-seg-ending" type="text" value="${esc(state.segEnding)}" /></div>
    </div>
    ${state.roles.map((r, i) => `
      <div class="role-block">
        <div class="row between"><b>${esc(r.name || ('角色 ' + (i + 1)))} <span class="muted small">(${esc(r.id)})</span></b>
          <span class="muted small">${r.files.length ? `已选 ${r.files.length} 个文件` : '尚未选择文件'}</span>
        </div>
        <div class="grid-2" style="margin-top:8px">
          <div class="field"><label>角色剧本文件（可多选图片 / PDF）</label><input type="file" id="role-files-${i}" data-role-files="${i}" accept="image/*,.pdf" multiple /></div>
          <div class="field"><label>封面文件（可选，单张图片）</label><input type="file" id="role-cover-${i}" data-role-cover="${i}" accept="image/*" /></div>
        </div>
        <div class="file-list">${r.files.map(f => esc(f.name)).join('、') || ''}</div>
      </div>`).join('')}
  </div>

  <div class="section">
    <h3><span class="step-num">3</span>区域与线索卡（图片 / PDF 九宫格拆分）</h3>
    <p class="muted-note">区域格式（每行）：<code>区域ID|区域名|编号范围|房主角色ID(可空)</code>；例如 <code>room1|一号房间|1-7|role1</code>。房主角色ID用于“不能调查自己的房间”规则。</p>
    <div class="field"><label>区域配置</label><textarea id="f-areas" rows="4">${esc(state.areasText)}</textarea></div>
    <div class="grid-2">
      <div class="field">
        <label>上传线索图片（文件名如 1A.jpg / 2B.jpg 会自动识别编号与回合）</label>
        <input type="file" id="f-clue-images" accept="image/*" multiple />
      </div>
      <div class="field">
        <label>PDF 九宫格拆分（一页 3×3 九个线索）</label>
        <div class="row">
          <input type="file" id="f-clue-pdf" accept=".pdf" style="flex:1;min-width:140px" />
          <input id="f-pdf-start" type="number" value="1" title="起始编号" style="width:80px;background:var(--bg-soft);border:1px solid var(--line);border-radius:8px;padding:6px" />
          <select id="f-pdf-round" style="width:70px;background:var(--bg-soft);border:1px solid var(--line);border-radius:8px;padding:6px">
            <option value="A">A</option><option value="B">B</option><option value="C">C</option>
          </select>
          <button class="btn small primary" id="btn-pdf-split">拆分</button>
        </div>
        <div class="muted-note">编号、回合、标题可在下方表格继续修改；拆分按从左到右、从上到下顺序编号。</div>
      </div>
    </div>
    <div class="small-gap" style="margin:8px 0">
      <span class="chip">线索数：${state.clues.length}</span>
      <span class="chip">区域：${areas.map(a => esc(a.name)).join(' / ')}</span>
      <button class="btn small danger" data-action="clear-clues">清空线索</button>
    </div>
    <div class="table-wrap" style="max-height:420px;overflow:auto">
      <table class="import-table">
        <thead><tr><th style="width:60px">预览</th><th style="width:100px">线索 ID</th><th style="width:80px">编号</th><th style="width:70px">回合</th><th style="width:140px">区域</th><th>标题</th><th style="width:60px">操作</th></tr></thead>
        <tbody id="clue-tbody"></tbody>
      </table>
    </div>
  </div>

  <div class="section">
    <h3><span class="step-num">4</span>其他文档（组织者手册 / 真相 / 公共资料）</h3>
    <p class="muted-note">可上传图片或 PDF（按页转为图片），会按上传顺序存入对应文档组。</p>
    <div class="grid-3">
      <div class="field"><label>组织者手册</label><input type="file" id="f-doc-organizer" accept="image/*,.pdf" multiple /><div class="file-list" id="doc-sum-organizer"></div></div>
      <div class="field"><label>真相手册</label><input type="file" id="f-doc-truth" accept="image/*,.pdf" multiple /><div class="file-list" id="doc-sum-truth"></div></div>
      <div class="field"><label>公共资料（地图 / 背景 / 简介）</label><input type="file" id="f-doc-public" accept="image/*,.pdf" multiple /><div class="file-list" id="doc-sum-public"></div></div>
    </div>
  </div>

  <div class="section">
    <h3><span class="step-num">5</span>生成并导入</h3>
    <label class="check-row"><input id="f-overwrite" type="checkbox" ${state.overwrite ? 'checked' : ''} /> 如果同名剧本包已存在，覆盖它</label>
    <div class="row">
      <button class="btn primary" id="btn-import" ${state.importing ? 'disabled' : ''}>${state.importing ? '正在导入…' : '开始导入剧本包'}</button>
      <span class="muted small">导入后可在首页创建房间时选择该剧本包。AI 角色秘密与特殊事件可在 manifest.json 中继续补充。</span>
    </div>
    <div class="progress-bar" id="import-progress"><i></i></div>
    <div class="log-box" id="import-log"></div>
  </div>`;
}

function renderClueTable() {
  const tbody = $('#clue-tbody');
  if (!tbody) return;
  const areas = parseAreas();
  tbody.innerHTML = state.clues.map((c, i) => `
    <tr>
      <td><img src="${esc(c.previewUrl)}" alt="" /></td>
      <td><b>${esc(String(c.number) + c.round)}</b></td>
      <td><input type="number" data-clue-field="number" data-i="${i}" value="${c.number}" /></td>
      <td><select data-clue-field="round" data-i="${i}">${['A', 'B', 'C'].map(r => `<option value="${r}" ${c.round === r ? 'selected' : ''}>${r}</option>`).join('')}</select></td>
      <td><select data-clue-field="areaId" data-i="${i}">${areas.map(a => `<option value="${esc(a.id)}" ${c.areaId === a.id ? 'selected' : ''}>${esc(a.name)}</option>`).join('')}</select></td>
      <td><input type="text" data-clue-field="title" data-i="${i}" value="${esc(c.title)}" /></td>
      <td><button class="btn small danger" data-action="del-clue" data-i="${i}">删除</button></td>
    </tr>`).join('') || '<tr><td colspan="7" class="muted small">还没有线索卡</td></tr>';
}

function renderDocsSummary() {
  for (const key of ['organizer', 'truth', 'public']) {
    const el = document.getElementById('doc-sum-' + key);
    if (el) el.textContent = (state.docs[key] || []).map(f => f.name).join('、');
  }
}

function bindDynamic() {
  // none needed; event delegation handles most; file bindings use change listener
}

// ---------------------------------------------------------------------------
// Image / PDF processing
// ---------------------------------------------------------------------------
let pdfjsLibPromise = null;
async function getPdfjs() {
  if (!pdfjsLibPromise) {
    pdfjsLibPromise = import('/vendor/pdf.mjs').then(m => {
      m.GlobalWorkerOptions.workerSrc = '/vendor/pdf.worker.mjs';
      return m;
    });
  }
  return pdfjsLibPromise;
}
function loadImageFromBlob(blob) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
    img.onerror = (e) => { URL.revokeObjectURL(url); reject(new Error('图片读取失败')); };
    img.src = url;
  });
}
function canvasToBlob(canvas, type = 'image/jpeg', quality = 0.84) {
  return new Promise((resolve, reject) => {
    canvas.toBlob(b => b ? resolve(b) : reject(new Error('canvas 编码失败')), type, quality);
  });
}
async function resizeImageBlob(file, maxWidth = 1300, quality = 0.84) {
  const img = await loadImageFromBlob(file);
  const scale = Math.min(1, maxWidth / img.width);
  const w = Math.max(1, Math.round(img.width * scale));
  const h = Math.max(1, Math.round(img.height * scale));
  const canvas = document.createElement('canvas');
  canvas.width = w; canvas.height = h;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, w, h);
  ctx.drawImage(img, 0, 0, w, h);
  return await canvasToBlob(canvas, 'image/jpeg', quality);
}
async function pdfPagesToBlobs(file, maxWidth = 1300, quality = 0.84) {
  const pdfjs = await getPdfjs();
  const data = await file.arrayBuffer();
  const doc = await pdfjs.getDocument({ data }).promise;
  const out = [];
  for (let p = 1; p <= doc.numPages; p++) {
    const page = await doc.getPage(p);
    const base = page.getViewport({ scale: 1 });
    const scale = Math.min(2.5, maxWidth / base.width);
    const viewport = page.getViewport({ scale });
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(viewport.width);
    canvas.height = Math.round(viewport.height);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvasContext: ctx, viewport }).promise;
    out.push(await canvasToBlob(canvas, 'image/jpeg', quality));
  }
  await doc.destroy();
  return out;
}
async function fileToPageBlobs(file, maxWidth = 1300) {
  if (file.type === 'application/pdf' || /\.pdf$/i.test(file.name)) return pdfPagesToBlobs(file, maxWidth);
  return [await resizeImageBlob(file, maxWidth)];
}

function trimCanvas(canvas, threshold = 242, pad = 10) {
  const ctx = canvas.getContext('2d');
  const { width: w, height: h } = canvas;
  const data = ctx.getImageData(0, 0, w, h).data;
  let minX = w, minY = h, maxX = -1, maxY = -1;
  for (let y = 0; y < h; y += 2) {
    for (let x = 0; x < w; x += 2) {
      const i = (y * w + x) * 4;
      if (data[i] < threshold || data[i + 1] < threshold || data[i + 2] < threshold) {
        if (x < minX) minX = x; if (x > maxX) maxX = x;
        if (y < minY) minY = y; if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < minX || maxY < minY) return canvas;
  minX = Math.max(0, minX - pad); minY = Math.max(0, minY - pad);
  maxX = Math.min(w - 1, maxX + pad); maxY = Math.min(h - 1, maxY + pad);
  const out = document.createElement('canvas');
  out.width = maxX - minX + 1; out.height = maxY - minY + 1;
  out.getContext('2d').drawImage(canvas, minX, minY, out.width, out.height, 0, 0, out.width, out.height);
  return out;
}

async function splitPdfNine(file, { startNumber = 1, round = 'A', titlePrefix = '线索' } = {}) {
  const pdfjs = await getPdfjs();
  const data = await file.arrayBuffer();
  const doc = await pdfjs.getDocument({ data }).promise;
  const areas = parseAreas();
  const results = [];
  let num = startNumber;
  for (let p = 1; p <= doc.numPages; p++) {
    const page = await doc.getPage(p);
    const base = page.getViewport({ scale: 1 });
    const scale = Math.min(3, 1800 / base.width);
    const viewport = page.getViewport({ scale });
    const full = document.createElement('canvas');
    full.width = Math.round(viewport.width);
    full.height = Math.round(viewport.height);
    const fctx = full.getContext('2d');
    fctx.fillStyle = '#fff'; fctx.fillRect(0, 0, full.width, full.height);
    await page.render({ canvasContext: fctx, viewport }).promise;
    const cw = full.width / 3, ch = full.height / 3;
    for (let r = 0; r < 3; r++) {
      for (let c = 0; c < 3; c++) {
        const cell = document.createElement('canvas');
        cell.width = Math.round(cw);
        cell.height = Math.round(ch);
        const cctx = cell.getContext('2d');
        cctx.drawImage(full, Math.round(c * cw), Math.round(r * ch), Math.round(cw), Math.round(ch), 0, 0, cell.width, cell.height);
        const trimmed = trimCanvas(cell);
        const blob = await canvasToBlob(trimmed, 'image/jpeg', 0.86);
        const number = num++;
        const areaId = areaForNumber(number, areas);
        results.push({
          number, round, areaId,
          title: `${titlePrefix} ${number}${round}`,
          blob,
          previewUrl: URL.createObjectURL(blob),
        });
      }
    }
    log(`PDF 第 ${p}/${doc.numPages} 页已拆分为 9 条线索`);
    await new Promise(r => setTimeout(r, 0));
  }
  await doc.destroy();
  return results;
}

// ---------------------------------------------------------------------------
// Upload / manifest building
// ---------------------------------------------------------------------------
async function uploadAsset(packId, relPath, blob) {
  const url = `/api/import/${packId}/asset?path=${encodeURIComponent(relPath)}`;
  const res = await fetch(url, { method: 'PUT', headers: { 'Content-Type': 'application/octet-stream' }, body: blob });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `上传失败 ${relPath}`);
  return data.url;
}

async function doImport() {
  if (state.importing) return;
  // read current form values
  state.packId = slugify($('#f-pack-id')?.value || '');
  state.title = ($('#f-title')?.value || '').trim();
  state.subtitle = ($('#f-subtitle')?.value || '').trim();
  state.description = ($('#f-desc')?.value || '').trim();
  state.ap1 = Number($('#f-ap1')?.value) || 5;
  state.ap2 = Number($('#f-ap2')?.value) || 10;
  state.seg1 = $('#f-seg1')?.value || '1-7';
  state.seg2 = $('#f-seg2')?.value || '8-11';
  state.seg3 = $('#f-seg3')?.value || '12';
  state.segEnding = $('#f-seg-ending')?.value || '14';
  state.areasText = $('#f-areas')?.value || '';
  state.overwrite = !!$('#f-overwrite')?.checked;

  if (!state.packId) return toast('请填写英文剧本包 ID', true);
  if (!state.title) return toast('请填写剧本标题', true);
  const roles = state.roles.filter(r => r.id && r.name);
  if (!roles.length) return toast('至少需要一个角色', true);
  const areas = parseAreas();
  if (!state.clues.length) {
    if (!confirm('还没有添加任何线索卡，仍要继续导入吗？')) return;
  }
  // validate clues unique ids
  const ids = new Set();
  for (const c of state.clues) {
    const id = `${c.number}${c.round}`;
    if (!c.number || ids.has(id)) return toast(`线索编号重复或无效：${id}`, true);
    ids.add(id);
  }

  state.importing = true;
  state.logs = [];
  state.progress = 0;
  render();
  log('开始导入剧本包：' + state.packId);

  try {
    const manifest = {
      id: state.packId,
      title: state.title,
      subtitle: state.subtitle,
      description: state.description,
      roleCount: roles.length,
      roles: [],
      phases: [],
      areas: [],
      clues: [],
      docs: { public: [], organizer: [], truth: [], background: [] },
      special: {},
      ai: { opening: `【AI 主持】欢迎来到《${state.title}》。请各位玩家阅读自己的剧本，按阶段进行调查与讨论。`, murdererRoleId: null, roleProfiles: {} },
    };

    const totalWork = Math.max(1, roles.length + state.clues.length + state.docs.organizer.length + state.docs.truth.length + state.docs.public.length);
    let done = 0;
    const tick = () => { done++; setProgress(Math.min(0.99, done / totalWork)); };

    // ---- roles script pages ----
    const seg1 = parseRange(state.seg1), seg2 = parseRange(state.seg2), seg3 = parseRange(state.seg3), segEnding = parseRange(state.segEnding);
    for (let ri = 0; ri < roles.length; ri++) {
      const r = roles[ri];
      const rid = slugify(r.id);
      if (!rid) throw new Error('角色 ID 无效');
      const files = [...(r.files || [])].sort((a, b) => naturalCompare(a.name, b.name));
      if (!files.length) throw new Error(`角色「${r.name}」还没有选择剧本文件`);
      log(`处理角色 ${r.name} 的 ${files.length} 个文件…`);
      const pages = [];
      for (const f of files) {
        const blobs = await fileToPageBlobs(f, 1300);
        pages.push(...blobs);
      }
      log(`角色 ${r.name} 共 ${pages.length} 页`);
      // cover
      let coverBlob;
      if (r.coverFile) coverBlob = await resizeImageBlob(r.coverFile, 900, 0.84);
      else coverBlob = pages[0] ? await (async () => {
        const bmp = await loadImageFromBlob(pages[0]);
        const scale = Math.min(1, 900 / bmp.width);
        const c = document.createElement('canvas');
        c.width = Math.round(bmp.width * scale); c.height = Math.round(bmp.height * scale);
        c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
        return canvasToBlob(c, 'image/jpeg', 0.84);
      })() : null;
      const coverUrl = coverBlob ? await uploadAsset(state.packId, `roles/${rid}/cover.jpg`, coverBlob) : '';
      // upload pages
      const pageUrls = [];
      for (let i = 0; i < pages.length; i++) {
        const name = `p${String(i + 1).padStart(2, '0')}.jpg`;
        pageUrls.push(await uploadAsset(state.packId, `roles/${rid}/${name}`, pages[i]));
      }
      const segPages = {};
      const mapSeg = (arr) => arr.map(n => pageUrls[n - 1]).filter(Boolean);
      const p1 = mapSeg(seg1), p2 = mapSeg(seg2), p3 = mapSeg(seg3);
      if (p1.length) segPages['1'] = p1;
      if (p2.length) segPages['2'] = p2;
      if (p3.length) segPages['3'] = p3;
      let endingImage = '';
      const endingIdx = segEnding.length ? segEnding[segEnding.length - 1] : pages.length;
      if (pageUrls[endingIdx - 1]) {
        endingImage = await uploadAsset(state.packId, `roles/${rid}/ending.jpg`, pages[endingIdx - 1]);
      }
      manifest.roles.push({
        id: rid, name: r.name, realName: r.realName || '',
        cover: coverUrl, segmentPages: segPages, endingImage,
      });
      tick();
      log(`角色 ${r.name} 上传完成（${pages.length} 页）`);
    }

    // ---- areas ----
    manifest.areas = areas.map(a => ({
      id: a.id, name: a.name,
      ownerRole: a.ownerRole && roles.some(r => slugify(r.id) === a.ownerRole) ? a.ownerRole : null,
      numbers: a.numbers,
    }));

    // ---- clues ----
    for (let ci = 0; ci < state.clues.length; ci++) {
      const c = state.clues[ci];
      if (!c.blob && c.file) {
        c.blob = await resizeImageBlob(c.file, 1050, 0.82);
      }
      if (!c.blob) throw new Error(`线索 ${c.number}${c.round} 缺少图片数据`);
      const id = `${c.number}${c.round}`;
      const url = await uploadAsset(state.packId, `clues/${id}.jpg`, c.blob);
      const areaId = manifest.areas.some(a => a.id === c.areaId) ? c.areaId : manifest.areas[0]?.id || 'default';
      manifest.clues.push({
        id, number: Number(c.number), round: c.round, area: areaId,
        title: c.title || `线索 ${id}`, image: url,
      });
      tick();
      if (ci % 10 === 0) log(`上传线索 ${ci + 1}/${state.clues.length}…`);
    }
    manifest.clues.sort((a, b) => a.number - b.number);
    // fill area numbers if default area has none
    for (const a of manifest.areas) {
      if (!a.numbers || !a.numbers.length) a.numbers = manifest.clues.filter(c => c.area === a.id).map(c => c.number);
    }

    // ---- docs ----
    const docGroups = [
      ['organizer', 'docs/organizer', 1500],
      ['truth', 'docs/truth', 1500],
      ['public', 'docs/public', 1200],
    ];
    for (const [key, prefix, width] of docGroups) {
      const files = state.docs[key] || [];
      let idx = 0;
      for (const f of files) {
        const blobs = await fileToPageBlobs(f, width);
        for (const b of blobs) {
          idx++;
          const rel = `${prefix}_${String(idx).padStart(2, '0')}.jpg`;
          const url = await uploadAsset(state.packId, rel, b);
          const title = blobs.length > 1 ? `${f.name.replace(/\.[^.]+$/, '')} 第${idx}页` : f.name.replace(/\.[^.]+$/, '');
          if (key === 'public') manifest.docs.public.push({ id: `doc_${idx}`, title, image: url });
          else manifest.docs[key].push({ title, image: url });
        }
        tick();
      }
      log(`文档组 ${key} 上传完成（${idx} 页）`);
    }

    // ---- phases ----
    const areaIds = manifest.areas.map(a => a.id);
    manifest.phases = [
      { id: 'act1', name: '第一幕', shortName: '第一幕', segment: '1', apGrant: state.ap1, allowedRounds: ['A'], openAreas: areaIds, privateChat: true, allowSafe: false, isVote: false, isReveal: false, instructions: '阅读第一幕剧本，按 AP 调查开放区域（A 类线索）。' },
      { id: 'act2', name: '第二幕', shortName: '第二幕', segment: '2', apGrant: state.ap2, allowedRounds: ['A', 'B'], openAreas: areaIds, privateChat: true, allowSafe: false, isVote: false, isReveal: false, instructions: '阅读第二幕剧本，可调查 A / B 类线索，允许一对一私聊。' },
      { id: 'act3', name: '第三幕', shortName: '第三幕', segment: '3', apGrant: 0, allowedRounds: ['A', 'B'], openAreas: areaIds, privateChat: false, allowSafe: false, isVote: false, isReveal: false, instructions: '阅读第三幕/尾声，集体讨论。' },
      { id: 'vote', name: '最终投票', shortName: '投票', segment: null, apGrant: 0, allowedRounds: [], openAreas: [], privateChat: false, allowSafe: false, isVote: true, isReveal: false, instructions: '请秘密指认凶手。' },
      { id: 'reveal', name: '复盘结局', shortName: '复盘', segment: null, apGrant: 0, allowedRounds: [], openAreas: [], privateChat: false, allowSafe: false, isVote: false, isReveal: true, instructions: '查看真相与各自结局。' },
    ];

    log('上传 manifest 并完成导入…');
    const res = await fetch(`/api/import/${state.packId}/finalize`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ manifest, overwrite: state.overwrite }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || '导入失败');
    setProgress(1);
    state.importing = false;
    log(`✅ 导入成功：${data.pack?.title || state.title}（${data.pack?.roles?.length || 0} 角色，${manifest.clues.length} 线索）`);
    render();
    toast('剧本包导入成功！现在可以返回首页创建房间');
  } catch (e) {
    state.importing = false;
    log('❌ 导入失败：' + (e.message || e));
    render();
    toast(e.message || '导入失败', true);
  }
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------
function handleAddFilesToClues(files) {
  const areas = parseAreas();
  const list = [...files].sort((a, b) => naturalCompare(a.name, b.name));
  let maxNum = state.clues.reduce((m, c) => Math.max(m, Number(c.number) || 0), 0);
  for (const file of list) {
    const stem = file.name.replace(/\.[^.]+$/, '');
    const m = stem.match(/^(\d+)\s*([A-Za-z]?)/);
    let number = m ? Number(m[1]) : ++maxNum;
    if (m && !m[2]) maxNum = Math.max(maxNum, number);
    let round = (m && m[2] ? m[2].toUpperCase() : 'A');
    if (!['A', 'B', 'C'].includes(round)) round = 'A';
    const areaId = areaForNumber(number, areas);
    state.clues.push({
      number, round, areaId,
      title: stem,
      file,
      blob: null,
      previewUrl: URL.createObjectURL(file),
    });
  }
  render();
}

document.addEventListener('click', async (e) => {
  const el = e.target.closest('[data-action]');
  if (el) {
    const action = el.dataset.action;
    if (action === 'add-role') {
      state.roleCount = state.roles.length + 1;
      state.roles.push({ id: `role${state.roles.length + 1}`, name: `角色 ${state.roles.length + 1}`, realName: '', files: [], coverFile: null });
      render(); return;
    }
    if (action === 'del-role') {
      const i = Number(el.dataset.i);
      state.roles.splice(i, 1);
      render(); return;
    }
    if (action === 'del-clue') {
      const i = Number(el.dataset.i);
      state.clues.splice(i, 1);
      render(); return;
    }
    if (action === 'clear-clues') {
      if (!confirm('清空所有已添加的线索？')) return;
      state.clues = [];
      render(); return;
    }
  }
  if (e.target.id === 'btn-pdf-split') {
    const input = $('#f-clue-pdf');
    const file = input?.files?.[0];
    if (!file) return toast('请先选择 PDF 文件', true);
    const startNumber = Number($('#f-pdf-start')?.value) || 1;
    const round = $('#f-pdf-round')?.value || 'A';
    toast('正在拆分 PDF…');
    try {
      const items = await splitPdfNine(file, { startNumber, round, titlePrefix: '线索' });
      state.clues.push(...items);
      input.value = '';
      render();
      toast(`已拆分出 ${items.length} 条线索`);
    } catch (err) {
      console.error(err);
      toast('PDF 拆分失败：' + err.message, true);
    }
    return;
  }
  if (e.target.id === 'btn-import') {
    doImport();
    return;
  }
});

document.addEventListener('input', (e) => {
  const el = e.target;
  const id = el.id;
  if (id === 'f-pack-id') { state.packId = slugify(el.value); return; }
  if (id === 'f-title') { state.title = el.value; return; }
  if (id === 'f-subtitle') { state.subtitle = el.value; return; }
  if (id === 'f-desc') { state.description = el.value; return; }
  if (id === 'f-ap1') { state.ap1 = Number(el.value) || 0; return; }
  if (id === 'f-ap2') { state.ap2 = Number(el.value) || 0; return; }
  if (id === 'f-seg1') { state.seg1 = el.value; return; }
  if (id === 'f-seg2') { state.seg2 = el.value; return; }
  if (id === 'f-seg3') { state.seg3 = el.value; return; }
  if (id === 'f-seg-ending') { state.segEnding = el.value; return; }
  if (id === 'f-areas') { state.areasText = el.value; return; }
  if (id === 'f-overwrite') { state.overwrite = !!el.checked; return; }
  if (el.dataset.roleField) {
    const i = Number(el.dataset.i);
    const f = el.dataset.roleField;
    if (state.roles[i] && f === 'id') state.roles[i].id = slugify(el.value);
    else if (state.roles[i]) state.roles[i][f] = el.value;
    return;
  }
  if (el.dataset.clueField) {
    const i = Number(el.dataset.i);
    const f = el.dataset.clueField;
    if (!state.clues[i]) return;
    if (f === 'number') state.clues[i].number = Number(el.value) || 0;
    else state.clues[i][f] = el.value;
    return;
  }
});

document.addEventListener('change', (e) => {
  const el = e.target;
  const id = el.id;
  if (id === 'f-role-count') {
    const n = Math.max(1, Math.min(10, Number(el.value) || 1));
    while (state.roles.length < n) state.roles.push({ id: `role${state.roles.length + 1}`, name: `角色 ${state.roles.length + 1}`, realName: '', files: [], coverFile: null });
    while (state.roles.length > n) state.roles.pop();
    render();
    return;
  }
  if (id === 'f-areas') {
    state.areasText = el.value;
    renderClueTable();
    return;
  }
  if (el.dataset.roleFiles !== undefined) {
    const i = Number(el.dataset.roleFiles);
    if (state.roles[i]) {
      state.roles[i].files = [...(el.files || [])];
      const box = el.closest('.role-block');
      if (box) {
        const list = box.querySelector('.file-list');
        if (list) list.textContent = state.roles[i].files.map(f => f.name).join('、');
        const cnt = box.querySelector('.row.between .muted.small');
        if (cnt) cnt.textContent = `已选 ${state.roles[i].files.length} 个文件`;
      }
    }
    return;
  }
  if (el.dataset.roleCover !== undefined) {
    const i = Number(el.dataset.roleCover);
    if (state.roles[i]) state.roles[i].coverFile = el.files?.[0] || null;
    return;
  }
  if (id === 'f-clue-images') {
    if (el.files?.length) {
      handleAddFilesToClues(el.files);
      el.value = '';
    }
    return;
  }
  for (const key of ['organizer', 'truth', 'public']) {
    if (id === 'f-doc-' + key) {
      state.docs[key] = [...(el.files || [])];
      renderDocsSummary();
      return;
    }
  }
});

document.addEventListener('change', (e) => {
  const el = e.target;
  if (el.dataset.clueField === 'round' || el.dataset.clueField === 'areaId' || el.dataset.clueField === 'number') {
    // update the read-only clue ID cell
    const i = Number(el.dataset.i);
    const row = el.closest('tr');
    if (row && state.clues[i]) {
      row.children[1].innerHTML = `<b>${esc(String(state.clues[i].number) + state.clues[i].round)}</b>`;
    }
  }
});

render();
