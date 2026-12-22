/* global EventSource */
(function () {
  'use strict';

  const app = {
    packs: [],
    session: null,
    state: null,
    es: null,
    tab: 'script',
    reader: {},            // key -> {seg, page}
    activeThreadId: null,
    lightbox: null,
    docModal: null,
    hostManifest: null,
    hostDocs: { section: 'organizer', roleId: null, index: 0 },
    llmModal: null,
    noteStatus: '自动保存',
    refreshTimer: null,
    lastPhaseKey: '',
    publicUrl: '',
    clueSearch: '', clueRound: '', clueOnlyFlagged: false,
    docSearch: '', docStatus: '', docOnlyFlagged: false,
    hintLoading: null,
    clockOffset: 0,
    lastExpiredTimerKey: null,
    autoVoice: (function(){ try { return localStorage.getItem('jb_auto_voice') === '1'; } catch { return false; } })(),
    lastSpokenMsgId: null,
    ttsQueue: [],
    ttsBusy: false,
    voice: { joined: false, joining: false, muted: false, localStream: null, peers: new Map() },
  };

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function fmtTime(ts) {
    const d = new Date(ts);
    return d.toTimeString().slice(0, 5);
  }
  function roleName(state, roleId) {
    return state?.pack?.roles?.find(r => r.id === roleId)?.name || roleId || '';
  }

  // ---------------------------------------------------------------------------
  // Toast
  // ---------------------------------------------------------------------------
  function toast(text, isError = false) {
    const root = $('#toast-root');
    const el = document.createElement('div');
    el.className = 'toast' + (isError ? ' error' : '');
    el.textContent = text;
    root.appendChild(el);
    setTimeout(() => el.remove(), 3200);
  }

  // ---------------------------------------------------------------------------
  // API / session
  // ---------------------------------------------------------------------------
  function saveSession(code, session) {
    app.session = { ...session, roomCode: code };
    localStorage.setItem('jb_session_' + code, JSON.stringify(app.session));
  }
  function loadSession(code) {
    try {
      const raw = localStorage.getItem('jb_session_' + code);
      return raw ? JSON.parse(raw) : null;
    } catch { return null; }
  }
  function clearSession() {
    if (app.session?.roomCode) localStorage.removeItem('jb_session_' + app.session.roomCode);
    app.session = null;
    app.state = null;
    if (app.es) { app.es.close(); app.es = null; }
  }
  function roomCodeFromUrl() {
    const u = new URL(location.href);
    const q = u.searchParams.get('room');
    return q ? q.toUpperCase() : '';
  }
  function setUrlRoom(code) {
    const u = new URL(location.href);
    if (code) u.searchParams.set('room', code); else u.searchParams.delete('room');
    history.replaceState(null, '', u.toString());
  }
  async function api(path, opts = {}) {
    const headers = { 'Content-Type': 'application/json', ...(opts.headers || {}) };
    if (app.session?.token && !opts.noAuth) headers['Authorization'] = 'Bearer ' + app.session.token;
    let res;
    try {
      res = await fetch(path, { method: opts.method || 'GET', headers, body: opts.body });
    } catch (e) {
      return { ok: false, status: 0, data: { error: '网络连接失败' } };
    }
    let data = {};
    try { data = await res.json(); } catch { /* ignore */ }
    return { ok: res.ok, status: res.status, data };
  }
  async function doAction(type, payload = {}) {
    if (!app.session) return null;
    const r = await api(`/api/rooms/${app.session.roomCode}/action`, {
      method: 'POST', body: JSON.stringify({ type, ...payload }),
    });
    if (!r.ok) {
      toast(r.data.error || '操作失败', true);
      return null;
    }
    await refreshState();
    return r.data;
  }

  // ---------------------------------------------------------------------------
  // Load / refresh / SSE
  // ---------------------------------------------------------------------------
  async function loadPacks() {
    const r = await api('/api/packs', { noAuth: true });
    if (r.ok) app.packs = r.data.packs || [];
    const c = await api('/api/config', { noAuth: true });
    if (c.ok) app.publicUrl = c.data.publicUrl || '';
  }
  function makeInviteUrl(code) {
    const base = app.publicUrl || location.origin;
    return `${base}/?room=${encodeURIComponent(code)}`;
  }
  async function refreshState() {
    if (!app.session) return;
    const r = await api(`/api/rooms/${app.session.roomCode}/state`);
    if (!r.ok) {
      if (r.status === 401 || r.status === 404) {
        toast(r.data?.error || '房间或身份已失效', true);
        clearSession();
        setUrlRoom('');
        render();
      }
      return;
    }
    app.state = r.data;
    app.clockOffset = (r.data.serverNow || Date.now()) - Date.now();
    // clear active thread if no longer exists / not accepted
    if (app.activeThreadId) {
      const t = app.state.myThreads.find(x => x.id === app.activeThreadId);
      if (!t || !t.accepted) app.activeThreadId = null;
    }
    render();
    maybeAutoSpeak();
  }
  function scheduleRefresh() {
    clearTimeout(app.refreshTimer);
    app.refreshTimer = setTimeout(refreshState, 120);
  }
  function connectSSE() {
    if (app.es) app.es.close();
    if (!app.session) return;
    const code = app.session.roomCode;
    const token = encodeURIComponent(app.session.token);
    const es = new EventSource(`/api/rooms/${code}/events?token=${token}`);
    es.addEventListener('update', scheduleRefresh);
    es.addEventListener('voice', ev => { try { handleVoiceEvent(JSON.parse(ev.data)); } catch (e) { console.warn('voice event', e); } });
    es.onerror = () => { /* browser auto reconnects */ };
    app.es = es;
  }

  // ---------------------------------------------------------------------------
  // Input preservation across re-renders
  // ---------------------------------------------------------------------------
  function snapshotInputs() {
    const snap = { values: {}, activeId: null, selStart: null, selEnd: null };
    $$('input[id], textarea[id], select[id]').forEach(el => {
      snap.values[el.id] = el.type === 'checkbox' ? el.checked : el.value;
    });
    const a = document.activeElement;
    if (a && a.id && (a.tagName === 'INPUT' || a.tagName === 'TEXTAREA')) {
      snap.activeId = a.id;
      try { snap.selStart = a.selectionStart; snap.selEnd = a.selectionEnd; } catch { /* ignore */ }
    }
    return snap;
  }
  function restoreInputs(snap) {
    if (!snap) return;
    for (const [id, val] of Object.entries(snap.values)) {
      const el = document.getElementById(id);
      if (!el) continue;
      if (el.type === 'checkbox') el.checked = val;
      else if (el.value !== val) el.value = val;
    }
    if (snap.activeId) {
      const el = document.getElementById(snap.activeId);
      if (el) {
        el.focus();
        try { if (snap.selStart != null) el.setSelectionRange(snap.selStart, snap.selEnd); } catch { /* ignore */ }
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Rendering
  // ---------------------------------------------------------------------------
  function render() {
    const snap = snapshotInputs();
    const root = $('#app');
    if (!app.session || !app.state) {
      // If we have a session but state not loaded yet, show loading
      if (app.session && !app.state) {
        root.innerHTML = `<div class="main"><div class="section">正在连接房间 ${esc(app.session.roomCode)}…</div></div>`;
      } else {
        root.innerHTML = renderLanding();
      }
      renderModal();
      return;
    }
    if (app.state.status === 'lobby') root.innerHTML = renderLobby();
    else root.innerHTML = renderGame();
    restoreInputs(snap);
    renderModal();
    // scroll chat boxes to bottom
    const chatBox = document.getElementById('public-chat-box');
    if (chatBox) chatBox.scrollTop = chatBox.scrollHeight;
    const privBox = document.getElementById('private-chat-box');
    if (privBox) privBox.scrollTop = privBox.scrollHeight;
    updateTimerDisplay();
  }

  function timerRemainingMs(t) {
    if (!t) return null;
    if (t.running) return Math.max(0, (t.endsAt || 0) - (Date.now() + app.clockOffset));
    return Math.max(0, t.remainingMs || 0);
  }
  function fmtClock(ms) {
    const total = Math.max(0, Math.ceil(ms / 1000));
    const m = Math.floor(total / 60), s = total % 60;
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }
  function updateTimerDisplay() {
    const el = document.getElementById('phase-timer');
    const st = app.state;
    if (!el) return;
    const t = st?.timer;
    if (!t) { el.style.display = 'none'; return; }
    el.style.display = '';
    const ms = timerRemainingMs(t);
    const expired = ms <= 0;
    if (expired) {
      el.textContent = '⏰ 时间到';
      el.className = 'chip warn';
      const key = `${st.code}:${st.phaseIndex}:${t.endsAt || t.remainingMs}`;
      if (app.lastExpiredTimerKey !== key) {
        app.lastExpiredTimerKey = key;
        toast('阶段时间到！房主可在主持台延时或切换阶段', true);
      }
      return;
    }
    el.textContent = `${t.running ? '⏱' : '⏸'} ${fmtClock(ms)}`;
    el.className = 'chip ' + (ms <= 5 * 60 * 1000 ? 'warn' : 'ok');
  }

  // ---- Landing ----
  function renderLanding() {
    const urlCode = roomCodeFromUrl();
    const packs = app.packs.length ? app.packs : [];
    const selectedId = packs[0]?.id || '';
    const selected = packs.find(p => p.id === selectedId);
    return `
    <div class="landing-wrap">
      <div class="hero">
        <h1>线上剧本杀 · 通用引擎</h1>
        <p>原图剧本 · 分阶段阅读 · 线索调查 · AI 主持接管 · 多人联机 · 记录留存</p>
        <div class="row" style="justify-content:center;margin-top:12px">
          <a class="btn small" href="/import.html">＋ 导入新剧本包</a>
        </div>
      </div>
      <div class="landing-grid">
        <div class="card">
          <h2>创建房间</h2>
          <div class="field">
            <label>你的昵称</label>
            <input id="create-name" type="text" maxlength="24" placeholder="例如：小明" />
          </div>
          <div class="field">
            <label>选择剧本包</label>
            <select id="create-pack">
              ${packs.map(p => `<option value="${esc(p.id)}" ${p.id === selectedId ? 'selected' : ''}>${esc(p.title)} · ${esc(p.subtitle || '')}</option>`).join('')}
            </select>
          </div>
          <label class="check-row"><input id="create-ai-dm" type="checkbox" checked /> AI 主持接管（自动推进阶段 / 发放线索 / 处理特殊事件）</label>
          <button class="btn primary" data-action="create-room" style="width:100%">创建房间</button>
          <div class="pack-preview" id="pack-preview">
            ${selected ? renderPackPreview(selected) : '<span class="muted small">暂无剧本包</span>'}
          </div>
        </div>
        <div class="card">
          <h2>加入房间</h2>
          <div class="field">
            <label>房间号</label>
            <input id="join-code" type="text" maxlength="8" placeholder="例如：ABCD" value="${esc(urlCode)}" style="text-transform:uppercase" />
          </div>
          <div class="field">
            <label>你的昵称</label>
            <input id="join-name" type="text" maxlength="24" placeholder="例如：小红" />
          </div>
          <button class="btn primary" data-action="join-room" style="width:100%">加入房间</button>
          <div class="pack-preview">
            <h3>使用说明</h3>
            <p>房主创建房间后把邀请链接发给朋友；玩家打开链接加入并选择角色。游戏内可阅读各自的剧本原图、消耗 AP 调查线索、公聊/私聊、投票。AI 主持会按剧本规则自动控场。</p>
          </div>
        </div>
      </div>
    </div>`;
  }
  function renderPackPreview(pack) {
    return `
      <h3>${esc(pack.title)} <span class="muted small">${esc(pack.subtitle || '')}</span></h3>
      <p>${esc(pack.description || '')}</p>
      <div class="pack-roles">
        ${pack.roles.map(r => `<span class="chip">${esc(r.name)}</span>`).join('')}
      </div>
      <p class="small" style="margin-top:8px">阶段：${pack.phases.map(p => esc(p.shortName || p.name)).join(' → ')}</p>`;
  }

  // ---- Lobby ----
  function renderLobby() {
    const st = app.state;
    const pack = st.pack;
    const me = st.you;
    const inviteUrl = makeInviteUrl(st.code);
    const missing = pack.roles.filter(r => !st.players.some(p => p.roleId === r.id));
    const roleCards = pack.roles.map(r => {
      const occupied = st.players.find(p => p.roleId === r.id);
      const mine = occupied && occupied.id === me.id;
      let statusHtml = '<span class="sub">空缺</span>';
      let actions = '';
      if (occupied) {
        statusHtml = `<span class="sub">${esc(occupied.name)} ${occupied.isAI ? '<span class="chip warn">AI 托管</span>' : occupied.isHost ? '<span class="chip">房主</span>' : ''}</span>`;
        if (mine) actions += `<button class="btn small" disabled>已选择</button>`;
        if (occupied.isAI && me.isHost) actions += `<button class="btn small danger" data-action="toggle-ai" data-role="${r.id}">取消 AI</button>` + `<button class="btn small primary" data-action="host-claim-role" data-role="${r.id}">房主补位</button>`;
      } else {
        actions += `<button class="btn small primary" data-action="select-role" data-role="${r.id}">选择此角色</button>`;
        if (me.isHost) actions += `<button class="btn small" data-action="toggle-ai" data-role="${r.id}">AI 补位</button>`;
      }
      return `
      <div class="role-card ${mine ? 'mine' : ''}">
        <img src="${esc(r.cover)}" alt="${esc(r.name)}" data-lightbox="${esc(r.cover)}" />
        <div class="body">
          <div class="name">${esc(r.name)}</div>
          ${statusHtml}
          <div class="actions">${actions}</div>
        </div>
      </div>`;
    }).join('');

    const roster = st.players.map(p => `
      <span class="chip ${p.id === me.id ? 'accent' : ''}">
        ${esc(p.name)}${p.roleName ? ' · ' + esc(p.roleName) : ' · 主持/旁观'}
        ${p.isAI ? ' · AI' : ''}${p.isHost ? ' · 房主' : ''}
      </span>`).join('');

    return `
    <div class="topbar">
      <div class="brand">${esc(pack.title)}</div>
      <div class="meta">
        <span class="chip ${st.aiDm ? 'ok' : ''}">${st.aiDm ? 'AI 主持已开启' : '人工主持'}</span>
        <span class="chip ${st.llm?.ready ? 'ok' : 'warn'}">${st.llm?.ready ? 'AI 玩家：' + esc(st.llm.model) : 'AI 玩家：规则模式'}</span>
        <button class="btn small" data-action="copy-invite">复制邀请链接</button>
        <button class="btn small ghost" data-action="leave-room">退出</button>
      </div>
    </div>
    <div class="main">
      <div class="section">
        <div class="row between">
          <div>
            <div class="muted small">房间号</div>
            <div class="lobby-code">${esc(st.code)}</div>
          </div>
          <div class="muted small" style="text-align:right">
            邀请链接：<span style="word-break:break-all">${esc(inviteUrl)}</span>
          </div>
        </div>
        <p class="muted small" style="margin:10px 0 0">${esc(pack.description || '')}</p>
      </div>

      <div class="section">
        <h3>选择角色（4 人本）</h3>
        <div class="role-cards">${roleCards}</div>
        <div class="row" style="margin-top:12px">
          <span class="muted small">已加入：</span>${roster}
        </div>
      </div>

      <div class="section">
        <h3>开局</h3>
        ${me.isHost ? `
          <div class="row">
            <button class="btn primary" data-action="start-game" ${missing.length ? 'disabled' : ''}>开始游戏</button>
            ${missing.length ? `<button class="btn" data-action="start-fill-ai">AI 补位并开始（缺 ${missing.length} 人）</button>` : ''}
            <button class="btn ghost" data-action="select-role" data-role="">放弃我的角色（旁观/主持）</button>
          </div>
          ${missing.length ? `<p class="warn-text small" style="margin-top:8px">还有角色未分配：${missing.map(r => esc(r.name)).join('、')}。可以等其他玩家加入，或点击“AI 补位并开始”。</p>` : '<p class="ok-text small" style="margin-top:8px">角色已齐，可以开始游戏。</p>'}
          <p class="muted small" style="margin-top:8px">AI 主持接管模式：自动推进阶段、按 AP 发放线索、开启特殊事件事件、接管缺席玩家的行动与投票；你仍可在主持台手动调整。</p>
        ` : `
          <p class="muted">等待房主开始游戏…</p>
        `}
      </div>
    </div>`;
  }

  // ---- Game ----
  function renderGame() {
    const st = app.state;
    const pack = st.pack;
    const me = st.you;
    const phase = st.phase;
    const isFinished = st.status === 'finished';
    const readingMode = !!st.readingMode;
    const unreadDocs = st.materialsProgress?.unread?.length || 0;
    const loc = st.location;
    const tabs = [
      { id: 'script', label: '剧本' },
      ...(st.locationMode ? [{ id: 'investigate', label: '调查', badge: loc && loc.phaseTotal ? `${loc.phaseSolved}/${loc.phaseTotal}` : null }] : []),
      readingMode && !st.locationMode
        ? { id: 'materials', label: '必读文件', badge: unreadDocs > 0 ? unreadDocs : null }
        : { id: 'clues', label: '线索', badge: !st.locationMode && me.ap > 0 ? `AP ${me.ap}` : null },
      ...(st.locationMode ? [{ id: 'materials', label: '小剧场', badge: unreadDocs > 0 ? unreadDocs : null, hidden: !readingMode }] : []),
      { id: 'chat', label: '讨论' },
      { id: 'board', label: '白板' },
      { id: 'private', label: '私聊' },
      { id: 'voice', label: app.voice.joined ? '语音 ●' : '语音' },
      { id: 'vote', label: '投票', hidden: !(phase.isVote || (isFinished && st.vote?.result)) },
      { id: 'hunt', label: '猎杀', hidden: !(st.hunt && (st.hunt.open || st.hunt.result || (st.hunt.dealt && phase.isHunt))) },
      { id: 'host', label: '主持台', hidden: !me.isHost },
      { id: 'reveal', label: '复盘', hidden: !isFinished },
    ].filter(t => !t.hidden);
    if (!tabs.some(t => t.id === app.tab)) app.tab = tabs[0].id;

    const safeBanner = st.safe && st.safe.triggered && !st.safe.done
      ? `<div class="banner info"> AI 主持正在私下询问「${esc(st.safe.currentStepRoleName || '')}」，请其他玩家稍候…</div>`
      : st.safe && st.safe.done
        ? `<div class="banner ok"> 特殊事件已打开，特殊事件中的档案已公开到公共线索墙。</div>`
        : '';

    return `
    <div class="topbar">
      <div class="brand">${esc(pack.title)}</div>
      <div class="meta">
        <span class="chip">房间 <span class="roomcode">${esc(st.code)}</span></span>
        <span class="chip accent">${esc(phase.name)}</span>
        ${me.roleName ? `<span class="chip">你的角色：${esc(me.roleName)}</span>` : `<span class="chip">主持/旁观</span>`}
        ${me.roleId && !readingMode ? `<span class="chip ${me.ap > 0 ? 'ok' : 'warn'}">AP ${me.ap}</span>` : ''}
        ${st.locationMode && st.location ? `<span class="chip accent">调查得分 ${st.location.score}</span>` : ''}
        <span id="phase-timer" class="chip ok" style="display:none"></span>
        ${app.voice.joined ? `<span class="chip ok">🔊 语音中${app.voice.muted ? '（静音）' : ''}</span>` : ''}
        <button class="btn small ghost" data-action="leave-room">退出</button>
      </div>
    </div>
    <div class="tabs">
      ${tabs.map(t => `<button class="tab ${app.tab === t.id ? 'active' : ''}" data-action="switch-tab" data-tab="${t.id}">${esc(t.label)}${t.badge ? `<span class="badge">${esc(t.badge)}</span>` : ''}</button>`).join('')}
    </div>
    <div class="main">
      ${safeBanner}
      ${renderTab(st)}
    </div>`;
  }

  function renderTab(st) {
    switch (app.tab) {
      case 'script': return renderScriptTab(st);
      case 'investigate': return renderInvestigateTab(st);
      case 'clues': return renderCluesTab(st);
      case 'materials': return renderMaterialsTab(st);
      case 'chat': return renderChatTab(st);
      case 'private': return renderPrivateTab(st);
      case 'board': return renderBoardTab(st);
      case 'voice': return renderVoiceTab(st);
      case 'vote': return renderVoteTab(st);
      case 'hunt': return renderHuntTab(st);
      case 'host': return renderHostTab(st);
      case 'reveal': return renderRevealTab(st);
      default: return '';
    }
  }

  // ---- Script tab ----
  function readerState(st) {
    const key = `${st.code}:${st.you.roleId || 'none'}`;
    if (!app.reader[key]) app.reader[key] = { seg: null, page: 0 };
    return { key, rs: app.reader[key] };
  }
  function renderScriptTab(st) {
    const me = st.you;
    const phase = st.phase;
    const isPlaying = st.status === 'playing';
    const docs = st.publicDocs || [];

    if (!st.script) {
      return `
      <div class="section">
        <h3>${esc(phase.name)}</h3>
        ${isPlaying || phase.isVote ? `<div class="row"><span class="chip">${esc(phase.name)}</span><span class="muted small">${esc(phase.instructions || '')}</span></div>` : `<p class="muted">${esc(phase.instructions || '')}</p>`}
      </div>
      <div class="script-layout">
        <div>
          <div class="section">
            <h3>主持/旁观模式</h3>
            <p class="muted small">你当前没有扮演角色，可以查看公共资料；请使用「主持台」控制流程与发放线索。${me.isHost ? '房主可在主持台 → DM 资料中查看组织者手册、全部角色本与真相。' : ''}</p>
            ${renderPublicDocs(docs)}
          </div>
        </div>
        ${renderNotesPanel(st)}
      </div>`;
    }

    const script = st.script;
    const pages = script.pages || [];
    const segs = [...new Set(pages.map(p => p.segment))].sort((a, b) => a - b);
    const { key, rs } = readerState(st);
    const defaultSeg = phase.isReveal ? (segs[segs.length - 1] || 1) : Math.min((st.phaseIndex || 0) + 1, segs[segs.length - 1] || 1);
    if (rs.phase !== st.phaseIndex) { rs.phase = st.phaseIndex; rs.seg = defaultSeg; rs.page = 0; }
    if (!rs.seg || !segs.includes(rs.seg)) rs.seg = defaultSeg;
    const segPages = pages.filter(p => p.segment === rs.seg);
    if (rs.page >= segPages.length) rs.page = 0;
    if (rs.page < 0) rs.page = segPages.length - 1;
    const cur = segPages[rs.page];

    const segNames = { 1: '第一幕', 2: '第二幕', 3: '第三幕' };
    const tasks = script.tasks || [];
    const tasksHtml = (isPlaying && tasks.length) ? `
      <div class="section">
        <h3>我的个人任务 · ${esc(phase.name)}</h3>
        <ul style="margin:0;padding-left:20px;line-height:1.8">
          ${tasks.map(t => `<li>${esc(t)}</li>`).join('')}
        </ul>
        <div class="muted small" style="margin-top:6px">个人任务仅你自己可见；可在右侧笔记区记录时间线与推理。</div>
      </div>` : '';
    const readBtn = isPlaying && !phase.isVote && !phase.isReveal ? `
      <div class="section">
        <div class="row between">
          <div>
            <div class="small">${me.readDone
              ? (st.locationMode ? '✅ 已读完本幕剧本；请前往「调查」页与队友推理并调查地点。' : '✅ 已读完本幕剧本，线索调查已开放；可前往「线索」页调查。')
              : (st.locationMode ? '请先阅读本幕内容（初始剧本 / 小剧场台词），读完后点击右侧按钮。' : '请先阅读本幕剧本（看到“先不要翻开下一页”）。读完后点击右侧按钮，才会开放你的线索调查。')}</div>
          </div>
          ${me.readDone ? '<span class="chip ok">已读完剧本</span>' : '<button class="btn primary" data-action="mark-read">已读完剧本</button>'}
        </div>
      </div>` : '';
    const prog = st.materialsProgress;
    const docsPending = !!(st.readingMode && me.roleId && prog && prog.unread && prog.unread.length > 0);
    const canReadyNow = me.ready || (me.readDone && !docsPending);
    const readyHint = (st.readingMode && prog && prog.total > 0)
      ? `本幕必读文件：${prog.read}/${prog.total} 已读${docsPending ? `（还有 ${prog.unread.length} 份未标记已读：${prog.unread.slice(0, 3).map(x => x.title).join('、')}${prog.unread.length > 3 ? ' 等' : ''}）` : '（已全部读完）'}`
      : '';
    const readyBtn = isPlaying && !phase.isVote && !phase.isReveal ? `
      <div class="section">
        <div class="row between">
          <div>
            <div class="muted small">已同意进入下一阶段：${st.readyCount}/${st.playerCount}</div>
            ${readyHint ? `<div class="small ${docsPending ? 'warn-text' : 'ok-text'}" style="margin:4px 0">${esc(readyHint)}${docsPending ? ' — 请到「必读文件」页查看并标记已读' : ''}</div>` : ''}
            <div class="small">${me.ready ? '你已同意进入下一阶段；等全员都点击后自动切换（房主可直接推进）。' : (st.locationMode && st.location && !st.location.phaseComplete ? '本幕还有关键地点未完成调查，请先前往「调查」页继续推理。' : (me.readDone ? (docsPending ? '请先查看并标记完本幕必读文件，再申请进入下一阶段。' : '读完后点击右侧按钮同意进入下一阶段；全部玩家都点击后才会切换。') : '请先完成上一步「已读完剧本」，并查看本幕必读文件后再申请进入下一阶段。'))}</div>
          </div>
          <button class="btn ${me.ready ? '' : 'primary'}" data-action="ready-toggle" ${!canReadyNow && !me.ready ? 'disabled' : ''} title="${!canReadyNow && !me.ready ? (docsPending ? '请先查看完本幕必读文件' : '请先点击已读完剧本') : ''}">${me.ready ? '已申请进入下一阶段（点击取消）' : '进入下一阶段'}</button>
        </div>
      </div>` : '';
    const hostNext = me.isHost && isPlaying && !phase.isReveal ? `
      <div class="section">
        <div class="row between">
          <span class="muted small">房主控制：可以直接跳过等待进入下一阶段；普通玩家全部点击「进入下一阶段」后也会自动切换。</span>
          <button class="btn small" data-action="host-next-phase">${phase.isVote ? '强制结算最终投票' : '进入下一阶段'}</button>
        </div>
      </div>` : '';

    return `
    <div class="section">
      <div class="row between">
        <div>
          <h3 style="margin-bottom:4px">${esc(script.name)}</h3>
          <div class="muted small">${esc(phase.name)} · ${esc(phase.instructions || '')}</div>
        </div>
      </div>
    </div>
    ${tasksHtml}
    <div class="script-layout">
      <div>
        <div class="section">
          <div class="reader">
            <div class="reader-nav">
              <div class="seg-pills">
                ${segs.map(s => `<button class="btn small ${rs.seg === s ? 'primary' : ''}" data-action="reader-seg" data-seg="${s}">${segNames[s] || ('第' + s + '幕')}</button>`).join('')}
              </div>
              <div class="reader-pageinfo">${cur ? `第 ${rs.page + 1} / ${segPages.length} 页 · 点击图片可放大` : '暂无内容'}</div>
            </div>
            <div class="reader-stage">
              ${cur ? `<img src="${esc(cur.url)}" alt="剧本页" data-lightbox="${esc(cur.url)}" />` : '<span class="muted">本幕暂无解锁页面</span>'}
            </div>
            <div class="reader-nav">
              <button class="btn" data-action="reader-prev">← 上一页</button>
              <button class="btn" data-action="reader-next">下一页 →</button>
            </div>
          </div>
        </div>
        <div class="section">
          <h3>公共资料（点击可放大）</h3>
          ${renderPublicDocs(docs)}
        </div>
      </div>
      ${renderNotesPanel(st)}
    </div>
    ${renderSceneScripts(st)}
    ${readBtn}
    ${readyBtn}
    ${hostNext}`;
  }
  function renderSceneScripts(st) {
    if (!st.locationMode) return '';
    if (!st.you.roleId) return '';
    const scenes = st.location?.sceneScripts || [];
    if (!scenes.length) {
      return `<div class="section"><h3>调查场景剧本</h3><p class="muted small">成功调查地点后，这里会出现「该地点属于你角色」的场景剧本。记得读完自己的部分，再把能公开的细节带到讨论里。</p></div>`;
    }
    return `
    <div class="section">
      <div class="row between">
        <div>
          <h3 style="margin-bottom:4px">调查场景剧本（${scenes.length}）</h3>
          <div class="muted small">每个地点每位角色看到的场景剧本不同；点击图片放大。可标记「已读」方便自己核对。</div>
        </div>
      </div>
      ${scenes.map(sc => `
        <details class="scene-script" style="margin-top:10px" ${sc.read ? '' : 'open'}>
          <summary><b>${esc(sc.title)}</b> ${sc.read ? '<span class="chip ok">已读</span>' : '<span class="chip warn">未读</span>'}</summary>
          <div class="docs-grid" style="margin-top:10px">
            ${(sc.images || []).map((img, i) => `
              <div class="doc-card">
                <img src="${esc(img)}" alt="${esc(sc.title)} ${i + 1}" data-lightbox="${esc(img)}" />
                <div class="t">${i + 1} / ${sc.images.length}</div>
              </div>`).join('')}
          </div>
          ${sc.read ? '' : `<div class="row" style="margin-top:8px"><button class="btn small" data-action="mark-scene-read" data-location="${esc(sc.locationId)}">标记为已读</button></div>`}
        </details>`).join('')}
    </div>`;
  }
  function renderNotesPanel(st) {
    return `
    <div class="section notes-panel">
      <div class="row between">
        <h3 style="margin-bottom:4px">我的笔记</h3>
        <span id="note-status" class="muted small">${esc(app.noteStatus || '自动保存')}</span>
      </div>
      <p class="muted small" style="margin-top:0">边看剧本边记录时间线、疑点、线索编号和推理。仅自己可见，输入后自动保存。</p>
      <textarea id="notes-textarea" rows="18" maxlength="20000" placeholder="例如：&#10;- 21:00 我在……&#10;- 关键线索：1A / 11B……&#10;- 怀疑对象：……">${esc(st.myNote || '')}</textarea>
      <div class="row" style="margin-top:8px">
        <button class="btn small primary" data-action="save-note">立即保存</button>
        <span class="muted small">刷新或断线重连不会丢失。</span>
      </div>
    </div>`;
  }
  function renderPublicDocs(docs) {
    if (!docs || !docs.length) return '<span class="muted small">暂无公共资料</span>';
    return `<div class="docs-grid">
      ${docs.map(d => `
        <div class="doc-card">
          <img src="${esc(d.image)}" alt="${esc(d.title)}" data-lightbox="${esc(d.image)}" />
          <div class="t">${esc(d.title)}</div>
        </div>`).join('')}
    </div>`;
  }

  // ---- Shared deduction board: timeline / relationship graph / sticky notes ----
  function renderBoardTab(st) {
    const board = st.board || { timeline: [], relations: [], notes: [] };
    const roles = st.pack.roles || [];
    const me = st.you;
    const refs = [];
    const seen = new Set();
    if (st.readingMode) {
      for (const m of (st.materials || [])) if (!seen.has(m.id)) { seen.add(m.id); refs.push({ id: m.id, title: m.title, image: m.image }); }
    }
    for (const c of [...(st.myClues || []), ...(st.publicClues || [])]) {
      if (!seen.has(c.id)) { seen.add(c.id); refs.push({ id: c.id, title: `${c.id} ${c.title || ''}`, image: c.image }); }
    }
    const refMap = new Map(refs.map(r => [r.id, r]));
    const canDel = (it) => it.authorId === me.id || me.isHost;
    const timeline = [...(board.timeline || [])].sort((a, b) => String(a.time || '').localeCompare(String(b.time || ''), 'zh-CN', { numeric: true }));
    const relations = board.relations || [];
    const notes = [...(board.notes || [])].reverse();

    // SVG relationship graph
    let graphHtml = '<p class="muted small">还没有角色节点。</p>';
    if (roles.length) {
      const W = 860, H = 440, cx = W / 2, cy = H / 2 + 8;
      const R = roles.length <= 2 ? 130 : roles.length <= 4 ? 160 : 190;
      const pos = {};
      roles.forEach((r, i) => {
        const ang = -Math.PI / 2 + i * 2 * Math.PI / roles.length;
        pos[r.id] = { x: cx + R * Math.cos(ang), y: cy + R * Math.sin(ang) };
      });
      graphHtml = `<svg viewBox="0 0 ${W} ${H}" style="width:100%;max-height:460px;background:var(--bg-soft);border:1px solid var(--line);border-radius:12px">
        <defs><marker id="board-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z" fill="#d4a24c"/></marker></defs>
        ${relations.map(r => {
          const a = pos[r.fromRole], b = pos[r.toRole];
          if (!a || !b) return '';
          const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
          const label = (r.label || '').slice(0, 14);
          const lw = Math.max(60, label.length * 13 + 18);
          return `<g><line x1="${a.x}" y1="${a.y}" x2="${b.x}" y2="${b.y}" stroke="#d4a24c" stroke-width="2" opacity=".75" marker-end="url(#board-arrow)"/><rect x="${mx - lw / 2}" y="${my - 12}" width="${lw}" height="24" rx="7" fill="#1b1815" stroke="#3a322a"/><text x="${mx}" y="${my + 5}" text-anchor="middle" font-size="12" fill="#f0e9df">${esc(label)}</text></g>`;
        }).join('')}
        ${roles.map(r => {
          const p = pos[r.id];
          const nm = r.name.length > 6 ? r.name.slice(0, 6) : r.name;
          return `<g><circle cx="${p.x}" cy="${p.y}" r="44" fill="#2a2520" stroke="#d4a24c" stroke-width="2"/><text x="${p.x}" y="${p.y - 10}" text-anchor="middle" font-size="11" fill="#a89d8e">角色</text><text x="${p.x}" y="${p.y + 10}" text-anchor="middle" font-size="13" font-weight="700" fill="#f0e9df">${esc(nm)}</text></g>`;
        }).join('')}
      </svg>`;
    }

    return `
    <div class="section">
      <h3>推理白板</h3>
      <p class="muted small" style="margin-top:0">所有玩家共享并实时同步：可以补充时间线、画人物关系、贴线索便签。玩家可以删除自己创建的条目，房主可以删除任何条目。</p>
    </div>
    <div class="section">
      <h3>时间线</h3>
      <div class="row" style="margin-bottom:10px">
        <input id="tl-time" type="text" placeholder="时间（如 21:00 / 第一日清晨）" style="width:200px;background:var(--bg-soft);border:1px solid var(--line);border-radius:8px;padding:7px" />
        <input id="tl-title" type="text" placeholder="事件标题（可选）" style="flex:1;min-width:140px;background:var(--bg-soft);border:1px solid var(--line);border-radius:8px;padding:7px" />
        <input id="tl-text" type="text" placeholder="事件内容 / 推理" style="flex:2;min-width:180px;background:var(--bg-soft);border:1px solid var(--line);border-radius:8px;padding:7px" />
        <button class="btn small primary" data-action="board-add-timeline">添加时间线</button>
      </div>
      ${timeline.length ? `<div class="thread-list">${timeline.map(t => `
        <div class="thread-item">
          <div style="flex:1">
            <div><b>${esc(t.time || '—')}</b> ${esc(t.title || '')} <span class="muted small">· ${esc(t.authorName || '')}</span></div>
            ${t.text ? `<div class="small" style="margin-top:3px">${esc(t.text)}</div>` : ''}
          </div>
          ${canDel(t) ? `<button class="btn small danger" data-action="board-delete" data-kind="timeline" data-id="${esc(t.id)}">删除</button>` : ''}
        </div>`).join('')}</div>` : '<p class="muted small">还没有时间线事件。</p>'}
    </div>
    <div class="section">
      <h3>人物关系图</h3>
      ${graphHtml}
      <div class="row" style="margin-top:10px">
        <select id="rel-from" style="background:var(--bg-soft);border:1px solid var(--line);border-radius:8px;padding:7px">${roles.map(r => `<option value="${esc(r.id)}">${esc(r.name)}</option>`).join('')}</select>
        <span class="muted">→</span>
        <select id="rel-to" style="background:var(--bg-soft);border:1px solid var(--line);border-radius:8px;padding:7px">${roles.map(r => `<option value="${esc(r.id)}">${esc(r.name)}</option>`).join('')}</select>
        <input id="rel-label" type="text" placeholder="关系说明（如：父子 / 怀疑 / 雇佣）" style="flex:1;min-width:180px;background:var(--bg-soft);border:1px solid var(--line);border-radius:8px;padding:7px" />
        <button class="btn small primary" data-action="board-add-relation">添加关系</button>
      </div>
      ${relations.length ? `<div class="row" style="margin-top:8px">${relations.map(r => `<span class="chip">${esc(roleName(st, r.fromRole))} → ${esc(roleName(st, r.toRole))}：${esc(r.label)} ${canDel(r) ? `<button class="btn small ghost" data-action="board-delete" data-kind="relations" data-id="${esc(r.id)}">×</button>` : ''}</span>`).join('')}</div>` : '<p class="muted small" style="margin-top:8px">还没有人物关系，选择两个角色并填写关系说明。</p>'}
    </div>
    <div class="section">
      <h3>线索便签 / 白板</h3>
      <div class="row" style="margin-bottom:10px;align-items:flex-start">
        <textarea id="note-text" rows="2" maxlength="1500" placeholder="写一条推理 / 疑点 / 线索关联…" style="flex:2;min-width:220px;background:var(--bg-soft);border:1px solid var(--line);border-radius:10px;padding:9px;resize:vertical"></textarea>
        <select id="note-ref" style="flex:1;min-width:160px;background:var(--bg-soft);border:1px solid var(--line);border-radius:8px;padding:7px">
          <option value="">不关联线索 / 资料</option>
          ${refs.map(r => `<option value="${esc(r.id)}">${esc(r.title)}</option>`).join('')}
        </select>
        <button class="btn small primary" data-action="board-add-note">贴上白板</button>
      </div>
      ${notes.length ? `<div class="notes-grid">${notes.map(n => {
        const ref = n.refId ? refMap.get(n.refId) : null;
        return `<div class="sticky-note">
          <div class="small muted">${esc(n.authorName || '')}</div>
          <div style="margin-top:4px;white-space:pre-wrap">${esc(n.text)}</div>
          ${ref ? `<div class="row" style="margin-top:6px;align-items:center"><img src="${esc(ref.image)}" alt="" data-lightbox="${esc(ref.image)}" style="width:64px;height:64px;object-fit:cover;border-radius:6px;cursor:zoom-in" /><span class="small muted">${esc(ref.title)}</span></div>` : ''}
          <div class="row between" style="margin-top:8px">${canDel(n) ? `<button class="btn small danger" data-action="board-delete" data-kind="notes" data-id="${esc(n.id)}">删除</button>` : '<span></span>'}</div>
        </div>`;
      }).join('')}</div>` : '<p class="muted small">白板上还没有便签。</p>'}
    </div>`;
  }

  // ---- Reading materials tab (no AP / clue system) ----
  function renderMaterialsTab(st) {
    const me = st.you;
    const phase = st.phase;
    const mats = st.materials || [];
    const prog = st.materialsProgress;
    const flagged = new Set(st.myFlagged || []);
    if (!me.roleId) {
      const q = (app.docSearch || '').trim().toLowerCase();
      const shown = mats.filter(m => !q || `${m.title} ${m.id}`.toLowerCase().includes(q));
      return `
      <div class="section">
        <h3>必读文件视图（房主/旁观）</h3>
        <p class="muted small">当前没有扮演角色；以下为全部资料素材。玩家扮演角色后只会看到属于该角色、并随幕解锁的必读文件。</p>
        <div class="row">
          <input id="doc-search" type="text" value="${esc(app.docSearch)}" placeholder="搜索资料标题…" style="flex:1;min-width:180px;background:var(--bg-soft);border:1px solid var(--line);border-radius:8px;padding:7px" />
        </div>
        ${shown.length ? `<div class="docs-grid" style="margin-top:10px">${shown.map(m => `
          <div class="doc-card"><img src="${esc(m.image)}" alt="${esc(m.title)}" data-lightbox="${esc(m.image)}" />
          <div class="t">${esc(m.title)}</div></div>`).join('')}</div>` : '<span class="muted">没有匹配的资料</span>'}
      </div>`;
    }
    const q = (app.docSearch || '').trim().toLowerCase();
    const match = (m) => {
      if (app.docStatus === 'unread' && m.read) return false;
      if (app.docStatus === 'read' && !m.read) return false;
      if (app.docOnlyFlagged && !flagged.has(m.id)) return false;
      if (q && !`${m.title} ${m.id}`.toLowerCase().includes(q)) return false;
      return true;
    };
    const curAll = mats.filter(m => m.isCurrent);
    const prevAll = mats.filter(m => !m.isCurrent);
    const cur = curAll.filter(match);
    const prev = prevAll.filter(match);
    const card = (m) => `
      <div class="doc-card material-card">
        <img src="${esc(m.image)}" alt="${esc(m.title)}" data-lightbox="${esc(m.image)}" />
        <div class="t">
          <div class="row between" style="gap:4px"><b>${esc(m.title)}</b>
            <button class="btn small ghost" data-action="toggle-flag" data-id="${esc(m.id)}" title="重点标记">${flagged.has(m.id) ? '★' : '☆'}</button>
          </div>
          <div class="small-gap" style="margin-top:6px">
            ${m.read ? '<span class="chip ok">✓ 已读</span>' : `<button class="btn small primary" data-action="mark-doc-read" data-doc="${esc(m.id)}">标记已读</button>`}
          </div>
        </div>
      </div>`;
    return `
    <div class="section">
      <div class="row between">
        <div>
          <h3 style="margin-bottom:4px">本幕必读文件 · ${esc(phase.name)}</h3>
          <div class="muted small">每位角色的必读文件不同；请按剧本中的指引查看。点击图片放大，读完后请标记「已读」。${prog ? ` 本幕进度：<b>${prog.read}/${prog.total}</b>` : ''}</div>
        </div>
        ${prog ? `<span class="chip ${prog.unread?.length ? 'warn' : 'ok'}">已读 ${prog.read}/${prog.total}</span>` : ''}
      </div>
      <div class="row" style="margin-top:10px">
        <input id="doc-search" type="text" value="${esc(app.docSearch)}" placeholder="搜索资料标题…" style="flex:2;min-width:180px;background:var(--bg-soft);border:1px solid var(--line);border-radius:8px;padding:7px" />
        <select id="doc-status-filter" style="background:var(--bg-soft);border:1px solid var(--line);border-radius:8px;padding:7px">
          <option value="" ${!app.docStatus ? 'selected' : ''}>全部状态</option>
          <option value="unread" ${app.docStatus === 'unread' ? 'selected' : ''}>未读</option>
          <option value="read" ${app.docStatus === 'read' ? 'selected' : ''}>已读</option>
        </select>
        <label class="check-row" style="margin:0"><input id="doc-only-flagged" type="checkbox" ${app.docOnlyFlagged ? 'checked' : ''} /> 只看重点</label>
        <span class="muted small">显示 ${cur.length + prev.length}/${mats.length}</span>
      </div>
      ${cur.length ? `<div class="docs-grid" style="margin-top:12px">${cur.map(card).join('')}</div>` : '<p class="muted small" style="margin-top:10px">本幕没有匹配的必读文件。</p>'}
    </div>
    ${prev.length ? `<details class="section"><summary><b>往幕必读文件（${prev.length}）</b></summary><div class="docs-grid" style="margin-top:10px">${prev.map(card).join('')}</div></details>` : ''}`;
  }

  // ---- Clues tab ----
  function renderCluesTab(st) {
    if (st.locationMode) return renderLocationCluesTab(st);
    const me = st.you;
    const safe = st.safe;
    const isPlaying = st.status === 'playing';
    const phase = st.phase;
    const others = st.players.filter(p => p.id !== me.id && p.roleId && !p.isAI);
    const search = st.search;
    const canInvestigateNow = !!(st.status === 'playing' && !phase.isVote && !phase.isReveal && me.roleId && me.readDone && search?.canSearch && me.ap >= 1);
    let searchHtml = '';
    if (isPlaying && !phase.isVote && !phase.isReveal) {
      if (me.roleId && !me.readDone) {
        searchHtml += `<div class="banner">线索调查尚未开放：请先到「剧本」页阅读本幕并点击「已读完剧本」。</div>`;
      }
      if (search && search.order && search.order.length) {
        searchHtml += `
        <div class="section">
          <div class="row between">
            <div>
              <h3 style="margin-bottom:4px">本轮线索调查顺序</h3>
              <div class="muted small">按本轮发言顺序调查；剧本未配置发言顺序时每幕随机顺序。每人每次调查 1 条线索后轮到下一位。</div>
            </div>
            ${search.canPass ? `<button class="btn small" data-action="pass-search">${search.canSearch ? '跳过本次调查' : '跳过当前调查顺位'}</button>` : ''}
          </div>
          <div class="row">
            ${search.order.map(o => `
              <span class="chip ${o.isCurrent ? 'accent' : ''}">
                ${o.index + 1}. ${esc(o.roleName)}（${esc(o.playerName)}）${o.isCurrent ? ' · 当前调查' : (!o.readDone ? ' · 未读完' : (!o.eligible ? ' · AP0/不可查' : ''))}
              </span>`).join('')}
          </div>
          <div class="muted small" style="margin-top:8px">
            ${search.currentPlayerName
              ? `当前轮到 <b>${esc(search.currentPlayerName)}</b>（${esc(search.currentRoleName)}）调查。${search.canSearch ? '轮到你了，请在下方选择区域调查。' : '请等待当前玩家完成调查（房主可跳过当前顺位）。'}`
              : '当前没有可调查的玩家（等待其他玩家读完剧本或已用完 AP）。'}
          </div>
        </div>`;
      }
    }

    let safeHtml = '';
    if (safe && phase.allowSafe) {
      if (safe.done) {
        safeHtml = `<div class="banner ok">特殊事件已经打开，特殊事件中的档案已公开到公共线索墙。</div>`;
      } else if (!safe.triggered) {
        safeHtml = `
        <div class="section">
          <h3>特殊事件</h3>
          <div class="row">
            <input id="safe-password-input" type="password" inputmode="numeric" placeholder="输入特殊事件密码" style="max-width:220px;background:var(--bg-soft);border:1px solid var(--line);border-radius:10px;padding:9px 12px" />
            <button class="btn primary" data-action="safe-password-submit">打开特殊事件</button>
            <span class="muted small">${esc(safe.description || '找到密码后可在这里输入，AI 主持会处理后续私下流程。')}</span>
          </div>
        </div>`;
      } else {
        safeHtml = `<div class="banner info">特殊事件已触发，AI 主持正在处理私下流程…</div>`;
      }
    } else if (phase.allowSafe && !safeHtml) {
      safeHtml = '';
    }

    const areaCards = st.areas.map(a => {
      let status = '';
      let btn = '';
      if (a.isOwnRoom) {
        status = '<span class="muted small">自己的房间（不可调查）</span>';
      } else if (st.status !== 'playing' || phase.isVote || phase.isReveal) {
        status = '<span class="muted small">当前阶段不可调查</span>';
      } else if (me.roleId && !me.readDone) {
        status = '<span class="muted small">请先点击「已读完剧本」</span>';
      } else if (!phase.openAreas.includes(a.id)) {
        status = '<span class="muted small">本幕尚未开放</span>';
      } else if (!a.available) {
        status = '<span class="muted small">本轮可调查线索已发放完</span>';
      } else if (!canInvestigateNow) {
        status = search?.currentPlayerName ? `<span class="muted small">等待 ${esc(search.currentPlayerName)} 调查</span>` : '<span class="muted small">当前无人可调查</span>';
      } else {
        status = '<span class="ok-text small">可调查（消耗 1 AP）</span>';
      }
      let hostExtra = '';
      if (st.hostData && a.remainingRounds) {
        hostExtra = `<div class="muted small">剩余 A:${a.remainingRounds.A.remaining}/${a.remainingRounds.A.total} B:${a.remainingRounds.B.remaining}/${a.remainingRounds.B.total} C:${a.remainingRounds.C.remaining}/${a.remainingRounds.C.total}</div>`;
      }
      if (a.open && a.available) {
        const disabled = !canInvestigateNow;
        btn = `<button class="btn small primary" data-action="investigate" data-area="${a.id}" ${disabled ? 'disabled' : ''}>调查</button>`;
      }
      return `
      <div class="area-card ${a.open ? '' : 'disabled'}">
        <div>
          <div class="area-name">${esc(a.name)}</div>
          <div>${status}</div>
          ${hostExtra}
        </div>
        ${btn}
      </div>`;
    }).join('');

    const allMyClues = st.myClues || [];
    const allPubClues = st.publicClues || [];
    const flaggedClues = new Set(st.myFlagged || []);
    const cq = (app.clueSearch || '').trim().toLowerCase();
    const areaNameOf = (aid) => st.pack.areas?.find(a => a.id === aid)?.name || aid || '';
    const clueMatch = (c) => {
      if (app.clueRound && c.round !== app.clueRound) return false;
      if (app.clueOnlyFlagged && !flaggedClues.has(c.id)) return false;
      if (cq && !`${c.id} ${c.title || ''} ${areaNameOf(c.area)}`.toLowerCase().includes(cq)) return false;
      return true;
    };
    const myClues = allMyClues.filter(clueMatch);
    const pubClues = allPubClues.filter(clueMatch);
    const starBtn = (c) => c.id === 'SAFE_DOSSIER' ? '' : `<button class="btn small ghost" data-action="toggle-flag" data-id="${esc(c.id)}" title="重点标记">${flaggedClues.has(c.id) ? '★' : '☆'}</button>`;
    const myClueHtml = myClues.length ? `<div class="clue-grid">
      ${myClues.map(c => `
        <div class="clue-card">
          <img src="${esc(c.image)}" alt="${esc(c.id)}" data-lightbox="${esc(c.image)}" />
          <div class="meta">
            <div class="row between" style="gap:4px"><div><span class="cid">${esc(c.id)}</span> ${esc(c.title || '')}</div>${starBtn(c)}</div>
            <div class="muted">${esc(c.round)} 类线索</div>
            <div class="ops">
              <button class="btn small" data-action="share-clue" data-clue="${esc(c.id)}">公开</button>
              ${others.length ? `<select id="transfer-${esc(c.id)}">${others.map(p => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('')}</select><button class="btn small" data-action="transfer-clue" data-clue="${esc(c.id)}">转交</button>` : ''}
            </div>
          </div>
        </div>`).join('')}
    </div>` : `<p class="muted small">${allMyClues.length ? '没有匹配搜索/筛选条件的线索。' : '你还没有获得任何线索。点击上方区域进行调查。'}</p>`;

    const pubClueHtml = pubClues.length ? `<div class="clue-grid">
      ${pubClues.map(c => `
        <div class="clue-card">
          <img src="${esc(c.image)}" alt="${esc(c.id)}" data-lightbox="${esc(c.image)}" />
          <div class="meta">
            <div class="row between" style="gap:4px"><div><span class="cid">${c.id === 'SAFE_DOSSIER' ? '特殊事件' : esc(c.id)}</span> ${esc(c.title || '')}</div>${starBtn(c)}</div>
            <div class="muted">${c.round === 'S' ? '特殊档案' : esc(c.round) + ' 类线索'}</div>
          </div>
        </div>`).join('')}
    </div>` : `<p class="muted small">${allPubClues.length ? '没有匹配搜索/筛选条件的线索。' : '还没有公开线索。'}</p>`;

    return `
    <div class="section">
      <div class="row between">
        <div><h3 style="margin-bottom:4px">${esc(phase.name)}</h3><div class="muted small">${esc(phase.instructions || '')}</div></div>
        ${me.roleId ? `<span class="chip ${me.ap > 0 ? 'ok' : 'warn'}">剩余 AP：${me.ap}</span>` : ''}
      </div>
    </div>
    ${safeHtml}
    ${searchHtml}
    <div class="section">
      <h3>调查区域</h3>
      <div class="areas-grid">${areaCards}</div>
      <p class="muted small" style="margin-top:8px">规则：每次调查消耗 1 AP；A 类线索第一幕开放，A/B 类第二幕开放；C 类（深入线索）需满足特定条件，由主持/DM 发放。玩家不能调查自己的房间。</p>
    </div>
    <div class="section">
      <h3>线索搜索 / 筛选</h3>
      <div class="row">
        <input id="clue-search" type="text" value="${esc(app.clueSearch)}" placeholder="搜索线索编号 / 标题 / 区域…" style="flex:2;min-width:180px;background:var(--bg-soft);border:1px solid var(--line);border-radius:8px;padding:7px" />
        <select id="clue-round-filter" style="background:var(--bg-soft);border:1px solid var(--line);border-radius:8px;padding:7px">
          <option value="" ${!app.clueRound ? 'selected' : ''}>全部回合</option>
          ${['A', 'B', 'C'].map(r => `<option value="${r}" ${app.clueRound === r ? 'selected' : ''}>${r} 类线索</option>`).join('')}
        </select>
        <label class="check-row" style="margin:0"><input id="clue-only-flagged" type="checkbox" ${app.clueOnlyFlagged ? 'checked' : ''} /> 只看重点</label>
        <span class="muted small">显示 ${myClues.length + pubClues.length}/${allMyClues.length + allPubClues.length}</span>
      </div>
    </div>
    <div class="section">
      <h3>我的线索（${myClues.length}/${allMyClues.length}）</h3>
      ${myClueHtml}
    </div>
    <div class="section">
      <h3>公共线索墙（${pubClues.length}/${allPubClues.length}）</h3>
      ${pubClueHtml}
    </div>`;
  }

  function renderLocationCluesTab(st) {
    const me = st.you;
    const loc = st.location || {};
    const allPub = st.publicClues || [];
    const flagged = new Set(st.myFlagged || []);
    const q = (app.clueSearch || '').trim().toLowerCase();
    const locName = (id) => (loc.solved || []).find(x => x.id === id)?.name || id || '调查线索';
    const typeOf = (c) => c.type || (c.round === 'E' ? '环境' : c.round === 'I' ? '物品' : (c.round || '线索'));
    const list = allPub.filter(c => {
      if (q && !`${c.id} ${c.title || ''} ${locName(c.area)}`.toLowerCase().includes(q)) return false;
      return true;
    });
    // group by location
    const groups = {};
    for (const c of list) {
      const k = c.area || 'other';
      (groups[k] = groups[k] || []).push(c);
    }
    const groupHtml = Object.keys(groups).map(k => {
      const items = groups[k].slice().sort((a, b) => (a.number || 0) - (b.number || 0));
      return `
        <div class="section" style="background:var(--panel-2)">
          <h3 style="margin-bottom:8px">${esc(locName(k))}（${items.length}）</h3>
          <div class="clue-grid">
            ${items.map(c => `
              <div class="clue-card">
                <img src="${esc(c.image)}" alt="${esc(c.title || c.id)}" data-lightbox="${esc(c.image)}" />
                <div class="meta">
                  <div class="row between" style="gap:4px">
                    <div><span class="cid">${esc(c.type || c.round || '线索')}</span> ${esc(c.title || '')}</div>
                    <button class="btn small ghost" data-action="toggle-flag" data-id="${esc(c.id)}" title="重点标记">${flagged.has(c.id) ? '★' : '☆'}</button>
                  </div>
                  <div class="muted">${esc(typeOf(c))}线索 · 来自「${esc(locName(c.area))}」</div>
                </div>
              </div>`).join('')}
          </div>
        </div>`;
    }).join('');

    return `
    <div class="section">
      <div class="row between">
        <div>
          <h3 style="margin-bottom:4px">线索墙 · ${esc(st.phase.name)}</h3>
          <div class="muted small">地点推理模式中，调查成功的地点和线索会公开给所有玩家；环境线索离开场景后收回，但仍可在这里回看。物品线索由团队共同持有。</div>
        </div>
        <span class="chip accent">调查得分 ${loc.score || 0}</span>
      </div>
      <div class="row" style="margin-top:10px">
        <input id="clue-search" type="text" value="${esc(app.clueSearch)}" placeholder="搜索线索标题 / 来源地点…" style="flex:1;min-width:180px;background:var(--bg-soft);border:1px solid var(--line);border-radius:8px;padding:7px" />
        <span class="muted small">显示 ${list.length}/${allPub.length}</span>
      </div>
      <p class="muted small" style="margin-top:8px">已调查地点：${loc.solvedCount || 0} / ${loc.totalLocations || 0}；本幕进度：${loc.phaseSolved || 0} / ${loc.phaseTotal || 0}。${loc.phaseComplete ? '<b class="ok-text">本幕关键调查已完成，可以进入下一阶段。</b>' : ''}</p>
    </div>
    ${allPub.length ? groupHtml : '<div class="section"><p class="muted">还没有公开线索。请到「调查」页提交你们要前往的地点。</p></div>'}`;
  }

  // ---- 地点推理调查 tab ----
  function renderInvestigateTab(st) {
    const me = st.you;
    const loc = st.location || {};
    const phase = st.phase;
    const solved = loc.solved || [];
    const isHost = me.isHost;
    const playing = st.status === 'playing' && !phase.isVote && !phase.isReveal;
    const pendingMine = loc.myPending || [];
    const recent = loc.recentGuesses || [];
    const statusText = (s) => s === 'correct' ? '<span class="chip ok">正确</span>' : s === 'wrong' ? '<span class="chip warn">失败 -1</span>' : '<span class="chip">待法官确认</span>';

    let phaseBanner = '';
    if (phase.locationMode && playing) {
      phaseBanner = `
        <div class="section">
          <div class="row between">
            <div>
              <h3 style="margin-bottom:4px">${esc(phase.name)} · 地点推理</h3>
              <div class="muted small">${esc(phase.instructions || '')}</div>
            </div>
            <span class="chip ${loc.phaseComplete ? 'ok' : 'accent'}">本幕 ${loc.phaseSolved}/${loc.phaseTotal}${loc.requireSolvedCount ? `（需至少 ${loc.requireSolvedCount} 个）` : (loc.requireLocationCount ? `（关键地点 ${loc.requireLocationCount} 个）` : '')}</span>
          </div>
          ${loc.phaseComplete ? '<div class="banner ok" style="margin-top:10px">本幕关键地点已完成调查，可与法官确认后进入下一阶段。</div>' : ''}
          <div class="banner" style="margin-top:10px">规则：四名玩家统一行动，先在讨论区商量，再在这里提交你们要调查的地点（也可以直接输入地点名称）。推理正确 → 团队得分 +1，并解锁该地点所有角色的场景剧本与线索；没有线索支撑的无效地点，法官可判为失误并扣 1 分。调查对象不一定是地图上的地址，也可能是一个人、一件事或一个场所。</div>
        </div>`;
    } else if (playing) {
      phaseBanner = `
        <div class="section">
          <h3>${esc(phase.name)}</h3>
          <p class="muted small">当前是小剧场/读本阶段，请先到「剧本」或「小剧场」页完成本幕内容，再进入下一阶段。已完成调查的地点仍可在下方回看。</p>
        </div>`;
    }

    const submitHtml = phase.locationMode && playing ? `
      <div class="section">
        <h3>提出下一个调查地点</h3>
        ${!me.roleId ? '<p class="muted small">你是法官/旁观席，请在下方“法官确认”区直接解锁地点或裁定提议。</p>' : `
        <div class="row">
          <input id="location-input" type="text" maxlength="60" placeholder="例如：输入你们推理出的地点、人物或场所…" style="flex:1;min-width:200px;background:var(--bg-soft);border:1px solid var(--line);border-radius:10px;padding:10px 12px" />
          <button class="btn primary" data-action="submit-location">提交调查地点</button>
        </div>
        <p class="muted small" style="margin-top:8px">请先在讨论区商量一致后再提交。提交后如能匹配已知地点且满足前置条件，会立即触发剧情与线索；否则会交给法官确认。${pendingMine.length ? ` 你有 ${pendingMine.length} 条待确认提议。` : ''}</p>
        ${pendingMine.length ? `<div class="row" style="margin-top:6px">${pendingMine.map(g => `<span class="chip warn">待确认：${esc(g.text)}</span>`).join('')}</div>` : ''}
        `}
      </div>` : '';

    const recentHtml = recent.length ? `
      <div class="section">
        <h3>调查提议记录</h3>
        <div class="stack">
          ${recent.slice().reverse().map(g => `
            <div class="row between" style="padding:4px 0;border-bottom:1px solid var(--line)">
              <span class="small">${esc(g.playerName || '玩家')}：<b>${esc(g.text)}</b></span>
              ${statusText(g.status)}
            </div>`).join('')}
        </div>
      </div>` : '';

    const solvedHtml = `
      <div class="section">
        <h3>已调查地点（${solved.length}/${loc.totalLocations || 0}）</h3>
        ${solved.length ? `<div class="areas-grid">
          ${solved.slice().reverse().map(s => `
            <div class="area-card">
              <div>
                <div class="area-name">${esc(s.name)}</div>
                <div class="muted small">${esc(new Date(s.at).toTimeString().slice(0, 5))} 解锁 · ${s.clues.length} 条线索</div>
                <div style="margin-top:6px">${s.clues.map(c => `<span class="chip" style="margin:2px">${esc(c.type || '线索')}：${esc(c.title || c.id)}</span>`).join('')}</div>
                ${s.hasScripts ? '<div class="small ok-text" style="margin-top:6px">你的场景剧本已在「剧本」页解锁</div>' : ''}
              </div>
            </div>`).join('')}
        </div>` : '<p class="muted small">还没有调查过任何地点。</p>'}
      </div>`;

    let hostHtml = '';
    if (isHost) {
      const all = loc.all || [];
      const phaseIds = new Set(loc.phaseIds || []);
      const unsolvedOptions = all.filter(x => !x.solved)
        .map(x => `<option value="${esc(x.id)}">${phaseIds.has(x.id) ? '【本幕】' : ''}${esc(x.name)}${x.phaseId ? ' · ' + esc(x.phaseId) : ''}</option>`).join('');
      const pending = loc.pending || [];
      const unsolvedAll = all.filter(x => !x.solved);
      hostHtml = `
      <div class="section">
        <h3>法官确认区（仅房主可见）</h3>
        ${pending.length ? `
          <div class="stack">
            ${pending.map(g => `
              <div class="row between" style="padding:8px;background:var(--panel-2);border-radius:8px">
                <div><b>${esc(g.playerName)}</b> 提出前往「${esc(g.text)}」</div>
                <div class="small-gap">
                  <select id="guess-loc-${esc(g.id)}" style="background:var(--bg-soft);border:1px solid var(--line);border-radius:8px;padding:6px">
                    <option value="">若要判对，请选择对应地点…</option>
                    ${unsolvedAll.map(x => `<option value="${esc(x.id)}">${esc(x.name)}</option>`).join('')}
                  </select>
                  <button class="btn small primary" data-action="judge-guess-correct" data-guess="${esc(g.id)}">判为正确并解锁</button>
                  <button class="btn small danger" data-action="judge-guess-wrong" data-guess="${esc(g.id)}">判为错误 -1</button>
                </div>
              </div>`).join('')}
          </div>` : '<p class="muted small" style="margin-top:0">当前没有待确认的调查提议。</p>'}
        <div class="row" style="margin-top:12px">
          <select id="host-location-select" style="flex:2;min-width:220px;background:var(--bg-soft);border:1px solid var(--line);border-radius:10px;padding:9px">${unsolvedOptions || '<option value="">没有未调查地点</option>'}</select>
          <button class="btn primary" data-action="host-solve-location">直接解锁该地点</button>
        </div>
        <div class="row" style="margin-top:12px">
          <input id="score-delta" type="number" value="1" style="width:80px;background:var(--bg-soft);border:1px solid var(--line);border-radius:8px;padding:7px" />
          <input id="score-reason" type="text" placeholder="调整原因（可选）" style="flex:1;min-width:160px;background:var(--bg-soft);border:1px solid var(--line);border-radius:8px;padding:7px" />
          <button class="btn small" data-action="adjust-score">调整团队调查得分</button>
        </div>
        <div class="muted small" style="margin-top:8px">当前团队调查得分：<b>${loc.score || 0}</b>。判错请谨慎，只有明显无依据的瞎猜才建议扣分。</div>
      </div>
      <div class="section">
        <h3>全部地点（法官视图）</h3>
        <div class="table-wrap"><table><thead><tr><th>地点</th><th>阶段</th><th>场景剧本</th><th>线索</th><th>状态</th></tr></thead><tbody>
          ${all.map(x => `<tr>
            <td>${esc(x.name)}${x.requires?.length ? `<span class="muted small">（前置：${x.requires.map(id => esc(all.find(y => y.id === id)?.name || id)).join('、')}）</span>` : ''}</td>
            <td>${esc(x.phaseId || '—')}</td>
            <td>${x.hasScripts ? '有（四角色）' : '无'}</td>
            <td>${(x.clueIds || []).length}</td>
            <td>${x.solved ? '<span class="ok-text">已调查</span>' : '<span class="muted">未调查</span>'}</td>
          </tr>`).join('')}
        </tbody></table></div>
      </div>`;
    }

    return `
    ${phaseBanner}
    <div class="section">
      <div class="row between">
        <div>
          <h3 style="margin-bottom:4px">团队调查进度</h3>
          <div class="muted small">团队共享同一调查得分，最终得分会影响结局。</div>
        </div>
        <div class="small-gap">
          <span class="chip accent">得分 ${loc.score || 0}</span>
          <span class="chip">已调查 ${loc.solvedCount || 0}/${loc.totalLocations || 0}</span>
        </div>
      </div>
    </div>
    ${submitHtml}
    ${recentHtml}
    ${solvedHtml}
    ${hostHtml}`;
  }

  // ---- Chat render helpers ----
  function renderMessages(messages, meId, st) {
    if (!messages.length) return '<p class="muted small">还没有消息。</p>';
    return messages.map(m => {
      const cls = m.kind === 'dm' ? 'dm' : m.kind === 'system' ? 'system' : (m.senderId === meId ? 'mine' : '');
      const sender = m.kind === 'chat' && m.senderName
        ? `<div class="sender">${esc(m.senderName)}${m.senderRole ? ` · ${esc(roleName(st, m.senderRole))}` : ''}</div>`
        : '';
      const isAiChat = m.kind === 'chat' && st?.players?.some(p => p.id === m.senderId && p.isAI);
      const canSpeak = isAiChat || m.kind === 'dm';
      const speakBtn = canSpeak
        ? `<button class="btn small ghost" data-action="speak-msg" data-msg-id="${m.id}" title="朗读这条发言">🔊</button>`
        : '';
      return `<div class="msg ${cls}"><span class="time">${m.kind === 'dm' ? '' : fmtTime(m.ts)}</span>${sender}${speakBtn}<div>${esc(m.text)}</div></div>`;
    }).join('');
  }
  function renderChatTab(st) {
    const msgs = (st.messages || []).filter(m => m.threadId === 'public');
    const sp = st.speaking;
    const canHint = st.status === 'playing' && !st.phase.isVote && !st.phase.isReveal;
    const hints = st.myHints || [];
    const hintsHtml = st.status === 'playing' ? `
    <div class="section">
      <h3>AI 主持 · 分级提示</h3>
      <p class="muted small" style="margin-top:0">卡住时可以按需向 AI 主持求助：等级 1 只提示思考方向；等级 2 提示关键线索/文件/矛盾点；等级 3 直接给出当前阶段可确认的答案。提示仅自己可见。</p>
      <div class="small-gap">
        <button class="btn small" data-action="hint-request" data-level="1" ${!canHint || app.hintLoading ? 'disabled' : ''}>💡 提示方向</button>
        <button class="btn small" data-action="hint-request" data-level="2" ${!canHint || app.hintLoading ? 'disabled' : ''}>🔍 提示关键线索</button>
        <button class="btn small danger" data-action="hint-request" data-level="3" ${!canHint || app.hintLoading ? 'disabled' : ''}>📖 直接答案</button>
        ${app.hintLoading ? `<span class="muted small">AI 主持思考中（等级 ${app.hintLoading}）…本地模型可能需要几秒</span>` : ''}
      </div>
      ${hints.length ? `<div class="stack" style="margin-top:10px">
        ${hints.map(h => `<div class="msg dm"><div class="sender">${esc(h.levelName || ('等级 ' + h.level))} · ${esc(h.phaseName || '')} · ${fmtTime(h.ts)}</div><div>${esc(h.text)}</div></div>`).join('')}
      </div>` : '<p class="muted small" style="margin-top:8px">还没有请求过提示。</p>'}
    </div>` : '';
    let speakingHtml = '';
    if (sp && sp.order && sp.order.length) {
      const cur = sp.current;
      speakingHtml = `
      <div class="section">
        <div class="row between">
          <h3 style="margin-bottom:6px">本轮发言顺序</h3>
          <div class="small-gap">
            ${sp.canNext ? `<button class="btn small primary" data-action="speaker-next">下一位发言 →</button>` : '<span class="muted small">等待当前发言人结束</span>'}
          </div>
        </div>
        <div class="row">
          ${sp.order.map(o => `
            <button class="chip ${o.isCurrent ? 'accent' : ''}" ${st.you.isHost ? `data-action="speaker-set" data-index="${o.index}"` : ''} style="cursor:${st.you.isHost ? 'pointer' : 'default'}">
              ${o.index + 1}. ${esc(o.roleName)}（${esc(o.playerName)}）${o.isCurrent ? ' · 当前发言' : ''}
            </button>`).join('')}
        </div>
        <div class="muted small" style="margin-top:8px">
          当前发言：<b>${esc(cur?.playerName || '—')}</b>（${esc(cur?.roleName || '—')}）。
          ${sp.canNext ? '你/当前发言人可点击“下一位发言”切换。' : '按顺序轮流发言，当前发言人结束后点击下一位。'}
          ${st.you.isHost ? '（房主可直接点击角色切换当前发言人）' : ''}
        </div>
      </div>`;
    }
    return `
    ${speakingHtml}
    ${hintsHtml}
    <div class="section">
      <h3>公共讨论</h3>
      <div class="chat-box" id="public-chat-box">${renderMessages(msgs, st.you.id, st)}</div>
      <div class="chat-input">
        <input id="chat-input-public" type="text" maxlength="1000" placeholder="输入公开消息…" />
        <button class="btn primary" data-action="send-public">发送</button>
      </div>
    </div>`;
  }

  // ---- Notes ----
  function renderNotesTab(st) {
    return `
    <div class="section">
      <div class="row between">
        <h3 style="margin-bottom:6px">我的笔记（仅自己可见）</h3>
        <span id="note-status" class="muted small">自动保存</span>
      </div>
      <p class="muted small" style="margin-top:0">记录你的时间线、怀疑对象、线索编号和发言要点。内容只保存在服务器你自己的账号下，其他玩家和房主都看不到。</p>
      <textarea id="notes-textarea" rows="16" maxlength="20000" placeholder="例如：&#10;- 21:00 我在……&#10;- 关键线索：1A / 11B……&#10;- 怀疑对象：……" style="width:100%;background:var(--bg-soft);border:1px solid var(--line);border-radius:10px;padding:12px;line-height:1.7;resize:vertical;outline:none">${esc(st.myNote || '')}</textarea>
      <div class="row" style="margin-top:8px">
        <button class="btn small primary" data-action="save-note">立即保存</button>
        <span class="muted small">输入后会自动保存，刷新页面或断线重连不会丢失。</span>
      </div>
    </div>`;
  }


  // ---- Voice room & Edge-TTS ----
  const VOICE_ICE = {
    iceServers: [
      { urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.qq.com:3478', 'stun:stun.l.google.com:19302'] },
    ],
  };
  function voiceApi(sub, body) {
    if (sub === 'join') {
      return api(`/api/rooms/${app.session.roomCode}/voice/join`, { method: 'POST', body: '{}' });
    }
    if (sub === 'leave') {
      return api(`/api/rooms/${app.session.roomCode}/voice/leave`, { method: 'POST', body: '{}' });
    }
    if (sub === 'mute') {
      return api(`/api/rooms/${app.session.roomCode}/voice/mute`, { method: 'POST', body: JSON.stringify(body || {}) });
    }
    if (sub === 'signal') {
      return api(`/api/rooms/${app.session.roomCode}/voice/signal`, { method: 'POST', body: JSON.stringify(body || {}) });
    }
    return Promise.resolve({ ok: false, data: { error: 'unknown voice action' } });
  }
  function sendVoiceSignal(to, type, data) {
    if (!app.voice.joined) return;
    voiceApi('signal', { to, type, data }).catch(() => {});
  }
  function ensureVoicePeer(peerId) {
    if (app.voice.peers.has(peerId)) return app.voice.peers.get(peerId);
    const pc = new RTCPeerConnection(VOICE_ICE);
    const peer = { pc, audioEl: null };
    app.voice.peers.set(peerId, peer);
    if (app.voice.localStream) {
      for (const track of app.voice.localStream.getTracks()) pc.addTrack(track, app.voice.localStream);
    }
    pc.onicecandidate = e => { if (e.candidate) sendVoiceSignal(peerId, 'candidate', e.candidate); };
    pc.ontrack = e => {
      let audio = document.getElementById('voice-audio-' + peerId);
      if (!audio) {
        audio = document.createElement('audio');
        audio.id = 'voice-audio-' + peerId;
        audio.autoplay = true;
        audio.style.display = 'none';
        document.body.appendChild(audio);
      }
      const stream = (e.streams && e.streams[0]) || new MediaStream([e.track]);
      audio.srcObject = stream;
      audio.play().catch(() => {});
      peer.audioEl = audio;
      render();
    };
    pc.onconnectionstatechange = () => { try { render(); } catch { /* ignore */ } };
    return peer;
  }
  async function createVoicePeer(peerId, initiator) {
    const peer = ensureVoicePeer(peerId);
    if (initiator) {
      const offer = await peer.pc.createOffer();
      await peer.pc.setLocalDescription(offer);
      sendVoiceSignal(peerId, 'offer', offer);
    }
    return peer;
  }
  function closeVoicePeer(peerId) {
    const peer = app.voice.peers.get(peerId);
    if (!peer) return;
    try { peer.pc.onicecandidate = null; peer.pc.ontrack = null; peer.pc.close(); } catch { /* ignore */ }
    if (peer.audioEl) { try { peer.audioEl.srcObject = null; } catch { /* ignore */ } peer.audioEl.remove(); }
    app.voice.peers.delete(peerId);
  }
  async function handleVoiceEvent(msg) {
    if (!msg || !app.voice.joined) return;
    if (msg.to && msg.to !== app.session.playerId) return;
    if (msg.type === 'left') { closeVoicePeer(msg.from); render(); return; }
    if (msg.type === 'voice-state') { scheduleRefresh(); return; }
    if (!msg.from || msg.from === app.session.playerId) return;
    try {
      if (msg.type === 'offer') {
        const peer = ensureVoicePeer(msg.from);
        await peer.pc.setRemoteDescription(msg.data);
        const answer = await peer.pc.createAnswer();
        await peer.pc.setLocalDescription(answer);
        sendVoiceSignal(msg.from, 'answer', answer);
        render();
      } else if (msg.type === 'answer') {
        const peer = app.voice.peers.get(msg.from);
        if (peer) await peer.pc.setRemoteDescription(msg.data);
        render();
      } else if (msg.type === 'candidate') {
        const peer = ensureVoicePeer(msg.from);
        try { await peer.pc.addIceCandidate(msg.data); } catch { /* ignore */ }
      }
    } catch (e) {
      console.warn('voice signal error', e);
    }
  }
  async function joinVoice() {
    if (app.voice.joined || app.voice.joining) return;
    if (!window.isSecureContext) {
      const httpsUrl = `https://${location.hostname}:8791${location.pathname}${location.search}`;
      return toast(`语音需要 HTTPS 或 localhost 访问；请改用 ${httpsUrl} 打开（证书提示选择继续）`, true);
    }
    if (!navigator.mediaDevices?.getUserMedia || !window.RTCPeerConnection) {
      return toast('当前浏览器不支持麦克风或 WebRTC', true);
    }
    app.voice.joining = true;
    render();
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      const r = await voiceApi('join', {});
      if (!r.ok) {
        stream.getTracks().forEach(t => t.stop());
        throw new Error(r.data?.error || '加入语音房失败');
      }
      app.voice.localStream = stream;
      app.voice.joined = true;
      app.voice.joining = false;
      app.voice.muted = false;
      app.voice.peers = new Map();
      const participants = r.data.participants || [];
      for (const p of participants) {
        if (p.playerId === app.session.playerId) continue;
        try { await createVoicePeer(p.playerId, true); } catch (e) { console.warn('create voice peer', e); }
      }
      toast('已加入语音房');
      render();
    } catch (e) {
      app.voice.joining = false;
      toast(e.message || '麦克风不可用或加入语音失败', true);
      render();
    }
  }
  async function leaveVoice() {
    if (!app.voice.joined) return;
    try { await voiceApi('leave', {}); } catch { /* ignore */ }
    for (const peerId of [...app.voice.peers.keys()]) closeVoicePeer(peerId);
    if (app.voice.localStream) {
      app.voice.localStream.getTracks().forEach(t => { try { t.stop(); } catch { /* ignore */ } });
    }
    app.voice.localStream = null;
    app.voice.joined = false;
    app.voice.muted = false;
    toast('已离开语音房');
    render();
  }
  async function toggleVoiceMute() {
    if (!app.voice.joined || !app.voice.localStream) return;
    app.voice.muted = !app.voice.muted;
    for (const t of app.voice.localStream.getAudioTracks()) t.enabled = !app.voice.muted;
    try { await voiceApi('mute', { muted: app.voice.muted }); } catch { /* ignore */ }
    render();
  }
  function voiceForMessage(st, msg) {
    if (msg.kind === 'dm' || msg.senderId === 'system') return st.pack.ai?.dmVoice || 'zh-CN-XiaoyiNeural';
    const role = st.pack.roles.find(r => r.id === msg.senderRole);
    return role?.ttsVoice || 'zh-CN-XiaoxiaoNeural';
  }
  function enqueueSpeech(text, voice) {
    const clean = String(text || '').trim().slice(0, 1200);
    if (!clean) return;
    app.ttsQueue.push({ text: clean, voice });
    processTTS();
  }
  async function processTTS() {
    if (app.ttsBusy || !app.ttsQueue.length) return;
    app.ttsBusy = true;
    const item = app.ttsQueue.shift();
    try {
      const res = await fetch(`/api/rooms/${app.session.roomCode}/tts`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + app.session.token },
        body: JSON.stringify({ text: item.text, voice: item.voice }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || 'TTS 生成失败');
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      await new Promise(resolve => {
        const audio = new Audio(url);
        audio.onended = () => { URL.revokeObjectURL(url); resolve(); };
        audio.onerror = () => { URL.revokeObjectURL(url); resolve(); };
        audio.play().catch(() => { URL.revokeObjectURL(url); resolve(); });
      });
    } catch (e) {
      console.warn('TTS error:', e.message);
      toast('语音朗读失败：' + (e.message || ''), true);
    }
    app.ttsBusy = false;
    if (app.ttsQueue.length) processTTS();
  }
  function speakMessageById(msgId) {
    const st = app.state;
    if (!st) return;
    const msg = (st.messages || []).find(m => m.id === Number(msgId));
    if (!msg) return;
    enqueueSpeech(msg.text, voiceForMessage(st, msg));
  }
  function maybeAutoSpeak() {
    const st = app.state;
    if (!st) return;
    const msgs = (st.messages || []).filter(m => m.threadId === 'public');
    const maxId = msgs.reduce((a, m) => Math.max(a, m.id), 0);
    if (app.lastSpokenMsgId === null) { app.lastSpokenMsgId = maxId; return; }
    if (!app.autoVoice) { app.lastSpokenMsgId = Math.max(app.lastSpokenMsgId, maxId); return; }
    for (const m of msgs) {
      if (m.id <= app.lastSpokenMsgId) continue;
      app.lastSpokenMsgId = m.id;
      const isAiChat = m.kind === 'chat' && st.players.some(p => p.id === m.senderId && p.isAI);
      if (isAiChat) enqueueSpeech(m.text, voiceForMessage(st, m));
    }
  }
  function renderVoiceTab(st) {
    const v = app.voice;
    const vs = st.voice || { participants: [] };
    const secure = !!window.isSecureContext;
    const supported = !!(navigator.mediaDevices?.getUserMedia && window.RTCPeerConnection);
    const httpsUrl = `https://${location.hostname}:8791${location.pathname}${location.search}`;
    const humans = st.players.filter(p => !p.isAI && p.roleId);
    const ais = st.players.filter(p => p.isAI);
    const participants = vs.participants || [];
    const inVoiceIds = new Set(participants.map(p => p.playerId));

    const secureWarn = (!secure || !supported) ? `
      <div class="banner">
        当前通过 ${esc(location.protocol)} 访问，浏览器可能禁止麦克风（需要 HTTPS 或 localhost）。
        ${secure ? '' : `请改用 <a href="${esc(httpsUrl)}">${esc(httpsUrl)}</a> 打开并接受自签证书提示；或使用 Tailscale 域名访问。`}
        ${supported ? '' : '当前浏览器不支持 WebRTC/麦克风。'}
      </div>` : '';

    const partList = participants.length ? participants.map(p => `
      <div class="thread-item">
        <div>
          <b>${esc(p.name)}</b> ${p.roleName ? `<span class="muted small">· ${esc(p.roleName)}</span>` : ''}
          ${p.isHost ? '<span class="chip">房主</span>' : ''}
          ${p.muted ? '<span class="chip warn">已静音</span>' : '<span class="chip ok">麦克风开启</span>'}
          ${p.playerId === app.session.playerId ? '<span class="chip accent">我</span>' : ''}
        </div>
        <span class="muted small">${p.playerId === app.session.playerId ? '本机' : (v.peers.get(p.playerId)?.pc?.connectionState || '等待连接')}</span>
      </div>`).join('') : '<p class="muted small">语音房里还没有人。</p>';

    const aiList = ais.length ? ais.map(p => `
      <span class="chip">${esc(p.name)} · TTS ${esc((st.pack.roles.find(r => r.id === p.roleId)?.ttsVoice) || '')}</span>`).join(' ') : '<span class="muted small">当前没有 AI 玩家</span>';

    return `
    <div class="section">
      <div class="row between">
        <div>
          <h3 style="margin-bottom:4px">语音房</h3>
          <div class="muted small">真人玩家通过浏览器 WebRTC 点对点语音；AI 玩家发言使用 Edge-TTS 语音合成（可在下方自动朗读）。</div>
        </div>
        <div class="small-gap">
          ${v.joined ? `
            <button class="btn small" data-action="voice-mute-toggle">${v.muted ? '取消静音' : '静音'}</button>
            <button class="btn small danger" data-action="voice-leave">离开语音房</button>
          ` : `
            <button class="btn primary" data-action="voice-join" ${(!secure || !supported || v.joining) ? 'disabled' : ''}>${v.joining ? '正在请求麦克风…' : '加入语音房'}</button>
          `}
        </div>
      </div>
      ${secureWarn}
      ${v.joined ? `<div class="banner ok">你已加入语音房${v.muted ? '（麦克风已静音）' : ''}。建议戴耳机以避免回声。</div>` : ''}
      <p class="muted small">真人语音只包含已加入语音房的玩家；AI 玩家不会接入麦克风，其发言通过 Edge-TTS 朗读。</p>
    </div>
    <div class="section">
      <h3>语音房成员（${participants.length}）</h3>
      <div class="thread-list">${partList}</div>
    </div>
    <div class="section">
      <h3>AI 语音（Edge-TTS）</h3>
      <div class="row" style="margin-bottom:8px">${aiList}</div>
      <label class="check-row"><input id="auto-voice-toggle" type="checkbox" ${app.autoVoice ? 'checked' : ''} /> 自动朗读 AI 玩家在公共讨论中的新发言</label>
      <p class="muted small">也可在「讨论」页每条 AI 发言 / 主持消息旁点击 🔊 手动朗读。首次合成需要联网请求微软 Edge TTS；同一句话会缓存到服务器。</p>
      <div class="row">
        <button class="btn small" data-action="speak-last">试听：朗读最后一条 AI 发言</button>
      </div>
    </div>`;
  }

  // ---- Private chat ----
  function renderPrivateTab(st) {
    const me = st.you;
    const threads = st.myThreads || [];
    const allowed = st.privateChatAllowed;
    const others = st.players.filter(p => p.id !== me.id && p.roleId && !p.isAI);
    const active = threads.find(t => t.id === app.activeThreadId && t.accepted);

    const requestButtons = others.map(p => {
      const existing = threads.find(t => t.otherId === p.id);
      if (existing) {
        if (!existing.accepted && existing.requestedBy === me.id) return `<span class="chip warn">等待 ${esc(p.name)} 同意</span>`;
        if (existing.accepted) return `<button class="btn small" data-action="select-thread" data-thread="${esc(existing.id)}">打开与 ${esc(p.name)} 的私聊</button>`;
        return '';
      }
      return `<button class="btn small ${allowed ? '' : 'disabled'}" data-action="request-private" data-to="${esc(p.id)}" ${allowed ? '' : 'disabled'}>向 ${esc(p.name)} 发起私聊</button>`;
    }).join('');

    const threadCards = threads.map(t => {
      const cls = t.id === app.activeThreadId ? 'active' : '';
      let action = '';
      if (!t.accepted && t.incoming) {
        action = `<button class="btn small primary" data-action="respond-private" data-thread="${esc(t.id)}" data-accept="1">同意</button>
                  <button class="btn small danger" data-action="respond-private" data-thread="${esc(t.id)}" data-accept="0">拒绝</button>`;
      } else if (!t.accepted) {
        action = '<span class="chip warn">等待对方同意</span>';
      } else {
        action = `<button class="btn small" data-action="select-thread" data-thread="${esc(t.id)}">打开</button>`;
      }
      return `
      <div class="thread-item ${cls}">
        <div>
          <div><b>${esc(t.otherName)}</b> <span class="muted small">${t.otherRole ? esc(roleName(st, t.otherRole)) : ''}</span></div>
          <div class="muted small">${t.accepted ? '私聊已建立' : t.incoming ? '请求与你私聊' : '请求已发送'}</div>
        </div>
        <div class="small-gap">${action}</div>
      </div>`;
    }).join('');

    let activeHtml = '';
    if (active) {
      const msgs = (st.messages || []).filter(m => m.threadId === active.id);
      activeHtml = `
      <div class="section">
        <div class="row between">
          <h3 style="margin:0">与 ${esc(active.otherName)} 的私聊</h3>
          <button class="btn small ghost" data-action="close-thread">收起</button>
        </div>
        <div class="chat-box" id="private-chat-box">${renderMessages(msgs, me.id, st)}</div>
        <div class="chat-input">
          <input id="chat-input-private" type="text" maxlength="1000" placeholder="${allowed ? '输入私聊消息…' : '当前阶段禁止发送私聊'}" ${allowed ? '' : 'disabled'} />
          <button class="btn primary" data-action="send-private" ${allowed ? '' : 'disabled'}>发送</button>
        </div>
      </div>`;
    }

    return `
    <div class="section">
      <h3>私聊</h3>
      ${!allowed ? '<div class="banner info">当前阶段（第三幕起）禁止私聊，仅保留历史记录。</div>' : '<p class="muted small">发起私聊需要对方同意；第二幕结束前有效。</p>'}
      <div class="row" style="margin-bottom:10px">${requestButtons || '<span class="muted small">暂无可私聊的玩家</span>'}</div>
      <div class="thread-list">${threadCards}</div>
    </div>
    ${activeHtml}`;
  }

  // ---- Vote tab ----
  function renderVoteTab(st) {
    const me = st.you;
    const vote = st.vote;
    let content = '';
    if (vote.result) {
      const result = vote.result;
      const names = st.pack.roles;
      const total = Math.max(1, ...Object.values(result.tally || {}));
      content = `
        <div class="result-bars">
          ${names.map(r => {
            const n = result.tally?.[r.id] || 0;
            return `<div class="result-bar"><div>${esc(r.name)}</div><div class="bar"><i style="width:${Math.round(n / total * 100)}%"></i></div><div>${n} 票</div></div>`;
          }).join('')}
        </div>
        <p style="margin-top:12px">${result.accused ? `被指认为凶手：<b class="ok-text">${esc(result.accusedRoleName || roleName(st, result.accused))}</b>` : `平票：${(result.tie || []).map(id => esc(roleName(st, id))).join('、')}`}</p>
        <p class="muted small">结果包含最终公开投票与特殊事件流程中有效的暗投票。</p>`;
    } else if (vote.open) {
      if (vote.voted) {
        content = `<div class="banner ok">你已提交最终投票，等待其他玩家…（${vote.votedCount}/${vote.totalVoters}）</div>`;
      } else {
        content = `
          <p class="muted small">请选择你要指认的凶手（提交后不可更改）：</p>
          <div class="role-cards">
            ${st.pack.roles.map(r => `
              <div class="role-card">
                <img src="${esc(r.cover)}" alt="${esc(r.name)}" />
                <div class="body">
                  <div class="name">${esc(r.name)}</div>
                  <div class="actions"><button class="btn primary small" data-action="vote" data-suspect="${r.id}">指认 ${esc(r.name)}</button></div>
                </div>
              </div>`).join('')}
          </div>
          <p class="muted small" style="margin-top:8px">已投票：${vote.votedCount}/${vote.totalVoters}</p>`;
      }
    } else {
      content = '<p class="muted">尚未进入投票阶段。</p>';
    }
    return `<div class="section"><h3>最终投票</h3>${content}</div>`;
  }

  // ---- Hunt tab ----
  function renderHuntTab(st) {
    const me = st.you;
    const h = st.hunt;
    if (!h) return `<div class="section">本剧本没有最终猎杀环节。</div>`;
    const phase = st.phase;
    const result = h.result;

    const others = (st.players || []).filter(p => p.roleId && !p.isAI);
    const myCards = (st.myClues || []).map(c => `
      <div class="clue-card">
        <div class="clue-head"><b>${esc(c.title || c.id)}</b><span class="chip small">${esc(c.id)}</span></div>
        <a href="${esc(c.image)}" target="_blank" rel="noopener"><img src="${esc(c.image)}" alt="${esc(c.title || c.id)}" style="width:100%;border-radius:8px" /></a>
        <div class="actions">
          <button class="btn small" data-action="share-clue" data-clue="${esc(c.id)}">公开传阅</button>
          ${others.filter(p => p.id !== me.id).length ? `<select id="transfer-${esc(c.id)}">${others.filter(p => p.id !== me.id).map(p => `<option value="${esc(p.id)}">${esc(p.name)}（${esc(p.roleName || '')}）</option>`).join('')}</select><button class="btn small" data-action="transfer-clue" data-clue="${esc(c.id)}">转交</button>` : ''}
        </div>
      </div>`).join('');
    const publicCards = (st.publicClues || []).map(c => `
      <div class="clue-card">
        <div class="clue-head"><b>${esc(c.title || c.id)}</b><span class="chip small">公开</span></div>
        <a href="${esc(c.image)}" target="_blank" rel="noopener"><img src="${esc(c.image)}" alt="${esc(c.title || c.id)}" style="width:100%;border-radius:8px" /></a>
      </div>`).join('');

    let resultHtml = '';
    if (result) {
      resultHtml = `
        <div class="section">
          <h3>猎杀结算</h3>
          <p>${result.deaths.length ? `被猎杀身亡：<b class="danger-text">${result.deathNames.map(esc).join('、')}</b>` : '没有人被猎杀。'}</p>
          ${result.myEnding ? `
            <h3>你的结局 · ${result.mySuccess ? '达成猎杀条件' : '未达成猎杀条件'}</h3>
            <a href="${esc(result.myEnding)}" target="_blank" rel="noopener"><img src="${esc(result.myEnding)}" alt="我的结局" style="max-width:100%;border-radius:8px" /></a>` : ''}
          ${me.isHost && result.allEndings ? `
            <h3>全员结局（主持视图）</h3>
            <div class="role-cards">${result.allEndings.map(e => `
              <div class="role-card"><div class="body"><div class="name">${esc(e.name)} · ${e.success ? '成功' : '失败'}</div>
              ${e.ending ? `<a href="${esc(e.ending)}" target="_blank" rel="noopener"><img src="${esc(e.ending)}" alt="${esc(e.name)} 结局" style="width:100%;border-radius:8px" /></a>` : ''}
              </div></div>`).join('')}</div>` : ''}
        </div>`;
    }

    let pickHtml = '';
    if (!result) {
      if (!h.dealt) {
        pickHtml = `<div class="banner info">线索卡尚未发放。进入第三幕后会自动给每位玩家随机发放 ${h.cardCount ? '' : ''}6 张【最终猎杀】线索卡。</div>`;
      } else if (phase.isHunt) {
        pickHtml = h.myPick
          ? `<div class="banner ok">你已提交猎杀目标，等待其他玩家…（${h.pickedCount}/${h.totalVoters}）</div>`
          : `<div class="section"><h3>提交你的猎杀目标</h3>
             <p class="muted small">所有人同时提交，无法看到他人的选择。提交后不可更改。</p>
             <div class="role-cards">${(h.targets || []).map(t => `
               <div class="role-card"><div class="body"><div class="name">${esc(t.name)}</div>
               <div class="actions"><button class="btn danger small" data-action="hunt-target" data-target="${esc(t.id)}">猎杀 ${esc(t.name)}</button></div>
               </div></div>`).join('')}</div>
             <p class="muted small" style="margin-top:8px">已提交：${h.pickedCount}/${h.totalVoters}</p></div>`;
      } else {
        pickHtml = `<div class="banner info">线索卡已发放，可自由传阅讨论。完成个人任务并确认身份后，由房主推进到「最终猎杀」阶段。</div>`;
      }
    }

    return `
      <div class="section">
        <h3>最终猎杀</h3>
        <p class="muted small">猎杀规则：每个人拥有一次猎杀的机会，所有人同时指出自己猎杀的目标，被猎杀的目标死亡，游戏进入结局。</p>
        ${resultHtml}
        ${pickHtml}
      </div>
      <div class="section">
        <h3>我的线索卡（${(st.myClues || []).length}）</h3>
        <div class="clue-grid">${myCards || '<p class="muted">暂无</p>'}</div>
      </div>
      <div class="section">
        <h3>已公开线索卡（${(st.publicClues || []).length}）</h3>
        <div class="clue-grid">${publicCards || '<p class="muted">暂无</p>'}</div>
      </div>`;
  }

  // ---- Host console ----
  function renderHostTab(st) {
    const me = st.you;
    if (!me.isHost) return `<div class="section">仅房主可访问主持台。</div>`;
    const phase = st.phase;
    const hd = st.hostData || {};
    const players = st.players.map(p => {
      const ops = [];
      if (!p.isHost && !p.isAI) ops.push(`<button class="btn small" data-action="host-seat-ai" data-player="${esc(p.id)}">AI 补位</button>`);
      if (p.isAI && !me.roleId) ops.push(`<button class="btn small primary" data-action="host-claim-role" data-role="${esc(p.roleId)}">房主补位</button>`);
      return `
      <tr>
        <td>${esc(p.name)} ${p.id === me.id ? '<span class="chip accent">我</span>' : ''}</td>
        <td>${p.roleName ? esc(p.roleName) : '<span class="muted">主持/旁观</span>'}</td>
        <td>${p.isAI ? 'AI' : p.isHost ? '房主' : '真人'}</td>
        <td>${p.ready ? '✅' : '—'}</td>
        <td>${p.ap != null ? p.ap : (p.isAI ? '自动' : '—')}</td>
        <td>${p.clueCount != null ? p.clueCount : '—'}</td>
        <td>${p.online ? '在线' : '离线'}</td>
        <td class="small-gap">${ops.join(' ') || '—'}</td>
      </tr>`;
    }).join('');

    const clueOptions = (hd.allClues || []).map(c => `<option value="${esc(c.id)}">${esc(c.id)} · ${esc(c.id && st.pack.areas.find(a => a.id === c.area)?.name || c.area)} · ${esc(c.title || '')}</option>`).join('');
    const targetOptions = ['<option value="public">公开（所有人可见）</option>']
      .concat(st.players.filter(p => p.roleId && !p.isAI).map(p => `<option value="${esc(p.id)}">${esc(p.name)}（${esc(p.roleName || '')}）</option>`)).join('');

    const stacksHtml = (hd.areaStacks || []).map(a => `
      <div style="margin-bottom:8px">
        <div class="small" style="font-weight:700;margin-bottom:3px">${esc(a.name)}</div>
        <div>${a.clues.map(c => {
          let ownerName = '';
          let cls = '';
          if (c.owner === 'public') { ownerName = '已公开'; cls = 'public'; }
          else if (c.owner) { ownerName = st.players.find(p => p.id === c.owner)?.name || '已发放'; cls = 'issued'; }
          else ownerName = '未发放';
          return `<span class="stack-clue ${cls}">${esc(c.id)} ${esc(c.title || '')} · ${esc(ownerName)}</span>`;
        }).join('')}</div>
      </div>`).join('');

    const safe = st.safe;
    let safeHtml = '<p class="muted small">特殊事件尚未触发。</p>';
    if (safe?.hostDetail) {
      const steps = safe.hostDetail.steps.map(s => `
        <tr>
          <td>${s.index + 1}. ${esc(s.roleName || s.roleId)}</td>
          <td>${esc(s.status)}</td>
          <td>${esc(JSON.stringify(s.answers || {}))}</td>
          <td>${s.voteTarget ? esc(roleName(st, s.voteTarget)) : '—'}</td>
          <td>${s.valid == null ? '—' : s.valid ? '<span class="ok-text">有效</span>' : '<span class="warn-text">无效</span>'}</td>
        </tr>`).join('');
      safeHtml = `<div class="table-wrap"><table><thead><tr><th>角色</th><th>状态</th><th>回答</th><th>暗投</th><th>有效性</th></tr></thead><tbody>${steps}</tbody></table></div>`;
    }

    const eventsHtml = (hd.events || []).slice(-60).reverse().map(e => `<div class="small muted">#${e.id} [${esc(e.type)}] ${esc(e.actor || '')} ${esc(JSON.stringify(e.data || {}))}</div>`).join('');

    return `
    <div class="section">
      <div class="row between">
        <div>
          <h3 style="margin-bottom:4px">主持台 · ${esc(phase.name)}</h3>
          <div class="muted small">${st.aiDm ? 'AI 主持接管中：自动推进阶段 / 调查 / 特殊事件 / 投票；你仍可手动干预。' : '人工主持模式。'} · ${st.llm?.ready ? 'AI 玩家由大模型驱动（' + esc(st.llm.model) + '），本局已调用 ' + (st.llmCalls || 0) + ' 次' : '未配置大模型，AI 玩家使用规则模式'}</div>
        </div>
        <div class="small-gap">
          <button class="btn small" data-action="llm-settings">AI 设置</button>
          <button class="btn small" data-action="host-next-phase">${phase.isVote ? '强制结算投票' : '进入下一阶段'}</button>
          <button class="btn small" data-action="host-docs">DM 资料</button>
          <button class="btn small" data-action="host-export">导出记录</button>
        </div>
      </div>
    </div>

    ${st.locationMode ? `<div class="section">
      <div class="row between">
        <div>
          <h3 style="margin-bottom:4px">地点推理 · 法官控制</h3>
          <div class="muted small">团队调查得分 <b>${st.location?.score || 0}</b>；已调查 ${st.location?.solvedCount || 0}/${st.location?.totalLocations || 0}；本幕 ${st.location?.phaseSolved || 0}/${st.location?.phaseTotal || 0}。${st.location?.pending?.length ? `<span class="warn-text">有 ${st.location.pending.length} 条待确认提议。</span>` : ''}</div>
        </div>
        <button class="btn small primary" data-action="switch-tab" data-tab="investigate">打开调查页管理</button>
      </div>
    </div>` : ''}

    <div class="section">
      <h3>阶段计时器（所有玩家可见）</h3>      <div class="row">
        <input id="timer-custom-min" type="number" min="1" max="300" placeholder="分钟" style="width:90px;background:var(--bg-soft);border:1px solid var(--line);border-radius:8px;padding:7px" />
        <button class="btn small" data-action="timer-set-custom">设置倒计时</button>
        <button class="btn small" data-action="timer-pause" ${!st.timer?.running ? 'disabled' : ''}>暂停</button>
        <button class="btn small" data-action="timer-resume" ${!st.timer || st.timer.running ? 'disabled' : ''}>继续</button>
        <button class="btn small" data-action="timer-extend" data-seconds="60">+1 分钟</button>
        <button class="btn small" data-action="timer-extend" data-seconds="300">+5 分钟</button>
        <button class="btn small" data-action="timer-extend" data-seconds="600">+10 分钟</button>
        <button class="btn small danger" data-action="timer-clear" ${!st.timer ? 'disabled' : ''}>清除</button>
      </div>
      <div class="muted small" style="margin-top:8px">${st.timer ? `当前计时：${st.timer.running ? '运行中' : '已暂停'}，总时长 ${Math.round((st.timer.durationSeconds || 0) / 60)} 分钟；所有玩家顶部都可见倒计时。` : '当前没有计时器；可在此设置并随时延时，所有玩家都会看到。'}</div>
    </div>

    <div class="section">
      <h3>玩家状态</h3>
      <div class="table-wrap"><table>
        <thead><tr><th>玩家</th><th>角色</th><th>类型</th><th>可进下一幕</th><th>AP</th><th>线索数</th><th>状态</th><th>补位/操作</th></tr></thead>
        <tbody>${players}</tbody>
      </table></div>
    </div>

    <div class="section">
      <h3>手动发放线索（DM 权限）</h3>
      <div class="row">
        <select id="host-clue-select" style="flex:2;min-width:220px;background:var(--bg-soft);border:1px solid var(--line);border-radius:10px;padding:9px">${clueOptions}</select>
        <select id="host-clue-target" style="flex:1;min-width:160px;background:var(--bg-soft);border:1px solid var(--line);border-radius:10px;padding:9px">${targetOptions}</select>
        <button class="btn primary" data-action="host-give-clue">发放</button>
      </div>
    </div>

    <div class="section">
      <h3>特殊事件流程状态</h3>
      ${safeHtml}
    </div>

    <div class="section">
      <h3>线索堆总览</h3>
      ${stacksHtml}
    </div>

    <div class="section">
      <details>
        <summary>操作日志（最近 60 条）</summary>
        <div style="margin-top:8px;max-height:300px;overflow:auto">${eventsHtml || '<span class="muted small">无</span>'}</div>
      </details>
    </div>`;
  }

  // ---- Reveal tab ----
  function renderRevealTab(st) {
    const me = st.you;
    const result = st.vote?.result;
    const truthDocs = st.truthDocs || [];
    const ending = st.script?.endingImage;
    const report = st.report;
    const endingCfg = report?.ending;
    const reportHtml = report ? `
    <div class="section">
      <h3>结局判定：${esc(endingCfg?.title || '游戏结束')}</h3>
      <p style="margin-top:4px">${esc(endingCfg?.text || '')}</p>
      ${endingCfg?.image ? `<img class="ending-img" src="${esc(endingCfg.image)}" alt="结局" data-lightbox="${esc(endingCfg.image)}" />` : ''}
    </div>
    ${report ? `<div class="section">
      <h3>团队调查得分：${report.teamScore != null ? report.teamScore : 0} / ${report.totalLocations || 0}</h3>
      <p class="muted small" style="margin-top:0">地点推理模式下，四名玩家共享调查得分；正确调查地点 +1，无效猜测可能 -1。最终结局按团队得分判定。</p>
      ${(report.locationSolved != null) ? `<div class="muted small">已成功调查地点：${report.locationSolved} / ${report.totalLocations || 0}</div>` : ''}
    </div>` : ''}
    <div class="section">
      <h3>评分与个人任务判定</h3>
      <p class="muted small" style="margin-top:0">评分由 manifest 配置自动计算；个人任务可在下方勾选判定（本人或房主可修改）。</p>
      <div class="stack">
        ${(report.players || []).map(p => `
          <div class="section" style="background:var(--panel-2);margin-bottom:0">
            <div class="row between">
              <div><b>${esc(p.name)}</b> ${p.isAI ? '<span class="chip warn">AI</span>' : ''} <span class="muted small">· ${esc(p.roleName || '')}</span></div>
              <div><b class="ok-text" style="font-size:18px">${p.score} / ${p.max || 100} 分</b></div>
            </div>
            <div class="small" style="margin-top:4px">${(p.breakdown || []).length ? p.breakdown.map(b => `${esc(b.label)} +${b.points}`).join('；') : '暂无得分项'}</div>
            <div class="small muted" style="margin-top:4px">线索 ${p.clueCount} · 公开线索 ${p.sharedClues} · 必读文件 ${p.docsRead}${p.correctVote ? ' · 投票正确' : ''}${p.validSpecialVote ? ' · 暗投有效' : ''}</div>
            ${(p.tasks || []).length ? `<div style="margin-top:8px">
              <div class="small"><b>个人任务（${p.taskDone}/${p.tasks.length}）</b></div>
              ${p.tasks.map(t => `<label class="check-row" style="margin:4px 0;color:var(--text);align-items:flex-start"><input type="checkbox" data-task-player="${esc(p.playerId)}" data-task-index="${t.index}" ${t.done ? 'checked' : ''} ${(me.isHost || me.id === p.playerId) ? '' : 'disabled'} /><span>${esc(t.text)}</span></label>`).join('')}
            </div>` : '<div class="muted small" style="margin-top:6px">本角色没有个人任务条目。</div>'}
          </div>`).join('')}
      </div>
    </div>` : '';
    return `
    ${reportHtml}
    <div class="section">
      <h3>复盘与结局</h3>
      ${result ? `<p>${result.accused ? `最终被指认的凶手：<b class="ok-text">${esc(result.accusedRoleName || roleName(st, result.accused))}</b>` : `平票：${(result.tie || []).map(id => esc(roleName(st, id))).join('、')}`}</p>` : ''}
      <p class="muted small">本局记录已自动留存。${me.isHost ? '房主可在主持台导出 JSON 记录。' : ''}</p>
    </div>
    ${ending ? `<div class="section"><h3>你的结局（${esc(st.script.name)}）</h3><img class="ending-img" src="${esc(ending)}" alt="结局" data-lightbox="${esc(ending)}" /></div>` : ''}
    ${st.allEndings ? `<div class="section"><h3>全部角色结局（仅房主）</h3><div class="docs-grid">
      ${st.allEndings.map(e => `<div class="doc-card"><img src="${esc(e.image)}" data-lightbox="${esc(e.image)}" /><div class="t">${esc(e.name)} 结局</div></div>`).join('')}
    </div></div>` : ''}
    <div class="section">
      <h3>真相手册</h3>
      ${truthDocs.length ? `<div class="docs-grid">
        ${truthDocs.map(d => `<div class="doc-card"><img src="${esc(d.image)}" alt="${esc(d.title)}" data-lightbox="${esc(d.image)}" /><div class="t">${esc(d.title)}</div></div>`).join('')}
      </div>` : '<p class="muted small">暂无真相资料。</p>'}
    </div>`;
  }

  // ---------------------------------------------------------------------------
  // Modal: lightbox / safe prompt / DM docs
  // ---------------------------------------------------------------------------
  function renderModal() {
    const root = $('#modal-root');
    const st = app.state;
    let html = '';

    if (app.lightbox) {
      html += `<div class="lightbox" data-action="lightbox-close"><button class="lightbox-close" data-action="lightbox-close">✕ 关闭</button><img src="${esc(app.lightbox)}" alt="预览" /></div>`;
    }

    // Safe prompt modal (AI DM private question)
    if (st && st.status === 'playing' && st.safe && st.safe.myTurn) {
      const safe = st.safe;
      const qs = safe.questions || [];
      html += `
      <div class="modal-backdrop">
        <div class="modal narrow">
          <div class="modal-head">
            <h3>AI 主持 · 私下询问</h3>
            <span class="chip warn">仅你可见</span>
          </div>
          <div class="banner info">这是特殊事件触发的私下流程，回答与暗投不会立即公开给其他玩家。</div>
          <div class="stack">
            ${qs.map(q => {
              if (q.type === 'role') {
                return `<div class="field"><label>${esc(q.text)}</label>
                  <select id="safe-q-${esc(q.id)}">
                    <option value="">请选择…</option>
                    ${(safe.roles || []).map(r => `<option value="${esc(r.id)}">${esc(r.name)}</option>`).join('')}
                  </select></div>`;
              }
              const opts = q.options || [];
              return `<div class="field"><label>${esc(q.text)}</label>
                <select id="safe-q-${esc(q.id)}">
                  <option value="">请选择…</option>
                  ${opts.map(o => `<option value="${esc(o.value)}">${esc(o.label)}</option>`).join('')}
                </select></div>`;
            }).join('')}
            ${safe.voteRequired ? `<div class="field"><label>你的暗投：指认凶手</label>
              <select id="safe-vote">
                <option value="">请选择…</option>
                ${(safe.roles || []).map(r => `<option value="${esc(r.id)}">${esc(r.name)}</option>`).join('')}
              </select></div>` : ''}
            <button class="btn primary" data-action="safe-answer-submit">提交私下回答</button>
          </div>
        </div>
      </div>`;
    }

    // DM docs modal (host)
    if (app.docModal) {
      html += renderDocModal();
    }

    // LLM settings modal (host)
    if (app.llmModal) {
      const c = app.llmModal.config;
      html += `
      <div class="modal-backdrop" data-action="llm-modal-backdrop">
        <div class="modal narrow" data-stop="1">
          <div class="modal-head">
            <h3>AI 玩家 / LLM 设置</h3>
            <button class="btn small" data-action="llm-close">关闭</button>
          </div>
          <p class="muted small" style="margin-top:0">配置 OpenAI 兼容接口后，AI 玩家会按各自角色秘密与目标推理、讨论、选择性公开线索；未配置时退回规则模式。API Key 仅保存在服务器端。</p>
          <div class="small-gap" style="margin-bottom:10px">
            <button class="btn small primary" data-action="llm-detect-local">检测本地 Ollama（推荐）</button>
            <span class="small muted">${esc(app.llmModal.localHint || '本地默认地址：http://127.0.0.1:11434/v1')}</span>
          </div>
          <div class="field"><label>Base URL</label><input id="llm-base-url" type="text" value="${esc(c.baseUrl || '')}" placeholder="例如：https://ark.cn-beijing.volces.com/api/v3" /></div>
          <div class="field"><label>模型名称 / 接入点 ID</label><input id="llm-model" type="text" value="${esc(c.model || '')}" placeholder="例如豆包模型名或 ep-xxxxxx" /></div>
          <div class="field"><label>API Key</label><input id="llm-api-key" type="password" placeholder="${c.hasApiKey ? '已保存（留空保持不变）' : '请输入 API Key'}" /></div>
          <div class="grid-2">
            <div class="field"><label>温度</label><input id="llm-temperature" type="text" value="${esc(c.temperature)}" /></div>
            <div class="field"><label>每局最大调用次数</label><input id="llm-max-calls" type="text" value="${esc(c.maxCallsPerRoom)}" /></div>
          </div>
          <label class="check-row"><input id="llm-enabled" type="checkbox" ${c.enabled ? 'checked' : ''} /> 启用大模型 AI 玩家</label>
          <div class="small-gap" style="margin-bottom:10px">
            <button class="btn primary" data-action="llm-save">保存</button>
            <button class="btn" data-action="llm-test">保存并测试连接</button>
            ${app.llmModal.testResult ? `<span class="small ${app.llmModal.testOk ? 'ok-text' : 'warn-text'}">${esc(app.llmModal.testResult)}</span>` : ''}
          </div>
          <details class="small muted">
            <summary>常见平台填写示例</summary>
            <div style="line-height:1.8;margin-top:6px">
              豆包 / 火山方舟：Base URL 填 <code>https://ark.cn-beijing.volces.com/api/v3</code>，模型填豆包模型名或接入点 ID；<br/>
              DeepSeek：<code>https://api.deepseek.com/v1</code>；<br/>
              智谱 GLM：<code>https://open.bigmodel.cn/api/paas/v4</code>；<br/>
              通义千问：<code>https://dashscope.aliyuncs.com/compatible-mode/v1</code>；<br/>
              本地 Ollama：<code>http://127.0.0.1:11434/v1</code>（模型如 qwen2.5:7b，Key 随便填）。
            </div>
          </details>
        </div>
      </div>`;
    }

    root.innerHTML = html;
  }

  function renderDocModal() {
    // app.docModal: { title, pages: [{title, image}], index }
    const dm = app.docModal;
    const p = dm.pages[dm.index] || dm.pages[0];
    return `
    <div class="modal-backdrop" data-action="doc-modal-backdrop">
      <div class="modal" data-stop="1">
        <div class="modal-head">
          <h3>${esc(dm.title)}</h3>
          <button class="btn small" data-action="doc-modal-close">关闭</button>
        </div>
        <div class="row between" style="margin-bottom:8px">
          <button class="btn small" data-action="doc-modal-prev">← 上一页</button>
          <span class="muted small">${dm.index + 1} / ${dm.pages.length} · ${esc(p?.title || '')}</span>
          <button class="btn small" data-action="doc-modal-next">下一页 →</button>
        </div>
        <div class="reader-stage">
          ${p ? `<img src="${esc(p.image)}" alt="${esc(p.title)}" data-lightbox="${esc(p.image)}" />` : ''}
        </div>
      </div>
    </div>`;
  }

  function openHostDocs() {
    const st = app.state;
    const packMeta = st.pack;
    app.hostDocs = { section: 'organizer', roleId: packMeta.roles[0]?.id, index: 0 };
    app.docModal = buildHostDocPages();
    renderModal();
  }
  function buildHostDocPages() {
    const pack = app.hostManifest;
    const st = app.state;
    if (!pack) return { title: 'DM 资料', pages: [], index: 0 };
    const sec = app.hostDocs.section;
    let title = 'DM 资料';
    let pages = [];
    if (sec === 'organizer') {
      title = '组织者手册';
      pages = pack.docs.organizer || [];
    } else if (sec === 'truth') {
      title = '真相手册';
      pages = pack.docs.truth || [];
    } else if (sec === 'roles') {
      const role = pack.roles.find(r => r.id === app.hostDocs.roleId) || pack.roles[0];
      title = `角色本 · ${role.name}`;
      const allPages = [];
      for (const seg of ['1', '2', '3']) {
        (role.segmentPages?.[seg] || []).forEach((url, i) => allPages.push({ title: `${role.name} 第${seg}幕 第${i + 1}页`, image: url }));
      }
      allPages.push({ title: `${role.name} 结局页`, image: role.endingImage });
      pages = allPages;
    } else {
      title = '背景资料';
      pages = pack.docs.background || [];
    }
    if (app.hostDocs.index >= pages.length) app.hostDocs.index = 0;
    return { title, pages, index: app.hostDocs.index };
  }

  let noteTimer = null;
  async function saveNoteNow(text) {
    const status = document.getElementById('note-status');
    app.noteStatus = '保存中…';
    if (status) status.textContent = app.noteStatus;
    try {
      const r = await api(`/api/rooms/${app.session.roomCode}/action`, { method: 'POST', body: JSON.stringify({ type: 'saveNote', text }) });
      if (!r.ok) throw new Error(r.data?.error || '保存失败');
      if (app.state) app.state.myNote = text;
      app.noteStatus = '已保存 ' + new Date().toTimeString().slice(0, 5);
      if (status) status.textContent = app.noteStatus;
    } catch (e) {
      app.noteStatus = '保存失败';
      if (status) status.textContent = app.noteStatus;
      toast(e.message || '笔记保存失败', true);
    }
  }
  function scheduleNoteSave(text) {
    const status = document.getElementById('note-status');
    app.noteStatus = '保存中…';
    if (status) status.textContent = app.noteStatus;
    clearTimeout(noteTimer);
    noteTimer = setTimeout(() => saveNoteNow(text), 800);
  }

  // ---------------------------------------------------------------------------
  // Event handling
  // ---------------------------------------------------------------------------
  async function handleClick(e) {
    const lb = e.target.closest('img[data-lightbox]');
    const el = e.target.closest('[data-action]');
    const action = el?.dataset.action;
    if (lb && action !== 'lightbox-close' && action !== 'doc-modal-close') {
      app.lightbox = lb.dataset.lightbox;
      renderModal();
      return;
    }
    if (!el) return;
    const st = app.state;

    if (action === 'lightbox-close') { app.lightbox = null; renderModal(); return; }
    if (action === 'doc-modal-close') { app.docModal = null; renderModal(); return; }
    if (action === 'doc-modal-backdrop') { if (e.target === el) { app.docModal = null; renderModal(); } return; }
    if (action === 'doc-modal-prev' || action === 'doc-modal-next') {
      const dm = app.docModal;
      if (!dm) return;
      const dir = action === 'doc-modal-next' ? 1 : -1;
      let idx = dm.index + dir;
      if (idx < 0) idx = dm.pages.length - 1;
      if (idx >= dm.pages.length) idx = 0;
      app.docModal = { ...dm, index: idx };
      if (app.hostDocs && app.hostManifest) app.hostDocs.index = idx;
      renderModal();
      return;
    }

    if (!st && action !== 'create-room' && action !== 'join-room') return;

    switch (action) {
      case 'create-room': {
        const name = ($('#create-name')?.value || '').trim();
        const packId = $('#create-pack')?.value || app.packs[0]?.id;
        const aiDm = $('#create-ai-dm')?.checked !== false;
        if (!name) return toast('请输入昵称', true);
        syncPackPreview();
        const r = await api('/api/rooms', { method: 'POST', noAuth: true, body: JSON.stringify({ name, packId, aiDm }) });
        if (!r.ok) return toast(r.data.error || '创建失败', true);
        saveSession(r.data.roomCode, { token: r.data.token, playerId: r.data.playerId, isHost: true });
        setUrlRoom(r.data.roomCode);
        connectSSE();
        await refreshState();
        return;
      }
      case 'join-room': {
        const code = ($('#join-code')?.value || '').trim().toUpperCase();
        const name = ($('#join-name')?.value || '').trim();
        if (!code) return toast('请输入房间号', true);
        if (!name) return toast('请输入昵称', true);
        const r = await api(`/api/rooms/${code}/join`, { method: 'POST', noAuth: true, body: JSON.stringify({ name }) });
        if (!r.ok) return toast(r.data.error || '加入失败', true);
        saveSession(code, { token: r.data.token, playerId: r.data.playerId, isHost: false });
        setUrlRoom(code);
        connectSSE();
        await refreshState();
        return;
      }
      case 'leave-room': {
        if (!confirm('退出当前房间？')) return;
        clearSession();
        setUrlRoom('');
        app.tab = 'script';
        await loadPacks();
        render();
        return;
      }
      case 'copy-invite': {
        const url = makeInviteUrl(app.session.roomCode);
        try { await navigator.clipboard.writeText(url); toast('邀请链接已复制'); }
        catch { prompt('复制邀请链接：', url); }
        return;
      }
      case 'switch-tab': {
        app.tab = el.dataset.tab;
        render();
        return;
      }
      case 'select-role': {
        const roleId = el.dataset.role || null;
        await doAction('selectRole', { roleId });
        return;
      }
      case 'toggle-ai': {
        await doAction('toggleAiSeat', { roleId: el.dataset.role });
        return;
      }
      case 'start-game': {
        const r = await doAction('startGame', { fillAI: false });
        if (r) { app.tab = 'script'; render(); }
        return;
      }
      case 'start-fill-ai': {
        const r = await doAction('startGame', { fillAI: true });
        if (r) { app.tab = 'script'; render(); }
        return;
      }
      case 'reader-seg': {
        const { rs } = readerState(st);
        rs.seg = Number(el.dataset.seg);
        rs.page = 0;
        render();
        return;
      }
      case 'reader-prev':
      case 'reader-next': {
        const { rs, key } = readerState(st);
        const pages = (st.script?.pages || []).filter(p => p.segment === rs.seg);
        if (!pages.length) return;
        rs.page = (rs.page + (action === 'reader-next' ? 1 : -1) + pages.length) % pages.length;
        render();
        return;
      }
      case 'speaker-next': {
        await doAction('nextSpeaker', {});
        return;
      }
      case 'speaker-set': {
        await doAction('setSpeaker', { index: Number(el.dataset.index) || 0 });
        return;
      }
      case 'save-note': {
        const ta = $('#notes-textarea');
        await saveNoteNow(ta?.value || '');
        return;
      }
      case 'speak-msg': {
        speakMessageById(el.dataset.msgId);
        return;
      }
      case 'speak-last': {
        const msgs = (st.messages || []).filter(m => m.threadId === 'public' && m.kind === 'chat' && st.players.some(p => p.id === m.senderId && p.isAI));
        if (msgs.length) speakMessageById(msgs[msgs.length - 1].id);
        else enqueueSpeech('这是一条测试语音，语音合成正常工作。', st.pack.ai?.dmVoice || 'zh-CN-XiaoyiNeural');
        return;
      }
      case 'voice-join': {
        await joinVoice();
        return;
      }
      case 'voice-leave': {
        await leaveVoice();
        return;
      }
      case 'voice-mute-toggle': {
        await toggleVoiceMute();
        return;
      }
      case 'mark-doc-read': {
        const docId = el.dataset.doc;
        const r = await doAction('markDocRead', { docId });
        if (r) {
          const prog = app.state?.materialsProgress;
          if (prog && prog.unread && prog.unread.length === 0) toast('本幕必读文件已全部读完，可以申请进入下一阶段');
        }
        return;
      }
      case 'mark-read': {
        await doAction('markScriptRead', {});
        return;
      }
      case 'mark-scene-read': {
        await doAction('markSceneRead', { locationId: el.dataset.location });
        return;
      }
      case 'submit-location': {
        const input = document.getElementById('location-input');
        const text = (input?.value || '').trim();
        if (!text) return toast('请先输入要调查的地点', true);
        const r = await doAction('submitLocation', { text });
        if (r) {
          if (r.pending) toast('没有直接匹配到已知地点，已提交法官确认');
          else if (r.blocked) toast('目前线索还不足以确定该地点', true);
          else if (r.location) toast(`调查成功：${r.location.name}（团队得分 +1）`);
          if (input) input.value = '';
        }
        return;
      }
      case 'host-solve-location': {
        const locId = document.getElementById('host-location-select')?.value;
        if (!locId) return toast('请选择地点', true);
        const r = await doAction('hostSolveLocation', { locationId: locId });
        if (r) toast('已解锁该地点');
        return;
      }
      case 'judge-guess-correct': {
        const sel = document.getElementById('guess-loc-' + el.dataset.guess);
        const locId = sel?.value || '';
        if (!locId) return toast('请先在下拉框选择对应的调查地点', true);
        await doAction('judgeGuess', { guessId: el.dataset.guess, correct: true, locationId: locId });
        return;
      }
      case 'judge-guess-wrong': {
        if (!confirm('判为无效调查？团队调查得分将 -1。')) return;
        await doAction('judgeGuess', { guessId: el.dataset.guess, correct: false });
        return;
      }
      case 'adjust-score': {
        const delta = Number(document.getElementById('score-delta')?.value) || 0;
        const reason = document.getElementById('score-reason')?.value || '';
        if (!delta) return toast('请输入非 0 的分数', true);
        await doAction('adjustDeductionScore', { delta, reason });
        return;
      }
      case 'host-seat-ai': {
        if (!confirm('将该玩家转为 AI 自动补位？原玩家将失去这个座位的控制权。')) return;
        await doAction('hostSeatAI', { playerId: el.dataset.player });
        return;
      }
      case 'host-claim-role': {
        const roleId = el.dataset.role;
        const role = st.pack.roles.find(r => r.id === roleId);
        if (!confirm(`确定由房主接管角色「${role?.name || roleId}」？`)) return;
        await doAction('hostClaimRole', { roleId });
        return;
      }
      case 'timer-set-custom': {
        const min = Number(document.getElementById('timer-custom-min')?.value);
        if (!min || min <= 0 || min > 300) return toast('请输入 1-300 之间的分钟数', true);
        await doAction('timerSet', { seconds: Math.round(min * 60) });
        toast(`已设置 ${min} 分钟倒计时`);
        return;
      }
      case 'timer-pause': {
        await doAction('timerPause', {});
        return;
      }
      case 'timer-resume': {
        await doAction('timerResume', {});
        return;
      }
      case 'timer-extend': {
        const sec = Number(el.dataset.seconds) || 60;
        await doAction('timerExtend', { seconds: sec });
        toast(`已延长 ${Math.round(sec / 60)} 分钟`);
        return;
      }
      case 'timer-clear': {
        if (!confirm('确定清除当前倒计时？')) return;
        await doAction('timerClear', {});
        return;
      }
      case 'toggle-flag': {
        await doAction('toggleFlag', { itemId: el.dataset.id });
        return;
      }
      case 'board-add-timeline': {
        const time = document.getElementById('tl-time')?.value || '';
        const title = document.getElementById('tl-title')?.value || '';
        const text = document.getElementById('tl-text')?.value || '';
        if (!time.trim() && !title.trim() && !text.trim()) return toast('请填写时间线内容', true);
        const r = await doAction('boardAdd', { kind: 'timeline', data: { time, title, text } });
        if (r) for (const id of ['tl-time', 'tl-title', 'tl-text']) { const x = document.getElementById(id); if (x) x.value = ''; }
        return;
      }
      case 'board-add-relation': {
        const fromRole = document.getElementById('rel-from')?.value || '';
        const toRole = document.getElementById('rel-to')?.value || '';
        const label = document.getElementById('rel-label')?.value || '';
        if (!label.trim()) return toast('请填写关系说明', true);
        if (fromRole === toRole) return toast('关系两端不能是同一角色', true);
        const r = await doAction('boardAdd', { kind: 'relations', data: { fromRole, toRole, label } });
        if (r) { const x = document.getElementById('rel-label'); if (x) x.value = ''; }
        return;
      }
      case 'board-add-note': {
        const text = document.getElementById('note-text')?.value || '';
        const refId = document.getElementById('note-ref')?.value || '';
        if (!text.trim()) return toast('请填写便签内容', true);
        const r = await doAction('boardAdd', { kind: 'notes', data: { text, refId } });
        if (r) { const x = document.getElementById('note-text'); if (x) x.value = ''; }
        return;
      }
      case 'board-delete': {
        if (!confirm('确定删除这条白板内容？')) return;
        await doAction('boardDelete', { kind: el.dataset.kind, id: el.dataset.id });
        return;
      }
      case 'hint-request': {
        if (app.hintLoading) return;
        const level = Number(el.dataset.level) || 1;
        app.hintLoading = level;
        render();
        const r = await api(`/api/rooms/${app.session.roomCode}/hint`, { method: 'POST', body: JSON.stringify({ level }) });
        app.hintLoading = 0;
        if (!r.ok) { toast(r.data.error || '请求提示失败', true); render(); return; }
        await refreshState();
        toast('AI 主持已给出提示，请查看聊天页');
        return;
      }
      case 'pass-search': {
        await doAction('passSearch', {});
        return;
      }
      case 'ready-toggle': {
        await doAction('readyPhase', { ready: !st.you.ready });
        return;
      }
      case 'investigate': {
        const r = await doAction('investigate', { areaId: el.dataset.area });
        if (r?.clue) toast(`获得线索 ${r.clue.id}「${r.clue.title}」，已放入“我的线索”`);
        return;
      }
      case 'share-clue': {
        await doAction('shareClue', { clueId: el.dataset.clue });
        return;
      }
      case 'hunt-target': {
        if (!confirm('确定猎杀该目标？提交后不可更改。')) return;
        await doAction('submitHunt', { targetRoleId: el.dataset.target });
        return;
      }
      case 'transfer-clue': {
        const clueId = el.dataset.clue;
        const sel = document.getElementById('transfer-' + clueId);
        if (!sel?.value) return toast('请选择转交对象', true);
        await doAction('transferClue', { clueId, toPlayerId: sel.value });
        return;
      }
      case 'safe-password-submit': {
        const input = $('#safe-password-input');
        const password = input?.value || '';
        if (!password) return toast('请输入密码', true);
        const r = await doAction('submitSafePassword', { password });
        if (r && input) input.value = '';
        return;
      }
      case 'safe-answer-submit': {
        if (!st.safe?.myTurn) return;
        const answers = {};
        for (const q of (st.safe.questions || [])) {
          const sel = document.getElementById('safe-q-' + q.id);
          if (!sel || !sel.value) return toast('请完成所有问题', true);
          answers[q.id] = sel.value;
        }
        let voteTarget = null;
        if (st.safe.voteRequired) {
          const sel = $('#safe-vote');
          if (!sel || !sel.value) return toast('请选择你的暗投对象', true);
          voteTarget = sel.value;
        }
        const r = await doAction('safeAnswer', { answers, voteTarget });
        if (r) toast('已提交给 AI 主持');
        return;
      }
      case 'send-public': {
        const input = $('#chat-input-public');
        const text = input?.value.trim();
        if (!text) return;
        const r = await doAction('sendMessage', { scope: 'public', text });
        if (r && input) input.value = '';
        return;
      }
      case 'request-private': {
        const r = await doAction('requestPrivate', { toPlayerId: el.dataset.to });
        if (r) toast('私聊请求已发送');
        return;
      }
      case 'respond-private': {
        await doAction('respondPrivate', { threadId: el.dataset.thread, accept: el.dataset.accept === '1' });
        return;
      }
      case 'select-thread': {
        app.activeThreadId = el.dataset.thread;
        render();
        return;
      }
      case 'close-thread': {
        app.activeThreadId = null;
        render();
        return;
      }
      case 'send-private': {
        const input = $('#chat-input-private');
        const text = input?.value.trim();
        if (!text || !app.activeThreadId) return;
        const r = await doAction('sendMessage', { scope: 'private', threadId: app.activeThreadId, text });
        if (r && input) input.value = '';
        return;
      }
      case 'vote': {
        const suspect = el.dataset.suspect;
        if (!confirm(`确定指认「${roleName(st, suspect)}」为凶手吗？提交后不可更改。`)) return;
        await doAction('submitVote', { suspectRoleId: suspect });
        return;
      }
      case 'host-next-phase': {
        if (st.phase.isVote && !confirm('强制结算最终投票？')) return;
        if (!st.phase.isVote && !confirm('确定进入下一阶段？')) return;
        await doAction('nextPhase', {});
        return;
      }
      case 'host-give-clue': {
        const clueId = $('#host-clue-select')?.value;
        const target = $('#host-clue-target')?.value;
        if (!clueId) return;
        const r = await doAction('giveClue', { clueId, target });
        if (r) toast('线索已发放');
        return;
      }
      case 'host-export': {
        const r = await api(`/api/rooms/${app.session.roomCode}/export`);
        if (!r.ok) return toast(r.data.error || '导出失败', true);
        const blob = new Blob([JSON.stringify(r.data, null, 2)], { type: 'application/json' });
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = `jubensha-${app.session.roomCode}-${new Date().toISOString().slice(0, 10)}.json`;
        a.click();
        URL.revokeObjectURL(a.href);
        toast('记录已导出');
        return;
      }
      case 'llm-settings': {
        const r = await api(`/api/rooms/${app.session.roomCode}/llm-config`);
        if (!r.ok) return toast(r.data.error || '加载 AI 设置失败', true);
        app.llmModal = { config: r.data.config, ready: r.data.ready, testResult: '', testOk: false };
        renderModal();
        return;
      }
      case 'llm-close': {
        app.llmModal = null;
        renderModal();
        return;
      }
      case 'llm-modal-backdrop': {
        if (e.target === el) { app.llmModal = null; renderModal(); }
        return;
      }
      case 'llm-detect-local': {
        const r = await api(`/api/rooms/${app.session.roomCode}/local-llm`);
        if (!r.ok) return toast(r.data.error || '检测失败', true);
        const d = r.data;
        app.llmModal.localHint = d.hint || '';
        if (d.available) {
          app.llmModal.config = {
            ...app.llmModal.config,
            baseUrl: d.baseUrl || app.llmModal.config.baseUrl,
            model: (d.models && d.models[0]) || app.llmModal.config.model,
            enabled: true,
          };
          app.llmModal.pendingKey = 'ollama';
          app.llmModal.testResult = d.models?.length ? ('检测到本地模型：' + d.models.join(', ')) : d.hint;
          app.llmModal.testOk = !!(d.models?.length);
          toast(d.models?.length ? '已检测到本地 Ollama 模型' : 'Ollama 在运行，但尚未安装模型', !d.models?.length);
        } else {
          app.llmModal.testResult = d.hint;
          app.llmModal.testOk = false;
          toast(d.hint || '未检测到本地 Ollama', true);
        }
        renderModal();
        return;
      }
      case 'llm-save':
      case 'llm-test': {
        const payload = {
          baseUrl: $('#llm-base-url')?.value.trim() || '',
          model: $('#llm-model')?.value.trim() || '',
          temperature: Number($('#llm-temperature')?.value) || 0.85,
          maxCallsPerRoom: Number($('#llm-max-calls')?.value) || 240,
          enabled: $('#llm-enabled')?.checked !== false,
        };
        const keyVal = $('#llm-api-key')?.value.trim();
        if (keyVal) payload.apiKey = keyVal;
        else if (app.llmModal.pendingKey) payload.apiKey = app.llmModal.pendingKey;
        else if (/127\.0\.0\.1|localhost/.test(payload.baseUrl) && !app.llmModal.config.hasApiKey) payload.apiKey = 'ollama';
        const saveR = await api(`/api/rooms/${app.session.roomCode}/llm-config`, { method: 'POST', body: JSON.stringify(payload) });
        if (!saveR.ok) return toast(saveR.data.error || '保存失败', true);
        if (action === 'llm-save') {
          toast('AI 设置已保存');
          app.llmModal = { config: saveR.data.config, ready: saveR.data.ready, testResult: '已保存', testOk: true };
          renderModal();
          await refreshState();
          return;
        }
        const testR = await api(`/api/rooms/${app.session.roomCode}/llm-test`, { method: 'POST', body: JSON.stringify({}) });
        if (testR.ok) {
          app.llmModal = { config: saveR.data.config, ready: saveR.data.ready, testResult: '测试成功：' + (testR.data.reply || 'OK').slice(0, 40), testOk: true };
          toast('连接测试成功');
        } else {
          app.llmModal = { config: saveR.data.config, ready: saveR.data.ready, testResult: '测试失败：' + (testR.data.error || ''), testOk: false };
          toast('连接测试失败', true);
        }
        renderModal();
        await refreshState();
        return;
      }
      case 'host-docs': {
        const r = await api(`/api/rooms/${app.session.roomCode}/host-manifest`);
        if (!r.ok) return toast(r.data.error || '加载失败', true);
        app.hostManifest = r.data.pack;
        app.hostDocs = { section: 'organizer', roleId: app.hostManifest.roles[0]?.id, index: 0 };
        app.docModal = buildHostDocPages();
        // add section switcher into modal title area via custom render? We'll handle via global buttons injected below
        renderModal();
        return;
      }
      default:
        break;
    }
  }

  // Host doc tabs (rendered inside modal? We'll augment renderDocModal via wrapper? Simpler: add section buttons in modal if hostManifest present)
  // Override renderDocModal with section switcher support
  const _origRenderDocModal = renderDocModal;
  renderDocModal = function () {
    const dm = app.docModal;
    if (!dm) return '';
    const p = dm.pages[dm.index] || dm.pages[0];
    let switcher = '';
    if (app.hostManifest && app.hostDocs) {
      const secs = [
        ['organizer', '组织者手册'], ['truth', '真相'], ['roles', '角色本'], ['background', '背景'],
      ];
      switcher = `<div class="row" style="margin-bottom:10px">
        ${secs.map(([id, label]) => `<button class="btn small ${app.hostDocs.section === id ? 'primary' : ''}" data-action="host-doc-section" data-section="${id}">${label}</button>`).join('')}
        ${app.hostDocs.section === 'roles' ? `<select id="host-doc-role" style="background:var(--bg-soft);border:1px solid var(--line);border-radius:8px;padding:6px">${app.hostManifest.roles.map(r => `<option value="${r.id}" ${r.id === app.hostDocs.roleId ? 'selected' : ''}>${esc(r.name)}</option>`).join('')}</select>` : ''}
      </div>`;
    }
    return `
    <div class="modal-backdrop" data-action="doc-modal-backdrop">
      <div class="modal" data-stop="1">
        <div class="modal-head">
          <h3>${esc(dm.title)}</h3>
          <button class="btn small" data-action="doc-modal-close">关闭</button>
        </div>
        ${switcher}
        <div class="row between" style="margin-bottom:8px">
          <button class="btn small" data-action="doc-modal-prev">← 上一页</button>
          <span class="muted small">${dm.pages.length ? (dm.index + 1) + ' / ' + dm.pages.length + ' · ' + esc(p?.title || '') : '无内容'}</span>
          <button class="btn small" data-action="doc-modal-next">下一页 →</button>
        </div>
        <div class="reader-stage">
          ${p ? `<img src="${esc(p.image)}" alt="${esc(p.title)}" data-lightbox="${esc(p.image)}" />` : '<span class="muted">暂无内容</span>'}
        </div>
      </div>
    </div>`;
  };
  // Since renderModal references old renderDocModal via function declaration it resolves variable at call time? Function declaration binding is mutable var in sloppy? In strict mode function declarations are mutable bindings in module scope; assignment works.
  // Add handlers for host doc section select
  const _origHandleClick = handleClick;
  handleClick = async function (e) {
    const el = e.target.closest('[data-action]');
    if (el) {
      if (el.dataset.action === 'host-doc-section') {
        app.hostDocs.section = el.dataset.section;
        app.hostDocs.index = 0;
        app.docModal = buildHostDocPages();
        renderModal();
        return;
      }
      if (el.dataset.action === 'host-doc-role-change') { /* handled by change */ }
    }
    return _origHandleClick(e);
  };

  // ---------------------------------------------------------------------------
  // Input/change/keydown events
  // ---------------------------------------------------------------------------
  document.addEventListener('click', (e) => { handleClick(e); });
  document.addEventListener('input', (e) => {
    const el = e.target;
    if (el?.id === 'notes-textarea') { scheduleNoteSave(el.value); return; }
    if (el?.id === 'clue-search') { app.clueSearch = el.value; render(); return; }
    if (el?.id === 'doc-search') { app.docSearch = el.value; render(); return; }
  });
  document.addEventListener('change', async (e) => {
    const el = e.target;
    if (el.id === 'auto-voice-toggle') {
      app.autoVoice = !!el.checked;
      try { localStorage.setItem('jb_auto_voice', app.autoVoice ? '1' : '0'); } catch { /* ignore */ }
      toast(app.autoVoice ? '已开启 AI 发言自动朗读' : '已关闭自动朗读');
      return;
    }
    if (el.id === 'create-pack') {
      syncPackPreview();
      return;
    }
    if (el.id === 'host-doc-role' && app.hostDocs) {
      app.hostDocs.roleId = el.value;
      app.hostDocs.index = 0;
      app.docModal = buildHostDocPages();
      renderModal();
      return;
    }
    if (el.id === 'clue-round-filter') { app.clueRound = el.value; render(); return; }
    if (el.id === 'clue-only-flagged') { app.clueOnlyFlagged = !!el.checked; render(); return; }
    if (el.id === 'doc-status-filter') { app.docStatus = el.value; render(); return; }
    if (el.id === 'doc-only-flagged') { app.docOnlyFlagged = !!el.checked; render(); return; }
    if (el.matches?.('input[data-task-player]')) {
      await doAction('setTaskDone', {
        playerId: el.dataset.taskPlayer,
        taskIndex: Number(el.dataset.taskIndex),
        done: !!el.checked,
      });
      return;
    }
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    const id = e.target?.id;
    if (id === 'chat-input-public') { e.preventDefault(); handleClick({ target: document.querySelector('[data-action="send-public"]') }); }
    else if (id === 'chat-input-private') { e.preventDefault(); handleClick({ target: document.querySelector('[data-action="send-private"]') }); }
    else if (id === 'safe-password-input') { e.preventDefault(); handleClick({ target: document.querySelector('[data-action="safe-password-submit"]') }); }
    else if (id === 'join-code' || id === 'join-name') { e.preventDefault(); handleClick({ target: document.querySelector('[data-action="join-room"]') }); }
    else if (id === 'create-name') { e.preventDefault(); handleClick({ target: document.querySelector('[data-action="create-room"]') }); }
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (app.lightbox) { app.lightbox = null; renderModal(); }
      else if (app.llmModal) { app.llmModal = null; renderModal(); }
      else if (app.docModal) { app.docModal = null; renderModal(); }
    }
  });

  function syncPackPreview() {
    const sel = document.getElementById('create-pack');
    const box = document.getElementById('pack-preview');
    if (!sel || !box) return;
    const p = app.packs.find(x => x.id === sel.value);
    box.innerHTML = p ? renderPackPreview(p) : '';
  }

  // ---------------------------------------------------------------------------
  // Boot
  // ---------------------------------------------------------------------------
  async function boot() {
    await loadPacks();
    const code = roomCodeFromUrl();
    if (code) {
      const sess = loadSession(code);
      if (sess) {
        app.session = sess;
        connectSSE();
        await refreshState();
        return;
      }
    }
    render();
  }
  setInterval(updateTimerDisplay, 500);
  boot();
})();
