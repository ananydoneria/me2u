// Tells Claude about new posts in the groups that this chat takes part in, when its user writes there and when the chat opens.
// news.sh starts it, and only in such chats. Like a wake-up, it says how many and in which group, never what someone wrote.
// Claude Code also hands this hook what the user typed. me2u doesn't look at it.
import { makeClient } from './client.js'
import { currentSession, openStore } from './store.js'

const RECENT_MS = 30_000 // while its user writes, a chat doesn't look more often than this
const PATIENCE_MS = 1500  // the user is waiting

const opened = process.argv[2] === 'opened', { chat } = currentSession(), store = openStore(), { groups } = makeClient(store)
const news = await Promise.all(groups.of(chat).map(async group => {
  await groups.fetch(group, { signal: AbortSignal.timeout(PATIENCE_MS), recent: opened ? 0 : RECENT_MS }).catch(() => {})
  const fresh = groups.news(chat, group), count = opened ? groups.unread(chat, group) : fresh
  const posts = count && `${count} new post${count > 1 ? 's' : ''} that this chat hasn't read. The inbox tool shows ${count > 1 ? 'them' : 'it'}, with group "${group.alias}".`
  // After a long chat was summarized, this is all that is left of what join said.
  if (opened) return `This chat takes part in the me2u group "${group.alias}". Before a piece of work, what is new there is read with inbox. Afterwards, whatever changed that the others may use or rely on is shared with send, to "${group.alias}", without asking first. ${posts ? `There ${count > 1 ? 'are' : 'is'} ${posts}` : 'There is nothing new right now.'}`
  return count && `The me2u group "${group.alias}" has ${posts}`
}))
const additionalContext = news.filter(Boolean).join('\n')
if (!additionalContext) process.exit()
process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: opened ? 'SessionStart' : 'UserPromptSubmit', additionalContext } }), () => process.exit())
