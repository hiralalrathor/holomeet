// Accounts (signup / login / guest), meeting codes and video-call signalling
const crypto = require('crypto'), fs = require('fs'), path = require('path'), express = require('express');
module.exports = (app, io, iceServers, redis) => {
  app.set('trust proxy', 1); app.use(express.json({ limit: '10kb' }));
  const SECRET = process.env.SECRET || crypto.randomBytes(32).toString('hex');
  const mac = b => crypto.createHmac('sha256', SECRET).update(b).digest('base64url');
  const sign = p => { const b = Buffer.from(JSON.stringify(p)).toString('base64url'); return b + '.' + mac(b); };
  const verify = t => { try { const [b, s] = String(t).split('.'); const e = mac(b);
    if (s.length !== e.length || !crypto.timingSafeEqual(Buffer.from(s), Buffer.from(e))) return null;
    const p = JSON.parse(Buffer.from(b, 'base64url')); return p.exp > Date.now() ? p : null; } catch (e) { return null; } };
  const FILE = path.join(__dirname, 'data', 'users.json'); let users = {};
  if (!redis) { try { users = JSON.parse(fs.readFileSync(FILE)); } catch (e) {} }
  const getU = async e => redis ? JSON.parse((await redis.hget('holo:users', e)) || 'null') : users[e] || null;
  const putU = async u => { if (redis) return redis.hset('holo:users', u.email, JSON.stringify(u)); users[u.email] = u;
    try { fs.mkdirSync(path.dirname(FILE), { recursive: true }); fs.writeFileSync(FILE, JSON.stringify(users)); } catch (e) {} };
  const hash = (pw, salt) => crypto.scryptSync(pw, salt, 32).toString('hex');
  const issue = (name, type, uid) => { const exp = Date.now() + 7 * 864e5; return { token: sign({ uid, name, type, exp }), user: { name, type, exp } }; };
  const clean = s => String(s || '').replace(/[<>]/g, '').trim().slice(0, 30);
  const hits = new Map(); setInterval(() => hits.clear(), 15 * 60 * 1000).unref();
  const limit = max => (q, s, next) => { const k = q.ip + q.path, n = (hits.get(k) || 0) + 1; hits.set(k, n); if (n > max) return s.status(429).json({ error: 'Too many attempts. Please try again in a few minutes.' }); next(); };
  const h = f => (q, s) => f(q, s).catch(() => s.status(500).json({ error: 'Server error' }));
  app.post('/api/signup', limit(10), h(async (q, s) => {
    const name = clean(q.body.name), email = String(q.body.email || '').toLowerCase().trim(), pw = String(q.body.password || '');
    if (!name || !/^\S+@\S+\.\S+$/.test(email) || pw.length < 6) return s.status(400).json({ error: 'Enter a name, a valid email and a password of at least 6 characters.' });
    if (await getU(email)) return s.status(409).json({ error: 'An account with this email already exists.' });
    const salt = crypto.randomBytes(16).toString('hex'); await putU({ email, name, salt, hash: hash(pw, salt) });
    s.json(issue(name, 'user', email));
  }));
  app.post('/api/login', limit(15), h(async (q, s) => {
    const email = String(q.body.email || '').toLowerCase().trim(), pw = String(q.body.password || ''), u = await getU(email);
    if (!u || !crypto.timingSafeEqual(Buffer.from(hash(pw, u.salt)), Buffer.from(u.hash))) return s.status(401).json({ error: 'Wrong email or password.' });
    s.json(issue(u.name, 'user', email));
  }));
  app.post('/api/guest', limit(30), h(async (q, s) => s.json(issue(clean(q.body.name) || 'Guest', 'guest', 'g' + crypto.randomBytes(4).toString('hex')))));
  app.post('/api/rooms', limit(60), (q, s) => {
    if (!verify((q.headers.authorization || '').slice(7))) return s.status(401).json({ error: 'Please sign in first.' });
    const L = 'abcdefghijkmnpqrstuvwxyz', r = n => Array.from({ length: n }, () => L[crypto.randomInt(L.length)]).join('');
    s.json({ code: r(3) + '-' + r(4) + '-' + r(3) });
  });
  const hosts = new Map(), waiting = new Set(), pending = new Map(), polls = new Map();
  io.on('connection', sock => {
    const isHost = () => hosts.get(sock.data.vroom) === sock.id;
    const members = r => [...(io.sockets.adapter.rooms.get(r) || [])].map(id => ({ sid: id, name: io.sockets.sockets.get(id).data.vname }));
    const enter = (u, r, others) => {
      sock.data.vroom = r; sock.data.vname = u.name; sock.join(r); if (!others.length) hosts.set(r, sock.id);
      sock.emit('vready', { sid: sock.id, peers: others, ice: iceServers, host: hosts.get(r), wr: waiting.has(r), polls: polls.get(r) || [] });
      sock.to(r).emit('vjoined', { sid: sock.id, name: u.name });
    };
    sock.data.enter = enter;
    sock.on('vjoin', ({ token, code } = {}) => {
      const u = verify(token); if (!u || !/^[a-z0-9-]{3,24}$/.test(String(code))) return sock.emit('verr', 'Please sign in again.');
      const r = 'v:' + code, others = members(r);
      if (others.length >= 8) return sock.emit('verr', 'This meeting is full (8 people max).');
      if (waiting.has(r) && others.length) { // waiting room: host must admit
        sock.data.pend = { u, r }; pending.set(sock.id, sock); sock.emit('vwait');
        const hs = io.sockets.sockets.get(hosts.get(r)); if (hs) hs.emit('vknock', { sid: sock.id, name: u.name }); return;
      }
      enter(u, r, others);
    });
    sock.on('vadmit', (to, ok) => {
      const t = pending.get(String(to)); if (!isHost() || !t || !t.data.pend || t.data.pend.r !== sock.data.vroom) return;
      pending.delete(t.id); const { u, r } = t.data.pend; t.data.pend = null;
      if (ok === false) return t.emit('vdenied');
      const others = members(r); if (others.length >= 8) return t.emit('verr', 'This meeting is full (8 people max).'); t.data.enter(u, r, others);
    });
    sock.on('vwr', on => { if (isHost()) { const r = sock.data.vroom; if (on) waiting.add(r); else waiting.delete(r); io.to(r).emit('vwrstate', !!on); } });
    sock.on('vpoll', ({ q, opts } = {}) => {
      const r = sock.data.vroom; if (!r) return; q = String(q || '').slice(0, 120);
      opts = (Array.isArray(opts) ? opts : []).map(o => String(o).slice(0, 60)).filter(Boolean).slice(0, 6); if (!q || opts.length < 2) return;
      const l = polls.get(r) || []; l.push({ id: Date.now() + Math.random(), q, opts, votes: {}, by: sock.data.vname }); polls.set(r, l.slice(-5)); io.to(r).emit('vpolls', polls.get(r));
    });
    sock.on('vvote', ({ id, i } = {}) => {
      const r = sock.data.vroom, p = (polls.get(r) || []).find(x => x.id === id);
      if (p && Number.isInteger(i) && i >= 0 && i < p.opts.length) { p.votes[sock.id] = i; io.to(r).emit('vpolls', polls.get(r)); }
    });
    sock.on('vdraw', d => {
      const r = sock.data.vroom; if (!r || !d) return; if (d.clear) return sock.to(r).emit('vdraw', { clear: 1 });
      const n = v => Math.min(1, Math.max(0, +v || 0)); if (!Array.isArray(d.a) || !Array.isArray(d.b) || !/^#[0-9a-f]{6}$/i.test(String(d.c))) return;
      sock.to(r).emit('vdraw', { a: [n(d.a[0]), n(d.a[1])], b: [n(d.b[0]), n(d.b[1])], c: d.c, from: sock.data.vname });
    });
    sock.on('vsig', ({ to, data }) => io.to(to).emit('vsig', { from: sock.id, data }));
    sock.on('vchat', t => sock.data.vroom && sock.to(sock.data.vroom).emit('vchat', { from: sock.data.vname, text: String(t).slice(0, 500) }));
    sock.on('vstate', st => sock.data.vroom && sock.to(sock.data.vroom).emit('vstate', { sid: sock.id, mic: !!st.mic, cam: !!st.cam, hand: !!st.hand }));
    sock.on('vreact', e => { if (sock.data.vroom && ['👍','👏','❤️','😂','🎉','😮'].includes(e)) sock.to(sock.data.vroom).emit('vreact', { sid: sock.id, e }); });
    sock.on('vcap', t => sock.data.vroom && sock.to(sock.data.vroom).emit('vcap', { from: sock.data.vname, text: String(t).slice(0, 300) }));
    sock.on('vmuteall', () => { if (isHost()) sock.to(sock.data.vroom).emit('vmute'); });
    sock.on('vkick', to => { const t = io.sockets.sockets.get(String(to)); if (isHost() && t && t.data.vroom === sock.data.vroom) t.emit('vkicked'); });
    sock.on('disconnect', () => {
      pending.delete(sock.id); const r = sock.data.vroom; if (!r) return; sock.to(r).emit('vleft', sock.id);
      if (hosts.get(r) === sock.id) { const rest = [...(io.sockets.adapter.rooms.get(r) || [])];
        if (rest.length) { hosts.set(r, rest[0]); io.to(r).emit('vhost', rest[0]);
          for (const [id, ps] of pending) if (ps.data.pend && ps.data.pend.r === r) io.sockets.sockets.get(rest[0]).emit('vknock', { sid: id, name: ps.data.pend.u.name }); }
        else { hosts.delete(r); waiting.delete(r); polls.delete(r); } }
    });
  });
};
