# Lutine

A tighten-only gate for AI agents that touch production, plus planned insurance cover for what still gets
through. This repo holds the pre-launch landing page and the rule engine behind its live demo.

- **Engine and rules:** [`ENGINE.md`](ENGINE.md). Read this first, or give it to your AI assistant.
- **Engine code:** `assets/engine.js`. It is plain ES modules with no dependencies and runs in the
  browser and in Node 20+.

## Run it

```sh
python3 -m http.server 5933
# open http://localhost:5933
```

It needs a server rather than `file://` because of ES modules and video.

## Test the engine quickly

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
| `brand/hero`, `brand/stills` | FLUX.2 Klein source stills (rendered locally with `mflux`) and the prompts (`gen*.sh`) |
| `brand/animate.py` | still → loop (lamp flicker, lighthouse pulse, rain, sea ripple, lightning, camera breathe) |

To rebuild a loop, for example the hero:

```sh
python3 brand/animate.py brand/hero/wide_61_seed_61.png assets/hero 1600 800 breathe flicker pulse=0.745,0.255 rain=90 sea=0.645 seaamp=2.5
```

Pre-launch: no insurance product is offered, and the premium on the page is an illustration.
