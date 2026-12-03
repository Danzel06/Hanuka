'use strict';
// Жива вікторина (аналог Kahoot). Без залежностей: node server.js
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

// необов'язковий файл .env (KEY=VALUE), не потрапляє в git
try {
  for (const line of fs.readFileSync(path.join(__dirname, '.env'), 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
} catch { /* .env немає — це нормально */ }

const PORT = Number(process.env.PORT) || 3000;
let ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
let passwordGenerated = false;
if (!ADMIN_PASSWORD) { ADMIN_PASSWORD = crypto.randomBytes(5).toString('hex'); passwordGenerated = true; }
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest();
const ADMIN_HASH = sha(ADMIN_PASSWORD);

// Секретна адреса редактора питань: /<ADMIN_PATH> (також потребує пароль)
let ADMIN_SLUG = String(process.env.ADMIN_PATH || '').replace(/^\/+|\/+$/g, '');
let slugGenerated = false;
if (!/^[A-Za-z0-9_-]{8,}$/.test(ADMIN_SLUG)) { ADMIN_SLUG = 'edit-' + crypto.randomBytes(8).toString('hex'); slugGenerated = true; }

// Питання: збережені правки (DATA_DIR/questions.json) мають перевагу над questions.json із репозиторію
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const OVERRIDE = path.join(DATA_DIR, 'questions.json');
const BUNDLED = path.join(__dirname, 'questions.json');
const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
let DATA, usingSaved = false;
try { DATA = readJson(OVERRIDE); usingSaved = true; } catch { DATA = readJson(BUNDLED); }
const QS = DATA.questions;
const READ_MS = DATA.readMs ?? 3000; // пауза, щоб прочитати питання, перш ніж відкриються відповіді
const REVEAL_AUTO_MS = 5000; // скільки показуємо правильну відповідь, якщо всі вже відповіли
const BOARD_AUTO_MS = 3000; // скільки показуємо таблицю балів до наступного питання
const GRACE_MS = 400; // запас на затримку мережі після кінця таймера
const HOST_COOKIE = 'qhost', PLAYER_COOKIE = 'qpid';
const HOST_TTL = 12 * 3600, PLAYER_TTL = 2 * 24 * 3600; // секунди

// ---------- стан гри ----------
let phase = 'closed'; // closed (гравців ще не пускаємо) | lobby | question | reveal | board | final
let qi = -1;
let openAt = 0;
let endsAt = 0;
let timer = null;
let autoTimer = null, autoAt = 0;
const players = new Map(); // id -> {id,name,score,joined,answers:Map(qi -> {choice,pts})}
const hostRes = new Set();
const playerRes = new Map(); // id -> Set(res)
const hostSessions = new Set(); // токени ведучого після входу з паролем
const adminSessions = new Set(); // токени редактора питань (окремий вхід)
const loginFails = new Map(); // ip -> {n, until}

const now = () => Date.now();

function leaderboard() {
  return [...players.values()].sort((a, b) => b.score - a.score || a.joined - b.joined);
}
function rankOf(id) {
  return leaderboard().findIndex((p) => p.id === id) + 1;
}
function isOnline(p) {
  const s = playerRes.get(p.id);
  return !!s && s.size > 0;
}
function lanUrls() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const i of list || []) {
      if (i.family === 'IPv4' && !i.internal) out.push(`http://${i.address}:${PORT}`);
    }
  }
  // VPN-адреси (наприклад 26.x від Radmin/Hamachi) — в кінець, домашній Wi-Fi (192.168.x) — першим
  const rank = (u) => (/\/\/192\.168\./.test(u) ? 0 : /\/\/(10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(u) ? 1 : 2);
  return out.sort((a, b) => rank(a) - rank(b));
}

function answeredCount() {
  let n = 0;
  for (const p of players.values()) if (p.answers.has(qi)) n++;
  return n;
}
function counts() {
  const q = QS[qi];
  const c = q.a.map(() => 0);
  for (const p of players.values()) {
    const a = p.answers.get(qi);
    if (a) c[a.choice]++;
  }
  return c;
}

function hostState() {
  const s = {
    phase, qi, total: QS.length, now: now(), title: DATA.title,
    playerCount: players.size, urls: lanUrls(), autoAt,
  };
  if (phase === 'lobby') {
    s.names = [...players.values()].map((p) => ({ id: p.id, name: p.name, online: isOnline(p) }));
  }
  if (phase === 'question' || phase === 'reveal') {
    const q = QS[qi];
    Object.assign(s, {
      q: q.q, a: q.a, time: q.time, double: !!q.double,
      openAt, endsAt, answered: answeredCount(),
    });
    if (phase === 'reveal') {
      s.correct = q.correct;
      s.counts = counts();
      s.explain = q.explain || '';
    }
  }
  if (phase === 'board' || phase === 'final') {
    s.top = leaderboard().slice(0, 10).map((p) => ({ name: p.name, score: p.score }));
  }
  return s;
}

function playerState(p) {
  const s = {
    phase, qi, total: QS.length, now: now(), name: p.name, score: p.score,
    playerCount: players.size,
  };
  if (phase === 'question' || phase === 'reveal') {
    const q = QS[qi];
    const a = p.answers.get(qi);
    Object.assign(s, {
      n: q.a.length, time: q.time, double: !!q.double, openAt, endsAt,
      answered: a ? a.choice : null, // тексту питання й варіантів гравець не отримує
    });
    if (phase === 'reveal') {
      s.correct = q.correct;
      s.pts = a && a.choice === q.correct ? a.pts : 0;
      s.rank = rankOf(p.id);
    }
  }
  if (phase === 'board' || phase === 'final') s.rank = rankOf(p.id);
  return s;
}

function sse(res, obj) {
  res.write(`data: ${JSON.stringify(obj)}\n\n`);
}
function sendHost() {
  if (!hostRes.size) return;
  const s = hostState();
  for (const r of hostRes) sse(r, s);
}
function sendPlayer(p) {
  const set = playerRes.get(p.id);
  if (!set) return;
  const s = playerState(p);
  for (const r of set) sse(r, s);
}
function sendAll() {
  sendHost();
  for (const p of players.values()) sendPlayer(p);
}
let hostTimer = null;
function sendHostSoon() {
  if (hostTimer) return;
  hostTimer = setTimeout(() => { hostTimer = null; sendHost(); }, 120);
}

// ---------- ігровий цикл ----------
function clearTimer() {
  if (timer) clearTimeout(timer);
  timer = null;
  if (autoTimer) clearTimeout(autoTimer);
  autoTimer = null; autoAt = 0;
}
function autoNext(ms) {
  if (autoTimer) clearTimeout(autoTimer);
  autoAt = now() + ms;
  autoTimer = setTimeout(() => { autoTimer = null; autoAt = 0; nextStep(); }, ms);
}
function beginQuestion(i) {
  clearTimer();
  qi = i;
  phase = 'question';
  const q = QS[qi];
  openAt = now() + READ_MS;
  endsAt = openAt + q.time * 1000;
  timer = setTimeout(endQuestion, endsAt - now() + GRACE_MS);
  sendAll();
}
function endQuestion(auto) {
  if (phase !== 'question') return;
  clearTimer();
  const q = QS[qi];
  for (const p of players.values()) {
    const a = p.answers.get(qi);
    if (a && a.choice === q.correct) p.score += a.pts;
  }
  phase = 'reveal';
  if (auto === true) autoNext(REVEAL_AUTO_MS);
  sendAll();
}
function nextStep() {
  if (phase === 'reveal') {
    // після відповіді — окремий екран з таблицею балів (після останнього питання одразу підсумки)
    clearTimer();
    phase = qi + 1 < QS.length ? 'board' : 'final';
    if (phase === 'board') autoNext(BOARD_AUTO_MS);
    sendAll();
  } else if (phase === 'board') beginQuestion(qi + 1);
}
function resetGame() {
  clearTimer();
  phase = 'lobby';
  qi = -1;
  for (const p of players.values()) { p.score = 0; p.answers = new Map(); }
  sendAll();
}
function maybeAllAnswered() {
  if (phase !== 'question') return;
  const online = [...players.values()].filter(isOnline);
  if (online.length && online.every((p) => p.answers.has(qi))) endQuestion(true);
}

function submitAnswer(p, choice) {
  const t = now();
  const q = QS[qi];
  if (phase !== 'question' || t < openAt) return 'closed';
  if (p.answers.has(qi)) return 'already';
  if (!Number.isInteger(choice) || choice < 0 || choice >= q.a.length) return 'bad';
  const ms = Math.min(Math.max(t - openAt, 0), q.time * 1000);
  // Правильна відповідь: від 1000 (миттєво) до 500 (в останню мить); фінал — ×2
  const pts = Math.round(1000 * (1 - ms / (q.time * 1000) / 2)) * (q.double ? 2 : 1);
  p.answers.set(qi, { choice, pts });
  sendHostSoon();
  maybeAllAnswered();
  return 'ok';
}

// ---------- HTTP ----------
const PUBLIC = path.join(__dirname, 'public');
const FILES = { '/': 'play.html', '/host': 'host.html', '/qr.js': 'qr.js' };
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8' };

function json(res, code, obj, headers) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...(headers || {}) });
  res.end(JSON.stringify(obj));
}
function readBody(req, limit = 4096) {
  return new Promise((resolve) => {
    let b = '';
    req.on('data', (c) => { b += c; if (b.length > limit) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(b || '{}')); } catch { resolve({}); } });
    req.on('error', () => resolve({}));
  });
}
function cookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
function isHttps(req) {
  return !!req.socket.encrypted || String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
}
function setCookie(req, name, value, maxAge, strict) {
  return `${name}=${encodeURIComponent(value)}; Path=/; Max-Age=${maxAge}; HttpOnly; SameSite=${strict ? 'Strict' : 'Lax'}${isHttps(req) ? '; Secure' : ''}`;
}
function hostOk(req) {
  return hostSessions.has(cookies(req)[HOST_COOKIE]);
}
function clientIp(req) {
  return String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || '?';
}
function cleanName(s) {
  return String(s || '').replace(/[\u0000-\u001f<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 20);
}

const ADMIN_COOKIE = 'qadm';

// вхід за паролем (однаковий для ведучого й редактора, але сесії окремі)
async function doLogin(req, res, sessions, cookieName) {
  const ip = clientIp(req), f = loginFails.get(ip);
  if (f && f.until > now()) return json(res, 429, { error: 'Забагато спроб. Зачекайте хвилину.' });
  const b = await readBody(req);
  if (crypto.timingSafeEqual(sha(b.password), ADMIN_HASH)) {
    loginFails.delete(ip);
    const token = crypto.randomBytes(24).toString('hex');
    sessions.add(token);
    return json(res, 200, { ok: true }, { 'Set-Cookie': setCookie(req, cookieName, token, HOST_TTL, true) });
  }
  const n = (f ? f.n : 0) + 1;
  loginFails.set(ip, n >= 5 ? { n: 0, until: now() + 60000 } : { n, until: 0 });
  return json(res, 403, { error: 'Невірний пароль' });
}

// перевірка питань із редактора
function validateQuiz(b) {
  const fail = (m) => { throw new Error(m); };
  if (!b || !Array.isArray(b.questions) || b.questions.length < 1 || b.questions.length > 100) fail('Має бути від 1 до 100 питань');
  const title = String(b.title || '').trim().slice(0, 100) || 'Вікторина';
  const questions = b.questions.map((x, i) => {
    const n = i + 1, q = String(x.q ?? '').trim();
    if (!q || q.length > 300) fail(`Питання ${n}: текст від 1 до 300 символів`);
    if (!Array.isArray(x.a) || x.a.length < 2 || x.a.length > 4) fail(`Питання ${n}: потрібно від 2 до 4 варіантів`);
    const a = x.a.map((t) => String(t ?? '').trim());
    if (a.some((t) => !t || t.length > 150)) fail(`Питання ${n}: кожен варіант від 1 до 150 символів`);
    if (!Number.isInteger(x.correct) || x.correct < 0 || x.correct >= a.length) fail(`Питання ${n}: позначте правильну відповідь`);
    if (!Number.isInteger(x.time) || x.time < 5 || x.time > 120) fail(`Питання ${n}: час від 5 до 120 секунд`);
    const out = { q, a, correct: x.correct, time: x.time };
    if (x.double === true) out.double = true;
    const explain = String(x.explain ?? '').trim();
    if (explain.length > 500) fail(`Питання ${n}: пояснення до 500 символів`);
    if (explain) out.explain = explain;
    return out;
  });
  return { title, readMs: DATA.readMs ?? 3000, questions };
}
function applyQuiz(d) {
  DATA.title = d.title;
  DATA.readMs = d.readMs;
  QS.length = 0;
  QS.push(...d.questions);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;

  if (req.method === 'GET' && p === '/events') {
    const role = url.searchParams.get('role');
    let pl = null;
    if (role === 'host') {
      if (!hostOk(req)) return json(res, 403, { error: 'forbidden' });
    } else {
      pl = players.get(url.searchParams.get('id'));
      if (!pl) return json(res, 404, { error: 'unknown player' });
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache',
      Connection: 'keep-alive', 'X-Accel-Buffering': 'no',
    });
    res.write('retry: 1500\n\n');
    if (role === 'host') {
      hostRes.add(res);
      sse(res, hostState());
      req.on('close', () => hostRes.delete(res));
    } else {
      if (!playerRes.has(pl.id)) playerRes.set(pl.id, new Set());
      playerRes.get(pl.id).add(res);
      sse(res, playerState(pl));
      sendHostSoon();
      req.on('close', () => {
        const set = playerRes.get(pl.id);
        if (set) { set.delete(res); if (!set.size) playerRes.delete(pl.id); }
        sendHostSoon();
        maybeAllAnswered();
      });
    }
    return;
  }

  // публічний статус: чи відкрито гру для гравців
  if (req.method === 'GET' && p === '/api/status') {
    return json(res, 200, { open: phase !== 'closed', title: DATA.title });
  }
  // «хто я» за кукі — щоб оновлення сторінки не викидало з гри
  if (req.method === 'GET' && p === '/api/me') {
    const pl = players.get(cookies(req)[PLAYER_COOKIE]);
    if (!pl) return json(res, 404, { error: 'no session' });
    return json(res, 200, { id: pl.id, name: pl.name });
  }

  if (req.method === 'POST' && p === '/api/join') {
    const b = await readBody(req);
    const name = cleanName(b.name);
    if (!name) return json(res, 400, { error: "Введіть ім'я" });
    const known = players.get(b.id) || players.get(cookies(req)[PLAYER_COOKIE]);
    const ck = (pl) => ({ 'Set-Cookie': setCookie(req, PLAYER_COOKIE, pl.id, PLAYER_TTL, false) });
    if (known) {
      known.name = name; sendHostSoon();
      return json(res, 200, { id: known.id, name: known.name }, ck(known));
    }
    if (phase === 'closed') return json(res, 403, { error: 'Гра ще не почалась', closed: true });
    const taken = [...players.values()].some((x) => x.name.toLowerCase() === name.toLowerCase());
    if (taken) return json(res, 409, { error: "Таке ім'я вже є, оберіть інше" });
    if (players.size >= 1000) return json(res, 429, { error: 'Забагато гравців' });
    const pl = { id: crypto.randomBytes(8).toString('hex'), name, score: 0, joined: now(), answers: new Map() };
    players.set(pl.id, pl);
    sendHostSoon();
    return json(res, 200, { id: pl.id, name: pl.name }, ck(pl));
  }

  if (req.method === 'POST' && p === '/api/answer') {
    const b = await readBody(req);
    const pl = players.get(b.id);
    if (!pl) return json(res, 404, { error: 'unknown player' });
    const r = submitAnswer(pl, b.choice);
    return json(res, r === 'ok' ? 200 : 409, { result: r });
  }

  if (p.startsWith('/api/host/')) {
    const act = p.slice('/api/host/'.length);
    if (act === 'login' && req.method === 'POST') return doLogin(req, res, hostSessions, HOST_COOKIE);
    if (!hostOk(req)) return json(res, 403, { error: 'forbidden' });
    if (act === 'check') return json(res, 200, { ok: true });
    if (req.method !== 'POST') return json(res, 405, {});
    if (act === 'open' && phase === 'closed') { phase = 'lobby'; sendAll(); }
    else if (act === 'start' && phase === 'lobby' && players.size) beginQuestion(0);
    else if (act === 'reveal') endQuestion();
    else if (act === 'next') nextStep();
    else if (act === 'reset') resetGame();
    else if (act === 'kick') {
      const b = await readBody(req);
      const pl = players.get(b.id);
      if (pl && phase === 'lobby') {
        players.delete(pl.id);
        for (const r of playerRes.get(pl.id) || []) r.end();
        playerRes.delete(pl.id);
        sendHost();
      }
    }
    return json(res, 200, { ok: true });
  }

  // ----- редактор питань (секретна адреса + пароль) -----
  if (req.method === 'GET' && p === '/' + ADMIN_SLUG) {
    res.writeHead(200, { 'Content-Type': TYPES['.html'], 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' });
    return fs.createReadStream(path.join(PUBLIC, 'admin.html')).pipe(res);
  }
  if (p.startsWith('/api/admin/')) {
    const act = p.slice('/api/admin/'.length);
    if (act === 'login' && req.method === 'POST') return doLogin(req, res, adminSessions, ADMIN_COOKIE);
    if (!adminSessions.has(cookies(req)[ADMIN_COOKIE])) return json(res, 403, { error: 'forbidden' });
    if (act === 'questions' && req.method === 'GET') {
      return json(res, 200, { title: DATA.title, questions: QS, saved: usingSaved, editable: phase === 'closed' || phase === 'lobby' });
    }
    if (phase !== 'closed' && phase !== 'lobby') {
      return json(res, 409, { error: 'Гра йде. Редагувати питання можна, поки гру не розпочато (або після «Нова гра»).' });
    }
    if (act === 'questions' && req.method === 'PUT') {
      const b = await readBody(req, 512 * 1024);
      let clean;
      try { clean = validateQuiz(b); } catch (e) { return json(res, 400, { error: e.message }); }
      try {
        fs.mkdirSync(DATA_DIR, { recursive: true });
        const tmp = OVERRIDE + '.tmp';
        fs.writeFileSync(tmp, JSON.stringify(clean, null, 2));
        fs.renameSync(tmp, OVERRIDE);
      } catch (e) { return json(res, 500, { error: 'Не вдалося зберегти файл: ' + e.message }); }
      applyQuiz(clean); usingSaved = true; sendAll();
      return json(res, 200, { ok: true, count: QS.length });
    }
    if (act === 'reset' && req.method === 'POST') {
      try { fs.unlinkSync(OVERRIDE); } catch { /* файлу й не було */ }
      applyQuiz(readJson(BUNDLED)); usingSaved = false; sendAll();
      return json(res, 200, { ok: true, title: DATA.title, questions: QS });
    }
    return json(res, 404, { error: 'not found' });
  }

  if (req.method === 'GET' && FILES[p]) {
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(FILES[p])] || 'text/plain', 'Cache-Control': 'no-store' });
    return fs.createReadStream(path.join(PUBLIC, FILES[p])).pipe(res);
  }
  json(res, 404, { error: 'not found' });
});

setInterval(() => {
  for (const r of hostRes) r.write(': ping\n\n');
  for (const set of playerRes.values()) for (const r of set) r.write(': ping\n\n');
}, 15000);

server.listen(PORT, '0.0.0.0', () => {
  console.log(`\n  ${DATA.title}\n`);
  console.log(`  Ведучий (відкрийте на великому екрані):`);
  console.log(`    http://localhost:${PORT}/host`);
  console.log(passwordGenerated
    ? `    пароль (випадковий, новий при кожному запуску): ${ADMIN_PASSWORD}\n    Щоб задати свій — змінна ADMIN_PASSWORD або файл .env\n`
    : '    пароль: із ADMIN_PASSWORD\n');
  console.log(`  Редактор питань (секретна адреса, теж за паролем):`);
  console.log(`    http://localhost:${PORT}/${ADMIN_SLUG}${slugGenerated ? '   (випадкова; щоб зафіксувати — змінна ADMIN_PATH)' : ''}`);
  console.log(`    питання: ${usingSaved ? 'збережені правки з ' + OVERRIDE : 'questions.json з репозиторію'}\n`);
  console.log(`  Гравці (посилання для телефонів, та сама Wi-Fi мережа):`);
  const urls = lanUrls();
  (urls.length ? urls : [`http://localhost:${PORT}`]).forEach((u) => console.log(`    ${u}`));
  console.log('');
});
