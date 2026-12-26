// The relay: a mailbox server. It holds sealed envelopes until the recipient collects them.
// It never has a key that opens one. It does see who writes to whom, when, and how much.
import { createHash } from 'node:crypto'
import { closeSync, fsync, openSync, readFileSync } from 'node:fs'
import http from 'node:http'
import { DatabaseSync } from 'node:sqlite'
import { Worker } from 'node:worker_threads'
import { sameSecret, verifyRequest } from '../plugin/src/crypto.js'

const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR, MB = 2 ** 20
export const LIMITS = {
  body: 256 * 1024,      // bytes in one request
  perSender: 200,        // uncollected messages one contact may leave in one mailbox
  messageDays: 14,       // uncollected messages are deleted after this
  linkDays: 7,
  members: 300,          // people in one group
  posts: 1000,           // newest posts kept for one group, each for messageDays at most
  post: 72 * 1024,       // bytes in one post
  clockSkew: 5 * MINUTE,
  longPoll: 25,          // seconds; below the idle cut-off of common proxies
  storage: 300 * MB,     // nothing new is accepted beyond this, so the disk never fills up
  waiting: 5000,         // open long polls in total
  waitingPerAddress: 500,
  tidy: 30_000,          // how often what is in SQLite's log is moved into the database file
  handedOver: 15_000,    // for this long, mail that was handed to someone who waited for it counts as collected without their confirmation
}
// Anyone may use an open relay, so no single one may use it up: [how much, per how long].
const RATES = {
  posts: [60, MINUTE],       // messages and links from one identity
  shares: [60, HOUR],        // posts from one member in one group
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

const NO_LINK = 'link not found or expired'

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
    -- last: the number of the newest post. Posts are numbered in each group, so that everyone means the same one by "number 12".
    CREATE TABLE IF NOT EXISTS groups (id TEXT PRIMARY KEY, owner TEXT, last INTEGER DEFAULT 0);
    CREATE TABLE IF NOT EXISTS members (grp TEXT, id TEXT, card TEXT, joined INTEGER, PRIMARY KEY (grp, id)) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS links (slot TEXT PRIMARY KEY, grp TEXT, card TEXT, expires INTEGER);
    CREATE TABLE IF NOT EXISTS posts (grp TEXT, n INTEGER, id TEXT, sender TEXT, body TEXT, created INTEGER, PRIMARY KEY (grp, n), UNIQUE (grp, id));
  `)
  // Waiting for the disk takes from some milliseconds to several seconds, and nobody else should have to wait with it. So writes
  // only go into SQLite's log, mail is handed to whoever waits for it before that, and other threads see to the disk. A sender is
  // told "stored" when the log is on the disk, or when the recipient has the message: see handle().
  let log, tidy
  if (file !== ':memory:') {
    db.exec('PRAGMA synchronous = NORMAL; PRAGMA wal_autocheckpoint = 0')
    log = openSync(`${file}-wal`, 'r+')
    tidy = new Worker(new URL('./tidy.js', import.meta.url), { workerData: { file, every: LIMITS.tidy }, execArgv: ['--disable-warning=ExperimentalWarning'] })
    tidy.unref()
  }
  const onDisk = () => log && new Promise((resolve, reject) => fsync(log, err => err ? reject(err) : resolve()))
  const sql = Object.fromEntries(Object.entries({
    allowed: 'SELECT 1 FROM allow WHERE owner = ? AND sender = ?',
    allow: 'INSERT OR IGNORE INTO allow VALUES (?, ?)',
    disallow: 'DELETE FROM allow WHERE owner = ? AND sender = ?',
    purgeFrom: 'DELETE FROM items WHERE owner = ? AND sender = ? AND collected IS NULL',
    waiting: 'SELECT count(*) n FROM items WHERE owner = ? AND sender = ? AND collected IS NULL',
    newest: 'SELECT max(seq) seq FROM items',
    put: `INSERT OR IGNORE INTO items (seq, owner, id, sender, kind, body, created) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    list: 'SELECT seq, id, sender, kind, body FROM items WHERE owner = ? AND seq > ? AND collected IS NULL ORDER BY seq LIMIT 20',
    ack: 'UPDATE items SET body = NULL, collected = ? WHERE owner = ? AND sender = ? AND id = ? AND collected IS NULL',
    status: 'SELECT collected FROM items WHERE sender = ? AND owner = ? AND id = ?',
    invite: 'INSERT OR IGNORE INTO invites (slot, owner, card, expires) VALUES (?, ?, ?, ?)',
    getInvite: 'SELECT * FROM invites WHERE slot = ? AND expires > ?',
    join: 'UPDATE invites SET joined = ?, card = NULL WHERE slot = ? AND joined IS NULL',
    sweepItems: 'DELETE FROM items WHERE created < ?',
    sweepInvites: 'DELETE FROM invites WHERE expires < ?',
    newGroup: 'INSERT OR IGNORE INTO groups (id, owner) VALUES (?, ?)',
    group: 'SELECT * FROM groups WHERE id = ?',
    myGroup: 'SELECT g.* FROM groups g JOIN members m ON m.grp = g.id WHERE g.id = ? AND m.id = ?',
    members: 'SELECT id, card FROM members WHERE grp = ? ORDER BY joined, id',
    howMany: 'SELECT count(*) n FROM members WHERE grp = ?',
    addMember: 'INSERT INTO members VALUES (?, ?, ?, ?) ON CONFLICT (grp, id) DO UPDATE SET card = excluded.card',
    dropMember: 'DELETE FROM members WHERE grp = ? AND id = ?',
    newLink: 'INSERT OR IGNORE INTO links VALUES (?, ?, ?, ?)',
    getLink: 'SELECT * FROM links WHERE slot = ? AND expires > ?',
    dropLinks: 'DELETE FROM links WHERE grp = ?',
    number: 'UPDATE groups SET last = last + 1 WHERE id = ? RETURNING last',
    addPost: 'INSERT INTO posts VALUES (?, ?, ?, ?, ?, ?)',
    postById: 'SELECT n, created FROM posts WHERE grp = ? AND id = ?',
    postsAfter: 'SELECT n, sender, body, created FROM posts WHERE grp = ? AND n > ? ORDER BY n LIMIT 200',
    dropPosts: 'DELETE FROM posts WHERE grp = ? AND n <= ?',
    passOn: 'UPDATE groups SET owner = (SELECT id FROM members WHERE grp = groups.id ORDER BY joined, id LIMIT 1) WHERE id = ? AND owner = ?',
    dropGroup: 'DELETE FROM groups WHERE id = ?',
    sweepPosts: 'DELETE FROM posts WHERE created < ?',
    sweepLinks: 'DELETE FROM links WHERE expires < ?',
    stored: `SELECT (page_count - freelist_count) * page_size n FROM pragma_page_count, pragma_freelist_count, pragma_page_size`,
  }).map(([name, text]) => [name, db.prepare(text)]))

  const nonces = new Map()    // "id.nonce" -> expiry, so a captured request can't be sent twice
  const used = new Map()      // "rate who" -> { n, until }
  const listeners = new Map() // id -> callbacks of open long polls
  const waiting = new Map()   // network address -> number of open long polls
  const underway = new Map()  // "recipient sender id" -> what to do once the recipient confirms that message
  const handed = new Map()    // "recipient sender id" -> until when it counts as collected

  const sweep = setInterval(() => {
    const now = Date.now()
    for (const map of [nonces, handed]) for (const [k, t] of map) if (t < now) map.delete(k)
    for (const [k, { until }] of used) if (until < now) used.delete(k)
    sql.sweepItems.run(now - LIMITS.messageDays * DAY)
    sql.sweepInvites.run(now)
    sql.sweepPosts.run(now - LIMITS.messageDays * DAY)
    sql.sweepLinks.run(now)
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
  // Mail is numbered by the time it came in, so that a number never comes twice, not even after the database was lost.
  let number = sql.newest.get().seq ?? 0
  /** Resolves with a promise that the mail is safe: on the disk, or with its recipient. */
  async function deliver(owner, id, sender, kind, body) {
    if (sql.waiting.get(owner, sender).n >= LIMITS.perSender) throw new HttpError(429, 'their mailbox is full')
    const seq = number = Math.max(number + 1, Date.now() * 1000)
    const name = `${owner} ${sender} ${id}`, wake = items => { for (const hand of listeners.get(owner) ?? []) hand(items) }
    // A chat that is woken by its mail often has no time left to confirm that. It does so with its next request, a little later.
    if (listeners.has(owner)) handed.set(name, Date.now() + LIMITS.handedOver)
    wake([{ seq, id, sender, kind, body }])
    await new Promise(setImmediate) // now it is on its way
    sql.put.run(seq, owner, id, sender, kind, body, Date.now())
    wake() // whoever has begun to wait in between
    return { safe: Promise.race([onDisk(), new Promise(resolve => underway.set(name, resolve))]).finally(() => underway.delete(name)) }
  }
  let open = 0
  function waitForMail(owner, seconds, req, from) {
    if (open >= LIMITS.waiting || waiting.get(from) >= LIMITS.waitingPerAddress) throw new HttpError(503, 'the relay is busy')
    open++; waiting.set(from, (waiting.get(from) ?? 0) + 1)
    return new Promise(resolve => {
      const set = listeners.get(owner) ?? new Set()
      listeners.set(owner, set)
      const done = items => {
        clearTimeout(timer); set.delete(done); req.socket.off('close', closed)
        if (!set.size) listeners.delete(owner)
        open--; waiting.set(from, waiting.get(from) - 1)
        if (!waiting.get(from)) waiting.delete(from)
        resolve(items)
      }
      const closed = () => done(), timer = setTimeout(done, seconds * 1000)
      set.add(done)
      req.socket.on('close', closed)
    })
  }

  const str = (value, pattern, name) => {
    if (typeof value !== 'string' || !pattern.test(value)) throw new HttpError(400, `bad ${name}`)
    return value
  }
  const ID = /^[\w-]{43}$/, MSG = /^[\w-]{22}$/, SLOT = /^[0-9a-f]{64}$/, CARD = /^[\w-]{16}\.[\w-]{1,4000}$/

  const routes = {
    // `after`: the number of the last mail that the caller has got, even if it is still about to confirm that.
    async 'GET /v1/inbox'({ me, url, req, from }) {
      const after = Number(url.searchParams.get('after')) || 0
      let items = sql.list.all(me, after)
      const wait = Math.min(Number(url.searchParams.get('wait')) || 0, LIMITS.longPoll)
      if (!items.length && wait > 0) {
        const handed = await waitForMail(me, wait, req, from)
        if (!req.socket.destroyed) items = handed ?? sql.list.all(me, after)
      }
      return { items }
    },
    'POST /v1/ack'({ me, body }) {
      if (!Array.isArray(body.items) || body.items.length > 100) throw new HttpError(400, 'bad items')
      for (const { sender, id } of body.items) {
        sql.ack.run(Date.now(), me, str(sender, ID, 'sender'), str(id, /^[\w-]{1,64}$/, 'id'))
        underway.get(`${me} ${sender} ${id}`)?.()
      }
      return {}
    },
    async 'POST /v1/send'({ me, body, text, from }) {
      const to = str(body.to, ID, 'to'), id = str(body.id, MSG, 'id')
      if (body.from !== me) throw new HttpError(403, 'from does not match the signature')
      // Same answer whether the mailbox is unknown or just closed to this sender.
      if (!sql.allowed.get(to, me)) throw new HttpError(403, 'recipient does not accept messages from you')
      spend('posts', me)
      store(from, text.length)
      await (await deliver(to, id, me, 'msg', text)).safe
      return {}
    },
    'GET /v1/status'({ me, url }) {
      const [to, id] = ['to', 'id'].map(name => url.searchParams.get(name) ?? '')
      return { collected: Boolean(sql.status.get(me, to, id)?.collected) || handed.get(`${to} ${me} ${id}`) > Date.now() }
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
      const slot = url.searchParams.get('slot') ?? '', invite = sql.getInvite.get(slot, Date.now())
      // Versions before 0.6.0 take every link for one between two people. They show this text to their user.
      if (sql.getLink.get(slot, Date.now())) throw new HttpError(409, 'this link is for a group, and the me2u in this chat is too old for that. Run this in a terminal: npx -y github:ananydoneria/me2u add . Then close this chat and open it again')
      if (!invite || invite.joined) throw new HttpError(404, 'invite not found, expired or already used')
      return { card: invite.card }
    },
    // Accepting an invite opens the inviter's mailbox to the joiner and leaves the joiner's card in it,
    // ahead of any message the joiner sends.
    async 'POST /v1/join'({ me, body, from }) {
      spend('connects', from); store(from, 0)
      const slot = str(body.slot, SLOT, 'slot'), card = str(body.card, CARD, 'card')
      const invite = sql.getInvite.get(slot, Date.now())
      if (invite?.joined === me) return {} // a repeat of a request whose answer got lost
      if (!invite || invite.owner === me || !sql.join.run(me, slot).changes)
        throw new HttpError(404, 'invite not found, expired or already used')
      sql.allow.run(invite.owner, me)
      await (await deliver(invite.owner, slot, me, 'pair', card)).safe
      return {}
    },

    // A group's posts are kept once for everyone, and each member fetches what they haven't got yet, whenever they like.
    'POST /v1/group'({ me, body, from }) {
      spend('posts', me); spend('connects', from); store(from, 0)
      const id = str(body.group, MSG, 'group'), card = str(body.card, CARD, 'card')
      sql.newGroup.run(id, me)
      if (sql.group.get(id).owner !== me) throw new HttpError(409, 'group already exists')
      sql.addMember.run(id, me, card, Date.now())
      return {}
    },
    'GET /v1/group'({ me, url }) {
      const { id, owner } = groupOf(me, url.searchParams.get('group'))
      return { owner, members: sql.members.all(id) }
    },
    // Any member can make a link. It lets in as many people as there is room for, until it expires.
    'POST /v1/group/link'({ me, body, from }) {
      spend('posts', me); spend('connects', from); store(from, 0)
      const { id } = groupOf(me, body.group), slot = str(body.slot, SLOT, 'slot')
      sql.newLink.run(slot, id, str(body.card, CARD, 'card'), Date.now() + LIMITS.linkDays * DAY)
      const link = sql.getLink.get(slot, Date.now())
      if (link?.grp !== id) throw new HttpError(409, 'link already exists')
      return { expires: link.expires }
    },
    'GET /v1/group/link'({ url }) {
      const link = sql.getLink.get(url.searchParams.get('slot') ?? '', Date.now())
      if (!link) throw new HttpError(404, NO_LINK)
      return { group: link.grp, card: link.card, members: sql.howMany.get(link.grp).n }
    },
    'POST /v1/group/join'({ me, body, from }) {
      spend('connects', from); store(from, 0)
      const link = sql.getLink.get(str(body.slot, SLOT, 'slot'), Date.now()), card = str(body.card, CARD, 'card')
      if (!link) throw new HttpError(404, NO_LINK)
      const members = sql.howMany.get(link.grp).n
      if (members >= LIMITS.members && !sql.myGroup.get(link.grp, me)) throw new HttpError(403, `this group is full: it has ${members} members`)
      sql.addMember.run(link.grp, me, card, Date.now())
      return { members: sql.howMany.get(link.grp).n }
    },
    'POST /v1/group/post'({ me, body, text, from }) {
      const { id } = groupOf(me, body.group), post = str(body.id, MSG, 'id')
      if (body.from !== me) throw new HttpError(403, 'from does not match the signature')
      if (text.length > LIMITS.post) throw new HttpError(413, 'post too large')
      if (!sql.postById.get(id, post)) { // if it is there, this is a repeat of a request whose answer got lost
        spend('shares', `${me} ${id}`); store(from, text.length)
        const { last } = sql.number.get(id)
        sql.addPost.run(id, last, post, me, text, Date.now())
        sql.dropPosts.run(id, last - LIMITS.posts)
      }
      const { n, created } = sql.postById.get(id, post)
      return { n, created, members: sql.howMany.get(id).n }
    },
    'GET /v1/group/posts'({ me, url }) {
      const posts = sql.postsAfter.all(groupOf(me, url.searchParams.get('group')).id, Number(url.searchParams.get('after')) || 0)
      return { posts, more: posts.length === 200 }
    },
    // Leaves the group, or lets its owner remove someone. Whoever is removed may still have a link, so the open ones end too.
    'POST /v1/group/leave'({ me, body }) {
      const { id, owner } = groupOf(me, body.group), who = body.member === undefined ? me : str(body.member, ID, 'member')
      if (who !== me) {
        if (owner !== me) throw new HttpError(403, 'only the person who runs the group, which is its maker, can remove someone from it')
        sql.dropLinks.run(id)
      }
      sql.dropMember.run(id, who)
      sql.passOn.run(id, who)
      if (!sql.howMany.get(id).n) { sql.dropLinks.run(id); sql.dropPosts.run(id, Number.MAX_SAFE_INTEGER); sql.dropGroup.run(id) }
      return {}
    },
  }
  /** The same answer whether a group is unknown or just not theirs. */
  function groupOf(me, id) {
    const group = sql.myGroup.get(str(id, MSG, 'group'), me)
    if (!group) throw new HttpError(403, 'you are not in this group')
    return group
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
    const out = await route({ me: auth.id, url, req, body, text, from })
    // Mail sees to that itself. A lost confirmation does no harm: the mail is only sent once more.
    if (req.method === 'POST' && !['/v1/send', '/v1/join', '/v1/ack'].includes(url.pathname)) await onDisk()
    return out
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
  server.keepAliveTimeout = 75_000 // longer than proxies keep an idle connection to a relay, so that none is closed under their hands
  server.on('close', () => { clearInterval(sweep); tidy?.terminate(); db.close(); if (log) closeSync(log) })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => resolve(server))
  })
}
