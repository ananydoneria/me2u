// The relay: a mailbox server. It holds sealed envelopes until the recipient collects them.
// It never has a key that opens one. It does see who writes to whom, when, and how much.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import http from 'node:http'
import { DatabaseSync } from 'node:sqlite'
import { sameSecret, verifyRequest } from '../plugin/src/crypto.js'

const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR, MB = 2 ** 20
export const LIMITS = {
  body: 256 * 1024,      // bytes in one request
  perSender: 200,        // uncollected messages one contact may leave in one mailbox
  messageDays: 14,       // uncollected messages are deleted after this
  linkDays: 7,
  clockSkew: 5 * MINUTE,
  longPoll: 25,          // seconds; below the idle cut-off of common proxies
  storage: 300 * MB,     // nothing new is accepted beyond this, so the disk never fills up
  waiting: 5000,         // open long polls in total
  waitingPerAddress: 500,
}
// Anyone may use an open relay, so no single one may use it up: [how much, per how long].
const RATES = {
  posts: [60, MINUTE],       // messages and links from one identity
  requests: [3000, MINUTE],  // anything from one network address, which can be a whole office
  connects: [300, HOUR],     // links made and used, from one address
  bytes: [50 * MB, DAY],     // stored from one address
}

const PAGE = readFileSync(new URL('./join.html', import.meta.url), 'utf8')
const inline = tag => `${tag}-src 'sha256-${createHash('sha256').update(PAGE.split(`<${tag}>`)[1].split(`</${tag}>`)[0]).digest('base64')}'`
const PAGE_HEADERS = {
  'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
  'content-security-policy': `default-src 'none'; ${inline('script')}; ${inline('style')}; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
}

/** One IPv4 address, or the /64 network that a single IPv6 customer gets. */
function network(address = '') {
  if (!address.includes(':') || address.includes('.')) return address
  const [head, tail] = address.split('::').map(side => side.split(':').filter(Boolean))
  return [...head, ...Array(Math.max(0, 8 - head.length - (tail?.length ?? 0))).fill('0'), ...(tail ?? [])].slice(0, 4).join(':')
}

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status }
}

/** `ipHeader`: the header in which a proxy in front of the relay passes on the visitor's address. */
export function startRelay({ port = 8787, host = '127.0.0.1', db: file = ':memory:', key = '', ipHeader = '' } = {}) {
  if (/[^\w-]/.test(key)) throw new Error('The access key may contain only letters, digits, - and _, because it is part of every link.')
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
    stored: `SELECT (page_count - freelist_count) * page_size n FROM pragma_page_count, pragma_freelist_count, pragma_page_size`,
  }).map(([name, text]) => [name, db.prepare(text)]))

  const nonces = new Map()    // "id.nonce" -> expiry, so a captured request can't be sent twice
  const used = new Map()      // "rate who" -> { n, until }
  const listeners = new Map() // id -> callbacks of open long polls
  const waiting = new Map()   // network address -> number of open long polls

  const sweep = setInterval(() => {
    const now = Date.now()
    for (const [k, t] of nonces) if (t < now) nonces.delete(k)
    for (const [k, { until }] of used) if (until < now) used.delete(k)
    sql.sweepItems.run(now - LIMITS.messageDays * DAY)
    sql.sweepInvites.run(now)
  }, 60_000)
  sweep.unref()

  function spend(rate, who, n = 1) {
    const [most, per] = RATES[rate], name = `${rate} ${who}`, now = Date.now()
    if (!(used.get(name)?.until > now)) used.set(name, { n: 0, until: now + per })
    if ((used.get(name).n += n) > most) throw new HttpError(429, 'too many requests, slow down')
  }
  /** Called before anything new is stored. */
  function store(from, bytes) {
    spend('bytes', from, bytes + 200)
    if (sql.stored.get().n > LIMITS.storage) throw new HttpError(507, 'the relay is full, try again later')
  }
  function deliver(owner, id, sender, kind, body) {
    if (sql.waiting.get(owner, sender).n >= LIMITS.perSender) throw new HttpError(429, 'their mailbox is full')
    sql.put.run(owner, id, sender, kind, body, Date.now())
    for (const wake of listeners.get(owner) ?? []) wake()
  }
  let open = 0
  function waitForMail(owner, seconds, req, from) {
    if (open >= LIMITS.waiting || waiting.get(from) >= LIMITS.waitingPerAddress) throw new HttpError(503, 'the relay is busy')
    open++; waiting.set(from, (waiting.get(from) ?? 0) + 1)
    return new Promise(resolve => {
      const set = listeners.get(owner) ?? new Set()
      listeners.set(owner, set)
      const done = () => {
        clearTimeout(timer); set.delete(done); req.socket.off('close', done)
        if (!set.size) listeners.delete(owner)
        open--; waiting.set(from, waiting.get(from) - 1)
        if (!waiting.get(from)) waiting.delete(from)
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
    async 'GET /v1/inbox'({ me, url, req, from }) {
      let items = sql.list.all(me)
      const wait = Math.min(Number(url.searchParams.get('wait')) || 0, LIMITS.longPoll)
      if (!items.length && wait > 0) {
        await waitForMail(me, wait, req, from)
        if (!req.socket.destroyed) items = sql.list.all(me)
      }
      return { items }
    },
    'POST /v1/ack'({ me, body }) {
      if (!Array.isArray(body.items) || body.items.length > 100) throw new HttpError(400, 'bad items')
      for (const { sender, id } of body.items) sql.ack.run(Date.now(), me, str(sender, ID, 'sender'), str(id, /^[\w-]{1,64}$/, 'id'))
      return {}
    },
    'POST /v1/send'({ me, body, text, from }) {
      const to = str(body.to, ID, 'to'), id = str(body.id, MSG, 'id')
      if (body.from !== me) throw new HttpError(403, 'from does not match the signature')
      // Same answer whether the mailbox is unknown or just closed to this sender.
      if (!sql.allowed.get(to, me)) throw new HttpError(403, 'recipient does not accept messages from you')
      spend('posts', me)
      store(from, text.length)
      deliver(to, id, me, 'msg', text)
      return {}
    },
    'GET /v1/status'({ me, url }) {
      const row = sql.status.get(me, url.searchParams.get('to') ?? '', url.searchParams.get('id') ?? '')
      return { collected: Boolean(row?.collected) }
    },
    'POST /v1/allow'({ me, body, from }) {
      const sender = str(body.sender, ID, 'sender')
      if (body.allow === true) { spend('connects', from); store(from, 0); sql.allow.run(me, sender) }
      else { sql.disallow.run(me, sender); sql.purgeFrom.run(me, sender) }
      return {}
    },
    'POST /v1/invite'({ me, body, from }) {
      spend('posts', me); spend('connects', from); store(from, 0)
      const expires = Date.now() + LIMITS.linkDays * DAY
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
    'POST /v1/join'({ me, body, from }) {
      spend('connects', from); store(from, 0)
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

  async function handle(req, url) {
    const from = network(ipHeader && req.headers[ipHeader] || req.socket.remoteAddress)
    spend('requests', from)
    if (req.method === 'GET' && url.pathname === '/healthz') return { ok: true, your_address: from }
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
    return route({ me: auth.id, url, req, body, text, from })
  }

  const server = http.createServer(async (req, res) => {
    let status = 200, headers = { 'content-type': 'application/json' }, out
    try {
      const url = new URL(req.url, 'http://relay')
      const isPage = ['GET', 'HEAD'].includes(req.method) && ['/', '/join'].includes(url.pathname)
      if (isPage) { headers = PAGE_HEADERS; out = PAGE } else out = JSON.stringify(await handle(req, url))
    } catch (err) {
      if (err.code === 'ERR_INVALID_URL') err.status = 400
      status = err.status ?? 500
      out = JSON.stringify({ error: err.status ? err.message : 'internal error' })
      if (!err.status) console.error(err)
    }
    if (res.destroyed) return
    res.writeHead(status, { ...headers, ...(status === 413 && { connection: 'close' }) }).end(out)
  })
  server.on('close', () => { clearInterval(sweep); db.close() })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => resolve(server))
  })
}
