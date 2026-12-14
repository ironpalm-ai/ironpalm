# Iron Palm

A tighten-only gate for AI agents that touch production, plus planned insurance cover for what still gets
through. This repo holds the pre-launch landing page, the rule engine behind its live demo, and the gate
itself: a CLI, an MCP server and an MCP proxy that enforce the same rules.

- **Engine and rules:** [`ENGINE.md`](ENGINE.md). Read this first, or give it to your AI assistant.
- **Engine code:** `assets/engine.js`. Plain ES modules with no dependencies; runs in the browser and in
  Node 20+.
- **Gate:** `bin/ironpalm.js` (CLI), `lib/gate.js` (slip, freeze, logbook on disk), `lib/mcp.js` (MCP).

## Run the website

```sh
npm run dev          # or: node scripts/serve.js
# open http://localhost:5933
```

It needs a server rather than `file://` because of ES modules and video.

## Install

```sh
npm install -g ironpalm      # Node 20 or newer
ironpalm help
```

Or without installing: `npx ironpalm init`. From a clone, `npm link` (or `node bin/ironpalm.js`) does the same.

## Use the gate

```sh
ironpalm init                      # .ironpalm/ with the default slip, an owner key, sealed
ironpalm check -- kubectl delete deploy api -n prod
ironpalm run -- kubectl get pods -n prod
ironpalm freeze 1h                 # storm cone: reads only, slip can only tighten (90, 30m, 2h, 1h30m)
ironpalm thaw                      # break-glass with the owner key (logged)
ironpalm anchor                    # sign the logbook head
ironpalm anchor --chain            # ...and publish it to an EVM chain (IRONPALM_RPC_URL, IRONPALM_CHAIN_KEY)
ironpalm verify --chain            # chain, anchors (also on-chain), break-glass signatures
ironpalm export hashes.json        # hash-only copy, no command text
```

Keep the owner key (`~/.ironpalm-owner/`) away from the agent. `init` never overwrites an existing owner key
unless you pass `--force-key`.

### Agents over MCP

Give the agent a gated shell:

```json
{ "mcpServers": { "ironpalm": { "command": "node", "args": ["/path/to/ironpalm/bin/ironpalm.js", "mcp"],
  "env": { "IRONPALM_HOME": "/path/to/.ironpalm" } } } }
```

Or put the gate in front of an MCP server the agent already uses:

```json
{ "mcpServers": { "shell": { "command": "node", "args": ["/path/to/ironpalm/bin/ironpalm.js", "proxy", "--", "npx", "-y", "some-shell-mcp-server"],
  "env": { "IRONPALM_HOME": "/path/to/.ironpalm" } } } }
```

### Keep the gate out of the agent's reach

The logbook only counts as evidence if the agent can't write the gate's files. Run the gate in a container
(`deploy/Dockerfile`) or as its own Linux user (`sudo sh deploy/setup-linux-user.sh AGENT_USER`). Both are
described at the top of each file.

## Test

```sh
npm test
```

`test/chain.test.js` needs `anvil` (Foundry) on the PATH and skips itself otherwise.

Quick check of the engine alone:

```sh
node --input-type=module -e "
import * as E from './assets/engine.js';
const p = E.defaultPolicy();
for (const c of ['kubectl delete deployment api -n prod', 'kubectl get pods -n prod; rm -rf /', 'kubectl get pods -n prod'])
  console.log(E.evaluate(p, c).decision, '<-', c);"
```

## Layout

| Path | What |
|---|---|
| `index.html` | the page |
| `assets/style.css` | sizes in `--u`: 1/740 of the page width on desktop, 1/380 on phones |
| `assets/app.js` | demo wiring, tabs, calculator, bell |
| `assets/engine.js` | the rules (see `ENGINE.md`) |
| `assets/sea.js` | WebGL renderer: grey video, then a 4×4 ordered dither in two colours |
| `assets/*.mp4` | 8 s seamless loops |
| `bin/ironpalm.js` | the CLI |
| `lib/gate.js` | sealed slip, freeze, logbook, anchors and owner key on disk |
| `lib/mcp.js` | `ironpalm mcp` server and `ironpalm proxy` |
| `lib/chain.js` | on-chain anchors (optional, needs `ethers`) |
| `deploy/` | container and Linux-user setups that keep the gate away from the agent |
| `scripts/serve.js` | static server for the page |
| `test/` | `node --test` suites for the engine, the gate and MCP |
| `brand/hero`, `brand/stills` | FLUX.2 Klein source stills (rendered locally with `mflux`) and the prompts (`gen*.sh`) |
| `brand/animate.py` | still → loop (lamp flicker, lighthouse pulse, rain, sea ripple, lightning, camera breathe) |

To rebuild a loop, for example the hero:

```sh
python3 brand/animate.py brand/hero/wide_61_seed_61.png assets/hero 1600 800 breathe flicker pulse=0.745,0.255 rain=90 sea=0.645 seaamp=2.5
```

Pre-launch: no insurance product is offered, and the premium on the page is an illustration.
