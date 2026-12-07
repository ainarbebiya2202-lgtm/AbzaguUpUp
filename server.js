'use strict';
const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { Server } = require('socket.io');

const PORT = process.env.PORT || 3000;
const BOT_TOKEN = process.env.BOT_TOKEN || '';
const HOUSE_EDGE = 0.03;
const START_BALANCE = 1000;
const DAILY_REWARD = 100;
const DB_FILE = path.join(__dirname, 'data.json');

const app = express();
app.use(express.static(path.join(__dirname, 'public')));
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });

let db = { users: {} };
try { db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); } catch {}
let saveTimer = null;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => fs.writeFile(DB_FILE, JSON.stringify(db), () => {}), 250);
}

const sha256 = s => crypto.createHash('sha256').update(s).digest('hex');
const hmac = (key, msg) => crypto.createHmac('sha256', key).update(msg).digest('hex');
const randSeed = () => crypto.randomBytes(32).toString('hex');
const hashFloat = h => parseInt(h.slice(0, 13), 16) / 2 ** 52;

function crashFromHash(h) {
  const u = hashFloat(h);
  return Math.max(1, Math.floor(((1 - HOUSE_EDGE) / (1 - u)) * 100) / 100);
}

function validateInitData(initData) {
  if (!BOT_TOKEN || !initData) return null;
  try {
    const p = new URLSearchParams(initData);
    const hash = p.get('hash');
    if (!hash || hash.length !== 64) return null;
    p.delete('hash');
    const dcs = [...p.entries()].sort((a, b) => a[0].localeCompare(b[0]))
      .map(([k, v]) => `${k}=${v}`).join('\n');
    const secret = crypto.createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
    const calc = crypto.createHmac('sha256', secret).update(dcs).digest('hex');
    if (!crypto.timingSafeEqual(Buffer.from(calc, 'hex'), Buffer.from(hash, 'hex'))) return null;
    if (Date.now() / 1000 - Number(p.get('auth_date') || 0) > 86400) return null;
    return JSON.parse(p.get('user'));
  } catch { return null; }
}

function getUser(id, profile = {}) {
  if (!db.users[id]) {
    db.users[id] = {
      id,
      name: profile.name || 'Гость',
      username: profile.username || '',
      photo: profile.photo || '',
      balance: START_BALANCE,
      clientSeed: randSeed().slice(0, 16),
      nonce: 0,
      stats: { rounds: 0, wins: 0, wagered: 0, cases: 0, upgWins: 0 },
      inventory: [],
      claimed: {},
      lastDaily: 0,
    };
    save();
  }
  return db.users[id];
}

function fairRoll(u, tag) {
  const serverSeed = randSeed();
  u.nonce += 1;
  const hash = hmac(serverSeed, `${u.clientSeed}:${u.nonce}:${tag}`);
  return {
    serverSeed, serverSeedHash: sha256(serverSeed),
    clientSeed: u.clientSeed, nonce: u.nonce, hash, roll: hashFloat(hash),
  };
}

function debit(u, raw) {
  const amt = Math.floor(Number(raw));
  if (!Number.isFinite(amt) || amt < 1 || amt > u.balance) return null;
  u.balance -= amt;
  u.stats.wagered += amt;
  u.stats.rounds += 1;
  return amt;
}

const UPG_MULTS = [1.5, 2, 3, 5, 10, 25];
const COW_MULTS = [1.2, 1.5, 2, 3, 5, 8];
const CASES = [
  {
    id: 'starter', name: 'Стартовый', price: 100, emoji: '🎁',
    items: [
      { name: 'Мишка', emoji: '🧸', value: 25, w: 45 },
      { name: 'Сердце', emoji: '💝', value: 60, w: 30 },
      { name: 'Роза', emoji: '🌹', value: 120, w: 15 },
      { name: 'Торт', emoji: '🎂', value: 250, w: 7 },
      { name: 'Кольцо', emoji: '💍', value: 600, w: 2.5 },
      { name: 'Корона', emoji: '👑', value: 1500, w: 0.5 },
    ],
  },
  {
    id: 'premium', name: 'Премиум', price: 500, emoji: '💎',
    items: [
      { name: 'Букет', emoji: '💐', value: 150, w: 45 },
      { name: 'Ракета', emoji: '🚀', value: 300, w: 30 },
      { name: 'Кубок', emoji: '🏆', value: 600, w: 15 },
      { name: 'Алмаз', emoji: '💎', value: 1200, w: 7 },
      { name: 'Рыцарь', emoji: '🐴', value: 3000, w: 2.5 },
      { name: 'Замок', emoji: '🏰', value: 8000, w: 0.5 },
    ],
  },
];
const TASKS = [
  { id: 'wager500', name: 'Поставить 500 ⭐', reward: 50, target: 500, get: u => u.stats.wagered },
  { id: 'rounds10', name: 'Сыграть 10 раундов', reward: 40, target: 10, get: u => u.stats.rounds },
  { id: 'upg3', name: 'Выиграть 3 апгрейда', reward: 80, target: 3, get: u => u.stats.upgWins },
  { id: 'cases3', name: 'Открыть 3 кейса', reward: 60, target: 3, get: u => u.stats.cases },
];

const publicState = u => ({
  id: u.id, name: u.name, photo: u.photo, balance: u.balance,
  clientSeed: u.clientSeed, nonce: u.nonce, stats: u.stats,
  inventory: u.inventory, lastDaily: u.lastDaily,
  tasks: TASKS.map(t => ({
    id: t.id, name: t.name, reward: t.reward, target: t.target,
    progress: Math.min(t.get(u), t.target), claimed: !!u.claimed[t.id],
  })),
});

app.get('/api/config', (_req, res) => res.json({
  houseEdge: HOUSE_EDGE, upgMults: UPG_MULTS, cowMults: COW_MULTS,
  cases: CASES, dailyReward: DAILY_REWARD, startBalance: START_BALANCE,
}));

const feed = [];
function pushFeed(e) {
  feed.unshift({ ...e, ts: Date.now() });
  if (feed.length > 20) feed.length = 20;
  io.emit('feed', feed);
}
function broadcastOnline() { io.emit('online', io.engine.clientsCount); }

const crash = {
  phase: 'betting', roundId: 0, serverSeed: '', serverSeedHash: '',
  crashPoint: 1, startedAt: 0, endsAt: 0, mult: 1, players: new Map(),
};
function crashPublic() {
  return {
    phase: crash.phase, roundId: crash.roundId, hash: crash.serverSeedHash,
    mult: crash.mult, endsAt: crash.endsAt,
    crashPoint: crash.phase === 'crashed' ? crash.crashPoint : null,
    seed: crash.phase === 'crashed' ? crash.serverSeed : null,
    players: [...crash.players.values()].map(p => ({
      name: p.name, photo: p.photo, amount: p.amount, cashed: p.cashed, at: p.at,
    })),
  };
}
function newRound() {
  crash.roundId += 1;
  crash.serverSeed = randSeed();
  crash.serverSeedHash = sha256(crash.serverSeed);
  crash.crashPoint = crashFromHash(hmac(crash.serverSeed, `crash:${crash.roundId}`));
  crash.phase = 'betting';
  crash.mult = 1;
  crash.endsAt = Date.now() + 6000;
  crash.players.clear();
  io.emit('crash:state', crashPublic());
}
setInterval(() => {
  const now = Date.now();
  if (crash.phase === 'betting' && now >= crash.endsAt) {
    crash.phase = 'running';
    crash.startedAt = now;
    io.emit('crash:state', crashPublic());
  } else if (crash.phase === 'running') {
    const m = Math.floor(Math.exp(0.00012 * (now - crash.startedAt)) * 100) / 100;
    if (m >= crash.crashPoint) {
      crash.phase = 'crashed';
      crash.mult = crash.crashPoint;
      crash.endsAt = now + 4000;
      io.emit('crash:state', crashPublic());
    } else {
      crash.mult = m;
      io.emit('crash:tick', { mult: m });
    }
  } else if (crash.phase === 'crashed' && now >= crash.endsAt) {
    newRound();
  }
}, 100);
newRound();

io.on('connection', socket => {
  const a = socket.handshake.auth || {};
  const tg = validateInitData(a.initData);
  const id = tg
    ? `tg_${tg.id}`
    : `g_${String(a.guestId || crypto.randomUUID()).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32) || crypto.randomUUID()}`;
  const u = getUser(id, tg
    ? { name: [tg.first_name, tg.last_name].filter(Boolean).join(' '), username: tg.username, photo: tg.photo_url }
    : { name: String(a.name || 'Гость').slice(0, 32) });
  const me = () => publicState(u);
  const refresh = () => socket.emit('me', me());

  socket.emit('me', me());
  socket.emit('feed', feed);
  socket.emit('crash:state', crashPublic());
  broadcastOnline();
  socket.on('disconnect', broadcastOnline);

  socket.on('upgrade:play', (req, cb) => {
    if (typeof cb !== 'function') return;
    const mult = Number(req && req.multiplier);
    if (!UPG_MULTS.includes(mult)) return cb({ error: 'Неверный множитель' });
    const amt = debit(u, req && req.amount);
    if (!amt) return cb({ error: 'Недостаточно средств' });
    const f = fairRoll(u, 'upgrade');
    const chance = (1 - HOUSE_EDGE) / mult;
    const win = f.roll < chance;
    const winArc = chance * 360;
    const angle = win
      ? winArc * (0.02 + 0.96 * (f.roll / chance))
      : winArc + (360 - winArc) * (0.02 + 0.96 * ((f.roll - chance) / (1 - chance)));
    let payout = 0;
    if (win) {
      payout = Math.floor(amt * mult);
      u.balance += payout;
      u.stats.wins += 1;
      u.stats.upgWins += 1;
      pushFeed({ name: u.name, photo: u.photo, game: 'Апгрейд', mult, amount: payout });
    }
    save(); refresh();
    cb({ win, chance, angle, payout, fair: f, balance: u.balance });
  });

  socket.on('cow:play', (req, cb) => {
    if (typeof cb !== 'function') return;
    const mult = Number(req && req.multiplier);
    if (!COW_MULTS.includes(mult)) return cb({ error: 'Неверный множитель' });
    const amt = debit(u, req && req.amount);
    if (!amt) return cb({ error: 'Недостаточно средств' });
    const f = fairRoll(u, 'cow');
    const chance = (1 - HOUSE_EDGE) / mult;
    const win = f.roll < chance;
    let payout = 0;
    if (win) {
      payout = Math.floor(amt * mult);
      u.balance += payout;
      u.stats.wins += 1;
      pushFeed({ name: u.name, photo: u.photo, game: 'Коровка', mult, amount: payout });
    }
    save(); refresh();
    cb({ win, chance, payout, fair: f, balance: u.balance });
  });

  socket.on('case:open', (req, cb) => {
    if (typeof cb !== 'function') return;
    const c = CASES.find(x => x.id === (req && req.caseId));
    if (!c) return cb({ error: 'Кейс не найден' });
    const amt = debit(u, c.price);
    if (!amt) return cb({ error: 'Недостаточно средств' });
    const f = fairRoll(u, 'case');
    const total = c.items.reduce((s, i) => s + i.w, 0);
    let t = f.roll * total;
    let item = c.items[c.items.length - 1];
    for (const it of c.items) { if (t < it.w) { item = it; break; } t -= it.w; }
    const inv = { uid: crypto.randomUUID(), name: item.name, emoji: item.emoji, value: item.value };
    u.inventory.push(inv);
    u.stats.cases += 1;
    if (item.value >= c.price * 2) pushFeed({ name: u.name, photo: u.photo, game: 'Кейсы', mult: +(item.value / c.price).toFixed(2), amount: item.value });
    save(); refresh();
    cb({ item: inv, fair: f, balance: u.balance });
  });

  socket.on('inventory:sell', (req, cb) => {
    if (typeof cb !== 'function') return;
    const idx = u.inventory.findIndex(i => i.uid === (req && req.uid));
    if (idx < 0) return cb({ error: 'Предмет не найден' });
    const [item] = u.inventory.splice(idx, 1);
    u.balance += item.value;
    save(); refresh();
    cb({ ok: true, value: item.value, balance: u.balance });
  });

  socket.on('task:claim', (req, cb) => {
    if (typeof cb !== 'function') return;
    const t = TASKS.find(x => x.id === (req && req.id));
    if (!t || u.claimed[t.id] || t.get(u) < t.target) return cb({ error: 'Задание ещё не выполнено' });
    u.claimed[t.id] = true;
    u.balance += t.reward;
    save(); refresh();
    cb({ ok: true, reward: t.reward, balance: u.balance });
  });

  socket.on('bonus:daily', (_req, cb) => {
    if (typeof cb !== 'function') return;
    const now = Date.now();
    if (now - u.lastDaily < 86400000) return cb({ error: 'Уже получено', next: u.lastDaily + 86400000 });
    u.lastDaily = now;
    u.balance += DAILY_REWARD;
    save(); refresh();
    cb({ ok: true, reward: DAILY_REWARD, balance: u.balance });
  });

  socket.on('seed:set', (req, cb) => {
    if (typeof cb !== 'function') return;
    const s = String((req && req.clientSeed) || '').trim().slice(0, 64);
    if (!s) return cb({ error: 'Пустой seed' });
    u.clientSeed = s;
    save(); refresh();
    cb({ ok: true, clientSeed: s });
  });

  socket.on('crash:bet', (req, cb) => {
    if (typeof cb !== 'function') return;
    if (crash.phase !== 'betting') return cb({ error: 'Раунд уже идёт — дождись следующего' });
    if (crash.players.has(id)) return cb({ error: 'Ставка уже сделана' });
    const amt = debit(u, req && req.amount);
    if (!amt) return cb({ error: 'Недостаточно средств' });
    crash.players.set(id, { id, name: u.name, photo: u.photo, amount: amt, cashed: false, at: 0 });
    save(); refresh();
    cb({ ok: true });
    io.emit('crash:state', crashPublic());
  });

  socket.on('crash:cashout', (_req, cb) => {
    if (typeof cb !== 'function') return;
    const p = crash.players.get(id);
    if (crash.phase !== 'running' || !p || p.cashed) return cb({ error: 'Нельзя забрать' });
    p.cashed = true;
    p.at = crash.mult;
    const payout = Math.floor(p.amount * crash.mult);
    u.balance += payout;
    u.stats.wins += 1;
    pushFeed({ name: u.name, photo: u.photo, game: 'Ракетка', mult: crash.mult, amount: payout });
    save(); refresh();
    cb({ ok: true, mult: crash.mult, payout });
    io.emit('crash:state', crashPublic());
  });
});

// --- ОТВЕТ НА /start ---
app.post('/webhook/telegram', express.json(), async (req, res) => {
  try {
    const msg = req.body.message;
    if (msg && msg.text === '/start') {
      const chatId = msg.chat.id;
      const webAppUrl = 'https://abzaguupup.onrender.com';
      
      await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          chat_id: chatId,
          text: 'Добро пожаловать в AbzaguUpUp! 🚀\nНажми на кнопку ниже, чтобы начать играть и забирать звёзды ⭐',
          reply_markup: {
            inline_keyboard: [[
              { text: '🎮 Играть', web_app: { url: webAppUrl } }
            ]]
          }
        })
      });
    }
  } catch (e) {
    console.error(e);
  }
  res.sendStatus(200);
});

server.listen(PORT, () => console.log(`abzuguUpUp on http://localhost:${PORT}`));
