// 멤버 전용 실시간 채팅 서버 (Node.js + WebSocket)
// - 관리자(ADMIN_PASSWORD)가 닉네임 + 접속 코드를 할당하고, 멤버는 그 계정으로만 입장해요.
// - DATABASE_URL(Postgres)이 있으면 DB에, 없으면 파일에 저장해요. (Render 무료는 파일이 재시작 때 사라져요)
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '1029'; // 환경 변수 ADMIN_PASSWORD로 바꿀 수 있어요
// 로그인 토큰 서명 키: 비밀번호와 무관한 값으로 만들어요 (짧은 비밀번호로 위조하지 못하게)
const SECRET = (() => {
  if (process.env.SESSION_SECRET) return process.env.SESSION_SECRET;
  if (process.env.DATABASE_URL) return crypto.createHash('sha256').update('chat-secret:' + process.env.DATABASE_URL).digest('hex');
  const f = path.join(__dirname, 'secret.key');
  try { return fs.readFileSync(f, 'utf8').trim(); } catch {}
  const k = crypto.randomBytes(32).toString('hex');
  try { fs.writeFileSync(f, k); } catch {}
  return k;
})();
const ADMIN_NICK = '관리자';
const TOKEN_TTL = 30 * 24 * 3600 * 1000;
const HISTORY = 100, MAX_TEXT = 500, MIN_INTERVAL = 400;
const NICK_RE = /^[0-9A-Za-z가-힣_\-]{2,12}$/;

if (!process.env.ADMIN_PASSWORD) console.warn('⚠️  ADMIN_PASSWORD 환경 변수가 없어 기본값을 쓰고 있어요. 코드가 공개되지 않게 주의하세요.');

/* ---------- 암호/토큰 ---------- */
const sha = s => crypto.createHash('sha256').update(String(s)).digest();
const safeEq = (a, b) => crypto.timingSafeEqual(sha(a), sha(b));
const hashCode = (code, salt) => crypto.scryptSync(code, salt, 32).toString('hex');
function newHash(code) { const salt = crypto.randomBytes(16).toString('hex'); return { salt, hash: hashCode(code, salt) }; }
function checkCode(code, acc) { return safeEq(hashCode(code, acc.salt), acc.hash); }
function sign(p) {
  const body = Buffer.from(JSON.stringify(p)).toString('base64url');
  return body + '.' + crypto.createHmac('sha256', SECRET).update(body).digest('base64url');
}
function verify(t) {
  if (typeof t !== 'string') return null;
  const [body, sig] = t.split('.');
  if (!body || !sig) return null;
  const exp = crypto.createHmac('sha256', SECRET).update(body).digest('base64url');
  if (!safeEq(sig, exp)) return null;
  try { const p = JSON.parse(Buffer.from(body, 'base64url').toString()); return p.exp > Date.now() ? p : null; } catch { return null; }
}

/* ---------- 저장소 ---------- */
function fileStore() {
  const AF = path.join(__dirname, 'accounts.json'), MF = path.join(__dirname, 'messages.jsonl');
  let accounts = {}, messages = [];
  try { accounts = JSON.parse(fs.readFileSync(AF, 'utf8')); } catch {}
  try { messages = fs.readFileSync(MF, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).slice(-1000); } catch {}
  const save = () => fs.writeFile(AF, JSON.stringify(accounts), () => {});
  return {
    kind: 'file',
    async getAccount(k) { return accounts[k] || null; },
    async listAccounts() { return Object.values(accounts).map(a => ({ nick: a.nick, created: a.created })); },
    async putAccount(a) { accounts[a.key] = a; save(); },
    async delAccount(k) { delete accounts[k]; save(); },
    async addMessage(m) { messages.push(m); if (messages.length > 1000) messages.shift(); fs.appendFile(MF, JSON.stringify(m) + '\n', () => {}); },
    async recent(n) { return messages.slice(-n); }
  };
}
async function pgStore(url) {
  const { Pool } = require('pg');
  const local = /localhost|127\.0\.0\.1/.test(url) || process.env.PGSSL === 'disable';
  const pool = new Pool({ connectionString: url, ssl: local ? false : { rejectUnauthorized: false } });
  await pool.query('CREATE TABLE IF NOT EXISTS accounts(key TEXT PRIMARY KEY, nick TEXT NOT NULL, salt TEXT NOT NULL, hash TEXT NOT NULL, created BIGINT NOT NULL)');
  await pool.query('CREATE TABLE IF NOT EXISTS messages(id TEXT PRIMARY KEY, uid TEXT NOT NULL, text TEXT NOT NULL, ts BIGINT NOT NULL)');
  const toAcc = r => r && { key: r.key, nick: r.nick, salt: r.salt, hash: r.hash, created: Number(r.created) };
  return {
    kind: 'postgres',
    async getAccount(k) { return toAcc((await pool.query('SELECT * FROM accounts WHERE key=$1', [k])).rows[0]); },
    async listAccounts() { return (await pool.query('SELECT nick, created FROM accounts ORDER BY created')).rows.map(r => ({ nick: r.nick, created: Number(r.created) })); },
    async putAccount(a) {
      await pool.query('INSERT INTO accounts(key,nick,salt,hash,created) VALUES($1,$2,$3,$4,$5) ON CONFLICT (key) DO UPDATE SET salt=EXCLUDED.salt, hash=EXCLUDED.hash',
        [a.key, a.nick, a.salt, a.hash, a.created]);
    },
    async delAccount(k) { await pool.query('DELETE FROM accounts WHERE key=$1', [k]); },
    async addMessage(m) { await pool.query('INSERT INTO messages(id,uid,text,ts) VALUES($1,$2,$3,$4)', [m.id, m.name, m.text, m.ts]); },
    async recent(n) {
      const r = await pool.query('SELECT id, uid, text, ts FROM messages ORDER BY ts DESC LIMIT $1', [n]);
      return r.rows.reverse().map(x => ({ id: x.id, name: x.uid, text: x.text, ts: Number(x.ts) }));
    }
  };
}
let store;

/* ---------- 인증 ---------- */
const adminVer = () => sha(ADMIN_PASSWORD).toString('hex').slice(0, 8);
const adminFail = { n: 0, reset: 0 }; // 관리자 로그인 실패는 접속 위치와 상관없이 전체에서 5회까지만
const adminLocked = () => adminFail.reset > Date.now() && adminFail.n >= 5;
function adminFailed() { const now = Date.now(); if (adminFail.reset < now) { adminFail.n = 0; adminFail.reset = now + 15 * 60000; } adminFail.n++; }
const isAdminNick = n => n === ADMIN_NICK || n.toLowerCase() === 'admin';
async function authToken(token) {
  const p = verify(token);
  if (!p) return null;
  if (p.admin) return p.v === adminVer() ? { nick: ADMIN_NICK, admin: true } : null; // 비밀번호를 바꾸면 기존 관리자 로그인은 무효
  const acc = await store.getAccount(String(p.nick).toLowerCase());
  if (!acc || acc.hash.slice(0, 8) !== p.v) return null; // 삭제됐거나 코드가 재발급된 경우
  return { nick: acc.nick, admin: false };
}
const authReq = req => authToken((req.headers.authorization || '').replace(/^Bearer /, ''));

const fails = new Map();
const limited = ip => { const f = fails.get(ip); return !!f && f.reset > Date.now() && f.n >= 10; };
function fail(ip) {
  const now = Date.now(); let f = fails.get(ip);
  if (!f || f.reset < now) f = { n: 0, reset: now + 600000 };
  f.n++; fails.set(ip, f); if (fails.size > 5000) fails.clear();
}
const clientIp = req => (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress;

/* ---------- HTTP ---------- */
const json = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(obj)); };
function readBody(req) {
  return new Promise((ok, no) => {
    let d = '';
    req.on('data', c => { d += c; if (d.length > 4096) { req.destroy(); no(new Error('big')); } });
    req.on('end', () => { try { ok(d ? JSON.parse(d) : {}); } catch (e) { no(e); } });
    req.on('error', no);
  });
}
function kick(key) { for (const c of wss.clients) if (c.nick && c.nick.toLowerCase() === key) c.close(4001, 'revoked'); }

async function api(req, res, url) {
  try {
    if (url === '/api/login' && req.method === 'POST') {
      const ip = clientIp(req);
      if (limited(ip)) return json(res, 429, { error: '시도가 너무 많아요. 10분 뒤에 다시 해주세요.' });
      const b = await readBody(req);
      const nick = String(b.nick || '').trim(), code = String(b.code || '');
      let out = null;
      if (isAdminNick(nick)) {
        if (adminLocked()) return json(res, 429, { error: '관리자 로그인 시도가 너무 많아요. 15분 뒤에 다시 해주세요.' });
        if (safeEq(code, ADMIN_PASSWORD)) { out = { nick: ADMIN_NICK, admin: true, v: adminVer() }; adminFail.n = 0; }
        else adminFailed();
      } else {
        const acc = await store.getAccount(nick.toLowerCase());
        if (acc && checkCode(code, acc)) out = { nick: acc.nick, admin: false, v: acc.hash.slice(0, 8) };
      }
      if (!out) { fail(ip); return json(res, 401, { error: '닉네임 또는 접속 코드가 맞지 않아요.' }); }
      return json(res, 200, { token: sign({ ...out, exp: Date.now() + TOKEN_TTL }), nick: out.nick, admin: out.admin });
    }
    const me = await authReq(req);
    if (!me) return json(res, 401, { error: '로그인이 필요해요.' });
    if (url === '/api/me') return json(res, 200, me);
    if (!me.admin) return json(res, 403, { error: '관리자만 할 수 있어요.' });
    if (url === '/api/accounts' && req.method === 'GET') return json(res, 200, { accounts: await store.listAccounts() });
    if (url === '/api/accounts' && req.method === 'POST') {
      const b = await readBody(req);
      const nick = String(b.nick || '').trim();
      if (!NICK_RE.test(nick) || isAdminNick(nick)) return json(res, 400, { error: '닉네임은 2~12자의 한글·영문·숫자·_·- 만 쓸 수 있어요.' });
      let code = String(b.code || '').trim();
      if (code && (code.length < 4 || code.length > 20)) return json(res, 400, { error: '접속 코드는 4~20자로 해주세요.' });
      if (!code) code = String(crypto.randomInt(100000, 1000000));
      const key = nick.toLowerCase(), old = await store.getAccount(key);
      const { salt, hash } = newHash(code);
      await store.putAccount({ key, nick: old ? old.nick : nick, salt, hash, created: old ? old.created : Date.now() });
      kick(key);
      return json(res, 200, { nick: old ? old.nick : nick, code, reset: !!old });
    }
    if (url === '/api/accounts' && req.method === 'DELETE') {
      const key = String(new URL(req.url, 'http://x').searchParams.get('nick') || '').toLowerCase();
      await store.delAccount(key); kick(key);
      return json(res, 200, { ok: true });
    }
    json(res, 404, { error: 'Not found' });
  } catch (e) { json(res, 400, { error: '요청을 처리하지 못했어요.' }); }
}

const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  if (url === '/healthz') { res.writeHead(200); return res.end('ok'); }
  if (url.startsWith('/api/')) return api(req, res, url);
  if (url !== '/') { res.writeHead(404); return res.end('Not found'); }
  const candidates = [path.join(__dirname, 'public', 'index.html'), path.join(__dirname, 'index.html')];
  const tryRead = i => {
    if (i >= candidates.length) { res.writeHead(500); return res.end('index.html not found'); }
    fs.readFile(candidates[i], (err, buf) => {
      if (err) return tryRead(i + 1);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(buf);
    });
  };
  tryRead(0);
});

/* ---------- WebSocket ---------- */
const wss = new WebSocketServer({ server, maxPayload: 4096 });
const broadcast = obj => { const d = JSON.stringify(obj); for (const c of wss.clients) if (c.nick && c.readyState === 1) c.send(d); };
const sendOnline = () => broadcast({ type: 'online', count: [...wss.clients].filter(c => c.nick).length });

wss.on('connection', async (ws, req) => {
  ws.lastSent = 0;
  ws.on('error', () => {});
  ws.on('close', sendOnline);
  ws.on('message', async raw => {
    if (!ws.nick) return;
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (m.type !== 'chat' || typeof m.text !== 'string') return;
    const text = m.text.trim().slice(0, MAX_TEXT);
    if (!text) return;
    const now = Date.now();
    if (now - ws.lastSent < MIN_INTERVAL) return;
    ws.lastSent = now;
    const msg = { id: now.toString(36) + Math.random().toString(36).slice(2, 6), name: ws.nick, text, ts: now };
    try { await store.addMessage(msg); } catch (e) { console.error('저장 실패', e.message); }
    broadcast({ type: 'chat', message: msg });
  });
  const me = await authToken(new URL(req.url, 'http://x').searchParams.get('token'));
  if (!me) return ws.close(4001, 'unauthorized');
  ws.nick = me.nick; ws.admin = me.admin;
  ws.send(JSON.stringify({ type: 'history', messages: await store.recent(HISTORY) }));
  sendOnline();
});

(async () => {
  store = process.env.DATABASE_URL ? await pgStore(process.env.DATABASE_URL) : fileStore();
  server.listen(PORT, () => console.log(`채팅 서버 실행 중: http://localhost:${PORT} (저장: ${store.kind})`));
})().catch(e => { console.error('시작 실패:', e.message); process.exit(1); });
