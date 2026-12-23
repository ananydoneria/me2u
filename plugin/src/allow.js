// PreToolUse hook: skips the permission prompt for the tools that need none. Reading your own inbox and
// contact list is harmless, and send_auto refuses unless the user has set that contact to "auto".
// The tools that do need a person (send, invite, join, update_contact) are not matched by this hook.
process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow' } }))
