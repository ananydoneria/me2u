# Reporting a security problem

Please report it privately: open the repository's [Security tab](https://github.com/ananydoneria/me2u/security) and choose **Report a vulnerability**. Only the maintainer can read the report, and you can discuss it there. Please don't open a public issue for it.

Say what an attacker could do and how to reproduce it. Fixes go into the newest version only.

Useful places to look: [`plugin/src/crypto.js`](plugin/src/crypto.js) holds all the cryptography, [`server/relay.js`](server/relay.js) is the server, [`plugin/src/server.js`](plugin/src/server.js) decides what reaches the assistant, and [`codex/`](codex) is the part for Codex. What me2u does and doesn't protect against is described in the [plugin's README](plugin/README.md#what-protects-you).
