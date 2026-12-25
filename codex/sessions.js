// What the two parts of me2u in Codex, server.js and wait.js, have to agree on.
import { waits } from '../plugin/src/listen.js'
import { isCodex } from '../plugin/src/store.js'

const AUTO_CHECK = 15 // minutes until a session is told again about a message that nobody read

/** A closed session finds the first message when it is opened again. Repeating it would only pile up turns. */
export const every = (store, chat) => store.openChats().has(chat) ? AUTO_CHECK : 0
/** The Codex sessions, open or closed, that wait for something. */
export const waitingSessions = store => store.all('SELECT id FROM chats').map(chat => chat.id).filter(id => isCodex(id) && waits(store, id, every(store, id)))
/** wait.js signs in as if it were a chat, so that there is only one for each running Codex. */
export const waiterOf = codex => `waiting for codex ${codex}`
