import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import ReactFlow, { Background, Controls, MiniMap } from "reactflow";
import "reactflow/dist/style.css";
import { formatRelative } from "date-fns";
import { enUS } from "date-fns/locale";

import NodeCard from "./NodeCard.jsx";
import ModeSelect, { MODES, useDismiss } from "./ModeSelect.jsx";
import QuickReplies from "./QuickReplies.jsx";
import PermPrompt, { ResolvedQuestions, ResolvedRedirect } from "./PermPrompt.jsx";
import Markdown from "./Markdown.jsx";
import { AttachButton, Thumbnails, filesToImages, MAX_IMAGES } from "./Attach.jsx";
import { layoutTree } from "./layout.js";
import { collapseChains, foldAbove } from "./collapse.js";
import { parseErrorPaste } from "./errorPaste.js";
import { findingItems, looksLikeReview, fanoutItems } from "./findings.js";
import { answerPermission, fetchConfig, fetchGraph, getWorkspace, openWorkspace, resetGraph, runTurn, setArchive, setArchiveMany, setPin, setTurnAuto, stopTurn as stopTurnApi } from "./api.js";

const nodeTypes = { canopy: NodeCard };

// A short two-note chime for when a reply lands, synthesized with Web Audio so
// there's no asset to ship. Lazily create one AudioContext and reuse it. Wrapped
// in try/catch: audio can be blocked (no user gesture yet, autoplay policy) and a
// missed ding should never break the turn that finished.
let audioCtx = null;
function playDing() {
  try {
    audioCtx ||= new (window.AudioContext || window.webkitAudioContext)();
    const ctx = audioCtx;
    if (ctx.state === "suspended") ctx.resume();
    const now = ctx.currentTime;
    const gain = ctx.createGain();
    gain.connect(ctx.destination);
    // Two soft sine notes (E5 then B5), each with a quick fade so it reads as a
    // gentle chime rather than a beep.
    [880, 1174.66].forEach((freq, i) => {
      const osc = ctx.createOscillator();
      osc.type = "sine";
      osc.frequency.value = freq;
      const t = now + i * 0.12;
      const g = ctx.createGain();
      g.gain.setValueAtTime(0, t);
      g.gain.linearRampToValueAtTime(0.15, t + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, t + 0.25);
      osc.connect(g);
      g.connect(gain);
      osc.start(t);
      osc.stop(t + 0.26);
    });
  } catch {}
}

// A compact "when was this last touched" for the archived drawer, with the exact
// time on hover via the title attr. date-fns's formatRelative gives meaningful
// wording — "today", "yesterday", a weekday like "Friday" within the last week —
// and we override its locale so it drops the "at 3:04 PM" tail and stays tiny;
// anything older than a week falls back to a short date ("Sep 1").
const relativeLocale = {
  ...enUS,
  formatRelative: (token) =>
    ({
      lastWeek: "eeee", // Friday
      yesterday: "'yesterday'",
      today: "'today'",
      tomorrow: "'tomorrow'",
      nextWeek: "eeee",
      other: "MMM d", // Sep 1
    })[token],
};
function relativeTime(iso) {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return "";
  return formatRelative(d, new Date(), { locale: relativeLocale });
}

// Stable empty-images identity so a draft with no attachments doesn't hand a
// fresh [] to consumers on every render.
const EMPTY_IMAGES = [];

// The file/line chip shown beside a finding's tag in the inspector, mirroring the
// finding card's chip. Self-contained copied-state so several findings in one
// thread each flip independently.
function FindingFileChip({ file }) {
  const [copied, setCopied] = useState(false);
  const copy = (e) => {
    e.stopPropagation();
    navigator.clipboard?.writeText(file).then(
      () => {
        setCopied(true);
        setTimeout(() => setCopied(false), 1200);
      },
      () => {},
    );
  };
  return (
    <span className="findingTagFileRow">
      <span className="findingTagFile" title={file}>
        <bdi>{file}</bdi>
      </span>
      <button
        type="button"
        className={`findingFileCopy${copied ? " copied" : ""}`}
        title={copied ? "Copied!" : "Copy path"}
        onClick={copy}
      >
        {copied ? (
          "✓"
        ) : (
          <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <rect x="9" y="9" width="13" height="13" rx="2" />
            <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
          </svg>
        )}
      </button>
    </span>
  );
}

// Replying to a finding card tags the prompt with this suffix (see sendReply),
// naming the finding it forked off. It's the durable record of that link — the
// server only knows the branch forked the review session, not which finding — so
// we read it back to re-hang the branch under its finding card. Anchored to the
// end so it survives whatever the user typed before it.
const FINDING_REPLY_RE = /\(Re: your review finding — (.+)\)\s*$/;

// A converge turn Canopy seeds to bring fanned-out branches back together carries
// this tag on its prompt. Like the finding tag it's the durable record — the
// server only knows this branch forked one sibling, not that it's a merge — so we
// read it back to (a) draw the gather edges from the other branches into it and
// (b) hide the parent's "merge" button once one exists. Holds across reloads with
// no separate bookkeeping. Anchored to the end so it survives the digest before it.
// The tag also records the ids of the leaves it gathered at merge time (a space-
// separated list, uuids have no spaces or parens) so the fan is a fixed snapshot —
// children added under a branch parent later can't be retroactively pulled in.
const MERGE_TAG_RE = /\(Canopy: merge(?: [^)]*)?\)\s*$/;
const MERGE_IDS_RE = /\(Canopy: merge ([^)]*)\)\s*$/;
// The leaf ids a merge recorded, or null for a legacy merge with no list.
function mergeLeafIds(prompt) {
  const m = (prompt || "").match(MERGE_IDS_RE);
  if (!m) return null;
  const ids = m[1].trim().split(/\s+/).filter(Boolean);
  return ids.length ? ids : null;
}
// A merge node's real prompt is a giant digest of every branch's output (fed to
// the model so it can combine them). We never want to *show* that wall of text —
// on the card and in the thread it reads as a short "Merging N branches…" line.
function mergePromptLabel(prompt) {
  const n = (prompt.match(/^—\s*Branch \d+ \(/gm) || []).length;
  return n > 0 ? `Merging ${n} branches…` : "Merging branches…";
}

// The repo switcher dropdown. A browser tab can't open a native folder dialog
// (that path needs a Tauri/Electron wrapper), so opening a repo is: pick a
// recently-opened one, or paste a path. Both route through onPick, which
// validates server-side and reloads the tab into the chosen repo.
function WorkspacePicker({ current, recent, onPick, onClose }) {
  const [path, setPath] = useState("");
  const others = (recent || []).filter((p) => p !== current);
  return (
    <div className="ws-picker" onClick={(e) => e.stopPropagation()}>
      <form
        className="ws-open"
        onSubmit={(e) => {
          e.preventDefault();
          onPick(path);
        }}
      >
        <input
          autoFocus
          value={path}
          onChange={(e) => setPath(e.target.value)}
          placeholder="Open a repo by path…"
          onKeyDown={(e) => e.key === "Escape" && onClose()}
        />
        <button type="submit" disabled={!path.trim()}>Open</button>
      </form>
      {others.length > 0 && (
        <ul className="ws-recent">
          {others.map((p) => (
            <li key={p}>
              <button title={p} onClick={() => onPick(p)}>
                📁 {p.split("/").pop()}
                <span className="ws-path">{p}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export default function App() {
  const [nodes, setNodes] = useState([]); // server nodes
  const [archivedList, setArchivedList] = useState([]); // [{ rootId, label }] off-canvas
  const [drawerOpen, setDrawerOpen] = useState(false);
  // Every in-flight turn, keyed by a temp id. Many can stream at once — one per
  // branch — so thinking on the right never blocks talking on the left.
  const [pendings, setPendings] = useState([]); // [{ tempId, parentId, label, result, perms }]
  const [selectedId, setSelectedId] = useState(null);
  // Opens the inspector on the right in an empty "new conversation" state — no
  // node selected yet, its composer seeds a fresh root. Cleared as soon as a real
  // node is selected (including the one the seeded turn creates).
  const [composingNew, setComposingNew] = useState(false);
  // The node whose exchange is currently scrolled into view in the inspector —
  // highlighted on the canvas so scrolling the thread tracks the tree. Kept
  // separate from selectedId so it never rebuilds the thread.
  const [inViewId, setInViewId] = useState(null);
  // Composer drafts, keyed by the conversation they target, so switching threads
  // — by hand, or when a background turn finishes in another tree — never loses
  // or misattributes a half-written message. Each entry is { text, images }; the
  // images are the screenshots attached to that draft's next turn, sent with the
  // prompt then cleared (the server writes them to a temp file it reads from).
  // The inspector reply is keyed by the selected node ("__new__" while composing
  // a fresh conversation); the bottom composer by the node it forks from
  // ("__root__" when seeding a new root).
  const [replyDrafts, setReplyDrafts] = useState(() => new Map());
  const [promptDrafts, setPromptDrafts] = useState(() => new Map());
  // Nodes whose turn finished while you were looking/typing elsewhere: surfaced
  // passively (a badge on the card + a toast) instead of yanking selection over.
  const [readyIds, setReadyIds] = useState(() => new Set());
  const [toasts, setToasts] = useState([]); // [{ id, nodeId, label }]
  // Permission/question toasts you've ✕'d, by requestId (the rest are derived
  // from pendings, so they clear themselves once answered).
  const [dismissedPerms, setDismissedPerms] = useState(() => new Set());
  // Permission mode is per conversation, keyed by root id — each tree remembers
  // its own. `newRootMode` is the choice for the next fresh conversation.
  // Claude Code's own permission modes: default | acceptEdits | plan | auto.
  const [modes, setModes] = useState({}); // rootId -> mode
  // A fresh conversation defaults to whatever the last one used, remembered
  // across reloads.
  const [newRootMode, setNewRootMode] = useState(() => {
    try {
      return localStorage.getItem("canopy.newRootMode") || "default";
    } catch {
      return "default";
    }
  });
  const [error, setError] = useState(null);
  // The repo this tab is for, from its ?ws= URL. Null until the boot sequence
  // resolves the server default for a tab that opened without one.
  const [workspace, setWorkspace] = useState(() => getWorkspace());
  const [recent, setRecent] = useState([]); // recently-opened repos, for the switcher
  const [switching, setSwitching] = useState(false); // repo switcher panel open
  const switchRef = useRef(null);
  const closeSwitcher = useCallback(() => setSwitching(false), []);
  useDismiss(switchRef, switching, closeSwitcher);
  // React Flow measures each node's size with a ResizeObserver and keeps it in
  // its OWN store — but it drops those dimensions every time the `nodes` prop is
  // rebuilt (see createNodeInternals). Since we rebuild `rfNodes` on every token,
  // an un-measured node renders `visibility:hidden` and vanishes. We cache the
  // measured size here (fed by onNodesChange) and merge it back onto each node so
  // rebuilt nodes stay "initialized" and visible. Keyed by node id.
  const [dims, setDims] = useState(() => new Map());
  // Which review nodes are broken out into per-finding cards. A node isn't in the
  // map → follow auto-detection (looksLikeReview); mapped to true/false → the user
  // forced it split or merged via the node's split button. Keyed by node id.
  const [splitOverride, setSplitOverride] = useState(() => new Map());
  // Review nodes whose fan-out proposal has already been spun up into branches, so
  // the "spin up N" button drops off and can't spawn duplicate branches. Session
  // state (like splitOverride) — the branches themselves persist server-side, so a
  // reload naturally leaves them in place with the button gone (its items are now
  // real children).
  const [spunUp, setSpunUp] = useState(() => new Set());
  // Nodes whose long single-child runs below are folded into "+N turns" cards on
  // the canvas (see collapse.js). Session state: the node above the run → the ids
  // it covered when folded.
  const [collapsedIds, setCollapsedIds] = useState(() => new Map());
  const inputRef = useRef(null);
  const topbarRef = useRef(null); // measured so overlays can sit below a wrapped bar
  const replyRef = useRef(null); // inspector's composer, focused for a new conversation
  const inspectorRef = useRef(null);
  const currentRef = useRef(null); // the selected exchange in the thread
  const skipScrollRef = useRef(false); // "reply from here" keeps your place
  const rfRef = useRef(null); // ReactFlow instance, for imperative fitView
  const nextTemp = useRef(0);
  const toastSeq = useRef(0);
  // Live mirrors of selection + "am I mid-compose", read inside a turn's async
  // onNode (whose closure would otherwise see stale values) to decide whether
  // following a finished turn would steal selection from an active composer.
  const selectedIdRef = useRef(null);
  const composingRef = useRef(false);
  // Abort fns for in-flight turns, keyed by tempId, so we can stop them (kill the
  // server-side stream + CLI child) on reset instead of leaving them running.
  const aborters = useRef(new Map());

  // Draggable inspector width, remembered across reloads.
  const [inspectorWidth, setInspectorWidth] = useState(() => {
    try {
      const v = Number(localStorage.getItem("canopy.inspectorWidth"));
      if (v >= 300 && v <= 900) return v;
    } catch {}
    return 360;
  });
  const startResize = useCallback((e) => {
    e.preventDefault();
    let latest = inspectorWidth;
    const onMove = (ev) => {
      latest = Math.min(900, Math.max(300, window.innerWidth - ev.clientX));
      setInspectorWidth(latest);
    };
    const onUp = () => {
      document.removeEventListener("mousemove", onMove);
      document.removeEventListener("mouseup", onUp);
      try {
        localStorage.setItem("canopy.inspectorWidth", String(latest));
      } catch {}
    };
    document.addEventListener("mousemove", onMove);
    document.addEventListener("mouseup", onUp);
  }, [inspectorWidth]);

  const patchPending = useCallback((tempId, fn) => {
    setPendings((ps) => ps.map((p) => (p.tempId === tempId ? fn(p) : p)));
  }, []);

  // Tokens can arrive faster than the screen refreshes; committing each to state
  // on its own re-renders the whole app per token, which compounds badly in a long
  // conversation. Buffer incoming text per turn and flush at most once per frame,
  // coalescing a burst into a single render. (During streaming a turn only ever
  // grows one trailing text segment — no Q&A is inserted client-side — so merging
  // a run of tokens is identical to applying them one by one.)
  const tokenBuf = useRef(new Map()); // tempId -> unflushed text
  const flushRaf = useRef(0);
  const flushTokens = useCallback(() => {
    flushRaf.current = 0;
    const buf = tokenBuf.current;
    if (buf.size === 0) return;
    const batch = new Map(buf);
    buf.clear();
    setPendings((ps) =>
      ps.map((p) => {
        const t = batch.get(p.tempId);
        if (!t) return p;
        const segments = [...(p.segments || [])];
        const last = segments[segments.length - 1];
        if (last && last.type === "text") {
          segments[segments.length - 1] = { type: "text", text: last.text + t };
        } else {
          const trimmed = t.replace(/^\n+/, "");
          if (trimmed) segments.push({ type: "text", text: trimmed });
        }
        return { ...p, result: p.result + t, segments };
      })
    );
  }, []);
  const pushToken = useCallback(
    (tempId, t) => {
      const buf = tokenBuf.current;
      buf.set(tempId, (buf.get(tempId) || "") + t);
      if (!flushRaf.current) flushRaf.current = requestAnimationFrame(flushTokens);
    },
    [flushTokens]
  );

  // Paste a screenshot straight into a composer (Cmd/Ctrl+V). Returns a paste
  // handler bound to a draft's add-images fn; a paste that carries no image
  // falls through untouched so text paste still works.
  const pasteImages = useCallback(
    (addImages) => async (e) => {
      const imgs = await filesToImages(e.clipboardData?.files || []);
      if (!imgs.length) return;
      e.preventDefault();
      addImages(imgs);
    },
    []
  );

  // Drag a screenshot straight onto a composer. `dragZone` names the container
  // currently under a file drag so it can highlight; the drop handler is bound
  // to a draft's add-images fn, mirroring pasteImages.
  const [dragZone, setDragZone] = useState(null);
  const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes("Files");
  const dragOver = useCallback(
    (zone) => (e) => {
      if (!hasFiles(e)) return; // let non-file drags (text selection) through
      e.preventDefault();
      setDragZone(zone);
    },
    []
  );
  const dragLeave = useCallback((e) => {
    // ignore moves between children of the same container
    if (e.currentTarget.contains(e.relatedTarget)) return;
    setDragZone(null);
  }, []);
  const dropImages = useCallback(
    (addImages) => async (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      setDragZone(null);
      const imgs = await filesToImages(e.dataTransfer?.files || []);
      if (imgs.length) addImages(imgs);
    },
    []
  );

  // Where each composer's draft lives. The inspector reply follows the selected
  // node (or "__new__" while seeding a fresh conversation); the bottom composer
  // follows the node it would fork from (or "__root__" when nothing's selected).
  const replyKey = selectedId ?? (composingNew ? "__new__" : null);
  const promptKey = selectedId ?? "__root__";
  const reply = (replyKey && replyDrafts.get(replyKey)?.text) || "";
  const replyImages = (replyKey && replyDrafts.get(replyKey)?.images) || EMPTY_IMAGES;
  const prompt = promptDrafts.get(promptKey)?.text || "";
  const composerImages = promptDrafts.get(promptKey)?.images || EMPTY_IMAGES;

  // Merge a patch into one draft entry (or drop it entirely). `patch` is either
  // a partial { text?, images? } or a fn of the current entry.
  const patchDraft = useCallback((setMap, key, patch) => {
    if (!key) return;
    setMap((m) => {
      const cur = m.get(key) || { text: "", images: EMPTY_IMAGES };
      const nextEntry = typeof patch === "function" ? patch(cur) : { ...cur, ...patch };
      const next = new Map(m);
      next.set(key, nextEntry);
      return next;
    });
  }, []);
  const clearDraft = useCallback((setMap, key) => {
    if (!key) return;
    setMap((m) => {
      if (!m.has(key)) return m;
      const next = new Map(m);
      next.delete(key);
      return next;
    });
  }, []);

  const addImagesTo = (cur, imgs) => ({ ...cur, images: [...cur.images, ...imgs].slice(0, MAX_IMAGES) });
  const setReplyText = (text) => patchDraft(setReplyDrafts, replyKey, { text });
  // Fill the composer, then focus it with the caret at the end once the text renders.
  const pickQuickReply = (text) => {
    setReplyText(text);
    requestAnimationFrame(() => {
      const el = replyRef.current;
      el?.focus();
      el?.setSelectionRange(text.length, text.length);
    });
  };
  const addReplyImages = (imgs) => patchDraft(setReplyDrafts, replyKey, (d) => addImagesTo(d, imgs));
  const removeReplyImage = (imgId) =>
    patchDraft(setReplyDrafts, replyKey, (d) => ({ ...d, images: d.images.filter((im) => im.id !== imgId) }));
  const setPromptText = (text) => patchDraft(setPromptDrafts, promptKey, { text });
  const addComposerImages = (imgs) => patchDraft(setPromptDrafts, promptKey, (d) => addImagesTo(d, imgs));
  const removeComposerImage = (imgId) =>
    patchDraft(setPromptDrafts, promptKey, (d) => ({ ...d, images: d.images.filter((im) => im.id !== imgId) }));

  // Aim the composer at a node so the next prompt branches off it. Forking a
  // node that already has children splits the tree — the new branch is a sibling
  // of the existing one(s).
  const forkFrom = useCallback((id) => {
    setSelectedId(id);
    clearDraft(setPromptDrafts, id);
    inputRef.current?.focus();
  }, [clearDraft]);

  // The node's "spin up" button lives in the rfNodes memo, which renders before
  // spinUp is declared (it needs startTurn, defined further down). Reach it through
  // a ref so the memo depends on this stable wrapper, not the not-yet-initialized
  // spinUp itself. spinUpRef is pointed at the latest spinUp by an effect below.
  const spinUpRef = useRef(null);
  const handleSpinUp = useCallback((id) => spinUpRef.current?.(id), []);
  // Same ref indirection for merge (mergeBranches is defined below startTurn, past
  // the rfNodes memo that wires this button).
  const mergeRef = useRef(null);
  const handleMerge = useCallback((id) => mergeRef.current?.(id), []);
  // And for compact, which runs a turn and so is also defined below startTurn.
  const compactRef = useRef(null);
  const handleCompact = useCallback((id) => compactRef.current?.(id), []);

  // Replies that *propose* fanning work out into parallel branches ("I'll have
  // subagents dig into (1)… (2)… (3)…"). For each such node, the parsed items — one
  // per proposed track. The node offers a "spin up N branches" button that forks
  // each item into a real concurrent turn (see spinUp). Same final-block source as
  // findings; streaming turns are excluded (a half-streamed plan would flicker).
  const fanoutInfo = useMemo(() => {
    const m = new Map();
    for (const n of nodes) {
      if (n.kind === "summary" || n.streaming) continue;
      const items = fanoutItems(n.finalResult ?? n.result);
      if (items.length >= 2) m.set(n.id, { items });
    }
    return m;
  }, [nodes]);

  // Review replies broken out into findings: for each real node whose reply is a
  // findings list, the parsed items and whether it's currently shown as cards
  // (auto-detected, unless the user's split button overrode it). Pending/streaming
  // turns are excluded — a half-streamed list would flicker synthetic children.
  const findingInfo = useMemo(() => {
    const m = new Map();
    for (const n of nodes) {
      if (n.kind === "summary") continue;
      // A fan-out proposal wins the node — it gets the spin-up button, not passive
      // finding cards. Both detectors can see the same numbered+cited reply, so
      // without this a proposal would also sprout inert cards.
      if (fanoutInfo.has(n.id)) continue;
      // Split on the turn's final answer block only — a review's findings live
      // there, not in the earlier narration/scratchpad that `result` also joins in.
      const src = n.finalResult ?? n.result;
      const items = findingItems(src);
      if (items.length < 2) continue;
      const auto = looksLikeReview(src, items);
      const shown = splitOverride.has(n.id) ? splitOverride.get(n.id) : auto;
      m.set(n.id, { items, shown });
    }
    return m;
  }, [nodes, splitOverride, fanoutInfo]);

  // Split/merge a review node's findings by hand — the fallback when auto-detect
  // misses a review (or fires on a list you'd rather keep whole).
  const toggleSplit = useCallback(
    (id) => {
      const cur = findingInfo.get(id)?.shown ?? false;
      setSplitOverride((prev) => {
        const next = new Map(prev);
        next.set(id, !cur);
        return next;
      });
    },
    [findingInfo]
  );

  const refresh = useCallback(async () => {
    if (!workspace) return; // graph is per-repo; wait until this tab has one
    const g = await fetchGraph(workspace);
    setNodes(g.nodes);
    setArchivedList(g.archived || []);
  }, [workspace]);

  // Pin/unpin a conversation from its summary header. A pinned tree survives the
  // recency limit, so it stays on the canvas however old it gets. Persisted
  // server-side, so we refresh to pick up which trees are now drawn.
  const togglePin = useCallback(
    async (rootId, pinned) => {
      await setPin(rootId, pinned, workspace);
      await refresh();
    },
    [refresh, workspace]
  );

  // Walk parent links to the root of whatever conversation a node belongs to.
  const rootOf = useCallback(
    (nodeId) => {
      const byId = new Map(nodes.map((n) => [n.id, n]));
      let cur = byId.get(nodeId);
      // Climb to the real root — stop before the synthetic summary header so
      // per-conversation modes stay keyed by the actual root session id.
      while (cur && cur.parentId && byId.has(cur.parentId)) {
        if (byId.get(cur.parentId).kind === "summary") break;
        cur = byId.get(cur.parentId);
      }
      return cur ? cur.id : null;
    },
    [nodes]
  );

  // Archive/unarchive a conversation from its summary header (archive) or the
  // drawer (unarchive). Persisted server-side; refresh to pick up which trees are
  // now drawn and what's in the drawer. Archiving the selected tree deselects it
  // so the inspector doesn't dangle on a node that just left the canvas.
  const toggleArchive = useCallback(
    async (rootId, archived) => {
      await setArchive(rootId, archived, workspace);
      if (archived && rootOf(selectedId) === rootId) setSelectedId(null);
      await refresh();
    },
    [refresh, rootOf, selectedId, workspace]
  );

  // Archive every conversation in one go, for a clean slate. Non-destructive:
  // each stays on disk and moves to the drawer, so any can be brought back.
  // Sweeps up BOTH the trees on the canvas AND the ones that have merely aged out
  // past the recency limit (they sit un-archived in the drawer). Missing the
  // aged-out ones would let one pop back onto the canvas as soon as the recency
  // window shifts — e.g. when the next new conversation starts.
  const archiveAll = useCallback(async () => {
    const canvasRoots = nodes.filter((n) => n.kind === "summary" && n.rootId).map((n) => n.rootId);
    const agedOut = archivedList.filter((a) => !a.archived).map((a) => a.rootId);
    const rootIds = [...new Set([...canvasRoots, ...agedOut])];
    if (rootIds.length === 0) return;
    // One atomic request — archiving each in its own request races on the
    // server's shared archived-set file and loses most of them.
    await setArchiveMany(rootIds, true, workspace);
    setSelectedId(null);
    await refresh();
  }, [nodes, archivedList, refresh, workspace]);

  // Boot: learn the server default + recent repos, and — for a tab that opened
  // with no ?ws= — pin it to the default and write that into the URL so the tab
  // is self-describing (and a reload keeps the same repo).
  useEffect(() => {
    fetchConfig()
      .then((c) => {
        setRecent(c.recent || []);
        if (!getWorkspace() && c.defaultWorkspace) {
          const u = new URL(window.location.href);
          u.searchParams.set("ws", c.defaultWorkspace);
          window.history.replaceState({}, "", u);
          setWorkspace(c.defaultWorkspace);
        }
      })
      .catch(() => {});
  }, []);

  // Load the graph once this tab knows its repo (and whenever that changes).
  useEffect(() => {
    if (workspace) refresh().catch((e) => setError(e.message));
  }, [workspace, refresh]);

  // Switch this tab to another repo. A repo change is a clean slate — the whole
  // canvas, selection, and any in-flight turns belong to the old repo — so we
  // navigate (full reload) rather than hand-tearing-down state. Two repos at once
  // is just two tabs. Validates + records the repo before navigating.
  const switchWorkspace = useCallback(async (path) => {
    const trimmed = (path || "").trim();
    if (!trimmed) return;
    try {
      const { workspace: ws } = await openWorkspace(trimmed);
      const u = new URL(window.location.href);
      u.searchParams.set("ws", ws);
      window.location.assign(u); // reload into the new repo
    } catch (e) {
      setError(e.message);
    }
  }, []);

  // Name the browser tab after the workspace so multiple instances are
  // distinguishable at a glance.
  useEffect(() => {
    document.title = workspace ? `${workspace.split("/").pop()}` : "Canopy";
  }, [workspace]);

  // Picking a real node drops the "new conversation" state — that node's thread
  // takes over the inspector (including the node a seeded turn just created).
  // Drafts are keyed per target, so switching nodes preserves each one rather
  // than clearing it. A newly selected node has been seen, so it's no longer
  // "ready".
  useEffect(() => {
    if (selectedId) setComposingNew(false);
  }, [selectedId]);
  useEffect(() => {
    selectedIdRef.current = selectedId;
    if (!selectedId) return;
    setReadyIds((s) => {
      if (!s.has(selectedId)) return s;
      const n = new Set(s);
      n.delete(selectedId);
      return n;
    });
  }, [selectedId]);

  // Keep the "mid-compose" mirror current so a finishing turn can tell whether
  // following it would blow away a message you're actively writing.
  useEffect(() => {
    composingRef.current = composingNew || reply.trim() !== "" || prompt.trim() !== "";
  }, [composingNew, reply, prompt]);

  // Focus the inspector's composer when a new conversation opens, so you can type
  // straight into the chat window on the right.
  useEffect(() => {
    if (composingNew) replyRef.current?.focus();
  }, [composingNew]);

  // Also focus the reply box when you select a node, so you can type a reply
  // straight away — but not while it's streaming (the box is disabled then).
  useEffect(() => {
    if (selectedId && !selected?.streaming) replyRef.current?.focus();
  }, [selectedId]);

  // When you pick a node (e.g. click it on the canvas), scroll the inspector to
  // that node's exchange so the thread jumps to the item you selected instead of
  // leaving you wherever you'd scrolled to.
  // Skipped for "reply from here": you clicked at the bottom of the exchange, so
  // jumping to its top would lose your place.
  useEffect(() => {
    if (skipScrollRef.current) skipScrollRef.current = false;
    else currentRef.current?.scrollIntoView({ block: "start" });
    setInViewId(selectedId);
  }, [selectedId]);

  // As the thread scrolls, highlight the tree node whose exchange sits at the top
  // of the inspector — the inverse of click-to-scroll above. offsetTop is
  // relative to the positioned .inspector, so it lines up with its scrollTop.
  const onInspectorScroll = useCallback(() => {
    const el = inspectorRef.current;
    if (!el) return;
    const marker = el.scrollTop + 100; // a little below the top edge
    let active = null;
    for (const ex of el.querySelectorAll(".exchange")) {
      if (ex.offsetTop <= marker) active = ex.dataset.nodeId;
      else break;
    }
    setInViewId(active);
  }, []);

  // A turn finished in a tree you weren't watching: drop a dismissible toast that
  // jumps you there on click, and auto-clears after a while.
  const pushToast = useCallback((nodeId, label) => {
    const id = `toast-${toastSeq.current++}`;
    setToasts((t) => [...t, { id, nodeId, label }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 8000);
  }, []);
  const openToast = useCallback((t) => {
    setSelectedId(t.nodeId);
    setToasts((ts) => ts.filter((x) => x.id !== t.id));
  }, []);
  const dismissToast = useCallback((tid) => {
    setToasts((ts) => ts.filter((x) => x.id !== tid));
  }, []);
  // A turn you're not looking at is blocked on a permission prompt / question.
  const attention = pendings.flatMap((p) =>
    p.tempId === selectedId
      ? []
      : p.perms.filter((perm) => !dismissedPerms.has(perm.requestId)).map((perm) => ({ p, perm }))
  );

  // Answer a permission prompt (requestId is globally unique) and drop it from
  // whichever pending node raised it. An answered AskUserQuestion isn't a gate
  // that just disappears — record its picks as a segment at this point in the
  // turn so the resolved Q&A stays inline in the flow (the server persists the
  // same thing once the turn lands).
  const onAnswer = useCallback((requestId, behavior, updatedInput, message) => {
    answerPermission(requestId, behavior, updatedInput, message);
    setPendings((ps) =>
      ps.map((p) => {
        const answered = p.perms.find((q) => q.requestId === requestId);
        const perms = p.perms.filter((q) => q.requestId !== requestId);
        if (answered?.tool_name === "AskUserQuestion" && behavior === "allow") {
          const answers = updatedInput?.answers || {};
          const items = (answered.input?.questions || []).map((q) => ({
            header: q.header || "",
            question: q.question,
            answer: answers[q.question] || "",
          }));
          return { ...p, perms, segments: [...(p.segments || []), { type: "questions", items }] };
        }
        // A redirect shows inline too, so you can see where Claude heard it.
        if (answered && behavior === "deny" && message) {
          return { ...p, perms, segments: [...(p.segments || []), { type: "redirect", tool_name: answered.tool_name, text: message }] };
        }
        return { ...p, perms };
      })
    );
  }, []);

  // Persist React Flow's own dimension measurements. We only apply "dimensions"
  // changes (position/selection stay driven by our layout + `selected` field);
  // this is what keeps a rebuilt node carrying its width/height so it doesn't
  // flip to visibility:hidden mid-stream. Only re-render when a size truly
  // changed, so this never loops against the re-measure.
  const onNodesChange = useCallback((changes) => {
    setDims((prev) => {
      let next = null;
      for (const c of changes) {
        if (c.type !== "dimensions" || !c.dimensions) continue;
        const { width, height } = c.dimensions;
        const cur = prev.get(c.id);
        if (cur && cur.width === width && cur.height === height) continue;
        if (!next) next = new Map(prev);
        next.set(c.id, { width, height });
      }
      return next || prev;
    });
  }, []);

  // Merge every live pending turn into the set we lay out, so each streaming
  // branch appears immediately, in place, before its real session_id exists.
  const allNodes = useMemo(() => {
    // Re-hang finding replies under their finding card. Such a branch's real
    // (server) parent is the review node, but its prompt carries the finding it
    // forked off (FINDING_REPLY_RE); match that tag to the review's finding cards
    // and re-parent onto the right one, so the reply reads as that finding's
    // conversation instead of a sibling of the findings. Derived from persisted
    // data, so it holds across reloads with no separate bookkeeping.
    //
    // The tag stored whatever the finding's headline was AT REPLY TIME, and that
    // computation has since changed — a leading `file.ts:42` ref is now peeled
    // off into its own chip, so today's headline is the description while an older
    // reply's tag is the bare file ref. Key each card on BOTH its headline and its
    // file ref so either form resolves; without this those older replies match
    // nothing and scatter back onto the top-level review node. Set the file ref
    // first so a genuine headline always wins a collision.
    const cardByKey = new Map(); // reviewId -> (headline|fileRef -> finding card id)
    for (const [reviewId, info] of findingInfo) {
      if (!info.shown) continue;
      const m = new Map();
      info.items.forEach((it, i) => {
        const cardId = `finding-${reviewId}-${i}`;
        if (it.file) m.set(it.file, cardId);
        m.set(it.headline, cardId);
      });
      cardByKey.set(reviewId, m);
    }
    // A turn's transcript is on disk (and so in `nodes`) the moment it starts
    // streaming, under the session id its pending recorded via onSession. While the
    // pending is still live it IS the view of that turn — the streaming card with
    // the running token buffer — so drop the disk copy and, for a root turn, its
    // synthetic summary header. Without this the disk node lands as a second tree
    // beside the pending whenever a concurrent fetch pulls the graph mid-stream.
    const streamingSessionIds = new Set(pendings.map((p) => p.sessionId).filter(Boolean));
    const list = nodes
      .filter((n) => {
        if (streamingSessionIds.has(n.id)) return false;
        if (n.kind === "summary" && streamingSessionIds.has(n.rootId)) return false;
        return true;
      })
      .map((n) => {
        const m = n.parentId && cardByKey.get(n.parentId);
        if (!m) return n;
        const tag = n.prompt?.match(FINDING_REPLY_RE)?.[1]?.trim();
        const cardId = tag && m.get(tag);
        return cardId ? { ...n, parentId: cardId } : n;
      });
    for (const p of pendings) {
      // A fresh root (no parent) has no persisted session yet, so the server
      // hasn't built its summary header. Synthesize one now from the opening
      // prompt so the green root shows immediately; the server's real summary
      // replaces it once the session persists.
      let parentId = p.parentId;
      if (!parentId) {
        parentId = `summary-${p.tempId}`;
        list.push({
          id: parentId,
          parentId: null,
          kind: "summary",
          label: p.label,
          rootId: p.tempId,
          pinned: false,
          pending: true, // not persisted yet — no pinning
          prompt: "",
          result: "",
          order: Infinity,
        });
      }
      list.push({
        id: p.tempId,
        parentId,
        label: p.label,
        prompt: p.label,
        result: p.result,
        perms: p.perms,
        segments: p.segments,
        turnId: p.turnId,
        sessionId: p.sessionId,
        auto: p.auto,
        images: p.images,
        mode: p.mode,
        streaming: true,
        stopping: p.stopping,
        order: Infinity,
      });
    }
    // Hang one child node under each shown review node, one per finding, holding
    // that finding's explanation. Like the summary headers these aren't Claude
    // sessions of their own — until you reply to one, which forks the review into
    // a real conversation scoped to that finding (see sendReply).
    for (const [reviewId, info] of findingInfo) {
      if (!info.shown) continue;
      const parent = nodes.find((n) => n.id === reviewId);
      info.items.forEach((it, i) => {
        list.push({
          id: `finding-${reviewId}-${i}`,
          parentId: reviewId,
          kind: "finding",
          finding: it,
          reviewId,
          label: it.headline,
          prompt: "",
          result: it.body, // the explanation is this node's content
          order: (parent?.order ?? 0) + (i + 1) / 1000,
        });
      });
    }
    return list;
  }, [nodes, pendings, findingInfo]);

  // The per-node actions — split / spin-up / merge — computed once and consumed by
  // BOTH the canvas card and the inspector's conversation flow, so the same reply
  // offers the same affordances in both places (the flow is where you read the
  // reply; the card is the at-a-glance handle). Keyed by node id; also exposes the
  // merge helpers the gather edges need.
  const nodeActions = useMemo(() => {
    const isMerge = (n) => MERGE_TAG_RE.test(n.prompt || "");
    const byId = new Map(allNodes.map((n) => [n.id, n]));
    const hasChild = new Set(allNodes.map((n) => n.parentId).filter(Boolean));
    const realKids = new Map();
    for (const n of allNodes) {
      if (!n.parentId || n.kind === "summary" || n.kind === "finding") continue;
      if (!realKids.has(n.parentId)) realKids.set(n.parentId, []);
      realKids.get(n.parentId).push(n);
    }
    const branchesOf = (id) => (realKids.get(id) || []).filter((k) => !isMerge(k));
    // Follow a branch's single non-merge-child chain down to its current tip, so a
    // merge combines each branch's LATEST work rather than the branch node itself.
    // A branch that sub-forked (≥2 kids) or has no child yet is its own leaf.
    const leafOf = (node) => {
      let cur = node;
      for (;;) {
        const kids = branchesOf(cur.id);
        if (kids.length !== 1) return cur;
        cur = kids[0];
      }
    };
    // Recover the fan a merge gathered. Prefer the leaf ids recorded on the merge
    // at creation time (a fixed snapshot) — otherwise later-added children under a
    // branch parent get re-derived into the fan and grow stray gather edges. Fall
    // back to structural recovery only for legacy merges that carry no id list.
    const mergeFan = (mergeNode) => {
      const anchorLeaf = byId.get(mergeNode.parentId);
      if (!anchorLeaf) return null;
      const ids = mergeLeafIds(mergeNode.prompt);
      if (ids) {
        const leaves = ids.map((id) => byId.get(id)).filter(Boolean);
        if (leaves.length) return { fanRoot: null, anchorLeaf, leaves };
      }
      let cur = anchorLeaf;
      let fanRoot = null;
      while (cur?.parentId) {
        const parent = byId.get(cur.parentId);
        if (!parent) break;
        if (branchesOf(parent.id).length >= 2) {
          fanRoot = parent;
          break;
        }
        cur = parent;
      }
      if (!fanRoot) return null;
      return { fanRoot, anchorLeaf, leaves: branchesOf(fanRoot.id).map(leafOf) };
    };
    const map = new Map();
    for (const n of allNodes) {
      if (n.kind === "summary" || n.kind === "finding") continue;
      const branches = branchesOf(n.id);
      // The merge combines each branch's leaf (its latest work), so "already
      // merged" = one of those leaves has a merge child, and streaming is checked
      // on the leaves too.
      const leaves = branches.map(leafOf);
      map.set(n.id, {
        canSplit: findingInfo.has(n.id),
        split: findingInfo.get(n.id)?.shown ?? false,
        // A fan-out proposal — hidden once spun up this session, or once the node
        // already has children (so a reload doesn't re-offer and double-spawn).
        canSpinUp: fanoutInfo.has(n.id) && !spunUp.has(n.id) && !hasChild.has(n.id),
        spinCount: fanoutInfo.get(n.id)?.items.length ?? 0,
        // ≥2 real branches, every leaf finished, and not already merged. All
        // derived, so the button hides across reloads, and the instant the merge
        // turn starts streaming.
        canMerge:
          !n.streaming &&
          branches.length >= 2 &&
          leaves.every((b) => !b.streaming) &&
          !leaves.some((leaf) => (realKids.get(leaf.id) || []).some(isMerge)),
        mergeCount: branches.length,
        // Compact this branch. Offered on a leaf of a thread long enough that
        // folding it actually saves something (foldAbove returns null otherwise),
        // and never on a compact node — compacting a summary of a summary is
        // just noise. Leaves only, so the button sits where the work is.
        canCompact: !n.streaming && !n.kind && !branches.length && !!foldAbove(allNodes, n.id),
      });
    }
    return { map, isMerge, branchesOf, byId, leafOf, mergeFan };
  }, [allNodes, findingInfo, fanoutInfo, spunUp]);

  // What the canvas actually draws: allNodes with consolidated trees' long runs
  // folded away. Anything that needs to stay on screen — the selected / streaming
  // / ready / permission-waiting node, and both ends of a merge's gather edges —
  // is kept out of the fold.
  const view = useMemo(() => {
    const keep = new Set([selectedId, ...readyIds]);
    const { isMerge, mergeFan } = nodeActions;
    for (const n of allNodes) {
      if (n.streaming || n.perms?.length || findingInfo.get(n.id)?.shown) keep.add(n.id);
      if (!isMerge(n)) continue;
      keep.add(n.id);
      for (const leaf of mergeFan(n)?.leaves || []) keep.add(leaf.id);
    }
    return collapseChains(allNodes, collapsedIds, keep);
  }, [allNodes, collapsedIds, selectedId, readyIds, nodeActions, findingInfo]);

  // Fold/unfold the runs below one node (its card's button, or a folded card).
  // Folding snapshots the turns it covers right now, so later replies don't get
  // swallowed into the fold.
  const toggleFold = useCallback(
    (id) => {
      setCollapsedIds((prev) => {
        const next = new Map(prev);
        if (next.has(id)) next.delete(id);
        else if (view.anchors.has(id)) next.set(id, new Set(view.anchors.get(id).ids));
        return next;
      });
    },
    [view]
  );

  // The header's fold-everything toggle: if anything in the tree is folded,
  // unfold it all; otherwise fold from every top-level anchor.
  const treeFolded = useCallback(
    (rootId) => [...collapsedIds.keys()].some((id) => view.anchors.get(id)?.rootId === rootId),
    [collapsedIds, view]
  );
  const toggleTreeFold = useCallback(
    (rootId) => {
      const unfold = treeFolded(rootId);
      setCollapsedIds((prev) => {
        const next = new Map(prev);
        for (const [id, a] of view.anchors) {
          if (a.rootId !== rootId) continue;
          if (unfold) next.delete(id);
          else if (a.top) next.set(id, new Set(a.ids));
        }
        return next;
      });
    },
    [treeFolded, view]
  );

  // Persistent per-tree horizontal slots, so a tree keeps its x position across
  // renders and forking one tree never shifts another.
  const treeSlots = useRef(new Map());
  // Bumped by "tidy" to force a fresh re-pack of the slots (see onTidy).
  const [tidyNonce, setTidyNonce] = useState(0);

  // Positions only depend on the tree shape, so keep the (relatively expensive)
  // layout out of the render path that reacts to selection/highlight changes.
  const layout = useMemo(() => {
    const viewNodes = view.nodes;
    const pos = layoutTree(viewNodes, treeSlots.current, dims);
    // A merge forks from the middle branch (see mergeBranches), so the tree layout
    // drops it inline with the OTHER branches' children — same row as its cousins.
    // Push it (and any subtree it grew) a row below the whole fan it gathers from,
    // so it visibly sits under the convergence rather than beside it.
    const { isMerge, mergeFan } = nodeActions;
    const kids = new Map();
    for (const n of viewNodes) {
      if (!n.parentId) continue;
      if (!kids.has(n.parentId)) kids.set(n.parentId, []);
      kids.get(n.parentId).push(n.id);
    }
    const heightOf = (id) => dims.get(id)?.height || 100;
    for (const n of viewNodes) {
      if (!isMerge(n) || !n.parentId) continue;
      const fan = mergeFan(n);
      if (!fan) continue;
      // Lowest bottom across the fan's leaves — the deepest row it gathers from.
      let maxBottom = -Infinity;
      for (const leaf of fan.leaves) {
        if (leaf.id === n.id) continue;
        const p = pos.get(leaf.id);
        if (p) maxBottom = Math.max(maxBottom, p.y + heightOf(leaf.id));
      }
      const cur = pos.get(n.id);
      if (!cur || maxBottom === -Infinity) continue;
      const delta = maxBottom + 50 - cur.y; // 50 = V_GAP
      if (delta <= 0) continue;
      // Shift the merge and its whole subtree down by the same delta.
      const stack = [n.id];
      while (stack.length) {
        const id = stack.pop();
        const p = pos.get(id);
        if (p) pos.set(id, { ...p, y: p.y + delta });
        for (const c of kids.get(id) || []) stack.push(c);
      }
    }
    // Which nodes already have a child — the ⑂ button only makes sense there,
    // where it splits off a sibling branch. A leaf is continued via the composer.
    const hasChild = new Set(viewNodes.map((n) => n.parentId).filter(Boolean));
    return { pos, hasChild };
  }, [view, dims, tidyNonce, nodeActions]);

  // Tidy the forest: trees keep a slot assigned once and never re-packed, so a
  // tree that grows wider than its original slot ends up overlapping its
  // neighbour. Clearing the slot cache re-packs every tree left-to-right by its
  // current width on the next layout — no page refresh, so no conversations are
  // lost. Re-fit the camera afterwards since positions shift.
  const onTidy = useCallback(() => {
    treeSlots.current.clear();
    setTidyNonce((n) => n + 1);
    requestAnimationFrame(() => rfRef.current?.fitView({ duration: 300 }));
  }, []);

  const { rfNodes, rfEdges } = useMemo(() => {
    const { pos, hasChild } = layout;
    const { map: actions, isMerge, mergeFan } = nodeActions;
    const rfNodes = view.nodes.map((n) => {
      const acts = actions.get(n.id);
      return {
      id: n.id,
      type: "canopy",
      position: pos.get(n.id) || { x: 0, y: 0 },
      // Carry the last measured size so React Flow keeps this node "initialized"
      // (and visible) even though we hand it a brand-new object every render.
      ...(dims.get(n.id) || {}),
      data: {
        id: n.id,
        label: isMerge(n) ? mergePromptLabel(n.prompt || "") : n.label,
        result: n.result,
        streaming: !!n.streaming,
        stopping: !!n.stopping,
        kind: n.kind,
        // Summary headers carry their tree's root id + pin state, so the header
        // can toggle whether this conversation stays on the canvas.
        rootId: n.rootId,
        pinned: n.pinned,
        // A synthetic header for a still-streaming root can't be pinned yet.
        pending: n.pending,
        onTogglePin: togglePin,
        onToggleArchive: toggleArchive,
        // Consolidate: a node folds/unfolds the long runs below it, the header
        // does the whole tree, and a folded "+N turns" card unfolds its run.
        collapsed: n.kind === "summary" ? treeFolded(n.rootId) : collapsedIds.has(n.id),
        canCollapse:
          n.kind === "summary"
            ? [...view.anchors.values()].some((a) => a.rootId === n.rootId)
            : view.anchors.has(n.id),
        onToggleCollapse: n.kind === "summary" ? toggleTreeFold : toggleFold,
        count: n.count,
        anchorId: n.anchorId,
        // A finding card carries the finding it holds; selecting it opens the
        // finding in the inspector, where a reply forks the review to work on it.
        finding: n.finding,
        // The split / spin-up / merge affordances (shared with the inspector flow).
        canSplit: acts?.canSplit ?? false,
        split: acts?.split ?? false,
        onSplit: toggleSplit,
        canSpinUp: acts?.canSpinUp ?? false,
        spinCount: acts?.spinCount ?? 0,
        onSpinUp: handleSpinUp,
        canMerge: acts?.canMerge ?? false,
        mergeCount: acts?.mergeCount ?? 0,
        onMerge: handleMerge,
        // Compact: fold this branch's history away and replace it with a summary.
        canCompact: acts?.canCompact ?? false,
        onCompact: handleCompact,
        // Set on a compact node — the before/after token counts for its card.
        compact: n.compact,
        // This node is itself a merge — the convergence of a fan of branches.
        isMerge: isMerge(n),
        // Detect a pasted stack trace so the card can headline the error instead
        // of showing a meaningless truncation of the raw blob.
        errorPaste: n.kind !== "summary" && n.kind !== "finding" ? parseErrorPaste(n.prompt) : null,
        tokens: n.tokens,
        perms: n.perms || [],
        // Real node (a pending turn has no session yet) that already branched.
        canFork: !n.streaming && n.kind !== "summary" && n.kind !== "finding" && hasChild.has(n.id),
        // Highlighted as the thread scrolls past its exchange (but not summaries).
        highlighted: n.id === inViewId && n.kind !== "summary",
        // Finished while you were elsewhere — badge it so you can go when ready.
        ready: readyIds.has(n.id),
        onAnswer,
        onFork: forkFrom,
      },
      selected: n.id === selectedId,
    };
    });
    const rfEdges = view.nodes
      .filter((n) => n.parentId)
      .map((n) => ({
        id: `${n.parentId}->${n.id}`,
        source: n.parentId,
        target: n.id,
        animated: n.streaming,
        // A merge sits a row below the fan, so its tree edge (and the gather edges
        // below) span the intervening reply row. Draw it straight so it reads as a
        // branch converging into the merge, not a stepped line hugging a column
        // behind those nodes.
        ...(isMerge(n) ? { type: "straight" } : {}),
      }));
    // A merge forks from one branch's leaf (its normal tree edge); draw the extra
    // "gather" edges from the OTHER branches' leaves into it, so the fan visibly
    // converges. The merge sits below the branch leaf it forked from (see
    // mergeBranches — the middle one, for a centered gather).
    for (const n of view.nodes) {
      if (!isMerge(n) || !n.parentId) continue;
      const fan = mergeFan(n);
      if (!fan) continue;
      for (const leaf of fan.leaves) {
        if (leaf.id === fan.anchorLeaf.id) continue; // that pairing is the tree edge
        rfEdges.push({
          id: `gather-${leaf.id}->${n.id}`,
          source: leaf.id,
          target: n.id,
          type: "straight",
          className: "gatherEdge",
          animated: n.streaming,
        });
      }
    }
    return { rfNodes, rfEdges };
  }, [view, collapsedIds, toggleFold, treeFolded, toggleTreeFold, layout, nodeActions, selectedId, inViewId, onAnswer, forkFrom, toggleSplit, togglePin, toggleArchive, handleSpinUp, handleMerge, handleCompact, dims, readyIds]);

  // Camera: frame the canvas once, on the initial load, via ReactFlow's own
  // `fitView` prop — and then never move it automatically again. Every automatic
  // re-fit we tried caused a worse problem: fitting the whole forest on each turn
  // mis-framed it into a "collapsed to one node" view (fitView bails until every
  // node is measured), fitting just the current tree hid all the other trees, and
  // pinning a node let the layout slide out from under it. Leaving the viewport
  // alone is safe now that the layout is stable (see layout.js): each tree keeps a
  // fixed horizontal slot, so forking one never moves another. Pan and zoom with
  // the mouse or the Controls' fit button whenever you want to reframe.

  // Selection can point at a real node or a live pending turn, so the chat can
  // follow a branch the moment it's created.
  const selected = allNodes.find((n) => n.id === selectedId) || null;

  // Follow the stream: as tokens land on the selected node, keep the inspector
  // pinned to the bottom — but only if you're already near it, so scrolling up
  // to re-read something mid-stream doesn't get yanked back down.
  useEffect(() => {
    const el = inspectorRef.current;
    if (!el || !selected?.streaming) return;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 120;
    if (nearBottom) el.scrollTop = el.scrollHeight;
  }, [selected?.result, selected?.streaming]);

  // The full conversation leading to the selected node: root → … → selected,
  // one exchange (prompt + reply) per ancestor. This is what the inspector shows
  // so a branch reads as the whole thread, not just its last turn.
  const thread = useMemo(() => {
    if (!selected) return [];
    const byId = new Map(allNodes.map((n) => [n.id, n]));
    const chain = [];
    let cur = selected;
    while (cur && cur.kind !== "summary") {
      chain.unshift(cur);
      cur = cur.parentId ? byId.get(cur.parentId) : null;
    }
    return chain;
  }, [selected, allNodes]);

  // The conversation the composer currently targets, and its mode. With a node
  // selected we edit that tree's mode; otherwise we're setting up a new root. A
  // pending node has no session id yet, so we key off its parent.
  const targetRoot = selected
    ? rootOf(
        selected.kind === "finding"
          ? selected.reviewId
          : selected.streaming
            ? selected.parentId
            : selected.id
      )
    : null;
  const currentMode = targetRoot ? modes[targetRoot] ?? "default" : newRootMode;

  const setCurrentMode = useCallback(
    (value) => {
      if (targetRoot) setModes((m) => ({ ...m, [targetRoot]: value }));
      else setNewRootMode(value);
    },
    [targetRoot]
  );

  // Run a turn: seed (parentId null) or continue/fork from a node (parentId set).
  // Streamed, and many can run concurrently — each tracked by its own tempId.
  const startTurn = useCallback(
    (parentId, rawText, images = [], opts = {}) => {
      const text = (rawText || "").trim();
      if (!text) return;

      // Where this branch appears on the canvas — its fork parent by default, but
      // a finding reply pins it under the finding card while forking the review.
      const displayParentId = opts.displayParentId ?? parentId;

      // The turn runs under its conversation's mode: an existing tree's stored
      // mode, or the chosen mode for a brand-new root.
      const root = parentId ? rootOf(parentId) : null;
      const turnMode = root ? modes[root] ?? "default" : newRootMode;

      // Remember this turn's mode as the default for the next fresh conversation.
      setNewRootMode(turnMode);
      try {
        localStorage.setItem("canopy.newRootMode", turnMode);
      } catch {}

      const tempId = `pending-${nextTemp.current++}`;
      setError(null);
      setPendings((ps) => [
        ...ps,
        { tempId, parentId: displayParentId, label: text, result: "", perms: [], segments: [], turnId: null, auto: false, images, mode: turnMode },
      ]);
      // Follow the new branch in the chat as it streams — unless the caller opts
      // out (a fan-out spawns several at once and only selects the first, letting
      // the rest surface via the ready-badge/toast path as they land).
      if (opts.select !== false) setSelectedId(tempId);

      // The CLI emits its "compacting" status more than once per compaction; the
      // note below is a one-off, so only the first fires it.
      let saidCompacting = false;
      const abort = runTurn(
        { prompt: text, parentId, mode: turnMode, images, workspace },
        {
          onStart: (turnId) => patchPending(tempId, (p) => ({ ...p, turnId })),
          // The CLI's session id, handed over the instant the turn starts. Record
          // it so allNodes can suppress the half-written disk node a concurrent
          // /api/graph fetch reads back for this still-streaming turn — otherwise
          // it draws as a second tree beside this pending (same id, different from
          // tempId), which vanishes only when the pending clears in onNode.
          onSession: (sessionId) => patchPending(tempId, (p) => ({ ...p, sessionId })),
          // Buffered and flushed once per frame (see pushToken/flushTokens).
          onToken: (t) => pushToken(tempId, t),
          // /compact streams nothing for ~40s, so say what it's doing. Transient:
          // the real node that lands replaces this text with the summary.
          onStatus: (status) => {
            if (status !== "compacting" || saidCompacting) return;
            saidCompacting = true;
            pushToken(tempId, "Compacting…");
          },
          onPermission: (req) =>
            patchPending(tempId, (p) => ({ ...p, perms: [...p.perms, req] })),
          onNode: async (node) => {
            playDing(); // a reply just landed
            aborters.current.delete(tempId);
            tokenBuf.current.delete(tempId); // real node carries the full text
            // A finding reply re-hangs under its finding card via its prompt tag
            // (see allNodes), so nothing to record here.
            // A new root carries the mode chosen for it into the modes map.
            if (!parentId) setModes((m) => ({ ...m, [node.id]: newRootMode }));
            // Fetch the real graph WITHOUT committing yet, then swap the pending
            // for it in a single synchronous batch below. If we committed the
            // real node first (via refresh) and dropped the pending afterwards,
            // the two land in separate renders — and the frame between them holds
            // both the real tree and the still-present pending, drawing the tree
            // twice. A failed fetch must still drop the pending, or it lingers as
            // a second tree beside whatever the next refresh brings in.
            let g = null;
            try {
              g = await fetchGraph(workspace);
            } catch {}
            // Decide whether to follow this finished turn into the inspector. We
            // follow our own branch (the temp id we're still viewing) and an idle
            // inspector sitting on null or the fork parent — but NEVER yank
            // selection out from under an active composer, even if it's parked on
            // null while you seed a new conversation. Read the live refs, not the
            // closure, which captured stale values when this turn started.
            const cur = selectedIdRef.current;
            const followed =
              cur === tempId ||
              (!composingRef.current && (cur === null || cur === parentId));
            // Bring in the real node, hand selection from the temp id to it, and
            // drop the pending — all synchronous, so React batches them into one
            // render. The real tree replaces the pending in place; there's never
            // a frame with both, and the selected id is always valid. The temp id
            // is going away regardless, so always advance off it.
            if (g) {
              setNodes(g.nodes);
              setArchivedList(g.archived || []);
            }
            setSelectedId((c) => {
              if (c === tempId) return node.id;
              return followed ? node.id : c;
            });
            setPendings((ps) => ps.filter((p) => p.tempId !== tempId));
            // Didn't follow it → surface it passively so a reply landing in one
            // tree can't blow away a message you're writing in another.
            if (!followed) {
              setReadyIds((s) => new Set(s).add(node.id));
              pushToast(node.id, node.label || text);
            }
          },
          onError: (msg) => {
            aborters.current.delete(tempId);
            tokenBuf.current.delete(tempId);
            setError(msg);
            setPendings((ps) => ps.filter((p) => p.tempId !== tempId));
            // A failed/disconnected turn may still have persisted most of itself
            // to disk; pull the graph so it shows up instead of silently dropping.
            refresh().catch(() => {});
          },
        }
      );
      aborters.current.set(tempId, abort);
    },
    [modes, newRootMode, rootOf, patchPending, pushToken, pushToast, workspace, refresh]
  );

  // Spin a fan-out proposal into parallel branches: fork one real turn off the
  // proposing node per proposed track. Each fork inherits the whole thread (the
  // plan included) via --fork-session, so we just tell it to carry out its slice.
  // They stream concurrently as sibling trunks — DESIGN.md's "run parallel work".
  // Select the first so the inspector follows one; the rest land as ready badges.
  const spinUp = useCallback(
    (id) => {
      const info = fanoutInfo.get(id);
      if (!info) return;
      info.items.forEach((it, i) => {
        const slice = (it.body || "").trim() || it.headline;
        const branchPrompt = `Focus on just this part of your plan and carry it out now, then report back:\n\n${slice}`;
        startTurn(id, branchPrompt, [], { select: i === 0 });
      });
      setSpunUp((prev) => new Set(prev).add(id));
    },
    [fanoutInfo, startTurn]
  );
  // Keep the ref the rfNodes memo reaches through pointed at the current spinUp.
  useEffect(() => {
    spinUpRef.current = spinUp;
  }, [spinUp]);

  // Converge a node's fanned-out branches back into one. There's no primitive to
  // union several forked sessions, so the merge is a fresh synthesis turn: gather
  // each branch's final output as text and fork one turn that combines them. Fork
  // from the MIDDLE branch — that branch's own work is then in-session for free,
  // and the merge sits centered under the fan so the gather edges converge evenly.
  const mergeBranches = useCallback(
    (id) => {
      const { branchesOf, leafOf } = nodeActions;
      const branches = branchesOf(id);
      if (branches.length < 2) return;
      // Merge each branch's LEAF — the latest work down that branch — not the
      // branch node itself. The merge forks from the middle leaf so that thread is
      // in-session for free, and the merge sits centered under the fan.
      const leaves = branches.map(leafOf);
      if (leaves.some((l) => l.streaming)) return;
      const anchor = leaves[Math.floor(leaves.length / 2)];
      const digest = branches
        .map((b, i) => `— Branch ${i + 1} (${b.label}):\n${(leaves[i].finalResult ?? leaves[i].result ?? "").trim()}`)
        .join("\n\n");
      const prompt =
        `These parallel branches each carried out one part of the plan. ` +
        `Here's what each produced:\n\n${digest}\n\n` +
        `Combine them into a single coherent result.\n\n` +
        // Record the leaves gathered here so the fan is fixed to this snapshot.
        `(Canopy: merge ${leaves.map((l) => l.id).join(" ")})`;
      startTurn(anchor.id, prompt);
    },
    [nodeActions, startTurn]
  );
  useEffect(() => {
    mergeRef.current = mergeBranches;
  }, [mergeBranches]);

  // Compact a branch: fork a turn off `id` that runs the CLI's own /compact, so
  // everything above is replaced by a summary and the work carries on from there
  // with a near-empty context window. The turn streams no text — it lands as a
  // `kind: "compact"` node holding the summary (see server/index.mjs).
  //
  // Because Canopy forks every turn, this compacts THIS BRANCH only: siblings
  // hanging off an ancestor keep the full history. The matching fold then hides
  // the turns the summary now stands for, so the canvas says the same thing the
  // context window does.
  const compactBranch = useCallback(
    (id) => {
      // Fold straight away rather than on landing: the run is made of nodes that
      // already exist, and the canvas collapsing as the turn starts is the whole
      // point of the button. The anchor keeps the branch's first turn on screen.
      const fold = foldAbove(allNodes, id);
      if (fold) {
        setCollapsedIds((prev) => new Map(prev).set(fold.anchorId, new Set(fold.ids)));
      }
      startTurn(id, "/compact");
    },
    [allNodes, startTurn]
  );
  useEffect(() => {
    compactRef.current = compactBranch;
  }, [compactBranch]);

  // Bottom composer: seed a root (nothing selected) or continue the selected node.
  const submit = useCallback(
    (parentId) => {
      startTurn(parentId, prompt, composerImages);
      clearDraft(setPromptDrafts, promptKey);
    },
    [startTurn, prompt, composerImages, promptKey, clearDraft]
  );

  // Stop an in-flight turn. Once it has started streaming (has a server turnId),
  // ask the server to stop: it SIGTERMs the CLI child but keeps the stream open,
  // persists whatever streamed so far as the turn's node, and sends it back — so
  // onNode swaps the pending for the partial reply instead of it vanishing. (The
  // CLI writes a message to disk only once complete, so a reply killed mid-block
  // is nowhere on disk; keeping the streamed text is the only way not to lose it.)
  // Leave the pending in place; onNode/onError clears it when the server responds.
  //
  // Before the CLI has stamped a session id nothing has been generated (and the
  // server has nothing to persist), so just abort locally: drop the pending and
  // fall selection back to the fork parent (or deselect a seeded root).
  const stopTurn = useCallback((tempId, parentId, turnId, sessionId) => {
    if (turnId && sessionId) {
      // The server takes a moment to wind down the CLI child and send back the
      // partial reply, so flag the pending as stopping right away — the card and
      // composer show "stopping…" instead of leaving the turn looking live.
      patchPending(tempId, (p) => ({ ...p, stopping: true }));
      stopTurnApi(turnId).catch(() => {});
      return;
    }
    aborters.current.get(tempId)?.();
    aborters.current.delete(tempId);
    setSelectedId((cur) => (cur === tempId ? parentId : cur));
    setPendings((ps) => ps.filter((p) => p.tempId !== tempId));
  }, [patchPending]);

  // Switch a live turn to auto-approve so it stops prompting for permissions —
  // the escape hatch when you started a turn in manual mode by accident.
  // Enabling clears any prompts already showing (the server has just allowed
  // them); disabling — changed your mind — goes back to asking for what's left.
  const setAuto = useCallback(
    (tempId, turnId, enabled) => {
      if (!turnId) return;
      setTurnAuto(turnId, enabled);
      patchPending(tempId, (p) => (enabled ? { ...p, auto: true, perms: [] } : { ...p, auto: false }));
    },
    [patchPending]
  );

  // Inspector composer: continue the selected conversation from that node, or —
  // when the inspector is open for a new conversation — seed a fresh root.
  // Send `text` from the composer's context; returns false when there's nowhere to send.
  const sendText = useCallback((text, images) => {
    if (selected?.kind === "finding") {
      // The review session already holds the whole review (this finding included),
      // so forking it and naming the finding scopes the new branch to it. Put the
      // reference last so the node's label reads as what you actually typed.
      const scoped = `${text}\n\n(Re: your review finding — ${selected.finding.headline})`;
      startTurn(selected.reviewId, scoped, images, { displayParentId: selected.id });
    } else if (selectedId) startTurn(selectedId, text, images);
    else if (composingNew) startTurn(null, text, images);
    else return false;
    return true;
  }, [startTurn, selected, selectedId, composingNew]);

  const sendReply = useCallback(() => {
    if (sendText(reply, replyImages)) clearDraft(setReplyDrafts, replyKey);
  }, [sendText, reply, replyImages, replyKey, clearDraft]);

  const onReset = useCallback(async () => {
    // Stop every in-flight turn (closes its stream, kills the CLI child) before
    // clearing state, so nothing keeps running server-side after a reset.
    for (const abort of aborters.current.values()) abort();
    aborters.current.clear();
    await resetGraph(workspace);
    setSelectedId(null);
    setPendings([]);
    setModes({});
    setReplyDrafts(new Map());
    setPromptDrafts(new Map());
    setReadyIds(new Set());
    setToasts([]);
    await refresh();
  }, [refresh, workspace]);

  // Start a fresh conversation: open the inspector on the right in its empty
  // "new conversation" state (deselect any node so its composer seeds a NEW root
  // tree — multiple roots live side by side on the canvas). The focus effect
  // above puts the cursor in the inspector's composer.
  const newConversation = useCallback(() => {
    setSelectedId(null);
    setComposingNew(true);
    clearDraft(setPromptDrafts, "__root__");
    clearDraft(setReplyDrafts, "__new__");
  }, [clearDraft]);


  const empty = nodes.length === 0 && pendings.length === 0;
  // Anything left to archive — an on-canvas tree, or one merely aged out into the
  // drawer (already-archived drawer entries don't count).
  const canArchiveAll =
    nodes.some((n) => n.kind === "summary") || archivedList.some((a) => !a.archived);

  // The topbar wraps to more rows on a narrow screen, so its height isn't fixed.
  // Publish the live height as --topbar-h; the absolute overlays (inspector,
  // drawer) sit below it instead of a hardcoded 52px.
  useEffect(() => {
    const bar = topbarRef.current;
    if (!bar) return;
    const apply = () =>
      bar.parentElement?.style.setProperty("--topbar-h", `${bar.offsetHeight}px`);
    apply();
    const ro = new ResizeObserver(apply);
    ro.observe(bar);
    return () => ro.disconnect();
  }, []);

  return (
    <div className="app">
      <header className="topbar" ref={topbarRef}>
        <div className="brand">🌳 Canopy</div>
        <div className="hint">
          {empty ? "Seed a root to grow the tree" : "Select a node, then fork from it"}
        </div>
        {workspace && (
          <div className="workspace-switch" ref={switchRef}>
            <button
              className="workspace"
              title={`This tab runs in ${workspace} — click to switch repo`}
              onClick={() => setSwitching((s) => !s)}
            >
              📁 {workspace.split("/").pop()} ▾
            </button>
            {switching && (
              <WorkspacePicker
                current={workspace}
                recent={recent}
                onPick={switchWorkspace}
                onClose={() => setSwitching(false)}
              />
            )}
          </div>
        )}
        <button onClick={newConversation}>＋ new conversation</button>
        <button className="ghost" onClick={onTidy} disabled={empty} title="Re-pack the trees so they stop overlapping">
          🧹 tidy
        </button>
        <button className="ghost" onClick={archiveAll} disabled={!canArchiveAll} title="Archive every conversation — a clean slate you can restore from the drawer">
          📦 archive all
        </button>
        {archivedList.length > 0 && (
          <button
            className={`ghost${drawerOpen ? " on" : ""}`}
            onClick={() => setDrawerOpen((o) => !o)}
            title="Conversations you've taken off the canvas"
          >
            🗄 archived ({archivedList.length})
          </button>
        )}
        <button className="ghost" onClick={onReset} disabled={empty}>
          reset
        </button>
      </header>

      {drawerOpen && archivedList.length > 0 && (
        <div className="drawer">
          <div className="drawerHead">
            <span>Archived</span>
            <button className="drawerClose nodrag" title="Close" onClick={() => setDrawerOpen(false)}>
              ✕
            </button>
          </div>
          <div className="drawerList">
            {archivedList.map((a) => (
              <div key={a.rootId} className="drawerItem">
                <div className="drawerItemText">
                  {a.lastTs && (
                    <span className="drawerItemTime" title={new Date(a.lastTs).toLocaleString()}>
                      {relativeTime(a.lastTs)}
                    </span>
                  )}
                  <span className="drawerItemLabel" title={a.label}>
                    {a.label}
                  </span>
                </div>
                <button
                  className="drawerRestore"
                  title="Bring this conversation back onto the canvas"
                  onClick={() => (a.archived ? toggleArchive(a.rootId, false) : togglePin(a.rootId, true))}
                >
                  restore
                </button>
              </div>
            ))}
          </div>
        </div>
      )}

      <div className="canvas">
        <ReactFlow
          nodes={rfNodes}
          edges={rfEdges}
          nodeTypes={nodeTypes}
          onNodesChange={onNodesChange}
          onInit={(inst) => (rfRef.current = inst)}
          onNodeClick={(_, n) => {
            if (n.id.startsWith("chain-")) toggleFold(n.data.anchorId);
            else if (!n.id.startsWith("summary-")) setSelectedId(n.id);
          }}
          onPaneClick={() => {
            setSelectedId(null);
            setComposingNew(false);
          }}
          fitView
          defaultEdgeOptions={{ type: "smoothstep" }}
          minZoom={0.15}
          proOptions={{ hideAttribution: true }}
        >
          <Background gap={24} color="#CDC1FF" />
          <MiniMap
            pannable
            zoomable
            // Red: blocked on a permission prompt / question. Yellow: finished
            // while you were elsewhere.
            nodeColor={(n) =>
              n.data?.perms?.length ? "#D64545" : n.data?.ready ? "#E8B923" : "#6E9E5B"
            }
            maskColor="rgba(221,230,207,0.6)"
          />
          <Controls />
        </ReactFlow>
      </div>

      {/* Composer: seeds the root when empty / nothing selected, else forks. */}
      <div
        className={`composer${dragZone === "composer" ? " dragging" : ""}`}
        onDragOver={dragOver("composer")}
        onDragLeave={dragLeave}
        onDrop={dropImages(addComposerImages)}
      >
        {error && <div className="error">⚠ {error}</div>}
        <Thumbnails images={composerImages} onRemove={removeComposerImage} />
        <div className="composerRow">
          <span className="target">
            {empty
              ? "seed root"
              : selected
                ? `fork › ${selected.label}`
                : "seed a new root"}
          </span>
          <input
            ref={inputRef}
            value={prompt}
            onChange={(e) => setPromptText(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && submit(selected ? selected.id : null)}
            onPaste={pasteImages(addComposerImages)}
            placeholder={selected ? "Ask this branch something new…" : "Start a conversation…"}
            autoFocus
          />
          <AttachButton onAdd={addComposerImages} />
          <ModeSelect
            value={currentMode}
            onChange={setCurrentMode}
            title={
              targetRoot
                ? "Permission mode for this conversation"
                : "Permission mode for the new conversation"
            }
          />
          <button onClick={() => submit(selected ? selected.id : null)} disabled={!prompt.trim()}>
            {selected ? "fork" : "seed"}
          </button>
        </div>
      </div>

      {(selected || composingNew) && (
        <>
          {/* Full-height drag handle on the inspector's left edge. Lives outside
              the scrolling <aside> so it never scrolls out of reach. */}
          <div
            className="inspectorResizer"
            style={{ right: inspectorWidth }}
            onMouseDown={startResize}
            title="Drag to resize"
          >
            <div className="inspectorGrip" />
          </div>
          <aside
            ref={inspectorRef}
            className="inspector"
            style={{ width: inspectorWidth }}
            onScroll={onInspectorScroll}
          >
          <div className="inspectorHead">
            <div className="inspectorTitle">
              <span className="mono">
                {selected ? (selected.streaming ? "streaming…" : selected.kind === "finding" ? `finding ${selected.finding.n}` : selected.id.slice(0, 8)) : "new conversation"}
              </span>
              {selected && (
                <button
                  className="archiveBtn"
                  title="Archive — take this conversation off the canvas without deleting it"
                  onClick={() => toggleArchive(rootOf(selected.id), true)}
                >
                  🗄
                </button>
              )}
            </div>
            <button
              className="ghost"
              onClick={() => {
                setSelectedId(null);
                setComposingNew(false);
              }}
            >
              ✕
            </button>
          </div>
          <div className="thread">
            {thread.length === 0 && (
              <div className="muted" style={{ padding: "8px 4px" }}>
                Ask anything to start a new conversation.
              </div>
            )}
            {thread.map((n) =>
              n.kind === "compact" ? (
                // A compaction: everything above it in this branch was replaced
                // by this summary, which is what later turns here actually see.
                // Shown as its own block rather than a "/compact" prompt bubble.
                <div
                  key={n.id}
                  ref={n.id === selected.id ? currentRef : null}
                  data-node-id={n.id}
                  className={`exchange compacted${n.id === selected.id ? " current" : ""}`}
                >
                  <div className="compactTag">
                    ⌃ COMPACTED
                    {n.compact && (
                      <span className="compactTagTok">
                        {n.compact.preTokens.toLocaleString()} → {n.compact.postTokens.toLocaleString()} tokens
                      </span>
                    )}
                  </div>
                  <div className="msg assistant">
                    <Markdown>{n.result || ""}</Markdown>
                  </div>
                </div>
              ) : n.kind === "finding" ? (
                // A finding pulled out of the review — its explanation, not a
                // prompt/reply pair. Reply below to fork the review and work on it.
                <div
                  key={n.id}
                  ref={n.id === selected.id ? currentRef : null}
                  data-node-id={n.id}
                  className={`exchange finding${n.id === selected.id ? " current" : ""}`}
                >
                  <div className="findingTag">
                    ◆ FINDING {n.finding.n}
                    {n.finding.file && <FindingFileChip file={n.finding.file} />}
                  </div>
                  <div className="msg assistant">
                    <Markdown>{n.finding.body}</Markdown>
                  </div>
                </div>
              ) : (
              <div
                key={n.id}
                ref={n.id === selected.id ? currentRef : null}
                data-node-id={n.id}
                className={`exchange${n.id === selected.id ? " current" : ""}`}
              >
                <div className="msg user">
                  {MERGE_TAG_RE.test(n.prompt || "")
                    ? mergePromptLabel(n.prompt)
                    : n.prompt || <span className="muted">—</span>}
                </div>
                {n.images?.length > 0 && (
                  <div className="thumbs threadThumbs">
                    {n.images.map((img) => (
                      <div className="thumb" key={img.id} title={img.name}>
                        <img src={img.dataUrl} alt={img.name} />
                      </div>
                    ))}
                  </div>
                )}
                {(() => {
                  // Once a turn is flipped to "approve the rest", it's running in
                  // auto — reflect that on the badge instead of its starting mode.
                  const m = n.streaming ? MODES.find((mo) => mo.value === (n.auto ? "auto" : n.mode)) : null;
                  // While a stop is in flight the turn is winding down, not live —
                  // show "stopping…" in place of the blinking cursor.
                  const liveCursor = n.stopping ? (
                    <span className="stoppingNote">stopping…</span>
                  ) : (
                    <span className="cursor">▋</span>
                  );
                  return (
                    <div className={`assistantBlock${m ? " tagged" : ""}`}>
                      {m && (
                        <div className="modeTag" title={`Thinking in ${m.label} mode — ${m.desc}`}>
                          <span className="modeTagIco">{m.icon}</span>
                          <span className="modeTagName">{m.label}</span>
                        </div>
                      )}
                      {n.segments?.length ? (
                        <>
                          {n.segments.map((seg, i) =>
                            seg.type === "questions" ? (
                              <ResolvedQuestions key={i} questions={seg.items} />
                            ) : seg.type === "redirect" ? (
                              <ResolvedRedirect key={i} toolName={seg.tool_name} text={seg.text} />
                            ) : (
                              <div className="msg assistant" key={i}>
                                <Markdown>{seg.text}</Markdown>
                                {n.streaming && i === n.segments.length - 1 && liveCursor}
                              </div>
                            )
                          )}
                          {/* Answered a question and Claude hasn't resumed yet — show the
                              cursor below the Q&A so the turn still reads as in-progress. */}
                          {n.streaming && n.segments[n.segments.length - 1]?.type !== "text" && (
                            <div className="msg assistant">
                              {liveCursor}
                            </div>
                          )}
                        </>
                      ) : (
                        <div className="msg assistant">
                          {n.result ? (
                            <Markdown>{n.result}</Markdown>
                          ) : (
                            !n.streaming && <span className="muted">—</span>
                          )}
                          {n.streaming && liveCursor}
                        </div>
                      )}
                    </div>
                  );
                })()}
                {(n.perms || []).map((p) => (
                  <PermPrompt key={p.requestId} perm={p} onAnswer={onAnswer} />
                ))}
                {(() => {
                  // The same split / spin-up / merge actions the card offers, inline
                  // in the flow where you're actually reading the reply. Skipped
                  // while streaming — the reply, and what it affords, isn't settled.
                  const a = (!n.streaming && nodeActions.map.get(n.id)) || {};
                  // Jump the composer back to an earlier turn so the next reply
                  // branches from there, without hunting for its card.
                  const canReplyHere = n.id !== selected.id && !n.streaming;
                  if (!a.canSplit && !a.canSpinUp && !a.canMerge && !canReplyHere) return null;
                  return (
                    <div className="flowActions">
                      {a.canSpinUp && (
                        <button className="spinBtn" onClick={() => spinUp(n.id)}>
                          ⑂ spin up {a.spinCount} branches
                        </button>
                      )}
                      {a.canMerge && (
                        <button className="mergeBtn" onClick={() => mergeBranches(n.id)}>
                          ⤚ merge {a.mergeCount} branches
                        </button>
                      )}
                      {a.canSplit && (
                        <button className="splitBtn" onClick={() => toggleSplit(n.id)}>
                          {a.split ? "⤺ merge findings" : "⑃ split into findings"}
                        </button>
                      )}
                      {canReplyHere && (
                        <button
                          className="replyHereBtn"
                          onClick={() => {
                            skipScrollRef.current = true;
                            setSelectedId(n.id);
                          }}
                        >
                          ↩ reply from here
                        </button>
                      )}
                    </div>
                  );
                })()}
              </div>
              )
            )}
          </div>
          <div
            className={`resume${dragZone === "reply" ? " dragging" : ""}`}
            onDragOver={dragOver("reply")}
            onDragLeave={dragLeave}
            onDrop={dropImages(addReplyImages)}
          >
            <Thumbnails images={replyImages} onRemove={removeReplyImage} />
            <textarea
              ref={replyRef}
              value={reply}
              onChange={(e) => setReplyText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  sendReply();
                }
              }}
              onPaste={pasteImages(addReplyImages)}
              placeholder={
                !selected
                  ? "Ask anything to start a new conversation…"
                  : selected.streaming
                    ? selected.stopping
                      ? "Stopping…"
                      : "Streaming… reply once it finishes"
                    : selected.kind === "finding"
                      ? "Reply to fork the review and work on this finding…"
                      : "Reply to continue this conversation…"
              }
              rows={3}
              disabled={!!selected?.streaming}
            />
            <div className="resumeControls">
              {selected?.streaming ? (
                <>
                  {/* When the conversation is already in auto mode, everything is
                      approved without asking — the per-turn toggle doesn't apply,
                      so don't offer to "approve the rest". Once a stop is in flight
                      the turn is ending, so the permission toggle no longer applies. */}
                  {selected.stopping || selected.mode === "auto" ? null : selected.auto ? (
                    <button
                      className="ghost autoOn"
                      onClick={() => setAuto(selected.id, selected.turnId, false)}
                      disabled={!selected.turnId}
                      title="Changed your mind — go back to asking before the rest of this turn's permission requests"
                    >
                      ⚡ approving the rest — cancel
                    </button>
                  ) : (
                    <button
                      className="ghost"
                      onClick={() => setAuto(selected.id, selected.turnId, true)}
                      disabled={!selected.turnId}
                      title="Stop prompting — approve the rest of this turn's permission requests without asking"
                    >
                      ⚡ stop asking, approve the rest
                    </button>
                  )}
                  <div className="resumeActions stopGroup">
                    <QuickReplies onPick={pickQuickReply} />
                    <button
                      className="stopBtn"
                      onClick={() => stopTurn(selected.id, selected.parentId, selected.turnId, selected.sessionId)}
                      disabled={selected.stopping}
                    >
                      {selected.stopping ? "■ stopping…" : "■ stop"}
                    </button>
                  </div>
                </>
              ) : (
                <>
                  <ModeSelect
                    value={currentMode}
                    onChange={setCurrentMode}
                    title="Permission mode for this conversation"
                  />
                  <div className="resumeActions">
                    <QuickReplies onPick={pickQuickReply} onSend={(text) => sendText(text, [])} />
                    <AttachButton onAdd={addReplyImages} />
                    <button onClick={sendReply} disabled={!reply.trim()}>
                      Send
                    </button>
                  </div>
                </>
              )}
            </div>
          </div>
          </aside>
        </>
      )}

      {(toasts.length > 0 || attention.length > 0) && (
        <div className="toasts">
          {attention.map(({ p, perm }) => (
            <button key={perm.requestId} className="toast attention" onClick={() => setSelectedId(p.tempId)}>
              <span className="toastIco">✋</span>
              <span className="toastText">
                {perm.tool_name === "AskUserQuestion" ? "Question" : "Needs permission"} —{" "}
                <span className="toastLabel">{p.label}</span>
              </span>
              <span
                className="toastClose"
                role="button"
                title="Dismiss"
                onClick={(e) => {
                  e.stopPropagation();
                  setDismissedPerms((s) => new Set(s).add(perm.requestId));
                }}
              >
                ✕
              </span>
            </button>
          ))}
          {toasts.map((t) => (
            <button key={t.id} className="toast" onClick={() => openToast(t)}>
              <span className="toastIco">🌿</span>
              <span className="toastText">
                Reply ready — <span className="toastLabel">{t.label}</span>
              </span>
              <span
                className="toastClose"
                role="button"
                title="Dismiss"
                onClick={(e) => {
                  e.stopPropagation();
                  dismissToast(t.id);
                }}
              >
                ✕
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
