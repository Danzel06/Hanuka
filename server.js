'use strict';
// Жива вікторина й голосування (аналог Kahoot). Без залежностей: node server.js
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const zlib = require('zlib');

// необов'язковий файл .env (KEY=VALUE), не потрапляє в git
try {
  for (const line of fs.readFileSync(path.join(__dirname, '.env'), 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
} catch { /* .env немає — це нормально */ }

const PORT = Number(process.env.PORT) || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const IMG_DIR = path.join(DATA_DIR, 'img');
const SEED_DIR = path.join(__dirname, 'seed');
const PUBLIC = path.join(__dirname, 'public');
fs.mkdirSync(IMG_DIR, { recursive: true });

const REVEAL_AUTO_MS = 5000; // скільки показуємо правильну відповідь, якщо всі вже відповіли
const BOARD_AUTO_MS = 3000; // скільки показуємо таблицю балів до наступного питання
const GRACE_MS = 400; // запас на затримку мережі після кінця таймера
const SESSION_COOKIE = 'qs', PLAYER_COOKIE = 'qp';
const SESSION_LONG = 30 * 24 * 3600, SESSION_SHORT = 12 * 3600, PLAYER_TTL = 2 * 24 * 3600; // секунди
const GAME_IDLE_MS = 8 * 3600 * 1000;
const IMG_RE = /^[a-f0-9]{24}\.(jpg|png|webp|gif)$/;

const now = () => Date.now();
const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const newId = (n = 12) => crypto.randomBytes(n).toString('hex');

// ---------- сховище (DATA_DIR/db.json) ----------
let db;
try { db = readJson(DB_FILE); } catch { db = {}; }
db.users = db.users || {};
db.sessions = db.sessions || {};
db.quizzes = db.quizzes || {};
db.seeded = db.seeded || []; // логіни, уже створені з SEED_USERS (щоб не створювати знову після перейменування)
let saveTimer = null;
function saveNow() {
  clearTimeout(saveTimer); saveTimer = null;
  const tmp = DB_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db));
  fs.renameSync(tmp, DB_FILE);
}
function save() {
  if (!saveTimer) saveTimer = setTimeout(() => { try { saveNow(); } catch (e) { console.error('save failed', e); } }, 300);
}
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { try { if (saveTimer) saveNow(); } catch {} process.exit(0); });

// ---------- акаунти ----------
const LOGIN_RE = /^[\p{L}\p{N}_.@-]{3,30}$/u;
function hashPw(pw, salt = newId(16)) {
  return { salt, hash: crypto.scryptSync(String(pw), salt, 32).toString('hex') };
}
function checkPw(u, pw) {
  const h = crypto.scryptSync(String(pw ?? ''), u.salt, 32);
  return crypto.timingSafeEqual(h, Buffer.from(u.hash, 'hex'));
}
const findUser = (login) => Object.values(db.users).find((u) => u.login.toLowerCase() === String(login || '').trim().toLowerCase());
function createUser(login, password) {
  const id = newId(8);
  db.users[id] = { id, login, ...hashPw(password), created: now() };
  save();
  return db.users[id];
}
function checkLoginAndPassword(login, password) {
  if (!LOGIN_RE.test(login)) return 'Логін: від 3 до 30 символів (літери, цифри, _ . - @)';
  if (typeof password !== 'string' || password.length < 6 || password.length > 100) return 'Пароль: щонайменше 6 символів';
  return '';
}

// початкові акаунти з SEED_USERS="логін:пароль;логін2:пароль2" (змінна середовища, не в git).
// Новий початковий акаунт отримує вікторини з папки seed/.
function seedUsers() {
  for (const pair of String(process.env.SEED_USERS || '').split(';')) {
    const i = pair.indexOf(':');
    if (i < 1) continue;
    const login = pair.slice(0, i).trim(), pw = pair.slice(i + 1);
    if (findUser(login) || db.seeded.includes(login.toLowerCase())) continue;
    const u = createUser(login, pw);
    db.seeded.push(login.toLowerCase());
    let files = [];
    try { files = fs.readdirSync(SEED_DIR).filter((f) => f.endsWith('.json')).sort(); } catch {}
    for (const f of files) {
      try {
        const clean = validateQuiz(readJson(path.join(SEED_DIR, f)));
        for (const img of usedImages(clean)) {
          const src = path.join(SEED_DIR, 'img', img), dst = path.join(IMG_DIR, img);
          if (fs.existsSync(src) && !fs.existsSync(dst)) fs.copyFileSync(src, dst);
        }
        const id = newId(8);
        db.quizzes[id] = { id, owner: u.id, ...clean, created: now(), updated: now() };
      } catch (e) { console.error('seed', f, e.message); }
    }
    save();
    console.log(`  Створено акаунт «${login}» (${files.length} вікторин із seed/)`);
  }
}

function userOf(req) {
  const t = cookies(req)[SESSION_COOKIE];
  const s = t && db.sessions[t];
  if (!s || s.exp < now()) return null;
  return db.users[s.uid] || null;
}
function startSession(req, uid, remember) {
  const token = newId(24);
  const ttl = remember ? SESSION_LONG : SESSION_SHORT;
  db.sessions[token] = { uid, exp: now() + ttl * 1000 };
  save();
  const maxAge = remember ? `; Max-Age=${ttl}` : '';
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax${maxAge}${isHttps(req) ? '; Secure' : ''}`;
}
function cleanupSessions() {
  let changed = false;
  for (const [t, s] of Object.entries(db.sessions)) if (s.exp < now() || !db.users[s.uid]) { delete db.sessions[t]; changed = true; }
  if (changed) save();
}

const loginFails = new Map(); // ip -> {n, until}
function rateLimited(ip) { const f = loginFails.get(ip); return f && f.until > now(); }
function noteFail(ip) {
  const f = loginFails.get(ip), n = (f ? f.n : 0) + 1;
  loginFails.set(ip, n >= 8 ? { n: 0, until: now() + 60000 } : { n, until: 0 });
}

// ---------- вікторини ----------
function validateQuiz(b) {
  const fail = (m) => { throw new Error(m); };
  if (!b || typeof b !== 'object') fail('Порожні дані');
  const mode = b.mode === 'poll' || b.mode === 'slides' ? b.mode : 'quiz';
  const title = String(b.title || '').trim().slice(0, 100) || ({ poll: 'Голосування', slides: 'Презентація' }[mode] || 'Вікторина');
  const slides = mode === 'slides';
  if (!Array.isArray(b.questions) || b.questions.length < 1 || b.questions.length > 100) fail('Має бути від 1 до 100 питань');
  const imgOk = (x, where) => {
    if (x == null || x === '') return undefined;
    if (!IMG_RE.test(String(x))) fail(`${where}: невідоме зображення`);
    return String(x);
  };
  const questions = b.questions.map((x, i) => {
    const n = i + 1, q = String(x.q ?? '').trim();
    if (!q || q.length > 300) fail(`Питання ${n}: текст від 1 до 300 символів`);
    if (!Array.isArray(x.a) || x.a.length < (slides ? 1 : 2) || x.a.length > 4) fail(slides ? `Слайд ${n}: потрібна від 1 до 4 відповідей` : `Питання ${n}: потрібно від 2 до 4 варіантів`);
    const a = x.a.map((o, k) => {
      const obj = typeof o === 'object' && o ? o : { t: o };
      const t = String(obj.t ?? '').trim(), d = String(obj.d ?? '').trim();
      if (!t || t.length > 150) fail(`Питання ${n}, варіант ${k + 1}: текст від 1 до 150 символів`);
      if (d.length > 300) fail(`Питання ${n}, варіант ${k + 1}: підпис до 300 символів`);
      const out = { t };
      if (d) out.d = d;
      const img = imgOk(obj.img, `Питання ${n}, варіант ${k + 1}`);
      if (img) out.img = img;
      return out;
    });
    const time = slides ? 0 : Number(x.time);
    if (!Number.isInteger(time) || (time !== 0 && (time < 5 || time > 240))) fail(`Питання ${n}: час від 5 до 240 секунд (0 — без таймера)`);
    const read = slides ? 0 : x.read == null || x.read === '' ? 3 : Number(x.read);
    if (!Number.isInteger(read) || read < 0 || read > 30) fail(`Питання ${n}: час на читання від 0 до 30 секунд`);
    const out = { q, a, time, read, correct: null };
    if (mode === 'quiz') {
      if (!Number.isInteger(x.correct) || x.correct < 0 || x.correct >= a.length) fail(`Питання ${n}: позначте правильну відповідь`);
      out.correct = x.correct;
      if (x.double === true) out.double = true;
    }
    const explain = String(x.explain ?? '').trim();
    if (explain.length > 500) fail(`Питання ${n}: пояснення до 500 символів`);
    if (explain) out.explain = explain;
    const img = imgOk(x.img, `Питання ${n}`);
    if (img) out.img = img;
    const sub = String(x.sub ?? '').trim();
    if (sub.length > 300) fail(`Питання ${n}: додатковий рядок до 300 символів`);
    if (sub) out.sub = sub;
    if (slides && img && x.photoFirst === true) out.photoFirst = true;
    return out;
  });
  return { title, mode, questions };
}
function usedImages(qz) {
  const s = new Set();
  for (const q of qz.questions) { if (q.img) s.add(q.img); for (const o of q.a) if (o.img) s.add(o.img); }
  return s;
}
const quizSummary = (z) => ({ id: z.id, title: z.title, mode: z.mode, count: z.questions.length, updated: z.updated });

// ---------- імпорт з таблиці (.xlsx / .csv / вставлений текст / Google Sheets) ----------
function unzip(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error('Це не файл .xlsx');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const files = {};
  for (let k = 0; k < count; k++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) break;
    const method = buf.readUInt16LE(p + 10), size = buf.readUInt32LE(p + 20);
    const nl = buf.readUInt16LE(p + 28), el = buf.readUInt16LE(p + 30), cl = buf.readUInt16LE(p + 32);
    const off = buf.readUInt32LE(p + 42);
    const name = buf.slice(p + 46, p + 46 + nl).toString('utf8');
    files[name] = () => {
      const start = off + 30 + buf.readUInt16LE(off + 26) + buf.readUInt16LE(off + 28);
      const data = buf.slice(start, start + size);
      return method === 8 ? zlib.inflateRawSync(data) : data;
    };
    p += 46 + nl + el + cl;
  }
  return files;
}
const xmlText = (s) => s.replace(/<[^>]+>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
  .replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(+d)).replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16))).replace(/&amp;/g, '&');
function xlsxRows(buf) {
  const files = unzip(buf);
  const ss = [];
  if (files['xl/sharedStrings.xml']) {
    const x = files['xl/sharedStrings.xml']().toString('utf8');
    for (const m of x.matchAll(/<si>([\s\S]*?)<\/si>/g)) ss.push(xmlText([...m[1].matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((t) => t[1]).join('')));
  }
  const sheet = Object.keys(files).filter((n) => /^xl\/worksheets\/sheet\d+\.xml$/.test(n))
    .sort((a, b) => parseInt(a.match(/\d+/)[0], 10) - parseInt(b.match(/\d+/)[0], 10))[0];
  if (!sheet) throw new Error('У файлі немає аркуша');
  const x = files[sheet]().toString('utf8');
  const rows = [];
  for (const r of x.matchAll(/<row[^>]*>([\s\S]*?)<\/row>/g)) {
    const row = [];
    for (const c of r[1].matchAll(/<c\s+r="([A-Z]+)\d+"([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      let col = 0;
      for (const ch of c[1]) col = col * 26 + ch.charCodeAt(0) - 64;
      const type = (c[2].match(/t="(\w+)"/) || [])[1], body = c[3] || '';
      let v = '';
      if (type === 'inlineStr') v = xmlText([...body.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((t) => t[1]).join(''));
      else {
        const raw = (body.match(/<v>([\s\S]*?)<\/v>/) || [])[1] || '';
        v = type === 's' ? (ss[+raw] ?? '') : xmlText(raw);
      }
      row[col - 1] = v;
    }
    rows.push(Array.from(row, (v) => v ?? ''));
  }
  return rows;
}
function csvRows(text) {
  text = text.replace(/^﻿/, '');
  const first = text.split(/\r?\n/, 1)[0] || '';
  const delim = first.includes('\t') ? '\t' : (first.split(';').length > first.split(',').length ? ';' : ',');
  const rows = [];
  let row = [], cell = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += ch;
    } else if (ch === '"' && cell === '') q = true;
    else if (ch === delim) { row.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cell); rows.push(row); row = []; cell = '';
    } else cell += ch;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows;
}
function rowsToQuiz(rows) {
  const warnings = [];
  const norm = (s) => String(s ?? '').trim();
  let h = -1;
  for (let i = 0; i < Math.min(rows.length, 15); i++) if (rows[i].some((c) => /питання|запитання|question/i.test(norm(c)))) { h = i; break; }
  let qc = 0, ac = [1, 2, 3, 4], dc = [], tc = 5, cc = 6;
  if (h >= 0) {
    const hd = rows[h].map(norm);
    qc = hd.findIndex((c) => /питання|запитання|question/i.test(c));
    ac = []; dc = []; tc = -1; cc = -1;
    hd.forEach((c, i) => {
      let m = c.match(/(?:відповідь|варіант|answer|option)\s*(\d)/i);
      if (m) { ac[+m[1] - 1] = i; return; }
      m = c.match(/(?:опис|підпис|description)\s*(\d)/i);
      if (m) { dc[+m[1] - 1] = i; return; }
      if (tc < 0 && /час|time/i.test(c)) tc = i;
      else if (cc < 0 && /правильн|correct/i.test(c)) cc = i;
    });
    ac = ac.filter((x) => x !== undefined);
    if (ac.length < 2) throw new Error('Не знайшов стовпців з варіантами («Відповідь 1», «Відповідь 2»…)');
  }
  const questions = [];
  for (let i = h + 1; i < rows.length; i++) {
    const r = rows[i] || [];
    const q = norm(r[qc]);
    if (!q) continue;
    const opts = [];
    ac.forEach((col, k) => {
      const t = norm(r[col]);
      if (t) opts.push({ k, t: t.slice(0, 150), d: dc[k] !== undefined ? norm(r[dc[k]]).slice(0, 300) : '' });
    });
    const n = questions.length + 1;
    if (opts.length < 2) { warnings.push(`Рядок ${i + 1}: менше двох варіантів — пропущено`); continue; }
    if (opts.length > 4) opts.length = 4;
    let time = parseInt(norm(r[tc]), 10);
    if (!Number.isInteger(time)) time = 20;
    time = Math.min(240, Math.max(5, time));
    const cm = norm(r[cc]).match(/\d/);
    let correct = null;
    if (cm) {
      const pos = opts.findIndex((o) => o.k === +cm[0] - 1);
      if (pos >= 0) correct = pos; else warnings.push(`Питання ${n}: правильна відповідь вказує на порожній варіант`);
    }
    questions.push({ q: q.slice(0, 300), a: opts.map((o) => (o.d ? { t: o.t, d: o.d } : { t: o.t })), time, read: 3, correct });
  }
  if (!questions.length) throw new Error('У таблиці не знайшов жодного питання');
  const anyCorrect = questions.some((q) => q.correct !== null);
  const mode = anyCorrect ? 'quiz' : 'poll';
  if (mode === 'quiz') {
    questions.forEach((q, i) => {
      if (q.correct === null) { q.correct = 0; warnings.push(`Питання ${i + 1}: правильну відповідь не вказано — поставив першу, перевірте`); }
    });
  }
  return { mode, questions, warnings };
}
async function importFrom(req, url) {
  const ct = String(req.headers['content-type'] || '');
  if (ct.startsWith('application/json')) {
    const b = await readBody(req, 2 * 1024 * 1024);
    if (b.url) {
      const m = String(b.url).match(/docs\.google\.com\/spreadsheets\/d\/([\w-]{10,})/);
      if (!m) throw new Error('Потрібне посилання на Google Таблицю (docs.google.com/spreadsheets/…)');
      const gid = (String(b.url).match(/[#&?]gid=(\d+)/) || [])[1] || '0';
      const r = await fetch(`https://docs.google.com/spreadsheets/d/${m[1]}/export?format=csv&gid=${gid}`, { redirect: 'follow' });
      const text = await r.text();
      if (!r.ok || /^\s*<!DOCTYPE html/i.test(text)) throw new Error('Не вдалося відкрити таблицю. Дайте доступ «Усі, хто має посилання — читач».');
      return rowsToQuiz(csvRows(text.slice(0, 2 * 1024 * 1024)));
    }
    return rowsToQuiz(csvRows(String(b.text || '')));
  }
  const buf = await readRaw(req, 5 * 1024 * 1024);
  const name = String(url.searchParams.get('name') || '').toLowerCase();
  if (buf.length > 4 && buf.readUInt32LE(0) === 0x04034b50) return rowsToQuiz(xlsxRows(buf));
  if (name.endsWith('.xls')) throw new Error('Старий формат .xls не підтримується: збережіть як .xlsx або .csv');
  return rowsToQuiz(csvRows(buf.toString('utf8')));
}

// ---------- ігри (кімнати з PIN) ----------
const games = new Map(); // pin -> game
function newPin() {
  for (;;) { const p = String(crypto.randomInt(100000, 1000000)); if (!games.has(p)) return p; }
}
function createGame(quiz, hostUid) {
  const g = {
    pin: newPin(), hostUid, quizId: quiz.id,
    title: quiz.title, mode: quiz.mode, QS: JSON.parse(JSON.stringify(quiz.questions)),
    phase: 'lobby', qi: -1, openAt: 0, endsAt: 0, timer: null, autoTimer: null, autoAt: 0,
    players: new Map(), hostRes: new Set(), playerRes: new Map(), results: [], hostTimer: null, active: now(),
  };
  games.set(g.pin, g);
  return g;
}
function endGame(g) {
  clearTimer(g);
  g.phase = 'ended';
  for (const set of g.playerRes.values()) for (const r of set) { sse(r, { phase: 'ended' }); r.end(); }
  for (const r of g.hostRes) { sse(r, { phase: 'ended' }); r.end(); }
  games.delete(g.pin);
}

const leaderboard = (g) => [...g.players.values()].sort((a, b) => b.score - a.score || a.joined - b.joined);
const rankOf = (g, id) => leaderboard(g).findIndex((p) => p.id === id) + 1;
const isOnline = (g, p) => { const s = g.playerRes.get(p.id); return !!s && s.size > 0; };
function lanUrls() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const i of list || []) if (i.family === 'IPv4' && !i.internal) out.push(`http://${i.address}:${PORT}`);
  }
  const rank = (u) => (/\/\/192\.168\./.test(u) ? 0 : /\/\/(10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(u) ? 1 : 2);
  return out.sort((a, b) => rank(a) - rank(b));
}
function answeredCount(g) { let n = 0; for (const p of g.players.values()) if (p.answers.has(g.qi)) n++; return n; }
function counts(g, qi = g.qi) {
  const c = g.QS[qi].a.map(() => 0);
  for (const p of g.players.values()) { const a = p.answers.get(qi); if (a) c[a.choice]++; }
  return c;
}

function hostState(g) {
  const s = {
    pin: g.pin, mode: g.mode, phase: g.phase, qi: g.qi, total: g.QS.length, now: now(), title: g.title,
    playerCount: g.players.size, urls: lanUrls(), autoAt: g.autoAt,
  };
  if (g.phase === 'lobby') s.names = [...g.players.values()].map((p) => ({ id: p.id, name: p.name, online: isOnline(g, p) }));
  if (g.phase === 'question' || g.phase === 'reveal') {
    const q = g.QS[g.qi];
    Object.assign(s, { q: q.q, img: q.img || '', a: q.a, time: q.time, double: !!q.double, openAt: g.openAt, endsAt: g.endsAt, answered: answeredCount(g) });
    if (g.phase === 'reveal') { s.correct = q.correct; s.counts = counts(g); s.explain = q.explain || ''; }
  }
  if (g.phase === 'board' || g.phase === 'final') s.top = leaderboard(g).slice(0, 10).map((p) => ({ name: p.name, score: p.score }));
  if (g.phase === 'final' && g.mode === 'poll') {
    s.summary = g.QS.map((q, i) => ({ q: q.q, a: q.a, counts: g.results[i] || q.a.map(() => 0) }));
  }
  return s;
}
function playerState(g, p) {
  const s = { pin: g.pin, mode: g.mode, phase: g.phase, qi: g.qi, total: g.QS.length, now: now(), name: p.name, score: p.score, playerCount: g.players.size, title: g.title };
  if (g.phase === 'question' || g.phase === 'reveal') {
    const q = g.QS[g.qi], a = p.answers.get(g.qi);
    Object.assign(s, { n: q.a.length, time: q.time, double: !!q.double, openAt: g.openAt, endsAt: g.endsAt, answered: a ? a.choice : null });
    // у вікторині гравець бачить лише кольори; у голосуванні — ще й назви варіантів
    if (g.mode === 'poll') s.opts = q.a.map((o) => o.t);
    if (g.phase === 'reveal') {
      if (g.mode === 'poll') s.counts = counts(g);
      else { s.correct = q.correct; s.pts = a && a.choice === q.correct ? a.pts : 0; s.rank = rankOf(g, p.id); }
    }
  }
  if ((g.phase === 'board' || g.phase === 'final') && g.mode === 'quiz') s.rank = rankOf(g, p.id);
  return s;
}

function sse(res, obj) { res.write(`data: ${JSON.stringify(obj)}\n\n`); }
function sendHost(g) { if (!g.hostRes.size) return; const s = hostState(g); for (const r of g.hostRes) sse(r, s); }
function sendPlayer(g, p) { const set = g.playerRes.get(p.id); if (!set) return; const s = playerState(g, p); for (const r of set) sse(r, s); }
function sendAll(g) { g.active = now(); sendHost(g); for (const p of g.players.values()) sendPlayer(g, p); }
function sendHostSoon(g) { if (g.hostTimer) return; g.hostTimer = setTimeout(() => { g.hostTimer = null; sendHost(g); }, 120); }

function clearTimer(g) {
  if (g.timer) clearTimeout(g.timer);
  if (g.autoTimer) clearTimeout(g.autoTimer);
  g.timer = null; g.autoTimer = null; g.autoAt = 0;
}
function autoNext(g, ms) {
  if (g.autoTimer) clearTimeout(g.autoTimer);
  g.autoAt = now() + ms;
  g.autoTimer = setTimeout(() => { g.autoTimer = null; g.autoAt = 0; nextStep(g); }, ms);
}
function beginQuestion(g, i) {
  clearTimer(g);
  g.qi = i; g.phase = 'question';
  const q = g.QS[i];
  g.openAt = now() + (q.read ?? 3) * 1000;
  g.endsAt = q.time ? g.openAt + q.time * 1000 : 0; // 0 — без таймера: чекаємо всіх або кнопку «Далі»
  if (q.time) g.timer = setTimeout(() => endQuestion(g), g.endsAt - now() + GRACE_MS);
  sendAll(g);
}
function endQuestion(g, auto) {
  if (g.phase !== 'question') return;
  clearTimer(g);
  const q = g.QS[g.qi];
  if (g.mode === 'quiz') {
    for (const p of g.players.values()) { const a = p.answers.get(g.qi); if (a && a.choice === q.correct) p.score += a.pts; }
  }
  g.results[g.qi] = counts(g);
  g.phase = 'reveal';
  if (auto === true && g.mode === 'quiz') autoNext(g, REVEAL_AUTO_MS);
  sendAll(g);
}
function nextStep(g) {
  const last = g.qi + 1 >= g.QS.length;
  if (g.phase === 'reveal') {
    clearTimer(g);
    if (g.mode === 'poll') { if (last) { g.phase = 'final'; sendAll(g); } else beginQuestion(g, g.qi + 1); return; }
    g.phase = last ? 'final' : 'board';
    if (g.phase === 'board') autoNext(g, BOARD_AUTO_MS);
    sendAll(g);
  } else if (g.phase === 'board') beginQuestion(g, g.qi + 1);
}
function maybeAllAnswered(g) {
  if (g.phase !== 'question') return;
  const online = [...g.players.values()].filter((p) => isOnline(g, p));
  if (online.length && online.every((p) => p.answers.has(g.qi))) endQuestion(g, true);
}
function submitAnswer(g, p, choice) {
  const t = now(), q = g.QS[g.qi];
  if (g.phase !== 'question' || t < g.openAt || (g.endsAt && t > g.endsAt + GRACE_MS)) return 'closed';
  if (p.answers.has(g.qi)) return 'already';
  if (!Number.isInteger(choice) || choice < 0 || choice >= q.a.length) return 'bad';
  // правильна відповідь: від 1000 (миттєво) до 500 (в останню мить); без таймера — 1000 мінус 10 за кожну секунду (мін. 500); «подвійні бали» — ×2
  const ms = Math.max(t - g.openAt, 0);
  const base = q.time ? 1000 * (1 - Math.min(ms, q.time * 1000) / (q.time * 1000) / 2) : Math.max(500, 1000 - ms / 100);
  const pts = Math.round(base) * (q.double ? 2 : 1);
  p.answers.set(g.qi, { choice, pts });
  sendHostSoon(g);
  maybeAllAnswered(g);
  return 'ok';
}

// ---------- HTTP ----------
const PAGES = { '/': 'index.html', '/join': 'play.html', '/host': 'host.html', '/edit': 'edit.html', '/show': 'show.html', '/qr.js': 'qr.js', '/ui.js': 'ui.js',
  '/brand/emblem.png': 'brand/emblem.png', '/brand/logo.png': 'brand/logo.png', '/brand/logo-wide.png': 'brand/logo-wide.png' };
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.jpg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif',
};
const IMG_TYPES = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' };

function json(res, code, obj, headers) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...(headers || {}) });
  res.end(JSON.stringify(obj));
}
function readRaw(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(new Error('Файл завеликий')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
async function readBody(req, limit = 8192) {
  try { return JSON.parse((await readRaw(req, limit)).toString('utf8') || '{}'); } catch { return {}; }
}
function cookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) { try { out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim()); } catch {} }
  }
  return out;
}
function isHttps(req) {
  return !!req.socket.encrypted || String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
}
const clientIp = (req) => String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || '?';
const cleanName = (s) => String(s || '').replace(/[\u0000-\u001f<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 20);
function sendFile(res, file, type, cache) {
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) return json(res, 404, { error: 'not found' });
    res.writeHead(200, { 'Content-Type': type, 'Content-Length': st.size, 'Cache-Control': cache || 'no-store' });
    fs.createReadStream(file).pipe(res);
  });
}
function playerFromCookie(req) {
  const v = cookies(req)[PLAYER_COOKIE] || '';
  const [pin, id] = v.split('.');
  const g = games.get(pin);
  return g && g.players.get(id) ? { g, p: g.players.get(id) } : null;
}

const TEMPLATE = '﻿Питання,Відповідь 1,Відповідь 2,Відповідь 3,Відповідь 4,Час (сек),Правильна (1-4; порожньо = голосування),Опис 1,Опис 2,Опис 3,Опис 4\r\n'
  + 'Столиця України?,Львів,Київ,Одеса,Харків,20,2,,,,\r\n'
  + 'Скільки днів триває Ханука?,7,8,10,,20,2,,,,\r\n';

async function api(req, res, url, p) {
  const m = req.method, user = userOf(req), ip = clientIp(req);

  // ----- акаунт -----
  if (p === '/api/session' && m === 'GET') {
    if (!user) return json(res, 401, { error: 'not logged in' });
    const mine = Object.values(db.quizzes).filter((z) => z.owner === user.id);
    const sessions = Object.values(db.sessions || {}).filter((x) => x.uid === user.id).length;
    return json(res, 200, { login: user.login, created: user.created, quizzes: mine.length, sessions });
  }
  if ((p === '/api/register' || p === '/api/login') && m === 'POST') {
    if (rateLimited(ip)) return json(res, 429, { error: 'Забагато спроб. Зачекайте хвилину.' });
    const b = await readBody(req);
    const login = String(b.login || '').trim();
    let u;
    if (p === '/api/register') {
      const err = checkLoginAndPassword(login, b.password);
      if (err) return json(res, 400, { error: err });
      if (findUser(login)) return json(res, 409, { error: 'Такий логін уже зайнятий' });
      if (Object.keys(db.users).length >= 5000) return json(res, 429, { error: 'Реєстрацію тимчасово закрито' });
      u = createUser(login, b.password);
      noteFail(ip); // обмежує масову реєстрацію з однієї адреси
    } else {
      u = findUser(login);
      if (!u || !checkPw(u, b.password)) { noteFail(ip); return json(res, 403, { error: 'Невірний логін або пароль' }); }
      loginFails.delete(ip);
    }
    return json(res, 200, { login: u.login }, { 'Set-Cookie': startSession(req, u.id, b.remember !== false) });
  }
  if (p === '/api/logout' && m === 'POST') {
    const t = cookies(req)[SESSION_COOKIE];
    if (t && db.sessions[t]) { delete db.sessions[t]; save(); }
    return json(res, 200, { ok: true }, { 'Set-Cookie': `${SESSION_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax` });
  }
  if (p === '/api/template.csv' && m === 'GET') {
    res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="shablon-vikroryny.csv"' });
    return res.end(TEMPLATE);
  }

  // ----- гра: гравці (без акаунта) -----
  if (p === '/api/game' && m === 'GET') {
    const g = games.get(url.searchParams.get('pin'));
    return g ? json(res, 200, { title: g.title, phase: g.phase }) : json(res, 404, { error: 'Гру з таким PIN не знайдено' });
  }
  if (p === '/api/me' && m === 'GET') {
    const x = playerFromCookie(req);
    if (!x || x.g.pin !== url.searchParams.get('pin')) return json(res, 404, { error: 'no session' });
    return json(res, 200, { id: x.p.id, name: x.p.name });
  }
  if (p === '/api/join' && m === 'POST') {
    const b = await readBody(req);
    const g = games.get(String(b.pin || ''));
    if (!g) return json(res, 404, { error: 'Гру з таким PIN не знайдено', nogame: true });
    const name = cleanName(b.name);
    if (!name) return json(res, 400, { error: "Введіть ім'я" });
    const ck = (pl) => ({ 'Set-Cookie': `${PLAYER_COOKIE}=${g.pin}.${pl.id}; Path=/; Max-Age=${PLAYER_TTL}; HttpOnly; SameSite=Lax${isHttps(req) ? '; Secure' : ''}` });
    const fromCookie = playerFromCookie(req);
    const known = g.players.get(b.id) || (fromCookie && fromCookie.g === g ? fromCookie.p : null);
    if (known) {
      const clash = [...g.players.values()].some((x) => x !== known && x.name.toLowerCase() === name.toLowerCase());
      if (!clash) known.name = name;
      sendHostSoon(g);
      return json(res, 200, { id: known.id, name: known.name }, ck(known));
    }
    if ([...g.players.values()].some((x) => x.name.toLowerCase() === name.toLowerCase())) return json(res, 409, { error: "Таке ім'я вже є, оберіть інше" });
    if (g.players.size >= 1000) return json(res, 429, { error: 'Забагато гравців' });
    const pl = { id: newId(8), name, score: 0, joined: now(), answers: new Map() };
    g.players.set(pl.id, pl);
    sendHostSoon(g);
    return json(res, 200, { id: pl.id, name: pl.name }, ck(pl));
  }
  if (p === '/api/answer' && m === 'POST') {
    const b = await readBody(req);
    const g = games.get(String(b.pin || ''));
    const pl = g && g.players.get(b.id);
    if (!pl) return json(res, 404, { error: 'unknown player' });
    const r = submitAnswer(g, pl, b.choice);
    return json(res, r === 'ok' ? 200 : 409, { result: r });
  }

  // ----- далі лише для тих, хто увійшов -----
  if (!user) return json(res, 401, { error: 'Потрібно увійти' });

  if (p === '/api/account' && m === 'POST') {
    if (rateLimited(ip)) return json(res, 429, { error: 'Забагато спроб. Зачекайте хвилину.' });
    const b = await readBody(req);
    if (!checkPw(user, b.current)) { noteFail(ip); return json(res, 403, { error: 'Поточний пароль невірний' }); }
    const login = String(b.login ?? user.login).trim();
    const password = b.password ? String(b.password) : null;
    const err = checkLoginAndPassword(login, password ?? 'xxxxxx');
    if (err) return json(res, 400, { error: err });
    const other = findUser(login);
    if (other && other.id !== user.id) return json(res, 409, { error: 'Такий логін уже зайнятий' });
    user.login = login;
    if (password) {
      Object.assign(user, hashPw(password));
      // вийти з усіх інших пристроїв
      const mine = cookies(req)[SESSION_COOKIE];
      for (const [t, s] of Object.entries(db.sessions)) if (s.uid === user.id && t !== mine) delete db.sessions[t];
    }
    save();
    return json(res, 200, { login: user.login });
  }

  if (p === '/api/img' && m === 'POST') {
    const ext = IMG_TYPES[String(req.headers['content-type'] || '').split(';')[0].trim()];
    if (!ext) return json(res, 415, { error: 'Підтримуються JPG, PNG, WebP, GIF' });
    let buf;
    try { buf = await readRaw(req, 8 * 1024 * 1024); } catch { return json(res, 413, { error: 'Зображення до 8 МБ' }); }
    const name = newId(12) + '.' + ext;
    fs.writeFileSync(path.join(IMG_DIR, name), buf);
    return json(res, 200, { name });
  }

  if (p === '/api/import' && m === 'POST') {
    try { return json(res, 200, await importFrom(req, url)); } catch (e) { return json(res, 400, { error: e.message }); }
  }

  if (p === '/api/quizzes' && m === 'GET') {
    const list = Object.values(db.quizzes).filter((z) => z.owner === user.id).sort((a, b) => b.updated - a.updated).map(quizSummary);
    return json(res, 200, { quizzes: list });
  }
  if (p === '/api/quizzes' && m === 'POST') {
    const b = await readBody(req, 1024 * 1024);
    let clean;
    try { clean = validateQuiz(b); } catch (e) { return json(res, 400, { error: e.message }); }
    if (Object.values(db.quizzes).filter((z) => z.owner === user.id).length >= 300) return json(res, 429, { error: 'Забагато вікторин' });
    const id = newId(8);
    db.quizzes[id] = { id, owner: user.id, ...clean, created: now(), updated: now() };
    save();
    return json(res, 200, { id });
  }
  let mm = p.match(/^\/api\/quizzes\/([a-f0-9]{16})(\/copy)?$/);
  if (mm) {
    const z = db.quizzes[mm[1]];
    if (!z || z.owner !== user.id) return json(res, 404, { error: 'Вікторину не знайдено' });
    if (mm[2] && m === 'POST') {
      const id = newId(8);
      db.quizzes[id] = { ...JSON.parse(JSON.stringify(z)), id, title: (z.title + ' (копія)').slice(0, 100), created: now(), updated: now() };
      save();
      return json(res, 200, { id });
    }
    if (m === 'GET') return json(res, 200, { id: z.id, title: z.title, mode: z.mode, questions: z.questions });
    if (m === 'PUT') {
      const b = await readBody(req, 1024 * 1024);
      let clean;
      try { clean = validateQuiz(b); } catch (e) { return json(res, 400, { error: e.message }); }
      Object.assign(z, clean, { updated: now() });
      save();
      return json(res, 200, { ok: true });
    }
    if (m === 'DELETE') { delete db.quizzes[z.id]; save(); return json(res, 200, { ok: true }); }
  }

  // ----- ведучий -----
  if (p === '/api/games' && m === 'POST') {
    const b = await readBody(req);
    const z = db.quizzes[b.quizId];
    if (!z || z.owner !== user.id) return json(res, 404, { error: 'Вікторину не знайдено' });
    if (z.mode === 'slides') return json(res, 400, { error: 'Презентацію показують без гри: кнопка «Показати»' });
    if ([...games.values()].filter((x) => x.hostUid === user.id).length >= 10) return json(res, 429, { error: 'Забагато відкритих ігор: завершіть якусь' });
    const g = createGame(z, user.id);
    return json(res, 200, { pin: g.pin });
  }
  mm = p.match(/^\/api\/games\/(\d{6})\/(\w+)$/);
  if (mm && m === 'POST') {
    const g = games.get(mm[1]), act = mm[2];
    if (!g || g.hostUid !== user.id) return json(res, 404, { error: 'Гру не знайдено' });
    if (act === 'start' && g.phase === 'lobby' && g.players.size) beginQuestion(g, 0);
    else if (act === 'reveal') endQuestion(g);
    else if (act === 'next') { if (g.phase === 'question') endQuestion(g); else nextStep(g); }
    else if (act === 'end') endGame(g);
    else if (act === 'again') {
      // нова гра з тією ж вікториною: новий PIN, гравці й бали стерті
      const z = db.quizzes[g.quizId];
      endGame(g);
      if (!z) return json(res, 404, { error: 'Вікторину видалено' });
      return json(res, 200, { pin: createGame(z, user.id).pin });
    }
    else if (act === 'kick') {
      const b = await readBody(req);
      const pl = g.players.get(b.id);
      if (pl && g.phase === 'lobby') {
        g.players.delete(pl.id);
        for (const r of g.playerRes.get(pl.id) || []) { sse(r, { phase: 'kicked' }); r.end(); }
        g.playerRes.delete(pl.id);
        sendHost(g);
      }
    }
    return json(res, 200, { ok: true });
  }
  return json(res, 404, { error: 'not found' });
}

function events(req, res, url) {
  const g = games.get(url.searchParams.get('pin'));
  if (!g) return json(res, 404, { error: 'no game' });
  const role = url.searchParams.get('role');
  let pl = null;
  if (role === 'host') {
    const u = userOf(req);
    if (!u || u.id !== g.hostUid) return json(res, 403, { error: 'forbidden' });
  } else {
    pl = g.players.get(url.searchParams.get('id'));
    if (!pl) return json(res, 404, { error: 'unknown player' });
  }
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.write('retry: 1500\n\n');
  g.active = now();
  if (role === 'host') {
    g.hostRes.add(res);
    sse(res, hostState(g));
    req.on('close', () => g.hostRes.delete(res));
  } else {
    if (!g.playerRes.has(pl.id)) g.playerRes.set(pl.id, new Set());
    g.playerRes.get(pl.id).add(res);
    sse(res, playerState(g, pl));
    sendHostSoon(g);
    req.on('close', () => {
      const set = g.playerRes.get(pl.id);
      if (set) { set.delete(res); if (!set.size) g.playerRes.delete(pl.id); }
      sendHostSoon(g);
      maybeAllAnswered(g);
    });
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  try {
    if (p === '/events' && req.method === 'GET') return events(req, res, url);
    if (p.startsWith('/api/')) return await api(req, res, url, p);
    if (req.method === 'GET' && p.startsWith('/img/')) {
      const name = p.slice(5);
      if (!IMG_RE.test(name)) return json(res, 404, { error: 'not found' });
      return sendFile(res, path.join(IMG_DIR, name), TYPES['.' + name.split('.').pop()], 'public, max-age=31536000, immutable');
    }
    if (req.method === 'GET' && PAGES[p]) return sendFile(res, path.join(PUBLIC, PAGES[p]), TYPES[path.extname(PAGES[p])]);
    json(res, 404, { error: 'not found' });
  } catch (e) {
    console.error(e);
    if (!res.headersSent) json(res, 500, { error: 'Помилка сервера' });
  }
});

setInterval(() => {
  for (const g of games.values()) {
    for (const r of g.hostRes) r.write(': ping\n\n');
    for (const set of g.playerRes.values()) for (const r of set) r.write(': ping\n\n');
    if (now() - g.active > GAME_IDLE_MS) endGame(g);
  }
}, 15000);
setInterval(cleanupSessions, 3600 * 1000);

cleanupSessions();
seedUsers();
server.listen(PORT, '0.0.0.0', () => {
  console.log(`\n  Вікторина: http://localhost:${PORT}`);
  console.log(`  Дані: ${DATA_DIR} (акаунтів: ${Object.keys(db.users).length}, вікторин: ${Object.keys(db.quizzes).length})`);
  const urls = lanUrls();
  if (urls.length) console.log(`  У локальній мережі: ${urls[0]}`);
  console.log('');
});
