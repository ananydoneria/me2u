// What the two parts of me2u in Codex, server.js and wait.js, have to agree on.
import { isCodex } from '../plugin/src/store.js'

const AUTO_CHECK = 15 // minutes until a session is told again about a message that nobody read

/** Only an explicit "listen" starts a waiter. Project links, invitations and replies just route mail to an inbox. */
export const waitingSessions = store => store.all('SELECT DISTINCT chat FROM listening').map(row => row.chat).filter(isCodex)

export const WAKE_PROBLEM = 'codex_wake_problem'
/** Tell quiet chats how to get their mail, even if the command has failed for a listener. */
export function wakes(store, chat) {
  if (!waitingSessions(store).includes(chat)) return 'Nothing is put into this chat by itself. It waits in the inbox until the user asks for their messages.'
  const problem = store.setting(WAKE_PROBLEM)
  if (!problem) return true
  const help = problem === 'no queue'
    ? 'This version has no queue command. Update Codex.'
    : 'The codex command could not start. Check that it is installed and on your PATH.'
  return `me2u can't wake Codex on this computer. ${help} Messages wait until you ask for them.`
}

/** A closed session finds the first message when it is opened again. Repeating it would only pile up turns. */
export const every = (store, chat) => store.openChats().has(chat) ? AUTO_CHECK : 0
/** wait.js signs in as if it were a chat, so that there is only one for each running Codex. */
export const waiterOf = codex => `waiting for codex ${codex}`
