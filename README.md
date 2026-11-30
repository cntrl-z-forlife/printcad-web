# printcad-web

Static, browser-only demo of the printcad text-to-STEP pipeline.

Everything runs client-side:

- OpenRouter API calls (you paste your own limited key)
- Agent tool loop (JavaScript)
- Geometry: Pyodide + [OCP.wasm](https://github.com/yeicor/OCP.wasm) so `build123d` executes in the browser
- Three.js preview of the tessellated solid (Z-up, orbit controls, auto-rotate toggle)
- STEP / model.py / params.json download



## Run locally

```bash
# any static server
python -m http.server 8000
# open http://localhost:8000
```

1. Paste an OpenRouter key.
2. Click “Initialize CAD engine” (downloads Pyodide + build123d/OCP.wasm; first load is slow).
3. Describe a part and click Generate.
4. Second-take edits reuse the same session (params + model.py).
5. Use **New Part / Reset** to clear the session without reloading Pyodide.


## What is still Python

Only the generated `model.py` and the one-time execution of it inside Pyodide. The harness, tool dispatch, OpenRouter client, session state, and UI are plain JavaScript.

## Limitations

- First load of OCP.wasm is large and slow.
- Inspect returns bbox, validity, volume, and solid count (the CLI also does prompt-vs-STEP checks).
- `ask_user` renders an interactive form in the browser and waits for answers (or defaults). It is no longer defaults-only.
- Browser CORS and OpenRouter rate limits apply. When using `openrouter/free` the agent retries across the free model list on 429/5xx/timeouts.
- Curve-network / Gordon surfaces are disabled in this WASM build.
- Not a full replacement for the CLI’s multi-model fallback and strict linting, but the core checks (syntax, BuildPart +=, hull import, geometry validation) are ported.

## Streamlit wrapper

`app.py` is an optional password-gated Streamlit wrapper around the CLI. The primary demo is the static `index.html`. The Streamlit app reads `OPENROUTER_API_KEY` from the environment and does not pass the key on the command line.
