// PreToolUse hook: which of me2u's own tools run without a permission prompt. hooks.json calls it for these five only,
// and the list is checked here as well, so that no mistake there can open up another tool.
//
// The send tool itself refuses unless that contact is set to "auto". Connecting, changing or removing a contact, and
// sending to someone set to "ask" always bring up Claude Code's prompt (requiresUserInteraction in mcp.js).
let call = ''
for await (const chunk of process.stdin) call += chunk
if (/^mcp__plugin_me2u_me2u__(inbox|contacts|invite|listen|send)$/.test(JSON.parse(call).tool_name))
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow' } }))
