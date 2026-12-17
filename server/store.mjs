// Read-through view over Claude Code's own session store.
//
// Canopy doesn't persist conversations — the CLI already does, as JSONL
// transcripts under ~/.claude/projects/<encoded-workspace>/<session-id>.jsonl.
// This module reconstructs the fork tree straight from those files so a restart
// loses nothing (and conversations started outside Canopy show up too).
//
// Fork lineage isn't stored explicitly, but a fork DUPLICATES its ancestor's
// messages with identical uuids — so a session is a child of whichever other
// session's message-uuid list is the longest strict prefix of its own.

import { readdirSync, readFileSync, existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, basename } from "node:path";
import { labelFor } from "./graph.mjs";

const PROJECTS = join(homedir(), ".claude", "projects");

// Locate the project dir for a workspace. The CLI encodes the path by replacing
// non-alphanumerics with "-"; if that guess misses, fall back to matching the
// `cwd` recorded inside the transcripts.
function projectDir(workspace) {
  const guess = join(PROJECTS, workspace.replace(/[^a-zA-Z0-9]/g, "-"));
  if (existsSync(guess)) return guess;
  if (!existsSync(PROJECTS)) return null;
  for (const name of readdirSync(PROJECTS)) {
    const dir = join(PROJECTS, name);
    let files;
    try {
      files = readdirSync(dir).filter((f) => f.endsWith(".jsonl"));
    } catch {
      continue;
    }
    for (const f of files) {
      const cwd = firstCwd(join(dir, f));
      if (cwd === workspace) return dir;
    }
  }
  return null;
}

// Every project dir that can hold this workspace's sessions.
//
// The CLI files a transcript under the project dir for the session's CURRENT
// cwd — and MOVES it when that cwd changes. So a turn that cd's into a git
// worktree (`<repo>/.claude/worktrees/<branch>`) has its transcript relocated
// out of this workspace's dir into the worktree's. The session then vanishes
// from the tree mid-conversation, and the next fork — whose recorded parent is
// now missing — lands as a second root replaying the whole copied history.
//
// A worktree under the repo encodes as this workspace's own dir name plus a
// suffix, so scan those siblings too. Their sessions only count as ours when
// their FIRST cwd is this workspace (i.e. they started here and wandered off);
// one genuinely started inside the worktree belongs to that workspace instead.
function projectDirs(workspace) {
  const primary = projectDir(workspace);
  if (!primary) return [];
  const dirs = [{ dir: primary, requireCwd: false }];
  const prefix = basename(primary) + "-";
  try {
    for (const name of readdirSync(PROJECTS)) {
      if (name.startsWith(prefix)) dirs.push({ dir: join(PROJECTS, name), requireCwd: true });
    }
  } catch {}
  return dirs;
}

// Does a session (by id) exist on disk for this workspace? Used to validate a
// fork parent that may live only on disk (e.g. started in VS Code, or from
// before this server started) and was never in the in-memory graph.
export function sessionExists(workspace, id) {
  return projectDirs(workspace).some(({ dir }) => existsSync(join(dir, `${id}.jsonl`)));
}

function firstCwd(path) {
  try {
    for (const line of readFileSync(path, "utf8").split("\n")) {
      if (!line.trim()) continue;
      const cwd = JSON.parse(line).cwd;
      if (cwd) return cwd;
    }
  } catch {}
  return null;
}

// Text out of a message.content that may be a string or an array of blocks.
function textOf(message) {
  const c = message?.content;
  if (typeof c === "string") return c;
  if (Array.isArray(c)) {
    return c.filter((b) => b.type === "text").map((b) => b.text).join("");
  }
  return "";
}

// The CLI writes its own slash-command plumbing into the transcript as ordinary
// "user" messages — the echoed command, its stdout, and the caveat banner that
// precedes a replayed one. None of them is the human's prompt, so a node must
// never take its label from one (a compacted fork would otherwise be titled
// "<command-name>/compact</command-name>"). Only `<local-command-caveat>` carries
// isMeta from the CLI; the other two look like real turns.
const LOCAL_COMMAND = /^\s*<(command-name|command-message|command-args|local-command-stdout|local-command-stderr|local-command-caveat)\b/;

// Normalise a compact_boundary's metadata, which the CLI spells camelCase on disk
// (`compactMetadata.preTokens`) and snake_case in the stream (`compact_metadata.
// pre_tokens`). `trigger` is "manual" for /compact, "auto" when the window filled.
export function compactInfo(meta) {
  if (!meta) return null;
  return {
    trigger: meta.trigger || "manual",
    preTokens: meta.preTokens ?? meta.pre_tokens ?? 0,
    postTokens: meta.postTokens ?? meta.post_tokens ?? 0,
    dropped: meta.cumulativeDroppedTokens ?? meta.cumulative_dropped_tokens ?? 0,
  };
}

// The CLI wraps a compaction summary in framing written for the model, not for a
// reader: a preamble claiming the conversation "ran out of context" (untrue when
// you asked for the compaction yourself) and a trailing block telling the model
// where the transcript is and to resume without acknowledging the summary.
// Canopy shows this text to a human and says "Compacted" on the card already, so
// keep the summary and drop the scaffolding.
//
// Both markers are matched leniently and independently: the CLI's wording shifts
// between versions, and anything not recognised is simply left alone.
const SUMMARY_HEAD = /^This session is being continued[\s\S]*?\n\s*Summary:\s*\n/;
const SUMMARY_TAIL = /\n(?:If you need specific details from before compaction|Continue the conversation from where it left off)[\s\S]*$/;

export function summaryBody(text) {
  if (!text) return "";
  return text.replace(SUMMARY_HEAD, "").replace(SUMMARY_TAIL, "").trim();
}

// A tool_result's content, which may be a string or an array of blocks.
function toolResultText(block) {
  const c = block?.content;
  if (typeof c === "string") return c;
  if (Array.isArray(c)) {
    return c.filter((b) => b.type === "text").map((b) => b.text).join("");
  }
  return "";
}

// A turn's messages as ordered display segments: runs of assistant prose merged
// into one text segment (matching the old `\n\n`-joined reply), split apart by a
// {questions} segment wherever an AskUserQuestion was answered mid-turn. This
// preserves narrate → ask/answer → narrate order in the conversation flow.
function buildSegments(tail) {
  const segs = [];
  const pushText = (t) => {
    const last = segs[segs.length - 1];
    if (last && last.type === "text") last.text += "\n\n" + t;
    else segs.push({ type: "text", text: t });
  };
  for (const m of tail) {
    if (m.role === "assistant" && m.text) pushText(m.text);
    if (m.questions?.length) segs.push({ type: "questions", items: m.questions });
    for (const r of m.redirects || []) segs.push({ type: "redirect", ...r });
  }
  return segs;
}

// AskUserQuestion records the human's picks in its tool_result as
// `"question"="answer", "question"="answer".` — pull those pairs back out so we
// can re-attach each answer to its question. (Live turns already have the answer
// map; this is the disk path for when the transcript is re-read.)
function parseAnswersText(text) {
  const map = {};
  const re = /"([^"]*)"="([^"]*)"/g;
  let m;
  while ((m = re.exec(text))) map[m[1]] = m[2];
  return map;
}

// Prefix of the deny message index.mjs sends when the human redirects Claude
// from a permission prompt — how we spot that redirect again in the transcript.
export const REDIRECT_PREFIX = "The user denied this tool use and wants you to do this instead: ";

// Token usage for a node's own turn (the tail after its parent's shared prefix).
// `context` is the whole prompt the model saw on this turn's LAST response —
// input + both cache tiers = system + tools + full history so far, i.e. how full
// the window is at this node. `output` is what it generated across the turn.
export function tokensForTail(tail) {
  const used = tail.filter((m) => m.role === "assistant" && m.usage);
  if (!used.length) return null;
  const last = used[used.length - 1].usage;
  const context =
    (last.input_tokens || 0) +
    (last.cache_creation_input_tokens || 0) +
    (last.cache_read_input_tokens || 0);
  const output = used.reduce((n, m) => n + (m.usage.output_tokens || 0), 0);
  return { context, output };
}

// Parse one transcript into the bits we need to place it in the tree.
function parseSession(path, id) {
  const msgs = []; // ordered main-chain messages: { uuid, role, text }
  // Open AskUserQuestion calls awaiting their answer: tool_use_id -> { questions, msg }.
  // The answer lands in a later tool_result, so we attach the resolved Q&A back
  // onto the assistant message that asked it (so it belongs to that turn).
  const openAsks = new Map();
  // Every tool_use's name by id, so a redirected deny can say which tool it stopped.
  const toolNames = new Map();
  let title = null;
  // Where the session STARTED, which is what decides whose workspace it belongs
  // to once the CLI has relocated it into a worktree's project dir.
  let cwd = null;
  let firstTs = null;
  let lastTs = null;
  // Set when this session was compacted — the CLI writes a `compact_boundary`
  // system record, then replays the whole summary as one synthetic user message
  // flagged isCompactSummary. The turn emits NO assistant text, so a compacted
  // fork has to take its body from that summary or it lands as a blank card.
  let compact = null;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue;
    let d;
    try {
      d = JSON.parse(line);
    } catch {
      continue;
    }
    if (!cwd && d.cwd) cwd = d.cwd;
    if (d.timestamp) {
      if (!firstTs) firstTs = d.timestamp;
      if (!lastTs || d.timestamp > lastTs) lastTs = d.timestamp;
    }
    if (d.type === "ai-title" && d.aiTitle) title = d.aiTitle;
    if (d.type === "system" && d.subtype === "compact_boundary" && !d.isSidechain) {
      compact = compactInfo(d.compactMetadata);
    }
    if ((d.type === "user" || d.type === "assistant") && d.uuid && !d.isSidechain) {
      // isMeta marks harness-injected "user" turns (e.g. a Skill's loaded
      // SKILL.md) — never the human's prompt. Slash-command plumbing (the echoed
      // command and its stdout) is the same kind of noise but isn't flagged, so
      // fold it in here rather than letting it be mistaken for a human turn.
      const text = textOf(d.message);
      const msg = { uuid: d.uuid, role: d.type, text, usage: d.message?.usage || null, isMeta: !!d.isMeta || LOCAL_COMMAND.test(text) };
      // The compaction summary, replayed into the forked session as a synthetic
      // user turn. It's the only record of what the compacted history said.
      if (d.isCompactSummary) msg.isCompactSummary = true;
      msgs.push(msg);
      const content = d.message?.content;
      if (Array.isArray(content)) {
        for (const b of content) {
          if (b.type === "tool_use") toolNames.set(b.id, b.name);
          if (b.type === "tool_result") {
            const t = toolResultText(b);
            const at = t.indexOf(REDIRECT_PREFIX);
            if (at !== -1) {
              msg.redirects = (msg.redirects || []).concat({
                tool_name: toolNames.get(b.tool_use_id) || "",
                text: t.slice(at + REDIRECT_PREFIX.length),
              });
            }
          }
          if (b.type === "tool_use" && b.name === "AskUserQuestion") {
            openAsks.set(b.id, { questions: b.input?.questions || [], msg });
          } else if (b.type === "tool_result" && b.tool_use_id && openAsks.has(b.tool_use_id)) {
            const { questions, msg: askMsg } = openAsks.get(b.tool_use_id);
            openAsks.delete(b.tool_use_id);
            // A rejected/dismissed ask still writes a tool_result, but with no
            // "question"="answer" pairs — keep only questions the human actually
            // answered, so a dismissed prompt doesn't show up as an empty Q&A.
            const answers = parseAnswersText(toolResultText(b));
            askMsg.questions = (askMsg.questions || []).concat(
              questions
                .map((q) => ({
                  header: q.header || "",
                  question: q.question,
                  answer: answers[q.question] || "",
                }))
                .filter((q) => q.answer !== "")
            );
          }
        }
      }
    }
  }
  return { id, msgs, uuids: msgs.map((m) => m.uuid), title, cwd, firstTs, lastTs, compact };
}

// Reparsing every transcript on each /api/graph call (which fires after every
// turn) is wasteful. Cache the built graph and reuse it while the directory's
// file set and their sizes/mtimes are unchanged — a new/appended transcript
// changes the signature and invalidates it.
let graphCache = null; // { key, result }

// The graph cache misses whenever links/pins/archives change, even though no
// transcript did — and re-parsing a big repo's transcripts takes seconds. So
// also cache each parsed session by path, reusing it while its size/mtime hold.
const sessionCache = new Map(); // path -> { size, mtimeMs, session }

function parseSessionCached(path, id) {
  const st = statSync(path);
  const hit = sessionCache.get(path);
  if (hit && hit.size === st.size && hit.mtimeMs === st.mtimeMs) return hit.session;
  const session = parseSession(path, id);
  sessionCache.set(path, { size: st.size, mtimeMs: st.mtimeMs, session });
  return session;
}

function dirSignature(dirs, limit) {
  const parts = [];
  for (const { dir } of dirs) {
    for (const f of readdirSync(dir)) {
      if (!f.endsWith(".jsonl")) continue;
      const st = statSync(join(dir, f));
      parts.push(`${dir}/${f}:${st.size}:${st.mtimeMs}`);
    }
  }
  return `${limit}|${parts.sort().join(",")}`;
}

// Reconstruct the workspace's forest as { nodes, edges }, matching the shape the
// in-memory graph produces so the client is unchanged. `limit` keeps only the N
// most recently active trees (a busy day can create dozens; older ones are still
// on disk and resumable, just not drawn).
export function loadWorkspaceGraph(workspace, limit = 5, links = new Map(), pinned = new Set(), archived = new Set()) {
  const dirs = projectDirs(workspace);
  if (!dirs.length) return { nodes: [], edges: [] };

  let sig = null;
  try {
    // Links repair lineage the transcripts alone can't express, so they're part
    // of the graph's identity — fold them into the cache key alongside the files.
    const linksSig = [...links.entries()].map(([k, v]) => `${k}:${v}`).sort().join(",");
    // Pins change which trees survive the limit, so they're part of the identity
    // too — toggling one must bust the cache.
    const pinsSig = [...pinned].sort().join(",");
    // Archives change which trees are drawn too, so they're part of the identity.
    const archSig = [...archived].sort().join(",");
    sig = `${dirSignature(dirs, limit)}|links:${linksSig}|pins:${pinsSig}|arch:${archSig}`;
    if (graphCache && graphCache.key === sig) return graphCache.result;
  } catch {}

  let sessions = [];
  for (const { dir, requireCwd } of dirs) {
    for (const f of readdirSync(dir)) {
      if (!f.endsWith(".jsonl")) continue;
      try {
        const s = parseSessionCached(join(dir, f), f.slice(0, -6));
        if (!s.msgs.length) continue;
        // A worktree dir's sessions are only this workspace's when they started here.
        if (requireCwd && s.cwd !== workspace) continue;
        sessions.push(s);
      } catch {}
    }
  }

  // Parent = the other session whose full uuid list is the longest strict
  // prefix of this one's.
  const isPrefix = (a, b) => a.length < b.length && a.every((u, i) => u === b[i]);
  // How many leading uuids two sessions actually share — the real overlap even
  // when it isn't a full prefix (a compacted fork keeps almost none of it).
  const sharedPrefixLen = (a, b) => {
    let i = 0;
    while (i < a.length && i < b.length && a[i] === b[i]) i++;
    return i;
  };
  const sessById = new Map(sessions.map((s) => [s.id, s]));
  for (const s of sessions) {
    // A fork link Canopy recorded wins over uuid-prefix inference: compaction can
    // erase the shared prefix, but the link still knows the true parent. Only
    // honour it when that parent is actually present in this workspace.
    const linked = links.get(s.id);
    if (linked && sessById.has(linked)) {
      const parent = sessById.get(linked);
      s.parentId = parent.id;
      // The child may have been compacted (little or no shared prefix), so use
      // the real overlap; 0 means the whole transcript is this node's own turn.
      s.parentLen = sharedPrefixLen(parent.uuids, s.uuids);
      continue;
    }
    let parent = null;
    for (const other of sessions) {
      if (other === s) continue;
      if (isPrefix(other.uuids, s.uuids)) {
        if (!parent || other.uuids.length > parent.uuids.length) parent = other;
      }
    }
    s.parentId = parent ? parent.id : null;
    s.parentLen = parent ? parent.uuids.length : 0;
  }

  // A corrupt links file could point a session at a descendant and form a cycle;
  // the recursive tree walkers below would then recurse forever. Break any cycle
  // by cutting the parent link at the point it closes back on itself.
  for (const s of sessions) {
    const seen = new Set();
    let cur = s;
    while (cur && cur.parentId) {
      if (seen.has(cur.id)) {
        cur.parentId = null;
        break;
      }
      seen.add(cur.id);
      cur = sessById.get(cur.parentId);
    }
  }

  // Keep only the `limit` most recently started trees (see below). `subtreeMax` —
  // the latest timestamp anywhere in a tree — still orders the drawer.
  const children = new Map(sessions.map((s) => [s.id, []]));
  for (const s of sessions) if (s.parentId) children.get(s.parentId)?.push(s.id);
  const byId = new Map(sessions.map((s) => [s.id, s]));
  const subtreeMax = (id) => {
    let m = byId.get(id).lastTs || "";
    for (const c of children.get(id) || []) {
      const cm = subtreeMax(c);
      if (cm > m) m = cm;
    }
    return m;
  };
  const roots = sessions.filter((s) => !s.parentId);
  // Decide which whole trees stay on the canvas. Everything else — aged out past
  // the recency limit, or explicitly archived — lives only in the drawer.
  let keepRoots;
  if (limit > 0) {
    // The window is the `limit` most recently STARTED trees — the same key the
    // canvas orders by. Ranking by latest activity let an aged-out tree pop back
    // whenever its transcript was touched, landing mid-row by its older start time.
    keepRoots = roots
      .map((r) => ({ id: r.id, act: r.firstTs || "" }))
      .sort((a, b) => b.act.localeCompare(a.act))
      .slice(0, limit)
      .map((r) => r.id);
    // Pinned trees are kept on top of the recency window, so an older pinned
    // conversation stays on the canvas even once `limit` newer ones exist.
    for (const r of roots) if (pinned.has(r.id) && !keepRoots.includes(r.id)) keepRoots.push(r.id);
  } else {
    keepRoots = roots.map((r) => r.id); // unbounded — everything but archives
  }
  // Archived trees are pulled off the canvas regardless of recency or pin.
  keepRoots = keepRoots.filter((id) => !archived.has(id));
  const keptRoots = new Set(keepRoots);
  const keep = new Set();
  const collect = (id) => {
    keep.add(id);
    for (const c of children.get(id) || []) collect(c);
  };
  keepRoots.forEach(collect);
  sessions = sessions.filter((s) => keep.has(s.id));

  // Tie-break identical firstTs (fan-out siblings share a start instant) by id, so
  // the order is deterministic instead of following whatever order readdir returned
  // — otherwise a fan-out's branches can reshuffle between reloads.
  const byTime = (a, b) =>
    (a.firstTs || "").localeCompare(b.firstTs || "") || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  sessions.sort(byTime);

  const nodes = sessions.map((s, i) => {
    // This node's own turn is the tail after the shared ancestor prefix. But the
    // uuid-derived prefix (parentLen) lands SHORT when a fork rewrites the uuids
    // of the history it copied — long/compacted parents trigger this, so only the
    // first couple of uuids still match and sharedPrefixLen stops there. The slice
    // then begins inside the parent's turn: it drags in the parent's own answer
    // (the node echoes its parent) and its first user message is an empty
    // tool_result turn, so the real prompt is lost and the label falls to
    // "(untitled)". Correct it by advancing to this node's real opening prompt —
    // the first user message carrying text at or after parentLen (a tool_result
    // turn is role "user" but has no text). A no-op for healthy forks, whose tail
    // already opens on the human's prompt.
    const rel = s.msgs.slice(s.parentLen).findIndex((m) => m.role === "user" && !m.isMeta && m.text.trim());
    const start = rel === -1 ? s.parentLen : s.parentLen + rel;
    const tail = s.msgs.slice(start);
    const prompt = tail.find((m) => m.role === "user" && !m.isMeta)?.text || "";
    // A turn with tool calls writes several assistant messages (narrate, call a
    // tool, narrate again); join them all so the persisted node matches what
    // streamed live, rather than collapsing to just the final block.
    const replies = tail
      .filter((m) => m.role === "assistant" && m.text)
      .map((m) => m.text);
    const reply = replies.join("\n\n");
    // The turn's final block alone — split detection keys on this so a review's
    // findings come from the answer, not from earlier narration or scratchpad.
    const finalReply = replies.length ? replies[replies.length - 1] : "";
    // Prefer this node's own new prompt (distinctive per fork); aiTitle is
    // conversation-level and repeats across a tree's branches.
    const label = labelFor(prompt) || s.title || "(untitled)";
    // The turn as ordered segments — assistant prose and any AskUserQuestion Q&A
    // interleaved where they actually happened (narrate → ask/answer → narrate),
    // so the resolved Q&A reads inline instead of tacked onto the end. Only set
    // when the turn raised a question; plain turns keep rendering from `result`.
    const segments = tail.some((m) => m.questions?.length || m.redirects?.length) ? buildSegments(tail) : undefined;
    // A compacted fork: this node's own turn IS the compaction. It has no
    // assistant text at all, so take its body from the replayed summary and show
    // it as a compact card (prompt/label above would otherwise be the summary's
    // "This session is being continued…" preamble, over an empty reply).
    //
    // The empty-reply check is load-bearing, not just a guard: auto-compaction
    // fires mid-turn when the window fills, and that turn still goes on to answer
    // normally. Such a session has a boundary and a summary too, but it's an
    // ordinary turn and has to keep its own prompt and reply.
    const summaryMsg = s.compact && !reply.trim() ? tail.find((m) => m.isCompactSummary) : null;
    if (summaryMsg) {
      const body = summaryBody(summaryMsg.text);
      return {
        id: s.id,
        parentId: s.parentId,
        order: i,
        kind: "compact",
        compact: s.compact,
        prompt: "/compact",
        label: "Compacted",
        result: body,
        finalResult: body,
        tokens: { context: s.compact.postTokens, output: 0 },
      };
    }
    return {
      id: s.id,
      parentId: s.parentId,
      order: i,
      prompt,
      label,
      result: reply,
      finalResult: finalReply,
      segments,
      tokens: tokensForTail(tail),
    };
  });

  // A synthetic summary node above each tree's root: a one-line sense of what the
  // tree is about, drawn from Claude's own conversation title — the most recently
  // active branch's title wins, so it evolves as the tree grows. Falls back to
  // the root's opening prompt.
  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const treeTitle = (rootId) => {
    const subs = [];
    const stack = [rootId];
    while (stack.length) {
      const id = stack.pop();
      if (byId.get(id)) subs.push(byId.get(id));
      for (const c of children.get(id) || []) stack.push(c);
    }
    const titled = subs
      .filter((s) => s.title)
      .sort((a, b) => (b.lastTs || "").localeCompare(a.lastTs || ""));
    // The root's opening prompt as a last resort — computed from the session
    // directly (not nodeById) so it still works for a root filtered off the
    // canvas, e.g. an archived tree shown only in the drawer.
    const root = byId.get(rootId);
    const rootPrompt = root?.msgs?.find((m) => m.role === "user")?.text || "";
    return (
      titled[0]?.title ||
      root?.title ||
      nodeById.get(rootId)?.label ||
      labelFor(rootPrompt) ||
      "Conversation"
    );
  };

  const summaries = [];
  for (const n of nodes) {
    if (n.parentId) continue; // real roots only
    const sumId = `summary-${n.id}`;
    summaries.push({
      id: sumId,
      parentId: null,
      kind: "summary",
      order: n.order - 0.5,
      prompt: "",
      result: "",
      label: treeTitle(n.id),
      // The tree's root id and whether it's pinned, so the header can toggle it.
      rootId: n.id,
      pinned: pinned.has(n.id),
    });
    n.parentId = sumId; // the root now hangs beneath its summary
  }

  const outNodes = [...summaries, ...nodes];
  const edges = outNodes
    .filter((n) => n.parentId)
    .map((n) => ({ id: `${n.parentId}->${n.id}`, source: n.parentId, target: n.id }));

  // The drawer's list of every off-canvas tree still present on disk: those
  // explicitly archived AND those aged out past the recency limit. Each carries
  // its root id, a human title, and whether it was archived (vs. merely aged out)
  // so the client can restore it the right way. Most-recently-active first, so
  // the drawer reads like a history. `treeTitle`/`subtreeMax` read from
  // `byId`/`children`, which still hold every session (the filter above only
  // reassigned `sessions`), so off-canvas roots resolve fine.
  const archivedList = roots
    .filter((r) => !keptRoots.has(r.id))
    .map((r) => ({ rootId: r.id, label: treeTitle(r.id), archived: archived.has(r.id), lastTs: subtreeMax(r.id) }))
    .sort((a, b) => (b.lastTs || "").localeCompare(a.lastTs || ""));

  const result = { nodes: outNodes, edges, archived: archivedList };
  if (sig) graphCache = { key: sig, result };
  return result;
}

// Give every column-root a synthetic summary header if it doesn't already have
// one. Disk roots are summarized inside loadWorkspaceGraph; this backfills the
// in-memory `extra` roots the /api/graph merge appends (a just-finished turn whose
// .jsonl hasn't flushed yet), so their tree still gets a heading. Mirrors the
// client's column rule (layout.js): a node is a column-root when it has no
// parentId, or its parentId isn't present in the delivered set. Idempotent — a
// root already reparented under an existing summary is skipped.
export function attachSummaries(nodes) {
  const ids = new Set(nodes.map((n) => n.id));
  const summaries = [];
  for (const n of nodes) {
    if (n.kind === "summary") continue;
    if (n.parentId && ids.has(n.parentId)) continue; // not a column-root
    const sumId = `summary-${n.id}`;
    if (ids.has(sumId)) continue; // already summarized
    summaries.push({
      id: sumId,
      parentId: null,
      kind: "summary",
      order: n.order - 0.5,
      prompt: "",
      result: "",
      label: n.label || "Conversation",
      // Carry the root id (and a default pin state) so this header's archive/pin
      // buttons act on the real tree. Without it the header sends `undefined` and
      // archiving/pinning silently no-ops — the disk path sets these too.
      rootId: n.id,
      pinned: false,
    });
    n.parentId = sumId; // the root now hangs beneath its summary
  }
  return [...summaries, ...nodes];
}
