// Local state in ~/.me2u, shared by every Claude session on this machine through SQLite.
import { DatabaseSync } from 'node:sqlite'
import { chmodSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { newIdentity, randomId } from './crypto.js'

/** Where new users' mail goes. ME2U_RELAY overrides it, and so does joining someone who uses another relay first. */
export const DEFAULT_RELAY = 'https://me2u.up.railway.app'
const FIRST_ADDRESS = 'https://relay-production-8bc88649.up.railway.app' // the same relay in version 0.1.0, with an access key

export const home = () => process.env.ME2U_HOME || join(homedir(), '.me2u')
const STALE_MS = 20_000          // a waiter that hasn't checked in for this long is gone
const ABANDONED_MS = 10 * 60_000 // after this, any session may pick up another session's mail

/** The Claude process this code runs under. Hooks get CLAUDE_PID; MCP servers are direct children. */
export const currentSession = () => ({
  pid: Number(process.env.CLAUDE_PID) || process.ppid,
  // Scripted runs (claude -p) may get replies to what they sent, but never someone's new conversation.
  headless: /^sdk/.test(process.env.CLAUDE_CODE_ENTRYPOINT ?? '') && !process.env.ME2U_LISTEN,
})
const alive = pid => { try { process.kill(pid, 0); return true } catch (e) { return e.code === 'EPERM' } }

export function openStore(dir = home()) {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const file = join(dir, 'me2u.db')
  const db = new DatabaseSync(file, { timeout: 5000 })
  chmodSync(file, 0o600)
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE IF NOT EXISTS contacts (
      id TEXT PRIMARY KEY, alias TEXT UNIQUE COLLATE NOCASE, name TEXT, box TEXT, relay TEXT,
      trust TEXT NOT NULL DEFAULT 'auto', added INTEGER);
    CREATE TABLE IF NOT EXISTS invites (slot TEXT PRIMARY KEY, secret TEXT, alias TEXT, expires INTEGER);
    -- owner: the session that gets replies. seen_by: the session that has the conversation in its context.
    CREATE TABLE IF NOT EXISTS conversations (
      id TEXT PRIMARY KEY, contact TEXT, topic TEXT, owner INTEGER, seen_by INTEGER, hold_until INTEGER DEFAULT 0);
    -- state: new -> announced (a session was woken for it) -> read
    CREATE TABLE IF NOT EXISTS messages (
      seq INTEGER PRIMARY KEY, id TEXT, conversation TEXT, contact TEXT, direction TEXT, text TEXT,
      expects_reply INTEGER, auto INTEGER DEFAULT 0, ts INTEGER, state TEXT, UNIQUE (contact, id));
    CREATE TABLE IF NOT EXISTS sessions (
      pid INTEGER PRIMARY KEY, last_active INTEGER, headless INTEGER, waiter INTEGER, beat INTEGER DEFAULT 0);
  `)
  const run = (text, ...args) => Number(db.prepare(text).run(...args).changes)
  const get = (text, ...args) => db.prepare(text).get(...args)
  const all = (text, ...args) => db.prepare(text).all(...args)
  const transaction = fn => {
    db.exec('BEGIN IMMEDIATE')
    try { const out = fn(); db.exec('COMMIT'); return out } catch (e) { db.exec('ROLLBACK'); throw e }
  }

  const store = {
    run, get, all, transaction, close: () => db.close(),
    setting: key => get('SELECT value FROM settings WHERE key = ?', key)?.value,
    set: (key, value) => run('INSERT INTO settings VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value', key, value),

    identity() {
      const read = () => store.setting('identity')
      // INSERT OR IGNORE, then read back: two sessions starting together must agree on one identity.
      if (!read()) run('INSERT OR IGNORE INTO settings VALUES (?, ?)', 'identity', JSON.stringify(newIdentity()))
      return JSON.parse(read())
    },

    // --- contacts ---
    contacts: () => all('SELECT * FROM contacts ORDER BY alias'),
    contactById: id => get('SELECT * FROM contacts WHERE id = ?', id),
    findContact(who) {
      const found = get('SELECT * FROM contacts WHERE alias = ?', String(who ?? '').trim())
      if (found) return found
      const names = store.contacts().map(c => c.alias)
      throw new Error(names.length ? `No contact called "${who}". Contacts: ${names.join(', ')}.` : 'No contacts yet. Use invite to create a link, or join with one someone sent.')
    },
    /** Connecting again with someone refreshes their details and keeps the alias and trust you chose. */
    addContact(card, wantedAlias) {
      return transaction(() => {
        const name = cleanLine(card.name, 40) || 'unnamed'
        const existing = store.contactById(card.id)
        if (existing) {
          run('UPDATE contacts SET name = ?, box = ?, relay = ? WHERE id = ?', name, card.box, card.relay, card.id)
          return store.contactById(card.id)
        }
        // "Sam Lee" becomes "sam", or "sam-lee" when there is already a sam.
        const base = slug(wantedAlias) || slug(name.split(/\s/)[0]) || slug(name) || 'contact'
        const free = alias => !get('SELECT 1 FROM contacts WHERE alias = ?', alias)
        let alias = [base, slug(name)].find(a => a && free(a))
        for (let n = 2; !alias; n++) if (free(`${base}-${n}`)) alias = `${base}-${n}`
        run(`INSERT INTO contacts (id, alias, name, box, relay, trust, added) VALUES (?, ?, ?, ?, ?, 'auto', ?)`,
          card.id, alias, name, card.box, card.relay, Date.now())
        return store.contactById(card.id)
      })
    },

    // --- messages ---
    addMessage: m => run(
      `INSERT OR IGNORE INTO messages (id, conversation, contact, direction, text, expects_reply, auto, ts, state)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      m.id, m.conversation ?? null, m.contact, m.direction, m.text, m.expectsReply ? 1 : 0, m.auto ? 1 : 0, m.ts, m.state),
    /** A local notice for the user, such as "sam used your link". */
    addNotice: (contact, text) =>
      store.addMessage({ id: randomId(), contact, direction: 'notice', text, ts: Date.now(), state: 'new' }),
    conversation: id => get('SELECT * FROM conversations WHERE id = ?', id),
    ensureConversation(id, contact, topic, owner = null) {
      run('INSERT OR IGNORE INTO conversations (id, contact, topic, owner) VALUES (?, ?, ?, ?)', id, contact, topic ?? null, owner)
      const row = store.conversation(id)
      // A conversation belongs to one contact. Nobody else can write into it, even knowing its id.
      if (row.contact !== contact) throw new Error('conversation belongs to someone else')
      return row
    },

    // --- which session gets which message ---
    touchSession: ({ pid, headless }) => run(
      `INSERT INTO sessions (pid, last_active, headless) VALUES (?, ?, ?)
       ON CONFLICT (pid) DO UPDATE SET last_active = excluded.last_active, headless = excluded.headless`,
      pid, Date.now(), headless ? 1 : 0),
    claimWaiter: (pid, waiter) => run(
      'UPDATE sessions SET waiter = ?, beat = ? WHERE pid = ? AND (waiter IS NULL OR beat < ?)',
      waiter, Date.now(), pid, Date.now() - STALE_MS) === 1,
    beat: (pid, waiter) => run('UPDATE sessions SET beat = ? WHERE pid = ? AND waiter = ?', Date.now(), pid, waiter) === 1,
    releaseWaiter: (pid, waiter) => run('UPDATE sessions SET waiter = NULL, beat = 0 WHERE pid = ? AND waiter = ?', pid, waiter),
    dropDeadSessions() {
      for (const { pid } of all('SELECT pid FROM sessions')) if (!alive(pid)) run('DELETE FROM sessions WHERE pid = ?', pid)
    },

    /**
     * Unread mail this session should handle: replies to conversations it owns, plus anything unowned if this
     * is the session its user touched last. `reading` is an explicit look at the inbox, which also returns mail
     * that was already announced here.
     */
    unreadFor(pid, { reading = false } = {}) {
      store.dropDeadSessions()
      const now = Date.now()
      const live = new Set(all('SELECT pid FROM sessions').map(s => s.pid))
      const listening = all('SELECT pid FROM sessions WHERE headless = 0 AND beat > ? ORDER BY last_active DESC', now - STALE_MS)
      const isFrontSession = listening[0]?.pid === pid
      return all(`
        SELECT m.*, c.owner, c.seen_by, c.hold_until, c.topic, p.alias FROM messages m
        LEFT JOIN conversations c ON c.id = m.conversation LEFT JOIN contacts p ON p.id = m.contact
        WHERE m.state IN ('new', 'announced') AND m.direction != 'out' ORDER BY m.seq`
      ).filter(m => {
        if (m.hold_until > now && !reading) return false // a send() call is waiting for exactly this
        const ownerGone = !live.has(m.owner) || now - m.ts > ABANDONED_MS
        if (m.owner === pid) return reading || m.state === 'new'
        if (m.owner !== null && !ownerGone) return false
        if (reading) return true
        return isFrontSession && (m.state === 'new' || (m.owner !== null && !live.has(m.owner)))
      })
    },
    /** Marks messages and takes over their conversations. Returns only those this caller actually won. */
    claim(pid, messages, state) {
      return transaction(() => messages.filter(m => {
        const won = run(`UPDATE messages SET state = ? WHERE seq = ? AND state = ?`, state, m.seq, m.state) === 1
        if (won && m.conversation) run('UPDATE conversations SET owner = ? WHERE id = ?', pid, m.conversation)
        return won
      }))
    },
  }
  if (store.setting('relay')?.startsWith(FIRST_ADDRESS)) transaction(() => {
    store.set('relay', DEFAULT_RELAY)
    run('UPDATE contacts SET relay = ? WHERE relay LIKE ?', DEFAULT_RELAY, `${FIRST_ADDRESS}%`)
  })
  return store
}

/** One printable line: no control characters, no invisible or direction-changing ones. */
export const cleanLine = (text, max) =>
  String(text ?? '').replace(/[\p{C}\p{Zl}\p{Zp}]+/gu, ' ').trim().slice(0, max)
export const slug = text =>
  String(text ?? '').normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24)
