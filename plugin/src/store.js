// Local state in ~/.me2u, shared by every Claude chat on this machine through SQLite.
import { DatabaseSync } from 'node:sqlite'
import { chmodSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { newIdentity, randomId } from './crypto.js'

/** The server me2u uses unless the user sets ME2U_RELAY. */
export const DEFAULT_RELAY = 'https://me2u.up.railway.app'

export const home = () => process.env.ME2U_HOME || join(homedir(), '.me2u')
const STALE_MS = 20_000          // a waiter that hasn't checked in for this long is gone
const ABANDONED_MS = 10 * 60_000 // after this, another chat may pick up a chat's mail
const FOLLOW_UP_MS = 30 * 60_000 // an answer may come in parts: "let me check", and then the real one
const LONGEST_PAUSE = 120        // minutes between two auto-checks
const MOST_TRIES = 7             // Claude Code stops waking a chat after 8 failed wake-ups in a row
const DAY = 86_400_000

/** The Claude process this code runs under, and the chat it is showing. The chat's id survives restarts; the process doesn't. */
export const currentSession = () => {
  const pid = Number(process.env.CLAUDE_PID) || process.ppid // hooks get CLAUDE_PID; MCP servers are direct children
  return {
    pid, chat: process.env.CLAUDE_CODE_SESSION_ID || `process ${pid}`,
    headless: /^sdk/.test(process.env.CLAUDE_CODE_ENTRYPOINT ?? '') && !process.env.ME2U_LISTEN, // a scripted run (claude -p)
  }
}
/** Chats are known by the id their app gives them. Those in Codex start with this word, and only me2u's Codex part wakes them. */
export const isCodex = chat => /^codex /.test(chat ?? '')
export const alive = pid => { try { process.kill(pid, 0); return true } catch (e) { return e.code === 'EPERM' } }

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
    -- owner: the chat that gets replies. seen_by: the chat that has the conversation in its context.
    CREATE TABLE IF NOT EXISTS conversations (
      id TEXT PRIMARY KEY, contact TEXT, topic TEXT, owner, seen_by, hold_until INTEGER DEFAULT 0);
    -- state: new -> announced (a chat was woken for it) -> reading (Claude has it) -> read (that turn is over)
    -- or, if the turn failed before it was over: reading -> unfinished, and from there announced again
    CREATE TABLE IF NOT EXISTS messages (
      seq INTEGER PRIMARY KEY, id TEXT, conversation TEXT, contact TEXT, direction TEXT, text TEXT,
      expects_reply INTEGER, auto INTEGER DEFAULT 0, ts INTEGER, state TEXT, UNIQUE (contact, id));
    -- waiter: the process that listens for this chat, if any. beat: when it last checked in.
    CREATE TABLE IF NOT EXISTS chats (id TEXT PRIMARY KEY, pid INTEGER, used INTEGER, waiter INTEGER, beat INTEGER DEFAULT 0);
    -- Whose new messages a chat receives, because its user asked for them there. contact '*' is everyone.
    CREATE TABLE IF NOT EXISTS listening (chat TEXT, contact TEXT, PRIMARY KEY (chat, contact));
    -- Groups: see groups.js. title: what its maker called it. alias: its name here. pulled: the last post fetched, and checked: when.
    CREATE TABLE IF NOT EXISTS groups (
      id TEXT PRIMARY KEY, key TEXT, title TEXT, alias TEXT UNIQUE COLLATE NOCASE, trust TEXT NOT NULL DEFAULT 'auto',
      pulled INTEGER DEFAULT 0, checked INTEGER DEFAULT 0, gone INTEGER DEFAULT 0);
    CREATE TABLE IF NOT EXISTS members (grp TEXT, id TEXT, name TEXT, PRIMARY KEY (grp, id));
    -- n: the post's number, the same for everyone. chat: which of this user's chats wrote it, if one did.
    CREATE TABLE IF NOT EXISTS posts (
      grp TEXT, n INTEGER, id TEXT, sender TEXT, topic TEXT, text TEXT, ts INTEGER, chat TEXT, auto INTEGER DEFAULT 0,
      PRIMARY KEY (grp, n), UNIQUE (grp, id));
    -- The chats that take part in a group. seen: the last post a chat has read. told: the last one it has been told about.
    CREATE TABLE IF NOT EXISTS following (chat TEXT, grp TEXT, seen INTEGER, told INTEGER, PRIMARY KEY (chat, grp));
  `)
  const run = (text, ...args) => Number(db.prepare(text).run(...args).changes)
  const get = (text, ...args) => db.prepare(text).get(...args)
  const all = (text, ...args) => db.prepare(text).all(...args)
  let inside = false
  const transaction = fn => {
    if (inside) return fn() // part of a larger one
    db.exec('BEGIN IMMEDIATE')
    inside = true
    try { const out = fn(); db.exec('COMMIT'); return out } catch (e) { db.exec('ROLLBACK'); throw e } finally { inside = false }
  }

  const store = {
    dir, run, get, all, transaction, close: () => db.close(),
    setting: key => get('SELECT value FROM settings WHERE key = ?', key)?.value,
    set: (key, value) => run('INSERT INTO settings VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value', key, value),

    identity() {
      const read = () => store.setting('identity')
      // INSERT OR IGNORE, then read back: two sessions starting together must agree on one identity.
      if (!read()) run('INSERT OR IGNORE INTO settings VALUES (?, ?)', 'identity', JSON.stringify(newIdentity()))
      return JSON.parse(read())
    },

    // --- contacts ---
    /** The first of these names that no contact or group has, or else the first one with a number. */
    freeName(...names) {
      const free = name => !get('SELECT 1 FROM contacts WHERE alias = ? UNION SELECT 1 FROM groups WHERE alias = ?', name, name)
      let name = names.find(n => n && free(n))
      for (let n = 2; !name; n++) if (free(`${names[0]}-${n}`)) name = `${names[0]}-${n}`
      return name
    },
    contacts: () => all('SELECT * FROM contacts ORDER BY alias'),
    contactById: id => get('SELECT * FROM contacts WHERE id = ?', id),
    findContact(who) {
      const found = get('SELECT * FROM contacts WHERE alias = ?', String(who ?? '').trim())
      if (found) return found
      const names = store.contacts().map(c => c.alias), groups = all('SELECT alias FROM groups WHERE gone = 0').map(g => g.alias)
      if (!names.length && !groups.length) throw new Error('No contacts yet. Use invite to create a link, or join with one someone sent.')
      throw new Error(`No contact called "${who}". Contacts: ${names.join(', ') || 'none'}.${groups.length ? ` Groups: ${groups.join(', ')}.` : ''}`)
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
        const alias = store.freeName(slug(wantedAlias) || slug(name.split(/\s/)[0]) || slug(name) || 'contact', slug(name))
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
    addNotice(contact, text, chat) {
      const id = randomId()
      store.ensureConversation(id, contact, null, chat) // which is what routes it to that chat
      store.addMessage({ id, conversation: id, contact, direction: 'notice', text, ts: Date.now(), state: 'new' })
    },
    conversation: id => get('SELECT * FROM conversations WHERE id = ?', id),
    ensureConversation(id, contact, topic, owner = null) {
      run('INSERT OR IGNORE INTO conversations (id, contact, topic, owner) VALUES (?, ?, ?, ?)', id, contact, topic ?? null, owner)
      const row = store.conversation(id)
      // A conversation belongs to one contact. Nobody else can write into it, even knowing its id.
      if (row.contact !== contact) throw new Error('conversation belongs to someone else')
      return row
    },

    // --- messages a chat was woken for but has not finished with ---
    // Claude's turn can fail halfway: the computer goes to sleep, the connection drops, a usage limit is reached.
    // Then the chat is told again: right after the computer wakes up, as soon as Claude works again, or at the next auto-check.
    open: chat => all(`SELECT m.*, p.alias FROM messages m JOIN conversations c ON c.id = m.conversation LEFT JOIN contacts p ON p.id = m.contact
      WHERE c.owner = ? AND m.state IN ('announced', 'unfinished') AND m.direction != 'out' ORDER BY m.seq`, chat),
    /** Claude's turn in this chat is over, either properly or because it failed. */
    turnOver: (chat, failed) => transaction(() => {
      run(`UPDATE messages SET state = ? WHERE state = 'reading' AND conversation IN (SELECT id FROM conversations WHERE owner = ?)`, failed ? 'unfinished' : 'read', chat)
      if (failed) run('UPDATE chats SET failed = 1 WHERE id = ?', chat)
      else if (!store.open(chat).length || get('SELECT failed FROM chats WHERE id = ?', chat)?.failed) run('UPDATE chats SET failed = 0, tries = 0, told = 0 WHERE id = ?', chat)
    }),
    /**
     * Takes what a chat should be told now. New messages at once. Open ones when the auto-check is due: after `every` minutes,
     * then twice that, and so on up to two hours (after a failed turn, there is one quick try before that); or right away if
     * the computer just `awoke`. While Claude's turns fail, new messages wait for that as well, so that Claude Code does not
     * give up on the chat. With `every` 0, nothing is told twice. `kept`: the app holds on to a wake-up until the chat gets to
     * it, so there is no second one while the first is still on its way.
     */
    tell(chat, { every, awoke = false, kept = false }) {
      const { told, tries, failed } = get('SELECT told, tries, failed FROM chats WHERE id = ?', chat)
      const step = tries - (failed ? 2 : 1)
      const pause = (step < 0 ? Math.min(every, 1) : Math.min(every * 2 ** step, LONGEST_PAUSE)) * 60_000
      const again = every > 0 && tries < MOST_TRIES && (awoke || Date.now() - told >= pause)
      const left = store.open(chat), later = !again && ((failed && every > 0) || (kept && left.length > 0))
      const found = [...(again ? left : []), ...(later ? [] : store.unreadFor(chat))]
      const taken = store.claim(chat, found, 'announced')
      if (taken.length) run('UPDATE chats SET told = ?, tries = tries + 1 WHERE id = ?', Date.now(), chat)
      return taken
    },
    /** The chat could not be told after all. Its messages wait again, for this chat or for another one that listens. */
    notTold: chat => run(`UPDATE messages SET state = 'new' WHERE state = 'announced' AND conversation IN (SELECT id FROM conversations WHERE owner = ?)`, chat),
    /** Whether a chat has only just been woken, and has not read yet what for. Everything that had arrived by then is here. */
    justWoken: chat => Date.now() - (get('SELECT told FROM chats WHERE id = ?', chat)?.told ?? 0) < 60_000 && store.open(chat).some(m => m.state === 'announced'),
    canTellAgain: (chat, every) => every > 0 && get('SELECT tries FROM chats WHERE id = ?', chat).tries < MOST_TRIES && store.open(chat).length > 0,

    // --- linked chats ---
    // A project link joins one chat here with one chat of a contact. Their conversation belongs to that chat (its owner) and to
    // no other: it is woken for every message in it, and other chats leave them alone.
    link({ id, contact, project, chat }) {
      transaction(() => {
        store.ensureConversation(id, contact, project)
        run('UPDATE conversations SET owner = NULL WHERE owner = ? AND contact = ? AND project IS NOT NULL', chat, contact) // one per person
        run('UPDATE conversations SET project = ?, owner = ? WHERE id = ?', project, chat, id)
      })
    },
    linkedWith: (chat, contact) => get('SELECT * FROM conversations WHERE owner = ? AND contact = ? AND project IS NOT NULL', chat, contact),
    projects: () => all(`SELECT c.id, c.project, c.owner, c.contact, p.alias, (SELECT count(*) FROM messages m WHERE m.conversation = c.id
      AND m.direction = 'in' AND m.state NOT IN ('reading', 'read')) waiting FROM conversations c JOIN contacts p ON p.id = c.contact
      WHERE c.project IS NOT NULL ORDER BY c.project`),
    findProject(name, contact) {
      const wanted = String(name).trim().toLowerCase(), found = store.projects().filter(p => p.project.toLowerCase() === wanted && (!contact || p.contact === contact))
      if (found.length === 1) return found[0]
      const list = store.projects().map(p => `"${p.project}" with ${p.alias}`).join(', ')
      throw new Error(found.length ? `There are several projects called "${name}". Say with whom.` : list ? `There is no project called "${name}". Projects: ${list}.` : 'No chats are linked yet. Use invite with a project to link this chat with one of someone else\'s.')
    },

    // --- which chat gets which message ---
    // Chats are quiet. A chat is only woken for answers to what was asked in it, for news about links made in it, for what
    // the chat it is linked with sends, and for new messages if its user told it to listen.

    /** Notes that a chat is open and in use. /clear starts another chat in the same process. */
    enter: ({ chat, pid }) => transaction(() => {
      const before = get('SELECT pid FROM chats WHERE id = ?', chat)?.pid
      if (before && before !== pid && !alive(before)) { // reopened: what Claude was doing when the chat closed is not going to finish
        run(`UPDATE messages SET state = 'unfinished' WHERE state = 'reading' AND conversation IN (SELECT id FROM conversations WHERE owner = ?)`, chat)
        run('UPDATE chats SET failed = 0, tries = 0, told = 0 WHERE id = ?', chat)
      }
      run(`INSERT INTO chats (id, pid, used) VALUES (?, ?, ?) ON CONFLICT (id) DO UPDATE SET
           used = excluded.used, waiter = CASE WHEN pid = excluded.pid THEN waiter END, pid = excluded.pid`, chat, pid, Date.now())
      run('DELETE FROM chats WHERE used < ?', Date.now() - 60 * DAY)
      run('DELETE FROM listening WHERE chat NOT IN (SELECT id FROM chats)')
      run('DELETE FROM following WHERE chat NOT IN (SELECT id FROM chats)')
      run('UPDATE conversations SET owner = ? WHERE owner = ?', chat, pid) // versions before 0.3.0 knew chats by their process
    }),
    /** The chat a process is showing now. An MCP server keeps the id it was started with, so ask the hooks' latest entry. */
    chatIn: ({ chat, pid }) => get('SELECT id FROM chats WHERE pid = ? ORDER BY used DESC LIMIT 1', pid)?.id ?? chat,

    /** Whether a process waits on behalf of this chat. One that was killed could not say that it stopped. */
    waited(chat) {
      const { waiter, beat } = get('SELECT waiter, beat FROM chats WHERE id = ?', chat) ?? {}
      return Boolean(waiter) && beat >= Date.now() - STALE_MS && alive(waiter)
    },
    claimWaiter: (chat, waiter) => transaction(() => !store.waited(chat) && run('UPDATE chats SET waiter = ?, beat = ? WHERE id = ?', waiter, Date.now(), chat) === 1),
    beat: (chat, waiter) => run('UPDATE chats SET beat = ? WHERE id = ? AND waiter = ?', Date.now(), chat, waiter) === 1,
    releaseWaiter: (chat, waiter) => run('UPDATE chats SET waiter = NULL, beat = 0 WHERE id = ? AND waiter = ?', chat, waiter),

    /**
     * Turns new messages in a chat on or off, for one contact or (without one) for everyone. Off means silent: answers
     * still on their way no longer wake it either, and wait with the rest.
     */
    listen(chat, on, contact = '*') {
      transaction(() => {
        if (on) {
          if (contact === '*') run('DELETE FROM listening WHERE chat = ?', chat)
          run('INSERT OR IGNORE INTO listening VALUES (?, ?)', chat, contact)
          return
        }
        const others = contact === '*' ? [] : store.contacts().map(c => c.id).filter(id => id !== contact && store.listensTo(chat, id))
        run('DELETE FROM listening WHERE chat = ?', chat)
        for (const id of others) run('INSERT INTO listening VALUES (?, ?)', chat, id)
        run(`UPDATE conversations SET owner = NULL WHERE owner = ? AND ? IN ('*', contact)`, chat, contact)
        if (contact === '*') run('UPDATE invites SET chat = NULL WHERE chat = ?', chat)
      })
    },
    openChats: () => new Set(all('SELECT id, pid, max(used) FROM chats GROUP BY pid').filter(c => alive(c.pid)).map(c => c.id)),
    listensTo: (chat, contact) => Boolean(get(`SELECT 1 FROM listening WHERE chat = ? AND contact IN ('*', ?)`, chat, contact)),
    /** Whether anything can still arrive that this chat should be woken for. If not, nothing runs for it. */
    expecting: chat => Boolean(
      get('SELECT 1 FROM listening WHERE chat = ?', chat) ??
      get('SELECT 1 FROM invites WHERE chat = ? AND expires > ?', chat, Date.now()) ??
      get('SELECT 1 FROM conversations WHERE owner = ? AND project IS NOT NULL', chat) ??
      get(`SELECT 1 FROM messages q JOIN conversations c ON c.id = q.conversation JOIN contacts p ON p.id = q.contact
           WHERE c.owner = ? AND q.direction = 'out' AND q.expects_reply = 1 AND q.ts > ? AND NOT EXISTS
           (SELECT 1 FROM messages r WHERE r.conversation = q.conversation AND r.direction = 'in' AND r.seq > q.seq AND r.ts < ?)`,
        chat, Date.now() - 14 * DAY, Date.now() - FOLLOW_UP_MS)),

    /**
     * Unread mail for a chat. Without options: what to wake it for. `reading`: what its inbox shows, which includes mail
     * it was already woken for. `everything`: also what no chat was told about, for when the user asks for their messages.
     */
    unreadFor(chat, { reading = false, everything = false } = {}) {
      const now = Date.now(), open = store.openChats()
      const listeners = all('SELECT l.contact, c.id FROM listening l JOIN chats c ON c.id = l.chat WHERE c.beat > ? ORDER BY c.used DESC', now - STALE_MS)
      // awaited: news about a link, or an answer to a question asked in the conversation's chat.
      return all(`
        SELECT m.*, c.owner, c.seen_by, c.hold_until, c.topic, c.project, p.alias, m.direction = 'notice' OR EXISTS (
          SELECT 1 FROM messages q WHERE q.conversation = m.conversation AND q.direction = 'out' AND q.expects_reply = 1 AND q.seq < m.seq
          AND NOT EXISTS (SELECT 1 FROM messages r WHERE r.conversation = q.conversation AND r.direction = 'in'
            AND r.seq > q.seq AND r.seq < m.seq AND r.ts < m.ts - ?)) awaited
        FROM messages m LEFT JOIN conversations c ON c.id = m.conversation LEFT JOIN contacts p ON p.id = m.contact
        WHERE m.state IN ('new', 'announced', 'unfinished') AND m.direction != 'out' ORDER BY m.seq`, FOLLOW_UP_MS
      ).filter(m => {
        if (m.hold_until > now && !reading) return false // a send() call is waiting for exactly this
        const mine = m.owner === chat
        if (m.project) return mine && (reading || m.state === 'new')
        if (mine && reading) return true
        if (mine && m.awaited) return m.state === 'new'
        // Another open chat asked for this, or listens and knows the conversation. Leave it to that one for a while.
        if (!mine && open.has(m.owner) && (m.awaited || store.listensTo(m.owner, m.contact)) && now - m.ts < ABANDONED_MS) return false
        if (reading) return everything || store.listensTo(chat, m.contact)
        // Of several chats that listen, it goes to the one that knows the conversation, else to an open one, else to the one used
        // last. (A chat in Codex can listen while it is closed: it gets its messages when it is opened again.)
        const inLine = listeners.filter(l => ['*', m.contact].includes(l.contact)).map(l => l.id)
        return (inLine.includes(m.owner) ? m.owner : inLine.find(id => open.has(id)) ?? inLine[0]) === chat && (m.state === 'new' || (m.owner !== null && !open.has(m.owner)))
      })
    },
    /** Marks messages and takes over their conversations. Returns only those this caller actually won. */
    claim(chat, messages, state) {
      return transaction(() => messages.filter(m => {
        const won = run(`UPDATE messages SET state = ? WHERE seq = ? AND state = ?`, state, m.seq, m.state) === 1
        if (won && m.conversation) run('UPDATE conversations SET owner = ? WHERE id = ? AND project IS NULL', chat, m.conversation)
        return won
      }))
    },
  }
  const lacks = (table, column) => !all(`PRAGMA table_info(${table})`).some(c => c.name === column)
  if (lacks('invites', 'chat')) transaction(() => {
    if (!lacks('invites', 'chat')) return // another chat was faster
    run('ALTER TABLE invites ADD COLUMN chat TEXT') // the chat to tell when the link is used
    // Versions before 0.3.0 listened in every chat. Their listeners stop by themselves once they lose their place.
    if (get(`SELECT 1 FROM sqlite_master WHERE name = 'sessions'`)) run('UPDATE sessions SET waiter = NULL')
  })
  if (lacks('invites', 'project')) transaction(() => {
    if (!lacks('invites', 'project')) return
    run('ALTER TABLE conversations ADD COLUMN project TEXT') // set for linked chats: what they work on together
    run('ALTER TABLE invites ADD COLUMN project TEXT')
  })
  if (lacks('chats', 'told')) transaction(() => {
    if (!lacks('chats', 'told')) return
    run('ALTER TABLE chats ADD COLUMN failed INTEGER DEFAULT 0') // its last turn failed
    run('ALTER TABLE chats ADD COLUMN tries INTEGER DEFAULT 0')  // how often it was woken since it last had nothing open
    run('ALTER TABLE chats ADD COLUMN told INTEGER DEFAULT 0')   // when it was last woken
  })
  return store
}

/** One printable line: no control characters, no invisible or direction-changing ones. */
export const cleanLine = (text, max) =>
  String(text ?? '').replace(/[\p{C}\p{Zl}\p{Zp}]+/gu, ' ').trim().slice(0, max)
export const slug = text =>
  String(text ?? '').normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24)
