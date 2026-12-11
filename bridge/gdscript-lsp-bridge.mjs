#!/usr/bin/env node
// gdscript-lsp-bridge: any coding agent <-> Godot editor's built-in GDScript LSP (TCP).
//
// One script, several ways in:
//   node gdscript-lsp-bridge.mjs                 LSP over stdio (the Claude Code plugin uses this)
//   node gdscript-lsp-bridge.mjs mcp             MCP server over stdio (Cursor, Windsurf, Codex CLI,
//                                                Gemini CLI, Cline, Continue, Claude Code, ...)
//   node gdscript-lsp-bridge.mjs check <file|dir> ...         print diagnostics (any agent with a shell)
//   node gdscript-lsp-bridge.mjs hover|definition <file> <line> <column>   (1-based line/column)
//
// Safe by design:
//   * ATTACH ONLY. Never launches Godot. Diagnostics exist while a Godot editor is open;
//     the LSP mode stays quietly alive otherwise and reconnects when an editor appears.
//   * PROJECT GUARD. Godot parses any file it is handed against ITS open project, so a
//     file from project A sent to an editor that has project B open gets false
//     "not declared" errors. Every file is checked: its nearest project.godot must be the
//     project the connected editor has open, or it never reaches Godot.
//
// In LSP mode the client always talks to this bridge's own initialize answer; the bridge runs
// its own handshake with Godot on every (re)connect and replays the open documents.
// Design after Sods2/claude-code-gdscript-lsp and twaananen/claude-code-gdscript (both MIT).

import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HOST = process.env.GODOT_LSP_HOST || "127.0.0.1";
const PORT = Number.parseInt(process.env.GODOT_LSP_PORT || "6005", 10);
const RETRY_MS = Number.parseInt(process.env.GODOT_LSP_RETRY_MS || "3000", 10);
const DEBUG = process.env.GODOT_LSP_DEBUG === "true";
const TIMEOUT_MS = Number.parseInt(process.env.GODOT_LSP_TIMEOUT_MS || "8000", 10);
const VERSION = "1.1.0";

const say = (msg) => process.stderr.write(`[gdscript-lsp-bridge] ${msg}\n`);
const debug = (msg) => DEBUG && say(msg);

// ---------------------------------------------------------------- LSP framing
class Framer {
  constructor(onBody) {
    this.buf = Buffer.alloc(0);
    this.onBody = onBody;
  }
  feed(chunk) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    for (;;) {
      const sep = this.buf.indexOf("\r\n\r\n");
      if (sep < 0) return;
      const m = /content-length:\s*(\d+)/i.exec(this.buf.subarray(0, sep).toString("ascii"));
      if (!m) {
        this.buf = this.buf.subarray(sep + 4);
        continue;
      }
      const start = sep + 4;
      const end = start + Number.parseInt(m[1], 10);
      if (this.buf.length < end) return;
      const body = this.buf.subarray(start, end);
      this.buf = this.buf.subarray(end);
      let msg = null;
      try {
        msg = JSON.parse(body.toString("utf8"));
      } catch {
        debug("dropped unparseable message");
        continue;
      }
      this.onBody(msg);
    }
  }
}

function frame(msg) {
  const body = Buffer.from(JSON.stringify(msg), "utf8");
  return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii"), body]);
}

const toClaude = (msg) => process.stdout.write(frame(msg));

// ---------------------------------------------------------------- paths + project guard
const norm = (p) => (p ? path.resolve(p).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase() : null);

function uriToPath(uri) {
  try {
    return fileURLToPath(uri);
  } catch {
    return null;
  }
}

const rootCache = new Map();
function projectRootOf(startDir) {
  let dir = path.resolve(startDir);
  const seen = [];
  for (;;) {
    if (rootCache.has(dir)) {
      const hit = rootCache.get(dir);
      for (const d of seen) rootCache.set(d, hit);
      return hit;
    }
    seen.push(dir);
    if (fs.existsSync(path.join(dir, "project.godot"))) {
      for (const d of seen) rootCache.set(d, norm(dir));
      return norm(dir);
    }
    const up = path.dirname(dir);
    if (up === dir) {
      for (const d of seen) rootCache.set(d, null);
      return null;
    }
    dir = up;
  }
}

function clientRootPath(params) {
  if (params?.rootPath) return params.rootPath;
  if (params?.rootUri) return uriToPath(params.rootUri);
  const wf = params?.workspaceFolders?.[0]?.uri;
  return wf ? uriToPath(wf) : null;
}

// ---------------------------------------------------------------- state
const state = {
  phase: "down", // down | handshaking | ready
  socket: null,
  godotRoot: null, // normalized project root of the connected editor
  pendingRoot: null, // from changeWorkspace during handshake
  clientInit: null, // Claude's initialize params, replayed to every Godot connection
  clientRoot: null,
  handshakeId: null,
  handshakeSeq: 0,
  docs: new Map(), // uri -> { languageId, version, text }
  inflight: new Set(), // ids of Claude requests forwarded to Godot
  warnedOther: new Set(),
  shuttingDown: false,
};

// Same feature set Godot 4.7 advertises; answered locally so Claude sees a healthy server
// whether or not an editor is open.
const CAPABILITIES = {
  textDocumentSync: { openClose: true, change: 1, save: { includeText: false } },
  hoverProvider: true,
  definitionProvider: true,
  declarationProvider: true,
  referencesProvider: true,
  documentSymbolProvider: true,
  workspaceSymbolProvider: true,
  completionProvider: { resolveProvider: true, triggerCharacters: [".", "$", "'", '"'] },
  signatureHelpProvider: { triggerCharacters: ["(", ","] },
};

const EMPTY_LIST_METHODS = new Set(["workspace/symbol", "textDocument/references", "textDocument/documentSymbol"]);
const emptyResult = (method) => (EMPTY_LIST_METHODS.has(method) ? [] : null);

function belongsToEditor(uri) {
  if (!state.godotRoot) return false;
  const file = uriToPath(uri);
  if (!file) return false;
  const proj = projectRootOf(path.dirname(file));
  const ok = proj === state.godotRoot;
  if (!ok && !state.warnedOther.has(uri)) {
    state.warnedOther.add(uri);
    say(`skip ${file}: ${proj ? `belongs to ${proj}` : "is in no Godot project"}; the editor on :${PORT} has ${state.godotRoot} open`);
  }
  return ok;
}

function allowedToGodot(msg) {
  const uri = msg.params?.textDocument?.uri;
  if (uri) return belongsToEditor(uri);
  if (msg.method === "workspace/symbol") {
    return !!state.clientRoot && projectRootOf(state.clientRoot) === state.godotRoot;
  }
  return true;
}

function sendToGodot(msg) {
  if (state.socket && !state.socket.destroyed) state.socket.write(frame(msg));
}

// ---------------------------------------------------------------- document tracking
function trackDocs(msg) {
  const p = msg.params;
  switch (msg.method) {
    case "textDocument/didOpen":
      state.docs.set(p.textDocument.uri, {
        languageId: p.textDocument.languageId || "gdscript",
        version: p.textDocument.version ?? 0,
        text: p.textDocument.text ?? "",
      });
      break;
    case "textDocument/didChange": {
      const doc = state.docs.get(p.textDocument.uri);
      const changes = p.contentChanges || [];
      const full = changes.length ? changes[changes.length - 1] : null;
      if (doc && full && full.range === undefined) {
        doc.text = full.text;
        doc.version = p.textDocument.version ?? doc.version + 1;
      }
      break;
    }
    case "textDocument/didClose":
      state.docs.delete(p.textDocument.uri);
      state.warnedOther.delete(p.textDocument.uri);
      break;
  }
}

// ---------------------------------------------------------------- Claude -> bridge
function onClaude(msg) {
  const isRequest = msg.method !== undefined && msg.id !== undefined;

  if (msg.method === "initialize") {
    state.clientInit = msg.params || {};
    state.clientRoot = clientRootPath(state.clientInit);
    toClaude({
      jsonrpc: "2.0",
      id: msg.id,
      result: { capabilities: CAPABILITIES, serverInfo: { name: "godot-gdscript-bridge", version: "1.0.0" } },
    });
    maybeHandshake();
    return;
  }
  if (msg.method === "initialized") return; // the bridge sends its own to Godot
  if (msg.method === "shutdown") {
    toClaude({ jsonrpc: "2.0", id: msg.id, result: null });
    return;
  }
  if (msg.method === "exit") return shutdown(0);

  trackDocs(msg);

  if (state.phase !== "ready" || !allowedToGodot(msg)) {
    if (isRequest) toClaude({ jsonrpc: "2.0", id: msg.id, result: emptyResult(msg.method) });
    return; // notifications: the replay on (re)connect carries the latest document state
  }
  if (isRequest) state.inflight.add(msg.id);
  sendToGodot(msg);
}

// ---------------------------------------------------------------- Godot -> bridge
function onGodot(msg) {
  if (msg.method === "gdscript_client/changeWorkspace") {
    state.pendingRoot = norm(msg.params?.path);
    debug(`editor project: ${state.pendingRoot}`);
    return;
  }
  if (typeof msg.method === "string" && msg.method.startsWith("gdscript/")) return; // Godot-private
  if (msg.method === "window/showMessage" && /other projects than the one opened/i.test(msg.params?.message || "")) return;

  if (msg.method === undefined && msg.id !== undefined && msg.id === state.handshakeId) {
    finishHandshake();
    return;
  }
  if (msg.method === undefined && msg.id !== undefined) state.inflight.delete(msg.id);
  toClaude(msg);
}

// ---------------------------------------------------------------- handshake + replay
function maybeHandshake() {
  if (state.phase !== "down" || !state.socket || !state.clientInit) return;
  state.phase = "handshaking";
  state.pendingRoot = null;
  state.handshakeId = `bridge-init-${++state.handshakeSeq}`;
  sendToGodot({ jsonrpc: "2.0", id: state.handshakeId, method: "initialize", params: state.clientInit });
}

function finishHandshake() {
  // Godot sends changeWorkspace before its initialize answer when our root differs from
  // its project; no changeWorkspace means the roots matched.
  state.godotRoot = state.pendingRoot || norm(state.clientRoot);
  state.phase = "ready";
  state.warnedOther.clear();
  sendToGodot({ jsonrpc: "2.0", method: "initialized", params: {} });
  let replayed = 0;
  for (const [uri, doc] of state.docs) {
    if (!belongsToEditor(uri)) continue;
    sendToGodot({
      jsonrpc: "2.0",
      method: "textDocument/didOpen",
      params: { textDocument: { uri, languageId: doc.languageId, version: doc.version, text: doc.text } },
    });
    replayed++;
  }
  say(`attached to Godot editor LSP ${HOST}:${PORT} (project ${state.godotRoot}); replayed ${replayed} open file(s)`);
}

// ---------------------------------------------------------------- TCP lifecycle
let retryTimer = null;

function connect() {
  retryTimer = null;
  if (state.shuttingDown) return;
  const socket = net.createConnection({ host: HOST, port: PORT });
  const framer = new Framer(onGodot);
  socket.once("connect", () => {
    state.socket = socket;
    state.phase = "down";
    debug(`connected to ${HOST}:${PORT}`);
    maybeHandshake();
  });
  socket.on("data", (chunk) => framer.feed(chunk));
  socket.on("error", (err) => debug(`tcp: ${err.message}`));
  socket.on("close", () => {
    const wasLive = state.socket === socket;
    if (wasLive) {
      say(`Godot editor LSP on :${PORT} went away; waiting for an editor`);
      state.socket = null;
      state.phase = "down";
      state.godotRoot = null;
      for (const id of state.inflight) toClaude({ jsonrpc: "2.0", id, result: null });
      state.inflight.clear();
    }
    if (!state.shuttingDown && !retryTimer) retryTimer = setTimeout(connect, RETRY_MS);
  });
}

function shutdown(code) {
  state.shuttingDown = true;
  if (retryTimer) clearTimeout(retryTimer);
  state.socket?.destroy();
  process.exit(code);
}

// ================================================================ one-shot client (CLI + MCP)
// A short-lived LSP client of its own: connect, handshake for the file's project, open the
// file (text read from disk), take Godot's diagnostics / hover / definition, close. The
// project guard applies exactly as in LSP mode.

class CheckError extends Error {}

function gdFilesUnder(target) {
  const abs = path.resolve(target);
  let st;
  try {
    st = fs.statSync(abs);
  } catch {
    throw new CheckError(`not found: ${abs}`);
  }
  if (st.isFile()) return [abs];
  const out = [];
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.name.startsWith(".")) continue; // .godot, .git, .import caches
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(p);
      else if (ent.isFile() && ent.name.endsWith(".gd")) out.push(p);
    }
  };
  walk(abs);
  return out.sort();
}

function openSession(projectRoot) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: HOST, port: PORT });
    let nextId = 1;
    let pendingRoot = null;
    let settled = false;
    const waiting = new Map(); // id -> resolve
    const diagWaiters = new Map(); // normalized path -> resolve
    const diagSeen = new Map(); // normalized path -> diagnostics (arrived before anyone asked)

    const fail = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      reject(err);
    };
    const timer = setTimeout(
      () => fail(new CheckError(`no answer from a Godot editor on ${HOST}:${PORT} within ${TIMEOUT_MS} ms`)),
      TIMEOUT_MS,
    );

    const send = (msg) => socket.write(frame(msg));
    const request = (method, params) =>
      new Promise((res) => {
        const id = `cli-${nextId++}`;
        waiting.set(id, res);
        send({ jsonrpc: "2.0", id, method, params });
      });

    const framer = new Framer((msg) => {
      if (msg.method === "gdscript_client/changeWorkspace") {
        pendingRoot = norm(msg.params?.path);
        return;
      }
      if (msg.method === "textDocument/publishDiagnostics") {
        const key = norm(uriToPath(msg.params?.uri || ""));
        const w = diagWaiters.get(key);
        if (w) {
          diagWaiters.delete(key);
          w(msg.params.diagnostics || []);
        } else diagSeen.set(key, msg.params?.diagnostics || []);
        return;
      }
      if (msg.method !== undefined && msg.id !== undefined) {
        send({ jsonrpc: "2.0", id: msg.id, result: null }); // a server request we have no use for
        return;
      }
      if (msg.method === undefined && waiting.has(msg.id)) {
        const res = waiting.get(msg.id);
        waiting.delete(msg.id);
        res(msg);
      }
    });

    socket.on("data", (chunk) => framer.feed(chunk));
    socket.on("error", (err) =>
      fail(new CheckError(`no Godot editor reachable on ${HOST}:${PORT} (${err.code || err.message}). Open the project in the Godot 4 editor first.`)),
    );
    socket.on("close", () => {
      fail(new CheckError(`Godot editor on ${HOST}:${PORT} closed the connection`));
      for (const res of waiting.values()) res({ result: null });
      waiting.clear();
      for (const w of diagWaiters.values()) w(null);
      diagWaiters.clear();
    });

    socket.once("connect", async () => {
      const rootUri = pathToFileURL(projectRoot).href;
      const init = await request("initialize", {
        processId: process.pid,
        clientInfo: { name: "gdscript-lsp-bridge", version: VERSION },
        rootPath: projectRoot,
        rootUri,
        workspaceFolders: [{ uri: rootUri, name: path.basename(projectRoot) }],
        capabilities: {
          textDocument: {
            publishDiagnostics: {},
            hover: { contentFormat: ["markdown", "plaintext"] },
            definition: {},
            synchronization: { didSave: false },
          },
        },
      });
      if (settled) return;
      if (!init || init.error) return fail(new CheckError(`Godot editor refused the handshake: ${JSON.stringify(init?.error || null)}`));
      // Same rule as LSP mode: changeWorkspace before the answer means the editor has another project open.
      const editorRoot = pendingRoot || norm(projectRoot);
      if (editorRoot !== norm(projectRoot)) {
        return fail(
          new CheckError(`skipped: the file belongs to ${norm(projectRoot)}, but the editor on :${PORT} has ${editorRoot} open. Open this project in Godot (or point GODOT_LSP_PORT at an editor that has it open).`),
        );
      }
      send({ jsonrpc: "2.0", method: "initialized", params: {} });
      settled = true;
      clearTimeout(timer);

      const openFile = (file) => {
        const uri = pathToFileURL(file).href;
        const text = fs.readFileSync(file, "utf8");
        send({ jsonrpc: "2.0", method: "textDocument/didOpen", params: { textDocument: { uri, languageId: "gdscript", version: 1, text } } });
        return uri;
      };
      const closeFile = (uri) => send({ jsonrpc: "2.0", method: "textDocument/didClose", params: { textDocument: { uri } } });

      resolve({
        async diagnostics(file) {
          const key = norm(file);
          diagSeen.delete(key);
          const got = new Promise((res) => {
            const t = setTimeout(() => {
              diagWaiters.delete(key);
              res(null);
            }, TIMEOUT_MS);
            diagWaiters.set(key, (d) => {
              clearTimeout(t);
              res(d);
            });
          });
          const uri = openFile(file);
          const diags = await got;
          closeFile(uri);
          return diags;
        },
        async at(method, file, line, column) {
          const key = norm(file);
          const ready = new Promise((res) => {
            const t = setTimeout(() => {
              diagWaiters.delete(key);
              res();
            }, TIMEOUT_MS);
            diagWaiters.set(key, () => {
              clearTimeout(t);
              res();
            });
          });
          const uri = openFile(file);
          await ready; // the editor has parsed the file once it publishes its diagnostics
          const reply = await request(method, { textDocument: { uri }, position: { line: line - 1, character: column - 1 } });
          closeFile(uri);
          return reply?.result ?? null;
        },
        close() {
          socket.removeAllListeners("close");
          socket.end();
          socket.destroy();
        },
      });
    });
  });
}

function projectOrThrow(file) {
  const root = projectRootOf(path.dirname(file));
  if (!root) throw new CheckError(`skipped: ${file} is in no Godot project (no project.godot above it)`);
  return root;
}

const SEVERITY = { 1: "error", 2: "warning", 3: "info", 4: "hint" };
const severityName = (v) =>
  SEVERITY[v] || (typeof v === "string" && Object.values(SEVERITY).includes(v.toLowerCase()) ? v.toLowerCase() : "error");

// -> { files: [{ file, diagnostics: [{line, column, severity, message}] | null, skipped? }], errors, warnings }
async function checkTargets(targets) {
  const files = [];
  for (const t of targets) for (const f of gdFilesUnder(t)) files.push(f);
  if (!files.length) throw new CheckError("no .gd files found in the given paths");
  const byRoot = new Map();
  const out = [];
  for (const f of files) {
    const root = projectRootOf(path.dirname(f));
    if (!root) {
      out.push({ file: f, diagnostics: null, skipped: "is in no Godot project (no project.godot above it)" });
      continue;
    }
    if (!byRoot.has(root)) byRoot.set(root, []);
    byRoot.get(root).push(f);
  }
  for (const [root, group] of byRoot) {
    let session;
    try {
      session = await openSession(projectRootDisk(group[0]));
    } catch (err) {
      if (!(err instanceof CheckError)) throw err;
      for (const f of group) out.push({ file: f, diagnostics: null, skipped: err.message });
      continue;
    }
    try {
      for (const f of group) {
        const raw = await session.diagnostics(f);
        if (raw === null) {
          out.push({ file: f, diagnostics: null, skipped: `the editor sent no diagnostics within ${TIMEOUT_MS} ms` });
          continue;
        }
        out.push({
          file: f,
          diagnostics: raw.map((d) => ({
            line: (d.range?.start?.line ?? 0) + 1,
            column: (d.range?.start?.character ?? 0) + 1,
            severity: severityName(d.severity),
            // Godot 4.7 sends code 0 for everything; a warning's name leads its message: "(UNUSED_VARIABLE): ..."
            code: /^\(([A-Z0-9_]+)\):/.exec(d.message || "")?.[1] ?? null,
            message: d.message,
          })),
        });
      }
    } finally {
      session.close();
    }
  }
  let errors = 0;
  let warnings = 0;
  for (const r of out) for (const d of r.diagnostics || []) d.severity === "error" ? errors++ : d.severity === "warning" && warnings++;
  return { files: out, errors, warnings };
}

// The project folder as it is spelled on disk (norm() lower-cases; Godot wants the real spelling).
function projectRootDisk(file) {
  let dir = path.dirname(path.resolve(file));
  for (;;) {
    if (fs.existsSync(path.join(dir, "project.godot"))) return dir;
    const up = path.dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
}

function formatCheck(res) {
  const lines = [];
  for (const r of res.files) {
    if (r.skipped) lines.push(`${r.file}: not checked: ${r.skipped}`);
    else for (const d of r.diagnostics) lines.push(`${r.file}:${d.line}:${d.column}: ${d.severity}: ${d.message}`);
  }
  const checked = res.files.filter((r) => !r.skipped).length;
  const skipped = res.files.length - checked;
  lines.push(`${checked} file(s) checked by the Godot editor, ${res.errors} error(s), ${res.warnings} warning(s)${skipped ? `, ${skipped} not checked` : ""}`);
  return lines.join("\n");
}

async function atPosition(method, file, line, column) {
  const abs = path.resolve(file);
  if (!fs.existsSync(abs)) throw new CheckError(`not found: ${abs}`);
  projectOrThrow(abs);
  if (!(line >= 1 && column >= 1)) throw new CheckError("line and column are 1-based numbers");
  const session = await openSession(projectRootDisk(abs));
  try {
    return await session.at(method, abs, line, column);
  } finally {
    session.close();
  }
}

function formatHover(result) {
  if (!result) return "no hover information at that position";
  const c = result.contents;
  const part = (x) => (typeof x === "string" ? x : x?.value ?? "");
  const text = Array.isArray(c) ? c.map(part).join("\n\n") : part(c);
  return text.trim() || "no hover information at that position";
}

function formatDefinition(result) {
  const locs = !result ? [] : Array.isArray(result) ? result : [result];
  if (!locs.length) return "no definition found at that position";
  return locs
    .map((l) => {
      const uri = l.uri || l.targetUri;
      const r = l.range || l.targetSelectionRange || l.targetRange;
      return `${uriToPath(uri) || uri}:${(r?.start?.line ?? 0) + 1}:${(r?.start?.character ?? 0) + 1}`;
    })
    .join("\n");
}

// ================================================================ CLI mode
const USAGE = `gdscript-lsp-bridge ${VERSION}: Godot editor diagnostics for any coding agent

  node gdscript-lsp-bridge.mjs check <file.gd|folder> [...]   errors and warnings from the open Godot editor
  node gdscript-lsp-bridge.mjs hover <file.gd> <line> <column>       (1-based)
  node gdscript-lsp-bridge.mjs definition <file.gd> <line> <column>  (1-based)
  node gdscript-lsp-bridge.mjs mcp                             run as an MCP server over stdio
  node gdscript-lsp-bridge.mjs                                 run as an LSP server over stdio (Claude Code plugin)

check exit codes: 0 no errors, 1 errors found, 2 nothing could be checked (no editor, wrong project, bad path).
Add --json to check for machine-readable output. Needs a Godot 4 editor open on the project (port ${PORT}).`;

async function runCli(cmd, args) {
  const json = args.includes("--json");
  const rest = args.filter((a) => a !== "--json");
  try {
    if (cmd === "check") {
      if (!rest.length) throw new CheckError("check needs at least one .gd file or folder");
      const res = await checkTargets(rest);
      process.stdout.write((json ? JSON.stringify(res, null, 2) : formatCheck(res)) + "\n");
      const checked = res.files.some((r) => !r.skipped);
      return !checked ? 2 : res.errors ? 1 : 0;
    }
    if (rest.length < 3) throw new CheckError(`${cmd} needs <file.gd> <line> <column>`);
    const method = cmd === "hover" ? "textDocument/hover" : "textDocument/definition";
    const result = await atPosition(method, rest[0], Number(rest[1]), Number(rest[2]));
    const text = json ? JSON.stringify(result, null, 2) : cmd === "hover" ? formatHover(result) : formatDefinition(result);
    process.stdout.write(text + "\n");
    return 0;
  } catch (err) {
    if (!(err instanceof CheckError)) throw err;
    process.stderr.write(`gdscript-lsp-bridge: ${err.message}\n`);
    return 2;
  }
}

// ================================================================ MCP mode (stdio, newline-delimited JSON-RPC)
const POS_PROPS = {
  file: { type: "string", description: "Path to a .gd file inside the Godot project the editor has open." },
  line: { type: "integer", minimum: 1, description: "1-based line number." },
  column: { type: "integer", minimum: 1, description: "1-based column number." },
};

const MCP_TOOLS = [
  {
    name: "gdscript_diagnostics",
    description:
      "Errors and warnings for GDScript files, reported by the Godot 4 editor that is already open on the project. Pass .gd files or folders. Save your edits first: the file is read from disk. Never starts Godot; if no editor is open, or it has a different project open, the files are reported as not checked.",
    inputSchema: {
      type: "object",
      properties: { paths: { type: "array", items: { type: "string" }, minItems: 1, description: ".gd files or folders (folders are searched for .gd files)." } },
      required: ["paths"],
    },
  },
  {
    name: "gdscript_hover",
    description: "What the Godot editor knows about the symbol at a position in a .gd file (type, signature, docs).",
    inputSchema: { type: "object", properties: POS_PROPS, required: ["file", "line", "column"] },
  },
  {
    name: "gdscript_definition",
    description: "Where the symbol at a position in a .gd file is declared, according to the Godot editor (path:line:column).",
    inputSchema: { type: "object", properties: POS_PROPS, required: ["file", "line", "column"] },
  },
];

async function mcpCall(name, args) {
  try {
    if (name === "gdscript_diagnostics") {
      const paths = Array.isArray(args?.paths) ? args.paths : args?.file ? [args.file] : [];
      if (!paths.length) throw new CheckError("pass paths: a list of .gd files or folders");
      const res = await checkTargets(paths);
      const checked = res.files.some((r) => !r.skipped);
      return { content: [{ type: "text", text: formatCheck(res) }], isError: !checked };
    }
    if (name === "gdscript_hover" || name === "gdscript_definition") {
      const method = name === "gdscript_hover" ? "textDocument/hover" : "textDocument/definition";
      const result = await atPosition(method, String(args?.file || ""), Number(args?.line), Number(args?.column));
      return { content: [{ type: "text", text: name === "gdscript_hover" ? formatHover(result) : formatDefinition(result) }] };
    }
    return { content: [{ type: "text", text: `unknown tool: ${name}` }], isError: true };
  } catch (err) {
    if (!(err instanceof CheckError)) throw err;
    return { content: [{ type: "text", text: err.message }], isError: true };
  }
}

function runMcp() {
  const reply = (msg) => process.stdout.write(JSON.stringify(msg) + "\n");
  const handle = async (msg) => {
    const isRequest = msg.id !== undefined && msg.id !== null && typeof msg.method === "string";
    try {
      switch (msg.method) {
        case "initialize":
          return reply({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              protocolVersion: msg.params?.protocolVersion || "2025-06-18",
              capabilities: { tools: { listChanged: false } },
              serverInfo: { name: "gdscript-lsp", version: VERSION },
              instructions:
                "Godot's own GDScript errors and warnings from the Godot 4 editor already open on the project. Call gdscript_diagnostics after saving an edit to a .gd file. 'not checked' means no editor answered or it has another project open; it does not mean the file is clean.",
            },
          });
        case "ping":
          return reply({ jsonrpc: "2.0", id: msg.id, result: {} });
        case "tools/list":
          return reply({ jsonrpc: "2.0", id: msg.id, result: { tools: MCP_TOOLS } });
        case "tools/call":
          return reply({ jsonrpc: "2.0", id: msg.id, result: await mcpCall(msg.params?.name, msg.params?.arguments || {}) });
        default:
          if (isRequest) reply({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `method not found: ${msg.method}` } });
      }
    } catch (err) {
      if (isRequest) reply({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: String(err?.message || err) } });
    }
  };
  let buf = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        reply({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
        continue;
      }
      for (const m of Array.isArray(msg) ? msg : [msg]) handle(m);
    }
  });
  process.stdin.on("end", () => process.exit(0));
  debug(`MCP server ready; editor LSP expected at ${HOST}:${PORT}`);
}

// ================================================================ entry
const MODE = process.argv[2];

if (MODE === "mcp") {
  runMcp();
} else if (MODE === "check" || MODE === "hover" || MODE === "definition") {
  runCli(MODE, process.argv.slice(3)).then((code) => process.exit(code));
} else if (MODE === "help" || MODE === "--help" || MODE === "-h") {
  process.stdout.write(USAGE + "\n");
} else {
  // LSP mode (no argument, "lsp" or "--stdio"): the Claude Code plugin path.
  const claudeFramer = new Framer(onClaude);
  process.stdin.on("data", (chunk) => claudeFramer.feed(chunk));
  process.stdin.on("end", () => shutdown(0));
  process.stdin.on("close", () => shutdown(0));

  debug(`starting; editor LSP expected at ${HOST}:${PORT}`);
  connect();
}
