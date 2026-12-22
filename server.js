'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { URL } = require('node:url');
const { DatabaseSync } = require('node:sqlite');
const https = require('node:https');
const { spawn } = require('node:child_process');

const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const PACKS_DIR = path.join(ROOT, 'packs');
const DATA_DIR = process.env.JUBENSHA_DATA_DIR || path.join(ROOT, 'data');
const PORT = Number(process.env.PORT || 8790);
const HOST = process.env.HOST || '0.0.0.0';
const PUBLIC_URL = String(process.env.PUBLIC_URL || '').replace(/\/+$/, '');

fs.mkdirSync(DATA_DIR, { recursive: true });
const db = new DatabaseSync(path.join(DATA_DIR, 'engine.db'));
db.exec(`
CREATE TABLE IF NOT EXISTS rooms (
  code TEXT PRIMARY KEY,
  pack_id TEXT NOT NULL,
  state_json TEXT NOT NULL,
  host_token TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  room_code TEXT NOT NULL,
  thread_id TEXT NOT NULL DEFAULT 'public',
  sender_id TEXT,
  sender_name TEXT,
  sender_role TEXT,
  kind TEXT NOT NULL DEFAULT 'chat',
  text TEXT NOT NULL,
  ts INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_room ON messages(room_code, id);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  room_code TEXT NOT NULL,
  type TEXT NOT NULL,
  actor TEXT,
  data_json TEXT,
  ts INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_room ON events(room_code, id);
`);

// ---------------------------------------------------------------------------
// Pack loading
// ---------------------------------------------------------------------------
const packs = new Map();
function loadPacks() {
    packs.clear();
    if (!fs.existsSync(PACKS_DIR)) return;
    for (const name of fs.readdirSync(PACKS_DIR)) {
        const manifestFile = path.join(PACKS_DIR, name, 'manifest.json');
        if (!fs.existsSync(manifestFile)) continue;
        const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf-8'));
        const clues = new Map();
        for (const clue of manifest.clues || []) clues.set(clue.id, clue);
        const areas = new Map();
        for (const area of manifest.areas || []) areas.set(area.id, area);
        const roles = new Map();
        for (const role of manifest.roles || []) roles.set(role.id, role);
        const materials = new Map();
        for (const m of manifest.materials || []) materials.set(m.id, m);
        const locations = new Map();
        for (const loc of manifest.locations || []) locations.set(loc.id, loc);
        manifest._clues = clues;
        manifest._areas = areas;
        manifest._roles = roles;
        manifest._materials = materials;
        manifest._locations = locations;
        packs.set(manifest.id, manifest);
    }
}
loadPacks();


// ---------------------------------------------------------------------------
// LLM (OpenAI compatible) configuration & client
// ---------------------------------------------------------------------------
const LLM_CONFIG_FILE = path.join(DATA_DIR, 'llm_config.json');
let llmRuntime = loadLlmConfig();

function loadLlmConfig() {
    const cfg = {
        enabled: true,
        baseUrl: process.env.JUBENSHA_LLM_BASE_URL || '',
        apiKey: process.env.JUBENSHA_LLM_API_KEY || '',
        model: process.env.JUBENSHA_LLM_MODEL || '',
        temperature: 0.85,
        maxTokens: 320,
        maxCallsPerRoom: 240,
    };
    try {
        const saved = JSON.parse(fs.readFileSync(LLM_CONFIG_FILE, 'utf-8'));
        for (const k of Object.keys(cfg)) if (saved[k] !== undefined) cfg[k] = saved[k];
    } catch { /* no config yet */ }
    return cfg;
}
function saveLlmConfig(patch) {
    const next = { ...llmRuntime };
    for (const k of ['enabled', 'baseUrl', 'apiKey', 'model', 'temperature', 'maxTokens', 'maxCallsPerRoom']) {
        if (patch[k] !== undefined) next[k] = patch[k];
    }
    next.baseUrl = String(next.baseUrl || '').trim();
    next.model = String(next.model || '').trim();
    next.temperature = Math.min(1.5, Math.max(0, Number(next.temperature) || 0.85));
    next.maxTokens = Math.min(2000, Math.max(64, Number(next.maxTokens) || 320));
    next.maxCallsPerRoom = Math.min(2000, Math.max(10, Number(next.maxCallsPerRoom) || 240));
    llmRuntime = next;
    fs.writeFileSync(LLM_CONFIG_FILE, JSON.stringify(next, null, 2), { mode: 0o600 });
    return llmRuntime;
}
function publicLlmConfig() {
    return {
        enabled: !!llmRuntime.enabled,
        hasApiKey: !!llmRuntime.apiKey,
        baseUrl: llmRuntime.baseUrl,
        model: llmRuntime.model,
        temperature: llmRuntime.temperature,
        maxTokens: llmRuntime.maxTokens,
        maxCallsPerRoom: llmRuntime.maxCallsPerRoom,
    };
}
function llmReady() {
    return !!(llmRuntime.enabled && llmRuntime.baseUrl && llmRuntime.apiKey && llmRuntime.model);
}
function llmEndpoint() {
    const base = String(llmRuntime.baseUrl || '').trim().replace(/\/+$/, '');
    if (/\/chat\/completions$/i.test(base)) return base;
    return base + '/chat/completions';
}
async function callLLM(messages, opts = {}) {
    if (!llmRuntime.baseUrl || !llmRuntime.apiKey || !llmRuntime.model) throw new Error('LLM 未配置');
    const body = {
        model: llmRuntime.model,
        messages,
        temperature: opts.temperature !== undefined ? opts.temperature : llmRuntime.temperature,
        max_tokens: opts.maxTokens || llmRuntime.maxTokens,
        stream: false,
    };
    const res = await fetch(llmEndpoint(), {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'Authorization': 'Bearer ' + llmRuntime.apiKey,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(opts.timeoutMs || 60000),
    });
    if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(`LLM HTTP ${res.status}: ${text.slice(0, 300)}`);
    }
    const data = await res.json();
    const content = data?.choices?.[0]?.message?.content;
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) return content.map(part => part?.text || '').join('');
    return '';
}
function parseLLMJson(text) {
    if (!text) return null;
    let t = String(text).trim();
    t = t.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim();
    try { return JSON.parse(t); } catch { /* continue */ }
    const start = t.indexOf('{');
    const end = t.lastIndexOf('}');
    if (start >= 0 && end > start) {
        try { return JSON.parse(t.slice(start, end + 1)); } catch { /* ignore */ }
    }
    return null;
}
function aiMetaOf(room) {
    if (!room.state.aiMeta) room.state.aiMeta = { llmCalls: 0, players: {} };
    if (!room.state.aiMeta.players) room.state.aiMeta.players = {};
    return room.state.aiMeta;
}
function aiRoleMeta(room, player) {
    const pack = packs.get(room.pack_id);
    return aiMetaOf(room).players[player.id] || (aiMetaOf(room).players[player.id] = {});
}
function readPackText(packId, rel) {
    try {
        const full = safeResolve(path.join(PACKS_DIR, packId), rel);
        if (!full) return '';
        return fs.readFileSync(full, 'utf-8').slice(0, 6000);
    } catch { return ''; }
}

function roleTaskList(role) {
    const out = [];
    const seen = new Set();
    const tasks = role?.tasks || {};
    for (const k of Object.keys(tasks)) {
        for (const t of (tasks[k] || [])) {
            const text = String(t || '').trim();
            if (text && !seen.has(text)) { seen.add(text); out.push(text); }
        }
    }
    return out;
}
function endingMatches(cond, result, state) {
    if (!cond) return true;
    const hasVote = !!(state.finalVote && Object.keys(state.finalVote.votes || {}).length);
    const teamScore = Number(state.deductionScore) || 0;
    if (cond.minScore !== undefined && teamScore < Number(cond.minScore)) return false;
    if (cond.maxScore !== undefined && teamScore > Number(cond.maxScore)) return false;
    if (cond.accusedEquals !== undefined && result?.accused !== cond.accusedEquals) return false;
    if (cond.accusedIn && !cond.accusedIn.includes(result?.accused)) return false;
    if (cond.accusedNotEquals !== undefined && result?.accused === cond.accusedNotEquals) return false;
    if (cond.voteTie !== undefined && !!result?.tie !== !!cond.voteTie) return false;
    if (cond.noVote !== undefined && hasVote === !!cond.noVote) return false;
    return true;
}
function buildReport(room) {
    const pack = packs.get(room.pack_id);
    const state = room.state;
    const result = state.result || null;
    let ending = null;
    for (const e of (pack.endings || [])) {
        if (endingMatches(e.condition, result, state)) {
            ending = { id: e.id || '', title: e.title || '游戏结束', text: e.text || '', image: e.image || null };
            break;
        }
    }
    if (!ending) ending = { id: 'default', title: '游戏结束', text: '本局游戏已结束，请查看真相与复盘资料。', image: null };
    const scoring = pack.scoring || {};
    const murderer = pack.ai?.murdererRoleId || pack.truth?.murdererRoleId || null;
    const shareCounts = {};
    try {
        const rows = db.prepare("SELECT actor, data_json FROM events WHERE room_code = ? AND type = 'share_clue'").all(room.code);
        for (const r of rows) {
            try {
                const d = JSON.parse(r.data_json || '{}');
                if (r.actor && d.clueId) shareCounts[r.actor] = (shareCounts[r.actor] || 0) + 1;
            } catch { /* ignore */ }
        }
    } catch { /* ignore */ }
    const playersReport = state.players.filter(p => p.roleId).map(p => {
        const role = pack._roles.get(p.roleId);
        const tasks = roleTaskList(role);
        const doneMap = state.taskDone?.[p.id] || {};
        const tasksReport = tasks.map((text, idx) => ({ index: idx, text, done: !!doneMap[idx] }));
        const doneCount = tasksReport.filter(t => t.done).length;
        const finalVote = state.finalVote?.votes?.[p.id] || null;
        const correctVote = !!(murderer && finalVote === murderer);
        const specialValid = !!(state.special?.safe?.done && state.special.safe.steps?.some(x => x.roleId === p.roleId && x.valid));
        const shared = shareCounts[p.id] || 0;
        const reqAll = new Set();
        for (const ids of Object.values(role?.requiredDocs || {})) for (const id of (ids || [])) reqAll.add(id);
        const readSet = new Set(p.readDocs || []);
        const docsRead = reqAll.size ? [...reqAll].filter(id => readSet.has(id)).length : readSet.size;
        const breakdown = [];
        let score = 0;
        const add = (label, pts) => { if (pts) { breakdown.push({ label, points: pts }); score += pts; } };
        if (scoring.correctVote != null) add('最终投票正确', correctVote ? (Number(scoring.correctVote) || 0) : 0);
        if (scoring.validSpecialVote != null) add('暗投有效', specialValid ? (Number(scoring.validSpecialVote) || 0) : 0);
        if (scoring.taskEach != null) add(`个人任务 ${doneCount}/${tasks.length}`, doneCount * (Number(scoring.taskEach) || 0));
        if (scoring.shareClue != null) add(`公开线索 ${shared} 条`, shared * (Number(scoring.shareClue) || 0));
        if (scoring.docRead != null) add(`必读文件已读 ${docsRead} 份`, docsRead * (Number(scoring.docRead) || 0));
        const max = Number(scoring.max) || 100;
        score = Math.max(0, Math.min(max, score));
        return {
            playerId: p.id, name: p.name, isAI: !!p.isAI, roleId: p.roleId,
            roleName: role?.name || p.roleId, score, max, breakdown,
            tasks: tasksReport, taskDone: doneCount,
            finalVote, correctVote, validSpecialVote: specialValid,
            sharedClues: shared, docsRead, clueCount: (p.clueIds || []).length,
        };
    });
    return { ending, players: playersReport, generatedAt: now(), murdererRoleId: murderer, teamScore: Number(state.deductionScore) || 0, locationSolved: Object.keys(state.locations || {}).length, totalLocations: (pack.locations || []).length };
}

function publicPackMeta(pack) {
    return {
        id: pack.id, title: pack.title, subtitle: pack.subtitle, description: pack.description,
        roleCount: pack.roleCount,
        mode: pack.mode || 'classic',
        locationMode: !!pack.locationMode,
        judgeRole: pack.judgeRole || null,
        locationCount: (pack.locations || []).length,
        readingMode: !!(pack.readingMode || (pack.materials && pack.materials.length)),
        requireDocsRead: !!pack.requireDocsRead,
        huntMode: !!pack.huntMode,
        clueCount: (pack.clues || []).length,
        roles: pack.roles.map(r => ({ id: r.id, name: r.name, cover: r.cover, ttsVoice: r.ttsVoice || null })),
        phases: pack.phases.map((p, i) => ({
            index: i, id: p.id, name: p.name, shortName: p.shortName,
            isVote: !!p.isVote, isReveal: !!p.isReveal, isHunt: !!p.isHunt,
            privateChat: !!p.privateChat,
            allowSafe: !!p.allowSafe, allowedRounds: p.allowedRounds || [],
            openAreas: p.openAreas || [],
            locationMode: !!p.locationMode,
        })),
        areas: pack.locationMode ? [] : pack.areas.map(a => ({ id: a.id, name: a.name, ownerRole: a.ownerRole || null })),
        publicDocs: pack.docs?.public || [],
        ai: { opening: pack.ai?.opening || '', dmVoice: pack.ai?.dmVoice || 'zh-CN-XiaoyiNeural' },
    };
}

function sanitizePackForClient(manifest) {
    return {
        ...manifest,
        _clues: undefined, _areas: undefined, _roles: undefined,
    };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function makeRoomCode() {
    for (;;) {
        let code = '';
        for (let i = 0; i < 4; i++) code += CODE_CHARS[crypto.randomInt(CODE_CHARS.length)];
        if (!db.prepare('SELECT 1 FROM rooms WHERE code = ?').get(code)) return code;
    }
}
function newToken() { return crypto.randomBytes(18).toString('hex'); }
function newId() { return crypto.randomUUID(); }
function now() { return Date.now(); }

function getRoom(code) {
    const row = db.prepare('SELECT * FROM rooms WHERE code = ?').get(code);
    if (!row) return null;
    return { ...row, state: JSON.parse(row.state_json) };
}
function saveRoom(room) {
    room.updated_at = now();
    room.state_json = JSON.stringify(room.state);
    db.prepare('UPDATE rooms SET state_json = ?, updated_at = ? WHERE code = ?')
        .run(room.state_json, room.updated_at, room.code);
}
function logEvent(roomCode, type, actor, data) {
    db.prepare('INSERT INTO events (room_code, type, actor, data_json, ts) VALUES (?, ?, ?, ?, ?)')
        .run(roomCode, type, actor || null, JSON.stringify(data || {}), now());
}
function addMessage(room, { threadId = 'public', senderId = null, senderName = null, senderRole = null, kind = 'chat', text }) {
    const ts = now();
    const info = db.prepare(`INSERT INTO messages
        (room_code, thread_id, sender_id, sender_name, sender_role, kind, text, ts)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(room.code, threadId, senderId, senderName, senderRole, kind, String(text).slice(0, 4000), ts);
    return { id: Number(info.lastInsertRowid), ts, threadId, senderId, senderName, senderRole, kind, text };
}
function systemMessage(room, text, kind = 'system') {
    const msg = addMessage(room, { senderId: 'system', senderName: 'DM', senderRole: null, kind, text });
    return msg;
}

// ---------------------------------------------------------------------------
// SSE
// ---------------------------------------------------------------------------
const sseClients = new Map(); // roomCode -> Set<res>
const presence = new Map(); // roomCode -> Map(playerId -> count)
function broadcast(code) {
    const set = sseClients.get(code);
    if (!set) return;
    const payload = `event: update\ndata: ${JSON.stringify({ ts: now() })}\n\n`;
    for (const res of set) {
        try { res.write(payload); } catch { /* ignore */ }
    }
}
function presenceAdd(code, playerId) {
    if (!presence.has(code)) presence.set(code, new Map());
    const m = presence.get(code);
    m.set(playerId, (m.get(playerId) || 0) + 1);
}
function presenceRemove(code, playerId) {
    const m = presence.get(code);
    if (!m) return;
    const v = (m.get(playerId) || 1) - 1;
    if (v <= 0) m.delete(playerId); else m.set(playerId, v);
}
function isOnline(code, playerId) {
    return (presence.get(code)?.get(playerId) || 0) > 0;
}

// ---------------------------------------------------------------------------
// Voice room (WebRTC signaling over SSE + TTS via Edge-TTS)
// ---------------------------------------------------------------------------
const voiceRooms = new Map(); // roomCode -> Map(playerId -> { muted, joinedAt })
function voiceMap(code) {
    if (!voiceRooms.has(code)) voiceRooms.set(code, new Map());
    return voiceRooms.get(code);
}
function voiceList(room) {
    const map = voiceRooms.get(room.code);
    if (!map || !map.size) return [];
    const pack = packs.get(room.pack_id);
    const out = [];
    for (const [pid, info] of map.entries()) {
        const p = findPlayerById(room, pid);
        if (!p) continue;
        out.push({
            playerId: pid, name: p.name, roleId: p.roleId || null,
            roleName: p.roleId ? (pack._roles.get(p.roleId)?.name || p.roleId) : null,
            isHost: !!p.isHost, muted: !!info.muted, joinedAt: info.joinedAt,
        });
    }
    return out;
}
function broadcastVoice(code, payload) {
    const set = sseClients.get(code);
    if (!set) return;
    const data = `event: voice\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of set) {
        try { res.write(data); } catch { /* ignore */ }
    }
}
const TTS_CACHE_DIR = path.join(DATA_DIR, 'tts_cache');
fs.mkdirSync(TTS_CACHE_DIR, { recursive: true });
function edgeTts(text, voice) {
    return new Promise((resolve, reject) => {
        const safeVoice = /^[A-Za-z0-9-]{3,80}$/.test(voice) ? voice : 'zh-CN-XiaoxiaoNeural';
        const cleanText = String(text || '').trim().slice(0, 1200);
        if (!cleanText) return reject(new Error('文本为空'));
        const hash = crypto.createHash('sha1').update(safeVoice + '\n' + cleanText).digest('hex');
        const outFile = path.join(TTS_CACHE_DIR, hash + '.mp3');
        if (fs.existsSync(outFile) && fs.statSync(outFile).size > 500) {
            return resolve(fs.readFileSync(outFile));
        }
        const python = process.env.EDGE_TTS_PYTHON || path.join(ROOT, '.venv', 'bin', 'python');
        const tmpFile = outFile + '.tmp';
        const args = ['-m', 'edge_tts', '--voice', safeVoice, '--text', cleanText, '--write-media', tmpFile];
        const child = spawn(python, args, { env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
        let stderr = '';
        const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* ignore */ } }, 45000);
        child.stderr.on('data', d => { stderr += d.toString().slice(0, 1000); });
        child.on('error', err => { clearTimeout(timer); reject(new Error('TTS 启动失败: ' + err.message)); });
        child.on('close', code => {
            clearTimeout(timer);
            if (code !== 0) return reject(new Error('TTS 生成失败: ' + (stderr || ('exit ' + code))));
            try {
                fs.renameSync(tmpFile, outFile);
                resolve(fs.readFileSync(outFile));
            } catch (e) { reject(new Error('TTS 输出读取失败: ' + e.message)); }
        });
    });
}

// ---------------------------------------------------------------------------
// Room state
// ---------------------------------------------------------------------------
function createRoomState(code, packId, hostName, opts = {}) {
    const hostPlayer = {
        id: newId(), name: hostName || '房主', token: newToken(),
        isHost: true, isAI: false, roleId: opts.roleId || null,
        ready: false, ap: 0, clueIds: [], joinedAt: now(),
    };
    return {
        code, packId,
        aiDm: opts.aiDm !== false,
        status: 'lobby',
        phaseIndex: 0,
        phaseStartedAt: null,
        createdAt: now(),
        players: [hostPlayer],
        clueOwners: {},       // clueId -> { owner: 'public' | playerId, issuedAt, issuedBy, transferedFrom? }
        publicDocIds: ['map', 'intro'],
        special: {
            safe: {
                triggered: false, done: false, startedAt: null, stepIndex: 0, steps: [],
                revealedDoc: null,
            },
        },
        finalVote: { open: false, votes: {}, startedAt: null },
        privateThreads: {},   // threadId -> { id, participants:[a,b], requestedBy, accepted, createdAt }
        result: null,
        finishedAt: null,
        speakerIndex: 0,
        searchIndex: 0,
        phaseOrder: [],
        locations: {},          // locationId -> { id, name, scene, at, by, phaseId }
        deductionScore: 0,
        scoreLog: [],
        locationGuesses: [],
        locationHistory: [],    // solved location order
        hunt: { dealt: false, open: false, picks: {}, result: null, dealtAt: null },
        notes: {},
        timer: null,
        board: { timeline: [], relations: [], notes: [] },
        taskDone: {},
        hints: [],
        aiMeta: { llmCalls: 0, players: {} },
    };
}

function findPlayer(room, token) {
    if (!token) return null;
    return room.state.players.find(p => p.token === token && !p.isAI) || null;
}
function findPlayerById(room, id) {
    return room.state.players.find(p => p.id === id) || null;
}
function playerRole(room, player) {
    if (!player?.roleId) return null;
    return room.state.players.find(p => p.id === player.id)?.roleId || null;
}
function roleOf(room, playerOrRoleId) {
    const pack = packs.get(room.pack_id);
    const roleId = typeof playerOrRoleId === 'string' ? playerOrRoleId : playerOrRoleId?.roleId;
    return roleId ? pack._roles.get(roleId) : null;
}
function getPhase(room) {
    const pack = packs.get(room.pack_id);
    return pack.phases[room.state.phaseIndex] || pack.phases[0];
}
function allowedRoundsForPhase(pack, phase) {
    return new Set(phase.allowedRounds || []);
}
function speakingOrderFor(room) {
    if (Array.isArray(room.state.phaseOrder) && room.state.phaseOrder.length) return room.state.phaseOrder;
    const pack = packs.get(room.pack_id);
    const phase = getPhase(room);
    return Array.isArray(phase.speakingOrder) ? phase.speakingOrder : (Array.isArray(pack.speakingOrder) ? pack.speakingOrder : []);
}
function currentSearch(room) {
    const state = room.state;
    const order = speakingOrderFor(room);
    if (!order.length) return null;
    const len = order.length;
    const start = ((state.searchIndex || 0) % len + len) % len;
    for (let off = 0; off < len; off++) {
        const idx = (start + off) % len;
        const rid = order[idx];
        const p = state.players.find(x => x.roleId === rid);
        if (p && p.readDone && (p.ap || 0) > 0) return { idx, roleId: rid, player: p };
    }
    return null;
}
function advanceSearchIndex(room, fromIdx) {
    const order = speakingOrderFor(room);
    if (!order.length) return;
    const base = fromIdx !== undefined ? fromIdx : ((room.state.searchIndex || 0) % order.length);
    room.state.searchIndex = (base + 1) % order.length;
}
function scheduleSearchTurnAi(roomCode) {
    const room = getRoom(roomCode);
    if (!room || room.state.status !== 'playing') return;
    const cs = currentSearch(room);
    if (cs && cs.player.isAI) {
        setRoomTimer(roomCode, `ai-turn-${cs.player.id}`, () => aiTakeTurn(roomCode, cs.player.id, { reason: 'search-turn' }), aiDelay(1200));
    }
}

function allClueDefs(room) {
    const pack = packs.get(room.pack_id);
    return pack.clues;
}
function clueDef(room, clueId) {
    const pack = packs.get(room.pack_id);
    return pack._clues.get(clueId) || null;
}
function defaultClueOwner(room, clueId) {
    return room.state.clueOwners[clueId] || null;
}

// issue clue helper (returns clue or null)
function areaNextClue(room, areaId, allowedRounds) {
    const pack = packs.get(room.pack_id);
    const area = pack._areas.get(areaId);
    if (!area) return null;
    const nums = new Set(area.numbers);
    const candidates = pack.clues
        .filter(c => c.area === areaId && nums.has(c.number) && allowedRounds.has(c.round))
        .sort((a, b) => a.number - b.number);
    for (const c of candidates) {
        if (!room.state.clueOwners[c.id]) return c;
    }
    return null;
}

function assignClue(room, clueId, owner, issuedBy) {
    const prev = room.state.clueOwners[clueId];
    if (prev && prev.owner && prev.owner !== 'public') {
        const old = findPlayerById(room, prev.owner);
        if (old) old.clueIds = old.clueIds.filter(id => id !== clueId);
    }
    room.state.clueOwners[clueId] = { owner, issuedAt: now(), issuedBy: issuedBy || null };
    if (owner !== 'public') {
        const p = findPlayerById(room, owner);
        if (p && !p.clueIds.includes(clueId)) p.clueIds.push(clueId);
    }
}

function ensureAiMeta(state) {
    if (!state.aiMeta) state.aiMeta = { llmCalls: 0, players: {} };
    if (!state.aiMeta.players) state.aiMeta.players = {};
}

// ---------------------------------------------------------------------------
// Phase transition & game logic
// ---------------------------------------------------------------------------
// ---- 最终猎杀模式（huntMode）----
function huntConfig(room) {
    const pack = packs.get(room.pack_id);
    return pack.hunt || {};
}

// 进入指定幕时给每位玩家随机发放线索卡，剩余直接公开
function dealHuntClues(room) {
    const pack = packs.get(room.pack_id);
    const state = room.state;
    const cfg = huntConfig(room);
    const count = Math.max(0, Number(cfg.cardCount) || 6);
    const rolePlayers = state.players.filter(p => p.roleId);
    if (!rolePlayers.length) return;
    if (!state.hunt) state.hunt = { dealt: false, open: false, picks: {}, result: null, dealtAt: null };
    const pool = pack.clues.filter(c => !state.clueOwners[c.id]).map(c => c.id);
    for (let i = pool.length - 1; i > 0; i--) {
        const j = crypto.randomInt(i + 1);
        [pool[i], pool[j]] = [pool[j], pool[i]];
    }
    let idx = 0;
    for (const p of rolePlayers) {
        for (let k = 0; k < count && idx < pool.length; k++, idx++) {
            assignClue(room, pool[idx], p.id, 'system');
        }
    }
    const publicCount = pool.length - idx;
    for (; idx < pool.length; idx++) assignClue(room, pool[idx], 'public', 'system');
    state.hunt.dealt = true;
    state.hunt.dealtAt = now();
    systemMessage(room, `【最终猎杀】线索卡已发放：每位玩家随机获得 ${count} 张，剩余 ${publicCount} 张已直接公开。本阶段线索卡可以自由传阅与公开。`, 'dm');
    logEvent(room.code, 'hunt_deal', 'system', { count, players: rolePlayers.length, total: pool.length, publicCount });
}

// 结算最终猎杀：同时指认目标 -> 目标死亡 -> 按角色条件给出结局
function resolveHunt(room) {
    const pack = packs.get(room.pack_id);
    const state = room.state;
    const cfg = huntConfig(room);
    const picks = state.hunt?.picks || {};
    const deaths = Array.from(new Set(Object.values(picks).filter(rid => pack._roles.has(rid))));
    const deadSet = new Set(deaths);
    const alive = rid => !deadSet.has(rid);
    const endings = {}, success = {};
    for (const r of pack.roles) {
        const rc = cfg.roles?.[r.id] || {};
        const conds = Array.isArray(rc.successIf) ? rc.successIf : [];
        const ok = conds.length ? conds.every(c => {
            if (c === 'selfAlive') return alive(r.id);
            if (c === 'targetDead') return !!rc.targetRoleId && deadSet.has(rc.targetRoleId);
            if (c === 'othersDead') return pack.roles.every(o => o.id === r.id || deadSet.has(o.id));
            if (c === 'allDead') return pack.roles.every(o => deadSet.has(o.id));
            return false;
        }) : false;
        success[r.id] = ok;
        endings[r.id] = ok ? (rc.successEnding || r.endingSuccess || null) : (rc.failEnding || r.endingFail || null);
    }
    state.hunt.result = { deaths, picks: { ...picks }, endings, success, at: now() };
    state.hunt.open = false;
    state.status = 'finished';
    state.finishedAt = state.finishedAt || now();
    state.phaseIndex = pack.phases.length - 1;
    state.phaseStartedAt = now();
    const names = deaths.map(id => pack._roles.get(id)?.name || id);
    systemMessage(room, `【最终猎杀】结算完成。被猎杀身亡：${names.length ? names.join('、') : '无'}。游戏结束，请查看各自的结局。`, 'dm');
    logEvent(room.code, 'hunt_resolve', 'system', state.hunt.result);
    saveRoom(room);
    broadcast(room.code);
}

function checkHuntComplete(roomCode) {
    const room = getRoom(roomCode);
    if (!room || room.state.status !== 'playing') return;
    const phase = getPhase(room);
    if (!phase.isHunt) return;
    const voters = room.state.players.filter(p => p.roleId);
    if (voters.some(p => !room.state.hunt.picks?.[p.id])) return;
    resolveHunt(room);
}

function scheduleHuntAi(roomCode) {
    const room = getRoom(roomCode);
    if (!room || room.state.status !== 'playing') return;
    const phase = getPhase(room);
    if (!phase.isHunt) return;
    const pack = packs.get(room.pack_id);
    for (const p of room.state.players.filter(x => x.isAI && x.roleId)) {
        if (room.state.hunt.picks?.[p.id]) continue;
        setRoomTimer(roomCode, `ai-hunt-${p.id}`, () => {
            const r = getRoom(roomCode);
            if (!r || r.state.status !== 'playing') return;
            if (!getPhase(r).isHunt) return;
            if (r.state.hunt.picks[p.id]) return;
            const others = pack.roles.filter(x => x.id !== p.roleId);
            if (!others.length) return;
            const target = others[crypto.randomInt(others.length)];
            r.state.hunt.picks[p.id] = target.id;
            logEvent(r.code, 'hunt_pick', p.id, { target: target.id, ai: true });
            saveRoom(r);
            broadcast(r.code);
            checkHuntComplete(r.code);
        }, aiDelay(4000 + Math.floor(Math.random() * 3000)));
    }
}

function applyPhase(room, newIndex, reason) {    const pack = packs.get(room.pack_id);
    const phase = pack.phases[newIndex];
    if (!phase) return;
    const state = room.state;
    state.phaseIndex = newIndex;
    state.phaseStartedAt = now();
    state.speakerIndex = 0;
    state.searchIndex = 0;
    for (const p of state.players) {
        p.ready = false;
        p.readDone = !!p.isAI || !!phase.locationMode;
        if (p.isAI && p.roleId) {
            const r = pack._roles.get(p.roleId);
            const ids = r?.requiredDocs?.[phase.id] || [];
            p.readDocs = Array.from(new Set([...(p.readDocs || []), ...ids]));
        }
    }
    const activeRoleIds = state.players.filter(p => p.roleId).map(p => p.roleId);
    const configured = (Array.isArray(phase.speakingOrder) ? phase.speakingOrder : (Array.isArray(pack.speakingOrder) ? pack.speakingOrder : []))
        .filter(rid => activeRoleIds.includes(rid));
    let order;
    if (configured.length) {
        order = [...configured];
        for (const rid of activeRoleIds) if (!order.includes(rid)) order.push(rid);
    } else {
        order = [...activeRoleIds];
        for (let i = order.length - 1; i > 0; i--) {
            const j = crypto.randomInt(i + 1);
            [order[i], order[j]] = [order[j], order[i]];
        }
    }
    state.phaseOrder = order;
    ensureAiMeta(state);
    for (const p of state.players) {
        if (p.isAI) state.aiMeta.players[p.id] = { phaseIndex: newIndex, spoke: 0, shared: 0, actions: 0, failed: 0 };
    }

    if (phase.apGrant) {
        for (const p of state.players) p.ap = (p.ap || 0) + phase.apGrant;
    }
    if (phase.durationSeconds) {
        const ms = Math.max(0, Number(phase.durationSeconds) || 0) * 1000;
        state.timer = { durationSeconds: Number(phase.durationSeconds) || 0, endsAt: now() + ms, remainingMs: ms, running: true, paused: false };
    } else {
        state.timer = null;
    }
    if (phase.isVote) {
        state.finalVote = { open: true, votes: {}, startedAt: now() };
    }
    if (pack.huntMode) {
        if (!state.hunt) state.hunt = { dealt: false, open: false, picks: {}, result: null, dealtAt: null };
        const dealPhaseId = pack.hunt?.dealPhaseId;
        if (dealPhaseId && phase.id === dealPhaseId && !state.hunt.dealt) {
            dealHuntClues(room);
        }
        if (phase.isHunt) {
            state.hunt.open = true;
            state.hunt.picks = state.hunt.picks || {};
            setTimeout(() => { try { scheduleHuntAi(room.code); } catch { /* ignore */ } }, 300);
        } else {
            state.hunt.open = false;
        }
    }    if (phase.isReveal) {
        state.status = 'finished';
        if (!state.finishedAt) state.finishedAt = now();
    }

    const openNames = (phase.openAreas || []).map(id => pack._areas.get(id)?.name).filter(Boolean).join('、');
    const parts = [`【AI 主持 · ${phase.name}】`, phase.instructions || ''];
    if (phase.apGrant) parts.push(`每人获得 ${phase.apGrant} 点 AP。`);
    if (openNames) parts.push(` 开放区域：${openNames}。`);
    if (phase.locationMode) {
        const stats = locationPhaseStats(room, phase);
        const need = stats.requireIds.length ? `${stats.requireIds.length} 个关键地点` : (stats.requireCount ? `至少 ${stats.requireCount} 个地点` : '若干地点');
        parts.push(`本幕为地点推理调查：四名玩家统一行动，在「调查」页提出下一个调查地点；推理正确得分并解锁场景剧本与线索。本幕需完成 ${need}。`);
    }
    if (phase.isVote) parts.push('请在“投票”页提交你的最终指认。');
    if (phase.isHunt) parts.push('请在「猎杀」页同时提交你的猎杀目标；全员提交后立即结算。');
    systemMessage(room, parts.join(' '), 'dm');
    logEvent(room.code, 'phase', reason || 'system', { phase: phase.id, index: newIndex });
    saveRoom(room);

    if (phase.isVote) {
        scheduleAiVotes(room.code);
    } else if (!phase.isReveal) {
        scheduleAiSeats(room.code);
        setTimeout(() => { try { scheduleSearchTurnAi(room.code); } catch { /* ignore */ } }, 300);
    }
}

function allPlayersReady(room) {
    const active = room.state.players.filter(p => p.roleId);
    return active.length > 0 && active.every(p => p.ready);
}

function maybeAutoAdvance(roomCode, trigger) {
    const room = getRoom(roomCode);
    if (!room || room.state.status !== 'playing') return;
    const phase = getPhase(room);
    if (phase.isVote || phase.isReveal) return;
    if (!allPlayersReady(room)) return;
    const pack = packs.get(room.pack_id);
    const nextIndex = room.state.phaseIndex + 1;
    if (nextIndex < pack.phases.length) {
        applyPhase(room, nextIndex, trigger || 'auto');
        broadcast(roomCode);
    }
}

function doInvestigate(room, player, areaId, opts = {}) {
    const pack = packs.get(room.pack_id);
    const state = room.state;
    const phase = getPhase(room);
    if (state.status !== 'playing') throw new Error('游戏尚未开始或已结束');
    if (phase.isVote || phase.isReveal) throw new Error('当前阶段无法调查');
    const area = pack._areas.get(areaId);
    if (!area) throw new Error('找不到该调查区域');
    if (!(phase.openAreas || []).includes(areaId)) throw new Error('该区域尚未开放');
    if (area.ownerRole && area.ownerRole === player.roleId) throw new Error('玩家不能调查自己的房间');
    if ((player.ap || 0) < 1) throw new Error('AP 不足，无法继续调查');
    const allowed = allowedRoundsForPhase(pack, phase);
    const clue = areaNextClue(room, areaId, allowed);
    if (!clue) throw new Error('该区域本轮已经没有可调查的线索了');
    player.ap -= 1;
    assignClue(room, clue.id, player.id, player.id);
    logEvent(room.code, 'investigate', player.id, { area: areaId, clue: clue.id, ap: player.ap });
    addMessage(room, {
        senderId: 'system', senderName: 'DM', kind: 'system',
        text: `【调查】${player.name} 调查了「${area.name}」，消耗 1 点 AP。`,
    });
    return { clue, area };
}

// ---------------------------------------------------------------------------
// PVE / 地点推理模式（团队共同调查地点）
// 四名玩家共同行动：提出一个调查地点，推理正确则解锁该地点的场景剧本与线索。
// ---------------------------------------------------------------------------
function normalizeLocText(s) {
    return String(s || '')
        .toLowerCase()
        .replace(/[\s　]+/g, '')
        .replace(/[，。！？、；：,.!?;:·—…\-_“”‘’"'（）()《》〈〉【】\[\]·]/g, '');
}
function locationPhaseIds(phase) {
    return Array.isArray(phase?.locationIds) ? phase.locationIds
        : (Array.isArray(phase?.locations) ? phase.locations : []);
}
function locationPhaseStats(room, phase) {
    const pack = packs.get(room.pack_id);
    const state = room.state;
    const ids = locationPhaseIds(phase);
    const solvedInPhase = ids.filter(id => !!state.locations?.[id]);
    const requireIds = Array.isArray(phase?.requireLocationIds) ? phase.requireLocationIds : [];
    const requireCount = Math.max(0, Number(phase?.requireSolvedCount) || 0);
    const solvedCount = Object.keys(state.locations || {}).length;
    let complete = true;
    if (requireIds.length) complete = requireIds.every(id => !!state.locations?.[id]);
    else if (requireCount > 0) complete = solvedInPhase.length >= requireCount;
    return {
        ids, solvedInPhase, solvedCount,
        requireIds, requireCount,
        totalLocations: (pack.locations || []).length,
        complete,
    };
}
function locationPhaseComplete(room, phase) {
    return locationPhaseStats(room, phase).complete;
}
function matchLocationByText(room, phase, text) {
    const pack = packs.get(room.pack_id);
    const state = room.state;
    const q = normalizeLocText(text);
    if (!q) return null;
    const poolIds = locationPhaseIds(phase);
    const pool = poolIds.length ? poolIds.map(id => pack._locations?.get(id)).filter(Boolean) : (pack.locations || []);
    let best = null;
    let bestLen = 0;
    for (const loc of pool) {
        if (state.locations?.[loc.id]) continue;
        const names = [loc.name, ...(Array.isArray(loc.aliases) ? loc.aliases : [])]
            .map(normalizeLocText).filter(x => x.length >= 2);
        for (const name of names) {
            if (q === name || q.includes(name)) {
                if (name.length > bestLen) { best = loc; bestLen = name.length; }
            }
        }
    }
    return best;
}
function locationMissingPrereqs(room, loc) {
    const state = room.state;
    const req = Array.isArray(loc.requires) ? loc.requires : [];
    return req.filter(id => !state.locations?.[id]);
}
function solveLocation(room, loc, byPlayer, source = 'player') {
    const pack = packs.get(room.pack_id);
    const state = room.state;
    if (!loc) throw new Error('无效的调查地点');
    if (state.locations?.[loc.id]) throw new Error('这个地点已经调查过了');
    const phase = getPhase(room);
    state.locations = state.locations || {};
    state.locations[loc.id] = {
        id: loc.id, name: loc.name, scene: loc.scene || null,
        at: now(), by: byPlayer?.id || null, phaseId: phase.id,
    };
    state.locationHistory = Array.isArray(state.locationHistory) ? state.locationHistory : [];
    state.locationHistory.push(loc.id);
    state.deductionScore = (Number(state.deductionScore) || 0) + 1;
    state.scoreLog = Array.isArray(state.scoreLog) ? state.scoreLog : [];
    state.scoreLog.push({
        id: newId(), delta: 1, type: 'solve',
        reason: `推理并调查了「${loc.name}」`,
        by: byPlayer?.id || null, byName: byPlayer?.name || '法官',
        at: now(),
    });
    const clueIds = Array.isArray(loc.clueIds) ? loc.clueIds : (Array.isArray(loc.clues) ? loc.clues : []);
    const got = [];
    for (const cid of clueIds) {
        const c = clueDef(room, cid);
        if (!c) continue;
        if (!state.clueOwners[cid]) assignClue(room, cid, 'public', byPlayer?.id || null);
        got.push(`${cid}「${c.title || ''}」`);
    }
    const roleHint = loc.scripts ? '各自在「剧本」页查看本场景属于你的场景剧本，再把各自看到的细节拿出来交流。' : '';
    const parts = [`【调查成功】${byPlayer?.name ? byPlayer.name + ' 提出' : '法官确认'}前往「${loc.name}」，团队调查得分 +1。`];
    if (got.length) parts.push(`获得线索：${got.join('、')}。`);
    else parts.push('这个地点没有新的线索，但你们确认了接下来该追查的方向。');
    if (roleHint) parts.push(roleHint);
    addMessage(room, { senderId: 'system', senderName: 'DM', kind: 'system', text: parts.join(' ') });
    logEvent(room.code, 'solve_location', byPlayer?.id || 'host', { locationId: loc.id, name: loc.name, clues: clueIds, score: state.deductionScore, source });
    return state.locations[loc.id];
}


const pendingTimers = new Map();
const aiLastCallAt = new Map();
function setRoomTimer(roomCode, key, fn, delay) {
    const k = `${roomCode}:${key}`;
    const old = pendingTimers.get(k);
    if (old) clearTimeout(old);
    const t = setTimeout(() => {
        pendingTimers.delete(k);
        try { fn(); } catch (e) { console.error('[timer]', k, e); }
    }, delay);
    pendingTimers.set(k, t);
}
function aiDelay(ms) {
    const env = Number(process.env.JUBENSHA_AI_DELAY_MS);
    if (Number.isFinite(env) && env > 0) return Math.max(50, Math.round(ms * env / 10000));
    return ms;
}

function scheduleAiSeats(roomCode) {
    const room = getRoom(roomCode);
    if (!room) return;
    for (const p of room.state.players) {
        if (!p.isAI) continue;
        setRoomTimer(roomCode, `ai-turn-${p.id}`, () => aiTakeTurn(roomCode, p.id, { reason: 'phase' }), aiDelay(2200));
    }
}

function scheduleAiReactions(roomCode, senderId, text) {
    const room = getRoom(roomCode);
    if (!room || room.state.status !== 'playing') return;
    if (!room.state.aiDm) return;
    let idx = 0;
    for (const p of room.state.players) {
        if (!p.isAI || p.ready) continue;
        const last = aiLastCallAt.get(`${roomCode}:${p.id}`) || 0;
        if (now() - last < 4000) { idx++; continue; }
        setRoomTimer(roomCode, `ai-turn-${p.id}`, () => aiTakeTurn(roomCode, p.id, { reason: 'react', triggerText: text, fromId: senderId }), aiDelay(1600 + idx * 1100));
        idx++;
    }
}

async function locationAiTurn(roomCode, playerId, opts = {}) {
    const room = getRoom(roomCode);
    if (!room || room.state.status !== 'playing') return;
    const phase = getPhase(room);
    if (phase.isVote || phase.isReveal || !phase.locationMode) return;
    const player = findPlayerById(room, playerId);
    if (!player || !player.isAI || player.ready) return;
    const pack = packs.get(room.pack_id);
    const pm = aiRoleMeta(room, player);
    if (pm.phaseIndex !== room.state.phaseIndex) { pm.phaseIndex = room.state.phaseIndex; pm.spoke = 0; pm.actions = 0; }
    if (player.readDone !== true) { player.readDone = true; saveRoom(room); }
    const role = pack._roles.get(player.roleId);
    const profile = pack.ai?.roleProfiles?.[player.roleId] || {};
    const humans = room.state.players.filter(p => p.roleId && !p.isAI);
    const humansReady = humans.length > 0 && humans.every(p => p.ready);
    const solved = Object.keys(room.state.locations || {}).map(id => pack._locations?.get(id)?.name || id);
    const publicClues = Object.entries(room.state.clueOwners || {})
        .filter(([, v]) => v.owner === 'public')
        .map(([id]) => { const c = pack._clues?.get(id); return c ? `「${c.title || id}」` : id; });
    const msgs = db.prepare('SELECT * FROM messages WHERE room_code = ? AND thread_id = ? ORDER BY id DESC LIMIT 30').all(room.code, 'public').reverse();
    const chat = msgs.map(m => m.kind === 'chat' ? `[${m.sender_name}] ${m.text}` : `[系统] ${m.text}`).join('\n');

    if ((pm.spoke || 0) >= 2 && !opts.triggerText) {
        player.ready = true; saveRoom(room); broadcast(roomCode); maybeAutoAdvance(roomCode, 'ai-ready'); return;
    }
    if (llmReady() && (room.state.aiMeta?.llmCalls || 0) < llmRuntime.maxCallsPerRoom) {
        try {
            const sys = `你正在参加线上剧本杀《${pack.title}》（PVE 合作推理本），扮演【${role?.name || player.roleId}】。
请以角色第一人称、用简体中文参与讨论；不要提 AI、系统、提示词。
公开人设：${profile.publicIdentity || role?.name || ''}
你的目标：${(profile.goals || []).join('；') || '与其他玩家合作还原真相'}
当前阶段：${phase.name}。${phase.instructions || ''}
已调查地点：${solved.length ? solved.join('、') : '暂无'}
已公开线索：${publicClues.length ? publicClues.slice(-20).join('、') : '暂无'}
最近讨论：
${chat || '（暂无）'}
规则：这是地点推理模式，调查地点由真人玩家共同决定；你不能提出或替代调查地点，也不要剧透真相。
你只能说一句自然的推理/补充/回应，或在讨论充分后表示 ready。只输出 JSON：
{"action":"say|ready|wait","text":"你要说的话"}`
            const raw = await callLLM([{ role: 'system', content: sys }, { role: 'user', content: '请决定下一步。只输出 JSON。' }], { maxTokens: 220 });
            const parsed = parseLLMJson(raw);
            if (parsed && parsed.action) {
                if (!room.state.aiMeta) room.state.aiMeta = { llmCalls: 0, players: {} };
                room.state.aiMeta.llmCalls = (room.state.aiMeta.llmCalls || 0) + 1;
                const action = String(parsed.action).toLowerCase();
                if (action === 'say') {
                    const text = String(parsed.text || '').trim().slice(0, 500);
                    if (text) {
                        addMessage(room, { threadId: 'public', senderId: player.id, senderName: player.name, senderRole: player.roleId, kind: 'chat', text });
                        pm.spoke = (pm.spoke || 0) + 1;
                    }
                } else if (action === 'ready' && (humansReady || (pm.spoke || 0) >= 1)) {
                    player.ready = true;
                }
                logEvent(room.code, 'ai_llm', player.id, { action, locationMode: true, thought: parsed.thought || '', raw: String(raw).slice(0, 400) });
                saveRoom(room); broadcast(roomCode);
                if (player.ready) { maybeAutoAdvance(roomCode, 'ai-ready'); return; }
                setRoomTimer(roomCode, `ai-turn-${player.id}`, () => locationAiTurn(roomCode, player.id, { reason: 'periodic' }), aiDelay(9000));
                return;
            }
        } catch (e) {
            console.warn('[ai-location]', e.message);
        }
    }
    // 规则兜底：说一句，然后 ready
    if (!pm.spoke) {
        pm.spoke = 1;
        const lines = [
            `我是${role?.name || ''}。目前我们确认了${solved[solved.length - 1] || '一些地点'}，我先把手里的线索和大家对一对。`,
            `从已经公开的线索看，下一步的调查地点应该还能再缩小范围，大家把各自剧本里的细节说出来吧。`,
        ];
        addMessage(room, { threadId: 'public', senderId: player.id, senderName: player.name, senderRole: player.roleId, kind: 'chat', text: lines[crypto.randomInt(lines.length)] });
        saveRoom(room); broadcast(roomCode);
        setRoomTimer(roomCode, `ai-turn-${player.id}`, () => locationAiTurn(roomCode, player.id, { reason: 'periodic' }), aiDelay(4000));
        return;
    }
    player.ready = true; saveRoom(room); broadcast(roomCode); maybeAutoAdvance(roomCode, 'ai-ready');
}

async function aiTakeTurn(roomCode, playerId, opts = {}) {
    const room = getRoom(roomCode);
    if (!room || room.state.status !== 'playing') return;
    const phase = getPhase(room);
    if (phase.isVote || phase.isReveal) return;
    const packCheck = packs.get(room.pack_id);
    if (packCheck?.locationMode) return locationAiTurn(roomCode, playerId, opts);
    const player = findPlayerById(room, playerId);
    if (!player || !player.isAI || player.ready) return;
    const meta = aiMetaOf(room);
    if (meta.llmCalls >= llmRuntime.maxCallsPerRoom) {
        return fallbackAiTurn(roomCode, playerId);
    }
    if (!llmReady()) return fallbackAiTurn(roomCode, playerId);

    try {
        const pack = packs.get(room.pack_id);
        const roleId = player.roleId;
        const role = pack._roles.get(roleId);
        const aiCfg = pack.ai || {};
        const profile = aiCfg.roleProfiles?.[roleId] || {};
        const isMurderer = aiCfg.murdererRoleId === roleId || (Array.isArray(aiCfg.murdererRoleIds) && aiCfg.murdererRoleIds.includes(roleId));
        const scriptText = readPackText(room.pack_id, `text/roles/${roleId}.md`);
        const pmeta = aiRoleMeta(room, player);
        if (pmeta.phaseIndex !== room.state.phaseIndex) pmeta.phaseIndex = room.state.phaseIndex;
        const earlyHumans = room.state.players.filter(p => p.roleId && !p.isAI);
        const earlyHumansReady = earlyHumans.length > 0 && earlyHumans.every(p => p.ready);
        if (earlyHumansReady && (pmeta.actions || 0) >= 3) {
            player.ready = true;
            saveRoom(room);
            broadcast(roomCode);
            maybeAutoAdvance(roomCode, 'ai-ready');
            return;
        }

        const myClues = (player.clueIds || []).map(id => {
            const c = pack._clues.get(id);
            return c ? `${c.id}「${c.title || ''}」` : id;
        });
        const publicClues = Object.entries(room.state.clueOwners)
            .filter(([, v]) => v.owner === 'public')
            .map(([id]) => { const c = pack._clues.get(id); return c ? `${c.id}「${c.title || ''}」` : id; });
        const playersLine = room.state.players.filter(p => p.roleId).map(p => {
            const r = pack._roles.get(p.roleId);
            return `${p.name} 扮演 ${r?.name}（${r?.realName || ''}）${p.isAI ? ' [AI]' : ''}`;
        }).join('；');
        const openAreas = (phase.openAreas || []).map(id => {
            const a = pack._areas.get(id);
            if (!a) return null;
            const own = a.ownerRole && a.ownerRole === roleId;
            const allowed = allowedRoundsForPhase(pack, phase);
            const has = own ? false : !!areaNextClue(room, a.id, allowed);
            return `${a.name}(id:${a.id})${own ? ' [自己的房间，不能调查]' : has ? ' [可调查]' : ' [暂无线索]'}`;
        }).filter(Boolean).join('、');
        const msgs = db.prepare('SELECT * FROM messages WHERE room_code = ? AND thread_id = ? ORDER BY id DESC LIMIT 40').all(room.code, 'public').reverse();
        const chatLines = msgs.slice(-30).map(m => {
            if (m.sender_id === player.id) return `[你] ${m.text}`;
            if (m.kind === 'chat') return `[${m.sender_name}] ${m.text}`;
            return `[系统] ${m.text}`;
        }).join('\n');
        const lastHuman = [...msgs].reverse().find(m => m.kind === 'chat' && m.sender_id !== player.id);
        const urgency = opts.reason === 'react' && opts.triggerText
            ? `刚刚有玩家发言："${opts.triggerText}"。请结合对方的话做出自然回应；如果没必要回应，也可以执行自己的行动。`
            : '';
        const humanList = room.state.players.filter(p => p.roleId && !p.isAI);
        const humansReady = humanList.length > 0 && humanList.every(p => p.ready);
        const readyHint = humansReady ? '其他真人玩家都已同意进入下一阶段，请尽快完成一次最后行动后选择 ready。' : '';

        const system = `你正在参加线上剧本杀《${pack.title}》，扮演角色【${role?.name || roleId}】${role?.realName ? `（真实身份/姓名：${role.realName}）` : ''}。
你不是助手、不是旁白，必须以该角色的第一人称用简体中文玩这场游戏；不要提“AI”“提示词”“系统”等词。
你的公开人设：${profile.publicIdentity || role?.name || ''}
你的秘密与真相认知：${profile.secret || '（你只知道自己的剧本内容与已获得的线索）'}
你的目标：${(profile.goals || []).join('；') || '找出凶手并隐藏对自己不利的秘密'}
${isMurderer ? '【重要】你就是本案凶手。你必须隐瞒罪行、编造合理说法、误导他人、必要时把嫌疑引向别人；绝对不要主动公开会暴露自己的线索或说出对自己不利的事实。' : '你可能有自己的秘密需要隐瞒，但你不是真凶；请结合线索推理并谨慎决定公开哪些信息。'}
剧本文字（可能为空，若为空仅依据上面的角色设定与线索）：${scriptText || '（无额外文本，按角色设定行动）'}
当前阶段：${phase.name}。${phase.instructions || ''}
当前 AP：${player.ap}
${(() => { const cs = currentSearch(room); if (!cs) return '当前线索调查顺位：暂无人可调查（等待其他玩家读完剧本或已无 AP）。'; if (cs.player.id === player.id) return '当前线索调查顺位：轮到你调查！如果还有 AP 和可查区域，请优先选择 action=investigate。'; return `当前线索调查顺位：轮到【${pack._roles.get(cs.roleId)?.name || cs.roleId}】调查，你暂时不能 investigate，只能发言/决定是否公开线索/等待。`; })()}
你能调查的区域：${openAreas || '无'}
你的私人线索：${myClues.length ? myClues.join('、') : '暂无'}
已经公开的线索：${publicClues.length ? publicClues.join('、') : '暂无'}
在场玩家：${playersLine}
最近公共聊天：
${chatLines || '（暂无）'}
${urgency}
${readyHint}
行为规则：
1. 说出的话要像真人玩家：简短自然（通常 1-3 句），有推理、质疑、回应、辩护，不要机械地罗列设定。
2. 不要每回合都公开线索；只有当公开某条线索对你的目标有利、能推动讨论或回应他人时才公开。凶手尤其要避免公开暴露自己的线索。
3. 只能引用上面真实存在的线索编号，不要编造。
4. 每次只做一件事，只能从以下 action 中选择：
   - "investigate"：消耗 1 AP 调查一个开放区域（必须给 areaId，不能是自己房间）
   - "share_clue"：公开你持有的一条线索给所有人（必须给 clueId，可附带一句 text）
   - "say"：在公共聊天发言（必须给 text）
   - "ready"：同意进入下一阶段（表示你已完成本幕阅读/调查/讨论；请先完成合理行动，不要第一回合就 ready）
   - "wait"：先观望一下
只输出一个 JSON 对象，不要输出 markdown：
{"action":"say|investigate|share_clue|ready|wait","areaId":"","clueId":"","text":"你要说的话（可为空）","thought":"你的简短内心盘算（不公开）"}`;
        const user = opts.reason === 'react'
            ? `请根据最新发言做出反应并决定下一步行动。只输出 JSON。`
            : `现在是你的行动回合，请决定下一步行动。只输出 JSON。`;

        aiLastCallAt.set(`${roomCode}:${playerId}`, now());
        const raw = await callLLM([
            { role: 'system', content: system },
            { role: 'user', content: user },
        ], { maxTokens: llmRuntime.maxTokens });
        const parsed = parseLLMJson(raw);
        if (!parsed || !parsed.action) {
            const r2 = getRoom(roomCode);
            if (r2) { aiMetaOf(r2).llmCalls = (aiMetaOf(r2).llmCalls || 0) + 1; saveRoom(r2); }
            return fallbackAiTurn(roomCode, playerId);
        }
        // Apply action on a fresh room
        const fresh = getRoom(roomCode);
        if (!fresh || fresh.state.status !== 'playing') return;
        if (fresh.state.phaseIndex !== room.state.phaseIndex) return;
        const p2 = findPlayerById(fresh, playerId);
        if (!p2 || p2.ready) return;
        const meta2 = aiMetaOf(fresh);
        meta2.llmCalls = (meta2.llmCalls || 0) + 1;
        const pm = aiRoleMeta(fresh, p2);
        pm.actions = (pm.actions || 0) + 1;
        logEvent(fresh.code, 'ai_llm', playerId, { action: parsed.action, thought: parsed.thought || '', raw: String(raw).slice(0, 500) });

        let acted = false;
        const action = String(parsed.action || '').toLowerCase();
        if (action === 'investigate' && parsed.areaId) {
            try {
                const csA = currentSearch(fresh);
                if (!csA || csA.player.id !== p2.id) throw new Error('尚未轮到该 AI 调查');
                doInvestigate(fresh, p2, parsed.areaId);
                advanceSearchIndex(fresh, csA.idx);
                acted = true;
            } catch (e) {
                logEvent(fresh.code, 'ai_llm_error', playerId, { action, error: e.message });
            }
        } else if (action === 'share_clue' && parsed.clueId) {
            const info = fresh.state.clueOwners[parsed.clueId];
            if (info && info.owner === p2.id) {
                const clue = clueDef(fresh, parsed.clueId);
                assignClue(fresh, parsed.clueId, 'public', p2.id);
                const say = parsed.text ? String(parsed.text).trim().slice(0, 500) : '';
                if (say) {
                    addMessage(fresh, { threadId: 'public', senderId: p2.id, senderName: p2.name, senderRole: p2.roleId, kind: 'chat', text: say });
                }
                addMessage(fresh, { senderId: 'system', senderName: 'DM', kind: 'system', text: `【公开线索】${p2.name} 公开了线索 ${clue.id}「${clue.title || ''}」。` });
                pm.shared = (pm.shared || 0) + 1;
                acted = true;
            } else {
                logEvent(fresh.code, 'ai_llm_error', playerId, { action, error: 'not owner of clue' });
            }
        } else if (action === 'say') {
            const say = String(parsed.text || '').trim().slice(0, 600);
            if (say) {
                addMessage(fresh, { threadId: 'public', senderId: p2.id, senderName: p2.name, senderRole: p2.roleId, kind: 'chat', text: say });
                pm.spoke = (pm.spoke || 0) + 1;
                acted = true;
            }
        } else if (action === 'ready') {
            // Avoid instant ready: require at least one action or zero AP
            if ((pm.actions || 0) >= 2 || (p2.ap || 0) <= 0 || humansReady) {
                p2.ready = true;
                acted = true;
                meta2.players[playerId].readyAt = now();
            } else {
                // Too early -> do a fallback action instead
                saveRoom(fresh);
                return fallbackAiTurn(roomCode, playerId);
            }
        } else {
            // wait: optionally say nothing
            acted = false;
        }
        // If it is this AI's search turn and it still has AP, make sure it investigates (so game progresses)
        if (action !== 'investigate' && (p2.ap || 0) > 0) {
            const cs2 = currentSearch(fresh);
            if (cs2 && cs2.player.id === p2.id) {
                const openAreas2 = (phase.openAreas || []).map(id => pack._areas.get(id))
                    .filter(a => a && !(a.ownerRole && a.ownerRole === p2.roleId));
                const allowed2 = allowedRoundsForPhase(pack, phase);
                const usable2 = openAreas2.filter(a => !!areaNextClue(fresh, a.id, allowed2));
                if (usable2.length) {
                    try {
                        const turnIdx = cs2.idx;
                        const areaPick = usable2[crypto.randomInt(usable2.length)];
                        doInvestigate(fresh, p2, areaPick.id);
                        advanceSearchIndex(fresh, turnIdx);
                        acted = true;
                    } catch { /* ignore */ }
                }
            }
        }
        // If action failed (e.g. invalid area), optionally try fallback on next tick
        saveRoom(fresh);
        broadcast(roomCode);
        scheduleSearchTurnAi(roomCode);
        if (action === 'ready') {
            maybeAutoAdvance(roomCode, 'ai-ready');
            return;
        }
        const delay = acted ? aiDelay(action === 'investigate' ? 7500 : 8500) : aiDelay(9000);
        setRoomTimer(roomCode, `ai-turn-${p2.id}`, () => aiTakeTurn(roomCode, p2.id, { reason: 'periodic' }), delay);
        // If humans are all ready, nudge this AI to wrap up
        if (humansReady) {
            setRoomTimer(roomCode, `ai-ready-nudge-${p2.id}`, () => {
                const r = getRoom(roomCode);
                if (!r) return;
                const pp = findPlayerById(r, p2.id);
                if (!pp || pp.ready) return;
                // give it one urgent LLM turn
                if (llmReady() && aiMetaOf(r).llmCalls < llmRuntime.maxCallsPerRoom) {
                    aiTakeTurn(roomCode, p2.id, { reason: 'react', triggerText: '其他玩家都已同意进入下一阶段，请尽快收尾' });
                } else {
                    pp.ready = true; saveRoom(r); broadcast(roomCode); maybeAutoAdvance(roomCode, 'ai-ready');
                }
            }, aiDelay(14000));
        }
    } catch (e) {
        console.error('[ai-llm]', e.message);
        const fresh = getRoom(roomCode);
        if (fresh) {
            const pm = aiRoleMeta(fresh, findPlayerById(fresh, playerId) || { id: playerId });
            pm.failed = (pm.failed || 0) + 1;
            logEvent(roomCode, 'ai_llm_error', playerId, { error: String(e.message).slice(0, 300) });
            if (!fresh.state.aiMeta) fresh.state.aiMeta = { llmCalls: 0, players: {} };
            fresh.state.aiMeta.llmCalls = (fresh.state.aiMeta.llmCalls || 0) + 1;
            saveRoom(fresh);
            broadcast(roomCode);
            if ((pm.failed || 0) >= 3) return fallbackAiTurn(roomCode, playerId);
            setRoomTimer(roomCode, `ai-turn-${playerId}`, () => fallbackAiTurn(roomCode, playerId), aiDelay(2500));
        }
    }
}

// Rule-based fallback (no LLM configured or LLM failing):
// - holds clues private instead of dumping them immediately
// - murderer role never auto-shares clues; others reveal at most 1 clue per phase
// - posts a short line and marks ready when done
function fallbackAiTurn(roomCode, playerId) {
    const room = getRoom(roomCode);
    if (!room || room.state.status !== 'playing') return;
    const phase = getPhase(room);
    if (phase.isVote || phase.isReveal) return;
    const player = findPlayerById(room, playerId);
    if (!player || !player.isAI || player.ready) return;
    const pack = packs.get(room.pack_id);
    if (pack.locationMode) return locationAiTurn(roomCode, playerId);
    const pm = aiRoleMeta(room, player);
    if (pm.phaseIndex !== room.state.phaseIndex) {
        pm.phaseIndex = room.state.phaseIndex;
        pm.spoke = 0; pm.shared = 0; pm.actions = 0;
    }
    const isMurderer = (pack.ai?.murdererRoleId === player.roleId) ||
        (Array.isArray(pack.ai?.murdererRoleIds) && pack.ai.murdererRoleIds.includes(player.roleId));
    if (player.readDone !== true) { player.readDone = true; saveRoom(room); }

    // 1) investigate while AP remains and it is this AI's turn in the search order (keep clues private)
    if ((player.ap || 0) > 0) {
        const cs = currentSearch(room);
        if (cs && cs.player.id === player.id) {
            const openAreas = (phase.openAreas || []).map(id => pack._areas.get(id))
                .filter(a => a && !(a.ownerRole && a.ownerRole === player.roleId));
            const allowed = allowedRoundsForPhase(pack, phase);
            const usable = openAreas.filter(a => !!areaNextClue(room, a.id, allowed));
            if (usable.length > 0) {
                const area = usable[crypto.randomInt(usable.length)];
                try {
                    const turnIdx = cs.idx;
                    const { clue, area: a } = doInvestigate(room, player, area.id);
                    advanceSearchIndex(room, turnIdx);
                    pm.actions = (pm.actions || 0) + 1;
                    logEvent(room.code, 'ai_investigate', player.id, { area: a.id, clue: clue.id });
                    saveRoom(room);
                    broadcast(roomCode);
                    scheduleSearchTurnAi(roomCode);
                    setRoomTimer(roomCode, `ai-turn-${player.id}`, () => fallbackAiTurn(roomCode, player.id), aiDelay(2600));
                    return;
                } catch (e) {
                    console.warn('AI investigate failed:', e.message);
                }
            } else {
                // no clue available in this phase: pass the search turn
                advanceSearchIndex(room, cs.idx);
                saveRoom(room);
                scheduleSearchTurnAi(roomCode);
            }
        } else if (cs) {
            // waiting for another player's search turn; stay in discussion, do not spam
            const humanList = room.state.players.filter(p => p.roleId && !p.isAI);
            const humansReady = humanList.length > 0 && humanList.every(p => p.ready);
            if (!humansReady) {
                if (!pm.spoke) {
                    pm.spoke = 1;
                    addMessage(room, { threadId: 'public', senderId: player.id, senderName: player.name, senderRole: player.roleId, kind: 'chat', text: `我这边还在等前面的玩家调查线索，先听听大家的看法。` });
                    saveRoom(room); broadcast(roomCode);
                }
                setRoomTimer(roomCode, `ai-turn-${player.id}`, () => fallbackAiTurn(roomCode, player.id), aiDelay(4000));
                return;
            }
        } else {
            // no eligible searcher (others unread): wait briefly
            const humanList = room.state.players.filter(p => p.roleId && !p.isAI);
            const humansReady = humanList.length > 0 && humanList.every(p => p.ready);
            if (!humansReady) {
                setRoomTimer(roomCode, `ai-turn-${player.id}`, () => fallbackAiTurn(roomCode, player.id), aiDelay(4000));
                return;
            }
        }
    }
    const role = pack._roles.get(player.roleId);
    // 2) say something once per phase
    if (!pm.spoke) {
        pm.spoke = 1;
        const lines = isMurderer
            ? [`我是${role?.name || ''}。目前线索还不多，我先听听大家的看法。`, `我先保留一下手里的线索，想先听听其他人的时间线。`]
            : [`我是${role?.name || ''}，我这边有些发现，先理一理再和大家说。`, `我先看看手里的线索，大家有什么想法可以先聊聊。`];
        const text = lines[crypto.randomInt(lines.length)];
        addMessage(room, { threadId: 'public', senderId: player.id, senderName: player.name, senderRole: player.roleId, kind: 'chat', text });
        pm.actions = (pm.actions || 0) + 1;
        saveRoom(room);
        broadcast(roomCode);
        setRoomTimer(roomCode, `ai-turn-${player.id}`, () => fallbackAiTurn(roomCode, player.id), aiDelay(3000));
        return;
    }
    // 3) non-murderer shares at most one clue per phase (not immediately)
    const owned = (player.clueIds || []).filter(id => room.state.clueOwners[id]?.owner === player.id);
    if (!isMurderer && (pm.shared || 0) < 1 && owned.length > 0) {
        const clueId = owned[0];
        const clue = clueDef(room, clueId);
        assignClue(room, clueId, 'public', player.id);
        pm.shared = 1;
        addMessage(room, { threadId: 'public', senderId: player.id, senderName: player.name, senderRole: player.roleId, kind: 'chat', text: `我公开一条线索：${clueId}「${clue?.title || ''}」，大家怎么看？` });
        addMessage(room, { senderId: 'system', senderName: 'DM', kind: 'system', text: `【公开线索】${player.name} 公开了线索 ${clueId}「${clue?.title || ''}」。` });
        saveRoom(room);
        broadcast(roomCode);
        setRoomTimer(roomCode, `ai-turn-${player.id}`, () => fallbackAiTurn(roomCode, player.id), aiDelay(3000));
        return;
    }
    // 4) ready
    player.ready = true;
    saveRoom(room);
    broadcast(roomCode);
    maybeAutoAdvance(roomCode, 'ai-ready');
}

function scheduleAiVotes(roomCode) {
    const room = getRoom(roomCode);
    if (!room) return;
    for (const p of room.state.players) {
        if (!p.isAI) continue;
        setRoomTimer(roomCode, `ai-vote-${p.id}`, () => aiCastVote(roomCode, p.id), 1800);
    }
}
async function aiCastVote(roomCode, playerId) {
    let room = getRoom(roomCode);
    if (!room || room.state.status !== 'playing') return;
    let phase = getPhase(room);
    if (!phase.isVote) return;
    let p = findPlayerById(room, playerId);
    if (!p || !p.isAI) return;
    if (room.state.finalVote.votes[p.id]) return;
    const pack = packs.get(room.pack_id);
    const choices = pack.roles.map(r => r.id).filter(id => id !== p.roleId);
    let target = null;
    if (llmReady() && aiMetaOf(room).llmCalls < llmRuntime.maxCallsPerRoom) {
        try {
            const roleId = p.roleId;
            const role = pack._roles.get(roleId);
            const aiCfg = pack.ai || {};
            const profile = aiCfg.roleProfiles?.[roleId] || {};
            const isMurderer = aiCfg.murdererRoleId === roleId || (Array.isArray(aiCfg.murdererRoleIds) && aiCfg.murdererRoleIds.includes(roleId));
            const msgs = db.prepare('SELECT * FROM messages WHERE room_code = ? AND thread_id = ? ORDER BY id DESC LIMIT 60').all(room.code, 'public').reverse();
            const chat = msgs.map(m => m.kind === 'chat' ? `[${m.sender_name}] ${m.text}` : `[系统] ${m.text}`).join('\n');
            const publicClues = Object.entries(room.state.clueOwners).filter(([, v]) => v.owner === 'public')
                .map(([id]) => { const c = pack._clues.get(id); return `${id}「${c?.title || ''}」`; }).join('、');
            const suspects = pack.roles.map(r => `${r.name}（id:${r.id}, ${r.realName || ''}）`).join('；');
            const sys = `你正在参加剧本杀《${pack.title}》，扮演【${role?.name}】。你的秘密与目标：${profile.secret || ''}；目标：${(profile.goals || []).join('；')}。${isMurderer ? '你是凶手，请把票投给一个不会暴露自己、最合适背锅的角色，绝不能投给自己。' : '请根据线索与讨论推理，投给你认为最可能是凶手的人。'}
嫌疑人列表：${suspects}
公开线索：${publicClues || '无'}
最近讨论：\n${chat}
只输出 JSON：{"suspect":"角色id","reason":"一句话理由"}`;
            const raw = await callLLM([{ role: 'system', content: sys }, { role: 'user', content: '请投出你的最终一票。只输出 JSON。' }], { maxTokens: 160, temperature: 0.6 });
            const parsed = parseLLMJson(raw);
            if (parsed && choices.includes(parsed.suspect)) target = parsed.suspect;
            else if (parsed && pack._roles.has(parsed.suspect) && parsed.suspect !== p.roleId) target = parsed.suspect;
            room = getRoom(roomCode);
            if (room) { aiMetaOf(room).llmCalls = (aiMetaOf(room).llmCalls || 0) + 1; saveRoom(room); }
        } catch (e) {
            logEvent(room.code, 'ai_llm_error', playerId, { stage: 'vote', error: String(e.message).slice(0, 200) });
        }
    }
    room = getRoom(roomCode);
    if (!room || room.state.status !== 'playing') return;
    phase = getPhase(room);
    if (!phase.isVote) return;
    p = findPlayerById(room, playerId);
    if (!p || p.ready === undefined) return;
    if (room.state.finalVote.votes[p.id]) return;
    if (!target) target = choices[crypto.randomInt(choices.length)];
    room.state.finalVote.votes[p.id] = target;
    logEvent(room.code, 'vote', p.id, { suspect: target, ai: true });
    saveRoom(room);
    broadcast(roomCode);
    checkFinalVoteComplete(roomCode);
}

function checkFinalVoteComplete(roomCode) {
    const room = getRoom(roomCode);
    if (!room || room.state.status !== 'playing') return;
    const phase = getPhase(room);
    if (!phase.isVote) return;
    const voters = room.state.players.filter(p => p.roleId);
    if (voters.some(p => !room.state.finalVote.votes[p.id])) return;
    finalizeGame(room, 'all-voted');
}

function finalizeGame(room, reason) {
    const pack = packs.get(room.pack_id);
    const state = room.state;
    const tally = {};
    for (const r of pack.roles) tally[r.id] = 0;
    const finalVotes = { ...state.finalVote.votes };
    for (const target of Object.values(finalVotes)) {
        if (tally[target] !== undefined) tally[target] += 1;
    }
    const specialVotes = [];
    if (state.special.safe?.done) {
        for (const step of state.special.safe.steps) {
            if (step.voteTarget && step.valid) {
                if (tally[step.voteTarget] !== undefined) tally[step.voteTarget] += 1;
                specialVotes.push({ roleId: step.roleId, suspect: step.voteTarget, valid: true });
            }
        }
    }
    const max = Math.max(...Object.values(tally));
    const top = Object.entries(tally).filter(([, v]) => v === max && max > 0).map(([k]) => k);
    const accused = top.length === 1 ? top[0] : null;
    state.result = {
        tally,
        accused,
        tie: top.length > 1 ? top : null,
        finalVotes,
        specialVotes,
        finishedBy: reason || 'vote',
        at: now(),
    };
    state.status = 'finished';
    state.finishedAt = now();
    state.finalVote.open = false;
    state.phaseIndex = pack.phases.length - 1; // reveal phase
    state.phaseStartedAt = now();
    const accusedRole = accused ? pack._roles.get(accused) : null;
    const msg = accused
        ? `【最终投票】统计完成，得票最高的是「${accusedRole.name}」，被指认为凶手。游戏结束，请查看真相与各自结局。`
        : '【最终投票】统计完成，出现平票，未指认唯一凶手。游戏结束，请查看真相与各自结局。';
    systemMessage(room, msg, 'dm');
    logEvent(room.code, 'finished', 'system', { result: state.result });
    saveRoom(room);
    broadcast(room.code);
}

// ---- Safe special flow ----
function safeConfig(room) {
    const pack = packs.get(room.pack_id);
    return pack.special?.safe || null;
}
function currentSafeStep(room) {
    const cfg = safeConfig(room);
    if (!cfg) return null;
    const safe = room.state.special.safe;
    if (!safe.triggered || safe.done) return null;
    return safe.steps[safe.stepIndex] || null;
}
function triggerSafe(room, byPlayer, password) {
    const cfg = safeConfig(room);
    if (!cfg) throw new Error('此剧本没有特殊事件事件');
    if (password !== cfg.password) throw new Error('密码错误');
    const safe = room.state.special.safe;
    if (safe.triggered) throw new Error('特殊事件已经打开过了');
    safe.triggered = true;
    safe.startedAt = now();
    safe.stepIndex = 0;
    safe.steps = cfg.steps.map((s, idx) => ({
        index: idx, roleId: s.roleId, questions: s.questions || [], vote: !!s.vote,
        answers: {}, voteTarget: null, valid: null, status: 'pending', completedAt: null,
    }));
    logEvent(room.code, 'safe_triggered', byPlayer.id, {});
    systemMessage(room, '【特殊事件】密码正确！AI 主持正在依次对相关角色进行私下询问与暗投，请等待提示。', 'dm');
    saveRoom(room);
    scheduleCurrentSafeStep(room.code);
}
function scheduleCurrentSafeStep(roomCode) {
    const room = getRoom(roomCode);
    if (!room) return;
    const step = currentSafeStep(room);
    if (!step) return;
    const pack = packs.get(room.pack_id);
    const role = pack._roles.get(step.roleId);
    const owner = room.state.players.find(p => p.roleId === step.roleId);
    if (!owner) {
        // role not occupied: mark valid based on configured AI answers
        submitSafeStep(roomCode, step.roleId, buildAiSafePayload(pack, step), true);
        return;
    }
    if (owner.isAI) {
        setRoomTimer(roomCode, 'safe-ai', () => {
            const r = getRoom(roomCode);
            if (!r) return;
            const st = currentSafeStep(r);
            if (!st) return;
            const ownerNow = r.state.players.find(pp => pp.roleId === st.roleId);
            if (!ownerNow || !ownerNow.isAI) return;
            const p = packs.get(r.pack_id);
            const payload = buildAiSafePayload(p, st);
            try { submitSafeStep(roomCode, st.roleId, payload, true); } catch (e) { console.error('AI safe step', e); }
        }, 1600);
    } else {
        // notify human target via state change
        broadcast(roomCode);
    }
    void role;
}
function buildAiSafePayload(pack, step) {
    const cfg = pack.special.safe;
    const roleId = step.roleId;
    const aiAnswers = cfg.aiAnswers?.[roleId] || {};
    const answers = {};
    for (const q of step.questions || []) {
        if (aiAnswers[q.id] !== undefined) answers[q.id] = aiAnswers[q.id];
        else if (q.type === 'role') answers[q.id] = pack.roles.find(r => r.id !== roleId)?.id || pack.roles[0].id;
        else if (q.options?.length) answers[q.id] = q.options[0].value;
    }
    let voteTarget = pack.roles.find(r => r.id !== roleId)?.id || pack.roles[0].id;
    if (answers.thief) {
        // doctor's AI answer may be role id; vote same
        voteTarget = answers.thief;
    }
    return { answers, voteTarget };
}
function computeStepValid(pack, safe, step, answers) {
    const def = pack.special.safe.steps[step.index];
    const v = def.validity;
    if (!v) return true;
    if (v.type === 'answer_equals') return answers[v.question] === v.value;
    if (v.type === 'answer_not_equals') return answers[v.question] !== v.value;
    if (v.type === 'previous_answer_not_equals') {
        const prevStep = safe.steps[v.step];
        const prevAnswers = prevStep?.answers || {};
        return prevAnswers[v.question] !== v.value;
    }
    return true;
}
function submitSafeStep(roomCode, roleId, payload, isAi) {
    const room = getRoom(roomCode);
    if (!room) throw new Error('房间不存在');
    const step = currentSafeStep(room);
    if (!step) throw new Error('当前没有待回答的私下询问');
    if (step.roleId !== roleId) throw new Error('还未轮到你回答');
    const pack = packs.get(room.pack_id);
    const answers = payload.answers || {};
    for (const q of step.questions || []) {
        if (!answers[q.id]) throw new Error('请完成所有问题');
    }
    const voteTarget = payload.voteTarget;
    if (step.vote && !voteTarget) throw new Error('请选择你要指认的凶手');
    step.answers = answers;
    step.voteTarget = voteTarget || null;
    step.valid = computeStepValid(pack, room.state.special.safe, step, answers);
    step.status = 'done';
    step.completedAt = now();
    logEvent(room.code, 'safe_step', isAi ? 'ai' : roleId, {
        roleId, answers, voteTarget: step.voteTarget, valid: step.valid,
    });
    const safe = room.state.special.safe;
    safe.stepIndex += 1;
    if (safe.stepIndex >= safe.steps.length) {
        safe.done = true;
        const cfg = pack.special.safe;
        if (cfg.revealDoc) {
            safe.revealedDoc = { id: 'SAFE_DOSSIER', title: cfg.revealDoc.title, image: cfg.revealDoc.image, area: 'special', round: 'S', number: 999 };
        }
        systemMessage(room, '【特殊事件】私下流程已全部完成。特殊事件中的档案已公开，请继续讨论并最终投票。', 'dm');
        logEvent(room.code, 'safe_done', 'system', {});
        saveRoom(room);
        broadcast(roomCode);
        return { done: true };
    }
    saveRoom(room);
    broadcast(roomCode);
    scheduleCurrentSafeStep(roomCode);
    return { done: false, nextRoleId: safe.steps[safe.stepIndex].roleId };
}

// ---------------------------------------------------------------------------
// Sanitized state for a player
// ---------------------------------------------------------------------------
function sanitizeState(room, viewer, token) {
    const pack = packs.get(room.pack_id);
    const state = room.state;
    const isHost = !!viewer.isHost;
    const phase = getPhase(room);
    const isFinished = state.status === 'finished';

    // unlocked script pages for viewer's role
    let script = null;
    if (viewer.roleId) {
        const role = pack._roles.get(viewer.roleId);
        const pages = [];
        const order = ['1', '2', '3'];
        const maxSeg = state.status === 'lobby' ? -1 : Math.min(state.phaseIndex, 2);
        for (let i = 0; i <= maxSeg; i++) {
            const seg = order[i];
            const segPages = role.segmentPages?.[seg] || [];
            segPages.forEach((url, idx) => pages.push({ segment: i + 1, url, label: `${segPages.length > 0 ? `第 ${i + 1} 幕 · 第 ${idx + 1} 页` : ''}` }));
        }
        const tasksByPhase = role.tasks || {};
        const taskPhase = ['act1', 'act2', 'act3'].includes(phase.id) ? phase.id : null;
        script = {
            roleId: role.id, name: role.name, cover: role.cover,
            pages, endingImage: isFinished ? (state.hunt?.result?.endings?.[role.id] || role.endingImage) : null,
            tasks: taskPhase ? (tasksByPhase[taskPhase] || []) : [],
        };
    }

    // clue helpers
    const clueOut = (clue) => ({
        id: clue.id, number: clue.number, round: clue.round, type: clue.type || null, area: clue.area,
        title: clue.title, image: clue.image,
    });
    const myClues = [];
    const publicClues = [];
    const ownersFull = {};
    for (const [clueId, info] of Object.entries(state.clueOwners)) {
        const c = clueDef(room, clueId);
        if (!c) continue;
        if (info.owner === viewer.id) myClues.push({ ...clueOut(c), owner: 'me' });
        if (info.owner === 'public') publicClues.push({ ...clueOut(c), owner: 'public' });
        if (isHost) ownersFull[clueId] = { ...info };
    }
    if (state.special.safe?.done && state.special.safe.revealedDoc) {
        publicClues.push(state.special.safe.revealedDoc);
    }

    // areas status
    const allowedRounds = allowedRoundsForPhase(pack, phase);
    const areas = pack.locationMode ? [] : pack.areas.map(a => {
        const ownedBy = a.ownerRole ? state.players.find(p => p.roleId === a.ownerRole) : null;
        const clueTotal = state.clues ? 0 : 0;
        const remainingRounds = {};
        for (const rnd of ['A', 'B', 'C']) {
            let total = 0, taken = 0;
            for (const c of pack.clues) {
                if (c.area !== a.id || c.round !== rnd) continue;
                total++;
                if (state.clueOwners[c.id]) taken++;
            }
            remainingRounds[rnd] = { total, taken, remaining: total - taken };
        }
        const isOwnRoom = !!(a.ownerRole && a.ownerRole === viewer.roleId);
        const open = state.status === 'playing' && !phase.isVote && !phase.isReveal && (phase.openAreas || []).includes(a.id) && !isOwnRoom;
        const nextClue = open ? areaNextClue(room, a.id, allowedRounds) : null;
        return {
            id: a.id, name: a.name, ownerRole: a.ownerRole || null,
            ownerName: ownedBy ? ownedBy.name : null,
            isOwnRoom,
            open,
            available: !!nextClue,
            remainingRounds: isHost ? remainingRounds : undefined,
            total: isHost ? Object.fromEntries(Object.entries(remainingRounds).map(([k, v]) => [k, v.total])) : undefined,
            taken: isHost ? Object.fromEntries(Object.entries(remainingRounds).map(([k, v]) => [k, v.taken])) : undefined,
        };
    });

    // messages visible to viewer
    const myThreads = Object.values(state.privateThreads || {}).filter(t => t.participants.includes(viewer.id));
    const visibleThreadIds = myThreads.map(t => t.id);
    const msgs = db.prepare('SELECT * FROM messages WHERE room_code = ? ORDER BY id DESC LIMIT 400').all(room.code)
        .filter(m => m.thread_id === 'public' || visibleThreadIds.includes(m.thread_id))
        .reverse()
        .map(m => ({
            id: m.id, ts: m.ts, threadId: m.thread_id,
            senderId: m.sender_id, senderName: m.sender_name, senderRole: m.sender_role,
            kind: m.kind, text: m.text,
        }));

    const threads = myThreads.map(t => {
        const otherId = t.participants.find(id => id !== viewer.id);
        const other = findPlayerById(room, otherId);
        return {
            id: t.id, otherId, otherName: other?.name || '?', otherRole: other?.roleId || null,
            requestedBy: t.requestedBy, accepted: !!t.accepted,
            incoming: t.requestedBy !== viewer.id && !t.accepted,
            createdAt: t.createdAt,
        };
    });

    // special safe prompt for viewer
    let safeView = null;
    const safeCfg = safeConfig(room);
    if (safeCfg) {
        const safe = state.special.safe;
        const step = currentSafeStep(room);
        const myTurn = step && step.roleId === viewer.roleId && !viewer.isAI;
        safeView = {
            available: phase.allowSafe && state.status === 'playing' && !safe.triggered && !safe.done,
            triggered: !!safe.triggered,
            done: !!safe.done,
            currentStepRoleId: step?.roleId || null,
            currentStepRoleName: step ? pack._roles.get(step.roleId)?.name : null,
            myTurn: !!myTurn,
            questions: myTurn ? (step.questions || []).map(q => ({ id: q.id, type: q.type, text: q.text, options: q.options || null })) : [],
            voteRequired: myTurn ? !!step.vote : false,
            roles: myTurn ? pack.roles.map(r => ({ id: r.id, name: r.name })) : undefined,
            revealedDoc: safe.done ? safe.revealedDoc : null,
        };
        if (isHost) {
            safeView.hostDetail = {
                steps: safe.steps.map(s => ({
                    index: s.index, roleId: s.roleId, roleName: pack._roles.get(s.roleId)?.name,
                    status: s.status, answers: s.answers, voteTarget: s.voteTarget, valid: s.valid,
                })),
                stepIndex: safe.stepIndex,
            };
        }
    }

    const orderIds = speakingOrderFor(room);
    const speakingOrder = orderIds.map((rid, idx) => {
        const r = pack._roles.get(rid);
        const owner = state.players.find(p => p.roleId === rid);
        return {
            index: idx, roleId: rid, roleName: r?.name || rid,
            playerName: owner?.name || '（空缺）', isAI: !!owner?.isAI,
            isCurrent: idx === ((state.speakerIndex || 0) % Math.max(1, orderIds.length)),
        };
    });
    const currentSpeaker = speakingOrder.find(x => x.isCurrent) || null;
    const speaking = speakingOrder.length ? {
        order: speakingOrder,
        currentIndex: (state.speakerIndex || 0) % speakingOrder.length,
        current: currentSpeaker,
        canNext: isHost || (!!viewer.roleId && currentSpeaker?.roleId === viewer.roleId),
    } : null;
    const csNow = (state.status === 'playing' && !phase.isVote && !phase.isReveal) ? currentSearch(room) : null;
    const searchInfo = {
        order: speakingOrder.map(o => {
            const pl = state.players.find(x => x.roleId === o.roleId);
            return {
                ...o,
                readDone: !!pl?.readDone,
                eligible: !!(pl && pl.readDone && (pl.ap || 0) > 0),
                isCurrent: !!(csNow && csNow.roleId === o.roleId),
            };
        }),
        currentRoleId: csNow?.roleId || null,
        currentRoleName: csNow ? (pack._roles.get(csNow.roleId)?.name || csNow.roleId) : null,
        currentPlayerName: csNow?.player?.name || null,
        canSearch: !!(csNow && csNow.player.id === viewer.id && viewer.readDone && (viewer.ap || 0) > 0),
        canPass: !!(csNow && (isHost || csNow.player.id === viewer.id)),
        allIdle: !csNow,
    };

    const readingMode = !!(pack.readingMode || (pack.materials && pack.materials.length));
    let materialsView = [];
    let materialsProgress = null;
    if (readingMode) {
        const readSet = new Set(viewer.readDocs || []);
        if (viewer.roleId) {
            const role = pack._roles.get(viewer.roleId);
            const reqMap = role?.requiredDocs || {};
            const idxOf = new Map(pack.phases.map((ph, i) => [ph.id, i]));
            for (const ph of pack.phases) {
                if (idxOf.get(ph.id) > state.phaseIndex) continue;
                const ids = reqMap[ph.id] || [];
                for (const docId of ids) {
                    const m = pack._materials?.get(docId);
                    if (!m) continue;
                    materialsView.push({
                        id: m.id, title: m.title, image: m.image,
                        phaseId: ph.id, phaseName: ph.name,
                        isCurrent: ph.id === phase.id, read: readSet.has(m.id),
                    });
                }
            }
            const curIds = reqMap[phase.id] || [];
            const curDocs = curIds.map(id => pack._materials?.get(id)).filter(Boolean);
            const unread = curDocs.filter(m => !readSet.has(m.id));
            materialsProgress = {
                total: curDocs.length,
                read: curDocs.length - unread.length,
                unread: unread.map(m => ({ id: m.id, title: m.title })),
            };
        } else if (isHost) {
            for (const m of pack.materials || []) {
                materialsView.push({ id: m.id, title: m.title, image: m.image, phaseId: null, phaseName: '全部资料（房主视图）', isCurrent: false, read: false });
            }
        }
    }

    let timerView = null;
    if (state.timer) {
        const t = state.timer;
        const remain = t.running ? Math.max(0, (t.endsAt || 0) - now()) : Math.max(0, t.remainingMs || 0);
        timerView = {
            running: !!t.running, paused: !!t.paused,
            durationSeconds: t.durationSeconds || 0, endsAt: t.endsAt || null,
            remainingMs: remain, expired: remain <= 0, serverNow: now(),
        };
    }
    const myFlagged = Array.isArray(viewer.flaggedIds) ? [...viewer.flaggedIds] : [];
    const myHints = (state.hints || []).filter(h => h.playerId === viewer.id);
    const board = state.board || { timeline: [], relations: [], notes: [] };
    const report = isFinished ? buildReport(room) : null;

    const players = state.players.map(p => ({
        id: p.id, name: p.name, roleId: p.roleId || null,
        roleName: p.roleId ? pack._roles.get(p.roleId)?.name : null,
        isHost: !!p.isHost, isAI: !!p.isAI, ready: !!p.ready,
        online: p.isAI ? true : isOnline(room.code, p.id),
        ap: (isHost || p.id === viewer.id) ? p.ap : undefined,
        clueCount: isHost ? (p.clueIds?.length || 0) : undefined,
    }));

    // ---- 地点推理模式视图 ----
    let locationView = null;
    if (pack.locationMode) {
        const stats = locationPhaseStats(room, phase);
        const solvedIds = Object.keys(state.locations || {});
        const hist = Array.isArray(state.locationHistory) && state.locationHistory.length
            ? state.locationHistory
            : [...solvedIds].sort((a, b) => (state.locations[a]?.at || 0) - (state.locations[b]?.at || 0));
        const solvedList = hist.filter(id => state.locations?.[id]).map(id => {
            const rec = state.locations[id];
            const loc = pack._locations?.get(id);
            const clues = (loc?.clueIds || loc?.clues || []).map(cid => clueDef(room, cid)).filter(Boolean);
            return {
                id, name: rec.name || loc?.name || id, scene: rec.scene || loc?.scene || null,
                at: rec.at, by: rec.by, phaseId: rec.phaseId || null,
                clues: clues.map(c => ({ id: c.id, title: c.title, type: c.type || c.round || '线索' })),
                hasScripts: !!(loc?.scripts && viewer.roleId && (loc.scripts[viewer.roleId] || []).length),
            };
        });
        const sceneScripts = [];
        if (viewer.roleId) {
            for (const item of solvedList) {
                const loc = pack._locations?.get(item.id);
                const imgs = loc?.scripts?.[viewer.roleId];
                if (Array.isArray(imgs) && imgs.length) {
                    sceneScripts.push({
                        locationId: item.id, title: `${item.name} · 你的场景剧本`,
                        images: imgs, solvedAt: item.at,
                        read: (viewer.readScenes || []).includes(item.id),
                    });
                }
            }
        }
        locationView = {
            score: Number(state.deductionScore) || 0,
            solvedCount: solvedIds.length,
            totalLocations: (pack.locations || []).length,
            phaseSolved: stats.solvedInPhase.length,
            phaseTotal: stats.ids.length,
            phaseComplete: stats.complete,
            requireSolvedCount: stats.requireCount,
            requireLocationCount: stats.requireIds.length,
            solved: solvedList,
            sceneScripts,
            canPropose: state.status === 'playing' && !phase.isVote && !phase.isReveal && !!viewer.roleId,
            myPending: (state.locationGuesses || [])
                .filter(g => g.playerId === viewer.id && g.status === 'pending')
                .map(g => ({ id: g.id, text: g.text, at: g.at })),
            recentGuesses: (state.locationGuesses || []).slice(-12).map(g => ({
                id: g.id, playerName: g.playerName, text: g.text, status: g.status, at: g.at,
            })),
        };
        if (isHost) {
            locationView.all = (pack.locations || []).map(l => ({
                id: l.id, name: l.name, scene: l.scene || null,
                phaseId: l.phaseId || null,
                aliases: l.aliases || [], requires: l.requires || [],
                clueIds: l.clueIds || l.clues || [],
                hasScripts: !!l.scripts && Object.values(l.scripts).some(x => Array.isArray(x) && x.length),
                solved: !!state.locations?.[l.id],
                solvedAt: state.locations?.[l.id]?.at || null,
            }));
            locationView.pending = (state.locationGuesses || []).filter(g => g.status === 'pending');
            locationView.scoreLog = (state.scoreLog || []).slice(-80);
            locationView.phaseIds = stats.ids;
        }
    }

    // ---- 最终猎杀视图 ----
    let huntView = null;
    if (pack.huntMode) {
        const h = state.hunt || {};
        const result = h.result || null;
        huntView = {
            enabled: true,
            dealt: !!h.dealt,
            open: !!h.open && !result,
            myPick: h.picks?.[viewer.id] || null,
            pickedCount: Object.keys(h.picks || {}).length,
            totalVoters: state.players.filter(p => p.roleId).length,
            cardCount: Object.keys(state.clueOwners).filter(cid => state.clueOwners[cid].owner === viewer.id).length,
            targets: pack.roles.filter(r => r.id !== viewer.roleId).map(r => ({ id: r.id, name: r.name })),
            result: result ? {
                deaths: result.deaths,
                deathNames: result.deaths.map(id => pack._roles.get(id)?.name || id),
                myEnding: result.endings?.[viewer.roleId] || null,
                mySuccess: !!result.success?.[viewer.roleId],
                picks: isHost ? result.picks : undefined,
                allEndings: isHost ? pack.roles.map(r => ({ roleId: r.id, name: r.name, ending: result.endings?.[r.id] || null, success: !!result.success?.[r.id] })) : undefined,
            } : null,
        };
    }

    const out = {
        code: room.code,
        pack: publicPackMeta(pack),
        status: state.status,
        aiDm: !!state.aiDm,
        llm: { ready: llmReady(), model: llmReady() ? llmRuntime.model : null, hasApiKey: !!llmRuntime.apiKey, baseUrl: llmRuntime.baseUrl },
        llmCalls: state.aiMeta?.llmCalls || 0,
        phaseIndex: state.phaseIndex,
        phase: {
            index: state.phaseIndex, id: phase.id, name: phase.name, shortName: phase.shortName,
            instructions: phase.instructions || '',
            isVote: !!phase.isVote, isReveal: !!phase.isReveal, isHunt: !!phase.isHunt,
            privateChat: !!phase.privateChat, allowSafe: !!phase.allowSafe,
            locationMode: !!phase.locationMode,
            allowedRounds: phase.allowedRounds || [], openAreas: phase.openAreas || [],
        },
        you: {
            id: viewer.id, name: viewer.name, isHost, isAI: false,
            roleId: viewer.roleId || null,
            roleName: viewer.roleId ? pack._roles.get(viewer.roleId)?.name : null,
            ready: !!viewer.ready, readDone: !!viewer.readDone, ap: viewer.ap || 0,
            readDocs: Array.isArray(viewer.readDocs) ? [...viewer.readDocs] : [],
            readScenes: Array.isArray(viewer.readScenes) ? [...viewer.readScenes] : [],
            clueIds: viewer.clueIds || [],
        },
        players,
        locationMode: !!pack.locationMode,
        location: locationView,
        hunt: huntView,
        script,
        myNote: (state.notes && state.notes[viewer.id]) || '',
        myFlagged,
        myHints,
        board,
        timer: timerView,
        serverNow: now(),
        report,
        speaking,
        search: searchInfo,
        areas,
        myClues,
        publicClues,
        myThreads: threads,
        messages: msgs,
        safe: safeView,
        privateChatAllowed: state.status === 'playing' && !!phase.privateChat,
        vote: {
            open: !!(phase.isVote && state.status === 'playing'),
            voted: !!state.finalVote?.votes?.[viewer.id],
            totalVoters: state.players.filter(p => p.roleId).length,
            votedCount: Object.keys(state.finalVote?.votes || {}).length,
            result: isFinished || state.result ? {
                tally: state.result?.tally,
                accused: state.result?.accused,
                tie: state.result?.tie,
                accusedRoleName: state.result?.accused ? pack._roles.get(state.result.accused)?.name : null,
                details: isHost ? state.result : undefined,
            } : null,
        },
        readingMode,
        materials: materialsView,
        materialsProgress,
        publicDocs: pack.docs?.public || [],
        voice: { participants: voiceList(room), joined: !!voiceRooms.get(room.code)?.has(viewer.id) },
        truthDocs: (isFinished || isHost) ? (pack.docs?.truth || []) : [],
        allEndings: isFinished && isHost ? pack.roles.map(r => ({ roleId: r.id, name: r.name, image: r.endingImage })) : undefined,
        readyCount: state.players.filter(p => p.roleId && p.ready).length,
        playerCount: state.players.filter(p => p.roleId).length,
        hostData: isHost ? {
            clueOwners: ownersFull,
            areaStacks: pack.locationMode ? [] : pack.areas.map(a => ({
                id: a.id, name: a.name,
                clues: pack.clues.filter(c => c.area === a.id).sort((x, y) => x.number - y.number)
                    .map(c => ({ id: c.id, round: c.round, title: c.title, owner: state.clueOwners[c.id]?.owner || null })),
            })),
            allClues: pack.clues.map(c => ({ id: c.id, round: c.round, area: c.area, title: c.title })),
            finalVoteDetails: state.result?.details || null,
            allHints: (state.hints || []).map(h => ({ ...h })),
            events: db.prepare('SELECT id,type,actor,data_json,ts FROM events WHERE room_code = ? ORDER BY id DESC LIMIT 300').all(room.code)
                .reverse().map(e => ({ id: e.id, type: e.type, actor: e.actor, data: JSON.parse(e.data_json || '{}'), ts: e.ts })),
        } : undefined,
    };
    return out;
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------
function handleAction(room, player, body) {
    const pack = packs.get(room.pack_id);
    const state = room.state;
    const type = body.type;
    const phase = getPhase(room);

    const needHost = () => { if (!player.isHost) throw new Error('只有房主可以执行此操作'); };
    const needLobby = () => { if (state.status !== 'lobby') throw new Error('游戏已经开始'); };

    switch (type) {
        case 'hostSeatAI': {
            needHost();
            const target = findPlayerById(room, body.playerId);
            if (!target) throw new Error('找不到该玩家');
            if (target.isHost) throw new Error('房主不能转为 AI');
            if (target.isAI) throw new Error('该玩家已是 AI');
            const role = target.roleId ? pack._roles.get(target.roleId) : null;
            target.isAI = true;
            target.token = null;
            target.name = `AI·${role?.name || '玩家'}`;
            if (target.roleId) {
                target.readDone = true;
                const reqIds = role?.requiredDocs?.[phase.id] || [];
                target.readDocs = Array.from(new Set([...(target.readDocs || []), ...reqIds]));
            }
            logEvent(room.code, 'host_seat_ai', player.id, { targetId: target.id, roleId: target.roleId });
            saveRoom(room);
            if (state.status === 'playing') {
                try { scheduleAiSeats(room.code); } catch { /* ignore */ }
                try { scheduleSearchTurnAi(room.code); } catch { /* ignore */ }
                if (phase.isVote) { try { scheduleAiVotes(room.code); } catch { /* ignore */ } }
                if (phase.allowSafe && state.special?.safe?.triggered && !state.special.safe.done) { try { scheduleCurrentSafeStep(room.code); } catch { /* ignore */ } }
            }
            return { ok: true };
        }
        case 'hostClaimRole': {
            needHost();
            const roleId = body.roleId;
            const role = pack._roles.get(roleId);
            if (!role) throw new Error('无效角色');
            if (player.roleId) throw new Error('房主已有角色，无法再补位；请先放弃当前角色（大厅可选空角色）');
            const seat = state.players.find(p => p.roleId === roleId && p.id !== player.id);
            if (seat) {
                if (!seat.isAI) throw new Error('该角色由真人玩家占用，无法补位');
                player.roleId = seat.roleId;
                player.ap = seat.ap || 0;
                player.clueIds = [...(seat.clueIds || [])];
                player.readDocs = [...(seat.readDocs || [])];
                player.readDone = !!seat.readDone;
                player.ready = !!seat.ready;
                player.flaggedIds = [...(seat.flaggedIds || [])];
                for (const info of Object.values(state.clueOwners || {})) {
                    if (info.owner === seat.id) info.owner = player.id;
                }
                state.players = state.players.filter(p => p.id !== seat.id);
                logEvent(room.code, 'host_claim_role', player.id, { roleId, replacedAI: seat.id });
                saveRoom(room);
                return { ok: true };
            } else {
                player.roleId = roleId;
                player.readDone = state.status === 'lobby' ? false : true;
                if (!Array.isArray(player.readDocs)) player.readDocs = [];
                const reqIds = role?.requiredDocs?.[phase.id] || [];
                player.readDocs = Array.from(new Set([...player.readDocs, ...reqIds]));
                logEvent(room.code, 'host_claim_role', player.id, { roleId });
                saveRoom(room);
                return { ok: true };
            }
        }
        case 'toggleFlag': {
            if (state.status === 'lobby') throw new Error('游戏尚未开始');
            const itemId = String(body.itemId || '');
            let visible = false;
            if (pack._clues?.has(itemId)) {
                const info = state.clueOwners?.[itemId];
                visible = !!(info && (info.owner === player.id || info.owner === 'public'));
            } else if (pack._materials?.has(itemId)) {
                if (player.isHost && !player.roleId) visible = true;
                else {
                    const role = player.roleId ? pack._roles.get(player.roleId) : null;
                    const req = role?.requiredDocs || {};
                    const ids = new Set();
                    pack.phases.forEach((ph, idx) => { if (idx <= state.phaseIndex) for (const id of (req[ph.id] || [])) ids.add(id); });
                    visible = ids.has(itemId);
                }
            }
            if (!visible) throw new Error('当前不可标记该条目');
            if (!Array.isArray(player.flaggedIds)) player.flaggedIds = [];
            const i = player.flaggedIds.indexOf(itemId);
            let flagged;
            if (i >= 0) { player.flaggedIds.splice(i, 1); flagged = false; }
            else { player.flaggedIds.push(itemId); flagged = true; }
            logEvent(room.code, 'toggle_flag', player.id, { itemId, flagged });
            saveRoom(room);
            return { ok: true, flagged, silent: true };
        }
        case 'boardAdd': {
            if (state.status === 'lobby') throw new Error('游戏尚未开始');
            if (!state.board) state.board = { timeline: [], relations: [], notes: [] };
            const kind = String(body.kind || '');
            if (!['timeline', 'relations', 'notes'].includes(kind)) throw new Error('无效白板类型');
            const data = body.data || {};
            const item = { id: newId(), authorId: player.id, authorName: player.name, createdAt: now() };
            if (kind === 'timeline') {
                const time = String(data.time || '').trim().slice(0, 40);
                const title = String(data.title || '').trim().slice(0, 120);
                const text = String(data.text || '').trim().slice(0, 1000);
                if (!time && !title && !text) throw new Error('时间线内容不能为空');
                Object.assign(item, { time, title, text });
            } else if (kind === 'relations') {
                const fromRole = String(data.fromRole || '');
                const toRole = String(data.toRole || '');
                const label = String(data.label || '').trim().slice(0, 120);
                if (!pack._roles.has(fromRole) || !pack._roles.has(toRole)) throw new Error('无效角色');
                if (fromRole === toRole) throw new Error('关系两端不能是同一角色');
                if (!label) throw new Error('请填写关系说明');
                Object.assign(item, { fromRole, toRole, label });
            } else {
                const text = String(data.text || '').trim().slice(0, 1500);
                if (!text) throw new Error('便签内容不能为空');
                const refId = String(data.refId || '').trim().slice(0, 80) || null;
                Object.assign(item, { text, refId });
            }
            state.board[kind].push(item);
            logEvent(room.code, 'board_add', player.id, { kind, id: item.id });
            saveRoom(room);
            return { ok: true, item };
        }
        case 'boardDelete': {
            if (state.status === 'lobby') throw new Error('游戏尚未开始');
            if (!state.board) state.board = { timeline: [], relations: [], notes: [] };
            const kind = String(body.kind || '');
            if (!['timeline', 'relations', 'notes'].includes(kind)) throw new Error('无效白板类型');
            const list = state.board[kind] || [];
            const idx = list.findIndex(x => x.id === body.id);
            if (idx < 0) throw new Error('条目不存在');
            if (list[idx].authorId !== player.id && !player.isHost) throw new Error('只能删除自己创建或房主删除');
            list.splice(idx, 1);
            logEvent(room.code, 'board_delete', player.id, { kind, id: body.id });
            saveRoom(room);
            return { ok: true };
        }
        case 'setTaskDone': {
            if (state.status !== 'finished') throw new Error('游戏结束后才能在复盘中判定任务');
            let target = player;
            if (body.playerId && body.playerId !== player.id) {
                if (!player.isHost) throw new Error('只有房主可以修改其他玩家的任务判定');
                target = findPlayerById(room, body.playerId);
            }
            if (!target || !target.roleId) throw new Error('目标玩家没有角色');
            const role = pack._roles.get(target.roleId);
            const tasks = roleTaskList(role);
            const idx = Number(body.taskIndex);
            if (!Number.isInteger(idx) || idx < 0 || idx >= tasks.length) throw new Error('无效任务序号');
            if (!state.taskDone) state.taskDone = {};
            if (!state.taskDone[target.id]) state.taskDone[target.id] = {};
            state.taskDone[target.id][idx] = !!body.done;
            logEvent(room.code, 'task_done', player.id, { targetId: target.id, index: idx, done: !!body.done });
            saveRoom(room);
            return { ok: true };
        }
        case 'timerSet': {
            needHost();
            if (state.status !== 'playing') throw new Error('当前不能设置计时器');
            const sec = Math.max(0, Number(body.seconds) || 0);
            if (sec <= 0) { state.timer = null; }
            else state.timer = { durationSeconds: sec, endsAt: now() + sec * 1000, remainingMs: sec * 1000, running: true, paused: false };
            logEvent(room.code, 'timer_set', player.id, { seconds: sec });
            saveRoom(room);
            return { ok: true };
        }
        case 'timerPause': {
            needHost();
            if (!state.timer) throw new Error('当前没有计时器');
            if (state.timer.running) {
                state.timer.remainingMs = Math.max(0, (state.timer.endsAt || 0) - now());
                state.timer.endsAt = null;
                state.timer.running = false;
                state.timer.paused = true;
                logEvent(room.code, 'timer_pause', player.id, {});
                saveRoom(room);
            }
            return { ok: true };
        }
        case 'timerResume': {
            needHost();
            if (!state.timer) throw new Error('当前没有计时器');
            if (!state.timer.running) {
                state.timer.endsAt = now() + Math.max(0, state.timer.remainingMs || 0);
                state.timer.running = true;
                state.timer.paused = false;
                logEvent(room.code, 'timer_resume', player.id, {});
                saveRoom(room);
            }
            return { ok: true };
        }
        case 'timerExtend': {
            needHost();
            if (!state.timer) throw new Error('当前没有计时器');
            const sec = Math.max(1, Number(body.seconds) || 0);
            if (state.timer.running) {
                state.timer.endsAt = (state.timer.endsAt || now()) + sec * 1000;
                state.timer.remainingMs = Math.max(0, state.timer.endsAt - now());
            } else {
                state.timer.remainingMs = Math.max(0, (state.timer.remainingMs || 0) + sec * 1000);
            }
            state.timer.durationSeconds = (state.timer.durationSeconds || 0) + sec;
            logEvent(room.code, 'timer_extend', player.id, { seconds: sec });
            saveRoom(room);
            return { ok: true };
        }
        case 'timerClear': {
            needHost();
            state.timer = null;
            logEvent(room.code, 'timer_clear', player.id, {});
            saveRoom(room);
            return { ok: true };
        }
        case 'selectRole': {
            needLobby();
            const roleId = body.roleId || null;
            if (roleId) {
                if (!pack._roles.has(roleId)) throw new Error('无效角色');
                const taken = state.players.find(p => p.roleId === roleId && p.id !== player.id);
                if (taken) throw new Error('该角色已被选择');
            }
            player.roleId = roleId;
            logEvent(room.code, 'select_role', player.id, { roleId });
            saveRoom(room);
            return { ok: true };
        }
        case 'toggleAiSeat': {
            needHost(); needLobby();
            const roleId = body.roleId;
            const role = pack._roles.get(roleId);
            if (!role) throw new Error('无效角色');
            const existing = state.players.find(p => p.roleId === roleId);
            if (existing) {
                if (existing.isAI) {
                    state.players = state.players.filter(p => p.id !== existing.id);
                    logEvent(room.code, 'remove_ai', player.id, { roleId });
                } else {
                    throw new Error('该角色已由真人玩家选择');
                }
            } else {
                state.players.push({
                    id: `ai-${roleId}`, name: `AI·${role.name}`, token: null,
                    isHost: false, isAI: true, roleId,
                    ready: false, ap: 0, clueIds: [], joinedAt: now(),
                });
                logEvent(room.code, 'add_ai', player.id, { roleId });
            }
            saveRoom(room);
            return { ok: true };
        }
        case 'startGame': {
            needHost(); needLobby();
            const missing = pack.roles.filter(r => !state.players.some(p => p.roleId === r.id));
            if (missing.length > 0 && body.fillAI) {
                for (const role of missing) {
                    state.players.push({
                        id: `ai-${role.id}`, name: `AI·${role.name}`, token: null,
                        isHost: false, isAI: true, roleId: role.id,
                        ready: false, ap: 0, clueIds: [], joinedAt: now(),
                    });
                }
            }
            const stillMissing = pack.roles.filter(r => !state.players.some(p => p.roleId === r.id));
            if (stillMissing.length > 0) throw new Error(`还有角色未分配：${stillMissing.map(r => r.name).join('、')}`);
            const activePlayers = state.players.filter(p => p.roleId);
            if (activePlayers.length < pack.roleCount) throw new Error('玩家数量不足');
            state.status = 'playing';
            state.clueOwners = {};
            state.finalVote = { open: false, votes: {}, startedAt: null };
            state.special.safe = { triggered: false, done: false, startedAt: null, stepIndex: 0, steps: [], revealedDoc: null };
            state.speakerIndex = 0;
            state.searchIndex = 0;
            state.phaseOrder = [];
            state.locations = {};
            state.deductionScore = 0;
            state.scoreLog = [];
            state.locationGuesses = [];
            state.locationHistory = [];
            state.hunt = { dealt: false, open: false, picks: {}, result: null, dealtAt: null };
            state.notes = {};
            state.timer = null;
            state.board = { timeline: [], relations: [], notes: [] };
            state.taskDone = {};
            state.hints = [];
            for (const p of state.players) { p.readDocs = []; p.readScenes = []; p.flaggedIds = []; }
            logEvent(room.code, 'start_game', player.id, { players: activePlayers.map(p => ({ name: p.name, roleId: p.roleId, isAI: p.isAI })) });
            applyPhase(room, 0, 'start');
            if (pack.ai?.opening) systemMessage(room, pack.ai.opening, 'dm');
            saveRoom(room);
            return { ok: true };
        }
        case 'nextPhase': {
            needHost();
            if (state.status === 'lobby') throw new Error('游戏尚未开始');
            if (state.status === 'finished') throw new Error('游戏已经结束');
            if (phase.isVote) {
                // force finish if host wants
                finalizeGame(room, 'host');
                return { ok: true };
            }
            let next = state.phaseIndex + 1;
            if (next >= pack.phases.length) throw new Error('已经是最后一个阶段');
            applyPhase(room, next, `host:${player.id}`);
            return { ok: true };
        }
        case 'readyPhase': {
            if (state.status !== 'playing') throw new Error('当前无法准备');
            if (phase.isVote || phase.isReveal) throw new Error('当前阶段不需要准备');
            if (body.ready !== false && phase.locationMode && player.roleId && !locationPhaseComplete(room, phase)) {
                const stats = locationPhaseStats(room, phase);
                const need = stats.requireIds.length ? `${stats.requireIds.length} 个关键地点` : `${stats.requireCount} 个地点`;
                throw new Error(`本幕还需完成${need}的调查（当前 ${stats.solvedInPhase.length}/${stats.ids.length}），请继续在「调查」页推理地点`);
            }
            if (body.ready !== false && player.roleId && !player.readDone) throw new Error('请先点击「已读完剧本」，再申请进入下一阶段');
            if (body.ready !== false && player.roleId && pack.requireDocsRead) {
                const role = pack._roles.get(player.roleId);
                const reqIds = role?.requiredDocs?.[phase.id] || [];
                const readSet = new Set(player.readDocs || []);
                const unread = reqIds.filter(id => !readSet.has(id))
                    .map(id => pack._materials?.get(id)?.title || id);
                if (unread.length) {
                    throw new Error(`本幕还有 ${unread.length} 份必读文件未标记已读：${unread.slice(0, 4).join('、')}${unread.length > 4 ? ' 等' : ''}`);
                }
            }
            player.ready = body.ready === false ? false : true;
            logEvent(room.code, 'ready', player.id, { ready: player.ready });
            saveRoom(room);
            maybeAutoAdvance(room.code, 'player-ready');
            return { ok: true };
        }
        case 'markDocRead': {
            if (state.status !== 'playing') throw new Error('游戏尚未开始');
            if (!player.roleId) throw new Error('主持旁观席没有必读文件');
            const docId = String(body.docId || '');
            const role = pack._roles.get(player.roleId);
            const reqByPhase = role?.requiredDocs || {};
            const allowed = new Set();
            pack.phases.forEach((ph, idx) => {
                if (idx <= state.phaseIndex) for (const id of (reqByPhase[ph.id] || [])) allowed.add(id);
            });
            if (!allowed.has(docId)) throw new Error('这不是你当前可见的必读文件');
            if (!Array.isArray(player.readDocs)) player.readDocs = [];
            if (!player.readDocs.includes(docId)) {
                player.readDocs.push(docId);
                logEvent(room.code, 'doc_read', player.id, { docId });
            }
            saveRoom(room);
            return { ok: true };
        }
        case 'markScriptRead': {
            if (state.status !== 'playing') throw new Error('游戏尚未开始');
            if (phase.isVote || phase.isReveal) throw new Error('当前阶段无需读本');
            if (!player.roleId) throw new Error('主持旁观席无需读本');
            player.readDone = true;
            logEvent(room.code, 'script_read_done', player.id, { phaseIndex: room.state.phaseIndex });
            saveRoom(room);
            scheduleSearchTurnAi(room.code);
            return { ok: true };
        }
        case 'investigate': {
            if (player.isAI) throw new Error('AI 玩家自动行动');
            if (!player.roleId) throw new Error('主持人旁观席不能调查线索');
            if (!player.readDone) throw new Error('请先在「剧本」页点击「已读完剧本」，再开放线索调查');
            const cs = currentSearch(room);
            if (!cs) throw new Error('本轮暂无可调查的玩家：请等待其他玩家读完剧本或确认已用完 AP');
            if (cs.player.id !== player.id) {
                const rn = pack._roles.get(cs.roleId)?.name || cs.roleId;
                throw new Error(`线索调查按本轮顺序进行，现在轮到「${rn}」（${cs.player.name}）调查，请稍候`);
            }
            const turnIdx = cs.idx;
            const { clue, area } = doInvestigate(room, player, body.areaId);
            advanceSearchIndex(room, turnIdx);
            saveRoom(room);
            broadcast(room.code);
            scheduleSearchTurnAi(room.code);
            return { ok: true, clue: { id: clue.id, title: clue.title, image: clue.image, round: clue.round, area: area.id } };
        }
        case 'passSearch': {
            if (state.status !== 'playing') throw new Error('当前无法跳过调查');
            const cs = currentSearch(room);
            if (!cs) throw new Error('当前没有可跳过的调查顺位');
            if (!player.isHost && cs.player.id !== player.id) throw new Error('只有房主或当前调查人可以跳过本次调查');
            const rn = pack._roles.get(cs.roleId)?.name || cs.roleId;
            advanceSearchIndex(room, cs.idx);
            addMessage(room, { senderId: 'system', senderName: 'DM', kind: 'system', text: `【调查顺序】${rn} 跳过本次调查，轮到下一位。` });
            logEvent(room.code, 'pass_search', player.id, { roleId: cs.roleId });
            saveRoom(room);
            scheduleSearchTurnAi(room.code);
            return { ok: true };
        }
        case 'markSceneRead': {
            if (state.status === 'lobby') throw new Error('游戏尚未开始');
            if (!player.roleId) throw new Error('主持旁观席无需阅读场景剧本');
            const locId = String(body.locationId || '');
            if (!state.locations?.[locId]) throw new Error('该地点的场景剧本尚未解锁');
            if (!Array.isArray(player.readScenes)) player.readScenes = [];
            if (!player.readScenes.includes(locId)) {
                player.readScenes.push(locId);
                logEvent(room.code, 'scene_read', player.id, { locationId: locId });
            }
            saveRoom(room);
            return { ok: true };
        }
        case 'submitLocation': {
            if (state.status !== 'playing') throw new Error('游戏尚未开始');
            if (phase.isVote || phase.isReveal) throw new Error('当前阶段无法调查地点');
            if (!phase.locationMode) throw new Error('当前阶段不是地点调查阶段');
            if (!player.roleId) throw new Error('主持/旁观席不参与地点推理');
            const text = String(body.text || '').trim().slice(0, 60);
            if (!text) throw new Error('请填写你们要调查的地点');
            const loc = matchLocationByText(room, phase, text);
            if (!loc) {
                state.locationGuesses = Array.isArray(state.locationGuesses) ? state.locationGuesses : [];
                const guess = {
                    id: newId(), playerId: player.id, playerName: player.name, text,
                    at: now(), status: 'pending', phaseId: phase.id,
                };
                state.locationGuesses.push(guess);
                addMessage(room, {
                    senderId: 'system', senderName: 'DM', kind: 'system',
                    text: `【调查提议】${player.name} 提出前往「${text}」。没有直接匹配到已知地点，等待法官确认。`,
                });
                logEvent(room.code, 'location_guess', player.id, { text, matched: null });
                saveRoom(room);
                return { ok: true, pending: true, guessId: guess.id };
            }
            const missing = locationMissingPrereqs(room, loc);
            if (missing.length) {
                const names = missing.map(id => pack._locations?.get(id)?.name || id).join('、');
                addMessage(room, {
                    senderId: 'system', senderName: 'DM', kind: 'system',
                    text: `【调查提议】${player.name} 提出前往「${text}」。以目前的线索还无法确定这个地点，请先调查「${names}」并梳理相关线索。`,
                });
                saveRoom(room);
                return { ok: true, blocked: true };
            }
            const rec = solveLocation(room, loc, player, 'player');
            saveRoom(room);
            return { ok: true, location: rec };
        }
        case 'hostSolveLocation': {
            needHost();
            if (state.status === 'lobby') throw new Error('游戏尚未开始');
            const locId = String(body.locationId || '');
            const loc = pack._locations?.get(locId);
            if (!loc) throw new Error('无效的调查地点');
            const rec = solveLocation(room, loc, player, 'host');
            const pending = (state.locationGuesses || []).find(g => g.status === 'pending' && normalizeLocText(g.text) && normalizeLocText(g.text) === normalizeLocText(loc.name));
            if (pending) pending.status = 'correct';
            saveRoom(room);
            return { ok: true, location: rec };
        }
        case 'judgeGuess': {
            needHost();
            if (state.status !== 'playing') throw new Error('游戏尚未开始');
            const guessId = String(body.guessId || '');
            const guess = (state.locationGuesses || []).find(g => g.id === guessId);
            if (!guess) throw new Error('找不到这条调查提议');
            if (guess.status !== 'pending') throw new Error('这条提议已经处理过了');
            if (body.correct) {
                const loc = body.locationId ? pack._locations?.get(body.locationId) : matchLocationByText(room, phase, guess.text);
                if (!loc) throw new Error('请选择要解锁的调查地点');
                guess.status = 'correct';
                guess.matchedLocationId = loc.id;
                const rec = solveLocation(room, loc, findPlayerById(room, guess.playerId), 'judge');
                saveRoom(room);
                return { ok: true, location: rec };
            }
            guess.status = 'wrong';
            state.deductionScore = (Number(state.deductionScore) || 0) - 1;
            state.scoreLog = Array.isArray(state.scoreLog) ? state.scoreLog : [];
            state.scoreLog.push({
                id: newId(), delta: -1, type: 'wrong', reason: `无效调查：${guess.text}`,
                by: guess.playerId, byName: guess.playerName, at: now(),
            });
            addMessage(room, {
                senderId: 'system', senderName: 'DM', kind: 'system',
                text: `【调查失败】法官判定「${guess.text}」不是当前线索能支持的有效调查对象，团队调查得分 -1。`,
            });
            logEvent(room.code, 'judge_guess', player.id, { guessId, correct: false, text: guess.text });
            saveRoom(room);
            return { ok: true };
        }
        case 'adjustDeductionScore': {
            needHost();
            const delta = Math.max(-50, Math.min(50, Number(body.delta) || 0));
            if (!delta) throw new Error('请填写要调整的分数');
            state.deductionScore = (Number(state.deductionScore) || 0) + delta;
            state.scoreLog = Array.isArray(state.scoreLog) ? state.scoreLog : [];
            state.scoreLog.push({
                id: newId(), delta, type: 'adjust',
                reason: String(body.reason || '').slice(0, 120) || '法官手动调整',
                by: player.id, byName: player.name, at: now(),
            });
            addMessage(room, {
                senderId: 'system', senderName: 'DM', kind: 'system',
                text: `【得分调整】法官将团队调查得分调整为 ${state.deductionScore} 分。`,
            });
            logEvent(room.code, 'adjust_score', player.id, { delta, reason: body.reason || '' });
            saveRoom(room);
            return { ok: true };
        }
        case 'shareClue': {
            const clueId = body.clueId;
            const info = state.clueOwners[clueId];
            if (!info || info.owner !== player.id) throw new Error('你没有持有这张线索');
            const clue = clueDef(room, clueId);
            assignClue(room, clueId, 'public', player.id);
            addMessage(room, { senderId: 'system', senderName: 'DM', kind: 'system', text: `【公开线索】${player.name} 公开了线索 ${clueId}「${clue?.title || ''}」。` });
            logEvent(room.code, 'share_clue', player.id, { clueId });
            saveRoom(room);
            return { ok: true };
        }
        case 'transferClue': {
            const clueId = body.clueId;
            const info = state.clueOwners[clueId];
            if (!info || info.owner !== player.id) throw new Error('你没有持有这张线索');
            const target = findPlayerById(room, body.toPlayerId);
            if (!target || target.isAI) throw new Error('目标玩家无效');
            if (target.id === player.id) throw new Error('不能转给自己');
            assignClue(room, clueId, target.id, player.id);
            addMessage(room, { senderId: 'system', senderName: 'DM', kind: 'system', text: `【线索转移】${player.name} 将一条线索交给了 ${target.name}。` });
            logEvent(room.code, 'transfer_clue', player.id, { clueId, to: target.id });
            saveRoom(room);
            return { ok: true };
        }
        case 'giveClue': {
            needHost();
            if (state.status === 'lobby') throw new Error('游戏尚未开始');
            const clueId = body.clueId;
            if (!clueDef(room, clueId)) throw new Error('无效线索');
            const target = body.target;
            if (target === 'public') {
                assignClue(room, clueId, 'public', player.id);
                addMessage(room, { senderId: 'system', senderName: 'DM', kind: 'system', text: `【DM 发放】线索 ${clueId}「${clueDef(room, clueId).title}」已公开。` });
            } else {
                const tp = findPlayerById(room, target);
                if (!tp) throw new Error('目标玩家无效');
                assignClue(room, clueId, tp.id, player.id);
                addMessage(room, { senderId: 'system', senderName: 'DM', kind: 'system', text: `【DM 发放】线索 ${clueId} 已私下发放给 ${tp.name}。` });
            }
            logEvent(room.code, 'give_clue', player.id, { clueId, target });
            saveRoom(room);
            return { ok: true };
        }
        case 'submitSafePassword': {
            if (!phase.allowSafe) throw new Error('当前阶段无法输入特殊事件密码');
            triggerSafe(room, player, String(body.password || '').trim());
            return { ok: true };
        }
        case 'safeAnswer': {
            const step = currentSafeStep(room);
            if (!step) throw new Error('当前没有待回答的私下询问');
            if (step.roleId !== player.roleId) throw new Error('还未轮到你回答');
            const res = submitSafeStep(room.code, player.roleId, {
                answers: body.answers || {},
                voteTarget: body.voteTarget || null,
            }, false);
            return { ok: true, ...res };
        }
        case 'requestPrivate': {
            if (state.status !== 'playing') throw new Error('当前不能私聊');
            if (!phase.privateChat) throw new Error('当前阶段禁止私聊');
            const target = findPlayerById(room, body.toPlayerId);
            if (!target || target.id === player.id || target.isAI) throw new Error('私聊对象无效');
            const participants = [player.id, target.id].sort();
            const tid = participants.join('|');
            if (!state.privateThreads[tid]) {
                state.privateThreads[tid] = {
                    id: tid, participants, requestedBy: player.id,
                    accepted: false, createdAt: now(),
                };
                logEvent(room.code, 'private_request', player.id, { to: target.id });
                saveRoom(room);
            }
            return { ok: true, threadId: tid };
        }
        case 'respondPrivate': {
            const t = state.privateThreads[body.threadId];
            if (!t) throw new Error('私聊会话不存在');
            if (!t.participants.includes(player.id)) throw new Error('无权操作');
            if (t.requestedBy === player.id) throw new Error('不能回应自己的请求');
            if (body.accept) {
                t.accepted = true;
                logEvent(room.code, 'private_accept', player.id, { threadId: t.id });
            } else {
                delete state.privateThreads[t.id];
                logEvent(room.code, 'private_reject', player.id, { threadId: t.id });
            }
            saveRoom(room);
            return { ok: true };
        }
        case 'sendMessage': {
            const text = String(body.text || '').trim();
            if (!text) throw new Error('消息不能为空');
            if (text.length > 2000) throw new Error('消息过长');
            if (body.scope === 'private') {
                if (state.status !== 'playing') throw new Error('当前不能私聊');
                if (!phase.privateChat) throw new Error('当前阶段禁止私聊');
                const t = state.privateThreads[body.threadId];
                if (!t || !t.participants.includes(player.id) || !t.accepted) throw new Error('私聊尚未建立');
                addMessage(room, {
                    threadId: t.id, senderId: player.id, senderName: player.name,
                    senderRole: player.roleId, kind: 'chat', text,
                });
                logEvent(room.code, 'private_message', player.id, { threadId: t.id });
            } else {
                addMessage(room, {
                    threadId: 'public', senderId: player.id, senderName: player.name,
                    senderRole: player.roleId, kind: 'chat', text,
                });
                logEvent(room.code, 'public_message', player.id, {});
                // let AI players react to human public messages
                if (!player.isAI && state.status === 'playing') {
                    try { scheduleAiReactions(room.code, player.id, text); } catch { /* ignore */ }
                }
            }
            return { ok: true };
        }
        case 'submitVote': {
            if (state.status !== 'playing' || !phase.isVote) throw new Error('当前不是投票阶段');
            if (!player.roleId) throw new Error('主持人旁观席不能投票');
            if (state.finalVote.votes[player.id]) throw new Error('你已经投过票了');
            const suspect = body.suspectRoleId;
            if (!pack._roles.has(suspect)) throw new Error('无效的嫌疑人');
            state.finalVote.votes[player.id] = suspect;
            logEvent(room.code, 'vote', player.id, { suspect });
            addMessage(room, { senderId: 'system', senderName: 'DM', kind: 'system', text: `【投票】${player.name} 已完成最终投票。` });
            saveRoom(room);
            checkFinalVoteComplete(room.code);
            return { ok: true };
        }
        case 'submitHunt': {
            if (!pack.huntMode) throw new Error('本剧本没有最终猎杀环节');
            if (state.status !== 'playing' || !phase.isHunt) throw new Error('当前不是最终猎杀阶段');
            if (!player.roleId) throw new Error('主持人旁观席不能参与猎杀');
            if (!state.hunt) state.hunt = { dealt: false, open: true, picks: {}, result: null, dealtAt: null };
            if (state.hunt.result) throw new Error('猎杀已经结算');
            if (state.hunt.picks[player.id]) throw new Error('你已经提交过猎杀目标');
            const target = String(body.targetRoleId || '');
            if (!pack._roles.has(target)) throw new Error('无效的猎杀目标');
            if (target === player.roleId) throw new Error('不能猎杀自己');
            state.hunt.picks[player.id] = target;
            logEvent(room.code, 'hunt_pick', player.id, { target });
            addMessage(room, { senderId: 'system', senderName: 'DM', kind: 'system', text: `【最终猎杀】${player.name} 已提交猎杀目标，等待其他玩家…` });
            saveRoom(room);
            checkHuntComplete(room.code);
            return { ok: true };
        }
        case 'saveNote': {
            if (!state.notes) state.notes = {};
            state.notes[player.id] = String(body.text || '').slice(0, 20000);
            saveRoom(room);
            return { ok: true, silent: true };
        }
        case 'nextSpeaker': {
            if (state.status !== 'playing') throw new Error('当前无法切换发言顺序');
            if (phase.isVote || phase.isReveal) throw new Error('当前阶段没有发言顺序');
            const order = speakingOrderFor(room);
            if (!order.length) throw new Error('本剧本未配置发言顺序');
            const idx = ((state.speakerIndex || 0) % order.length + order.length) % order.length;
            const currentRole = order[idx];
            if (!player.isHost && player.roleId !== currentRole) throw new Error('只有房主或当前发言人可以切换到下一位');
            const step = body.back ? -1 : 1;
            state.speakerIndex = (idx + step + order.length) % order.length;
            logEvent(room.code, 'next_speaker', player.id, { index: state.speakerIndex });
            saveRoom(room);
            return { ok: true };
        }
        case 'setSpeaker': {
            needHost();
            if (state.status !== 'playing') throw new Error('当前无法切换发言顺序');
            const order = speakingOrderFor(room);
            if (!order.length) throw new Error('本剧本未配置发言顺序');
            const idx = Number(body.index) || 0;
            state.speakerIndex = ((idx % order.length) + order.length) % order.length;
            logEvent(room.code, 'set_speaker', player.id, { index: state.speakerIndex });
            saveRoom(room);
            return { ok: true };
        }
        default:
            throw new Error('未知操作: ' + type);
    }
}

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------
function sendJson(res, status, obj) {
    const data = JSON.stringify(obj);
    res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Length': Buffer.byteLength(data),
    });
    res.end(data);
}
function readBody(req) {
    return new Promise((resolve, reject) => {
        let size = 0;
        const chunks = [];
        req.on('data', c => {
            size += c.length;
            if (size > 2 * 1024 * 1024) { reject(new Error('Body too large')); req.destroy(); return; }
            chunks.push(c);
        });
        req.on('end', () => {
            if (chunks.length === 0) return resolve({});
            try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf-8'))); }
            catch { reject(new Error('Invalid JSON')); }
        });
        req.on('error', reject);
    });
}
function readRaw(req, maxSize = 30 * 1024 * 1024) {
    return new Promise((resolve, reject) => {
        let size = 0;
        const chunks = [];
        req.on('data', c => {
            size += c.length;
            if (size > maxSize) { reject(new Error('文件过大')); req.destroy(); return; }
            chunks.push(c);
        });
        req.on('end', () => resolve(Buffer.concat(chunks)));
        req.on('error', reject);
    });
}
function getToken(req, url) {
    const auth = req.headers['authorization'];
    if (auth && auth.startsWith('Bearer ')) return auth.slice(7).trim();
    const t = url.searchParams.get('token');
    if (t) return t;
    const h = req.headers['x-player-token'];
    return h ? String(h) : null;
}
function requireRoomPlayer(req, url, code) {
    const room = getRoom(code);
    if (!room) throw Object.assign(new Error('房间不存在'), { status: 404 });
    const token = getToken(req, url);
    const player = findPlayer(room, token);
    if (!player) throw Object.assign(new Error('身份验证失败，请重新加入房间'), { status: 401 });
    return { room, player, token };
}

const MIME = {
    '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
    '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp',
    '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.mp4': 'video/mp4', '.mjs': 'application/javascript; charset=utf-8',
};
function serveFile(res, filePath, cache = false) {
    fs.stat(filePath, (err, stat) => {
        if (err || !stat.isFile()) {
            res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('Not Found');
            return;
        }
        const ext = path.extname(filePath).toLowerCase();
        res.writeHead(200, {
            'Content-Type': MIME[ext] || 'application/octet-stream',
            'Content-Length': stat.size,
            'Cache-Control': cache ? 'public, max-age=86400' : 'no-cache',
        });
        fs.createReadStream(filePath).pipe(res);
    });
}
function safeResolve(base, rel) {
    const target = path.resolve(base, '.' + path.sep + rel);
    if (!target.startsWith(path.resolve(base) + path.sep)) return null;
    return target;
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------
const requestHandler = async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const pathname = decodeURIComponent(url.pathname);
    try {
        if (req.method === 'OPTIONS') {
            res.writeHead(204, {
                'Access-Control-Allow-Origin': '*',
                'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Player-Token',
                'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
            });
            res.end();
            return;
        }

        // ---- static ----
        if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
            return serveFile(res, path.join(PUBLIC_DIR, 'index.html'));
        }
        if (req.method === 'GET' && !pathname.startsWith('/api/') && !pathname.startsWith('/assets/')) {
            const rel = pathname.replace(/^\/+/, '');
            const file = safeResolve(PUBLIC_DIR, rel);
            if (file && fs.existsSync(file) && fs.statSync(file).isFile()) {
                return serveFile(res, file, rel.startsWith('vendor/'));
            }
        }
        if (req.method === 'GET' && pathname.startsWith('/assets/')) {
            const rest = pathname.slice('/assets/'.length);
            const slash = rest.indexOf('/');
            if (slash <= 0) { res.writeHead(404); res.end(); return; }
            const packId = rest.slice(0, slash);
            const rel = rest.slice(slash + 1);
            const base = path.join(PACKS_DIR, packId, 'assets');
            const file = safeResolve(base, rel);
            if (!file) { res.writeHead(403); res.end(); return; }
            return serveFile(res, file, true);
        }

        // ---- API ----
        if (pathname === '/api/config' && req.method === 'GET') {
            return sendJson(res, 200, { publicUrl: PUBLIC_URL });
        }
        if (pathname === '/api/packs' && req.method === 'GET') {
            return sendJson(res, 200, {
                packs: [...packs.values()].map(p => publicPackMeta(p)),
            });
        }
        if (pathname.startsWith('/api/packs/') && req.method === 'GET') {
            const packId = pathname.slice('/api/packs/'.length);
            const pack = packs.get(packId);
            if (!pack) return sendJson(res, 404, { error: '剧本包不存在' });
            return sendJson(res, 200, { pack: publicPackMeta(pack) });
        }
        if (pathname === '/api/rooms' && req.method === 'POST') {
            const body = await readBody(req);
            const pack = packs.get(body.packId);
            if (!pack) return sendJson(res, 400, { error: '剧本包不存在' });
            const name = String(body.name || '').trim().slice(0, 24) || '房主';
            const code = makeRoomCode();
            const state = createRoomState(code, pack.id, name, { aiDm: body.aiDm !== false, roleId: body.roleId || null });
            const host = state.players[0];
            db.prepare(`INSERT INTO rooms (code, pack_id, state_json, host_token, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?)`)
                .run(code, pack.id, JSON.stringify(state), host.token, state.createdAt, state.createdAt);
            logEvent(code, 'create_room', host.id, { packId: pack.id, aiDm: state.aiDm });
            return sendJson(res, 200, { roomCode: code, playerId: host.id, token: host.token, isHost: true });
        }
        const roomMatch = pathname.match(/^\/api\/rooms\/([A-Z0-9]{3,8})(\/.*)?$/);
        if (roomMatch) {
            const code = roomMatch[1];
            const sub = roomMatch[2] || '';
            const url2 = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
            if (sub === '/join' && req.method === 'POST') {
                const room = getRoom(code);
                if (!room) return sendJson(res, 404, { error: '房间不存在' });
                if (room.state.status !== 'lobby') {
                    if (room.state.status !== 'finished') return sendJson(res, 409, { error: '游戏已开始，无法加入' });
                }
                const body = await readBody(req);
                const name = String(body.name || '').trim().slice(0, 24) || '玩家';
                if (room.state.players.length >= 8) return sendJson(res, 409, { error: '房间已满' });
                const p = {
                    id: newId(), name, token: newToken(), isHost: false, isAI: false,
                    roleId: null, ready: false, ap: 0, clueIds: [], joinedAt: now(),
                };
                room.state.players.push(p);
                saveRoom(room);
                logEvent(code, 'join_room', p.id, { name });
                broadcast(code);
                return sendJson(res, 200, { roomCode: code, playerId: p.id, token: p.token, isHost: false });
            }
            if (sub === '/state' && req.method === 'GET') {
                const { room, player } = requireRoomPlayer(req, url2, code);
                return sendJson(res, 200, sanitizeState(room, player));
            }
            if (sub === '/events' && req.method === 'GET') {
                const room = getRoom(code);
                if (!room) { res.writeHead(404); res.end(); return; }
                const token = getToken(req, url2);
                const player = findPlayer(room, token);
                if (!player) { res.writeHead(401); res.end(); return; }
                res.writeHead(200, {
                    'Content-Type': 'text/event-stream; charset=utf-8',
                    'Cache-Control': 'no-cache, no-transform',
                    'Connection': 'keep-alive',
                    'X-Accel-Buffering': 'no',
                });
                res.write(`event: update\ndata: ${JSON.stringify({ ts: now() })}\n\n`);
                if (!sseClients.has(code)) sseClients.set(code, new Set());
                sseClients.get(code).add(res);
                presenceAdd(code, player.id);
                broadcast(code);
                const heartbeat = setInterval(() => {
                    try { res.write(': ping\n\n'); } catch { /* ignore */ }
                }, 15000);
                req.on('close', () => {
                    clearInterval(heartbeat);
                    sseClients.get(code)?.delete(res);
                    presenceRemove(code, player.id);
                    broadcast(code);
                });
                return;
            }
            if (sub === '/action' && req.method === 'POST') {
                const { room, player } = requireRoomPlayer(req, url2, code);
                const body = await readBody(req);
                try {
                    const result = handleAction(room, player, body);
                    if (!result?.silent) broadcast(code);
                    return sendJson(res, 200, result);
                } catch (e) {
                    return sendJson(res, 400, { error: e.message || '操作失败' });
                }
            }
            if (sub === '/llm-config' && req.method === 'GET') {
                const room = getRoom(code);
                if (!room) return sendJson(res, 404, { error: '房间不存在' });
                const token = getToken(req, url2);
                const player = findPlayer(room, token);
                if (!player?.isHost) return sendJson(res, 403, { error: '只有房主可以修改 AI 设置' });
                return sendJson(res, 200, { config: publicLlmConfig(), ready: llmReady() });
            }
            if (sub === '/llm-config' && req.method === 'POST') {
                const room = getRoom(code);
                if (!room) return sendJson(res, 404, { error: '房间不存在' });
                const token = getToken(req, url2);
                const player = findPlayer(room, token);
                if (!player?.isHost) return sendJson(res, 403, { error: '只有房主可以修改 AI 设置' });
                const body = await readBody(req);
                if (body.apiKey === '********' || body.apiKey === undefined) delete body.apiKey;
                saveLlmConfig(body);
                logEvent(code, 'llm_config', player.id, { baseUrl: llmRuntime.baseUrl, model: llmRuntime.model, enabled: llmRuntime.enabled });
                return sendJson(res, 200, { config: publicLlmConfig(), ready: llmReady() });
            }
            if (sub === '/local-llm' && req.method === 'GET') {
                const room = getRoom(code);
                if (!room) return sendJson(res, 404, { error: '房间不存在' });
                const token = getToken(req, url2);
                const player = findPlayer(room, token);
                if (!player?.isHost) return sendJson(res, 403, { error: '只有房主可以检测本地模型' });
                const ollamaUrl = (process.env.OLLAMA_URL || 'http://127.0.0.1:11434').replace(/\/+$/, '');
                try {
                    const r = await fetch(ollamaUrl + '/api/tags', { signal: AbortSignal.timeout(2500) });
                    if (!r.ok) throw new Error('HTTP ' + r.status);
                    const data = await r.json();
                    const models = (data.models || []).map(m => m.name).filter(Boolean);
                    return sendJson(res, 200, {
                        available: true, baseUrl: ollamaUrl + '/v1', models,
                        hint: models.length ? '已检测到本地 Ollama' : 'Ollama 正在运行，但还没有下载模型（例如执行 ollama pull qwen2.5:3b）',
                    });
                } catch (e) {
                    return sendJson(res, 200, {
                        available: false, baseUrl: ollamaUrl + '/v1', models: [],
                        hint: '未检测到本地 Ollama（默认 127.0.0.1:11434）。请在宿主机安装/启动 Ollama，并下载一个本地模型。',
                    });
                }
            }
            if (sub === '/llm-test' && req.method === 'POST') {
                const room = getRoom(code);
                if (!room) return sendJson(res, 404, { error: '房间不存在' });
                const token = getToken(req, url2);
                const player = findPlayer(room, token);
                if (!player?.isHost) return sendJson(res, 403, { error: '只有房主可以测试 AI 设置' });
                if (!llmReady()) return sendJson(res, 400, { error: '请先填写并保存 Base URL / API Key / 模型名称' });
                try {
                    const reply = await callLLM([
                        { role: 'system', content: '你是一个测试助手。' },
                        { role: 'user', content: '请只回复：连接成功' },
                    ], { maxTokens: 30, timeoutMs: 30000 });
                    return sendJson(res, 200, { ok: true, reply, model: llmRuntime.model });
                } catch (e) {
                    return sendJson(res, 400, { error: e.message });
                }
            }
            if (sub === '/voice/join' && req.method === 'POST') {
                const { room, player } = requireRoomPlayer(req, url2, code);
                const map = voiceMap(code);
                map.set(player.id, { muted: false, joinedAt: now() });
                logEvent(code, 'voice_join', player.id, {});
                broadcastVoice(code, { type: 'voice-state', participants: voiceList(room) });
                broadcast(code);
                return sendJson(res, 200, { ok: true, participants: voiceList(room), selfId: player.id });
            }
            if (sub === '/voice/leave' && req.method === 'POST') {
                const { room, player } = requireRoomPlayer(req, url2, code);
                voiceRooms.get(code)?.delete(player.id);
                logEvent(code, 'voice_leave', player.id, {});
                broadcastVoice(code, { type: 'left', from: player.id });
                broadcastVoice(code, { type: 'voice-state', participants: voiceList(room) });
                broadcast(code);
                return sendJson(res, 200, { ok: true });
            }
            if (sub === '/voice/mute' && req.method === 'POST') {
                const { room, player } = requireRoomPlayer(req, url2, code);
                const body = await readBody(req);
                const map = voiceMap(code);
                if (!map.has(player.id)) return sendJson(res, 400, { error: '你还未加入语音房' });
                map.get(player.id).muted = !!body.muted;
                broadcastVoice(code, { type: 'voice-state', participants: voiceList(room) });
                broadcast(code);
                return sendJson(res, 200, { ok: true });
            }
            if (sub === '/voice/signal' && req.method === 'POST') {
                const { player } = requireRoomPlayer(req, url2, code);
                const body = await readBody(req);
                const map = voiceRooms.get(code);
                if (!map || !map.has(player.id)) return sendJson(res, 400, { error: '你还未加入语音房' });
                if (!body || !body.to || !body.type) return sendJson(res, 400, { error: '信令格式错误' });
                broadcastVoice(code, { from: player.id, to: body.to, type: body.type, data: body.data || null });
                return sendJson(res, 200, { ok: true });
            }
            if (sub === '/tts' && req.method === 'POST') {
                const { player } = requireRoomPlayer(req, url2, code);
                const body = await readBody(req);
                const text = String(body.text || '').trim();
                if (!text) return sendJson(res, 400, { error: '文本为空' });
                if (text.length > 1200) return sendJson(res, 400, { error: '文本过长（最多 1200 字）' });
                const voice = String(body.voice || 'zh-CN-XiaoxiaoNeural');
                try {
                    const buf = await edgeTts(text, voice);
                    logEvent(code, 'tts', player.id, { voice, chars: text.length });
                    res.writeHead(200, {
                        'Content-Type': 'audio/mpeg', 'Content-Length': buf.length,
                        'Cache-Control': 'public, max-age=86400',
                    });
                    res.end(buf);
                } catch (e) {
                    return sendJson(res, 500, { error: e.message || 'TTS 生成失败' });
                }
                return;
            }
            if (sub === '/hint' && req.method === 'POST') {
                const { room, player } = requireRoomPlayer(req, url2, code);
                const body = await readBody(req);
                const level = Number(body.level);
                if (![1, 2, 3].includes(level)) return sendJson(res, 400, { error: '无效的提示等级（仅支持 1/2/3）' });
                const state = room.state;
                const phase = getPhase(room);
                if (state.status !== 'playing') return sendJson(res, 400, { error: '当前阶段无法请求提示' });
                if (phase.isVote || phase.isReveal) return sendJson(res, 400, { error: '当前阶段无法请求提示' });
                const pack = packs.get(room.pack_id);
                const levelName = level === 1 ? '提示方向' : level === 2 ? '提示关键线索' : '直接答案';
                let text = '';
                const fallback = phase.hints?.[String(level)] || phase.hints?.[level] || '';
                if (llmReady() && (state.aiMeta?.llmCalls || 0) < llmRuntime.maxCallsPerRoom) {
                    try {
                        const role = player.roleId ? pack._roles.get(player.roleId) : null;
                        const profile = pack.ai?.roleProfiles?.[player.roleId] || {};
                        const publicClues = Object.entries(state.clueOwners || {})
                            .filter(([, v]) => v.owner === 'public')
                            .map(([id]) => { const c = pack._clues?.get(id); return c ? `${c.id}「${c.title || ''}」` : id; });
                        const roleClues = player.roleId ? (pack._clues ? pack.clues.filter(c => state.clueOwners?.[c.id]?.owner === player.id).map(c => `${c.id}「${c.title || ''}」`) : []) : [];
                        const roleReadDocs = player.roleId ? (player.readDocs || []).map(id => pack._materials?.get(id)?.title || id) : [];
                        const msgs = db.prepare('SELECT * FROM messages WHERE room_code = ? AND thread_id = ? ORDER BY id DESC LIMIT 30').all(room.code, 'public').reverse();
                        const chat = msgs.map(m => m.kind === 'chat' ? `[${m.sender_name}] ${m.text}` : `[系统] ${m.text}`).join('\n');
                        const tasks = role ? roleTaskList(role) : [];
                        const levelRule = level === 1
                            ? '只给思考方向/下一步该关注什么，不要点名具体线索编号，也不要直接说出答案。'
                            : level === 2
                                ? '指出关键线索、关键文件或矛盾点，帮助玩家推进推理，但不要直接说出真凶/结局。'
                                : '直接给出当前阶段可确认的关键答案或推理结论（凶手身份/关键秘密等），并简要说明依据。';
                        const sys = `你是线上剧本杀《${pack.title}》的 AI 主持/DM。现在是【${phase.name}】，阶段说明：${phase.instructions || ''}
请求提示的玩家：${player.name}${role ? `，扮演【${role.name}】` : ''}。
角色公开人设：${profile.publicIdentity || role?.name || ''}
角色秘密/目标（仅供你把控提示尺度，不要直接全部说出）：${profile.secret || ''}${tasks.length ? `；任务：${tasks.join('；')}` : ''}
公开线索：${publicClues.length ? publicClues.join('、') : '暂无'}
该玩家持有线索：${roleClues.length ? roleClues.join('、') : '暂无'}
该玩家已读必读文件：${roleReadDocs.length ? roleReadDocs.join('、') : '暂无'}
最近公共讨论：
${chat || '（暂无）'}
本次提示等级：${level}（${levelName}）。
要求：${levelRule}
只输出简体中文提示文本，2-4 句话，不要 markdown，不要提“提示词”“系统”等词，不要泄露其他玩家的私密线索。`;
                        const raw = await callLLM([
                            { role: 'system', content: sys },
                            { role: 'user', content: `请给出等级 ${level} 的提示。只输出提示正文。` },
                        ], { maxTokens: Math.min(320, llmRuntime.maxTokens), temperature: 0.7, timeoutMs: 60000 });
                        text = String(raw || '').trim().slice(0, 1200);
                        if (!text) throw new Error('模型返回空内容');
                        if (!state.aiMeta) state.aiMeta = { llmCalls: 0, players: {} };
                        state.aiMeta.llmCalls = (state.aiMeta.llmCalls || 0) + 1;
                    } catch (e) {
                        console.warn('[hint-llm]', e.message);
                    }
                }
                if (!text && fallback) text = String(fallback);
                if (!text) return sendJson(res, 400, { error: '本地大模型未就绪，且剧本未配置阶段提示文本' });
                if (!Array.isArray(state.hints)) state.hints = [];
                const hint = {
                    id: newId(), playerId: player.id, playerName: player.name,
                    roleId: player.roleId || null, roleName: player.roleId ? pack._roles.get(player.roleId)?.name : null,
                    level, levelName, phaseId: phase.id, phaseName: phase.name,
                    text, ts: now(),
                };
                state.hints.push(hint);
                logEvent(room.code, 'hint', player.id, { level, phaseId: phase.id, chars: text.length });
                saveRoom(room);
                broadcast(code);
                return sendJson(res, 200, { ok: true, hint });
            }
            if (sub === '/export' && req.method === 'GET') {
                const room = getRoom(code);
                if (!room) return sendJson(res, 404, { error: '房间不存在' });
                const token = getToken(req, url2);
                const player = findPlayer(room, token);
                if (!player?.isHost) return sendJson(res, 403, { error: '只有房主可以导出记录' });
                const messages = db.prepare('SELECT * FROM messages WHERE room_code = ? ORDER BY id ASC').all(code);
                const events = db.prepare('SELECT * FROM events WHERE room_code = ? ORDER BY id ASC').all(code);
                return sendJson(res, 200, {
                    exportedAt: new Date().toISOString(),
                    roomCode: code,
                    packId: room.pack_id,
                    state: room.state,
                    messages,
                    events,
                });
            }
            if (sub === '/host-manifest' && req.method === 'GET') {
                const room = getRoom(code);
                if (!room) return sendJson(res, 404, { error: '房间不存在' });
                const token = getToken(req, url2);
                const player = findPlayer(room, token);
                if (!player?.isHost) return sendJson(res, 403, { error: '只有房主可以查看 DM 资料' });
                const pack = packs.get(room.pack_id);
                return sendJson(res, 200, { pack: sanitizePackForClient(pack) });
            }
        }

        // ---- Pack import API ----
        const impMatch = pathname.match(/^\/api\/import\/([a-z0-9][a-z0-9_-]{1,31})(\/.*)?$/);
        if (impMatch) {
            const packId = impMatch[1];
            const sub = impMatch[2] || '';
            if (sub === '/asset' && req.method === 'PUT') {
                const rel = String(url.searchParams.get('path') || '').replace(/^\/+/, '');
                if (!/^[A-Za-z0-9_\-./]+$/.test(rel) || rel.includes('..') || rel.length > 200) {
                    return sendJson(res, 400, { error: '非法资源路径' });
                }
                const base = path.join(PACKS_DIR, packId, 'assets');
                const file = safeResolve(base, rel);
                if (!file) return sendJson(res, 400, { error: '非法资源路径' });
                const buf = await readRaw(req, 30 * 1024 * 1024);
                if (!buf.length) return sendJson(res, 400, { error: '空文件' });
                fs.mkdirSync(path.dirname(file), { recursive: true });
                fs.writeFileSync(file, buf);
                return sendJson(res, 200, { ok: true, url: `/assets/${packId}/${rel}`, size: buf.length });
            }
            if (sub === '/finalize' && req.method === 'POST') {
                const body = await readBody(req);
                if (body.id && body.id !== packId) return sendJson(res, 400, { error: 'manifest 的 id 与路径不一致' });
                const existing = fs.existsSync(path.join(PACKS_DIR, packId, 'manifest.json'));
                if (existing && !body.overwrite) return sendJson(res, 409, { error: `剧本包 ${packId} 已存在，请换一个 ID 或勾选覆盖` });
                const manifest = body.manifest || body;
                manifest.id = packId;
                if (!manifest.title || !Array.isArray(manifest.roles) || !manifest.roles.length) {
                    return sendJson(res, 400, { error: '缺少标题或角色信息' });
                }
                if (!Array.isArray(manifest.phases) || !manifest.phases.length) {
                    return sendJson(res, 400, { error: '缺少阶段配置' });
                }
                if (!Array.isArray(manifest.clues)) manifest.clues = [];
                if (!Array.isArray(manifest.areas)) manifest.areas = [{ id: 'default', name: '全场', ownerRole: null, numbers: [] }];
                // ensure numbers for areas if omitted
                for (const a of manifest.areas) {
                    if (!Array.isArray(a.numbers)) {
                        a.numbers = manifest.clues.filter(c => c.area === a.id).map(c => c.number).sort((x, y) => x - y);
                    }
                }
                manifest.clues.sort((a, b) => (a.number || 0) - (b.number || 0));
                manifest.roles.forEach(r => { if (!r.segmentPages) r.segmentPages = {}; });
                const dir = path.join(PACKS_DIR, packId);
                fs.mkdirSync(dir, { recursive: true });
                fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf-8');
                loadPacks();
                logEvent('IMPORT', 'import_pack', 'import', { packId, title: manifest.title, roles: manifest.roles.length, clues: manifest.clues.length });
                return sendJson(res, 200, { ok: true, pack: packs.has(packId) ? publicPackMeta(packs.get(packId)) : null });
            }
        }

        // ---- 404 ----
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not Found');
    } catch (e) {
        const status = e.status || 500;
        console.error('[err]', req.method, req.url, e);
        if (!res.headersSent) sendJson(res, status, { error: e.message || '服务器错误' });
        else try { res.end(); } catch { /* ignore */ }
    }
};

const server = http.createServer(requestHandler);
server.listen(PORT, HOST, () => {
    console.log(`[jubensha-engine] listening on http://${HOST}:${PORT}`);
    console.log(`[jubensha-engine] packs: ${[...packs.keys()].join(', ')}`);
});

// Optional HTTPS listener (required for browser microphone / WebRTC voice room)
const HTTPS_PORT = Number(process.env.HTTPS_PORT || 8791);
const certDir = path.join(DATA_DIR, 'certs');
const certFile = path.join(certDir, 'server.crt');
const keyFile = path.join(certDir, 'server.key');
if (fs.existsSync(certFile) && fs.existsSync(keyFile)) {
    try {
        const httpsServer = https.createServer({ key: fs.readFileSync(keyFile), cert: fs.readFileSync(certFile) }, requestHandler);
        httpsServer.listen(HTTPS_PORT, HOST, () => {
            console.log(`[jubensha-engine] listening on https://${HOST}:${HTTPS_PORT}`);
        });
    } catch (e) {
        console.error('[https] failed to start:', e.message);
    }
}
