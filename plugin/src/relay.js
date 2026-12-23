// The relay: a mailbox server. It holds sealed envelopes until the recipient collects them.
// It never has a key that opens one. It does see who writes to whom, when, and how much.
import http from 'node:http'
import { DatabaseSync } from 'node:sqlite'
import { sameSecret, verifyRequest } from './crypto.js'

const DAY = 86_400_000
const LIMITS = {
  body: 256 * 1024,      // bytes in one request
  perSender: 200,        // uncollected messages one contact may leave in one mailbox
  perMinute: 60,         // messages and invites one identity may post
  messageDays: 14,       // uncollected messages are deleted after this
  inviteHours: 24,
  clockSkew: 5 * 60_000,
  longPoll: 25,          // seconds; below the idle cut-off of common proxies
}

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status }
}

export function startRelay({ port = 8787, host = '127.0.0.1', db: file = ':memory:', key = '' } = {}) {
  const db = new DatabaseSync(file)
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS allow (owner TEXT, sender TEXT, PRIMARY KEY (owner, sender)) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS items (
      seq INTEGER PRIMARY KEY, owner TEXT, id TEXT, sender TEXT, kind TEXT, body TEXT,
      created INTEGER, collected INTEGER, UNIQUE (owner, sender, id));
    CREATE TABLE IF NOT EXISTS invites (slot TEXT PRIMARY KEY, owner TEXT, card TEXT, expires INTEGER, joined TEXT);
  `)
  const sql = Object.fromEntries(Object.entries({
    allowed: 'SELECT 1 FROM allow WHERE owner = ? AND sender = ?',
    allow: 'INSERT OR IGNORE INTO allow VALUES (?, ?)',
    disallow: 'DELETE FROM allow WHERE owner = ? AND sender = ?',
    purgeFrom: 'DELETE FROM items WHERE owner = ? AND sender = ? AND collected IS NULL',
    waiting: 'SELECT count(*) n FROM items WHERE owner = ? AND sender = ? AND collected IS NULL',
    put: `INSERT OR IGNORE INTO items (owner, id, sender, kind, body, created) VALUES (?, ?, ?, ?, ?, ?)`,
    list: 'SELECT id, sender, kind, body FROM items WHERE owner = ? AND collected IS NULL ORDER BY seq LIMIT 20',
    ack: 'UPDATE items SET body = NULL, collected = ? WHERE owner = ? AND sender = ? AND id = ? AND collected IS NULL',
    status: 'SELECT collected FROM items WHERE sender = ? AND owner = ? AND id = ?',
    invite: 'INSERT OR IGNORE INTO invites (slot, owner, card, expires) VALUES (?, ?, ?, ?)',
    getInvite: 'SELECT * FROM invites WHERE slot = ? AND expires > ?',
    join: 'UPDATE invites SET joined = ?, card = NULL WHERE slot = ? AND joined IS NULL',
    sweepItems: 'DELETE FROM items WHERE created < ?',
    sweepInvites: 'DELETE FROM invites WHERE expires < ?',
  }).map(([name, text]) => [name, db.prepare(text)]))

  const nonces = new Map()    // "id.nonce" -> expiry, so a captured request can't be sent twice
  const posts = new Map()     // id -> timestamps in the last minute
  const listeners = new Map() // id -> callbacks of open long polls

  const sweep = setInterval(() => {
    const now = Date.now()
    for (const [k, t] of nonces) if (t < now) nonces.delete(k)
    for (const [k, list] of posts) if (list.at(-1) < now - 60_000) posts.delete(k)
    sql.sweepItems.run(now - LIMITS.messageDays * DAY)
    sql.sweepInvites.run(now)
  }, 60_000)
  sweep.unref()

  function limitPosts(id) {
    const now = Date.now(), recent = (posts.get(id) ?? []).filter(t => t > now - 60_000)
    if (recent.length >= LIMITS.perMinute) throw new HttpError(429, 'too many messages, slow down')
    posts.set(id, [...recent, now])
  }
  function deliver(owner, id, sender, kind, body) {
    if (sql.waiting.get(owner, sender).n >= LIMITS.perSender) throw new HttpError(429, 'their mailbox is full')
    sql.put.run(owner, id, sender, kind, body, Date.now())
    for (const wake of listeners.get(owner) ?? []) wake()
  }
  function waitForMail(owner, seconds, req) {
    return new Promise(resolve => {
      const set = listeners.get(owner) ?? new Set()
      listeners.set(owner, set)
      const done = () => {
        clearTimeout(timer); set.delete(done); req.socket.off('close', done)
        if (!set.size) listeners.delete(owner)
        resolve()
      }
      const timer = setTimeout(done, seconds * 1000)
      set.add(done)
      req.socket.on('close', done)
    })
  }

  const str = (value, pattern, name) => {
    if (typeof value !== 'string' || !pattern.test(value)) throw new HttpError(400, `bad ${name}`)
    return value
  }
  const ID = /^[\w-]{43}$/, MSG = /^[\w-]{22}$/, SLOT = /^[0-9a-f]{64}$/, CARD = /^[\w-]{16}\.[\w-]{1,4000}$/

  const routes = {
    async 'GET /v1/inbox'({ me, url, req }) {
      let items = sql.list.all(me)
      const wait = Math.min(Number(url.searchParams.get('wait')) || 0, LIMITS.longPoll)
      if (!items.length && wait > 0) {
        await waitForMail(me, wait, req)
        if (!req.socket.destroyed) items = sql.list.all(me)
      }
      return { items }
    },
    'POST /v1/ack'({ me, body }) {
      if (!Array.isArray(body.items) || body.items.length > 100) throw new HttpError(400, 'bad items')
      for (const { sender, id } of body.items) sql.ack.run(Date.now(), me, str(sender, ID, 'sender'), str(id, /^[\w-]{1,64}$/, 'id'))
      return {}
    },
    'POST /v1/send'({ me, body, text }) {
      const to = str(body.to, ID, 'to'), id = str(body.id, MSG, 'id')
      if (body.from !== me) throw new HttpError(403, 'from does not match the signature')
      // Same answer whether the mailbox is unknown or just closed to this sender.
      if (!sql.allowed.get(to, me)) throw new HttpError(403, 'recipient does not accept messages from you')
      limitPosts(me)
      deliver(to, id, me, 'msg', text)
      return {}
    },
    'GET /v1/status'({ me, url }) {
      const row = sql.status.get(me, url.searchParams.get('to') ?? '', url.searchParams.get('id') ?? '')
      return { collected: Boolean(row?.collected) }
    },
    'POST /v1/allow'({ me, body }) {
      const sender = str(body.sender, ID, 'sender')
      if (body.allow === true) sql.allow.run(me, sender)
      else { sql.disallow.run(me, sender); sql.purgeFrom.run(me, sender) }
      return {}
    },
    'POST /v1/invite'({ me, body }) {
      limitPosts(me)
      const expires = Date.now() + LIMITS.inviteHours * 3_600_000
      const slot = str(body.slot, SLOT, 'slot')
      sql.invite.run(slot, me, str(body.card, CARD, 'card'), expires)
      const invite = sql.getInvite.get(slot, Date.now())
      if (invite?.owner !== me) throw new HttpError(409, 'invite already exists')
      return { expires: invite.expires }
    },
    'GET /v1/invite'({ url }) {
      const invite = sql.getInvite.get(url.searchParams.get('slot') ?? '', Date.now())
      if (!invite || invite.joined) throw new HttpError(404, 'invite not found, expired or already used')
      return { card: invite.card }
    },
    // Accepting an invite opens the inviter's mailbox to the joiner and leaves the joiner's card in it,
    // ahead of any message the joiner sends.
    'POST /v1/join'({ me, body }) {
      const slot = str(body.slot, SLOT, 'slot'), card = str(body.card, CARD, 'card')
      const invite = sql.getInvite.get(slot, Date.now())
      if (invite?.joined === me) return {} // a repeat of a request whose answer got lost
      if (!invite || invite.owner === me || !sql.join.run(me, slot).changes)
        throw new HttpError(404, 'invite not found, expired or already used')
      sql.allow.run(invite.owner, me)
      deliver(invite.owner, slot, me, 'pair', card)
      return {}
    },
  }

  async function handle(req) {
    const url = new URL(req.url, 'http://relay')
    if (req.method === 'GET' && url.pathname === '/healthz') return { ok: true }
    const route = routes[`${req.method} ${url.pathname}`]
    if (!route) throw new HttpError(404, 'not found')
    if (key && !sameSecret(req.headers['x-me2u-key'] ?? '', key)) throw new HttpError(401, 'this relay needs an access key')

    const chunks = []
    let size = 0
    for await (const chunk of req) {
      if ((size += chunk.length) > LIMITS.body) throw new HttpError(413, 'message too large')
      chunks.push(chunk)
    }
    const text = Buffer.concat(chunks).toString('utf8')
    const auth = verifyRequest(req.headers.authorization, req.method, req.url, text)
    if (!auth) throw new HttpError(401, 'bad signature')
    if (Math.abs(Date.now() - auth.ts) > LIMITS.clockSkew) throw new HttpError(401, 'clock is wrong by more than 5 minutes')
    const seen = `${auth.id}.${auth.nonce}`
    if (nonces.has(seen)) throw new HttpError(401, 'request replayed')
    nonces.set(seen, Date.now() + 2 * LIMITS.clockSkew)

    let body = {}
    if (text) try { body = JSON.parse(text) } catch { throw new HttpError(400, 'bad JSON') }
    if (!body || typeof body !== 'object') throw new HttpError(400, 'bad JSON')
    return route({ me: auth.id, url, req, body, text })
  }

  const server = http.createServer(async (req, res) => {
    let status = 200, out
    try { out = await handle(req) } catch (err) {
      status = err.status ?? 500
      out = { error: err.status ? err.message : 'internal error' }
      if (!err.status) console.error(err)
    }
    if (res.destroyed) return
    res.writeHead(status, { 'content-type': 'application/json', ...(status === 413 && { connection: 'close' }) })
    res.end(JSON.stringify(out))
  })
  server.on('close', () => { clearInterval(sweep); db.close() })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => resolve(server))
  })
}
