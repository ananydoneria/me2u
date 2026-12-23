// Talks to relays on behalf of this user: connecting, sending, collecting.
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import * as crypto from './crypto.js'
import { cleanLine, DEFAULT_RELAY } from './store.js'

export const MAX_TEXT = 32_000
const AUTO_PER_HOUR = 20

/** What contacts see unless the user chooses otherwise: the name they use in git, else their account's. */
export function defaultName() {
  const git = file => /^\s*\[user\][^[]*?^\s*name\s*=\s*"?(.*?)"?\s*$/im.exec(readFileSync(join(homedir(), file), 'utf8'))?.[1]
  const sources = [
    () => git('.gitconfig'), () => git('.config/git/config'),
    () => process.platform === 'darwin' && execFileSync('id', ['-F'], { encoding: 'utf8', timeout: 2000 }),
    () => userInfo().username,
  ]
  for (const read of sources) try { const name = cleanLine(read() || '', 40); if (name) return name } catch {}
  return 'someone'
}

/** "https://host[/path][#access-key]". Plain http is accepted only where it can't cross the internet. */
export function parseRelay(relay) {
  let url
  try { url = new URL(relay) } catch { throw new Error(`"${relay}" is not a relay address. Example: https://relay.example.com`) }
  const local = /^(localhost|127\..+|\[::1\]|10\..+|192\.168\..+|172\.(1[6-9]|2\d|3[01])\..+|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\..+|[a-z0-9-]+|.+\.(local|ts\.net))$/.test(url.hostname)
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) throw new Error('The relay address must start with https://')
  const base = url.origin + url.pathname.replace(/\/+$/, ''), key = url.hash.slice(1)
  return { base, key, text: key ? `${base}#${key}` : base }
}

export class RelayError extends Error {
  constructor(status, message, code) {
    super(message)
    this.status = status
    this.passing = [502, 503, 504].includes(status) || ['ECONNRESET', 'EPIPE', 'UND_ERR_SOCKET'].includes(code)
  }
}

export function makeClient(store) {
  const me = store.identity()
  const myId = crypto.idOf(me)

  // A relay that restarts drops open connections, and hosts that put idle apps to sleep answer 502-504 while
  // waking them. Every relay request is safe to repeat, so wait for the relay instead of reporting a failure.
  async function call(relay, method, path, body, options = {}) {
    for (const delay of [1000, 3000, 6000]) {
      try { return await callOnce(relay, method, path, body, options) } catch (err) {
        if (!err.passing) throw err
        await sleep(delay, undefined, { signal: options.signal })
      }
    }
    return callOnce(relay, method, path, body, options)
  }
  async function callOnce(relay, method, path, body, { signal, timeout = 30_000 }) {
    const { base, key } = parseRelay(relay)
    const text = body === undefined ? '' : JSON.stringify(body)
    const signals = [AbortSignal.timeout(timeout), ...(signal ? [signal] : [])]
    let res, out
    try {
      res = await fetch(base + path, {
        method, body: text || undefined, redirect: 'error', signal: AbortSignal.any(signals),
        headers: {
          authorization: crypto.signRequest(me, method, path, text),
          ...(text && { 'content-type': 'application/json' }), ...(key && { 'x-me2u-key': key }),
        },
      })
      if (res.status >= 502 && res.status <= 504) throw new RelayError(res.status, `The relay at ${base} is not answering (${res.status})`)
      out = await res.json()
    } catch (err) {
      if (err instanceof RelayError) throw err
      if (signal?.aborted) throw err
      throw new RelayError(0, `Could not reach the relay at ${base} (${err.cause?.code ?? err.name})`, err.cause?.code)
    }
    if (!res.ok) throw new RelayError(res.status, cleanLine(out?.error, 200) || `relay answered ${res.status}`)
    return out
  }

  const myName = name => cleanLine(name, 40) || store.setting('name') || defaultName()
  const myRelay = otherwise => store.setting('relay') ?? parseRelay(process.env.ME2U_RELAY || otherwise).text
  // Saved only once a relay has answered, so a failed first try leaves nothing behind.
  const save = mine => { store.set('name', mine.name); store.set('relay', mine.relay) }
  const safety = contact => crypto.safetyNumber({ id: myId, box: me.box.x }, contact)

  function receive(item) {
    if (item.kind === 'pair') {
      const invite = store.get('SELECT * FROM invites WHERE slot = ?', item.id)
      if (!invite) return
      const card = crypto.openCard(invite.secret, 'joiner', item.body)
      if (card.id !== item.sender || card.id === myId) throw new Error('card does not match sender')
      parseRelay(card.relay)
      const contact = store.addContact(card, invite.alias)
      store.run('DELETE FROM invites WHERE slot = ?', item.id)
      store.addNotice(contact.id, `${contact.alias} used your link, so you are now connected. New messages from ${contact.alias} wait silently until the user asks for them, or says "listen for ${contact.alias} here" in the chat that should answer.`, invite.chat)
      return
    }
    const contact = store.contactById(item.sender)
    if (!contact) return
    const env = JSON.parse(item.body)
    if (env.id !== item.id) throw new Error('mislabelled message')
    const body = crypto.open(me, contact, env)
    if (typeof body.text !== 'string' || body.text.length > MAX_TEXT || !/^c_[\w-]{12}$/.test(body.conversation))
      throw new Error('malformed message')
    store.ensureConversation(body.conversation, contact.id, cleanLine(body.topic, 100))
    store.addMessage({
      id: env.id, conversation: body.conversation, contact: contact.id, direction: 'in', text: body.text,
      expectsReply: body.expects_reply === true, ts: Date.now(), state: 'new',
    })
  }

  return {
    me, myId, safety,

    /** Collects mail. With `wait`, holds the request open until something arrives. */
    async pull({ wait = 0, signal } = {}) {
      const relay = store.setting('relay')
      if (!relay) return 0
      const { items } = await call(relay, 'GET', `/v1/inbox?wait=${wait}`, undefined, { signal, timeout: (wait + 15) * 1000 })
      for (const item of items) {
        // Anything that fails its checks is forged or corrupt. Drop it, or it would block the queue forever.
        try { receive(item) } catch (err) {
          if (err.code === 'ERR_SQLITE_ERROR') throw err
          console.error(`me2u: dropped an invalid item from the relay (${err.message})`)
        }
      }
      if (items.length) await call(relay, 'POST', '/v1/ack', { items: items.map(({ sender, id }) => ({ sender, id })) })
      return items.length
    },

    async invite({ alias, name, chat } = {}) {
      const mine = { name: myName(name), relay: myRelay(DEFAULT_RELAY) }
      const secret = crypto.newInviteSecret(), slot = crypto.inviteSlot(secret)
      const { expires } = await call(mine.relay, 'POST', '/v1/invite', { slot, card: crypto.sealCard(me, secret, 'inviter', mine) })
      save(mine)
      store.run('INSERT INTO invites (slot, secret, alias, expires, chat) VALUES (?, ?, ?, ?, ?)', slot, secret, alias ?? null, expires, chat ?? null)
      return { link: crypto.inviteLink(mine.relay, secret), expires, name: mine.name }
    },

    async join({ link, alias, name }) {
      const { relay, secret } = crypto.readInviteLink(link), slot = crypto.inviteSlot(secret)
      const before = store.contactById(store.setting(`joined:${slot}`) ?? '')
      if (before) return { contact: before, name: store.setting('name') } // the same link again: nothing left to do
      const mine = { name: myName(name), relay: myRelay(relay) }
      const spent = err => { throw err.status === 404 ? new Error('This link has expired or was already used. Ask for a new one.') : err }
      const { card: sealed } = await call(relay, 'GET', `/v1/invite?slot=${slot}`).catch(spent)
      const card = crypto.openCard(secret, 'inviter', sealed)
      if (card.id === myId) throw new Error('This is your own link. Send it to the person you want to connect with.')
      parseRelay(card.relay)
      const known = store.contactById(card.id)
      // Open our mailbox first: the inviter may write the moment they see us join.
      await call(mine.relay, 'POST', '/v1/allow', { sender: card.id, allow: true })
      try {
        await call(relay, 'POST', '/v1/join', { slot, card: crypto.sealCard(me, secret, 'joiner', mine) }).catch(spent)
      } catch (err) {
        if (!known) await call(mine.relay, 'POST', '/v1/allow', { sender: card.id, allow: false }).catch(() => {})
        throw err
      }
      save(mine)
      const contact = store.addContact(card, alias)
      store.set(`joined:${slot}`, contact.id)
      return { contact, name: mine.name }
    },

    /** Works offline too: mail from anyone who isn't a contact is dropped on arrival. */
    async remove(contact) {
      store.run('DELETE FROM contacts WHERE id = ?', contact.id)
      store.run('DELETE FROM listening WHERE contact = ?', contact.id)
      store.run(`UPDATE messages SET state = 'read' WHERE contact = ?`, contact.id)
      await call(store.setting('relay'), 'POST', '/v1/allow', { sender: contact.id, allow: false }).catch(() => {})
    },

    /** Messages that may still go to this contact without the user approving each one. */
    autoLeft(contact) {
      const { t } = store.get(`SELECT max(ts) t FROM messages WHERE contact = ? AND direction = 'out' AND auto = 0`, contact.id)
      const since = Math.max(Date.now() - 3_600_000, t ?? 0)
      return AUTO_PER_HOUR - store.get(`SELECT count(*) n FROM messages WHERE contact = ? AND auto = 1 AND ts > ?`, contact.id, since).n
    },

    async send(contact, { text, conversation, topic, expectsReply, auto, owner, holdMs = 0 }) {
      const id = conversation ?? `c_${crypto.randomId(9)}`
      if (conversation && store.conversation(conversation)?.contact !== contact.id)
        throw new Error(`There is no conversation ${conversation} with ${contact.alias}. Leave it out to start a new one.`)
      const row = store.ensureConversation(id, contact.id, cleanLine(topic, 100), owner)
      const env = crypto.seal(me, contact, { conversation: id, topic: row.topic, text, expects_reply: expectsReply })
      // Set before sending: a fast reply must find this chat as the owner.
      store.run('UPDATE conversations SET owner = ?, seen_by = ?, hold_until = ? WHERE id = ?', owner, owner, Date.now() + holdMs, id)
      try { await call(contact.relay, 'POST', '/v1/send', env) } catch (err) {
        store.run('UPDATE conversations SET hold_until = 0 WHERE id = ?', id)
        if (err.status === 403) throw new Error(`${contact.alias} is not accepting messages from you. They may have removed you; a new link would reconnect you.`)
        throw err
      }
      store.addMessage({ id: env.id, conversation: id, contact: contact.id, direction: 'out', text, expectsReply, auto, ts: env.ts, state: 'read' })
      return { conversation: id, messageId: env.id }
    },

    collected: async (contact, id) =>
      (await call(contact.relay, 'GET', `/v1/status?to=${contact.id}&id=${id}`)).collected,
  }
}
