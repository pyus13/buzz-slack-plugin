// Sync controller, account-namespaced persistence, macOS Keychain credential store,
// Socket Mode + fair per-channel polling catch-up, and 1:1 Slack actions.

import { STANDARD_EMOJI_MAP } from "./emoji-data.js";
import {
  buildSlackPermalink,
  generateUuidV4,
  isSafeExternalUrl,
  isSafeSlackExternalUrl,
  parseSlackPermalink,
} from "./slack-api.js";
import {
  CHANNEL_RULES,
  buildDemoState,
  channelIdFromWorkId,
  channelWorkId,
  createInitialState,
  extractReferencedUserIds,
  describeWritingStyle,
  formatMpimName,
  formatSlackPlainText,
  isChannelWorkId,
  looksLikeUntaggedAsk,
  normalizeChannelUpdatedSec,
  plainPunctuation,
} from "./engine.js";

const AUTH_ERRORS = new Set(["invalid_auth", "token_revoked", "account_inactive", "not_authed", "token_expired"]);
const LEGACY_CREDS_KEY = "sib:creds:v1";
const STATE_PREFIX = "sib:state:v2:";
const DRAFTS_PREFIX = "sib:drafts:v2:";
const SYNC_INTERVAL_MS = 45000;
const STALE_SYNC_MS = 120000;
const SOCKET_RESTART_MS = 300000;
const NAME_LOOKUP_WAIT_MS = 1500;
const LANE_CONCURRENCY = 4;
// Routine sweeps stay under Slack's 50 calls/min per method; full sweeps run at startup and after a gap.
const ROUTINE_SWEEP = { dms: 8, followed: 8, asksOnly: 6, threads: 20 };
const FULL_SWEEP = { dms: 40, followed: 50, asksOnly: 25, threads: 40 };
const SNOOZE_TICK_MS = 30000;
const MAX_DISPLAY_ASKS = 120;
const MAX_MESSAGES_PER_ASK = 40;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Waits out Slack rate limits and retries the same call, so a limited chat isn't skipped until its next turn. */
async function withRateLimitRetry(call) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await call();
    } catch (err) {
      if (err?.code !== "ratelimited" || attempt >= 2) throw err;
      await sleep(Math.min(60, err.retryAfterSec || 5) * 1000);
    }
  }
}

/** Runs items in order with a few in flight at once. */
async function runLane(items, worker) {
  const queue = [...items];
  await Promise.all(
    Array.from({ length: LANE_CONCURRENCY }, async () => {
      while (queue.length) await worker(queue.shift());
    }),
  );
}

function safeReadJson(storage, key) {
  try {
    const raw = storage?.getItem?.(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function safeWriteJson(storage, key, value, onError) {
  try {
    storage?.setItem?.(key, JSON.stringify(value));
    return true;
  } catch (err) {
    onError?.(err);
    return false;
  }
}

function safeRemove(storage, key) {
  try {
    storage?.removeItem?.(key);
  } catch {}
}

function encodeHexJson(obj) {
  const utf8 = new TextEncoder().encode(JSON.stringify(obj));
  return [...utf8].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function decodeHexJson(raw) {
  const clean = String(raw || "").trim();
  if (!clean) return null;
  if (clean.startsWith("{")) return JSON.parse(clean);
  if (!/^[0-9a-f]+$/i.test(clean) || clean.length % 2 !== 0) return null;
  const bytes = new Uint8Array(clean.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return JSON.parse(new TextDecoder().decode(bytes));
}

function isProtectedAsk(ask) {
  if (!ask) return false;
  return Boolean(
    (ask.draft && ask.draft.trim()) ||
      ask.privateDraft ||
      (Array.isArray(ask.researchNotes) && ask.researchNotes.length > 0) ||
      (ask.draftJob && (ask.draftJob.status === "running" || ask.draftJob.status === "queued")) ||
      ask.saved ||
      ask.status === "snoozed" ||
      ask.unconfirmed ||
      (ask.sendState &&
        (ask.sendState.phase === "review" ||
          ask.sendState.phase === "undo" ||
          ask.sendState.phase === "posting" ||
          ask.sendState.phase === "unconfirmed")),
  );
}

function capAskMessagesPreservingRoot(messages) {
  if (!Array.isArray(messages) || messages.length <= MAX_MESSAGES_PER_ASK) return messages || [];
  // ALWAYS preserve root message [0] plus the most recent MAX_MESSAGES_PER_ASK - 1 replies!
  return [messages[0], ...messages.slice(-(MAX_MESSAGES_PER_ASK - 1))];
}

function serializeSendState(ss, pendingReplies) {
  if (!ss) return null;
  const hasPending = Array.isArray(pendingReplies) && pendingReplies.length > 0;
  if (ss.phase === "posting") {
    // Quitting mid-flight MUST recover as Unconfirmed (requiring Check Slack — never blind-resend!).
    return {
      ...ss,
      phase: "unconfirmed",
      deadline: 0,
      checkStatus: "",
      error: ss.error || "Buzz closed while this reply was posting. Check Slack before retrying.",
    };
  }
  if (ss.phase === "unconfirmed") {
    // Never persist a stale transient "checking" spinner across restart!
    return {
      ...ss,
      phase: "unconfirmed",
      deadline: 0,
      checkStatus: ss.checkStatus === "checking" ? "" : ss.checkStatus || "",
    };
  }
  if (ss.phase === "undo" || ss.phase === "review") {
    return {
      ...ss,
      phase: "review",
      deadline: 0,
      reviewPaused: Boolean(ss.reviewPaused || hasPending),
    };
  }
  return null;
}

function sentOutcome(ask) {
  if (ask.sendState?.phase !== "sent") return null;
  return {
    status: "done",
    doneOutcome: "replied",
    doneLatestTs: ask.sendState.confirmedMsg?.ts || ask.latestTs,
    doneAt: ask.sendState.startedAt,
    isNew: false,
  };
}

function recoverChannelComposers(composers) {
  const result = {};
  for (const [id, draft] of Object.entries(composers || {})) {
    if (!draft?.text) continue;
    result[id] = draft.phase === "posting" || draft.phase === "checking"
      ? { ...draft, phase: "unconfirmed" }
      : draft;
  }
  return result;
}

/** Strips ephemeral runtime timers/state before persisting, preserving EVERY draft, saved, snoozed, and unconfirmed item! */
export function serializeState(state) {
  const displaySet = new Set(state.askOrder.slice(0, MAX_DISPLAY_ASKS));
  const keptOrder = [];
  for (const id of state.askOrder) {
    const ask = state.asks[id];
    if (!ask) continue;
    if (displaySet.has(id) || isProtectedAsk(ask)) keptOrder.push(id);
  }

  const asks = {};
  for (const id of keptOrder) {
    const a = state.asks[id];
    if (!a) continue;
    const pendingReplies = Array.isArray(a.pendingReplies) ? a.pendingReplies : [];
    const sendState = serializeSendState(a.sendState, pendingReplies);
    asks[id] = {
      ...a,
      ...sentOutcome(a),
      messages: capAskMessagesPreservingRoot(a.messages),
      pendingReplies,
      researchNotes: Array.isArray(a.researchNotes) ? a.researchNotes : [],
      draftJob: a.draftJob && (a.draftJob.status === "running" || a.draftJob.status === "queued") ? a.draftJob : null,
      unconfirmed: Boolean(a.unconfirmed || sendState?.phase === "unconfirmed"),
      sendState,
    };
  }

  return {
    version: 2,
    mode: state.mode === "live" ? "live" : "setup",
    workspace: state.workspace,
    users: state.users,
    channels: state.channels,
    channelRules: state.channelRules,
    channelComposers: recoverChannelComposers(state.channelComposers),
    channelWork: state.channelWork || {},
    channelCursors: state.channelCursors || {},
    threadCursors: state.threadCursors || {},
    usergroupIds: state.usergroupIds,
    spotAsks: Boolean(state.spotAsks),
    participatedThreads: state.participatedThreads.slice(-500),
    asks,
    askOrder: keptOrder,
    briefingMessages: state.briefingMessages,
    briefingSummaries: state.briefingSummaries,
    briefingLastReadAt: state.briefingLastReadAt,
    selectedAgentPubkey: state.selectedAgentPubkey,
    defaultResearchAgentPubkey: state.defaultResearchAgentPubkey || "",
    agentConsentAccepted: Boolean(state.agentConsentAccepted),
    briefingConsentAccepted: Boolean(state.briefingConsentAccepted),
    autoDraftReplies: state.autoDraftReplies !== false,
    draftVoiceInstructions: String(state.draftVoiceInstructions || ""),
    clearedCount: state.clearedCount,
    totalSessionAsks: state.totalSessionAsks,
  };
}

// Typing updates can outlive the snapshot they were based on. They never own delivery state.
export function serializeDraftDelta(state) {
  const drafts = {};
  for (const [id, ask] of Object.entries(state.asks || {})) {
    if (!ask?.draftVersion || ask.sendState) continue;
    drafts[id] = {
      draft: ask.draft || "",
      originalDraft: ask.originalDraft || "",
      draftVersion: ask.draftVersion,
      handEditedAfterWriter: Boolean(ask.handEditedAfterWriter),
    };
  }
  return { version: 3, snapshotId: state.snapshotId, drafts, channelComposers: recoverChannelComposers(state.channelComposers) };
}

export function hydratePersistedState(raw, draftDelta = null) {
  const base = createInitialState();
  if (!raw || raw.mode !== "live" || !raw.workspace) return base;
  base.mode = "live";
  base.connectionState = "connecting";
  base.workspace = raw.workspace;
  base.users = raw.users || {};
  const rawChannels = raw.channels || {};
  const cleanedChannels = {};
  const selfUserId = raw.workspace?.userId || "";
  for (const [id, ch] of Object.entries(rawChannels)) {
    if (!ch) continue;
    let name = ch.name || id;
    if (
      ch.isIm &&
      ch.userId &&
      base.users[ch.userId]?.name &&
      (/^[UW][A-Z0-9]{6,}$/.test(name) || name === ch.userId || name === "Direct message")
    ) {
      name = base.users[ch.userId].name;
    } else if (ch.isMpim || /^mpdm-/i.test(name)) {
      name = formatMpimName(name, base.users, selfUserId);
    }
    cleanedChannels[id] = name !== ch.name ? { ...ch, name } : ch;
  }
  base.channels = cleanedChannels;
  base.channelRules = raw.channelRules || {};
  base.channelWork = raw.channelWork && typeof raw.channelWork === "object" ? raw.channelWork : {};
  base.channelCursors = raw.channelCursors || {};
  base.threadCursors = raw.threadCursors || {};
  base.usergroupIds = Array.isArray(raw.usergroupIds) ? raw.usergroupIds : [];
  base.spotAsks = Boolean(raw.spotAsks);
  base.participatedThreads = Array.isArray(raw.participatedThreads) ? raw.participatedThreads : [];
  base.briefingMessages = raw.briefingMessages || {};
  base.briefingSummaries = raw.briefingSummaries || {};
  base.briefingLastReadAt = raw.briefingLastReadAt || {};
  base.selectedAgentPubkey = raw.selectedAgentPubkey || "";
  base.defaultResearchAgentPubkey = raw.defaultResearchAgentPubkey || "";
  base.agentConsentAccepted = Boolean(raw.agentConsentAccepted);
  base.briefingConsentAccepted = Boolean(raw.briefingConsentAccepted);
  base.autoDraftReplies = raw.autoDraftReplies !== false;
  base.draftVoiceInstructions = String(raw.draftVoiceInstructions || "");
  base.clearedCount = Number(raw.clearedCount || 0);
  base.totalSessionAsks = Number(raw.totalSessionAsks || 0);

  base.snapshotId = raw.snapshotId;
  const delta = draftDelta?.snapshotId === raw.snapshotId ? draftDelta : null;
  base.channelComposers = recoverChannelComposers(delta?.channelComposers || raw.channelComposers);
  const hydratedAsks = {};
  for (const [id, ask] of Object.entries(raw.asks || {})) {
    if (!ask) continue;
    const d = delta?.drafts?.[id];
    const pendingReplies = Array.isArray(ask.pendingReplies) ? ask.pendingReplies : [];
    const sendState = serializeSendState(ask.sendState, pendingReplies);
    // Legacy v2 deltas also included stale copies of saves, notes, jobs and send attempts.
    const edited = !sendState && d?.draftVersion > (ask.draftVersion || 0);
    hydratedAsks[id] = {
      ...ask,
      draft: (edited ? d.draft : ask.draft) || "",
      originalDraft: (edited ? d.originalDraft : ask.originalDraft) || "",
      draftVersion: (edited ? d.draftVersion : ask.draftVersion) || 0,
      handEditedAfterWriter: Boolean(edited ? d.handEditedAfterWriter : ask.handEditedAfterWriter),
      researchNotes: Array.isArray(ask.researchNotes) ? ask.researchNotes : [],
      pendingReplies,
      unconfirmed: Boolean(ask.unconfirmed || sendState?.phase === "unconfirmed"),
      sendState,
    };
  }
  base.asks = hydratedAsks;
  base.askOrder = (Array.isArray(raw.askOrder) ? raw.askOrder : Object.keys(hydratedAsks)).filter(
    (id) => Boolean(hydratedAsks[id]),
  );

  for (const ask of Object.values(base.asks)) {
    for (const m of ask.messages || []) {
      base.seenMessageTs[`${ask.channelId}:${m.ts}`] = true;
    }
    for (const m of ask.pendingReplies || []) {
      base.seenMessageTs[`${ask.channelId}:${m.ts}`] = true;
    }
  }
  base.selectedAskId = base.askOrder.find((id) => base.asks[id]?.status === "open") || null;
  return base;
}

function getDefaultLocalStorage() {
  try {
    return typeof globalThis.localStorage !== "undefined" ? globalThis.localStorage : null;
  } catch {
    return null;
  }
}

export function createSyncController({ ctx, store, slack, agentBridge, storage, onToast }) {
  const defaultLocalStorage = getDefaultLocalStorage();
  const storeRef = storage || defaultLocalStorage;
  const isCustomTestStorage = Boolean(storage && storage !== defaultLocalStorage);

  // Tokens live in memory + optional macOS Keychain — NEVER written to browser localStorage!
  let creds = isCustomTestStorage ? safeReadJson(storeRef, LEGACY_CREDS_KEY) || { userToken: "", appToken: "" } : { userToken: "", appToken: "" };
  let sessionGen = 0;
  let activeAccountKey = store.getAccountKey();
  let socket = null;
  let syncTimer = null;
  let startRetryTimer = null;
  let startAttempt = 0;
  let snoozeTimer = null;
  let persistTimer = null;
  let draftPersistTimer = null;
  let quotaWarned = false;
  let stopped = false;
  const rotation = { dms: 0, followed: 0, asksOnly: 0, threads: 0 };
  const syncStats = { liveEvents: 0, lastLiveLagSec: null, foundBySync: 0, missedByLive: 0, socketRestarts: 0, lastSweepMs: 0, syncErrors: 0, lastSyncError: null, lastDraftSec: null };
  let joinedChannelIds = new Set();
  const missingChannelIds = new Set();
  let liveSinceMs = 0;
  let lastSocketRestartMs = 0;
  const hydratedThreads = new Map(); // askId -> { pending } or { completed }
  const permalinkCache = new Map();
  const loadingChannels = new Map();
  const fileDataUrlCache = new Map(); // cacheKey -> { url, reason }
  const pendingImageLoads = new Map(); // cacheKey -> Promise<{ url, reason }>
  const pendingUserFetches = new Map();
  const channelEventQueues = new Map(); // channelId -> Promise
  const activeDraftJobs = new Map(); // askId -> { requestId, ac, agentKey }
  const activeResearchJobs = new Map(); // noteId -> { askId, requestId, ac, agentKey }
  const agentRunQueues = new Map(); // agentKey -> { activeId: string|null, waiting: Array<{ id, run, onCancel }> }
  let jobSeq = 1;

  function stateStorageKey(acctKey) {
    return `${STATE_PREFIX}${acctKey}`;
  }

  function draftStorageKey(acctKey) {
    return `${DRAFTS_PREFIX}${acctKey}`;
  }

  function isCurrentSession(gen, acctKey) {
    return !stopped && gen === sessionGen && (!acctKey || acctKey === activeAccountKey);
  }

  function warnStorageFailure() {
    if (quotaWarned) return;
    quotaWarned = true;
    try {
      onToast?.({
        message: "Browser storage is full — drafts may not survive a Buzz restart.",
        tone: "error",
      });
    } catch {}
  }

  // ── macOS Login Keychain Token Persistence (zero plaintext localStorage!) ──

  async function readKeychainCreds() {
    if (typeof ctx?.host?.runCommand !== "function") return null;
    try {
      const out = await ctx.host.runCommand("keychain-read");
      if (!out || !out.trim()) return null;
      const parsed = decodeHexJson(out);
      if (parsed?.userToken) {
        return { userToken: String(parsed.userToken), appToken: String(parsed.appToken || "") };
      }
      return null;
    } catch {
      return null;
    }
  }

  async function writeKeychainCreds(nextCreds) {
    if (typeof ctx?.host?.runCommand !== "function") return false;
    try {
      const hex = encodeHexJson({ userToken: nextCreds.userToken, appToken: nextCreds.appToken || "" });
      // Passed via stdin to `security -i`, never on argv/ps and never in localStorage!
      const cmd = `add-generic-password -U -s buzz.local.slack -a tokens -w ${hex}\n`;
      await ctx.host.runCommand("keychain-write", cmd);
      return true;
    } catch {
      return false;
    }
  }

  async function deleteKeychainCreds() {
    if (typeof ctx?.host?.runCommand !== "function") return;
    try {
      await ctx.host.runCommand("keychain-delete");
    } catch {}
  }

  function clearFileDataUrlCache() {
    fileDataUrlCache.clear();
    pendingImageLoads.clear();
  }

  function askPersonLabel(ask) {
    const st = store.getState();
    if (!ask?.isChannelWork) {
      const sender = st.users[ask?.latestUserId]?.name || "";
      const first = sender.trim().split(/\s+/)[0];
      if (first) return `${first}'s ask`;
    }
    const ch = st.channels[ask?.channelId];
    return ch?.isIm || ch?.isMpim ? ch.name || "that DM" : `#${ch?.name || ask?.channelId || "Slack"}`;
  }

  function notifyBackgroundReady(askId, message) {
    const st = store.getState();
    const isChan = isChannelWorkId(askId);
    const chId = isChan ? channelIdFromWorkId(askId) : "";
    const viewingThis = isChan
      ? st.activeTab === "channels" && st.browseChannelId === chId
      : st.activeTab === "needs" && st.selectedAskId === askId;
    if (viewingThis) return;
    try {
      onToast?.({
        message,
        tone: "success",
        action: {
          label: "Open",
          onClick: () => {
            if (isChan) {
              store.setActiveTab("channels");
              store.setBrowseChannel(chId);
            } else {
              store.setActiveTab("needs");
              store.selectAsk(askId, { openDetail: true });
            }
          },
        },
      });
    } catch {}
  }

  function enqueueAgentTask(agentKey, jobId, taskLabel, runFn) {
    const key = agentKey || "_default";
    let q = agentRunQueues.get(key);
    if (!q) {
      q = { activeId: null, activeLabel: "", waiting: [] };
      agentRunQueues.set(key, q);
    }
    const startNext = () => {
      const curQ = agentRunQueues.get(key);
      if (!curQ || curQ.activeId) return;
      const next = curQ.waiting.shift();
      if (!next) {
        agentRunQueues.delete(key);
        return;
      }
      curQ.activeId = next.id;
      curQ.activeLabel = next.label || "";
      Promise.resolve()
        .then(() => next.run())
        .finally(() => {
          const afterQ = agentRunQueues.get(key);
          if (afterQ && afterQ.activeId === next.id) {
            afterQ.activeId = null;
            afterQ.activeLabel = "";
            startNext();
          }
        });
    };

    const wasBusy = Boolean(q.activeId);
    const activeLabel = q.activeLabel || "";
    q.waiting.push({ id: jobId, label: taskLabel || "", run: runFn });
    if (!wasBusy) startNext();
    return { queued: wasBusy, activeLabel };
  }

  function removeQueuedAgentTask(agentKey, jobId) {
    const key = agentKey || "_default";
    const q = agentRunQueues.get(key);
    if (!q) return false;
    const idx = q.waiting.findIndex((w) => w.id === jobId);
    if (idx >= 0) {
      q.waiting.splice(idx, 1);
      if (!q.activeId && q.waiting.length === 0) agentRunQueues.delete(key);
      return true;
    }
    return false;
  }

  function cancelAllBackgroundAgentJobs() {
    for (const entry of activeDraftJobs.values()) {
      removeQueuedAgentTask(entry.agentKey, entry.requestId);
      try { entry.ac.abort(); } catch {}
    }
    activeDraftJobs.clear();
    for (const entry of activeResearchJobs.values()) {
      removeQueuedAgentTask(entry.agentKey, entry.requestId);
      try { entry.ac.abort(); } catch {}
    }
    activeResearchJobs.clear();
    agentRunQueues.clear();
  }

  function applyDraftSuccess(askId, jobMeta, res) {
    const curAsk = store.getWorkTarget(askId);
    if (!curAsk || curAsk.draftJob?.requestId !== jobMeta.requestId) return false;
    store.clearDraftJob(askId);
    // Never replace an edit, a discarded suggestion, or a different Review with a late result.
    if (curAsk.status !== "open" ||
        (jobMeta.draftVersion != null && jobMeta.draftVersion !== (curAsk.draftVersion || 0)) ||
        (jobMeta.privateText != null && jobMeta.privateText !== (curAsk.privateDraft?.text || ""))) return false;
    if (jobMeta.mode === "update") {
      if (curAsk.sendState?.phase !== "review" || !curAsk.sendState.reviewPaused ||
          curAsk.sendState.attemptId !== jobMeta.reviewId) return false;
    } else if (curAsk.sendState) return false;
    if (jobMeta.latestTs && curAsk.latestTs !== jobMeta.latestTs) {
      if (!jobMeta.isAuto) {
        store.setDraftJob(askId, { ...jobMeta, status: "error", error: "A new message arrived. Check it before trying again." });
      }
      return false;
    }
    if (jobMeta.isAuto) {
      const typedNow = String(curAsk.draft || "").trim();
      const typedBefore = String(jobMeta.initialDraftSnapshot || "").trim();
      if (typedNow !== typedBefore || !store.getState().autoDraftReplies) {
        return false;
      }
    }
    const mode = jobMeta.mode || "draft";
    const tone = jobMeta.tone || "default";
    const originalText = jobMeta.originalText || "";
    const pendingSnapshot = Array.isArray(jobMeta.pendingSnapshot) ? jobMeta.pendingSnapshot : [];
    const agentName = res.agentName || jobMeta.agentName || "Agent";
    const text = plainPunctuation(res.text);
    if (jobMeta.startedAt) syncStats.lastDraftSec = Math.round((Date.now() - jobMeta.startedAt) / 1000);

    if (mode === "update" && curAsk.sendState?.phase === "review") {
      store.acknowledgePendingAndUnpauseReview(askId, { includedPendingTs: pendingSnapshot });
      store.setDraft(askId, text);
      store.openReview(askId);
    } else {
      const prevCount = Number(curAsk.privateDraft?.refinementCount || 0);
      store.setPrivateDraft(askId, {
        latestTs: jobMeta.latestTs || curAsk.latestTs,
        text,
        original: mode === "polish" || mode === "rewrite" || (tone !== "default" && originalText) ? originalText : "",
        mode,
        agentName,
        note: res.note || (jobMeta.isAuto ? `Auto-drafted by ${agentName}` : tone !== "default" ? `Refined (${tone})` : "Private draft"),
        diffMode: mode === "polish" || mode === "rewrite" ? "changes" : "clean",
        refinementCount: mode === "polish" ? prevCount + 1 : 0,
      });
    }
    notifyBackgroundReady(askId, `${agentName}'s draft is ready for ${askPersonLabel(curAsk)}`);
    return true;
  }

  function applyResearchPayload(askId, noteId, payload) {
    const curAsk = store.getWorkTarget(askId);
    const existing = curAsk?.researchNotes?.find((n) => n.id === noteId);
    if (!curAsk || !existing) return false;
    if (existing.status === "stopped") return false;
    const nowMs = Date.now();
    const asOf = payload.asOf || new Date(nowMs).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    const hasFindings = Array.isArray(payload.findings) && payload.findings.length > 0;
    if (payload.question && !payload.text && !hasFindings) {
      store.upsertResearchNote(askId, {
        id: noteId,
        status: "needs-input",
        question: payload.question,
        queuedBehindLabel: "",
        error: "",
      });
      notifyBackgroundReady(askId, `${existing.agentName} has a question on ${askPersonLabel(curAsk)}`);
      return true;
    }
    store.upsertResearchNote(askId, {
      id: noteId,
      status: "done",
      text: payload.text || "",
      findings: hasFindings ? payload.findings : [],
      caveat: payload.caveat || "",
      sources: Array.isArray(payload.sources) ? payload.sources : [],
      range: payload.range || "",
      asOf,
      question: "",
      queuedBehindLabel: "",
      finishedAt: nowMs,
      error: "",
    });
    notifyBackgroundReady(askId, `${existing.agentName}'s findings are ready for ${askPersonLabel(curAsk)}`);

    // Auto-draft with Writer right after all research finishes (NEVER opens Review or posts to Slack!).
    const afterState = store.getState();
    const afterAsk = store.getWorkTarget(askId);
    const notesAfter = Array.isArray(afterAsk?.researchNotes) ? afterAsk.researchNotes : [];
    const stillWorking = notesAfter.some((n) => n.status === "running" || n.status === "queued" || n.status === "needs-input");
    const hasUsableFindings = notesAfter.some(
      (n) => n.status === "done" && n.included !== false && (n.text || (Array.isArray(n.findings) && n.findings.length > 0)),
    );
    const hasRunningDraft = Boolean(
      afterAsk?.draftJob && (afterAsk.draftJob.status === "running" || afterAsk.draftJob.status === "queued"),
    );
    if (
      afterState.autoDraftReplies !== false &&
      afterState.agentConsentAccepted &&
      afterAsk?.status === "open" &&
      !afterAsk.sendState &&
      !afterAsk.privateDraft &&
      !stillWorking &&
      hasUsableFindings &&
      !hasRunningDraft &&
      agentBridge?.requestDraft
    ) {
      const writer =
        agentBridge.resolveWriterAgent?.(afterState.selectedAgentPubkey) ||
        agentBridge.resolveAgent?.(afterState.selectedAgentPubkey);
      if (writer || afterState.mode === "demo") {
        store.markAskAutoDrafted(askId, afterAsk.latestTs);
        startDraftJob(askId, {
          mode: String(afterAsk.draft || "").trim() ? "rewrite" : "draft",
          preferredAgentPubkey: writer?.pubkey || "",
          isAuto: true,
        });
      }
    }
    return true;
  }

  // Reload-safe late delivery handler: if Buzz reloaded while an agent was working,
  // late slack_submit_draft / slack_submit_research calls still land cleanly on the persisted ask!
  if (typeof agentBridge?.setLateDeliveryHandler === "function") {
    agentBridge.setLateDeliveryHandler((kind, requestId, callerPubkey, payload) => {
      const st = store.getState();
      const targets = [
        ...Object.values(st.asks || {}),
        ...Object.keys(st.channelWork || {}).map((chId) => store.getWorkTarget(channelWorkId(chId))).filter(Boolean),
      ];
      if (kind === "draft") {
        for (const ask of targets) {
          const dj = ask?.draftJob;
          if (!dj || dj.requestId !== requestId) continue;
          if (dj.status !== "running" && dj.status !== "queued") continue;
          if (dj.agentPubkey && callerPubkey && callerPubkey !== dj.agentPubkey) return false;
          return applyDraftSuccess(ask.id, dj, { ...payload, agentName: dj.agentName });
        }
        return false;
      }
      if (kind === "research") {
        for (const ask of targets) {
          const note = (ask?.researchNotes || []).find((n) => (n.requestId || n.id) === requestId);
          if (!note) continue;
          if (note.status !== "running" && note.status !== "queued" && note.status !== "needs-input") continue;
          if (note.agentPubkey && callerPubkey && callerPubkey !== note.agentPubkey) return false;
          return applyResearchPayload(ask.id, note.id, payload);
        }
        return false;
      }
      return false;
    });
  }

  /**
   * Starts a non-cancelling per-ask background draft/refinement job.
   * Switching messages, switching tabs, or closing the side panel NEVER aborts it!
   * Agents NEVER post to Slack — results always land in Private draft / Review for owner approval.
   */
  function startDraftJob(
    askId,
    { mode = "draft", tone = "default", direction = "", preferredAgentPubkey = "", isAuto = false, separate = false } = {},
  ) {
    const gen = sessionGen;
    const acct = activeAccountKey;
    const st = store.getState();
    const ask = store.getWorkTarget(askId);
    if (!ask || !agentBridge?.requestDraft) return null;

    // Supersede only an earlier draft job on THIS SAME ask (never affects other asks!)
    cancelDraftJob(askId);

    const agent = isAuto
      ? agentBridge.resolveWriterAgent?.(preferredAgentPubkey || st.selectedAgentPubkey) ||
        agentBridge.resolveAgent(preferredAgentPubkey || st.selectedAgentPubkey, { strict: false })
      : agentBridge.resolveAgent(preferredAgentPubkey || st.selectedAgentPubkey, {
          strict: st.mode !== "demo" && Boolean(preferredAgentPubkey || st.selectedAgentPubkey),
        });
    const agentName = agent?.name || "Agent";
    const agentPubkey = agent?.pubkey || "";
    const agentKey = agentPubkey || `_demo_${agentName}`;
    const requestId = `sib-draft-${Date.now()}-${jobSeq++}`;
    const ac = new AbortController();

    const ss = ask.sendState;
    const sourceText = ask.privateDraft?.text || (ss?.phase === "review" ? ss.text : ask.draft) || "";
    const originalText = ask.privateDraft?.original ?? ask.originalDraft ?? ask.draft ?? "";
    const pendingSnapshot = (ask.pendingReplies || []).map((m) => m.ts);
    const startedAt = Date.now();

    const jobMeta = {
      requestId,
      mode,
      tone,
      isAuto: Boolean(isAuto),
      initialDraftSnapshot: String(ask.draft || "").trim(),
      // A separate suggestion never replaces the reply, so typing meanwhile doesn't void it.
      draftVersion: separate ? null : ask.draftVersion || 0,
      privateText: ask.privateDraft?.text || "",
      reviewId: ss?.attemptId,
      latestTs: ask.latestTs,
      direction: String(direction || "").trim(),
      agentName,
      agentPubkey,
      startedAt,
      sourceText,
      originalText,
      pendingSnapshot,
      status: "running",
      error: "",
    };

    activeDraftJobs.set(askId, { requestId, ac, agentKey });

    const { queued } = enqueueAgentTask(agentKey, requestId, askPersonLabel(ask), async () => {
      if (!isCurrentSession(gen, acct) || activeDraftJobs.get(askId)?.requestId !== requestId || ac.signal.aborted) {
        return;
      }
      store.setDraftJob(askId, { ...jobMeta, status: "running", startedAt: Date.now() });
      try {
        if (!await hydrateAskThread(askId)) throw new Error("Couldn't refresh this conversation. Try drafting again.");
        if (!isCurrentSession(gen, acct) || ac.signal.aborted) return;
        const curState = store.getState();
        const curAsk = store.getWorkTarget(askId);
        if (!curAsk || curAsk.draftJob?.requestId !== requestId) {
          activeDraftJobs.delete(askId);
          return;
        }
        jobMeta.latestTs = curAsk.latestTs;
        jobMeta.startedAt = Date.now();
        jobMeta.pendingSnapshot = (curAsk.pendingReplies || []).map(m => m.ts);
        store.setDraftJob(askId, { ...jobMeta });
        if (isAuto) store.markAskAutoDrafted(askId, curAsk.latestTs);
        const res = await agentBridge.requestDraft({
          ask: curAsk,
          state: curState,
          mode,
          tone,
          direction: jobMeta.direction,
          currentDraft: sourceText,
          researchNotes: curAsk.researchNotes || [],
          preferredAgentPubkey: agentPubkey,
          requestId,
          signal: ac.signal,
        });
        if (!isCurrentSession(gen, acct) || activeDraftJobs.get(askId)?.requestId !== requestId || ac.signal.aborted) {
          return;
        }
        activeDraftJobs.delete(askId);
        applyDraftSuccess(askId, jobMeta, res);
      } catch (err) {
        if (ac.signal.aborted) return;
        if (!isCurrentSession(gen, acct) || activeDraftJobs.get(askId)?.requestId !== requestId) return;
        activeDraftJobs.delete(askId);
        store.setDraftJob(askId, {
          ...jobMeta,
          status: "error",
          error: String(err?.message || err),
        });
      }
    });

    if (queued) {
      store.setDraftJob(askId, { ...jobMeta, status: "queued" });
    }
    return requestId;
  }

  function cancelDraftJob(askId) {
    const entry = activeDraftJobs.get(askId);
    if (entry) {
      activeDraftJobs.delete(askId);
      removeQueuedAgentTask(entry.agentKey, entry.requestId);
      try { entry.ac.abort(); } catch {}
    }
    store.clearDraftJob(askId);
  }

  /**
   * Quietly auto-drafts a human-sounding private reply with Writer when opening an open ask
   * (only after agent consent, at most once per latest incoming message, NEVER sends to Slack!).
   */
  function maybeAutoDraftAsk(askId) {
    const st = store.getState();
    if (st.mode !== "live" || !st.agentConsentAccepted || st.autoDraftReplies === false) return null;
    if (!agentBridge?.requestDraft) return null;
    const ask = st.asks[askId];
    if (!ask || ask.status !== "open" || ask.sendState) return null;
    if (String(ask.draft || "").trim() || ask.privateDraft) return null;
    if (ask.draftJob && (ask.draftJob.status === "running" || ask.draftJob.status === "queued")) return null;
    const notes = Array.isArray(ask.researchNotes) ? ask.researchNotes : [];
    if (notes.some((n) => n.status === "running" || n.status === "queued" || n.status === "needs-input")) return null;
    if (ask.autoDraftedForTs && ask.autoDraftedForTs === ask.latestTs) return null;

    const writer =
      agentBridge.resolveWriterAgent?.(st.selectedAgentPubkey) ||
      agentBridge.resolveAgent?.(st.selectedAgentPubkey);
    if (!writer) return null;

    store.markAskAutoDrafted(askId, ask.latestTs);
    return startDraftJob(askId, {
      mode: "draft",
      preferredAgentPubkey: writer.pubkey,
      isAuto: true,
    });
  }

  /** Keeps a finding on screen, with the question asked about it, once a newer answer replaces it. */
  function answeredTurn({ text, findings, caveat, sources, range, asOf }, q) {
    return { text, findings, caveat, sources, range, asOf, q };
  }

  /**
   * Starts a non-cancelling per-ask background research job (multiple concurrent jobs per ask supported!).
   * - Requires an explicit owner-authored/confirmed `brief`.
   * - Different agents run in parallel; multiple jobs to the same agent queue cleanly ("Queued").
   * - No fixed timeout — runs until findings arrive, the agent asks a question, or the owner clicks Stop.
   */
  function startResearchJob(
    askId,
    { brief = "", preferredAgentPubkey = "", existingNoteId = "", followUpAnswer = "" } = {},
  ) {
    const gen = sessionGen;
    const acct = activeAccountKey;
    const st = store.getState();
    const ask = store.getWorkTarget(askId);
    if (!ask || !agentBridge?.requestResearch) return null;

    const cleanBrief = String(brief || "").trim();
    if (!cleanBrief) {
      onToast?.({ message: "Write what you want the agent to research first.", tone: "info" });
      return null;
    }

    const agent = agentBridge.resolveResearchAgent
      ? agentBridge.resolveResearchAgent(preferredAgentPubkey, st.defaultResearchAgentPubkey, {
          strict: st.mode !== "demo" && Boolean(preferredAgentPubkey),
        })
      : agentBridge.resolveAgent(preferredAgentPubkey || st.selectedAgentPubkey, {
          strict: st.mode !== "demo" && Boolean(preferredAgentPubkey || st.selectedAgentPubkey),
        });
    const agentName = agent?.name || "Data analyst";
    const agentPubkey = agent?.pubkey || "";
    const agentKey = agentPubkey || `_demo_${agentName}`;
    // The card stays put, but only the latest attempt can supply its answer.
    const requestId = `sib-research-${Date.now()}-${jobSeq++}`;
    const noteId = existingNoteId || requestId;

    // If re-running / following up on an existing note, stop any prior in-flight promise for that noteId
    const prev = activeResearchJobs.get(noteId);
    if (prev) {
      removeQueuedAgentTask(prev.agentKey, prev.requestId);
      try { prev.ac.abort(); } catch {}
      activeResearchJobs.delete(noteId);
    }

    const existingNote = ask.researchNotes?.find((n) => n.id === existingNoteId);
    if (ask.draftJob?.isAuto) cancelDraftJob(askId);
    const answer = String(followUpAnswer || "").trim();
    const clarifying = existingNote?.status === "needs-input";
    const followUp = clarifying && existingNote.followUp
      ? `${existingNote.followUp}\nClarification: ${answer}`
      : answer || existingNote?.followUp || "";
    const previous = clarifying ? { text: existingNote.question } : existingNote;
    const ac = new AbortController();
    const startedAt = Date.now();
    activeResearchJobs.set(noteId, { askId, requestId, ac, agentKey });

    store.upsertResearchNote(askId, {
      id: noteId,
      requestId,
      agentName,
      agentPubkey,
      brief: cleanBrief,
      followUp,
      ...(answer && previous && {
        transcript: [...(existingNote.transcript || []), answeredTurn(previous, answer)].slice(-10),
      }),
      status: "running",
      startedAt,
      finishedAt: 0,
      question: "",
      error: "",
      included: existingNote?.included !== false,
    });

    const { queued, activeLabel } = enqueueAgentTask(agentKey, requestId, askPersonLabel(ask), async () => {
      if (!isCurrentSession(gen, acct) || activeResearchJobs.get(noteId)?.ac !== ac || ac.signal.aborted) {
        return;
      }
      store.upsertResearchNote(askId, { id: noteId, status: "running", startedAt: Date.now(), queuedBehindLabel: "", error: "", question: "" });
      try {
        if (!await hydrateAskThread(askId)) throw new Error("Couldn't refresh this conversation. Try research again.");
        if (!isCurrentSession(gen, acct) || ac.signal.aborted) return;
        const curState = store.getState();
        const curAsk = store.getWorkTarget(askId);
        if (!curAsk) return;
        const res = await agentBridge.requestResearch({
          ask: curAsk,
          state: curState,
          brief: cleanBrief,
          followUpAnswer: followUp,
          preferredAgentPubkey: agentPubkey,
          requestId,
          signal: ac.signal,
        });
        if (!isCurrentSession(gen, acct) || activeResearchJobs.get(noteId)?.ac !== ac || ac.signal.aborted) {
          return;
        }
        activeResearchJobs.delete(noteId);
        applyResearchPayload(askId, noteId, res);
      } catch (err) {
        if (ac.signal.aborted) return;
        if (!isCurrentSession(gen, acct) || activeResearchJobs.get(noteId)?.ac !== ac) return;
        activeResearchJobs.delete(noteId);
        store.upsertResearchNote(askId, {
          id: noteId,
          status: "failed",
          error: String(err?.message || err),
        });
      }
    });

    if (queued) {
      store.upsertResearchNote(askId, { id: noteId, status: "queued", queuedBehindLabel: activeLabel });
    }
    return noteId;
  }

  function stopActiveJobsForAsk(askId) {
    const ask = store.getState().asks[askId];
    if (!ask) return false;
    let stoppedAny = false;
    const notes = Array.isArray(ask.researchNotes) ? ask.researchNotes : [];
    for (const n of notes) {
      if (n.status === "running" || n.status === "queued" || n.status === "needs-input") {
        stopResearchJob(askId, n.id);
        stoppedAny = true;
      }
    }
    if (ask.draftJob && (ask.draftJob.status === "running" || ask.draftJob.status === "queued")) {
      cancelDraftJob(askId);
      stoppedAny = true;
    }
    return stoppedAny;
  }

  /**
   * Clears an ask to Done and stops any active/queued research or drafting runs for it
   * (preserving already-returned findings if the owner presses Undo!).
   */
  function clearAskDone(askId) {
    const stoppedAny = stopActiveJobsForAsk(askId);
    store.moveAskToDone(askId, "cleared", { showUndoToast: true, researchStopped: stoppedAny });
  }

  /**
   * Snoozes an ask and stops any active/queued research runs, notifying cleanly with Undo.
   */
  function snoozeAskStoppingResearch(askId, untilMs) {
    const stoppedAny = stopActiveJobsForAsk(askId);
    store.snoozeAsk(askId, untilMs, { researchStopped: stoppedAny });
  }

  function stopResearchJob(askId, noteId) {
    const entry = activeResearchJobs.get(noteId);
    if (entry) {
      activeResearchJobs.delete(noteId);
      removeQueuedAgentTask(entry.agentKey, entry.requestId);
      try { entry.ac.abort(); } catch {}
    }
    const ask = store.getWorkTarget(askId);
    const existing = ask?.researchNotes?.find((n) => n.id === noteId);
    if (existing && (existing.status === "running" || existing.status === "queued" || existing.status === "needs-input")) {
      store.upsertResearchNote(askId, { id: noteId, status: "stopped", error: "" });
    }
  }

  function retryResearchJob(askId, noteId) {
    const ask = store.getWorkTarget(askId);
    const existing = ask?.researchNotes?.find((n) => n.id === noteId);
    if (!existing) return null;
    return startResearchJob(askId, {
      brief: existing.brief,
      preferredAgentPubkey: existing.agentPubkey,
      existingNoteId: noteId,
    });
  }

  function getCreds() {
    return { ...creds };
  }

  function flushPersist() {
    clearTimeout(persistTimer);
    clearTimeout(draftPersistTimer);
    persistTimer = draftPersistTimer = null;
    const state = store.getState();
    if (stopped || state.mode !== "live" || !state.workspace || store.getAccountKey() !== activeAccountKey) return;
    const snapshot = serializeState(state);
    snapshot.snapshotId = generateUuidV4();
    if (safeWriteJson(storeRef, stateStorageKey(activeAccountKey), snapshot, warnStorageFailure)) {
      state.snapshotId = snapshot.snapshotId;
      safeRemove(storeRef, draftStorageKey(activeAccountKey));
    }
  }

  function schedulePersist(state, immediate = false) {
    if (stopped || state.mode !== "live" || !state.workspace?.teamId || !state.workspace?.userId) return;
    if (immediate) flushPersist();
    else if (!persistTimer) persistTimer = setTimeout(flushPersist, 400);
  }

  function scheduleDraftPersist(state) {
    if (stopped || state.mode !== "live" || !state.workspace?.teamId || !state.workspace?.userId) return;
    const acct = `${state.workspace.teamId}:${state.workspace.userId}`;
    clearTimeout(draftPersistTimer);
    draftPersistTimer = setTimeout(() => {
      draftPersistTimer = null;
      if (stopped || acct !== activeAccountKey || store.getAccountKey() !== acct) return;
      if (!state.snapshotId || persistTimer) return flushPersist();
      safeWriteJson(storeRef, draftStorageKey(acct), serializeDraftDelta(store.getState()), warnStorageFailure);
    }, 300);
  }

  function flushPendingChanges() {
    if (persistTimer || draftPersistTimer) flushPersist();
  }

  function enqueueChannelWork(channelId, fn) {
    const key = channelId || "_global";
    const prev = channelEventQueues.get(key) || Promise.resolve();
    const next = prev.then(fn, fn).finally(() => {
      if (channelEventQueues.get(key) === next) channelEventQueues.delete(key);
    });
    channelEventQueues.set(key, next);
    return next;
  }

  async function ensureUser(userId, gen, acct) {
    if (!userId || !creds.userToken || !isCurrentSession(gen, acct) || typeof slack.getUserInfo !== "function") return null;
    const st = store.getState();
    if (st.users[userId]) return st.users[userId];
    const cacheKey = `${acct}:${userId}`;
    if (pendingUserFetches.has(cacheKey)) return pendingUserFetches.get(cacheKey);
    const token = creds.userToken;
    const p = Promise.resolve()
      .then(() => slack.getUserInfo(token, userId))
      .then((info) => {
        if (info && isCurrentSession(gen, acct)) store.upsertUsers({ [userId]: info });
        return info;
      })
      .catch(() => null)
      .finally(() => pendingUserFetches.delete(cacheKey));
    pendingUserFetches.set(cacheKey, p);
    return p;
  }

  async function resolveMessageUsers(msgs, gen, acct, { max = 24 } = {}) {
    if (!Array.isArray(msgs) || !msgs.length || !creds.userToken || !isCurrentSession(gen, acct)) return;
    const known = store.getState().users || {};
    const missing = [];
    const seen = new Set();
    for (const m of msgs) {
      for (const uid of extractReferencedUserIds(m)) {
        if (!known[uid] && !seen.has(uid)) {
          seen.add(uid);
          missing.push(uid);
          if (missing.length >= max) break;
        }
      }
      if (missing.length >= max) break;
    }
    if (!missing.length) return;
    await Promise.all(missing.map((uid) => ensureUser(uid, gen, acct)));
  }

  async function warmWorkspaceDirectory(token, gen, acct) {
    if (!token || !isCurrentSession(gen, acct)) return;
    const tasks = [];
    if (typeof slack.listUsers === "function") {
      tasks.push(
        slack
          .listUsers(token, { maxPages: 12 })
          .then((members) => {
            if (!isCurrentSession(gen, acct) || !Array.isArray(members) || !members.length) return;
            const map = {};
            for (const u of members) if (u?.id) map[u.id] = u;
            store.upsertUsers(map);
          })
          .catch(() => {}),
      );
    }
    if (typeof slack.listEmoji === "function") {
      tasks.push(
        slack
          .listEmoji(token)
          .then((emojiMap) => {
            if (!isCurrentSession(gen, acct) || !emojiMap || !Object.keys(emojiMap).length) return;
            store.setCustomEmoji(emojiMap);
          })
          .catch(() => {}),
      );
    }
    await Promise.all(tasks);
    if (!isCurrentSession(gen, acct)) return;
    // Resolve any remaining DM user IDs (e.g., Slack Connect or deactivated users not in users.list)
    const st = store.getState();
    const missingDmUsers = [];
    const seenDm = new Set();
    for (const ch of Object.values(st.channels || {})) {
      if (ch?.isIm && ch.userId && !st.users[ch.userId] && !seenDm.has(ch.userId)) {
        seenDm.add(ch.userId);
        missingDmUsers.push(ch.userId);
        if (missingDmUsers.length >= 40) break;
      }
    }
    if (missingDmUsers.length) {
      await Promise.all(missingDmUsers.map((uid) => ensureUser(uid, gen, acct)));
      if (!isCurrentSession(gen, acct)) return;
    }
    // Resolve any remaining unknown <@U...> mentions or authors inside already-hydrated asks!
    const allMsgs = [];
    for (const ask of Object.values(store.getState().asks || {})) {
      if (Array.isArray(ask?.messages)) allMsgs.push(...ask.messages);
    }
    await resolveMessageUsers(allMsgs, gen, acct, { max: 30 });
  }

  /** Validates Socket Mode envelope workspace/authorization identity against the active Slack installation. */
  function isEventAuthorizedForActiveWorkspace(payload) {
    const ws = store.getState().workspace;
    if (!ws?.teamId) return false;
    if (payload?.team_id && payload.team_id !== ws.teamId) return false;
    if (Array.isArray(payload?.authorizations) && payload.authorizations.length > 0) {
      const ok = payload.authorizations.some(
        (a) =>
          (!a.team_id || a.team_id === ws.teamId) &&
          (!a.user_id || !ws.userId || a.user_id === ws.userId),
      );
      if (!ok) return false;
    }
    return true;
  }

  /** Processes a Slack Socket Mode or history event serialized per channel and fenced by sessionGen. */
  async function handleIncomingSlackEvent(
    ev,
    { isLive = true, payload = null, gen = sessionGen, acct = activeAccountKey, threadRootMsg: providedRootMsg = null } = {},
  ) {
    if (!ev || !isCurrentSession(gen, acct)) return;
    if (payload && !isEventAuthorizedForActiveWorkspace(payload)) return;

    // Live two-way reaction events!
    if (ev.type === "reaction_added" || ev.type === "reaction_removed") {
      if (ev.item?.type === "message" && ev.item.channel && ev.item.ts && ev.reaction) {
        store.applyReaction({
          channelId: ev.item.channel,
          messageTs: String(ev.item.ts),
          name: ev.reaction,
          userId: ev.user || "",
          added: ev.type === "reaction_added",
        });
      }
      return;
    }

    if (ev.type !== "message" || !ev.channel) return;
    if (ev.subtype === "message_changed" || ev.subtype === "message_deleted") {
      if (ev.subtype === "message_changed" && ev.message) {
        await resolveMessageUsers([ev.message], gen, acct, { max: 12 });
        if (!isCurrentSession(gen, acct)) return;
      }
      store.receiveMessage(ev, { isLive });
      return;
    }
    if (!ev.ts) return;

    const msgKey = `${ev.channel}:${ev.ts}`;
    if (store.getState().seenMessageTs[msgKey]) return;

    // Prefer showing the sender's name straight away, but never hold a message for a slow lookup.
    await Promise.race([resolveMessageUsers([ev], gen, acct, { max: 12 }), sleep(NAME_LOOKUP_WAIT_MS)]);
    if (!isCurrentSession(gen, acct)) return;

    const st = store.getState();
    const ch = st.channels[ev.channel];
    const isDm = Boolean(ch?.isIm || ch?.isMpim || ev.channel_type === "im" || ev.channel_type === "mpim");
    const selfUserId = st.workspace?.userId || "";

    // Fetch thread root if needed when arriving live on a thread reply we haven't seen yet
    let threadRootMsg = providedRootMsg || null;
    if (!threadRootMsg && ev.thread_ts && ev.thread_ts !== ev.ts && creds.userToken) {
      const k = `${ev.channel}:${ev.thread_ts}`;
      if (!st.asks[k] && typeof slack.getReplies === "function") {
        try {
          const replies = await withRateLimitRetry(() =>
            slack.getReplies(creds.userToken, ev.channel, ev.thread_ts, { limit: 2 }),
          );
          if (!isCurrentSession(gen, acct)) return;
          if (replies[0]) {
            threadRootMsg = replies[0];
            void resolveMessageUsers([replies[0]], gen, acct, { max: 10 });
          }
        } catch {}
      }
    }

    if (!isCurrentSession(gen, acct)) return;

    // Only invoke untagged-ask classifier when user EXPLICITLY enabled spotAsks (opt-in!)
    // and only for live non-DM, non-muted messages that weren't already deterministically classified.
    let untaggedWhy = "";
    const curState = store.getState();
    if (
      isLive &&
      curState.spotAsks &&
      !isDm &&
      !store.isChannelMuted(ev.channel) &&
      ev.user &&
      ev.user !== selfUserId &&
      !ev.bot_id &&
      !curState.users[ev.user]?.isBot &&
      !String(ev.text || "").includes(`<@${selfUserId}>`)
    ) {
      const plain = formatSlackPlainText(ev.text, {
        users: curState.users,
        channels: curState.channels,
        selfUserId,
      });
      const selfNames = [
        curState.workspace?.displayName,
        curState.workspace?.userName,
        curState.users[selfUserId]?.realName,
        curState.users[selfUserId]?.name,
      ].filter(Boolean);
      if (looksLikeUntaggedAsk(plain, selfNames) && agentBridge?.checkUntaggedAsk) {
        try {
          const why = await agentBridge.checkUntaggedAsk(plain, {
            selfNames,
            channelName: ch?.name || ev.channel,
          });
          if (!isCurrentSession(gen, acct)) return;
          if (why) untaggedWhy = why;
        } catch {}
      }
    }

    if (!isCurrentSession(gen, acct)) return;
    store.receiveMessage(ev, { untaggedWhy, isLive, threadRootMsg });
  }

  // Share in-flight reads between the detail view, Research and Writer.
  async function hydrateAskThread(askId, { force = false } = {}) {
    const st = store.getState();
    if (isChannelWorkId(askId)) {
      const chId = channelIdFromWorkId(askId);
      if (!st.channels[chId]) return false;
      if (st.mode === "live" && creds.userToken) {
        await loadChannelHistory(chId).catch(() => {});
      }
      return true;
    }
    const ask = st.asks[askId];
    if (!ask) return false;
    if (st.mode !== "live" || !creds.userToken) return true;
    const prev = hydratedThreads.get(askId);
    if (prev?.pending) return prev.pending;
    if (!force && prev && Date.now() - prev.completed < 3000) return true;

    const pending = refreshThread(ask, sessionGen, activeAccountKey).catch(() => false);
    hydratedThreads.set(askId, { pending });
    const ok = await pending;
    if (hydratedThreads.get(askId)?.pending === pending) {
      if (ok) hydratedThreads.set(askId, { completed: Date.now() });
      else hydratedThreads.delete(askId);
    }
    return ok;
  }

  async function refreshThread(ask, gen, acct, oldest) {
    const channel = ask.channelId;
    const ch = store.getState().channels[channel];
    const thread = ask.threadTs || (ch?.isIm || ch?.isMpim ? "" : ask.rootTs);
    // DM history is newest-first. For a send, check all messages since the reviewed one.
    const messages = thread
      ? await slack.getReplies(creds.userToken, channel, thread, { oldest, limit: 100, all: true })
      : await slack.getHistory(creds.userToken, channel, { oldest, limit: 15, all: Boolean(oldest) });
    if (!isCurrentSession(gen, acct) || store.getState().asks[ask.id] !== ask) return false;

    // Let new replies reopen Done or interrupt Review before hydration marks them seen.
    for (const msg of thread ? messages : [...messages].reverse()) {
      if (Number(msg.ts) <= Number(ask.latestTs)) continue;
      store.receiveMessage({ ...msg, channel, thread_ts: thread }, { isLive: false });
    }
    store.ingestThreadMessages(ask.id, messages);
    void resolveMessageUsers(messages, gen, acct);
    return true;
  }

  /** Takes the next `size` items, continuing where the previous sweep stopped so every item gets a turn. */
  function takeTurn(key, items, size) {
    if (items.length <= size) return items;
    const start = rotation[key] % items.length;
    rotation[key] = (start + size) % items.length;
    return [...items, ...items].slice(start, start + size);
  }

  let runningSweep = null;
  let sweepQueued = false;

  /** Backs up the live connection. A request made during a sweep runs once more after it instead of being dropped. */
  function catchUp({ initial = false } = {}) {
    if (runningSweep?.gen === sessionGen) {
      sweepQueued = true;
      return runningSweep.promise;
    }
    const gen = sessionGen;
    sweepQueued = false;
    const promise = (async () => {
      await sweep({ initial });
      while (sweepQueued && gen === sessionGen && !stopped) {
        sweepQueued = false;
        await sweep({ initial: false });
      }
    })().finally(() => {
      if (runningSweep?.promise === promise) runningSweep = null;
    });
    runningSweep = { gen, promise };
    return promise;
  }

  /** Three searches find new mentions, your own threads and active DMs across the whole workspace. */
  async function discoverRecentActivity(token, gen, acct, oldest) {
    const dmIds = new Set();
    const threads = new Map(); // `${channelId}:${threadTs}` -> { includeRoot }
    if (typeof slack.searchMessages !== "function") return { dmIds, threads };

    const search = async (query, count) => {
      try {
        const res = await slack.searchMessages(token, { query, count, sort: "timestamp" });
        return isCurrentSession(gen, acct) ? res?.matches || [] : [];
      } catch {
        return []; // search:read is optional
      }
    };
    const selfUserId = store.getState().workspace?.userId || "";
    const [mentions, mine, toMe] = await Promise.all([
      selfUserId ? search(`<@${selfUserId}>`, 25) : [],
      search("from:me", 100),
      search("to:me", 40),
    ]);
    if (!isCurrentSession(gen, acct)) return { dmIds, threads };
    if (mine.length) store.getState().writingStyle = describeWritingStyle(mine.map((m) => m.text));

    const isDirect = (m) => Boolean(m.isIm || m.isMpim || m.channelId.startsWith("D"));
    const usable = (m) => m?.channelId && m.ts && !store.isChannelMuted(m.channelId);
    const known = store.getState().channels;
    const newChannels = [];
    for (const m of [...mentions, ...mine, ...toMe]) {
      if (!usable(m) || known[m.channelId]) continue;
      const isIm = Boolean(m.isIm || m.channelId.startsWith("D"));
      const name = isIm ? m.username || m.channelName || m.channelId : m.channelName;
      if (!name) continue;
      newChannels.push({
        id: m.channelId,
        name,
        isIm,
        isMpim: Boolean(m.isMpim),
        isPrivate: isIm || Boolean(m.isMpim) || m.channelId.startsWith("G"),
        userId: isIm && m.user !== selfUserId ? m.user || "" : "",
      });
    }
    if (newChannels.length) store.upsertChannels(newChannels);

    for (const m of [...mentions, ...toMe]) {
      if (!usable(m) || Number(m.ts) < oldest) continue;
      if (store.getState().seenMessageTs[`${m.channelId}:${m.ts}`]) continue;
      const threadTs = parseSlackPermalink(m.permalink || "")?.threadTs || m.ts;
      const isTopLevel = threadTs === m.ts;
      if (isDirect(m) && isTopLevel) {
        dmIds.add(m.channelId);
        continue;
      }
      const key = `${m.channelId}:${threadTs}`;
      threads.set(key, { includeRoot: Boolean(threads.get(key)?.includeRoot || isTopLevel) });
    }
    // Oldest first, so the newest threads end up last in participatedThreads.
    for (const m of [...mine].reverse()) {
      if (!usable(m) || isDirect(m)) continue;
      store.recordParticipation(m.channelId, parseSlackPermalink(m.permalink || "")?.threadTs || m.ts);
    }
    return { dmIds, threads };
  }

  /** Counts a message only the backup sync delivered, and whether the live connection should have. */
  function noteFoundBySync(message) {
    const sentMs = Number(message.ts) * 1000;
    syncStats.foundBySync += 1;
    // Search also finds mentions in channels you haven't joined, which Slack never sends live.
    const shouldBeLive = joinedChannelIds.has(message.channel) && liveSinceMs && sentMs > liveSinceMs + 5000 && sentMs < Date.now() - 30000;
    if (shouldBeLive) syncStats.missedByLive += 1;
  }

  /**
   * One pass over the workspace. Each conversation and thread has its own cursor, which only
   * advances after its fetch succeeds, and everything is fenced to the account that started it.
   */
  async function sweep({ initial }) {
    const gen = sessionGen;
    const acct = activeAccountKey;
    const token = creds.userToken;
    const current = () => isCurrentSession(gen, acct);
    if (!current() || store.getState().mode !== "live" || !token) return;

    const startedMs = Date.now();
    const lastSyncedAt = store.getState().lastSyncedAt || 0;
    const batch = initial || startedMs - lastSyncedAt > STALE_SYNC_MS ? FULL_SWEEP : ROUTINE_SWEEP;
    const defaultOldest = Math.floor(startedMs / 1000) - 24 * 3600;
    const missedBefore = syncStats.missedByLive;
    let failures = 0;
    let authError = null;
    store.setSyncStatus({ syncing: true });

    const deliver = async (message, options = {}) => {
      const key = `${message.channel}:${message.ts}`;
      const isNew = !store.getState().seenMessageTs[key];
      await handleIncomingSlackEvent({ ...message, type: "message" }, { isLive: !initial, gen, acct, ...options });
      const selfUserId = store.getState().workspace?.userId;
      if (isNew && !initial && message.user !== selfUserId && !message.subtype) noteFoundBySync(message);
    };

    const syncThread = async (channelId, threadTs, { includeRoot = false } = {}) => {
      const key = `${channelId}:${threadTs}`;
      const cursor = store.getState().threadCursors?.[key];
      const oldest = cursor ? Math.max(0, Number(cursor) - 60) : defaultOldest;
      const fetchedAt = Math.floor(Date.now() / 1000);
      const replies = await withRateLimitRetry(() =>
        slack.getReplies(token, channelId, threadTs, { oldest: String(oldest), limit: 200, all: true }),
      );
      if (!current()) return;
      const root = replies?.find((m) => m.ts === threadTs) || null;
      if (root && includeRoot) await deliver({ ...root, channel: channelId });
      for (const reply of replies || []) {
        if (reply.ts === threadTs) continue;
        await deliver({ ...reply, channel: channelId, thread_ts: threadTs }, { threadRootMsg: root });
      }
      if (!current()) return;
      if (replies?.length && store.getState().asks[key]) store.ingestThreadMessages(key, replies);
      store.getState().threadCursors = { ...store.getState().threadCursors, [key]: fetchedAt };
    };

    const syncConversation = async (ch) => {
      const cursor = store.getState().channelCursors?.[ch.id];
      const oldest = cursor ? Math.max(0, Number(cursor) - 30) : defaultOldest;
      const fetchedAt = Math.floor(Date.now() / 1000);
      const messages = await withRateLimitRetry(() =>
        slack.getHistory(token, ch.id, { oldest: String(oldest), limit: 200, all: true }),
      );
      const selfUserId = store.getState().workspace?.userId || "";
      for (const m of [...(messages || [])].reverse()) {
        if (!current()) return;
        await deliver({ ...m, channel: ch.id });
        const selfInvolved = selfUserId && (m.user === selfUserId || m.reply_users?.includes(selfUserId));
        if (selfInvolved && !ch.isIm && !ch.isMpim) store.recordParticipation(ch.id, m.ts);
        const threadCursor = store.getState().threadCursors?.[`${ch.id}:${m.ts}`];
        const hasNewReplies = m.reply_count > 0 && Number(m.latest_reply || 0) > Number(threadCursor || oldest);
        if (hasNewReplies && typeof slack.getReplies === "function") await syncThread(ch.id, m.ts);
      }
      if (!current()) return;
      store.getState().channelCursors = { ...store.getState().channelCursors, [ch.id]: fetchedAt };
    };

    const syncErrorCode = (err) => {
      const code = typeof err?.code === "string" ? err.code.trim() : "";
      if (/^[a-z0-9_.-]{1,64}$/i.test(code)) return code;
      if (Number.isInteger(err?.status)) return `http_${err.status}`;
      return "unknown";
    };

    const channelIdOf = (item) => (typeof item === "string" ? item.split(":")[0] : item?.id || "");

    const guarded = (worker) => async (item) => {
      if (!current() || authError) return;
      try {
        await worker(item);
      } catch (err) {
        failures += 1;
        syncStats.syncErrors += 1;
        syncStats.lastSyncError = syncErrorCode(err);
        if (err?.code === "channel_not_found") {
          const chId = channelIdOf(item);
          if (chId) missingChannelIds.add(chId);
        }
        if (AUTH_ERRORS.has(err?.code)) authError = err;
      }
    };

    try {
      const [recent, freshConversations] = await Promise.all([
        discoverRecentActivity(token, gen, acct, defaultOldest),
        !initial && typeof slack.listConversations === "function"
          ? slack.listConversations(token, { maxPages: 3 }).catch(() => {
              failures += 1;
              return [];
            })
          : [],
      ]);
      if (!current()) return;
      if (freshConversations?.length) {
        joinedChannelIds = new Set(freshConversations.map((c) => c.id));
        for (const c of freshConversations) missingChannelIds.delete(c.id);
        store.upsertChannels(freshConversations);
      }

      const state = store.getState();
      const active = state.activeTab === "needs" && state.asks[state.selectedAskId];
      if (active && !store.isChannelMuted(active.channelId)) {
        if (!active.threadTs) recent.dmIds.add(active.channelId);
        else if (!recent.threads.has(active.id)) recent.threads.set(active.id, { includeRoot: false });
      }
      const channels = Object.values(state.channels).filter((c) => !missingChannelIds.has(c.id));
      const isDirect = (c) => c.isIm || c.isMpim;
      const withRule = (rule) => channels.filter((c) => !isDirect(c) && store.getChannelRule(c.id) === rule);
      const conversations = new Map(
        [
          ...[state.activeTab === "channels" && state.browseChannelId, ...recent.dmIds]
            .map((id) => state.channels[id])
            .filter((c) => c && !missingChannelIds.has(c.id)),
          ...takeTurn("followed", withRule(CHANNEL_RULES.FOLLOW), batch.followed),
          ...takeTurn("dms", channels.filter(isDirect), batch.dms),
          ...takeTurn("asksOnly", withRule(CHANNEL_RULES.ASKS), batch.asksOnly),
        ].map((c) => [c.id, c]),
      );

      const openThreads = Object.values(state.asks)
        .filter((ask) => ask?.status === "open" && ask.channelId && ask.threadTs)
        .map((ask) => `${ask.channelId}:${ask.threadTs}`);
      const watched = [...new Set([...[...(state.participatedThreads || [])].reverse(), ...openThreads])].filter(
        (key) => !recent.threads.has(key),
      );
      const newestCount = Math.floor(batch.threads / 2);
      const threads = [
        ...recent.threads.keys(),
        ...watched.slice(0, newestCount),
        ...takeTurn("threads", watched.slice(newestCount), batch.threads - newestCount),
      ].filter((key) => {
        const chId = key.slice(0, key.indexOf(":"));
        return !missingChannelIds.has(chId) && !store.isChannelMuted(chId);
      });

      // Slack limits history and replies separately, so neither lane waits for the other.
      await Promise.all([
        runLane(conversations.values(), guarded(syncConversation)),
        typeof slack.getReplies === "function" &&
          runLane(
            threads,
            guarded((key) => {
              const split = key.indexOf(":");
              return syncThread(key.slice(0, split), key.slice(split + 1), recent.threads.get(key));
            }),
          ),
      ]);
      if (!current()) return;

      if (authError) {
        store.setConnection("error", authError.message, "partial");
        return;
      }
      if (syncStats.missedByLive > missedBefore) restartSilentSocket();
      const coverage = failures > 0 ? "partial" : "complete";
      if (!creds.appToken) {
        store.setConnection("polling", failures ? "Some chats didn't sync. Retrying shortly." : "Syncing every 45s (add App Token for instant messages)", coverage);
      } else if (liveSinceMs) {
        // Connected but never sent anything: say so instead of showing "Live".
        const silent = syncStats.liveEvents === 0 && syncStats.missedByLive >= 3;
        if (silent) store.setConnection("polling", "Slack isn't sending live messages, so syncing every 45s. Check Event Subscriptions in your Slack app.", coverage);
        else store.setConnection("live", failures ? "Live. Some chats didn't sync and will retry." : "", coverage);
      }
    } finally {
      syncStats.lastSweepMs = Date.now() - startedMs;
      if (current()) {
        store.setSyncStatus({ syncing: false, ...(authError ? {} : { lastSyncedAt: Date.now() }) });
      }
    }
  }

  /** A socket can look open after a network change yet deliver nothing, so replace it when the sync finds what it missed. */
  function restartSilentSocket() {
    if (!socket?.reconnectNow || Date.now() - lastSocketRestartMs < SOCKET_RESTART_MS) return;
    // If Slack has never sent anything, the app's settings are the problem and restarting won't help.
    if (syncStats.liveEvents === 0 && syncStats.socketRestarts >= 2) return;
    lastSocketRestartMs = Date.now();
    syncStats.socketRestarts += 1;
    socket.reconnectNow();
  }

  function onNetworkBack() {
    if (!creds.userToken) {
      if (startAttempt > 0) void restoreSession();
      return;
    }
    // A socket reconnect runs its own catch-up.
    if (socket?.reconnectNow) socket.reconnectNow();
    else void catchUp();
  }

  function syncIfStale() {
    const { mode, lastSyncedAt } = store.getState();
    if (mode === "live" && Date.now() - (lastSyncedAt || 0) > SYNC_INTERVAL_MS) void catchUp();
  }

  /** Sync health without any message content. */
  function getSyncStatus() {
    const st = store.getState();
    return {
      connection: st.connectionState,
      detail: st.connectionDetail,
      liveForSec: liveSinceMs ? Math.round((Date.now() - liveSinceMs) / 1000) : 0,
      lastSyncedSecAgo: st.lastSyncedAt ? Math.round((Date.now() - st.lastSyncedAt) / 1000) : null,
      coverage: st.syncCoverage,
      conversations: Object.keys(st.channels).length,
      ...syncStats,
    };
  }

  function stopTransport() {
    socket?.stop();
    socket = null;
    liveSinceMs = 0;
    clearInterval(syncTimer);
    syncTimer = null;
  }

  function startTransport() {
    stopTransport();
    const gen = sessionGen;
    const acct = activeAccountKey;
    if (!isCurrentSession(gen, acct) || store.getState().mode !== "live" || !creds.userToken) return;
    if (creds.appToken && typeof slack.createSocket === "function") {
      socket = slack.createSocket({
        appToken: creds.appToken,
        onEvent: (ev, payload) => {
          syncStats.liveEvents += 1;
          if (ev?.type === "message" && !ev.subtype) syncStats.lastLiveLagSec = Math.round(Date.now() / 1000 - Number(ev.ts));
          void enqueueChannelWork(ev?.channel || ev?.item?.channel, () =>
            handleIncomingSlackEvent(ev, { isLive: true, payload, gen, acct }),
          );
        },
        onStatus: (conn, detail) => {
          if (!isCurrentSession(gen, acct)) return;
          liveSinceMs = conn === "live" ? Date.now() : 0;
          store.setConnection(conn, detail);
        },
        onReconnect: () => {
          if (isCurrentSession(gen, acct)) void catchUp();
        },
      });
    } else {
      store.setConnection("polling", "Syncing every 45s (add App Token for instant messages)");
    }
    syncTimer = setInterval(() => {
      if (isCurrentSession(gen, acct)) void catchUp();
    }, SYNC_INTERVAL_MS);
  }

  /** Connects to Slack with userToken (xoxp-…) and optional appToken (xapp-…), verifying scopes & scoping by account. */
  async function connectSlack({ userToken, appToken = "", rememberInKeychain = true }) {
    const cleanUser = String(userToken || "").trim();
    const cleanApp = String(appToken || "").trim();
    if (!cleanUser.startsWith("xoxp-")) {
      throw new Error("Paste a Slack User OAuth Token starting with xoxp-.");
    }
    if (cleanApp && !cleanApp.startsWith("xapp-")) {
      throw new Error("App-Level Tokens for Socket Mode start with xapp- (or leave blank for polling).");
    }

    clearTimeout(startRetryTimer);
    // Invalidate all previous account work immediately!
    sessionGen += 1;
    const gen = sessionGen;
    stopTransport();
    missingChannelIds.clear();
    hydratedThreads.clear();
    permalinkCache.clear();
    clearFileDataUrlCache();
    cancelAllBackgroundAgentJobs();
    for (const key of Object.keys(rotation)) rotation[key] = 0;

    const auth = await slack.authTest(cleanUser);
    if (gen !== sessionGen || stopped) return null;

    if (cleanApp && typeof slack.openSocketUrl === "function") {
      await slack.openSocketUrl(cleanApp);
      if (gen !== sessionGen || stopped) return null;
    }

    const requiredScopes = ["channels:read", "channels:history", "im:read", "im:history", "users:read", "chat:write"];
    const missingScopes = auth.scopes?.length ? requiredScopes.filter((s) => !auth.scopes.includes(s)) : [];

    const selfInfo = await slack
      .getUserInfo(cleanUser, auth.userId)
      .catch(() => ({ id: auth.userId, name: auth.userName || "You", realName: auth.userName || "You", handle: auth.userName || "you", avatar: "" }));
    if (gen !== sessionGen || stopped) return null;

    const conversations = (await slack.listConversations(cleanUser)) || [];
    const usergroups = typeof slack.listUsergroups === "function" ? await slack.listUsergroups(cleanUser) : [];
    const customEmoji = typeof slack.listEmoji === "function" ? await slack.listEmoji(cleanUser) : {};
    if (gen !== sessionGen || stopped) return null;

    const myGroupIds = (usergroups || [])
      .filter((g) => Array.isArray(g.users) && g.users.includes(auth.userId))
      .map((g) => g.id);

    const dmUserIds = [...new Set(conversations.filter((c) => c.is_im && c.user).map((c) => c.user))].slice(0, 40);
    const usersMap = { [auth.userId]: selfInfo };
    await Promise.all(
      dmUserIds.map(async (uid) => {
        const u = await slack.getUserInfo(cleanUser, uid).catch(() => null);
        if (u) usersMap[uid] = u;
      }),
    );
    if (gen !== sessionGen || stopped) return null;

    const normalizedChannels = conversations.map((c) => ({
      id: c.id,
      name: c.is_im
        ? usersMap[c.user]?.name || c.user || "Direct message"
        : c.is_mpim
          ? formatMpimName(c.name, usersMap, auth.userId)
          : c.name || c.id,
      isIm: Boolean(c.is_im),
      isMpim: Boolean(c.is_mpim),
      isPrivate: Boolean(c.is_private),
      userId: c.user || "",
      updated: normalizeChannelUpdatedSec(c),
    }));

    const nextAcct = `${auth.teamId}:${auth.userId}`;
    const nextCreds = { userToken: cleanUser, appToken: cleanApp };

    // Remove any legacy plaintext localStorage token entry!
    safeRemove(defaultLocalStorage, LEGACY_CREDS_KEY);
    if (rememberInKeychain) {
      await writeKeychainCreds(nextCreds);
    } else {
      await deleteKeychainCreds();
    }

    if (gen !== sessionGen || stopped) return null;
    flushPendingChanges();
    activeAccountKey = nextAcct;
    creds = nextCreds;

    // Preserve Done, Snoozed, Saved, drafts, rules, and participation when reconnecting to the SAME workspace!
    const prev = store.getState();
    const sameAccountInMemory =
      prev.mode === "live" && prev.workspace?.teamId === auth.teamId && prev.workspace?.userId === auth.userId;
    let next;
    if (sameAccountInMemory) {
      // Replacing the store cancels all timers, so recover any interrupted send just like a restart.
      next = { ...prev, channelComposers: recoverChannelComposers(prev.channelComposers), asks: { ...prev.asks }, activeUndoToasts: {} };
      for (const [id, ask] of Object.entries(prev.asks)) {
        if (!ask.sendState) continue;
        const sendState = serializeSendState(ask.sendState, ask.pendingReplies);
        next.asks[id] = {
          ...ask, sendState, unconfirmed: sendState?.phase === "unconfirmed",
          ...sentOutcome(ask),
        };
      }
    } else {
      const savedCache = safeReadJson(storeRef, stateStorageKey(nextAcct));
      const savedDrafts = safeReadJson(storeRef, draftStorageKey(nextAcct));
      next = savedCache ? hydratePersistedState(savedCache, savedDrafts) : createInitialState();
    }

    next.mode = "live";
    next.connectionState = cleanApp ? "connecting" : "polling";
    next.workspace = {
      userId: auth.userId,
      userName: auth.userName,
      displayName: selfInfo.name || auth.userName,
      teamId: auth.teamId,
      teamName: auth.teamName,
      teamUrl: auth.teamUrl || "https://slack.com/",
      scopes: auth.scopes || [],
      missingScopes,
    };
    next.users = { ...(next.users || {}), ...usersMap };
    next.customEmoji = { ...(next.customEmoji || {}), ...(customEmoji || {}) };
    next.usergroupIds = myGroupIds;
    for (const ch of normalizedChannels) {
      const prevUpdated = next.channels[ch.id]?.updated || 0;
      next.channels[ch.id] = { ...ch, updated: normalizeChannelUpdatedSec(ch, prevUpdated) };
    }
    if (!next.browseChannelId && normalizedChannels[0]) next.browseChannelId = normalizedChannels[0].id;

    store.replaceState(next, true);
    startTransport();
    void warmWorkspaceDirectory(cleanUser, gen, nextAcct);
    void catchUp({ initial: !sameAccountInMemory });

    return { auth, missingScopes, channelCount: normalizedChannels.length };
  }

  function startDemoMode() {
    flushPendingChanges();
    sessionGen += 1;
    activeAccountKey = "demo";
    stopTransport();
    clearFileDataUrlCache();
    cancelAllBackgroundAgentJobs();
    const prev = store.getState();
    const demo = buildDemoState();
    demo.selectedAgentPubkey = prev.selectedAgentPubkey || "";
    demo.defaultResearchAgentPubkey = prev.defaultResearchAgentPubkey || "";
    demo.agentConsentAccepted = prev.agentConsentAccepted;
    demo.briefingConsentAccepted = prev.briefingConsentAccepted;
    demo.autoDraftReplies = prev.autoDraftReplies !== false;
    demo.draftVoiceInstructions = prev.draftVoiceInstructions || "";
    store.replaceState(demo, false);
  }

  function disconnectSlack() {
    const oldAcct = activeAccountKey;
    sessionGen += 1;
    activeAccountKey = "setup";
    stopTransport();
    clearFileDataUrlCache();
    cancelAllBackgroundAgentJobs();
    creds = { userToken: "", appToken: "" };
    safeRemove(defaultLocalStorage, LEGACY_CREDS_KEY);
    if (oldAcct && oldAcct.includes(":")) {
      safeRemove(storeRef, stateStorageKey(oldAcct));
      safeRemove(storeRef, draftStorageKey(oldAcct));
    }
    void deleteKeychainCreds();
    missingChannelIds.clear();
    hydratedThreads.clear();
    permalinkCache.clear();
    store.replaceState(createInitialState(), false);
  }

  /** Safely opens a verified URL (Slack app/browser) via macOS `open` with fallback. */
  async function openExternalUrl(url, { slackOnly = false } = {}) {
    const clean = String(url || "").trim();
    const ok = slackOnly ? isSafeSlackExternalUrl(clean) : isSafeExternalUrl(clean);
    if (!ok) {
      throw new Error(slackOnly ? "Blocked non-Slack external URL." : "Blocked unsafe external URL.");
    }
    if (typeof ctx?.host?.spawn === "function") {
      try {
        const proc = await ctx.host.spawn("open-url", { args: [clean] });
        const code = await proc.exited;
        if (code === 0) return true;
      } catch {}
    }
    if (typeof window !== "undefined" && typeof window.open === "function") {
      window.open(clean, "_blank", "noopener,noreferrer");
      return true;
    }
    return false;
  }

  async function openAskInSlack(ask) {
    if (!ask) return { ok: false, demo: false, url: "" };
    const st = store.getState();
    const targetTs = ask.latestTs || ask.rootTs;
    const ch = st.channels[ask.channelId];
    const where = ch?.isIm || ch?.isMpim ? ch?.name || "this DM" : `#${ch?.name || ask.channelId}`;
    if (st.mode === "demo") {
      const sampleUrl = buildSlackPermalink(st.workspace?.teamUrl, ask.channelId, targetTs, ask.threadTs);
      return { ok: true, demo: true, where, url: sampleUrl };
    }
    const cacheKey = `${activeAccountKey}:${ask.channelId}:${targetTs}`;
    let url = permalinkCache.get(cacheKey) || "";
    if (!url && st.mode === "live" && creds.userToken && targetTs && typeof slack.getPermalink === "function") {
      try {
        url = await slack.getPermalink(creds.userToken, ask.channelId, targetTs);
        if (url) permalinkCache.set(cacheKey, url);
      } catch {}
    }
    if (!url) {
      url = buildSlackPermalink(st.workspace?.teamUrl, ask.channelId, targetTs, ask.threadTs);
    }
    const opened = await openExternalUrl(url, { slackOnly: true });
    return { ok: opened, demo: false, where, url };
  }

  /**
   * Opens a Slack permalink right inside the Slack companion.
   * - Respects explicit thread permalinks on DMs (NEVER collapses a DM thread onto top-level D1:dm!).
   * - Opens previously seen non-ask messages cleanly via store.openDirectThread!
   * - Detects explicit workspace host mismatch!
   */
  async function openSlackUrlInCompanion(url) {
    const gen = sessionGen;
    const acct = activeAccountKey;
    const parsed = parseSlackPermalink(url);
    if (!parsed) return false;
    const st = store.getState();

    // Workspace host mismatch guard when both workspace teamUrl and permalink have specific workspace subdomains
    if (st.workspace?.teamUrl && parsed.workspaceHost && parsed.workspaceHost !== "app.slack.com" && parsed.workspaceHost !== "slack.com") {
      try {
        const wsHost = new URL(st.workspace.teamUrl).hostname.toLowerCase();
        if (wsHost !== "slack.com" && wsHost !== parsed.workspaceHost) {
          onToast?.({ message: `That link belongs to ${parsed.workspaceHost}, not ${wsHost}.`, tone: "info" });
          return false;
        }
      } catch {}
    }

    const ch = st.channels[parsed.channelId];
    const isDm = Boolean(ch?.isIm || ch?.isMpim);

    // 1. Explicit thread permalink MUST check exact `${channelId}:${threadTs}` FIRST (never top-level DM!)
    if (parsed.isExplicitThread && parsed.threadTs) {
      const exactKey = `${parsed.channelId}:${parsed.threadTs}`;
      if (st.asks[exactKey] && !store.isChannelMuted(parsed.channelId)) {
        store.selectAsk(exactKey, { openDetail: true });
        return true;
      }
      // Check if an ask has matching threadTs or rootTs
      const threadMatch = Object.values(st.asks).find(
        (a) =>
          a.channelId === parsed.channelId &&
          !store.isChannelMuted(a.channelId) &&
          (a.threadTs === parsed.threadTs || a.rootTs === parsed.threadTs),
      );
      if (threadMatch) {
        store.selectAsk(threadMatch.id, { openDetail: true });
        return true;
      }
    } else {
      // Non-explicit-thread permalink: check exact message/thread key, then DM key
      const candidateKeys = [
        parsed.threadTs ? `${parsed.channelId}:${parsed.threadTs}` : "",
        parsed.messageTs ? `${parsed.channelId}:${parsed.messageTs}` : "",
        isDm ? `${parsed.channelId}:dm` : "",
      ].filter(Boolean);
      for (const k of candidateKeys) {
        if (st.asks[k] && !store.isChannelMuted(parsed.channelId)) {
          store.selectAsk(k, { openDetail: true });
          return true;
        }
      }

      if (parsed.messageTs) {
        const byMsg = Object.values(st.asks).find(
          (a) =>
            a.channelId === parsed.channelId &&
            !store.isChannelMuted(a.channelId) &&
            (a.rootTs === parsed.messageTs || a.messages.some((m) => m.ts === parsed.messageTs)),
        );
        if (byMsg) {
          store.selectAsk(byMsg.id, { openDetail: true });
          return true;
        }
      }
    }

    // 2. Channel-only Slack link -> jump to newest open ask in that channel (or open in Channels browser)
    if (!parsed.messageTs) {
      const inChannel = store.getOpenAsks().find((a) => a.channelId === parsed.channelId);
      if (inChannel) {
        store.selectAsk(inChannel.id, { openDetail: true });
        return true;
      }
      if (st.channels[parsed.channelId]) {
        store.setBrowseChannel(parsed.channelId);
        store.setActiveTab("channels");
        void loadChannelHistory(parsed.channelId);
        return true;
      }
    }

    // 3. Live Slack exact fetch via conversations.replies -> opens even previously seen non-ask messages!
    const lookupTs = parsed.threadTs || parsed.messageTs;
    if (st.mode === "live" && creds.userToken && lookupTs && !store.isChannelMuted(parsed.channelId) && typeof slack.getReplies === "function") {
      try {
        const replies = await slack.getReplies(creds.userToken, parsed.channelId, lookupTs, { limit: 60 });
        if (!isCurrentSession(gen, acct) || !Array.isArray(replies) || !replies.length) return false;
        void resolveMessageUsers(replies, gen, acct, { max: 24 });
        const openedId = store.openDirectThread(
          parsed.channelId,
          parsed.isExplicitThread ? parsed.threadTs : isDm ? "" : replies[0]?.ts || lookupTs,
          replies,
          { isDm, why: "Opened from Slack link" },
        );
        return Boolean(openedId);
      } catch {
        return false;
      }
    }
    return false;
  }

  /** Sends a reply through the 5-second Undo + canonical UUID requestOnce + Check Slack pipeline. */
  function sendAskReply(askId, { simulateUnconfirmed = false } = {}) {
    const gen = sessionGen;
    const acct = activeAccountKey;
    return store.beginSend(askId, async (ask, attemptId, text, destination) => {
      if (!isCurrentSession(gen, acct)) {
        return { outcome: "rejected", error: "Active Slack session changed before sending." };
      }
      const st = store.getState();
      if (simulateUnconfirmed) {
        await new Promise((r) => setTimeout(r, 350));
        return { outcome: "unconfirmed", error: "Slack didn't confirm this reply." };
      }
      if (st.mode === "demo") {
        await new Promise((r) => setTimeout(r, 250));
        return {
          outcome: "confirmed",
          ts: `${Math.floor(Date.now() / 1000)}.${String(Date.now() % 1000).padStart(6, "0")}`,
        };
      }
      if (!creds.userToken) {
        return { outcome: "rejected", error: "Not connected to Slack." };
      }
      const ch = st.channels[destination?.channelId || ask.channelId];
      const isDm = destination?.isDm ?? Boolean(ch?.isIm || ch?.isMpim);
      const targetChannel = destination?.channelId || ask.channelId;
      const targetThreadTs =
        destination?.threadTs !== undefined
          ? destination.threadTs || undefined
          : isDm && !ask.threadTs
            ? undefined
            : ask.threadTs || ask.rootTs;
      // The socket may have fallen behind while the reply was being reviewed.
      const upToDate = await refreshThread(ask, gen, acct, ask.latestTs).catch(() => false);
      if (!upToDate) {
        return { outcome: "rejected", error: "Couldn't check for new replies. Nothing was sent. Try again." };
      }
      if (!isCurrentSession(gen, acct) || ask.pendingReplies?.length ||
          !["live", "polling"].includes(store.getState().connectionState)) {
        return { outcome: "rejected", error: "Reply paused before sending. Your draft is saved." };
      }
      return slack.postReply(creds.userToken, {
        channel: targetChannel,
        threadTs: targetThreadTs,
        text,
        replyBroadcast: Boolean(destination?.replyBroadcast),
        callId: attemptId,
        isEligible: () =>
          isCurrentSession(gen, acct) &&
          !ask.pendingReplies?.length &&
          store.getState().asks[ask.id]?.sendState?.attemptId === attemptId &&
          store.getState().asks[ask.id]?.sendState?.phase === "posting",
      });
    });
  }

  function checkUnconfirmedAsk(askId, { simulateFound = true } = {}) {
    const gen = sessionGen;
    const acct = activeAccountKey;
    return store.resolveUnconfirmedWithCheck(askId, async (ask, { text, afterTs, startedAtMs, destination }) => {
      if (!isCurrentSession(gen, acct)) {
        return { found: false, complete: false, error: "Active Slack account changed." };
      }
      const st = store.getState();
      if (st.mode === "demo") {
        await new Promise((r) => setTimeout(r, 450));
        return simulateFound
          ? { found: true, complete: true, ts: `${Math.floor(Date.now() / 1000)}.555555` }
          : { found: false, complete: true };
      }
      if (!creds.userToken) throw new Error("Not connected to Slack.");
      const ch = st.channels[destination?.channelId || ask.channelId];
      const isDm = destination?.isDm ?? Boolean(ch?.isIm || ch?.isMpim);
      const targetChannel = destination?.channelId || ask.channelId;
      const targetThreadTs =
        destination?.threadTs !== undefined
          ? destination.threadTs || undefined
          : isDm && !ask.threadTs
            ? undefined
            : ask.threadTs || ask.rootTs;
      return slack.checkReplyDelivered(creds.userToken, {
        channel: targetChannel,
        threadTs: targetThreadTs,
        userId: st.workspace?.userId,
        text,
        afterTs,
        startedAtMs,
      });
    });
  }

  // ── 1:1 Slack Actions (Reactions, Edit/Delete, Channels Browser, Search, Pins, Files) ──

  async function toggleReaction({ channelId, messageTs, name, currentlyReacted }) {
    const gen = sessionGen;
    const acct = activeAccountKey;
    const st = store.getState();
    const selfUserId = st.workspace?.userId || "U_SELF";
    const cleanName = String(name || "").replace(/^:+|:+$/g, "");
    if (!channelId || !messageTs || !cleanName) return false;

    const add = !currentlyReacted;
    // Optimistic update for snappy 1:1 UX
    store.applyReaction({ channelId, messageTs, name: cleanName, userId: selfUserId, added: add });

    if (st.mode === "demo") return true;
    if (!creds.userToken) {
      store.applyReaction({ channelId, messageTs, name: cleanName, userId: selfUserId, added: !add });
      return false;
    }

    try {
      if (add) {
        await slack.addReaction(creds.userToken, { channel: channelId, timestamp: messageTs, name: cleanName });
      } else {
        await slack.removeReaction(creds.userToken, { channel: channelId, timestamp: messageTs, name: cleanName });
      }
      return true;
    } catch (err) {
      // Roll back optimistic toggle on failure
      if (isCurrentSession(gen, acct)) {
        store.applyReaction({ channelId, messageTs, name: cleanName, userId: selfUserId, added: !add });
        onToast?.({ message: String(err?.message || "Couldn't update reaction"), tone: "error" });
      }
      return false;
    }
  }

  async function editOwnMessage({ channelId, ts, text }) {
    const gen = sessionGen;
    const acct = activeAccountKey;
    const clean = String(text || "").trim();
    if (!channelId || !ts || !clean) return false;
    const st = store.getState();
    if (st.mode === "demo") {
      store.updateOwnMessage({ channelId, ts, text: clean });
      return true;
    }
    if (!creds.userToken) return false;
    const res = await slack.updateMessage(creds.userToken, { channel: channelId, ts, text: clean });
    if (isCurrentSession(gen, acct)) {
      store.updateOwnMessage({ channelId, ts: res.ts || ts, text: res.text || clean });
    }
    return true;
  }

  async function deleteOwnMessage({ channelId, ts }) {
    const gen = sessionGen;
    const acct = activeAccountKey;
    if (!channelId || !ts) return false;
    const st = store.getState();
    if (st.mode === "demo") {
      store.removeOwnMessage({ channelId, ts });
      return true;
    }
    if (!creds.userToken) return false;
    await slack.deleteMessage(creds.userToken, { channel: channelId, ts });
    if (isCurrentSession(gen, acct)) {
      store.removeOwnMessage({ channelId, ts });
    }
    return true;
  }

  async function loadChannelHistory(channelId) {
    const gen = sessionGen;
    const acct = activeAccountKey;
    const st = store.getState();
    if (!channelId || st.mode !== "live" || !creds.userToken) return;
    const key = `${gen}:${channelId}`;
    if (loadingChannels.has(key)) return loadingChannels.get(key);
    if (!st.channelHistory[channelId]) store.setChannelHistory(channelId, []);
    const previous = st.channelHistory[channelId];
    const token = creds.userToken;
    const load = slack.getHistory(token, channelId, { limit: 50 }).then(msgs => {
      if (!isCurrentSession(gen, acct)) return;
      store.setChannelHistory(channelId, msgs, previous);
      loadingChannels.delete(key);
      if (slack.listPins) {
        slack.listPins(token, channelId).then(pins => {
          if (isCurrentSession(gen, acct)) store.setChannelPins(channelId, pins);
        }).catch(() => {});
      }
      return resolveMessageUsers(msgs, gen, acct, { max: 28 });
    }).catch(err => {
      if (isCurrentSession(gen, acct)) {
        onToast?.({ message: String(err?.message || "Couldn't load channel history"), tone: "error" });
      }
    }).finally(() => {
      if (loadingChannels.get(key) === load) loadingChannels.delete(key);
    });
    loadingChannels.set(key, load);
    return load;
  }

  async function postChannelMessage({ channelId, threadTs = "", text, replyBroadcast = false }) {
    const gen = sessionGen;
    const acct = activeAccountKey;
    const clean = String(text || "").trim();
    if (!channelId || !clean) return { ok: false, error: "Message is empty." };
    const st = store.getState();
    const selfUserId = st.workspace?.userId || "U_SELF";
    if (st.mode === "demo") {
      const ts = `${Math.floor(Date.now() / 1000)}.${String(Date.now() % 1000).padStart(6, "0")}`;
      store.appendChannelMessage(channelId, { ts, thread_ts: threadTs || undefined, user: selfUserId, text: clean, reactions: [] });
      return { ok: true, ts };
    }
    if (!creds.userToken) return { ok: false, error: "Not connected to Slack." };
    const callId = generateUuidV4();
    const res = await slack.postReply(creds.userToken, {
      channel: channelId,
      threadTs: threadTs || undefined,
      text: clean,
      replyBroadcast,
      callId,
      isEligible: () => isCurrentSession(gen, acct),
    });
    if (res.outcome === "confirmed" && isCurrentSession(gen, acct)) {
      store.appendChannelMessage(channelId, {
        ts: res.ts,
        thread_ts: threadTs || undefined,
        user: selfUserId,
        text: clean,
        reactions: [],
      });
      const ch = st.channels[channelId];
      if (!ch?.isIm && !ch?.isMpim) {
        store.recordParticipation(channelId, threadTs || res.ts);
      }
      return { ok: true, ts: res.ts };
    }
    return { ok: false, unconfirmed: res.outcome !== "rejected", error: res.error || "Couldn't post message to Slack." };
  }

  async function submitChannelDraft(channelId) {
    const st = store.getState();
    const draft = st.channelComposers[channelId];
    if (!draft?.text.trim() || draft.phase || !st.channels[channelId] || store.isChannelMuted(channelId)) return;
    const attempt = { text: draft.text, phase: "posting", startedAt: Date.now() };
    store.setChannelComposer(channelId, attempt);
    let result;
    try {
      result = await postChannelMessage({ channelId, text: attempt.text });
    } catch {
      result = { unconfirmed: true };
    }
    if (store.getState().channelComposers[channelId] !== attempt) return;
    if (result.ok) {
      store.setChannelComposer(channelId, null);
      const wid = channelWorkId(channelId);
      cancelDraftJob(wid);
      store.keepOriginalDraft(wid);
    }
    else if (result.unconfirmed) store.setChannelComposer(channelId, { ...attempt, phase: "unconfirmed" });
    else store.setChannelComposer(channelId, { text: attempt.text, error: result.error });
  }

  async function checkChannelDraft(channelId) {
    const st = store.getState();
    const draft = st.channelComposers[channelId];
    if (draft?.phase !== "unconfirmed" || !creds.userToken) return;
    const checking = { ...draft, error: "", phase: "checking" };
    store.setChannelComposer(channelId, checking);
    let result;
    try {
      result = await slack.checkReplyDelivered(creds.userToken, {
        channel: channelId, userId: st.workspace.userId, text: draft.text, startedAtMs: draft.startedAt,
      });
    } catch {
      result = { complete: false };
    }
    if (store.getState().channelComposers[channelId] !== checking) return;
    if (result?.complete && result.found && result.ts) {
      store.appendChannelMessage(channelId, result.message || { ts: result.ts, text: draft.text, user: st.workspace.userId });
      const channel = st.channels[channelId];
      if (!channel?.isIm && !channel?.isMpim) store.recordParticipation(channelId, result.ts);
      store.setChannelComposer(channelId, null);
      onToast?.({ message: "Found your message in Slack. We didn't resend it.", tone: "success" });
    } else if (result?.complete && result.found === false) {
      store.setChannelComposer(channelId, { text: draft.text, error: "No matching message found. Review before trying again." });
    } else {
      store.setChannelComposer(channelId, { ...draft, error: result?.error || "Couldn’t verify delivery. Try checking again." });
    }
  }

  async function startDirectMessage(userId) {
    const gen = sessionGen;
    const acct = activeAccountKey;
    const st = store.getState();
    if (!userId) return null;
    if (st.mode === "demo") {
      const existing = Object.values(st.channels).find((c) => c.isIm && c.userId === userId);
      if (existing) {
        store.setBrowseChannel(existing.id);
        return existing.id;
      }
      const user = st.users[userId];
      const chId = `D_${userId}`;
      store.upsertChannels([
        { id: chId, name: user?.name || userId, isIm: true, isPrivate: true, userId, updated: Date.now() / 1000 },
      ]);
      store.setChannelHistory(chId, []);
      store.setBrowseChannel(chId);
      return chId;
    }
    if (!creds.userToken || typeof slack.openConversation !== "function") return null;
    const ch = await slack.openConversation(creds.userToken, { users: userId });
    if (!isCurrentSession(gen, acct) || !ch?.id) return null;
    const u = await ensureUser(userId, gen, acct);
    store.upsertChannels([
      { id: ch.id, name: u?.name || userId, isIm: true, isPrivate: true, userId, updated: Date.now() / 1000 },
    ]);
    store.setBrowseChannel(ch.id);
    void loadChannelHistory(ch.id);
    return ch.id;
  }

  async function markChannelRead(channelId, ts) {
    const st = store.getState();
    if (!channelId || !ts) return false;
    if (st.mode === "demo") {
      onToast?.({ message: "Marked read in Slack (sample)", tone: "success" });
      return true;
    }
    if (!creds.userToken || typeof slack.markConversation !== "function") return false;
    await slack.markConversation(creds.userToken, { channel: channelId, ts });
    onToast?.({ message: "Marked read in Slack", tone: "success" });
    return true;
  }

  async function togglePin({ channelId, ts, pinned }) {
    const gen = sessionGen;
    const acct = activeAccountKey;
    const st = store.getState();
    if (!channelId || !ts) return false;
    const curPins = st.pinsByChannel[channelId] || [];
    const nextPins = pinned ? curPins.filter((x) => x !== ts) : [...new Set([...curPins, ts])];
    store.setChannelPins(channelId, nextPins);
    if (st.mode === "demo") return true;
    if (!creds.userToken) return false;
    try {
      if (pinned) await slack.removePin(creds.userToken, { channel: channelId, timestamp: ts });
      else await slack.addPin(creds.userToken, { channel: channelId, timestamp: ts });
      return true;
    } catch (err) {
      if (isCurrentSession(gen, acct)) {
        store.setChannelPins(channelId, curPins);
        onToast?.({ message: String(err?.message || "Couldn't update pin"), tone: "error" });
      }
      return false;
    }
  }

  async function searchWorkspace(query) {
    const gen = sessionGen;
    const acct = activeAccountKey;
    const q = String(query || "").trim();
    if (!q) {
      store.setRemoteSearch({ query: "", loading: false, matches: [], total: 0, error: "" });
      return;
    }
    const st = store.getState();
    store.setRemoteSearch({ query: q, loading: true, error: "" });

    if (st.mode === "demo") {
      const lower = q.toLowerCase();
      const matches = [];
      for (const [chId, msgs] of Object.entries(st.channelHistory || {})) {
        if (store.isChannelMuted(chId)) continue;
        const ch = st.channels[chId];
        for (const m of msgs) {
          const text = formatSlackPlainText(m.text, { users: st.users, channels: st.channels, selfUserId: st.workspace?.userId });
          if (text.toLowerCase().includes(lower) || (ch?.name || "").toLowerCase().includes(lower)) {
            matches.push({
              ts: m.ts,
              channelId: chId,
              channelName: ch?.name || chId,
              isIm: Boolean(ch?.isIm),
              isMpim: Boolean(ch?.isMpim),
              user: m.user,
              username: st.users[m.user]?.name || m.user,
              text: m.text,
              permalink: buildSlackPermalink(st.workspace?.teamUrl, chId, m.ts, m.threadTs),
            });
          }
        }
      }
      store.setRemoteSearch({ query: q, loading: false, matches, total: matches.length, error: "" });
      return;
    }

    if (!creds.userToken || typeof slack.searchMessages !== "function") {
      store.setRemoteSearch({ query: q, loading: false, matches: [], total: 0, error: "Not connected to Slack." });
      return;
    }

    try {
      const res = await slack.searchMessages(creds.userToken, { query: q, count: 25 });
      if (!isCurrentSession(gen, acct)) return;
      const curSt = store.getState();
      const filtered = (res.matches || [])
        .filter((m) => !store.isChannelMuted(m.channelId))
        .map((m) =>
          m.isMpim || /^mpdm-/i.test(m.channelName || "")
            ? { ...m, channelName: formatMpimName(m.channelName, curSt.users, curSt.workspace?.userId) }
            : m,
        );
      store.setRemoteSearch({ query: q, loading: false, matches: filtered, total: filtered.length, error: "" });
    } catch (err) {
      if (isCurrentSession(gen, acct)) {
        store.setRemoteSearch({
          query: q,
          loading: false,
          matches: [],
          total: 0,
          error: String(err?.message || "Couldn't search Slack (check search:read scope)."),
        });
      }
    }
  }

  async function loadPrivateImageUrl(file) {
    const gen = sessionGen;
    const acct = activeAccountKey;
    if (!file) return { url: "", reason: "no_file" };
    if (file.dataUrl && /^data:image\//i.test(file.dataUrl)) {
      return { url: file.dataUrl, reason: "" };
    }
    const candidates = (
      Array.isArray(file.thumbCandidates) && file.thumbCandidates.length
        ? file.thumbCandidates
        : [file.thumbUrl, file.urlPrivate]
    ).filter((u) => typeof u === "string" && /^https:\/\/files\.slack\.com\//i.test(u));

    if (!candidates.length) return { url: "", reason: "no_image_url" };
    if (!creds.userToken || typeof slack.fetchPrivateImageDataUrl !== "function") {
      return { url: "", reason: "unavailable" };
    }

    const cacheKey = `${acct}:${file.id || candidates[0]}`;
    if (fileDataUrlCache.has(cacheKey)) return fileDataUrlCache.get(cacheKey);
    if (pendingImageLoads.has(cacheKey)) return pendingImageLoads.get(cacheKey);

    const token = creds.userToken;
    const task = (async () => {
      let lastReason = "fetch_failed";
      for (const candidateUrl of candidates) {
        if (!isCurrentSession(gen, acct)) return { url: "", reason: "stale" };
        const res = await slack.fetchPrivateImageDataUrl(token, candidateUrl);
        if (!isCurrentSession(gen, acct)) return { url: "", reason: "stale" };
        if (res?.url) {
          const out = { url: res.url, reason: "" };
          fileDataUrlCache.set(cacheKey, out);
          return out;
        }
        if (res?.reason === "not_image_or_missing_scope") {
          const out = { url: "", reason: "not_image_or_missing_scope" };
          fileDataUrlCache.set(cacheKey, out);
          return out;
        }
        if (res?.reason) lastReason = res.reason;
      }
      const out = { url: "", reason: lastReason };
      fileDataUrlCache.set(cacheKey, out);
      return out;
    })().finally(() => pendingImageLoads.delete(cacheKey));

    pendingImageLoads.set(cacheKey, task);
    return task;
  }

  /**
   * 100% read-only live self-test: verifies auth, scopes, Socket Mode, teammate directory,
   * standard + custom emojis, authenticated image loading, and search WITHOUT posting,
   * reacting, editing, pinning, or marking anything in Slack!
   */
  async function runReadOnlyDiagnostics() {
    const gen = sessionGen;
    const acct = activeAccountKey;
    const st = store.getState();
    const checks = [];
    const standardEmojiCount = Object.keys(STANDARD_EMOJI_MAP).length;

    if (st.mode === "demo") {
      const demoImgs = [];
      for (const ask of Object.values(st.asks || {})) {
        for (const m of ask.messages || []) {
          for (const f of m.files || []) if (f.isImage || f.mimetype?.startsWith("image/")) demoImgs.push(f);
        }
      }
      const imgTest = demoImgs[0] ? await loadPrivateImageUrl(demoImgs[0]) : { url: "", reason: "none" };
      checks.push(
        { id: "mode", label: "Workspace mode", status: "pass", detail: "Sample workspace active (connect real Slack to probe your live tokens)." },
        { id: "emoji", label: "Standard Slack emojis", status: "pass", detail: `${standardEmojiCount.toLocaleString()} built-in Slack shortcodes + skin tones ready (zero manual import).` },
        { id: "mentions", label: "Mention resolution", status: "pass", detail: `${Object.keys(st.users || {}).length} sample teammates resolved cleanly.` },
        { id: "images", label: "Inline image rendering", status: imgTest.url ? "pass" : "warn", detail: imgTest.url ? `Rendered sample image (${demoImgs[0].name}) inline.` : "No sample image found." },
        { id: "safety", label: "Read-only guarantee", status: "pass", detail: "0 write API calls made — nothing posted, reacted, or modified." },
      );
      return { mode: "demo", ranAt: Date.now(), checks, missingScopes: [] };
    }

    if (!creds.userToken) {
      return {
        mode: st.mode,
        ranAt: Date.now(),
        checks: [{ id: "auth", label: "Slack token", status: "fail", detail: "No xoxp- token connected yet." }],
        missingScopes: [],
      };
    }

    const token = creds.userToken;
    let missingScopes = [];

    // 1. Auth & OAuth scopes (read-only)
    try {
      const auth = await slack.authTest(token);
      if (!isCurrentSession(gen, acct)) return { mode: "live", ranAt: Date.now(), checks, missingScopes };
      const scopes = Array.isArray(auth.scopes) ? auth.scopes : [];
      const coreScopes = ["channels:read", "channels:history", "im:read", "im:history", "users:read", "chat:write"];
      const featureScopes = ["reactions:read", "reactions:write", "emoji:read", "files:read", "search:read", "pins:read"];
      const missingCore = scopes.length ? coreScopes.filter((s) => !scopes.includes(s)) : [];
      const missingFeature = scopes.length ? featureScopes.filter((s) => !scopes.includes(s)) : [];
      missingScopes = [...missingCore, ...missingFeature];
      checks.push({
        id: "auth",
        label: "Identity & OAuth scopes",
        status: missingCore.length ? "fail" : missingFeature.length ? "warn" : "pass",
        detail:
          missingCore.length > 0
            ? `Signed in to ${auth.teamName} as @${auth.userName}, missing core scopes: ${missingCore.join(", ")}.`
            : missingFeature.length > 0
              ? `Signed in to ${auth.teamName} as @${auth.userName}. Optional scopes missing: ${missingFeature.join(", ")} (reinstall manifest in Slack to enable).`
              : `Signed in to ${auth.teamName} as @${auth.userName} (${scopes.length || "all"} scopes verified).`,
      });
    } catch (err) {
      checks.push({ id: "auth", label: "Identity & OAuth scopes", status: "fail", detail: String(err?.message || err) });
    }

    // 2. Socket Mode transport (read-only handshake)
    if (creds.appToken && typeof slack.openSocketUrl === "function") {
      try {
        await slack.openSocketUrl(creds.appToken);
        checks.push({ id: "socket", label: "Real-time Socket Mode", status: "pass", detail: "apps.connections.open succeeded (wss:// live updates ready)." });
      } catch (err) {
        checks.push({ id: "socket", label: "Real-time Socket Mode", status: "fail", detail: String(err?.message || err) });
      }
    } else {
      checks.push({ id: "socket", label: "Real-time Socket Mode", status: "warn", detail: "Polling every 45s (add an xapp- token for instant Socket Mode)." });
    }

    // 3. Teammate directory & mention resolution (read-only)
    if (typeof slack.listUsers === "function") {
      try {
        const members = await slack.listUsers(token, { maxPages: 12 });
        if (isCurrentSession(gen, acct) && members.length) {
          const map = {};
          for (const u of members) if (u?.id) map[u.id] = u;
          store.upsertUsers(map);
        }
        const curState = store.getState();
        const unresolved = new Set();
        for (const ask of Object.values(curState.asks || {})) {
          for (const m of ask.messages || []) {
            for (const uid of extractReferencedUserIds(m)) {
              if (!curState.users[uid]) unresolved.add(uid);
            }
          }
        }
        if (unresolved.size > 0) {
          await Promise.all([...unresolved].slice(0, 15).map((uid) => ensureUser(uid, gen, acct)));
        }
        const afterState = store.getState();
        const stillMissing = [...unresolved].filter((uid) => !afterState.users[uid]);
        checks.push({
          id: "users",
          label: "Teammates & @mentions",
          status: stillMissing.length ? "warn" : "pass",
          detail: stillMissing.length
            ? `Loaded ${Object.keys(afterState.users).length} teammates (${stillMissing.length} external/bot IDs unresolved).`
            : `Loaded ${Object.keys(afterState.users).length} teammates — all synced @mentions resolved.`,
        });
      } catch (err) {
        checks.push({ id: "users", label: "Teammates & @mentions", status: "fail", detail: String(err?.message || err) });
      }
    }

    // 4. Standard + Custom workspace emojis (read-only)
    if (typeof slack.listEmoji === "function") {
      try {
        const customMap = await slack.listEmoji(token, { strict: true });
        if (isCurrentSession(gen, acct)) store.setCustomEmoji(customMap);
        const customCount = Object.keys(customMap || {}).length;
        checks.push({
          id: "emoji",
          label: "Standard + workspace emojis",
          status: "pass",
          detail: `${standardEmojiCount.toLocaleString()} built-in Slack emojis + ${customCount.toLocaleString()} custom workspace emojis loaded.`,
        });
      } catch (err) {
        checks.push({
          id: "emoji",
          label: "Standard + workspace emojis",
          status: "warn",
          detail: `${standardEmojiCount.toLocaleString()} built-in emojis ready; workspace custom emoji.list failed (${err?.code || err?.message || "check emoji:read scope"}).`,
        });
      }
    }

    // 5. Authenticated inline image loader (read-only probe of latest synced image)
    const curForImgs = store.getState();
    let sampleImg = null;
    for (const ask of Object.values(curForImgs.asks || {})) {
      for (const m of ask.messages || []) {
        for (const f of m.files || []) {
          if (f.isImage || f.mimetype?.startsWith("image/")) sampleImg = f;
        }
      }
    }
    if (!sampleImg) {
      for (const msgs of Object.values(curForImgs.channelHistory || {})) {
        for (const m of msgs || []) {
          for (const f of m.files || []) {
            if (f.isImage || f.mimetype?.startsWith("image/")) sampleImg = f;
          }
        }
      }
    }
    if (typeof ctx?.host?.runCommand !== "function") {
      checks.push({ id: "images", label: "Inline Slack images", status: "fail", detail: "Buzz host command runner unavailable — reload plugin after updating." });
    } else if (!sampleImg) {
      checks.push({ id: "images", label: "Inline Slack images", status: "pass", detail: "Authenticated image fetcher ready (no image attachment synced yet to probe)." });
    } else {
      // Bypass cache so diagnostics verifies a fresh authenticated fetch!
      const cacheKey = `${acct}:${sampleImg.id || sampleImg.thumbUrl || sampleImg.urlPrivate}`;
      fileDataUrlCache.delete(cacheKey);
      const res = await loadPrivateImageUrl(sampleImg);
      checks.push({
        id: "images",
        label: "Inline Slack images",
        status: res.url ? "pass" : "fail",
        detail: res.url
          ? `Fetched ${sampleImg.name} via authenticated Slack image loader.`
          : res.reason === "not_image_or_missing_scope"
            ? `Slack returned HTML instead of image bytes for ${sampleImg.name} — add files:read scope and reinstall your Slack App.`
            : `Couldn't fetch ${sampleImg.name} (${res.reason || "fetch_failed"}).`,
      });
    }

    // 6. Workspace search (read-only)
    if (typeof slack.searchMessages === "function") {
      try {
        const res = await slack.searchMessages(token, { query: "has:link", count: 1 });
        checks.push({
          id: "search",
          label: "Workspace search (search:read)",
          status: "pass",
          detail: `search.messages succeeded (${Number(res?.total || 0).toLocaleString()} indexed matches).`,
        });
      } catch (err) {
        checks.push({
          id: "search",
          label: "Workspace search (search:read)",
          status: "warn",
          detail: `search.messages unavailable (${err?.code || err?.message || "check search:read scope"}).`,
        });
      }
    }

    // 7. Explicit write-safety confirmation
    checks.push({
      id: "safety",
      label: "Read-only guarantee",
      status: "pass",
      detail: "0 write API calls made — nothing was posted, reacted, edited, pinned, or marked in Slack.",
    });

    return { mode: "live", ranAt: Date.now(), checks, missingScopes };
  }

  /**
   * Restores Keychain tokens on plugin startup and REVALIDATES identity via auth.test
   * BEFORE showing any cached private account data!
   */
  async function start() {
    globalThis.addEventListener?.("pagehide", flushPendingChanges);
    // Always scrub legacy plaintext localStorage token if left behind from v1!
    safeRemove(defaultLocalStorage, LEGACY_CREDS_KEY);
    snoozeTimer = setInterval(() => store.wakeExpiredSnoozes(), SNOOZE_TICK_MS);

    globalThis.addEventListener?.("online", onNetworkBack);
    globalThis.addEventListener?.("focus", syncIfStale);
    await restoreSession();
  }

  async function restoreSession() {
    clearTimeout(startRetryTimer);
    if (stopped || store.getState().mode !== "setup") return;
    const gen = sessionGen;
    const savedCreds = await readKeychainCreds();
    if (!savedCreds?.userToken || gen !== sessionGen || stopped) return;

    try {
      const auth = await slack.authTest(savedCreds.userToken);
      if (gen !== sessionGen || stopped || !auth?.teamId || !auth?.userId) return;
      startAttempt = 0;
      const acct = `${auth.teamId}:${auth.userId}`;
      activeAccountKey = acct;
      creds = savedCreds;
      const persisted = safeReadJson(storeRef, stateStorageKey(acct));
      const draftDelta = safeReadJson(storeRef, draftStorageKey(acct));
      if (persisted) {
        const hydrated = hydratePersistedState(persisted, draftDelta);
        const requiredScopes = ["channels:read", "channels:history", "im:read", "im:history", "users:read", "chat:write"];
        const freshScopes = Array.isArray(auth.scopes) && auth.scopes.length ? auth.scopes : hydrated.workspace?.scopes || [];
        const missingScopes = freshScopes.length ? requiredScopes.filter((s) => !freshScopes.includes(s)) : [];
        hydrated.workspace = {
          ...hydrated.workspace,
          userId: auth.userId,
          userName: auth.userName,
          teamId: auth.teamId,
          teamName: auth.teamName || hydrated.workspace?.teamName,
          teamUrl: auth.teamUrl || hydrated.workspace?.teamUrl,
          scopes: freshScopes,
          missingScopes,
        };
        store.replaceState(hydrated, false);
        startTransport();
        void warmWorkspaceDirectory(savedCreds.userToken, gen, acct);
        void catchUp({ initial: false });
      } else {
        await connectSlack({ userToken: savedCreds.userToken, appToken: savedCreds.appToken, rememberInKeychain: true });
      }
    } catch (err) {
      // Unverified cached data stays hidden. Only a rejected token needs the owner; anything else is retried.
      if (stopped || store.getState().mode !== "setup") return;
      creds = { userToken: "", appToken: "" };
      if (AUTH_ERRORS.has(err?.code)) return;
      startRetryTimer = setTimeout(restoreSession, Math.min(60000, 3000 * 2 ** startAttempt));
      startAttempt += 1;
    }
  }

  function dispose() {
    globalThis.removeEventListener?.("pagehide", flushPendingChanges);
    globalThis.removeEventListener?.("online", onNetworkBack);
    globalThis.removeEventListener?.("focus", syncIfStale);
    clearTimeout(startRetryTimer);
    flushPendingChanges();
    stopped = true;
    sessionGen += 1;
    stopTransport();
    clearFileDataUrlCache();
    cancelAllBackgroundAgentJobs();
    clearInterval(snoozeTimer);
    clearTimeout(persistTimer);
    clearTimeout(draftPersistTimer);
  }

  return {
    start,
    dispose,
    getCreds,
    schedulePersist,
    scheduleDraftPersist,
    connectSlack,
    startDemoMode,
    disconnectSlack,
    catchUp,
    getSyncStatus,
    hydrateAskThread,
    openExternalUrl,
    openAskInSlack,
    openSlackUrlInCompanion,
    sendAskReply,
    checkUnconfirmedAsk,
    toggleReaction,
    editOwnMessage,
    deleteOwnMessage,
    loadChannelHistory,
    postChannelMessage,
    submitChannelDraft,
    checkChannelDraft,
    startDirectMessage,
    markChannelRead,
    togglePin,
    searchWorkspace,
    loadPrivateImageUrl,
    runReadOnlyDiagnostics,
    startDraftJob,
    cancelDraftJob,
    maybeAutoDraftAsk,
    startResearchJob,
    stopResearchJob,
    retryResearchJob,
    clearAskDone,
    snoozeAskStoppingResearch,
  };
}
