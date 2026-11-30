#!/usr/bin/env node
// gdscript-lsp-bridge: Claude Code (stdio) <-> Godot editor's built-in GDScript LSP (TCP).
//
// Safe by design:
//   * ATTACH ONLY. Never launches Godot. Diagnostics exist while a Godot editor is open;
//     the bridge stays quietly alive otherwise and reconnects when an editor appears.
//   * PROJECT GUARD. Godot parses any file it is handed against ITS open project, so a
//     file from project A sent to an editor that has project B open gets false
//     "not declared" errors. Every textDocument message is checked: the file's nearest
//     project.godot must be the project the connected editor has open, or the message
//     never reaches Godot.
//
// Claude always talks to this bridge's own initialize answer; the bridge runs its own
// handshake with Godot on every (re)connect and replays the open documents.
// Design after Sods2/claude-code-gdscript-lsp and twaananen/claude-code-gdscript (both MIT).

import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HOST = process.env.GODOT_LSP_HOST || "127.0.0.1";
const PORT = Number.parseInt(process.env.GODOT_LSP_PORT || "6005", 10);
const RETRY_MS = Number.parseInt(process.env.GODOT_LSP_RETRY_MS || "3000", 10);
const DEBUG = process.env.GODOT_LSP_DEBUG === "true";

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

const claudeFramer = new Framer(onClaude);
process.stdin.on("data", (chunk) => claudeFramer.feed(chunk));
process.stdin.on("end", () => shutdown(0));
process.stdin.on("close", () => shutdown(0));

debug(`starting; editor LSP expected at ${HOST}:${PORT}`);
connect();
