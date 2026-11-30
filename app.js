/* printcad browser agent — OpenRouter tool calling + Pyodide/OCP.wasm build123d */

const SYSTEM = `You are printcad, an engineering CAD agent.
Goal: turn a user's text into a watertight build123d solid and export STEP for Fusion 360 finishing.
Units are millimeters. Never invent inches. Convert any user inches or cm to mm before set_params.

Workflow for a NEW part:
1. If the user named a product (phone, console, camera), call lookup_device.
2. If required sizes or choices are missing, call ask_user once with short clear questions. The page will show a form and wait. Do not invent critical dimensions. After you receive the answers, continue modeling.
3. set_spec
4. set_params with every dimension named
5. write_model
6. run_model
7. inspect
8. If inspect or run_model fails, apply_patch or rewrite model.py and run_model again. Do not finish until you have tried at least one fix.
9. finish — list assumptions. ok=false only if you still cannot produce a valid STEP after fixing.

Workflow for a SECOND TAKE / edit:
- Dimensional change only → set_params (merge) then run_model then inspect
- Small feature change → apply_patch on model.py then run_model then inspect
- Do not regenerate model.py from scratch if params or a patch will do

model.py contract:
- Define exactly: def build(params: dict):
- Read EVERY size from params[name]
- Return one solid
- Units in params are millimeters
- from build123d import * does NOT define bare X/Y/Z. Use Axis.Z (compat also injects X/Y/Z aliases)
- Prefer builder style. Always return part.part or a Shape
- Sit the part on the XY plane: lowest Z = 0
- Keep model.py under ~150 lines

build123d guardrails (WASM):
- Never do \`bp += ...\` on a BuildPart context. Use \`add(...)\` inside \`with BuildPart() as bp:\` or fuse \`bp.part + other\` outside the with-block.
- Never import \`hull\` from \`build123d.operations_generic\` (it does not exist). For a regular dodecahedron call \`regular_dodecahedron(side_mm)\` — compat injects it.
- Do not use Gordon surface / curve networks; ocp_gordon is unavailable in this WASM build.
- Keep fillet radii strictly smaller than half the adjacent wall thickness.
- Convert any user inches/cm to mm in set_params (1 in = 25.4 mm, 1 cm = 10 mm).

Print-aware defaults: FDM walls >= 1.6 mm, clearance holes slightly oversized (M3 ~3.4 mm, M4 ~4.4 mm, M5 ~5.4 mm).
When inspect reports errors, fix the code. Call finish when the STEP is good or when you cannot proceed.
`;

const TOOLS = [
  {
    type: "function",
    function: {
      name: "set_spec",
      description: "Create or replace the engineering spec. Units always millimeters.",
      parameters: {
        type: "object",
        properties: {
          summary: { type: "string" },
          process: { type: "string" },
          envelope_mm: { type: "array", items: { type: "number" }, minItems: 3, maxItems: 3 },
          print_orientation: { type: "string" },
          family: { type: "string" },
          notes: { type: "array", items: { type: "string" } },
          constraints: { type: "array", items: { type: "string" } },
        },
        required: ["summary"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "set_params",
      description: "Create or merge named numeric parameters. Prefer this for dimensional changes.",
      parameters: {
        type: "object",
        properties: {
          values: { type: "object", additionalProperties: { type: "number" } },
          units: { type: "object", additionalProperties: { type: "string" } },
          replace: { type: "boolean" },
        },
        required: ["values"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "write_model",
      description: "Write the full build123d model.py. Must define build(params: dict) and return a single solid.",
      parameters: {
        type: "object",
        properties: { code: { type: "string" } },
        required: ["code"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "apply_patch",
      description: "Replace an exact substring in model.py.",
      parameters: {
        type: "object",
        properties: {
          old_str: { type: "string" },
          new_str: { type: "string" },
        },
        required: ["old_str", "new_str"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "run_model",
      description: "Execute model.py with current params, export STEP, and return a report.",
      parameters: { type: "object", properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "inspect",
      description: "Return the last run report (bbox, validity, errors).",
      parameters: { type: "object", properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "lookup_device",
      description: "Look up published outer dimensions for a named phone.",
      parameters: {
        type: "object",
        properties: { query: { type: "string" } },
        required: ["query"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "ask_user",
      description: "Ask the human clarifying questions when required dimensions or choices are missing. Call this with a list of short questions. The UI will pause and show a form. Do not invent critical sizes if you can ask instead. You may also pass optional default assumptions the user can accept.",
      parameters: {
        type: "object",
        properties: {
          questions: {
            type: "array",
            description: "List of questions. Each item can be a plain string or an object with a question/text field.",
            items: {
              anyOf: [
                { type: "string" },
                { type: "object", properties: { question: { type: "string" }, text: { type: "string" }, id: { type: "string" } } },
              ],
            },
          },
          question: { type: "string", description: "Single question alternative if you cannot produce an array." },
          assumptions: {
            type: "array",
            description: "Optional default assumptions the user may accept instead of answering.",
            items: { type: "string" },
          },
        },
        required: [],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "finish",
      description: "Stop the tool loop and report the result.",
      parameters: {
        type: "object",
        properties: {
          summary: { type: "string" },
          ok: { type: "boolean" },
          follow_up: { type: "string" },
        },
        required: ["summary", "ok"],
      },
    },
  },
];

const DEVICES = {
  "iphone 12 mini": {
    length: 131.5, width: 64.2, thickness: 7.4, corner_r: 10.0,
    notes: [
      "Official body 131.5 x 64.2 x 7.4 mm.",
      "Camera bump sits proud of 7.4 mm; add camera_well extra depth.",
      "Buttons: volume + ring on left, power on right, Lightning on bottom.",
    ],
  },
  "iphone 12": { length: 146.7, width: 71.5, thickness: 7.4, corner_r: 11.0 },
  "iphone 13 mini": { length: 131.5, width: 64.2, thickness: 7.65, corner_r: 10.0 },
  "iphone 13": { length: 146.7, width: 71.5, thickness: 7.65, corner_r: 11.0 },
  "iphone 14": { length: 146.7, width: 71.5, thickness: 7.8, corner_r: 11.0 },
  "iphone 15": { length: 147.6, width: 71.6, thickness: 7.8, corner_r: 11.0 },
  "iphone 16": { length: 147.6, width: 71.6, thickness: 7.8, corner_r: 11.0 },
};

let pyodide = null;
let session = {
  spec: null,
  params: {},
  modelCode: "",
  report: null,
  stepBytes: null,
  mesh: null,
  dirty: false,
  blobUrl: null,
};
let viewerState = {
  raf: null,
  renderer: null,
  geometry: null,
  material: null,
  autoRotate: true,
};
const FREE_MODELS = [
  "nvidia/nemotron-3-ultra-550b-a55b:free",
  "nvidia/nemotron-3-super-120b-a12b:free",
  "cohere/north-mini-code:free",
  "poolside/laguna-s-2.1:free",
  "google/gemma-4-31b-it:free",
  "openrouter/free",
];

function log(msg) {
  const el = document.getElementById("log");
  el.textContent += (el.textContent ? "\n" : "") + msg;
  el.scrollTop = el.scrollHeight;
}

function clearLog() {
  document.getElementById("log").textContent = "";
}

async function initPyodide() {
  const status = document.getElementById("initStatus");
  status.textContent = "Loading Pyodide…";
  try {
    pyodide = await loadPyodide({ indexURL: "https://cdn.jsdelivr.net/pyodide/v0.29.5/full/" });
    status.textContent = "Loading micropip…";
    await pyodide.loadPackage("micropip");
    status.textContent = "Installing OCP.wasm + build123d (may take a minute)…";
    // Pin to versions that have matching WASM wheels.
    // build123d 0.10.0 wants cadquery-ocp>=7.8,<7.9 and lib3mf>=2.4.1.
    await pyodide.runPythonAsync(`
import micropip
# OCP (VTK-enabled, but fine in WASM)
await micropip.install("https://yeicor.github.io/OCP.wasm/cadquery-ocp/cadquery_ocp-7.8.1.2-cp313-cp313-pyodide_2025_0_wasm32.whl")
# lib3mf WASM wheel (satisfies lib3mf>=2.4.1)
await micropip.install("https://yeicor.github.io/OCP.wasm/lib3mf/lib3mf-2.4.1-cp313-cp313-pyodide_2025_0_wasm32.whl")
# Alias used by some build123d versions
micropip.add_mock_package("py-lib3mf", "2.4.1", modules={"py_lib3mf": "from lib3mf import *"})
await micropip.install("build123d==0.10.0", keep_going=True)
# Smoke-test + compatibility shims for OCP 7.8 (no OCP.collections, ocp_gordon wants new names)
import sys, types, traceback
try:
    import OCP
    coll = types.ModuleType("OCP.collections")
    # Map common new names to old TCol* classes that exist in 7.8
    try:
        from OCP.TColgp import TColgp_Array1OfPnt as Array1_gp_Pnt
        from OCP.TColgp import TColgp_Array1OfVec as Array1_gp_Vec
        from OCP.TColgp import TColgp_Array1OfPnt2d as Array1_gp_Pnt2d
        from OCP.TColgp import TColgp_HArray1OfPnt as HArray1_gp_Pnt
        coll.Array1_gp_Pnt = Array1_gp_Pnt
        coll.Array1_gp_Vec = Array1_gp_Vec
        coll.Array1_gp_Pnt2d = Array1_gp_Pnt2d
        coll.HArray1_gp_Pnt = HArray1_gp_Pnt
    except Exception as e:
        print("partial TColgp map", e)
    try:
        from OCP.TColStd import TColStd_Array1OfReal as Array1_Standard_Real
        from OCP.TColStd import TColStd_Array1OfInteger as Array1_Standard_Integer
        coll.Array1_Standard_Real = Array1_Standard_Real
        coll.Array1_Standard_Integer = Array1_Standard_Integer
    except Exception as e:
        print("partial TColStd map", e)
    sys.modules["OCP.collections"] = coll
    OCP.collections = coll
except Exception as e:
    print("collections stub failed", e)
# If gordon still can't import, replace it with a stub so basic solids work
try:
    import ocp_gordon
except Exception:
    gordon = types.ModuleType("ocp_gordon")
    def _gordon_stub(*a, **k):
        raise NotImplementedError("ocp_gordon not available in this WASM build (curve networks disabled)")
    gordon.interpolate_curve_network = _gordon_stub
    gordon.interpolate_curve_network_debug = _gordon_stub
    sys.modules["ocp_gordon"] = gordon
    print("ocp_gordon stubbed")
try:
    import build123d
    print("build123d import ok", getattr(build123d, "__version__", "?"))
except Exception:
    print("BUILD123D IMPORT FAILED:")
    print(traceback.format_exc())
    raise
`);
    status.textContent = "CAD engine ready";
    document.getElementById("runBtn").disabled = false;
    document.getElementById("editBtn").disabled = false;
    log("Pyodide + OCP.wasm + build123d ready.");
  } catch (err) {
    status.textContent = "Failed: " + err;
    log("Init error: " + err);
    console.error(err);
  }
}

function lookupDevice(query) {
  const q = String(query || "").toLowerCase().trim().replace(/-/g, " ");
  if (DEVICES[q]) return { found: true, device: { key: q, ...DEVICES[q] }, suggested_case_params: caseParams(DEVICES[q]) };
  for (const [key, data] of Object.entries(DEVICES)) {
    if (key.includes(q) || q.includes(key)) {
      return { found: true, device: { key, ...data }, suggested_case_params: caseParams(data) };
    }
  }
  // Token-overlap fuzzy match (same idea as printcad/catalog.py): need at least 2 shared tokens.
  const tokens = new Set(q.split(/\s+/).filter(Boolean));
  let best = null;
  let bestN = 0;
  for (const [key, data] of Object.entries(DEVICES)) {
    const keyTokens = key.split(/\s+/);
    let n = 0;
    for (const t of tokens) if (keyTokens.includes(t)) n++;
    if (n > bestN && n >= 2) {
      bestN = n;
      best = { key, data };
    }
  }
  if (best) return { found: true, device: { key: best.key, ...best.data }, suggested_case_params: caseParams(best.data) };
  return { found: false, hint: "unknown device; do not guess body size" };
}

function caseParams(device, wall = 2.0, clearance = 0.4, lip = 1.2) {
  return {
    device_length: device.length,
    device_width: device.width,
    device_thickness: device.thickness,
    corner_r: device.corner_r || 8.0,
    clearance,
    wall,
    lip,
    inner_length: device.length + 2 * clearance,
    inner_width: device.width + 2 * clearance,
    outer_length: device.length + 2 * clearance + 2 * wall,
    outer_width: device.width + 2 * clearance + 2 * wall,
    outer_height: device.thickness + clearance + wall + lip,
  };
}

async function runModelInPyodide() {
  if (!pyodide) throw new Error("CAD engine not initialized");
  if (!session.modelCode) throw new Error("no model.py");
  // Pass data as JSON strings so Python gets plain objects, not JsProxies
  pyodide.globals.set("user_params_json", JSON.stringify(session.params || {}));
  pyodide.globals.set("user_code", session.modelCode);
  const py = `
import json, io, traceback, sys, types, ast, re
# Ensure OCP.collections stub and ocp_gordon stub are in place
if "OCP.collections" not in sys.modules:
    try:
        import OCP
        coll = types.ModuleType("OCP.collections")
        try:
            from OCP.TColgp import TColgp_Array1OfPnt as Array1_gp_Pnt
            coll.Array1_gp_Pnt = Array1_gp_Pnt
        except Exception:
            pass
        sys.modules["OCP.collections"] = coll
        OCP.collections = coll
    except Exception:
        pass
if "ocp_gordon" not in sys.modules:
    try:
        import ocp_gordon
    except Exception:
        gordon = types.ModuleType("ocp_gordon")
        def _g(*a, **k):
            raise NotImplementedError("ocp_gordon unavailable")
        gordon.interpolate_curve_network = _g
        gordon.interpolate_curve_network_debug = _g
        sys.modules["ocp_gordon"] = gordon
params = json.loads(user_params_json)
# Ensure all values are plain Python numbers/strings
params = {k: (float(v) if isinstance(v, (int, float)) else v) for k, v in params.items()}

# Ported lint_model checks (syntax, BuildPart +=, hull import) before exec
code = user_code
if "def build(" not in code:
    raise RuntimeError("ERROR: model.py must define build(params)")
if re.search(r"\\b(from\\s+build123d\\.operations_generic\\s+import\\s+[^\\n]*\\bhull\\b|\\bimport\\s+hull\\b)", code):
    raise RuntimeError("ERROR: hull is not in this build123d; do not import it. Use regular_dodecahedron(side_mm).")
try:
    tree = ast.parse(code)
except SyntaxError as exc:
    raise RuntimeError("ERROR: syntax: " + str(exc))
# Track actual BuildPart context names only
builder_names = set()
for node in ast.walk(tree):
    if isinstance(node, ast.With):
        for item in node.items:
            call = item.context_expr
            func = getattr(call, "func", None)
            is_bp = isinstance(call, ast.Call) and (
                (isinstance(func, ast.Name) and func.id == "BuildPart") or
                (isinstance(func, ast.Attribute) and func.attr == "BuildPart")
            )
            if is_bp and item.optional_vars and isinstance(item.optional_vars, ast.Name):
                builder_names.add(item.optional_vars.id)
    if isinstance(node, ast.Assign) and isinstance(node.value, ast.Call):
        func = node.value.func
        is_bp = (isinstance(func, ast.Name) and func.id == "BuildPart") or (isinstance(func, ast.Attribute) and func.attr == "BuildPart")
        if is_bp:
            for t in node.targets:
                if isinstance(t, ast.Name):
                    builder_names.add(t.id)
for node in ast.walk(tree):
    if isinstance(node, ast.AugAssign) and isinstance(node.op, ast.Add):
        if isinstance(node.target, ast.Name) and node.target.id in builder_names:
            raise RuntimeError("ERROR: do not do bp += on a BuildPart context; use add() inside the with-block or fuse bp.part + other outside")
    if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Add):
        if isinstance(node.left, ast.Name) and node.left.id in builder_names:
            raise RuntimeError("ERROR: do not add to a BuildPart context; use add() inside the with-block or fuse bp.part + other outside")

ns = {"__name__": "__main__"}
try:
    exec(code, ns)
except Exception as e:
    raise RuntimeError("exec failed: " + str(e) + "\\n" + traceback.format_exc())
# Compat shims: Axis aliases and regular_dodecahedron
try:
    from build123d import Axis
    if "X" not in ns: ns["X"] = Axis.X
    if "Y" not in ns: ns["Y"] = Axis.Y
    if "Z" not in ns: ns["Z"] = Axis.Z
except Exception:
    pass
if "regular_dodecahedron" not in ns:
    def regular_dodecahedron(edge_mm):
        from build123d import Face, Shell, Solid, Vector, Wire
        phi = (1 + 5 ** 0.5) / 2
        raw = []
        for x in (-1, 1):
            for y in (-1, 1):
                for z in (-1, 1):
                    raw.append((x, y, z))
        for y in (-1 / phi, 1 / phi):
            for z in (-phi, phi):
                raw.append((0, y, z))
        for x in (-1 / phi, 1 / phi):
            for y in (-phi, phi):
                raw.append((x, y, 0))
        for x in (-phi, phi):
            for z in (-1 / phi, 1 / phi):
                raw.append((x, 0, z))
        scale = float(edge_mm) * phi / 2.0
        pts = [Vector(x * scale, y * scale, z * scale) for x, y, z in raw]
        # Minimal face construction: use the same neighbor walk the CLI uses
        n = len(pts)
        edge = min((pts[i] - pts[j]).length for i in range(n) for j in range(i + 1, n))
        tol = edge * 0.08
        nbrs = [[] for _ in range(n)]
        for i in range(n):
            for j in range(i + 1, n):
                if abs((pts[i] - pts[j]).length - edge) <= tol:
                    nbrs[i].append(j)
                    nbrs[j].append(i)
        faces_idx = []
        seen = set()
        def walk(path):
            if len(path) == 5:
                if path[0] in nbrs[path[-1]] and len(set(path)) == 5:
                    key = frozenset(path)
                    if key not in seen:
                        seen.add(key)
                        faces_idx.append(list(path))
                return
            for nxt in nbrs[path[-1]]:
                if nxt in path:
                    continue
                path.append(nxt)
                walk(path)
                path.pop()
        for a in range(n):
            for b in nbrs[a]:
                walk([a, b])
        faces = []
        for idx in faces_idx:
            p0, p1, p2 = pts[idx[0]], pts[idx[1]], pts[idx[2]]
            try:
                normal = (p1 - p0).cross(p2 - p0)
                center = p0
                for ii in idx[1:]:
                    center = center + pts[ii]
                center = center / len(idx)
                if normal.dot(center) < 0:
                    idx = list(reversed(idx))
            except Exception:
                pass
            wire = Wire.make_polygon([pts[i] for i in idx], close=True)
            faces.append(Face(wire))
        return Solid(Shell(faces))
    ns["regular_dodecahedron"] = regular_dodecahedron
if "build" not in ns:
    raise RuntimeError("model.py must define build(params)")
try:
    solid = ns["build"](params)
except Exception as e:
    raise RuntimeError("build() failed: " + str(e) + "\\n" + traceback.format_exc())
if solid is None:
    raise RuntimeError("build returned None")
solid = getattr(solid, "part", solid)
if hasattr(solid, "solid"):
    try:
        maybe = solid.solid()
        if maybe is not None:
            solid = maybe
    except Exception:
        pass
try:
    bb = solid.bounding_box()
    zmin = float(bb.min.Z)
    if abs(zmin) > 1e-6:
        from build123d import Location
        solid = solid.moved(Location((0.0, 0.0, -zmin)))
except Exception:
    pass

# Geometry validation before export
valid = True
warnings = []
errors = []
n_solids = 1
size_mm = None
bb_min = None
bb_max = None
volume_mm3 = None
try:
    valid = bool(solid.is_valid())
    if not valid:
        errors.append("solid.is_valid() is False")
except Exception:
    pass
try:
    solids = solid.solids() if hasattr(solid, "solids") else []
    n_solids = len(solids)
    if n_solids == 0:
        errors.append("no solids in result")
    elif n_solids > 1:
        warnings.append("multiple disjoint solids (%d)" % n_solids)
except Exception:
    pass
try:
    bb = solid.bounding_box()
    size_mm = [round(float(bb.size.X), 3), round(float(bb.size.Y), 3), round(float(bb.size.Z), 3)]
    bb_min = [round(float(bb.min.X), 3), round(float(bb.min.Y), 3), round(float(bb.min.Z), 3)]
    bb_max = [round(float(bb.max.X), 3), round(float(bb.max.Y), 3), round(float(bb.max.Z), 3)]
except Exception as e:
    warnings.append("bounding_box failed: " + str(e))
try:
    volume_mm3 = float(solid.volume)
except Exception:
    pass

from build123d import export_step
import tempfile, os
fd, path = tempfile.mkstemp(suffix=".step")
os.close(fd)
try:
    ok = export_step(solid, path)
    if ok is False:
        raise RuntimeError("export_step failed")
    with open(path, "rb") as f:
        step_bytes = f.read()
finally:
    try:
        os.remove(path)
    except Exception:
        pass
if not step_bytes:
    raise RuntimeError("export_step produced empty file")
verts, tris = [], []
tess_err = None
try:
    raw = solid.tessellate(0.5)
    verts = [(float(v.X), float(v.Y), float(v.Z)) for v in raw[0]]
    tris = [tuple(int(i) for i in tri) for tri in raw[1]]
    if not verts:
        tess_err = "tessellate returned empty mesh"
except Exception as e:
    tess_err = str(e)
    try:
        raw = solid.tessellate(1.0)
        verts = [(float(v.X), float(v.Y), float(v.Z)) for v in raw[0]]
        tris = [tuple(int(i) for i in tri) for tri in raw[1]]
        if verts:
            tess_err = None
    except Exception as e2:
        tess_err = f"{tess_err}; fallback: {e2}"
import base64
result = {
    "ok": len(errors) == 0,
    "valid": valid and len(errors) == 0,
    "size_mm": size_mm,
    "min": bb_min,
    "max": bb_max,
    "volume_mm3": volume_mm3,
    "n_solids": n_solids,
    "warnings": warnings,
    "errors": errors,
    "step_b64": base64.b64encode(step_bytes).decode(),
    "verts": verts,
    "tris": tris,
    "tess_err": tess_err,
}
json.dumps(result)
`;
  try {
    const raw = await pyodide.runPythonAsync(py);
    const data = JSON.parse(raw);
    session.stepBytes = Uint8Array.from(atob(data.step_b64), c => c.charCodeAt(0));
    session.mesh = { verts: data.verts || [], tris: data.tris || [] };
    session.tessErr = data.tess_err || null;
    const report = {
      ok: !!data.ok,
      valid: data.valid !== false,
      size_mm: data.size_mm || null,
      min: data.min || null,
      max: data.max || null,
      volume_mm3: data.volume_mm3 ?? null,
      n_solids: data.n_solids ?? 1,
      warnings: data.warnings || [],
      errors: [
        ...(data.errors || []),
        ...(data.tess_err ? ["preview: " + data.tess_err] : []),
      ],
      n_verts: data.verts?.length || 0,
      n_tris: data.tris?.length || 0,
    };
    session.report = report;
    session.dirty = false;
    return JSON.stringify(report);
  } catch (err) {
    // Mark previous geometry stale so updateUI never serves a STEP from a failed run.
    session.stepBytes = null;
    session.mesh = null;
    session.tessErr = String(err);
    const report = { ok: false, valid: false, errors: [String(err)], warnings: [], size_mm: null, volume_mm3: null, n_solids: 0 };
    session.report = report;
    return JSON.stringify(report);
  }
}

function normalizeQuestions(args) {
  const out = [];
  let raw = args.questions || args.question || args.q || [];
  // Models often stringify the array
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
      try { raw = JSON.parse(trimmed); } catch {}
    }
  }
  const list = Array.isArray(raw) ? raw : [raw];
  for (const item of list) {
    if (!item) continue;
    if (typeof item === "string") {
      // Nested stringified list
      const t = item.trim();
      if (t.startsWith("[") || t.startsWith("{")) {
        try {
          const parsed = JSON.parse(t);
          if (Array.isArray(parsed)) {
            out.push(...normalizeQuestions({ questions: parsed }));
            continue;
          }
        } catch {}
      }
      out.push({ id: String(out.length), text: item });
    } else if (typeof item === "object") {
      const text = item.question || item.text || item.q || item.prompt || JSON.stringify(item);
      out.push({ id: item.id || String(out.length), text });
    }
  }
  if (!out.length && typeof args.question === "string") {
    out.push({ id: "0", text: args.question });
  }
  return out;
}

function presentAskUser(args) {
  return new Promise((resolve) => {
    const questions = normalizeQuestions(args);
    const assumptions = Array.isArray(args.assumptions) ? args.assumptions : [];
    const area = document.getElementById("ask-area");
    const form = document.getElementById("askForm");
    const assumEl = document.getElementById("askAssumptions");
    form.innerHTML = "";
    if (!questions.length) {
      // Dumb model called it with nothing useful — treat as skip
      resolve(JSON.stringify({ status: "no_questions", answers: {}, assumptions }));
      return;
    }
    assumEl.textContent = assumptions.length
      ? "Suggested defaults: " + assumptions.join("; ")
      : "";
    questions.forEach((q, i) => {
      const wrap = document.createElement("div");
      wrap.className = "ask-q";
      const label = document.createElement("label");
      label.htmlFor = "ask_" + i;
      label.textContent = q.text;
      const input = document.createElement("input");
      input.type = "text";
      input.id = "ask_" + i;
      input.dataset.qid = q.id;
      input.placeholder = "your answer";
      wrap.appendChild(label);
      wrap.appendChild(document.createElement("br"));
      wrap.appendChild(input);
      form.appendChild(wrap);
    });
    area.classList.remove("hidden");
    area.scrollIntoView({ behavior: "smooth", block: "nearest" });
    log("Waiting for your answers…");

    const submit = document.getElementById("askSubmit");
    const defaultsBtn = document.getElementById("askDefaults");
    const cleanup = () => {
      area.classList.add("hidden");
      submit.onclick = null;
      defaultsBtn.onclick = null;
    };
    submit.onclick = () => {
      const answers = {};
      form.querySelectorAll("input").forEach((inp) => {
        answers[inp.dataset.qid] = inp.value.trim();
      });
      cleanup();
      log("Answers received.");
      resolve(JSON.stringify({ status: "answered", answers, assumptions }));
    };
    defaultsBtn.onclick = () => {
      cleanup();
      log("Using defaults / skipped.");
      resolve(JSON.stringify({ status: "defaults_accepted", answers: {}, assumptions }));
    };
  });
}

async function dispatch(name, args) {
  try {
    if (name === "set_spec") {
      session.spec = args;
      return "spec saved";
    }
    if (name === "set_params") {
      if (args.replace) session.params = {};
      const values = args.values || {};
      const coerced = {};
      for (const [k, v] of Object.entries(values)) {
        const n = Number(v);
        if (Number.isNaN(n)) return `ERROR: param ${k} is not a number (${JSON.stringify(v)})`;
        coerced[k] = n;
      }
      Object.assign(session.params, coerced);
      session.dirty = true;
      return JSON.stringify(session.params);
    }
    if (name === "write_model") {
      const code = args.code || "";
      if (code.length > 12000) return "ERROR: model.py too long";
      if (!code.includes("def build")) return "ERROR: must define build(params)";
      session.modelCode = code;
      session.dirty = true;
      return `wrote model.py (${code.length} chars)`;
    }
    if (name === "apply_patch") {
      if (!session.modelCode) return "ERROR: no model.py yet";
      if (!args.old_str) return "ERROR: old_str is empty";
      const count = session.modelCode.split(args.old_str).length - 1;
      if (count === 0) return "ERROR: old_str not found";
      if (count > 1) return `ERROR: old_str found ${count} times; make it unique`;
      // Use a replacer function so $& / $1 sequences in Python code are not corrupted.
      session.modelCode = session.modelCode.replace(args.old_str, () => args.new_str);
      session.dirty = true;
      return "patched";
    }
    if (name === "run_model" || name === "inspect") {
      if (name === "run_model") {
        return await runModelInPyodide();
      }
      return JSON.stringify(session.report || { ok: false, errors: ["no run yet"] });
    }
    if (name === "lookup_device") {
      return JSON.stringify(lookupDevice(args.query || ""));
    }
    if (name === "ask_user") {
      return await presentAskUser(args);
    }
    if (name === "finish") {
      if (args.ok && (session.dirty || !session.report?.ok)) {
        return "ERROR: call run_model and inspect first (session is dirty or last report failed). Do not finish ok=true until you have a successful run.";
      }
      session.finished = true;
      session.finishSummary = args.summary || "";
      session.finishOk = !!args.ok;
      return "finished";
    }
    return `unknown tool ${name}`;
  } catch (err) {
    return `ERROR: ${err}`;
  }
}

async function callOpenRouter(messages, apiKey, model, signal) {
  const controller = signal ? null : new AbortController();
  const timeout = controller ? setTimeout(() => controller.abort(), 120000) : null;
  const usedSignal = signal || controller.signal;
  try {
    const resp = await fetch("https://openrouter.ai/api/v1/chat/completions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        "HTTP-Referer": (typeof location !== "undefined" && location.origin) || "https://printcad.local",
        "X-Title": "printcad",
      },
      body: JSON.stringify({
        model,
        messages,
        tools: TOOLS,
        tool_choice: "auto",
        temperature: 0.2,
      }),
      signal: usedSignal,
    });
    if (!resp.ok) {
      const text = await resp.text();
      const err = new Error(`OpenRouter ${resp.status}: ${text.slice(0, 400)}`);
      err.status = resp.status;
      throw err;
    }
    return resp.json();
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

function isRetryable(err) {
  if (!err) return false;
  const status = err.status || 0;
  if (status === 429 || status === 408 || status >= 500 || status === 0) return true;
  const msg = String(err).toLowerCase();
  return msg.includes("timeout") || msg.includes("aborted") || msg.includes("rate") || msg.includes("overloaded");
}

function truncateToolArgs(msg) {
  if (!msg || !msg.tool_calls) return msg;
  const tool_calls = msg.tool_calls.map((tc) => {
    const args = tc.function?.arguments || "";
    if (args.length > 6000) {
      return {
        ...tc,
        function: {
          ...tc.function,
          arguments: JSON.stringify({ rejected: "arguments omitted from history; too large" }),
        },
      };
    }
    return tc;
  });
  return { ...msg, tool_calls };
}

async function runAgent(userText, mode) {
  const apiKey = document.getElementById("apiKey").value.trim();
  const model = document.getElementById("model").value.trim() || "openrouter/free";
  if (!apiKey) {
    log("Paste an OpenRouter API key first.");
    return;
  }
  if (!pyodide) {
    log("Initialize the CAD engine first.");
    return;
  }
  const runBtn = document.getElementById("runBtn");
  const editBtn = document.getElementById("editBtn");
  const resetBtn = document.getElementById("resetBtn");
  runBtn.disabled = true;
  editBtn.disabled = true;
  if (resetBtn) resetBtn.disabled = true;
  try {
    clearLog();
    session.finished = false;
    const modelBlock = session.modelCode
      ? `\n\nCURRENT MODEL.PY:\n\`\`\`python\n${session.modelCode}\n\`\`\`\n`
      : "\nMODEL.PY EXISTS: false\n";
    const context = `MODE: ${mode}\nUSER REQUEST:\n${userText}\n\nCURRENT SPEC: ${JSON.stringify(session.spec)}\nCURRENT PARAMS: ${JSON.stringify(session.params)}${modelBlock}\nLAST REPORT: ${JSON.stringify(session.report)}`;
    let messages = [
      { role: "system", content: SYSTEM },
      { role: "user", content: context },
    ];
    const useFallback = model === "openrouter/free" || model === "fallback";
    const modelsToTry = useFallback ? FREE_MODELS.slice() : [model];
    let modelIndex = 0;
    const maxIters = 12;
    for (let step = 1; step <= maxIters; step++) {
      const currentModel = modelsToTry[modelIndex] || model;
      log(`[${step}/${maxIters}] ${currentModel}`);
      let data;
      try {
        data = await callOpenRouter(messages, apiKey, currentModel);
      } catch (err) {
        log(String(err));
        if (useFallback && isRetryable(err) && modelIndex < modelsToTry.length - 1) {
          modelIndex++;
          log(`retryable error, falling back to ${modelsToTry[modelIndex]}`);
          step--;
          continue;
        }
        break;
      }
      const msg = data.choices?.[0]?.message;
      if (!msg) {
        log("empty response");
        if (useFallback && modelIndex < modelsToTry.length - 1) {
          modelIndex++;
          log(`empty response, falling back to ${modelsToTry[modelIndex]}`);
          step--;
          continue;
        }
        break;
      }
      if (msg.content) log(msg.content.slice(0, 500));
      const calls = msg.tool_calls || [];
      if (!calls.length && useFallback && modelIndex < modelsToTry.length - 1) {
        log("0 tool calls, falling back to next free model");
        modelIndex++;
        step--;
        continue;
      }
      messages.push(truncateToolArgs(msg));
      if (!calls.length) break;
      for (const call of calls) {
        const name = call.function.name;
        let args = {};
        try {
          args = JSON.parse(call.function.arguments || "{}");
        } catch (e) {
          const result = `ERROR: invalid JSON in tool arguments: ${e}`;
          log(`  tool ${name} → ${result}`);
          messages.push({ role: "tool", tool_call_id: call.id, content: result });
          continue;
        }
        log(`  tool ${name}(${JSON.stringify(args).slice(0, 120)})`);
        const result = await dispatch(name, args);
        if (name === "run_model" || name === "inspect") {
          log("  → " + String(result).slice(0, 1200));
        }
        messages.push({
          role: "tool",
          tool_call_id: call.id,
          content: result,
        });
        if (session.finished) break;
      }
      if (session.finished) break;
    }
    log(session.finishSummary || "Done.");
    updateUI();
  } finally {
    runBtn.disabled = false;
    editBtn.disabled = false;
    if (resetBtn) resetBtn.disabled = false;
  }
}

function updateUI() {
  document.getElementById("modelCode").textContent = session.modelCode || "(none)";
  document.getElementById("paramsJson").textContent = JSON.stringify(session.params, null, 2);
  const downloads = document.getElementById("downloads");
  downloads.innerHTML = "";
  if (session.blobUrl) {
    URL.revokeObjectURL(session.blobUrl);
    session.blobUrl = null;
  }
  if (session.stepBytes) {
    const blob = new Blob([session.stepBytes], { type: "application/octet-stream" });
    const url = URL.createObjectURL(blob);
    session.blobUrl = url;
    const a = document.createElement("a");
    a.href = url;
    a.download = "part.step";
    a.textContent = "Download part.step";
    a.className = "download";
    downloads.appendChild(a);
  }
  if (session.modelCode) {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([session.modelCode], { type: "text/plain" }));
    a.download = "model.py";
    a.textContent = "Download model.py";
    a.className = "download";
    downloads.appendChild(a);
  }
  if (session.params && Object.keys(session.params).length) {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([JSON.stringify(session.params, null, 2)], { type: "application/json" }));
    a.download = "params.json";
    a.textContent = "Download params.json";
    a.className = "download";
    downloads.appendChild(a);
  }
  document.getElementById("preview-area").classList.remove("hidden");
  const viewer = document.getElementById("viewer");
  if (session.mesh && session.mesh.verts && session.mesh.verts.length) {
    log(`Preview: ${session.mesh.verts.length} verts, ${session.mesh.tris.length} tris`);
    renderMesh(session.mesh);
  } else {
    disposeViewer();
    viewer.innerHTML = `<div style="display:flex;align-items:center;justify-content:center;height:100%;color:#666;padding:1rem;text-align:center;">No mesh produced.<br>${session.tessErr || "tessellation returned empty"}</div>`;
    if (session.tessErr) log("Preview failed: " + session.tessErr);
  }
}

function disposeViewer() {
  if (viewerState.raf) {
    cancelAnimationFrame(viewerState.raf);
    viewerState.raf = null;
  }
  if (viewerState.geometry) {
    viewerState.geometry.dispose();
    viewerState.geometry = null;
  }
  if (viewerState.material) {
    viewerState.material.dispose();
    viewerState.material = null;
  }
  if (viewerState.renderer) {
    viewerState.renderer.dispose();
    if (viewerState.renderer.domElement && viewerState.renderer.domElement.parentNode) {
      viewerState.renderer.domElement.parentNode.removeChild(viewerState.renderer.domElement);
    }
    viewerState.renderer = null;
  }
}

function renderMesh({ verts, tris }) {
  disposeViewer();
  const container = document.getElementById("viewer");
  container.innerHTML = "";
  // Force layout so clientWidth/Height are non-zero
  container.style.display = "block";
  const w = container.clientWidth || 640;
  const h = container.clientHeight || 480;
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0xe8e4dc);
  const camera = new THREE.PerspectiveCamera(45, w / h, 0.1, 10000);
  camera.up.set(0, 0, 1); // build123d is Z-up
  const renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setSize(w, h);
  container.appendChild(renderer.domElement);
  viewerState.renderer = renderer;
  const geometry = new THREE.BufferGeometry();
  const positions = [];
  for (const tri of tris) {
    for (const idx of tri) {
      const v = verts[idx];
      if (v && v.length >= 3) positions.push(v[0], v[1], v[2]);
    }
  }
  if (!positions.length) {
    container.innerHTML = `<div style="display:flex;align-items:center;justify-content:center;height:100%;color:#666;">Mesh data empty after conversion</div>`;
    return;
  }
  geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  geometry.computeVertexNormals();
  viewerState.geometry = geometry;
  const material = new THREE.MeshStandardMaterial({ color: 0x88aaee, metalness: 0.1, roughness: 0.7, side: THREE.DoubleSide });
  viewerState.material = material;
  const mesh = new THREE.Mesh(geometry, material);
  scene.add(mesh);
  geometry.computeBoundingSphere();
  const center = geometry.boundingSphere.center;
  const radius = geometry.boundingSphere.radius || 50;
  // Center the camera on the bounding sphere; Z-up
  camera.position.set(center.x + radius * 1.6, center.y - radius * 1.6, center.z + radius * 1.2);
  camera.lookAt(center);
  const light = new THREE.DirectionalLight(0xffffff, 1);
  light.position.set(1, -1, 2);
  scene.add(light);
  scene.add(new THREE.AmbientLight(0xffffff, 0.4));

  // Lightweight pointer-drag orbit + wheel zoom around the bounding-sphere center
  const target = center.clone();
  let spherical = new THREE.Spherical().setFromVector3(camera.position.clone().sub(target));
  let dragging = false;
  let lastX = 0, lastY = 0;
  renderer.domElement.addEventListener("pointerdown", (e) => {
    dragging = true;
    lastX = e.clientX;
    lastY = e.clientY;
    renderer.domElement.setPointerCapture(e.pointerId);
  });
  renderer.domElement.addEventListener("pointermove", (e) => {
    if (!dragging) return;
    const dx = e.clientX - lastX;
    const dy = e.clientY - lastY;
    lastX = e.clientX;
    lastY = e.clientY;
    spherical.theta -= dx * 0.01;
    spherical.phi = Math.max(0.1, Math.min(Math.PI - 0.1, spherical.phi + dy * 0.01));
    updateCameraFromSpherical();
  });
  const endDrag = () => { dragging = false; };
  renderer.domElement.addEventListener("pointerup", endDrag);
  renderer.domElement.addEventListener("pointerleave", endDrag);
  renderer.domElement.addEventListener("wheel", (e) => {
    e.preventDefault();
    spherical.radius = Math.max(radius * 0.3, Math.min(radius * 8, spherical.radius * (e.deltaY > 0 ? 1.08 : 0.92)));
    updateCameraFromSpherical();
  }, { passive: false });
  function updateCameraFromSpherical() {
    camera.position.setFromSpherical(spherical).add(target);
    camera.lookAt(target);
  }

  // Auto-rotate toggle
  let toggle = container.querySelector(".auto-rotate-toggle");
  if (!toggle) {
    toggle = document.createElement("button");
    toggle.className = "auto-rotate-toggle";
    toggle.style.cssText = "position:absolute;top:8px;right:8px;z-index:2;font-size:0.8rem;padding:0.25rem 0.5rem;";
    toggle.textContent = viewerState.autoRotate ? "Auto-rotate: on" : "Auto-rotate: off";
    container.style.position = "relative";
    container.appendChild(toggle);
    toggle.onclick = () => {
      viewerState.autoRotate = !viewerState.autoRotate;
      toggle.textContent = viewerState.autoRotate ? "Auto-rotate: on" : "Auto-rotate: off";
    };
  }

  function animate() {
    viewerState.raf = requestAnimationFrame(animate);
    if (viewerState.autoRotate && !dragging) {
      spherical.theta += 0.005;
      updateCameraFromSpherical();
    }
    renderer.render(scene, camera);
  }
  animate();
}

document.getElementById("modelSelect").onchange = (e) => {
  const sel = e.target.value;
  const input = document.getElementById("model");
  if (sel === "custom") {
    input.focus();
  } else {
    input.value = sel;
  }
};
document.getElementById("initBtn").onclick = initPyodide;
document.getElementById("runBtn").onclick = () => {
  const prompt = document.getElementById("prompt").value.trim();
  if (prompt) runAgent(prompt, session.modelCode ? "edit" : "new");
};
document.getElementById("editBtn").onclick = () => {
  const prompt = document.getElementById("prompt").value.trim();
  if (prompt) runAgent(prompt, "edit");
};
const resetBtn = document.getElementById("resetBtn");
if (resetBtn) {
  resetBtn.onclick = () => {
    session.spec = null;
    session.params = {};
    session.modelCode = "";
    session.report = null;
    session.stepBytes = null;
    session.mesh = null;
    session.dirty = false;
    session.tessErr = null;
    session.finished = false;
    session.finishSummary = "";
    if (session.blobUrl) {
      URL.revokeObjectURL(session.blobUrl);
      session.blobUrl = null;
    }
    disposeViewer();
    document.getElementById("preview-area").classList.add("hidden");
    document.getElementById("modelCode").textContent = "";
    document.getElementById("paramsJson").textContent = "";
    document.getElementById("downloads").innerHTML = "";
    clearLog();
    log("Session reset. Pyodide is still loaded.");
  };
}
