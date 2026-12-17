// Canopy local server — holds the session graph and is the only thing that
// shells out to Claude Code. The browser never touches the CLI directly.
//
// Everything runs on localhost, against the user's own account auth carried by
// the CLI. No API key, nothing hosted. (See DESIGN.md §3.)
//
// Endpoints:
//   GET  /api/config              — server config (which workspace turns run in)
//   GET  /api/graph               — the whole session tree as JSON
//   POST /api/turn                — register a turn (prompt/parent/mode), get a turnId
//   GET  /api/stream?turnId=...    — run that turn over SSE, live tokens
//   POST /api/reset               — clear the in-memory graph
//   POST /api/permission/ask       — (from the MCP gate) raise a prompt, block for it
//   POST /api/permission/answer    — (from the UI) resolve a pending prompt
//
// A turn with no parentId seeds a root; with parentId it forks that node. The
// prompt is POSTed (not put in the SSE URL) so long prompts can't hit URL limits.

import { createServer } from "node:http";
import { resolve, join } from "node:path";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { runStream, sweepStaleConfigs } from "./engine.mjs";
import { addNode, getNode, snapshot, reset } from "./graph.mjs";
import { loadWorkspaceGraph, sessionExists, attachSummaries, compactInfo, summaryBody, REDIRECT_PREFIX } from "./store.mjs";
import { loadLinks, recordLink } from "./lineage.mjs";
import { loadPins, setPin } from "./pins.mjs";
import { loadArchived, setArchived } from "./archive.mjs";
import { loadRecent, recordRecent, normalizeWorkspace, isWorkspaceDir } from "./recent.mjs";

const PORT = process.env.CANOPY_PORT || process.env.PORT || 8787;
// Show only the N most recently active trees so a busy day's conversations don't
// bury the canvas (older ones stay on disk, resumable). Override with env.
const MAX_TREES = Number(process.env.CANOPY_MAX_TREES || 5);

// Permission modes Canopy will actually run a turn under. "bypassPermissions" is
// deliberately absent — see engine.mjs — and anything else falls back to default.
const ALLOWED_MODES = new Set(["default", "acceptEdits", "plan", "auto"]);
// How long a POSTed-but-never-streamed turn lingers before we discard it.
const TURN_CLAIM_MS = 30_000;

// Screenshots a turn may carry, and a per-image byte cap on the decoded bytes.
// A turn's screenshots are written to its own temp dir, referenced by path in
// the prompt (Claude reads them with the Read tool), then removed when it ends.
const MAX_IMAGES = 6;
const MAX_IMAGE_BYTES = 12 * 1024 * 1024;

const shotDirFor = (turnId) => join(tmpdir(), `canopy-shots-${turnId}`);

// A browser data URL -> { buffer, ext }, or null for anything that isn't a
// base64 image data URL within the size cap (so junk is dropped, not trusted).
function decodeImage(dataUrl) {
  if (typeof dataUrl !== "string") return null;
  const m = /^data:image\/([a-zA-Z0-9.+-]+);base64,(.+)$/s.exec(dataUrl);
  if (!m) return null;
  const ext = m[1] === "jpeg" ? "jpg" : m[1].toLowerCase();
  const buffer = Buffer.from(m[2], "base64");
  if (!buffer.length || buffer.length > MAX_IMAGE_BYTES) return null;
  return { buffer, ext };
}

// Write a turn's screenshots to its own temp dir; return their absolute paths.
function writeTurnImages(turnId, images = []) {
  if (!images.length) return [];
  const dir = shotDirFor(turnId);
  mkdirSync(dir, { recursive: true });
  const paths = [];
  images.forEach((img, i) => {
    const decoded = decodeImage(img?.dataUrl);
    if (!decoded) return;
    const path = join(dir, `shot-${i}.${decoded.ext}`);
    writeFileSync(path, decoded.buffer);
    paths.push(path);
  });
  return paths;
}

const cleanupTurnImages = (turnId) =>
  rmSync(shotDirFor(turnId), { recursive: true, force: true });

// Point the turn at its screenshots by path so Claude reads them with the Read
// tool. The stored node keeps the human's text; only the CLI prompt is augmented.
function promptWithImages(prompt, paths) {
  if (!paths.length) return prompt;
  const noun = paths.length === 1 ? "a screenshot" : `${paths.length} screenshots`;
  const them = paths.length === 1 ? "it" : "them";
  const list = paths.map((p) => `- ${p}`).join("\n");
  return `${prompt}\n\nThe user attached ${noun}. Use the Read tool to view ${them} before answering:\n${list}`;
}

// Turns POSTed to /api/turn, awaiting their EventSource. Claimed (and removed)
// by /api/stream; expired if the browser never connects.
const queuedTurns = new Map(); // turnId -> { prompt, parentId, mode }
// Live turns and their in-flight permission prompts. A turn's SSE stream is how
// we raise a prompt to the human; a pending entry is the promise the MCP gate is
// blocked on until they click. Both are keyed so answers route back correctly.
const activeTurns = new Map(); // turnId    -> SSE `send` fn
// How to stop a live turn: aborts the CLI child but lets handleStream persist
// whatever streamed so far. Keyed by turnId so /api/turn/stop routes to the right
// one. Set when the stream starts, removed when it ends.
const turnAborts = new Map(); // turnId    -> () => void (abort this turn)
const pendingPerms = new Map(); // requestId -> { resolve, input, turnId, tool_name }
// Ordered display segments accumulated during a turn: turnId -> [{type,...}].
// Text tokens append here as they stream; an answered AskUserQuestion pushes a
// {questions} segment at its position (see handlePermissionAnswer). Handed to
// addNode when the turn lands so the resolved Q&A shows inline right away, before
// the transcript flushes to disk (store.mjs rebuilds the same shape from there).
const turnSegments = new Map();
// Turns the human switched to auto-approve mid-flight: every permission request
// for these is allowed without asking. Cleared when the turn ends.
const autoApproveTurns = new Set(); // turnId

// One server serves ANY repo: the workspace is chosen per request by the client
// (each browser tab pins itself to a repo via ?ws=), so you launch Canopy once
// and switch repos in-app instead of running a server-per-repo on its own port.
//
// This is only the DEFAULT a fresh tab opens with when it names no repo of its
// own. Resolve it once at startup, same precedence as before.
//   --workspace <path>  >  CANOPY_WORKSPACE  >  where the server was launched
function resolveDefaultWorkspace() {
  const flagIdx = process.argv.indexOf("--workspace");
  const raw =
    (flagIdx !== -1 && process.argv[flagIdx + 1]) || process.env.CANOPY_WORKSPACE || process.cwd();
  return resolve(raw);
}
const DEFAULT_WORKSPACE = resolveDefaultWorkspace();

// A request names its workspace (query param on GETs, body field on POSTs). We
// resolve it to a canonical path and require it to be an existing directory, so
// no turn can ever run against a typo'd or nonexistent cwd. Returns null when the
// path is missing or not a real directory — the caller answers 400.
function validWorkspace(raw) {
  if (!raw || typeof raw !== "string") return null;
  const path = normalizeWorkspace(raw);
  return isWorkspaceDir(path) ? path : null;
}

function sendJson(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(data),
  });
  res.end(data);
}

function readBody(req) {
  return new Promise((resolve) => {
    let b = "";
    req.on("data", (d) => (b += d));
    req.on("end", () => {
      try {
        resolve(JSON.parse(b || "{}"));
      } catch {
        resolve({});
      }
    });
  });
}

// Pull the incremental assistant text out of a stream-json event. We only read
// the partial deltas (--include-partial-messages); the whole-message `assistant`
// events are intentionally ignored — counting both would emit every token twice.
// The authoritative final text still arrives on the terminal `result` event.
function extractToken(evt) {
  // Anthropic streaming delta (content_block_delta) surfaced through the CLI.
  if (evt.type === "stream_event" && evt.event?.delta?.text) return evt.event.delta.text;
  if (evt.delta?.text) return evt.delta.text;
  return "";
}

// POST /api/turn — register a turn's params and hand back a turnId. Validation
// (parent exists, mode is allowed) happens here so the client gets a clean error
// synchronously, before it opens the SSE stream.
async function handleCreateTurn(req, res) {
  const { prompt, parentId = null, mode = "default", images = [], workspace: rawWs } = await readBody(req);
  if (!prompt || typeof prompt !== "string") {
    return sendJson(res, 400, { error: "prompt is required" });
  }
  const workspace = validWorkspace(rawWs);
  if (!workspace) {
    return sendJson(res, 400, { error: "unknown or missing workspace" });
  }
  // The parent may live only on disk (started in VS Code, or before this server
  // came up) and never entered the in-memory graph — accept either source.
  if (parentId && !getNode(workspace, parentId) && !sessionExists(workspace, parentId)) {
    return sendJson(res, 404, { error: `unknown parentId: ${parentId}` });
  }
  const safeMode = ALLOWED_MODES.has(mode) ? mode : "default";
  const safeImages = Array.isArray(images) ? images.slice(0, MAX_IMAGES) : [];
  const turnId = randomUUID();
  // Pin the turn to its workspace now; the stream (claimed later by turnId) reads
  // it back so a repo switch mid-flight can't change where this turn runs.
  queuedTurns.set(turnId, { prompt, parentId, mode: safeMode, images: safeImages, workspace });
  // Don't leak a turn the browser never comes back to stream.
  setTimeout(() => queuedTurns.delete(turnId), TURN_CLAIM_MS).unref?.();
  return sendJson(res, 200, { turnId });
}

// GET /api/stream?turnId — the workhorse. Claims a queued turn, streams its
// tokens as SSE, and on completion records the new node in the graph and emits it.
async function handleStream(req, res, url) {
  const turnId = url.searchParams.get("turnId");
  const queued = turnId ? queuedTurns.get(turnId) : null;
  if (!queued) return sendJson(res, 404, { error: "unknown or expired turn" });
  queuedTurns.delete(turnId); // claimed — a turnId streams exactly once
  const { prompt, parentId, mode, images, workspace } = queued;

  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    connection: "keep-alive",
  });
  // Swallow socket errors: once the client disconnects, writes to this response
  // emit EPIPE/ECONNRESET, which would otherwise crash the whole server.
  res.on("error", () => {});

  // Guarded write — never touch the socket after the client is gone.
  const send = (event, data) => {
    if (res.writableEnded || res.destroyed) return;
    try {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    } catch {}
  };

  // Register this turn so the MCP permission gate can raise prompts on it.
  activeTurns.set(turnId, send);
  send("start", { parentId, turnId });

  // If the browser goes away mid-turn, abort the turn (kills the CLI child so it
  // isn't orphaned) and deny anything still waiting on a permission decision.
  // Stopping via /api/turn/stop aborts the same way, but keeps the stream open so
  // the partial node (persisted below) can still be delivered.
  const ac = new AbortController();
  turnAborts.set(turnId, () => ac.abort());
  req.on("close", () => {
    ac.abort();
    activeTurns.delete(turnId);
    autoApproveTurns.delete(turnId);
    for (const [id, p] of pendingPerms) {
      if (p.turnId === turnId) {
        pendingPerms.delete(id);
        p.resolve({ behavior: "deny", message: "Canopy turn ended" });
      }
    }
  });

  // The CLI's terminal `result` event carries only the LAST assistant message,
  // but a turn with tool calls emits several text blocks (narrate, call a tool,
  // narrate again). We stream all of them, so accumulate exactly what we sent
  // and store that — otherwise the node loses everything but its final block the
  // instant the turn lands (store.mjs joins the same way when reading from disk).
  let streamed = "";
  // The final text block on its own — reset whenever a new text block starts, so
  // it ends up holding only the last one. Split detection uses this (see graph's
  // addNode) so a review's findings are parsed from the answer, not the narration.
  let finalBlock = "";
  // The turn as ordered segments, so an AskUserQuestion answered mid-turn shows
  // inline where it happened rather than at the end. Text tokens append to the
  // current text segment; handlePermissionAnswer pushes a {questions} segment
  // (see turnSegments), which makes the next token start a fresh text segment.
  const segments = [];
  turnSegments.set(turnId, segments);
  // The session id the CLI stamps on its first event. Kept out here (not just in
  // the stream callback) so the abort path below can persist the partial turn
  // under the same id the client already recorded via the `session` event.
  let sessionId = null;
  try {
    // Claude emits several separate text blocks across a turn (it writes, calls a
    // tool or thinks, writes again). Their deltas would otherwise concatenate with
    // no gap ("…then build.Now I'll…"), so when a fresh text block starts after
    // we've already streamed some text, insert a blank line between them.
    let emittedText = false;
    // The CLI stamps a session_id the instant the turn starts, and writes its
    // transcript to disk under that id AS IT STREAMS. So any /api/graph fetch that
    // lands mid-turn (a second turn finishing, a pin/archive) already reads this
    // turn's half-written session back as a real node — a duplicate of the client's
    // pending placeholder, which is keyed by a client-only tempId the server never
    // sees. Hand the client the session_id up front so it can match the two and
    // suppress the disk copy while its pending is still live. Sent once, on the
    // first event carrying it (the `system`/`init` event).
    let sentSession = false;
    // The result event's `usage` is CUMULATIVE across every API request the turn
    // made, so its cache-read figure sums the whole history over and over and the
    // card reads "10601k ctx" on a long tool-using turn. The window is however
    // full the LAST response saw it, so keep that response's usage and ignore the
    // total (store.tokensForTail does the same on the disk path, which is why a
    // reloaded twin of the same node read sanely).
    // (`output_tokens`, by contrast, SHOULD cover the whole turn — that's what the
    // disk path sums — so carry the running total onto the last response's usage.)
    let lastUsage = null;
    let outputTotal = 0;
    // A /compact turn. It streams no assistant text at all — the CLI emits a
    // `compact_boundary` system event carrying the before/after token counts,
    // then replays the whole summary as one synthetic (non-replay) user message.
    // So watch for the boundary and take the very next such message as the body;
    // without this the turn lands as an empty node. See store.mjs for the disk
    // twin of this, which a reload reads back instead.
    let compact = null;
    let compactSummary = "";
    // NB: a boundary alone doesn't make this a compaction node. Auto-compaction
    // fires mid-turn when the window fills, and that turn then carries on and
    // answers normally — treating it as a compaction would throw away the human's
    // prompt and the reply. An explicit /compact is the case where the turn
    // produces no assistant text at all, so that's what identifies it.
    const isCompaction = () => !!compact && !streamed.trim();
    const pushText = (t) => {
      const last = segments[segments.length - 1];
      if (last && last.type === "text") last.text += t;
      else {
        // Starting a fresh text segment (turn start, or after a Q&A) — drop the
        // block-separating blank line so it doesn't lead with empty space.
        const trimmed = t.replace(/^\n+/, "");
        if (trimmed) segments.push({ type: "text", text: trimmed });
      }
    };
    // Write any attached screenshots to a temp dir and point the CLI prompt at
    // them by path; the stored node keeps the human's original text.
    const imagePaths = writeTurnImages(turnId, images);
    const cliPrompt = promptWithImages(prompt, imagePaths);
    const final = await runStream(
      cliPrompt,
      { parentId, mode, turnId, port: PORT, cwd: workspace, signal: ac.signal },
      (evt) => {
        if (!sentSession && evt.session_id) {
          sentSession = true;
          sessionId = evt.session_id;
          send("session", { sessionId: evt.session_id });
        }
        if (evt.type === "assistant" && evt.message?.usage) {
          outputTotal += evt.message.usage.output_tokens || 0;
          lastUsage = { ...evt.message.usage, output_tokens: outputTotal };
        }
        // Compaction runs for tens of seconds with nothing streaming, so tell the
        // client it's working rather than leaving a silent pending card.
        if (evt.type === "system" && evt.subtype === "status" && evt.status === "compacting") {
          send("status", { status: "compacting" });
        }
        if (evt.type === "system" && evt.subtype === "compact_boundary") {
          compact = compactInfo(evt.compact_metadata);
          send("compact", compact);
        }
        // The summary lands as the first non-replay user message after the
        // boundary. (The stream's user events carry no isCompactSummary flag —
        // only the transcript does — so order is what identifies it.)
        if (compact && !compactSummary && evt.type === "user" && !evt.isReplay) {
          const c = evt.message?.content;
          const text = typeof c === "string" ? c : Array.isArray(c) ? c.filter((b) => b.type === "text").map((b) => b.text).join("") : "";
          // Strip the CLI's model-facing framing — see summaryBody.
          if (text.trim()) compactSummary = summaryBody(text);
        }
        const inner = evt.type === "stream_event" ? evt.event : evt;
        if (
          inner?.type === "content_block_start" &&
          inner.content_block?.type === "text" &&
          emittedText
        ) {
          streamed += "\n\n";
          finalBlock = "";
          pushText("\n\n");
          send("token", { text: "\n\n" });
        }
        const token = extractToken(evt);
        if (token) {
          emittedText = true;
          streamed += token;
          finalBlock += token;
          pushText(token);
          send("token", { text: token });
        }
      }
    );

    // Only carry segments when the turn actually raised a question; plain turns
    // render from `result` (matches store.mjs), so we don't change their display.
    const hadQuestions = segments.some((x) => x.type !== "text");
    const compacted = isCompaction();
    const node = addNode(workspace, {
      sessionId: final.session_id,
      parentId,
      prompt,
      result: compacted ? compactSummary : streamed || final.result || "",
      finalResult: compacted ? compactSummary : finalBlock || final.result || "",
      segments: compacted || !hadQuestions ? undefined : segments,
      usage: lastUsage,
      kind: compacted ? "compact" : undefined,
      compact: compacted ? compact : null,
    });
    // Persist the true fork link so the tree survives compaction, which would
    // otherwise erase the uuid prefix store.mjs uses to reconstruct lineage.
    if (parentId) recordLink(workspace, final.session_id, parentId);
    send("node", node);
  } catch (e) {
    // The turn was stopped (the human clicked ■, or the browser went away): the
    // CLI child was SIGTERM'd mid-stream, so runStream rejected with no `result`
    // event. Everything it streamed lived only in memory here — the CLI writes a
    // message to its transcript only once complete, so a reply killed mid-block
    // is nowhere on disk. Persist what we accumulated as a node so it survives
    // (in-memory graph → next /api/graph), and push it over the still-open stream
    // so a live stop swaps the pending for the partial instead of losing it.
    // A turn stopped before it even emitted a session id has nothing to keep.
    if (ac.signal.aborted && sessionId) {
      const hadQuestions = segments.some((x) => x.type !== "text");
      // A compaction stopped after the summary already landed is still a real
      // compaction — keep it as one rather than as a blank turn. Stopped before
      // that, `done` is false and it persists as the ordinary partial it is.
      const done = isCompaction() && !!compactSummary;
      const node = addNode(workspace, {
        sessionId,
        parentId,
        prompt,
        result: done ? compactSummary : streamed,
        finalResult: done ? compactSummary : finalBlock || streamed,
        segments: done || !hadQuestions ? undefined : segments,
        usage: lastUsage,
        kind: done ? "compact" : undefined,
        compact: done ? compact : null,
      });
      if (parentId) recordLink(workspace, sessionId, parentId);
      send("node", node);
    } else {
      send("error", { message: e.message });
    }
  } finally {
    activeTurns.delete(turnId);
    turnAborts.delete(turnId);
    autoApproveTurns.delete(turnId);
    turnSegments.delete(turnId);
    cleanupTurnImages(turnId);
    res.end();
  }
}

// POST /api/turn/stop — stop a live turn. Aborts its CLI child but leaves the SSE
// stream open, so handleStream's abort path can persist whatever streamed so far
// and deliver it as the turn's node. Idempotent: an unknown/already-ended turn is
// a no-op.
async function handleStopTurn(req, res) {
  const { turnId } = await readBody(req);
  turnAborts.get(turnId)?.();
  sendJson(res, 200, { ok: true });
}

// POST /api/permission/ask — the MCP gate calls this for each tool decision. We
// raise it to the human over the turn's SSE stream and hold the HTTP response
// open until they answer (or the turn ends).
async function handlePermissionAsk(req, res) {
  const { turnId, requestId, tool_name, input } = await readBody(req);
  const send = activeTurns.get(turnId);
  if (!send) return sendJson(res, 200, { behavior: "deny", message: "no active turn" });

  // Turn was switched to auto-approve — allow without bothering the human.
  if (autoApproveTurns.has(turnId)) {
    return sendJson(res, 200, { behavior: "allow", updatedInput: input ?? {} });
  }

  send("permission", { requestId, tool_name, input });

  const decision = await new Promise((resolve) => {
    pendingPerms.set(requestId, { resolve, input, turnId, tool_name });
  });
  sendJson(res, 200, decision);
}

// POST /api/permission/answer — the UI's Allow/Deny click lands here.
async function handlePermissionAnswer(req, res) {
  const { requestId, behavior, updatedInput, message } = await readBody(req);
  const pend = pendingPerms.get(requestId);
  if (pend) {
    pendingPerms.delete(requestId);
    // An answered AskUserQuestion isn't a gate — record the picks as a segment at
    // this point in the turn so the resolved Q&A shows inline (narrate → Q&A →
    // narrate) instead of vanishing once the prompt clears.
    if (behavior === "allow" && pend.tool_name === "AskUserQuestion") {
      const answers = updatedInput?.answers || {};
      const items = (pend.input?.questions || []).map((q) => ({
        header: q.header || "",
        question: q.question,
        answer: answers[q.question] || "",
      }));
      const segs = turnSegments.get(pend.turnId);
      if (segs) segs.push({ type: "questions", items });
    }
    // Same for a redirect: show what you told Claude at the point it heard it.
    if (behavior === "deny" && message) {
      const segs = turnSegments.get(pend.turnId);
      if (segs) segs.push({ type: "redirect", tool_name: pend.tool_name, text: message });
    }
    pend.resolve(
      behavior === "allow"
        ? { behavior: "allow", updatedInput: updatedInput ?? pend.input ?? {} }
        : { behavior: "deny", message: message ? REDIRECT_PREFIX + message : "Denied in Canopy" }
    );
  }
  sendJson(res, 200, { ok: true });
}

// POST /api/permission/auto — the UI flips a live turn to (or back from)
// auto-approve. Turning it on also releases any prompt already waiting on the
// human, so a turn that stalled on a manual prompt keeps moving immediately.
async function handlePermissionAuto(req, res) {
  const { turnId, enabled } = await readBody(req);
  if (enabled) {
    autoApproveTurns.add(turnId);
    for (const [id, p] of pendingPerms) {
      if (p.turnId === turnId) {
        pendingPerms.delete(id);
        p.resolve({ behavior: "allow", updatedInput: p.input ?? {} });
      }
    }
  } else {
    autoApproveTurns.delete(turnId);
  }
  sendJson(res, 200, { ok: true });
}

// POST /api/pin — pin or unpin a conversation by its root id, so it stays on the
// canvas even once `MAX_TREES` newer conversations exist.
async function handlePin(req, res) {
  const { rootId, pinned, workspace: rawWs } = await readBody(req);
  const workspace = validWorkspace(rawWs);
  if (!workspace) return sendJson(res, 400, { error: "unknown or missing workspace" });
  setPin(workspace, rootId, !!pinned);
  sendJson(res, 200, { ok: true });
}

// POST /api/archive — archive or unarchive a conversation by its root id. An
// archived tree is pulled off the canvas (regardless of recency) but its
// transcript stays on disk; it's listed in the drawer so it can be brought back.
async function handleArchive(req, res) {
  const { rootId, rootIds, archived, workspace: rawWs } = await readBody(req);
  const workspace = validWorkspace(rawWs);
  if (!workspace) return sendJson(res, 400, { error: "unknown or missing workspace" });
  // Accept a single rootId or a batch (rootIds); the batch is one atomic write.
  setArchived(workspace, Array.isArray(rootIds) ? rootIds : rootId, !!archived);
  sendJson(res, 200, { ok: true });
}

const isLocalHostname = (h) =>
  h === "localhost" || h === "127.0.0.1" || h === "::1";

// Strip the port off a Host header, handling the [::1]:port IPv6 form.
function hostname(hostHeader = "") {
  if (hostHeader.startsWith("[")) return hostHeader.slice(1, hostHeader.indexOf("]"));
  return hostHeader.split(":")[0];
}

// Gate every request to genuinely-local callers. The server binds to loopback,
// but that alone doesn't stop a page the user is visiting from scripting requests
// at http://localhost:8787 (CSRF) or rebinding a hostname to 127.0.0.1. So:
//   - the Host we were reached by must be loopback (blocks DNS rebinding), and
//   - if an Origin is present (every cross-site browser request has one) it must
//     be loopback too (blocks drive-by CSRF).
// The MCP permission gate calls in server-to-server with no Origin — allowed.
function localOnly(req) {
  if (!isLocalHostname(hostname(req.headers.host))) return false;
  const origin = req.headers.origin;
  if (origin) {
    try {
      if (!isLocalHostname(new URL(origin).hostname)) return false;
    } catch {
      return false;
    }
  }
  return true;
}

const server = createServer(async (req, res) => {
  try {
    if (!localOnly(req)) return sendJson(res, 403, { error: "forbidden" });
    await route(req, res);
  } catch (e) {
    // A route threw — log it and return a clean error instead of crashing the
    // process (Node exits on an unhandled rejection).
    console.error(`✗ ${req.method} ${req.url}:`, e.message);
    if (!res.headersSent) sendJson(res, 500, { error: e.message });
    else if (!res.writableEnded) res.end();
  }
});

async function route(req, res) {
  const url = new URL(req.url, `http://${req.headers.host}`);

  if (req.method === "GET" && url.pathname === "/api/config") {
    // A fresh tab that names no repo opens on defaultWorkspace; the switcher is
    // seeded from the recently-opened list.
    return sendJson(res, 200, { defaultWorkspace: DEFAULT_WORKSPACE, recent: loadRecent() });
  }
  if (req.method === "POST" && url.pathname === "/api/workspaces/open") {
    // The client is switching to a repo: validate it exists, remember it for the
    // switcher, and hand back the canonical path the tab should pin itself to.
    const { path } = await readBody(req);
    const workspace = validWorkspace(path);
    if (!workspace) return sendJson(res, 400, { error: "not a directory" });
    return sendJson(res, 200, { workspace, recent: recordRecent(workspace) });
  }
  if (req.method === "GET" && url.pathname === "/api/graph") {
    const workspace = validWorkspace(url.searchParams.get("workspace"));
    if (!workspace) return sendJson(res, 400, { error: "unknown or missing workspace" });
    // Disk (the CLI's own transcripts) is the source of truth, so restarts lose
    // nothing. The in-memory graph only backfills a just-finished turn whose
    // .jsonl hasn't flushed to disk yet.
    const archived = loadArchived(workspace);
    const disk = loadWorkspaceGraph(workspace, MAX_TREES, loadLinks(workspace), loadPins(workspace), archived);
    const mem = snapshot(workspace).nodes;
    // A stopped turn is the one case disk isn't authoritative for: the CLI writes a
    // message to its transcript only once complete, so a reply killed mid-block is
    // never on disk — its disk node comes back with the prompt but an empty reply.
    // The in-memory copy holds what actually streamed, so overlay it onto a matching
    // disk node whenever disk has no reply but memory does. (A completed turn's disk
    // node already has its reply, so this leaves it untouched.)
    const memById = new Map(mem.map((n) => [n.id, n]));
    const diskNodes = disk.nodes.map((n) => {
      const m = memById.get(n.id);
      if (m && !n.result && m.result) {
        return { ...n, result: m.result, finalResult: m.finalResult, segments: m.segments, tokens: m.tokens ?? n.tokens };
      }
      return n;
    });
    const have = new Set(diskNodes.map((n) => n.id));
    let extra = mem.filter((n) => !have.has(n.id));
    // The disk view already pulled archived trees off the canvas, but a
    // just-created tree still lingers in the in-memory snapshot — and since the
    // archive dropped it from `have`, it counts as `extra` and would be re-added.
    // Drop any extra node whose tree root is archived so it stays off the canvas.
    const extraById = new Map(extra.map((n) => [n.id, n]));
    const rootIdOf = (n) => {
      let cur = n;
      while (cur.parentId && extraById.has(cur.parentId)) cur = extraById.get(cur.parentId);
      return cur.id;
    };
    // The walk only sees in-memory nodes, so a branch whose ancestors predate this
    // server process stops short of the real root. If that topmost node's parent is
    // on neither disk nor memory, it hangs off an off-canvas (archived or aged-out)
    // tree — drop it rather than surface the branch as a brand-new tree.
    // Likewise a root that's on disk but off-canvas (aged out of the recency window
    // as well as archived) — memory still holds it if it was created this process,
    // and re-adding it as an "unflushed" extra would jump it to the rightmost slot.
    const offCanvas = new Set(disk.archived.map((a) => a.rootId));
    extra = extra.filter((n) => {
      const top = extraById.get(rootIdOf(n));
      if (top.parentId && !have.has(top.parentId)) return false;
      return !archived.has(top.id) && !offCanvas.has(top.id);
    });
    // Disk `order` is a dense 0..n by creation age; the in-memory graph numbers its
    // nodes with its own `g.seq` counter, a DIFFERENT scheme that collides with the
    // disk indices — so a just-finished tree still waiting to flush would sort into
    // the middle (or far left) of the row until the next refresh reconciles it,
    // reading as a tree that randomly jumps slots. Extras are unflushed, i.e. the
    // newest work, so rebase them above the disk max (keeping their relative order)
    // — the row stays oldest→newest and new trees land on the right where they belong.
    const maxDiskOrder = diskNodes.reduce((m, n) => Math.max(m, n.order ?? 0), 0);
    const minExtraOrder = extra.reduce((m, n) => Math.min(m, n.order ?? 0), Infinity);
    if (extra.length) {
      extra = extra.map((n) => ({ ...n, order: maxDiskOrder + 1 + ((n.order ?? 0) - minExtraOrder) }));
    }
    // Disk roots already carry a summary header; attachSummaries backfills one for
    // any in-memory `extra` root so its column isn't left heading-less.
    const nodes = attachSummaries([...diskNodes, ...extra]);
    const edges = nodes
      .filter((n) => n.parentId)
      .map((n) => ({ id: `${n.parentId}->${n.id}`, source: n.parentId, target: n.id }));
    return sendJson(res, 200, { nodes, edges, archived: disk.archived });
  }
  if (req.method === "POST" && url.pathname === "/api/turn") {
    return handleCreateTurn(req, res);
  }
  if (req.method === "GET" && url.pathname === "/api/stream") {
    return handleStream(req, res, url);
  }
  if (req.method === "POST" && url.pathname === "/api/turn/stop") {
    return handleStopTurn(req, res);
  }
  if (req.method === "POST" && url.pathname === "/api/reset") {
    const { workspace: rawWs } = await readBody(req);
    const workspace = validWorkspace(rawWs);
    if (!workspace) return sendJson(res, 400, { error: "unknown or missing workspace" });
    reset(workspace);
    return sendJson(res, 200, { ok: true });
  }
  if (req.method === "POST" && url.pathname === "/api/permission/ask") {
    return handlePermissionAsk(req, res);
  }
  if (req.method === "POST" && url.pathname === "/api/permission/answer") {
    return handlePermissionAnswer(req, res);
  }
  if (req.method === "POST" && url.pathname === "/api/permission/auto") {
    return handlePermissionAuto(req, res);
  }
  if (req.method === "POST" && url.pathname === "/api/pin") {
    return handlePin(req, res);
  }
  if (req.method === "POST" && url.pathname === "/api/archive") {
    return handleArchive(req, res);
  }

  sendJson(res, 404, { error: "not found" });
}

// Clear any per-turn MCP configs a previous crash of this port left behind.
sweepStaleConfigs(PORT);

// Bind to loopback only. Canopy drives Claude Code with the user's own auth, so
// the API must never be reachable from other machines on the network.
server.listen(PORT, "127.0.0.1", () => {
  console.log(`🌳 Canopy server on http://localhost:${PORT}`);
  console.log(`   default workspace: ${DEFAULT_WORKSPACE}`);
});
