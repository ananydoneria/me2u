// Groups, for projects that several people work on. What someone shares is kept once on the relay, encrypted, for 14 days, and
// every member fetches it. Nobody is woken for it: each chat that takes part has its own place in the list, and reads on from
// there when it suits.
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import * as crypto from './crypto.js'
import { cleanLine, slug } from './store.js'

export const MAX_POST = 8000
const SHARES_PER_HOUR = 30 // posts without approval in one group, from all of this user's chats together
const KEPT_MS = 14 * 86_400_000
const IN_FULL = 20_000     // characters that a chat gets to read at once; what is older than that comes as headlines
const HEADLINES = 100

export function makeGroups({ store, me, call, myName, myRelay, checkRelay, save }) {
  const { run, get, all } = store, myId = crypto.idOf(me), relay = () => store.setting('relay')
  const byId = id => get('SELECT * FROM groups WHERE id = ?', id)
  const ownCard = (group, mine) => crypto.sealCard(me, ...crypto.memberCard(group), { name: mine.name })

  const noLongerIn = group => new Error(`This user is no longer in the group ${group.alias}. A new link from someone in it would bring them back.`)
  /** Says what a refusal by the relay means for a group. */
  const explain = group => err => {
    if (err.status === 404) throw new Error(err.message === 'not found' ? 'This me2u server is too old for groups. Whoever runs it has to update it first.' : 'This link has expired or was ended. Ask for a new one.')
    if (err.status !== 403 || !group || !/not in this group/.test(err.message)) throw err
    run('UPDATE groups SET gone = 1 WHERE id = ?', group.id)
    throw noLongerIn(group)
  }

  const meet = (group, id, name) => run('INSERT INTO members VALUES (?, ?, ?) ON CONFLICT (grp, id) DO UPDATE SET name = excluded.name', group.id, id, cleanLine(name, 40) || 'someone')
  /** Members go by the name they give themselves, with a piece of their id if two in the group use the same one. */
  function nameOf(group, id) {
    const name = get('SELECT name FROM members WHERE grp = ? AND id = ?', group.id, id)?.name ?? 'someone'
    return get('SELECT count(*) n FROM members WHERE grp = ? AND name = ? COLLATE NOCASE', group.id, name).n > 1 ? `${name} (${id.slice(0, 4)})` : name
  }

  /** The relay's time for a post. A nonsensical one must not get in the way of reading. */
  const when = created => Math.min(Number(created) || Date.now(), Date.now())

  /** Returns whether the writer was new to us. */
  function receive(group, { n, sender, body, created }) {
    const env = JSON.parse(body)
    if (env.from !== sender) throw new Error('mislabelled post')
    const { name, topic, text } = crypto.openPost(group, env)
    if (typeof text !== 'string' || !text.trim() || text.length > MAX_POST) throw new Error('malformed post')
    const known = get('SELECT 1 FROM members WHERE grp = ? AND id = ?', group.id, sender)
    meet(group, sender, name)
    run('INSERT OR IGNORE INTO posts (grp, n, id, sender, topic, text, ts) VALUES (?, ?, ?, ?, ?, ?, ?)',
      group.id, n, env.id, sender, cleanLine(topic, 100) || null, text, when(created))
    return !known
  }

  function add({ id, key, title }) {
    const before = byId(id)
    if (before && !before.gone) return before
    run('UPDATE groups SET alias = id WHERE gone = 1 AND alias = ?', slug(title)) // one that this user is no longer in makes room
    run(`INSERT INTO groups (id, key, title, alias) VALUES (?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET gone = 0, alias = excluded.alias`,
      id, key, title, store.freeName(slug(title) || 'group'))
    return byId(id)
  }

  /** The hook that mentions new posts looks for this file first, so that it costs all other chats nothing. */
  function mark(chat) {
    if (!/^[\w-]+$/.test(chat)) return // Codex has no such hook
    const folder = join(store.dir, 'groups')
    if (!get('SELECT 1 FROM following WHERE chat = ?', chat)) return rmSync(join(folder, chat), { force: true })
    mkdirSync(folder, { recursive: true })
    writeFileSync(join(folder, chat), '')
  }

  const place = (chat, group) => get('SELECT seen, told FROM following WHERE chat = ? AND grp = ?', chat, group.id)
  /** Not beyond what was fetched: one of this user's own posts may be here already while earlier ones of others are still missing. */
  const unread = (chat, group) => all(`SELECT * FROM posts WHERE grp = ? AND n > ? AND n <= (SELECT pulled FROM groups WHERE id = grp)
    AND (chat IS NULL OR chat != ?) ORDER BY n`, group.id, place(chat, group)?.seen ?? 0, chat)

  const groups = {
    all: () => all('SELECT * FROM groups WHERE gone = 0 ORDER BY alias'),
    /** A group by its name here, or by the one that its maker gave it. */
    named(name) {
      const wanted = String(name ?? '').trim()
      return get('SELECT * FROM groups WHERE alias = ? OR alias = ? OR title = ? COLLATE NOCASE ORDER BY alias = ? DESC, gone', wanted, slug(wanted), wanted, wanted)
    },
    /** The same for a name that may just as well be a contact's: what is meant for one person must not end up in a group. */
    find: name => store.contacts().some(c => c.alias === String(name ?? '').trim().toLowerCase()) ? undefined : groups.named(name),
    /** Throws if there is no such group. What was shared in one that this user has left can still be read. */
    need(name, { evenIfGone = false } = {}) {
      const group = groups.named(name), names = groups.all().map(g => g.alias)
      if (group?.gone && !evenIfGone) throw noLongerIn(group)
      if (!group) throw new Error(names.length ? `There is no group called "${name}". Groups: ${names.join(', ')}.` : 'This user is in no group yet. Use invite with a group to make one, or join with a link to one.')
      return group
    },
    nameOf,

    /** Makes a link to a group, and the group itself if there is none of that name. `chat` takes part from then on. */
    async invite({ group: wanted, name, chat }) {
      const mine = { name: myName(name), relay: myRelay() }, title = cleanLine(wanted, 40)
      if (!title) throw new Error('The group needs a name.')
      let group = groups.named(title), isNew = !group || Boolean(group.gone)
      if (isNew) {
        const made = { ...crypto.newGroup(), title }
        await call(mine.relay, 'POST', '/v1/group', { group: made.id, card: ownCard(made, mine) }).catch(explain())
        save(mine)
        group = add(made)
        meet(group, myId, mine.name)
      }
      const secret = crypto.newInviteSecret(), slot = crypto.inviteSlot(secret)
      const card = crypto.sealCard(me, secret, 'group', { ...mine, group: { id: group.id, key: group.key, title: group.title } })
      const { expires } = await call(mine.relay, 'POST', '/v1/group/link', { group: group.id, slot, card }).catch(explain(group))
      groups.follow(chat, group)
      return { link: crypto.inviteLink(mine.relay, secret, 'group'), expires, name: mine.name, group, isNew }
    },

    /** Which group a link leads to, and who made the link. */
    async peek(link) {
      const { relay, secret } = crypto.readInviteLink(link), slot = crypto.inviteSlot(secret)
      const joined = byId(store.setting(`joined:${slot}`) ?? '')
      if (joined && !joined.gone) return { slot, joined, title: joined.title }
      checkRelay(relay)
      const { card, members, group: id } = await call(relay, 'GET', `/v1/group/link?slot=${slot}`).catch(explain())
      const { name, group } = crypto.openCard(secret, 'group', card)
      if (!group || group.id !== id || !crypto.isKey(group.key)) throw new Error('This link is damaged. Ask for a new one.')
      return { slot, id, key: group.key, title: cleanLine(group.title, 40) || 'group', from: cleanLine(name, 40) || 'someone', members }
    },
    /** `chat` takes part from then on. Without one, the link is only looked at: it has to be used in the chat it is meant for. */
    async join({ link, name, chat }) {
      const found = await groups.peek(link), mine = { name: myName(name), relay: myRelay() }
      if (!chat) { save(mine); return { unused: true, title: found.title, from: found.from } }
      let group = found.joined
      if (!group) {
        await call(mine.relay, 'POST', '/v1/group/join', { slot: found.slot, card: ownCard(found, mine) }).catch(explain())
        save(mine)
        group = add(found)
        meet(group, myId, mine.name)
        store.set(`joined:${found.slot}`, group.id)
      }
      groups.follow(chat, group)
      return { group, name: mine.name }
    },

    // --- the chats that take part ---
    of: chat => all('SELECT g.* FROM groups g JOIN following f ON f.grp = g.id WHERE f.chat = ? AND g.gone = 0 ORDER BY g.alias', chat),
    /** A chat starts with what was shared in the two weeks before it joined. */
    follow(chat, group) {
      const { n } = get('SELECT max(n) n FROM posts WHERE grp = ? AND ts < ?', group.id, Date.now() - KEPT_MS)
      run('INSERT OR IGNORE INTO following VALUES (?, ?, ?, ?)', chat, group.id, n ?? 0, n ?? 0)
      mark(chat)
    },
    /** Without a `group`: this chat takes part in none any more. */
    unfollow(chat, group) {
      if (group) run('DELETE FROM following WHERE chat = ? AND grp = ?', chat, group.id)
      else run('DELETE FROM following WHERE chat = ?', chat)
      mark(chat)
    },
    follows: (chat, group) => Boolean(place(chat, group)),
    unread: (chat, group) => unread(chat, group).length,
    /** How many posts this chat has not read, if there are some that it has not been told about. */
    news(chat, group) {
      const posts = unread(chat, group), newest = posts.at(-1)?.n ?? 0
      return run('UPDATE following SET told = ? WHERE chat = ? AND grp = ? AND told < ?', newest, chat, group.id, newest) ? posts.length : 0
    },

    // --- posts ---
    /** Fetches what was shared since the last time, unless that was less than `recent` ago. What fails its checks is forged or corrupt, and is left out. */
    async fetch(group, { signal, recent = 0 } = {}) {
      if (Date.now() - group.checked < recent) return
      let after = group.pulled, stranger = false
      for (let more = true; more;) {
        const answer = await call(relay(), 'GET', `/v1/group/posts?group=${group.id}&after=${after}`, undefined, { signal }).catch(explain(group))
        more = answer.more && answer.posts.length > 0
        for (const post of answer.posts) {
          if (!(Number.isSafeInteger(post.n) && post.n > after)) return
          after = post.n
          try { stranger = receive(group, post) || stranger } catch (err) {
            if (err.code === 'ERR_SQLITE_ERROR') throw err
            console.error(`me2u: dropped an invalid post from the relay (${err.message})`)
          }
        }
        run('UPDATE groups SET pulled = max(pulled, ?), checked = ?, gone = 0 WHERE id = ?', after, Date.now(), group.id)
      }
      if (stranger) await groups.people(group, { signal }).catch(() => {}) // so that two people with one name are told apart
    },
    /**
     * What this chat has not read yet, which counts as read from now on: the newest posts in full, and if there are a great
     * many, the older ones as headlines. For a chat that takes no part, it is what was shared in the last two weeks.
     */
    read(chat, group) {
      const mine = place(chat, group), posts = unread(chat, group).filter(p => mine || p.ts > Date.now() - KEPT_MS)
      let size = 0, full = posts.length
      while (full > 0 && ((size += posts[full - 1].text.length + 200) <= IN_FULL || full === posts.length)) full--
      if (posts.length) run('UPDATE following SET seen = max(seen, ?), told = max(told, ?) WHERE chat = ? AND grp = ?', posts.at(-1).n, posts.at(-1).n, chat, group.id)
      return { posts: posts.slice(full), headlines: posts.slice(Math.max(0, full - HEADLINES), full), older: Math.max(0, full - HEADLINES) }
    },
    open: (group, numbers) => numbers.map(n => get('SELECT * FROM posts WHERE grp = ? AND n = ?', group.id, n)).filter(Boolean),
    latest: (group, limit) => all('SELECT * FROM (SELECT * FROM posts WHERE grp = ? ORDER BY n DESC LIMIT ?) ORDER BY n', group.id, limit),

    /** Posts that may still go out in this hour without the user approving each one. */
    left(group) {
      const { t } = get('SELECT max(ts) t FROM posts WHERE grp = ? AND sender = ? AND auto = 0 AND chat IS NOT NULL', group.id, myId)
      return SHARES_PER_HOUR - get('SELECT count(*) n FROM posts WHERE grp = ? AND auto = 1 AND ts > ?', group.id, Math.max(Date.now() - 3_600_000, t ?? 0)).n
    },
    async share(group, { text, topic, auto, chat }) {
      const about = cleanLine(topic, 100) || null
      const env = crypto.sealPost(me, group, { name: myName(), topic: about ?? undefined, text })
      const { n, created, members } = await call(relay(), 'POST', '/v1/group/post', env).catch(explain(group))
      // Another chat may have fetched it in the meantime, without knowing where it came from.
      run(`INSERT INTO posts (grp, n, id, sender, topic, text, ts, chat, auto) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT DO UPDATE SET chat = excluded.chat, auto = excluded.auto`, group.id, n, env.id, myId, about, text, when(created), chat, auto ? 1 : 0)
      return { n, members }
    },

    // --- the people in it ---
    async people(group, { signal } = {}) {
      const { owner, members } = await call(relay(), 'GET', `/v1/group?group=${group.id}`, undefined, { signal }).catch(explain(group))
      for (const { id, card } of members) try {
        const shown = crypto.openCard(...crypto.memberCard(group), card)
        if (shown.id === id) meet(group, id, shown.name)
      } catch {} // not a card of this group: whoever it is can't read anything either
      return members.map(({ id }) => ({ id, name: nameOf(group, id), runsIt: id === owner }))
    },
    /** Only for the person who runs the group, which is its maker; the relay sees to that. Also ends all open links to it. */
    async remove(group, who) {
      const wanted = String(who).trim().toLowerCase(), people = (await groups.people(group)).filter(p => p.id !== myId)
      const called = test => people.filter(p => test(p.name.toLowerCase()) || test(store.contactById(p.id)?.alias ?? ''))
      const [found, another] = [name => name === wanted, name => name.startsWith(wanted)].map(called).find(f => f.length) ?? []
      if (!found || another) throw new Error(`${found ? `Several people in ${group.alias} go by "${who}"` : `Nobody in ${group.alias} is called "${who}"`}. Others in it: ${people.map(p => p.name).join(', ') || 'nobody'}.`)
      await call(relay(), 'POST', '/v1/group/leave', { group: group.id, member: found.id }).catch(explain(group))
      return found.name
    },
    async leave(group) {
      await call(relay(), 'POST', '/v1/group/leave', { group: group.id }).catch(err => { if (err.status !== 403) throw err })
      run('UPDATE groups SET gone = 1 WHERE id = ?', group.id)
      for (const { chat } of all('SELECT chat FROM following WHERE grp = ?', group.id)) groups.unfollow(chat, group)
    },
  }
  return groups
}
