// Import before the shared server, which opens the database as soon as it loads.
import { statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { home } from '../plugin/src/store.js'

// A separate Codex folder is optional. Pass the chosen absolute path to wait.js too:
// it starts in a different working directory, possibly much later.
const base = resolve(home()), separate = join(base, 'codex')
const useSeparate = !process.env.ME2U_HOME && statSync(separate, { throwIfNoEntry: false })?.isDirectory()
process.env.ME2U_HOME = useSeparate ? separate : base
