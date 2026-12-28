// Pure state engine for Slack in Buzz.
// Implements channel rules (Follow / Asks only / Mute), thread participation
// ("You replied"), one-row-per-thread deduplication, fine-grained topic subscriptions
// for fast 1,500+ row rendering, two-way reactions, edit/delete own messages,
// Channels & DMs browse state, word-level tracked-changes diff, Review pause,
// 5-second local Undo with canonical UUID attempts, Sent-banner races, and Check Slack.

import { EMOJI_SKIN_TONES, STANDARD_EMOJI_MAP } from "./emoji-data.js";
import { generateUuidV4 } from "./slack-api.js";

export const CHANNEL_RULES = {
  FOLLOW: "follow",
  ASKS: "asks",
  MUTE: "mute",
};

export const ASK_REASONS = {
  DM: "dm",
  MENTION: "mention",
  GROUP: "group",
  THREAD: "thread",
  UNTAGGED: "untagged",
};

export const REASON_LABELS = {
  dm: "Direct message",
  mention: "Mentioned you",
  group: "Group mention",
  thread: "You replied",
  untagged: "Asked you without a tag",
};

export const UNDO_WINDOW_MS = 5000;
export const SENT_BANNER_MS = 1500;
const MAX_SEEN_KEYS = 4000;

export const DEFAULT_DRAFT_VOICE_INSTRUCTIONS =
  "Reply the way I'd type it quickly in Slack: 1 or 2 short, plain sentences, answer first. No greeting, sign-off or filler.";

/** Limits that apply to every draft, even when the owner has written their own instructions. */
export const HUMAN_DRAFT_RULES = [
  "No em dashes, semicolons, bullets or bold. No 'Great question', 'Happy to', 'Thanks for flagging' or 'Let me know if'.",
  "Match how (me) writes in the thread.",
  "Don't promise work, agree to dates or state facts that aren't in the thread, draft or findings.",
].join("\n");

/**
 * Describes how the owner writes from their recent messages. Only this description reaches an agent,
 * never the messages, because drafting consent covers just the open thread.
 */
export function describeWritingStyle(messages) {
  const texts = messages.map((text) => String(text || "").replace(/<[^>]+>/g, "").trim()).filter((text) => /[a-z]/i.test(text) && !text.includes("—"));
  if (texts.length < 8) return "";
  const share = (test) => texts.filter(test).length / texts.length;
  const often = (ratio) => (ratio > 0.6 ? "usually" : ratio > 0.25 ? "sometimes" : "rarely");
  const lengths = texts.map((text) => text.split(/\s+/).length).sort((a, b) => a - b);
  return [
    `Their typical message is about ${lengths[lengths.length >> 1]} words.`,
    `They ${often(share((text) => /^[a-z]/.test(text)))} start in lowercase,`,
    `${often(share((text) => /\.$/.test(text)))} end with a full stop,`,
    `${often(share((text) => text.includes("!")))} use exclamation marks`,
    `and ${often(share((text) => /:[a-z0-9_+-]+:|\p{Extended_Pictographic}/iu.test(text)))} use emoji.`,
  ].join(" ");
}

/** Replaces the typographic punctuation people don't type in Slack. */
export function plainPunctuation(text) {
  return String(text || "")
    .replace(/(\d)\s*[–—]\s*(?=\d)/g, "$1-")
    .replace(/[ \t]*—[ \t]*|[ \t]+–[ \t]+/g, ", ")
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"');
}

export const QUICK_REACTIONS = [
  "thumbsup",
  "eyes",
  "white_check_mark",
  "raised_hands",
  "heart",
  "fire",
  "tada",
  "rocket",
  "pray",
  "joy",
  "thinking_face",
  "saluting_face",
];

/** Renders any standard Slack reaction shortcode (with optional ::skin-tone-2..6) or workspace alias to a Unicode glyph. */
export function resolveEmojiGlyph(name, customEmoji = null) {
  const raw = String(name || "").replace(/^:+|:+$/g, "");
  if (!raw) return null;
  const [base, modifier] = raw.split("::");
  if (modifier && modifier.startsWith("skin-tone-")) {
    const toneIdx = parseInt(modifier.slice("skin-tone-".length), 10) - 2;
    const variants = EMOJI_SKIN_TONES[base];
    if (variants && toneIdx >= 0 && toneIdx < variants.length) {
      return variants[toneIdx];
    }
  }
  if (STANDARD_EMOJI_MAP[base]) return STANDARD_EMOJI_MAP[base];
  const customVal = customEmoji?.[base];
  if (typeof customVal === "string" && customVal.startsWith("alias:")) {
    const aliasTarget = customVal.slice(6);
    if (aliasTarget && aliasTarget !== base) {
      return resolveEmojiGlyph(aliasTarget, null);
    }
  }
  return null;
}

/** Extracts all Slack user IDs mentioned in message text (<@U...>) and reactions. */
export function extractReferencedUserIds(msg) {
  const ids = new Set();
  if (!msg) return [];
  if (msg.user) ids.add(String(msg.user));
  const text = String(msg.text || "");
  const re = /<@([UW][A-Z0-9_]+)(?:\|[^>]*)?>/g;
  let m;
  while ((m = re.exec(text)) !== null) ids.add(m[1]);
  if (Array.isArray(msg.reactions)) {
    for (const r of msg.reactions) {
      if (Array.isArray(r?.users)) {
        for (const u of r.users) if (u) ids.add(String(u));
      }
    }
  }
  return [...ids];
}

/** Key uniquely identifying a Slack conversation or thread (one row per thread). */
export function threadKey(channelId, threadTs, messageTs, isDm) {
  if (isDm && !threadTs) return `${channelId}:dm`;
  return `${channelId}:${threadTs || messageTs}`;
}

/**
 * Returns the latest incoming message from someone else in an ask thread so
 * the ask's heading, highlight, and row preview stay anchored on the teammate's
 * ask after you send a reply (falls back to the last message for self-DMs).
 */
export function getLatestIncomingMessage(ask, selfUserId = "") {
  const msgs = Array.isArray(ask?.messages) ? ask.messages : [];
  if (!msgs.length) return null;
  if (selfUserId) {
    for (let i = msgs.length - 1; i >= 0; i--) {
      if (msgs[i]?.user !== selfUserId) return msgs[i];
    }
  }
  return msgs[msgs.length - 1];
}

function spokenFigure(raw) {
  return String(raw || "")
    .replace(/%/g, " percent")
    .replace(/^\$/, "$")
    .trim();
}

function isPastCalendarDay(tsMs, nowMs) {
  if (!tsMs || tsMs <= 0) return false;
  if (nowMs - tsMs >= 24 * 3600 * 1000) return true;
  const d1 = new Date(tsMs);
  const d2 = new Date(nowMs);
  return (
    d1.getFullYear() !== d2.getFullYear() ||
    d1.getMonth() !== d2.getMonth() ||
    d1.getDate() !== d2.getDate()
  );
}

/**
 * Extracts notable numeric figures from a draft, checks each against kept ("included" + "done")
 * research findings (both structured `findings: [{label, value}]` and plain `text`), annotates
 * draft text into accessible segments (dashed underline + screen-reader source text), and flags
 * findings from a previous day.
 */
export function verifyDraftFigures(draftText, researchNotes, nowMs = Date.now()) {
  const kept = (Array.isArray(researchNotes) ? researchNotes : []).filter(
    (n) =>
      n &&
      n.status === "done" &&
      n.included !== false &&
      (n.text || (Array.isArray(n.findings) && n.findings.length > 0)),
  );
  if (!kept.length) {
    return {
      active: false,
      total: 0,
      matched: 0,
      unmatched: [],
      builtFrom: [],
      sourceLineParts: [],
      latestAsOf: "",
      stale: false,
      staleLabel: "",
      staleNoteIds: [],
      segments: [{ type: "text", text: String(draftText || "") }],
    };
  }

  const re = /[+-]?\$?\d+(?:,\d{3})*(?:\.\d+)?(?:[ \t]*(?:%|(?:ms|s|k|m|b|x)\b))?/gi;
  const norm = s => s.replace(/[, \t]/g, "").replace(/^\+/, "").toLowerCase();
  const noteCorpus = kept.map((n) => {
    const rowsText = Array.isArray(n.findings)
      ? n.findings.map((r) => `${r.label || ""}: ${r.value || ""}`).join("\n")
      : "";
    const values = `${rowsText}\n${n.text || ""}`.match(re) || [];
    const figures = new Set(values.map(norm));
    const primarySource = n.sources?.[0]?.label || "";
    return { note: n, figures, primarySource };
  });

  const input = String(draftText || "");
  const segments = [];
  const seen = new Set();
  const unmatched = [];
  let total = 0;
  let matched = 0;
  let last = 0;
  let m;

  while ((m = re.exec(input)) !== null) {
    const raw = m[0];
    const trimmed = raw.trim();
    if (!trimmed || /^[+-]?\d$/.test(trimmed)) continue;

    if (m.index > last) segments.push({ type: "text", text: input.slice(last, m.index) });

    const nFig = norm(trimmed);
    const hit = noteCorpus.find(entry => entry.figures.has(nFig));
    const isMatch = Boolean(hit);
    const srLabel = isMatch
      ? `${spokenFigure(trimmed)}, from ${hit.note.agentName || "Research"}${hit.primarySource ? `, ${hit.primarySource}` : ""}`
      : `${spokenFigure(trimmed)}, not in your findings`;

    segments.push({ type: "figure", text: raw, matched: isMatch, srLabel });

    if (!seen.has(nFig)) {
      seen.add(nFig);
      total += 1;
      if (isMatch) matched += 1;
      else unmatched.push(trimmed);
    }
    last = re.lastIndex;
  }
  if (last < input.length) segments.push({ type: "text", text: input.slice(last) });
  if (!segments.length) segments.push({ type: "text", text: input });

  const builtFrom = [...new Set(kept.map((n) => n.agentName || "Research"))];
  const sourceLineParts = kept.map((n) => {
    const cleanRange = String(n.range || "")
      .trim()
      .replace(/^(Last|Past|This|Previous|Rolling)\b/, (m) => m.toLowerCase());
    const meta = [n.sources?.[0]?.label, cleanRange].filter(Boolean).join(", ");
    return `${n.agentName || "Research"}'s findings${meta ? ` (${meta})` : ""}`;
  });
  const latestAsOf = kept.map((n) => n.asOf).filter(Boolean).slice(-1)[0] || "";
  const staleNotes = kept.filter((n) => isPastCalendarDay(n.finishedAt, nowMs));
  const stale = staleNotes.length > 0;
  let staleLabel = "";
  if (stale) {
    const oldest = staleNotes[0];
    const diffDays = Math.floor((nowMs - (oldest.finishedAt || 0)) / (24 * 3600 * 1000));
    staleLabel =
      diffDays <= 1
        ? `Findings are from yesterday${oldest.asOf ? `, ${oldest.asOf}` : ""}`
        : `Findings are from ${new Date(oldest.finishedAt).toLocaleDateString([], { month: "short", day: "numeric" })}${oldest.asOf ? `, ${oldest.asOf}` : ""}`;
  }

  return {
    active: true,
    total,
    matched,
    unmatched,
    builtFrom,
    sourceLineParts,
    latestAsOf,
    stale,
    staleLabel,
    staleNoteIds: staleNotes.map((n) => n.id),
    segments,
  };
}

/** Word-level LCS diff for tracked changes in Polish mode (with fast prefix/suffix trim for long messages). */
export function computeWordDiff(original, revised) {
  const tok = (s) => String(s || "").match(/\S+|\s+/g) || [];
  const aFull = tok(original);
  const bFull = tok(revised);
  if (aFull.length === 0 && bFull.length === 0) return [];

  // Trim shared leading & trailing tokens so long messages with localized edits diff in <1ms!
  let start = 0;
  const minLen = Math.min(aFull.length, bFull.length);
  while (start < minLen && aFull[start] === bFull[start]) start++;
  let endA = aFull.length;
  let endB = bFull.length;
  while (endA > start && endB > start && aFull[endA - 1] === bFull[endB - 1]) {
    endA--;
    endB--;
  }

  const raw = [];
  if (start > 0) raw.push({ type: "equal", text: aFull.slice(0, start).join("") });

  const a = aFull.slice(start, endA);
  const b = bFull.slice(start, endB);
  const m = a.length;
  const n = b.length;

  if (m === 0 && n > 0) {
    raw.push({ type: "ins", text: b.join("") });
  } else if (n === 0 && m > 0) {
    raw.push({ type: "del", text: a.join("") });
  } else if (m * n > 90000) {
    if (m > 0) raw.push({ type: "del", text: a.join("") });
    if (n > 0) raw.push({ type: "ins", text: b.join("") });
  } else if (m > 0 && n > 0) {
    const dp = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1));
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (a[i] === b[j]) {
        raw.push({ type: "equal", text: a[i] });
        i++;
        j++;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        raw.push({ type: "del", text: a[i] });
        i++;
      } else {
        raw.push({ type: "ins", text: b[j] });
        j++;
      }
    }
    while (i < m) raw.push({ type: "del", text: a[i++] });
    while (j < n) raw.push({ type: "ins", text: b[j++] });
  }

  if (endA < aFull.length) raw.push({ type: "equal", text: aFull.slice(endA).join("") });

  const merged = [];
  for (const part of raw) {
    const prev = merged[merged.length - 1];
    if (prev && prev.type === part.type) prev.text += part.text;
    else merged.push({ ...part });
  }
  return merged;
}

/** Turns Slack raw group-DM slugs like "mpdm-alice.s--bob.j--piyush-1" into clean human names ("Alice, Bob"). */
export function formatMpimName(rawName, users = {}, selfUserId = "") {
  const s = String(rawName || "").trim();
  if (!/^mpdm-/i.test(s)) return s;
  const body = s.replace(/^mpdm-/i, "").replace(/-\d+$/, "");
  const handles = body.split("--").map((h) => h.trim()).filter(Boolean);
  if (!handles.length) return s;

  const byHandle = new Map();
  let selfHandle = "";
  for (const u of Object.values(users || {})) {
    if (!u) continue;
    const h = String(u.handle || "").toLowerCase();
    if (h) byHandle.set(h, u);
    if (selfUserId && u.id === selfUserId) selfHandle = h;
  }

  const labels = [];
  for (const h of handles) {
    const lower = h.toLowerCase();
    if (selfHandle && lower === selfHandle) continue;
    const u = byHandle.get(lower);
    if (u && selfUserId && u.id === selfUserId) continue;
    if (u?.name) {
      labels.push(u.name);
    } else {
      const pretty = h
        .split(/[._-]+/)
        .filter(Boolean)
        .map((p) => p.charAt(0).toUpperCase() + p.slice(1))
        .join(" ");
      labels.push(pretty || h);
    }
  }
  return labels.length ? labels.join(", ") : s;
}

/** Decodes basic Slack mrkdwn HTML entities. */
export function decodeSlackEntities(text) {
  return String(text || "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">");
}

function pushTextWithEmojis(out, rawStr, customEmoji, styleType = "text") {
  const decoded = decodeSlackEntities(rawStr);
  if (!decoded) return;
  if (!decoded.includes(":")) {
    out.push({ type: styleType, text: decoded });
    return;
  }
  const re = /:([a-z0-9_+-]+(?:::skin-tone-[2-6])?):/gi;
  let last = 0;
  let m;
  while ((m = re.exec(decoded)) !== null) {
    const code = m[1];
    const glyph = resolveEmojiGlyph(code, customEmoji);
    const customVal = !glyph ? customEmoji?.[code] : "";
    const customUrl = typeof customVal === "string" && /^https:\/\//i.test(customVal) ? customVal : "";
    if (!glyph && !customUrl) continue;
    if (m.index > last) out.push({ type: styleType, text: decoded.slice(last, m.index) });
    if (glyph) {
      out.push({ type: styleType, text: glyph });
    } else {
      out.push({ type: "emoji", name: code, url: customUrl, text: `:${code}:` });
    }
    last = re.lastIndex;
  }
  if (last < decoded.length) out.push({ type: styleType, text: decoded.slice(last) });
}

function pushFormattedText(out, rawStr, customEmoji) {
  if (!rawStr) return;
  // Parse inline `code`, *bold*, _italic_, ~strike~ with safe boundaries (never italicizes snake_case!)
  const re = /`([^`\n]+)`|(?<![A-Za-z0-9_*~])(\*[^*\n]+\*|_[^_\n]+_|~[^~\n]+~)(?![A-Za-z0-9_*~])/g;
  let last = 0;
  let m;
  while ((m = re.exec(rawStr)) !== null) {
    if (m.index > last) pushTextWithEmojis(out, rawStr.slice(last, m.index), customEmoji, "text");
    if (m[1] !== undefined) {
      out.push({ type: "code", text: decodeSlackEntities(m[1]) });
    } else if (m[2]) {
      const tok = m[2];
      const inner = tok.slice(1, -1);
      if (inner.trim()) {
        const kind = tok.startsWith("*") ? "bold" : tok.startsWith("_") ? "italic" : "strike";
        pushTextWithEmojis(out, inner, customEmoji, kind);
      } else {
        pushTextWithEmojis(out, tok, customEmoji, "text");
      }
    }
    last = re.lastIndex;
  }
  if (last < rawStr.length) pushTextWithEmojis(out, rawStr.slice(last), customEmoji, "text");
}

function parseSlackInlineChunk(chunk, out, { users, channels, selfUserId, customEmoji }) {
  const re = /<([^<>]+)>/g;
  let last = 0;
  let m;
  while ((m = re.exec(chunk)) !== null) {
    if (m.index > last) {
      pushFormattedText(out, chunk.slice(last, m.index), customEmoji);
    }
    const token = m[1];
    if (token.startsWith("@")) {
      const [idPart, labelPart] = token.slice(1).split("|");
      const name = labelPart || users[idPart]?.name || idPart;
      out.push({
        type: "mention",
        text: `@${name}`,
        isSelf: Boolean(selfUserId && idPart === selfUserId),
      });
    } else if (token.startsWith("#")) {
      const [idPart, labelPart] = token.slice(1).split("|");
      const name = labelPart || channels[idPart]?.name || idPart;
      out.push({ type: "channel", text: `#${name}` });
    } else if (token.startsWith("!subteam^")) {
      const [, labelPart] = token.split("|");
      out.push({ type: "mention", text: labelPart || "@group", isSelf: false });
    } else if (token === "!here" || token === "!channel" || token === "!everyone") {
      out.push({ type: "mention", text: `@${token.slice(1)}`, isSelf: true });
    } else if (token.startsWith("!date^")) {
      const pipeIdx = token.indexOf("|");
      const fallback = pipeIdx >= 0 ? token.slice(pipeIdx + 1) : "";
      const secMatch = token.match(/^!date\^(\d+)/);
      const formatted =
        fallback ||
        (secMatch ? new Date(Number(secMatch[1]) * 1000).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "");
      out.push({ type: "text", text: decodeSlackEntities(formatted) });
    } else if (/^mailto:/i.test(token)) {
      const [rawMail, label] = token.split("|");
      const addr = rawMail.slice(7);
      out.push({ type: "text", text: decodeSlackEntities(label || addr) });
    } else if (/^https?:\/\//i.test(token)) {
      const pipeIdx = token.indexOf("|");
      const url = pipeIdx >= 0 ? token.slice(0, pipeIdx) : token;
      const label = pipeIdx >= 0 ? token.slice(pipeIdx + 1) : "";
      out.push({ type: "link", url, text: decodeSlackEntities(label || url) });
    } else {
      pushFormattedText(out, m[0], customEmoji);
    }
    last = re.lastIndex;
  }
  if (last < chunk.length) {
    pushFormattedText(out, chunk.slice(last), customEmoji);
  }
}

/**
 * Parses Slack mrkdwn tokens into renderable segments:
 * - { type: "text" | "bold" | "italic" | "strike" | "code" | "codeblock" | "quote", text }
 * - { type: "mention", text, isSelf }
 * - { type: "channel", text }
 * - { type: "link", text, url }
 * - { type: "emoji", name, url, text }
 */
export function parseSlackText(rawText, { users = {}, channels = {}, selfUserId = "", customEmoji = {} } = {}) {
  const input = String(rawText || "");
  if (!input) return [];
  const ctx = { users, channels, selfUserId, customEmoji };
  const out = [];
  // First split fenced ```code blocks``` so Slack tokens inside code stay literal!
  const fenceRe = /```(?:\w*\n)?([\s\S]*?)```/g;
  let last = 0;
  let m;
  const parseNonCode = (segment) => {
    if (!segment) return;
    // Detect Slack blockquotes (`&gt; ` or `> ` at line start)
    const lines = segment.split("\n");
    let normalBuf = [];
    const flushNormal = () => {
      if (!normalBuf.length) return;
      parseSlackInlineChunk(normalBuf.join("\n"), out, ctx);
      normalBuf = [];
    };
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const qm = line.match(/^(?:&gt;|>)\s?(.*)$/);
      if (qm) {
        flushNormal();
        const qSegs = [];
        parseSlackInlineChunk(qm[1], qSegs, ctx);
        out.push({ type: "quote", text: qSegs.map((s) => s.text).join(""), children: qSegs });
      } else {
        normalBuf.push(line);
      }
    }
    flushNormal();
  };

  while ((m = fenceRe.exec(input)) !== null) {
    if (m.index > last) parseNonCode(input.slice(last, m.index));
    const codeBody = decodeSlackEntities(m[1]).replace(/^\n+|\n+$/g, "");
    out.push({ type: "codeblock", text: codeBody });
    last = fenceRe.lastIndex;
  }
  if (last < input.length) parseNonCode(input.slice(last));
  return out;
}

/** Converts Slack mrkdwn to plain readable preview text. */
export function formatSlackPlainText(rawText, ctx) {
  return parseSlackText(rawText, ctx)
    .map((seg) => (seg.type === "quote" || seg.type === "codeblock" ? ` ${seg.text} ` : seg.text))
    .join("")
    .replace(/\s+/g, " ")
    .trim();
}

/** Normalizes Slack message reactions array into [{ name, count, users }]. */
export function normalizeReactions(rawReactions) {
  if (!Array.isArray(rawReactions)) return [];
  const out = [];
  for (const r of rawReactions) {
    const name = String(r?.name || "").replace(/^:+|:+$/g, "");
    if (!name) continue;
    const users = Array.isArray(r.users) ? [...new Set(r.users.map(String))] : [];
    const count = Math.max(users.length, Number(r.count || 0));
    if (count > 0) out.push({ name, count, users });
  }
  return out;
}

/** Normalizes Slack message files into compact renderable descriptors. */
export function normalizeFiles(rawFiles) {
  if (!Array.isArray(rawFiles) || !rawFiles.length) return undefined;
  return rawFiles
    .filter((f) => f && (f.id || f.name || f.url_private || f.urlPrivate || f.dataUrl))
    .slice(0, 8)
    .map((f) => {
      const name = String(f.name || f.title || "Attachment");
      const mimetype = String(f.mimetype || "");
      const isImage = Boolean(
        mimetype.startsWith("image/") || /\.(png|jpe?g|gif|webp)$/i.test(name),
      );
      const candidates = [
        f.thumb_480,
        f.thumb_360,
        f.thumb_720,
        f.thumb_160,
        f.thumbUrl,
        f.url_private,
        f.urlPrivate,
        f.url_private_download,
      ]
        .filter(Boolean)
        .map(String);
      return {
        id: String(f.id || name),
        name,
        title: String(f.title || name),
        mimetype,
        isImage,
        size: Number(f.size || 0),
        urlPrivate: String(f.url_private || f.urlPrivate || f.url_private_download || ""),
        thumbUrl: candidates[0] || "",
        thumbCandidates: [...new Set(candidates)],
        dataUrl: String(f.dataUrl || ""),
        permalink: String(f.permalink || ""),
      };
    });
}

/** Normalizes Slack rich attachments (quoted/forwarded messages, link unfurls, alert cards). */
export function normalizeAttachments(rawAttachments) {
  if (!Array.isArray(rawAttachments) || !rawAttachments.length) return undefined;
  const out = [];
  for (const a of rawAttachments.slice(0, 4)) {
    if (!a || typeof a !== "object") continue;
    const authorName = String(a.author_name || a.authorName || a.service_name || a.serviceName || "").trim().slice(0, 120);
    const pretext = String(a.pretext || "").trim().slice(0, 300);
    const title = String(a.title || "").trim().slice(0, 200);
    const rawLink = String(a.title_link || a.titleLink || a.from_url || a.fromUrl || "").trim();
    const titleLink = /^https?:\/\//i.test(rawLink) ? rawLink : "";
    const text = String(a.text || "").trim().slice(0, 1200);
    const fallback = !title && !text && !pretext ? String(a.fallback || "").trim().slice(0, 300) : "";
    if (!authorName && !pretext && !title && !text && !fallback) continue;
    const rawColor = String(a.color || "").trim();
    const color = /^#?[0-9a-f]{6}$/i.test(rawColor) ? (rawColor.startsWith("#") ? rawColor : `#${rawColor}`) : "";
    out.push({ authorName, pretext, title, titleLink, text, fallback, color });
  }
  return out.length ? out : undefined;
}

/** Fast heuristic pre-filter before calling ctx.decisions for untagged asks. */
export function looksLikeUntaggedAsk(rawText, selfNames = []) {
  const plain = String(rawText || "").trim();
  if (!plain || plain.length < 8) return false;
  const lower = plain.toLowerCase();
  const names = selfNames.map((n) => String(n || "").trim().toLowerCase()).filter((n) => n.length >= 2);
  const mentionsName = names.some((name) => {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`\\b${escaped}\\b`, "i").test(lower);
  });
  if (!mentionsName) return false;
  return (
    plain.includes("?") ||
    /\b(can you|could you|would you|please|sign off|review|check|confirm|thoughts|gut check|take a look|approve|lgtm|need|needs|waiting on)\b/i.test(
      plain,
    )
  );
}

/** Detects deterministic ask reason for an incoming Slack message (excluding untagged LLM check). */
export function classifyMessageReason(
  msg,
  { channel, selfUserId, usergroupIds = new Set(), participatedThreads = new Set(), existingMessages = [], users = {} },
) {
  if (!msg || !msg.ts) return null;
  if (msg.user && msg.user === selfUserId) return null;
  if (msg.subtype && msg.subtype !== "file_share" && msg.subtype !== "thread_broadcast") return null;

  const text = String(msg.text || "");
  const explicitSelfMention = Boolean(selfUserId && text.includes(`<@${selfUserId}>`));
  const isBotSender = Boolean(msg.botId || msg.subtype === "bot_message" || (msg.user && users[msg.user]?.isBot));
  if (isBotSender && !explicitSelfMention) return null;

  const isDm = Boolean(channel?.isIm || channel?.isMpim);
  if (isDm) return { reason: ASK_REASONS.DM, why: "Direct message" };

  if (explicitSelfMention) {
    return { reason: ASK_REASONS.MENTION, why: "Tagged you directly" };
  }
  for (const ugId of usergroupIds) {
    if (text.includes(`<!subteam^${ugId}`)) {
      return { reason: ASK_REASONS.GROUP, why: "Mentioned your group" };
    }
  }
  if (msg.threadTs) {
    const tKey = `${msg.channel}:${msg.threadTs}`;
    const inSet = participatedThreads.has(tKey);
    const inHistory = existingMessages.some((m) => m.user === selfUserId);
    if (inSet || inHistory) {
      return { reason: ASK_REASONS.THREAD, why: "New reply in a thread you're in" };
    }
  }
  return null;
}

/** Formats relative wait duration like "18 min" or "2 hr". */
export function formatWaitDuration(tsSeconds, nowMs = Date.now()) {
  const diffMin = Math.max(0, Math.floor((nowMs - Number(tsSeconds || 0) * 1000) / 60000));
  if (diffMin < 1) return "Just now";
  if (diffMin < 60) return `${diffMin} min`;
  const hrs = Math.floor(diffMin / 60);
  if (hrs < 24) return `${hrs} hr`;
  const days = Math.floor(hrs / 24);
  return `${days} d`;
}

/** Formats short clock time like "2:12 PM". */
export function formatSlackTime(tsSeconds) {
  const n = Number(tsSeconds || 0);
  if (!n) return "";
  try {
    return new Date(n * 1000).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  } catch {
    return "";
  }
}

/** Formats a snooze wake timestamp like "Tomorrow, 9 AM" or "4:30 PM". */
export function formatSnoozeLabel(untilMs, nowMs = Date.now()) {
  if (!untilMs) return "";
  const d = new Date(untilMs);
  const now = new Date(nowMs);
  const time = d.toLocaleTimeString([], { hour: "numeric", minute: d.getMinutes() ? "2-digit" : undefined });
  const sameDay = d.toDateString() === now.toDateString();
  if (sameDay) return `Today, ${time}`;
  const tomorrow = new Date(nowMs + 86400000);
  if (d.toDateString() === tomorrow.toDateString()) return `Tomorrow, ${time}`;
  return d.toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" }) + `, ${time}`;
}

/** Extracts lightweight deadline hint from message text, e.g. "before 3 PM" -> "By 3 PM". */
export function extractDeadlineHint(plainText) {
  const s = String(plainText || "");
  const m = s.match(
    /\b(?:before|by|cut(?:ting)?(?:\s+the\s+build)?\s+at)\s+(\d{1,2}(?::\d{2})?\s*(?:am|pm)|(?:monday|tuesday|wednesday|thursday|friday|eod|end of day))\b/i,
  );
  if (!m) return "";
  return `By ${m[1].replace(/\b(am|pm|eod)\b/gi, (x) => x.toUpperCase())}`;
}

/** Normalizes Slack channel activity timestamps (ms or sec) into unix seconds. */
export function normalizeChannelUpdatedSec(ch, prevUpdated = 0) {
  let best = 0;
  for (const raw of [ch?.updated, ch?.latest?.ts, ch?.last_read, prevUpdated]) {
    const n = Number(raw || 0);
    if (!Number.isFinite(n) || n <= 0) continue;
    const sec = n > 1e12 ? n / 1000 : n;
    if (sec > best) best = sec;
  }
  return best;
}

const CHANNEL_GROUP_ACRONYMS = {
  ai: "AI",
  api: "API",
  ci: "CI",
  cx: "CX",
  db: "DB",
  eng: "Eng",
  gtm: "GTM",
  hr: "HR",
  ios: "iOS",
  it: "IT",
  ml: "ML",
  ops: "Ops",
  pm: "PM",
  pr: "PR",
  qa: "QA",
  sre: "SRE",
  ui: "UI",
  ux: "UX",
};
const CHANNEL_GROUP_STOPWORDS = new Set(["the", "my", "all", "new", "old"]);

function channelPrefixToken(name) {
  const clean = String(name || "").trim().toLowerCase().replace(/^#+/, "");
  const token = clean.split(/[-_\s]+/).filter(Boolean)[0] || "";
  if (token.length < 2 || !/[a-z]/.test(token) || CHANNEL_GROUP_STOPWORDS.has(token)) return "";
  return token;
}

function formatChannelGroupLabel(token) {
  if (CHANNEL_GROUP_ACRONYMS[token]) return CHANNEL_GROUP_ACRONYMS[token];
  return token.charAt(0).toUpperCase() + token.slice(1);
}

/**
 * Organizes Slack channels & DMs into clean sidebar sections:
 *  1) Direct messages (1:1 DMs) on top, sorted by recent activity then A–Z
 *  2) Group DMs next, sorted by recent activity then A–Z
 *  3) Automatic naming-prefix channel sections (>= 2 channels sharing a prefix), A–Z
 *  4) Other channels (or Channels when no prefix groups exist), A–Z
 */
export function organizeChannelSections(
  channels,
  { isMuted, query = "", channelHistory, asks, channelComposers } = {},
) {
  const all = (Array.isArray(channels) ? channels : Object.values(channels || {})).filter(
    (c) => c && c.id && !isMuted?.(c.id),
  );
  const q = String(query || "").trim().toLowerCase();
  const matchesQuery = (c) => !q || String(c.name || "").toLowerCase().includes(q);

  const activityByChannel = new Map();
  const bumpActivity = (id, raw) => {
    const n = Number(raw || 0);
    if (!id || !Number.isFinite(n) || n <= 0) return;
    const sec = n > 1e12 ? n / 1000 : n;
    if (sec > (activityByChannel.get(id) || 0)) activityByChannel.set(id, sec);
  };
  for (const ch of all) {
    bumpActivity(ch.id, normalizeChannelUpdatedSec(ch));
    const hist = channelHistory?.[ch.id];
    if (Array.isArray(hist) && hist.length) {
      bumpActivity(ch.id, hist[hist.length - 1]?.ts);
      if (hist.length > 1) bumpActivity(ch.id, hist[0]?.ts);
    }
    const comp = channelComposers?.[ch.id];
    if (comp?.text || comp?.status === "sending" || comp?.status === "unconfirmed") {
      bumpActivity(ch.id, comp.updatedAt || Date.now());
    }
  }
  for (const ask of Object.values(asks || {})) {
    if (ask?.channelId) bumpActivity(ask.channelId, ask.latestTs);
  }

  const byRecencyThenName = (a, b) => {
    const diff = (activityByChannel.get(b.id) || 0) - (activityByChannel.get(a.id) || 0);
    if (diff !== 0) return diff;
    return String(a.name || "").localeCompare(String(b.name || ""));
  };

  const dms = all.filter((c) => c.isIm && matchesQuery(c)).sort(byRecencyThenName);
  const groupDms = all.filter((c) => c.isMpim && !c.isIm && matchesQuery(c)).sort(byRecencyThenName);

  // Compute prefix groups across all unmuted channels so filtering keeps channels in their section.
  const regularAll = all.filter((c) => !c.isIm && !c.isMpim);
  const prefixCounts = new Map();
  for (const ch of regularAll) {
    const token = channelPrefixToken(ch.name);
    if (token) prefixCounts.set(token, (prefixCounts.get(token) || 0) + 1);
  }

  const grouped = new Map();
  const ungrouped = [];
  for (const ch of regularAll) {
    if (!matchesQuery(ch)) continue;
    const token = channelPrefixToken(ch.name);
    if (token && (prefixCounts.get(token) || 0) >= 2) {
      if (!grouped.has(token)) grouped.set(token, []);
      grouped.get(token).push(ch);
    } else {
      ungrouped.push(ch);
    }
  }

  const sections = [];
  if (dms.length) {
    sections.push({ id: "dms", kind: "dm", label: "Direct messages", defaultLimit: 8, channels: dms });
  }
  if (groupDms.length) {
    sections.push({ id: "group-dms", kind: "mpim", label: "Group DMs", defaultLimit: 5, channels: groupDms });
  }

  const hasNamedGroups = [...prefixCounts.values()].some((count) => count >= 2);
  const namedSections = [...grouped.entries()]
    .map(([token, list]) => {
      list.sort((a, b) => {
        const aExact = String(a.name || "").trim().toLowerCase().replace(/^#+/, "") === token;
        const bExact = String(b.name || "").trim().toLowerCase().replace(/^#+/, "") === token;
        if (aExact !== bExact) return aExact ? -1 : 1;
        return String(a.name || "").localeCompare(String(b.name || ""));
      });
      return {
        id: `group:${token}`,
        kind: "group",
        label: formatChannelGroupLabel(token),
        defaultLimit: 0,
        channels: list,
      };
    })
    .sort((a, b) => a.label.localeCompare(b.label));
  sections.push(...namedSections);

  if (ungrouped.length) {
    ungrouped.sort((a, b) => String(a.name || "").localeCompare(String(b.name || "")));
    sections.push({
      id: "other",
      kind: "other",
      label: hasNamedGroups ? "Other channels" : "Channels",
      defaultLimit: 0,
      channels: ungrouped,
    });
  }

  return sections;
}

export function isChannelWorkId(id) {
  return typeof id === "string" && id.startsWith("channel:") && id.length > 8;
}

export function channelIdFromWorkId(id) {
  return isChannelWorkId(id) ? id.slice(8) : "";
}

export function channelWorkId(channelId) {
  return channelId ? `channel:${channelId}` : "";
}

/**
 * Applies Slack mrkdwn formatting to a text range and returns `{ text, selectionStart, selectionEnd }`.
 * Supports toggleable inline styles (bold/italic/strike/code), fenced code blocks, line prefixes
 * (bullet/quote), and Slack `<url|label>` links.
 */
export function applySlackFormat(rawText, rawStart, rawEnd, kind) {
  const text = String(rawText || "");
  const start = Math.max(0, Math.min(text.length, Number(rawStart ?? text.length)));
  const end = Math.max(start, Math.min(text.length, Number(rawEnd ?? start)));
  const before = text.slice(0, start);
  const selected = text.slice(start, end);
  const after = text.slice(end);

  const inlineMarkers = { bold: "*", italic: "_", strike: "~", code: "`" };
  if (inlineMarkers[kind]) {
    const m = inlineMarkers[kind];
    if (selected.startsWith(m) && selected.endsWith(m) && selected.length >= m.length * 2) {
      const inner = selected.slice(m.length, -m.length);
      return { text: before + inner + after, selectionStart: start, selectionEnd: start + inner.length };
    }
    if (before.endsWith(m) && after.startsWith(m)) {
      const nb = before.slice(0, -m.length);
      const na = after.slice(m.length);
      return { text: nb + selected + na, selectionStart: nb.length, selectionEnd: nb.length + selected.length };
    }
    const wrapped = `${m}${selected}${m}`;
    const selStart = selected ? start + m.length : start + m.length;
    const selEnd = selected ? start + m.length + selected.length : start + m.length;
    return { text: before + wrapped + after, selectionStart: selStart, selectionEnd: selEnd };
  }

  if (kind === "codeblock") {
    const lead = before && !before.endsWith("\n") ? "\n" : "";
    const trail = after && !after.startsWith("\n") ? "\n" : "";
    const body = selected || "";
    const block = `${lead}\`\`\`\n${body}\n\`\`\`${trail}`;
    const innerStart = before.length + lead.length + 4;
    return { text: before + block + after, selectionStart: innerStart, selectionEnd: innerStart + body.length };
  }

  if (kind === "bullet" || kind === "quote") {
    const prefix = kind === "bullet" ? "• " : "> ";
    const re = kind === "bullet" ? /^(?:•\s+|-\s+)/ : /^>\s?/;
    const lineStart = text.lastIndexOf("\n", Math.max(0, start - 1)) + 1;
    const nextNl = text.indexOf("\n", end);
    const lineEnd = nextNl === -1 ? text.length : nextNl;
    const slice = text.slice(lineStart, lineEnd);
    const lines = slice.split("\n");
    const nonEmpty = lines.filter((l) => l.trim().length > 0);
    const allHave = nonEmpty.length > 0 && nonEmpty.every((l) => re.test(l));
    const transformed = lines
      .map((l) => (allHave ? l.replace(re, "") : l.trim().length > 0 || lines.length === 1 ? `${prefix}${l}` : l))
      .join("\n");
    return {
      text: text.slice(0, lineStart) + transformed + text.slice(lineEnd),
      selectionStart: lineStart,
      selectionEnd: lineStart + transformed.length,
    };
  }

  if (kind === "link") {
    const trimmed = selected.trim();
    if (/^https?:\/\/\S+$/i.test(trimmed)) {
      const rep = `<${trimmed}|link text>`;
      const labelStart = before.length + trimmed.length + 2;
      return { text: before + rep + after, selectionStart: labelStart, selectionEnd: labelStart + 9 };
    }
    const label = trimmed || "link text";
    const rep = `<https://|${label}>`;
    const urlStart = before.length + 1;
    return { text: before + rep + after, selectionStart: urlStart, selectionEnd: urlStart + 8 };
  }

  return { text, selectionStart: start, selectionEnd: end };
}

/** Creates a fresh initial plugin state. */
export function createInitialState() {
  return {
    mode: "setup", // "setup" | "live" | "demo"
    connectionState: "disconnected", // "disconnected" | "connecting" | "live" | "polling" | "reconnecting" | "error"
    connectionDetail: "",
    syncCoverage: "complete", // "complete" | "partial"
    syncing: false,
    lastSyncedAt: 0,
    workspace: null, // { userId, userName, displayName, teamId, teamName, teamUrl }
    users: {}, // userId -> { id, name, realName, handle, avatar, isBot }
    channels: {}, // channelId -> { id, name, isIm, isMpim, isPrivate, userId }
    channelRules: {}, // channelId -> "follow" | "asks" | "mute"
    channelCursors: {}, // channelId -> unix sec cursor (never advances on failed fetch!)
    threadCursors: {}, // `${channelId}:${threadTs}` -> unix sec cursor (independent of channel history cursor!)
    channelComposers: {}, // Top-level drafts and pending sends by Slack conversation.
    channelWork: {}, // channelId -> Private research/drafting workspace for top-level channel messages
    channelHistory: {}, // channelId -> Message[] (for Channels & DMs browser)
    pinsByChannel: {}, // channelId -> string[] (pinned message ts)
    customEmoji: {}, // shortcode -> https:// url
    usergroupIds: [],
    // Explicit consent flags (opt-in before sharing any Slack content with external providers/agents!)
    spotAsks: false,
    agentConsentAccepted: false,
    briefingConsentAccepted: false,
    autoDraftReplies: true,
    draftVoiceInstructions: "",
    writingStyle: "", // Derived from recent messages on each sync; never persisted.
    participatedThreads: [], // Array of `${channelId}:${threadTs}`
    asks: {}, // askId -> AskRecord
    askOrder: [], // newest-first askIds
    seenMessageTs: {}, // bounded LRU `${channelId}:${ts}` -> true
    briefingMessages: {}, // channelId -> Message[]
    briefingSummaries: {}, // channelId -> { bullets: [{ text, author, ts, channelId }], generatedAt, agentName, newestTs }
    briefingLastReadAt: {}, // channelId -> unix sec
    briefingExpanded: {}, // channelId -> boolean
    // View & interaction state
    activeTab: "needs", // "needs" | "briefing" | "channels" | "done"
    selectedAskId: null,
    browseChannelId: null,
    panelView: "list", // "list" | "detail"
    searchQuery: "",
    filterKind: "all", // "all" | "dm" | "mention" | "thread" | "untagged" | "saved" | `channel:${id}`
    remoteSearch: { query: "", loading: false, matches: [], total: 0, error: "" },
    selectedAgentPubkey: "",
    defaultResearchAgentPubkey: "", // "" = follow starred Buzz Bestie automatically
    originTarget: null,
    originLabel: "",
    clearedCount: 0,
    totalSessionAsks: 0,
    nextAttemptSeq: 1,
    activeUndoToasts: {},
  };
}

/** Builds a clean, company-free offline sample dataset so the user can test every 1:1 Slack flow immediately. */
export function buildDemoState(nowMs = Date.now()) {
  const s = createInitialState();
  const nowSec = Math.floor(nowMs / 1000);
  s.mode = "demo";
  s.connectionState = "live";
  s.connectionDetail = "Sample workspace";
  s.workspace = {
    userId: "U_SELF",
    userName: "you",
    displayName: "Piyush",
    teamId: "T_DEMO",
    teamName: "Lumen Labs (Sample)",
    teamUrl: "https://slack.com/",
  };
  s.users = {
    U_SELF: { id: "U_SELF", name: "Piyush", realName: "Piyush Agarwal", handle: "piyush", avatar: "" },
    U_MAYA: { id: "U_MAYA", name: "Maya Chen", realName: "Maya Chen", handle: "maya", avatar: "" },
    U_SAM: { id: "U_SAM", name: "Sam Okafor", realName: "Sam Okafor", handle: "sam", avatar: "" },
    U_JORDAN: { id: "U_JORDAN", name: "Jordan Ruiz", realName: "Jordan Ruiz", handle: "jordan", avatar: "" },
    U_PRIYA: { id: "U_PRIYA", name: "Priya Nair", realName: "Priya Nair", handle: "priya", avatar: "" },
    U_OMAR: { id: "U_OMAR", name: "Omar Haddad", realName: "Omar Haddad", handle: "omar", avatar: "" },
  };
  s.channels = {
    C_REL: { id: "C_REL", name: "releases", isIm: false, isMpim: false, isPrivate: false },
    C_ENG: { id: "C_ENG", name: "eng-mobile", isIm: false, isMpim: false, isPrivate: false },
    C_DES: { id: "C_DES", name: "design-crit", isIm: false, isMpim: false, isPrivate: false },
    C_INC: { id: "C_INC", name: "incidents", isIm: false, isMpim: false, isPrivate: false },
    C_NOISE: { id: "C_NOISE", name: "build-bots", isIm: false, isMpim: false, isPrivate: false },
    D_JORDAN: { id: "D_JORDAN", name: "Jordan Ruiz", isIm: true, isMpim: false, isPrivate: true, userId: "U_JORDAN" },
  };
  s.channelRules = {
    C_REL: CHANNEL_RULES.FOLLOW,
    C_ENG: CHANNEL_RULES.ASKS,
    C_DES: CHANNEL_RULES.FOLLOW,
    C_INC: CHANNEL_RULES.ASKS,
    C_NOISE: CHANNEL_RULES.MUTE,
  };
  s.usergroupIds = ["S_MOBILE"];
  s.participatedThreads = [`C_ENG:${nowSec - 7200}.000100`];
  s.browseChannelId = "C_REL";

  const makeAsk = ({ id, channelId, threadTs, reason, why, messages, deadline = "", saved = false, snoozedUntil = 0 }) => {
    const latest = messages[messages.length - 1];
    return {
      id,
      channelId,
      threadTs,
      rootTs: messages[0].ts,
      reason,
      why,
      deadline,
      messages,
      pendingReplies: [],
      latestTs: latest.ts,
      latestUserId: latest.user,
      status: snoozedUntil ? "snoozed" : "open",
      doneOutcome: null,
      doneAt: 0,
      doneLatestTs: "",
      snoozedUntil,
      saved,
      isNew: false,
      unconfirmed: false,
      draft: "",
      originalDraft: "",
      draftVersion: 0,
      replyBroadcast: false,
      privateDraft: null,
      sendState: null,
    };
  };

  const t1 = `${nowSec - 2400}.000100`;
  const t2 = `${nowSec - 3000}.000100`;
  const t3 = `${nowSec - 7200}.000100`;
  const t4 = `${nowSec - 4800}.000100`;

  const asks = [
    makeAsk({
      id: `C_REL:${t1}`,
      channelId: "C_REL",
      threadTs: t1,
      reason: ASK_REASONS.MENTION,
      why: "Tagged you directly",
      deadline: "By 3:00 PM",
      messages: [
        {
          ts: t1,
          channel: "C_REL",
          threadTs: t1,
          user: "U_MAYA",
          text: "Release notes for 4.2 are ready for review: offline mode, faster sign-in, and updated search.",
          reactions: [
            { name: "rocket", count: 2, users: ["U_SAM", "U_PRIYA"] },
            { name: "heavy_plus_sign", count: 1, users: ["U_JORDAN"] },
          ],
          files: [
            {
              id: "F_DEMO_IMG",
              name: "release-preview.png",
              title: "Release 4.2 preview",
              mimetype: "image/png",
              isImage: true,
              dataUrl:
                "data:image/svg+xml;utf8," +
                encodeURIComponent(
                  '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="160" viewBox="0 0 320 160"><rect width="320" height="160" rx="12" fill="#182230"/><rect x="18" y="18" width="284" height="28" rx="6" fill="#253447"/><circle cx="34" cy="32" r="5" fill="#2EB67D"/><rect x="48" y="28" width="120" height="8" rx="4" fill="#9BB3CD"/><rect x="18" y="60" width="134" height="82" rx="8" fill="#213042"/><rect x="166" y="60" width="136" height="82" rx="8" fill="#213042"/><text x="34" y="95" fill="#E8F1FA" font-family="system-ui,sans-serif" font-size="13" font-weight="600">4.2 Release Preview</text><text x="34" y="116" fill="#8FA8C4" font-family="system-ui,sans-serif" font-size="11">iOS QA green · 0 crashes</text><text x="182" y="95" fill="#2EB67D" font-family="system-ui,sans-serif" font-size="18" font-weight="700">99.98%</text><text x="182" y="116" fill="#8FA8C4" font-family="system-ui,sans-serif" font-size="11">Crash-free sessions</text></svg>',
                ),
            },
          ],
        },
        {
          ts: `${nowSec - 1500}.000200`,
          channel: "C_REL",
          threadTs: t1,
          user: "U_SAM",
          text: "iOS QA passed. Android has one flaky test left, rerunning now.",
          reactions: [{ name: "eyes", count: 1, users: ["U_MAYA"] }],
        },
        {
          ts: `${nowSec - 1080}.000300`,
          channel: "C_REL",
          threadTs: t1,
          user: "U_MAYA",
          text: "<@U_SELF> can you sign off on the notes? We cut the build at 3 PM.",
          reactions: [],
        },
      ],
    }),
    makeAsk({
      id: "D_JORDAN:dm",
      channelId: "D_JORDAN",
      threadTs: "",
      reason: ASK_REASONS.DM,
      why: "Direct message",
      messages: [
        {
          ts: `${nowSec - 2600}.000100`,
          channel: "D_JORDAN",
          threadTs: "",
          user: "U_JORDAN",
          text: "hey! the onboarding experiment finished overnight",
          reactions: [{ name: "tada", count: 1, users: ["U_JORDAN"] }],
        },
        {
          ts: `${nowSec - 2520}.000200`,
          channel: "D_JORDAN",
          threadTs: "",
          user: "U_JORDAN",
          text: "do you have 15 min tomorrow to walk through the results? morning works best for me",
          reactions: [],
        },
      ],
    }),
    makeAsk({
      id: `C_ENG:${t3}`,
      channelId: "C_ENG",
      threadTs: t3,
      reason: ASK_REASONS.THREAD,
      why: "New reply in a thread you're in",
      messages: [
        {
          ts: t3,
          channel: "C_ENG",
          threadTs: t3,
          user: "U_JORDAN",
          text: "Seeing a crash on sign-out in 4.1.2. Is anyone else hitting it?",
          reactions: [],
        },
        {
          ts: `${nowSec - 6200}.000200`,
          channel: "C_ENG",
          threadTs: t3,
          user: "U_SELF",
          text: "Found it: the crash is the photo list reloading during sign-out.",
          reactions: [{ name: "fire", count: 2, users: ["U_JORDAN", "U_SAM"] }],
        },
        {
          ts: `${nowSec - 3900}.000300`,
          channel: "C_ENG",
          threadTs: t3,
          user: "U_SAM",
          text: "Fix is merged on main. Should it go out as a 4.1.3 hotfix or wait for 4.2 on Thursday?",
          reactions: [{ name: "thumbsup", count: 1, users: ["U_JORDAN"] }],
        },
      ],
    }),
    makeAsk({
      id: `C_DES:${t4}`,
      channelId: "C_DES",
      threadTs: t4,
      reason: ASK_REASONS.UNTAGGED,
      why: "Named you and asked for a gut check",
      deadline: "By Thursday",
      saved: true,
      messages: [
        {
          ts: t4,
          channel: "C_DES",
          threadTs: t4,
          user: "U_PRIYA",
          text: "Would love a gut check from Piyush before Thursday's crit, since it touches onboarding empty states.",
          reactions: [],
        },
      ],
    }),
    makeAsk({
      id: `C_INC:${t2}`,
      channelId: "C_INC",
      threadTs: t2,
      reason: ASK_REASONS.GROUP,
      why: "Mentioned @mobile-team",
      messages: [
        {
          ts: t2,
          channel: "C_INC",
          threadTs: t2,
          user: "U_OMAR",
          text: "<!subteam^S_MOBILE|@mobile-team> is anyone able to confirm the login error spike is resolved? Support tickets slowed down.",
          reactions: [],
        },
      ],
    }),
  ];

  for (const ask of asks) {
    s.asks[ask.id] = ask;
    s.askOrder.push(ask.id);
    for (const m of ask.messages) s.seenMessageTs[`${ask.channelId}:${m.ts}`] = true;
  }

  s.briefingMessages = {
    C_REL: [
      { ts: `${nowSec - 5000}.000100`, channel: "C_REL", user: "U_MAYA", text: "4.2 branch is cut. Train leaves Thursday.", reactions: [{ name: "rocket", count: 3, users: ["U_SAM", "U_JORDAN", "U_PRIYA"] }] },
      { ts: `${nowSec - 3200}.000100`, channel: "C_REL", user: "U_JORDAN", text: "Feature flags for the new search are set to 10% for launch.", reactions: [] },
      { ts: `${nowSec - 1500}.000200`, channel: "C_REL", user: "U_SAM", text: "iOS QA passed. Android has one flaky test left, rerunning now.", reactions: [] },
    ],
    C_DES: [
      { ts: `${nowSec - 4900}.000100`, channel: "C_DES", user: "U_PRIYA", text: "Shared three empty-state directions: playful, calm, and illustrated.", reactions: [{ name: "sparkles", count: 2, users: ["U_MAYA", "U_JORDAN"] }] },
      { ts: `${nowSec - 4200}.000100`, channel: "C_DES", user: "U_JORDAN", text: "Leaning toward the calm direction — final call at Thursday's crit.", reactions: [] },
    ],
  };

  s.channelHistory = {
    C_REL: [
      ...s.briefingMessages.C_REL,
      asks[0].messages[0],
    ],
    C_ENG: [asks[2].messages[0]],
    C_DES: [...s.briefingMessages.C_DES, asks[3].messages[0]],
    C_INC: [asks[4].messages[0]],
    D_JORDAN: [...asks[1].messages],
  };
  s.pinsByChannel = {
    C_REL: [t1],
  };

  s.selectedAskId = asks[0].id;
  s.totalSessionAsks = asks.length;
  return s;
}

/**
 * Pure store managing all Slack-in-Buzz state transitions, topic subscriptions, and timers cleanly.
 * Topic subscriptions keep draft editing O(1) even with 1,500+ asks in the inbox!
 */
export function createSlackStore({
  initialState,
  now = () => Date.now(),
  onToast,
  onNotify,
  onSchedulePersist,
  onScheduleDraftPersist,
} = {}) {
  let state = initialState || createInitialState();
  const listeners = new Set();
  const topicListeners = new Map(); // topic -> Set<fn>
  const versions = { global: 0, list: 0, ui: 0, briefing: 0, channels: 0 };
  const askVersions = new Map(); // askId -> number
  const draftVersions = new Map(); // askId -> number
  const searchHaystackCache = new Map(); // askId -> { sig, text }
  const seenQueue = Object.keys(state.seenMessageTs || {});
  const undoTimers = new Map(); // attemptId -> timer handle
  const sentTimers = new Map(); // attemptId -> timer handle

  function markSeen(key) {
    if (!key || state.seenMessageTs[key]) return;
    state.seenMessageTs[key] = true;
    seenQueue.push(key);
    while (seenQueue.length > MAX_SEEN_KEYS) {
      const oldest = seenQueue.shift();
      if (oldest) delete state.seenMessageTs[oldest];
    }
  }

  function bumpTopic(topic) {
    if (topic === "list" || topic === "ui" || topic === "briefing" || topic === "channels") {
      versions[topic] += 1;
    } else if (topic.startsWith("ask:")) {
      const id = topic.slice(4);
      askVersions.set(id, (askVersions.get(id) || 0) + 1);
    } else if (topic.startsWith("draft:")) {
      const id = topic.slice(6);
      draftVersions.set(id, (draftVersions.get(id) || 0) + 1);
    }
  }

  function notifyTopics(topics, { persist = false, draftOnly = false, immediate = false } = {}) {
    versions.global += 1;
    const called = new Set();
    for (const topic of topics) {
      bumpTopic(topic);
      const set = topicListeners.get(topic);
      if (!set) continue;
      for (const fn of [...set]) {
        if (called.has(fn)) continue;
        called.add(fn);
        try { fn(); } catch {}
      }
    }
    if (!draftOnly) {
      for (const fn of [...listeners]) {
        if (called.has(fn)) continue;
        called.add(fn);
        try { fn(); } catch {}
      }
    } else {
      // Backwards-compatible: notify global subscribers only if no topic subscribers exist.
      for (const fn of [...listeners]) {
        if (called.has(fn)) continue;
        called.add(fn);
        try { fn(); } catch {}
      }
    }
    if (draftOnly) {
      try {
        if (onScheduleDraftPersist) onScheduleDraftPersist(state);
        else if (persist) onSchedulePersist?.(state);
      } catch {}
    } else if (persist) {
      try { onSchedulePersist?.(state, immediate); } catch {}
    }
  }

  function emit(persist = false, topics = ["list", "ui", "briefing", "channels"]) {
    notifyTopics(topics, { persist });
  }

  function getState() {
    return state;
  }

  function getVersion(topic = "global") {
    if (topic === "global") return versions.global;
    if (topic === "list" || topic === "ui" || topic === "briefing" || topic === "channels") {
      return versions[topic];
    }
    if (topic.startsWith("ask:")) return askVersions.get(topic.slice(4)) || 0;
    if (topic.startsWith("draft:")) return draftVersions.get(topic.slice(6)) || 0;
    return versions.global;
  }

  function subscribe(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  function subscribeTopic(topic, fn) {
    if (!topicListeners.has(topic)) topicListeners.set(topic, new Set());
    topicListeners.get(topic).add(fn);
    return () => {
      const set = topicListeners.get(topic);
      if (set) {
        set.delete(fn);
        if (set.size === 0) topicListeners.delete(topic);
      }
    };
  }

  function getAccountKey() {
    const ws = state.workspace;
    return ws?.teamId && ws?.userId ? `${ws.teamId}:${ws.userId}` : state.mode;
  }

  function getChannelRule(channelId) {
    const ch = state.channels[channelId];
    if (ch?.isIm || ch?.isMpim) return CHANNEL_RULES.ASKS;
    return state.channelRules[channelId] || CHANNEL_RULES.ASKS;
  }

  function isChannelMuted(channelId) {
    const ch = state.channels[channelId];
    if (ch?.isIm || ch?.isMpim) return false;
    return getChannelRule(channelId) === CHANNEL_RULES.MUTE;
  }

  function getOpenAsks({ includeSnoozed = false } = {}) {
    const list = [];
    for (const id of state.askOrder) {
      const a = state.asks[id];
      if (!a) continue;
      if (isChannelMuted(a.channelId)) continue;
      if (a.status === "open") list.push(a);
      else if (includeSnoozed && a.status === "snoozed") list.push(a);
    }
    return list;
  }

  function getSnoozedAsks() {
    const list = [];
    for (const id of state.askOrder) {
      const a = state.asks[id];
      if (!a || isChannelMuted(a.channelId)) continue;
      if (a.status === "snoozed") list.push(a);
    }
    return list;
  }

  function getDoneAsks() {
    const list = [];
    for (const id of state.askOrder) {
      const a = state.asks[id];
      if (!a || isChannelMuted(a.channelId)) continue;
      if (a.status === "done") list.push(a);
    }
    list.sort((a, b) => (b.doneAt || 0) - (a.doneAt || 0));
    return list;
  }

  /** Visible-only progress counts (excludes muted channels and accurately reflects reopened asks). */
  function getProgressCounts() {
    let open = 0;
    let done = 0;
    for (const id of state.askOrder) {
      const a = state.asks[id];
      if (!a || isChannelMuted(a.channelId)) continue;
      if (a.status === "open") open += 1;
      else if (a.status === "done") done += 1;
    }
    return { cleared: done, open, total: open + done };
  }

  function getAskHaystack(ask) {
    const ch = state.channels[ask.channelId];
    const sender = state.users[ask.latestUserId]?.name || "";
    const sig = `${ask.latestTs}|${ask.messages.length}|${ask.why || ""}|${sender}|${ch?.name || ""}`;
    const cached = searchHaystackCache.get(ask.id);
    if (cached && cached.sig === sig) return cached.text;
    const ctxMap = { users: state.users, channels: state.channels, selfUserId: state.workspace?.userId };
    const text = [
      ch?.name || "",
      sender,
      ask.why || "",
      ...ask.messages.map((m) => `${state.users[m.user]?.name || ""} ${formatSlackPlainText(m.text, ctxMap)}`),
    ]
      .join(" ")
      .toLowerCase();
    searchHaystackCache.set(ask.id, { sig, text });
    return text;
  }

  function getFilteredAsks() {
    const q = state.searchQuery.trim().toLowerCase();
    const fk = state.filterKind;
    return getOpenAsks().filter((ask) => {
      if (fk === "dm" && ask.reason !== ASK_REASONS.DM) return false;
      if (fk === "mention" && ask.reason !== ASK_REASONS.MENTION && ask.reason !== ASK_REASONS.GROUP) return false;
      if (fk === "thread" && ask.reason !== ASK_REASONS.THREAD) return false;
      if (fk === "untagged" && ask.reason !== ASK_REASONS.UNTAGGED) return false;
      if (fk === "saved" && !ask.saved) return false;
      if (fk.startsWith("channel:") && ask.channelId !== fk.slice(8)) return false;
      if (q) {
        const hay = getAskHaystack(ask);
        const draftLower = (ask.draft || "").toLowerCase();
        if (!hay.includes(q) && !draftLower.includes(q)) return false;
      }
      return true;
    });
  }

  function getFollowedChannels() {
    return Object.values(state.channels)
      .filter((c) => !c.isIm && !c.isMpim && getChannelRule(c.id) === CHANNEL_RULES.FOLLOW)
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  function getUnreadBriefingMessages(channelId) {
    const msgs = state.briefingMessages[channelId] || [];
    const lastRead = state.briefingLastReadAt[channelId] || 0;
    return msgs.filter((m) => Number(m.ts || 0) > lastRead);
  }

  function getUnreadBriefingChannels() {
    return getFollowedChannels().filter((ch) => getUnreadBriefingMessages(ch.id).length > 0);
  }

  function recordParticipation(channelId, threadTs) {
    if (!channelId || !threadTs) return;
    const key = `${channelId}:${threadTs}`;
    const existing = state.participatedThreads;
    if (existing[existing.length - 1] === key) return;
    const filtered = existing.includes(key) ? existing.filter((k) => k !== key) : existing;
    state.participatedThreads = [...filtered, key].slice(-500);
  }

  function ensureValidSelection() {
    const open = getOpenAsks();
    if (state.selectedAskId) {
      const cur = state.asks[state.selectedAskId];
      if (cur && cur.status === "open" && !isChannelMuted(cur.channelId)) return;
    }
    state.selectedAskId = open[0]?.id || null;
  }

  function normalizeIncomingMessage(rawMsg, channelId) {
    return {
      ts: String(rawMsg.ts),
      threadTs: rawMsg.thread_ts ? String(rawMsg.thread_ts) : rawMsg.threadTs ? String(rawMsg.threadTs) : "",
      channel: channelId,
      user: rawMsg.user || "",
      botId: rawMsg.bot_id || rawMsg.botId || "",
      text: String(rawMsg.text || ""),
      subtype: rawMsg.subtype || "",
      edited: Boolean(rawMsg.edited),
      replyCount: Number(rawMsg.reply_count ?? rawMsg.replyCount ?? 0),
      files: normalizeFiles(rawMsg.files),
      attachments: normalizeAttachments(rawMsg.attachments),
      reactions: normalizeReactions(rawMsg.reactions),
    };
  }

  function appendMessageDedup(messages, msg) {
    const existsIdx = messages.findIndex((m) => m.ts === msg.ts);
    if (existsIdx >= 0) {
      const prev = messages[existsIdx];
      const next = [...messages];
      next[existsIdx] = {
        ...prev,
        ...msg,
        replyCount: Math.max(Number(prev.replyCount || 0), Number(msg.replyCount || 0)),
        reactions: msg.reactions?.length ? msg.reactions : prev.reactions || [],
        files: msg.files || prev.files,
        attachments: msg.attachments || prev.attachments,
      };
      return next;
    }
    const next = [...messages, msg];
    next.sort((a, b) => Number(a.ts) - Number(b.ts));
    return next;
  }

  function ensureChannelForEvent(rawMsg) {
    const channelId = rawMsg.channel;
    if (!channelId) return null;
    if (state.channels[channelId]) return state.channels[channelId];
    const ct = String(rawMsg.channel_type || "").toLowerCase();
    const isIm = ct === "im" || (!ct && channelId.startsWith("D"));
    const isMpim = ct === "mpim";
    const isPrivate = isIm || isMpim || ct === "group" || channelId.startsWith("G");
    const senderName = rawMsg.user && state.users[rawMsg.user]?.name;
    const ch = {
      id: channelId,
      name: isIm ? senderName || rawMsg.user || "Direct message" : channelId,
      isIm,
      isMpim,
      isPrivate,
      userId: isIm ? rawMsg.user || "" : "",
    };
    state.channels = { ...state.channels, [channelId]: ch };
    return ch;
  }

  function canSendNow(askId) {
    const ask = state.asks[askId];
    if (!ask) return { ok: false, reason: "Conversation not found." };
    if (state.connectionState !== "live" && state.connectionState !== "polling") {
      return { ok: false, reason: "Slack is disconnected. Your draft is saved." };
    }
    const ss = ask.sendState;
    if (!ss || ss.phase !== "review") {
      return { ok: false, reason: "Open Review before sending." };
    }
    if (ss.destination?.accountKey && ss.destination.accountKey !== getAccountKey()) {
      return { ok: false, reason: "Slack account changed. Edit and review your reply again." };
    }
    if (ss.reviewPaused || (ask.pendingReplies || []).length > 0) {
      return { ok: false, reason: "A new reply arrived while you were reviewing." };
    }
    if (!String(ss.text || "").trim()) {
      return { ok: false, reason: "Write a reply before sending." };
    }
    return { ok: true };
  }

  function updateHeldReply(ask, ts, edited) {
    const held = ask.pendingReplies?.find((m) => m.ts === ts);
    if (!held) return false;
    if (edited && (edited.text == null || edited.text === held.text)) return true;
    ask.pendingReplies = edited
      ? ask.pendingReplies.map((m) => m === held ? { ...m, text: String(edited.text), edited: true } : m)
      : ask.pendingReplies.filter((m) => m !== held);
    if (ask.sendState?.phase === "review") {
      ask.sendState.reviewPaused = ask.pendingReplies.length > 0;
      // An update based on the old text must not acknowledge the edited reply.
      if (ask.draftJob?.mode === "update") ask.draftJob = null;
    }
    notifyTopics([`ask:${ask.id}`, `draft:${ask.id}`, "list"], { persist: true });
    return true;
  }

  function handleMessageEdit(rawMsg) {
    const channelId = rawMsg.channel;
    const edited = rawMsg.message;
    if (!channelId || !edited?.ts) return { status: "ignored", reason: "invalid_edit" };
    const ts = String(edited.ts);
    const threadTs = edited.thread_ts ? String(edited.thread_ts) : "";
    const selfUserId = state.workspace?.userId || "";
    const chMeta = state.channels[channelId];
    const isDm = Boolean(chMeta?.isIm || chMeta?.isMpim);
    // Slack emits message_changed on parent messages whenever reply_count increments (with edited.edited unset!).
    const wasTextEdited = Boolean(edited.edited);
    const nextReplyCount = edited.reply_count !== undefined ? Number(edited.reply_count || 0) : undefined;
    if (!isDm && selfUserId && Array.isArray(edited.reply_users) && edited.reply_users.includes(selfUserId)) {
      recordParticipation(channelId, threadTs || ts);
    }
    let touched = false;

    for (const ask of Object.values(state.asks)) {
      if (ask.channelId !== channelId) continue;
      if (updateHeldReply(ask, ts, edited)) touched = true;
      const idx = ask.messages.findIndex((m) => m.ts === ts);
      if (idx >= 0) {
        const prev = ask.messages[idx];
        const nextText = String(edited.text ?? prev.text ?? "");
        const next = [...ask.messages];
        next[idx] = {
          ...prev,
          text: nextText,
          edited: Boolean(prev.edited || wasTextEdited || nextText !== prev.text),
          ...(nextReplyCount !== undefined ? { replyCount: Math.max(Number(prev.replyCount || 0), nextReplyCount) } : {}),
        };
        ask.messages = next;
        searchHaystackCache.delete(ask.id);
        notifyTopics(["list", `ask:${ask.id}`], { persist: true });
        touched = true;
      }
    }

    if (state.channelHistory[channelId]) {
      const idx = state.channelHistory[channelId].findIndex((m) => m.ts === ts);
      if (idx >= 0) {
        const prev = state.channelHistory[channelId][idx];
        const nextText = String(edited.text ?? prev.text ?? "");
        const next = [...state.channelHistory[channelId]];
        next[idx] = {
          ...prev,
          text: nextText,
          edited: Boolean(prev.edited || wasTextEdited || nextText !== prev.text),
          ...(nextReplyCount !== undefined ? { replyCount: Math.max(Number(prev.replyCount || 0), nextReplyCount) } : {}),
        };
        state.channelHistory = { ...state.channelHistory, [channelId]: next };
        notifyTopics(["channels"], { persist: false });
      }
    }

    // If a real text edit newly added @self or @group on a previously ignored message, promote it as an ask!
    if (!touched && wasTextEdited) {
      delete state.seenMessageTs[`${channelId}:${ts}`];
      return receiveMessage(
        {
          channel: channelId,
          channel_type: rawMsg.channel_type,
          ts,
          thread_ts: threadTs,
          user: edited.user || "",
          text: String(edited.text || ""),
          edited: true,
        },
        { isLive: true },
      );
    }
    return { status: "edited" };
  }

  function handleMessageDelete(rawMsg) {
    const channelId = rawMsg.channel;
    const deletedTs = String(rawMsg.deleted_ts || rawMsg.previous_message?.ts || "");
    if (!channelId || !deletedTs) return { status: "ignored", reason: "invalid_delete" };
    const selfUserId = state.workspace?.userId || "";
    let changed = false;

    for (const ask of Object.values(state.asks)) {
      if (ask.channelId !== channelId) continue;
      if (updateHeldReply(ask, deletedTs, null)) changed = true;
      const beforeLen = ask.messages.length;
      const remaining = ask.messages.filter((m) => m.ts !== deletedTs);
      if (remaining.length !== beforeLen) {
        ask.messages = remaining;
        searchHaystackCache.delete(ask.id);
        changed = true;
        const hasOtherMsg = remaining.some((m) => m.user && m.user !== selfUserId);
        if (!hasOtherMsg && ask.status === "open" && !ask.sendState) {
          ask.status = "done";
          ask.doneOutcome = "cleared";
          ask.doneAt = now();
          ask.doneLatestTs = ask.latestTs;
        } else if (remaining.length > 0) {
          const last = remaining[remaining.length - 1];
          ask.latestTs = last.ts;
          ask.latestUserId = last.user;
        }
        notifyTopics(["list", `ask:${ask.id}`, "ui"], { persist: true });
      }
    }

    if (state.channelHistory[channelId]) {
      const next = state.channelHistory[channelId].filter((m) => m.ts !== deletedTs);
      if (next.length !== state.channelHistory[channelId].length) {
        state.channelHistory = { ...state.channelHistory, [channelId]: next };
        notifyTopics(["channels"], { persist: false });
      }
    }

    if (changed) ensureValidSelection();
    return { status: changed ? "deleted" : "ignored" };
  }

  /**
   * Handles a live or synced Slack message event.
   * Implements EVERY v4 rule: Mute, Snooze, Done high-water mark, own-reply auto-clear,
   * dynamic DM discovery, Review pause, Undo race, and Sent-banner race!
   */
  function receiveMessage(rawMsg, { untaggedWhy = "", isLive = true, threadRootMsg = null } = {}) {
    if (!rawMsg || !rawMsg.channel) return { status: "ignored", reason: "invalid" };
    if (rawMsg.subtype === "message_changed") return handleMessageEdit(rawMsg);
    if (rawMsg.subtype === "message_deleted") return handleMessageDelete(rawMsg);
    if (!rawMsg.ts) return { status: "ignored", reason: "invalid" };

    const channelId = rawMsg.channel;
    const msgKey = `${channelId}:${rawMsg.ts}`;
    if (state.seenMessageTs[msgKey]) return { status: "ignored", reason: "duplicate" };

    const channel = ensureChannelForEvent(rawMsg);
    const isDm = Boolean(channel?.isIm || channel?.isMpim);
    const selfUserId = state.workspace?.userId || "";
    const msg = normalizeIncomingMessage(rawMsg, channelId);

    // Keep channelHistory updated for Channels & DMs browser when top-level message arrives
    if (!msg.threadTs || msg.threadTs === msg.ts) {
      if (state.channelHistory[channelId]) {
        state.channelHistory = {
          ...state.channelHistory,
          [channelId]: appendMessageDedup(state.channelHistory[channelId], msg).slice(-100),
        };
        notifyTopics(["channels"], { persist: false });
      }
    }

    // Own message (sent from Slack Desktop/mobile or mirrored back):
    // Remember participation for BOTH threads you started (top-level post!) AND threads you replied in,
    // and automatically clear an open ask if it answers the latest message!
    if (msg.user && msg.user === selfUserId) {
      markSeen(msgKey);
      if (!isDm) recordParticipation(channelId, msg.threadTs || msg.ts);
      const k = threadKey(channelId, msg.threadTs, msg.ts, isDm);
      const existing = state.asks[k];
      if (existing) {
        existing.messages = appendMessageDedup(existing.messages, msg);
        searchHaystackCache.delete(existing.id);
        const newerThanLatest = Number(msg.ts) > Number(existing.latestTs || 0);
        if (
          newerThanLatest &&
          existing.status === "open" &&
          !existing.sendState &&
          !existing.draft?.trim()
        ) {
          existing.status = "done";
          existing.doneOutcome = "replied";
          existing.doneAt = Math.max(now(), Math.floor(Number(msg.ts) * 1000));
          existing.doneLatestTs = msg.ts;
          existing.isNew = false;
          existing.draft = "";
          existing.originalDraft = "";
          existing.privateDraft = null;
          advanceSelectionFrom(existing.id);
          notifyTopics(["list", "ui", `ask:${existing.id}`], { persist: true });
        } else {
          notifyTopics([`ask:${existing.id}`], { persist: true });
        }
      }
      return { status: "ignored", reason: "own_message" };
    }

    // If Slack reports we started or participated in this thread (via reply_users or threadRootMsg), track it!
    if (!isDm && selfUserId) {
      const replyUsersHit = Array.isArray(rawMsg.reply_users) && rawMsg.reply_users.includes(selfUserId);
      const rootHit =
        threadRootMsg &&
        (threadRootMsg.user === selfUserId ||
          (Array.isArray(threadRootMsg.reply_users) && threadRootMsg.reply_users.includes(selfUserId)));
      if (replyUsersHit || rootHit) {
        recordParticipation(channelId, msg.threadTs || threadRootMsg?.ts || msg.ts);
      }
    }

    // Mute is absolute: ignore completely, never touch counts, search, Done, or Briefing.
    if (isChannelMuted(channelId)) {
      markSeen(msgKey);
      return { status: "ignored", reason: "muted" };
    }

    // Add to Briefing feed for followed channels (and invalidate stale summary if newer!).
    if (!isDm && getChannelRule(channelId) === CHANNEL_RULES.FOLLOW) {
      const existingBrief = state.briefingMessages[channelId] || [];
      state.briefingMessages[channelId] = appendMessageDedup(existingBrief, msg).slice(-50);
      const cachedSummary = state.briefingSummaries[channelId];
      if (cachedSummary && Number(msg.ts) > Number(cachedSummary.newestTs || 0)) {
        const nextSums = { ...state.briefingSummaries };
        delete nextSums[channelId];
        state.briefingSummaries = nextSums;
      }
      notifyTopics(["briefing"], { persist: true });
    }

    const k = threadKey(channelId, msg.threadTs, msg.ts, isDm);
    const existing = state.asks[k];
    const participatedSet = new Set(state.participatedThreads);

    let classified = classifyMessageReason(msg, {
      channel,
      selfUserId,
      usergroupIds: new Set(state.usergroupIds),
      participatedThreads: participatedSet,
      existingMessages: existing?.messages || [],
      users: state.users,
    });
    if (!classified && untaggedWhy) {
      classified = { reason: ASK_REASONS.UNTAGGED, why: untaggedWhy };
    }
    if (!classified && existing && existing.status === "open") {
      classified = { reason: existing.reason, why: existing.why };
    }

    if (!classified) {
      markSeen(msgKey);
      return { status: "ignored", reason: "not_ask" };
    }

    markSeen(msgKey);

    // Snoozed thread waits for its reminder time (update history silently, don't wake early).
    if (existing && existing.status === "snoozed" && existing.snoozedUntil > now()) {
      existing.messages = appendMessageDedup(existing.messages, msg);
      if (Number(msg.ts) > Number(existing.latestTs || 0)) {
        existing.latestTs = msg.ts;
        existing.latestUserId = msg.user;
      }
      searchHaystackCache.delete(existing.id);
      notifyTopics(["list", `ask:${existing.id}`], { persist: true });
      return { status: "snoozed", askId: existing.id };
    }

    // Check active send-lifecycle races on an existing ask!
    if (existing && existing.sendState) {
      const ss = existing.sendState;
      if (ss.phase === "review" || ss.phase === "undo" || ss.phase === "posting" || ss.phase === "unconfirmed") {
        // Only treat messages newer than the latest known message as new interrupting replies!
        if (Number(msg.ts) > Number(existing.latestTs || 0)) {
          existing.pendingReplies = appendMessageDedup(existing.pendingReplies || [], msg);
          if (ss.phase === "review") {
            ss.reviewPaused = true;
          }
          notifyTopics([`ask:${existing.id}`, "list"], { persist: true });
          return { status: "held", askId: existing.id, phase: ss.phase };
        }
        // Older backfill message: merge into history silently without disturbing Review/Send!
        existing.messages = appendMessageDedup(existing.messages, msg);
        searchHaystackCache.delete(existing.id);
        notifyTopics([`ask:${existing.id}`], { persist: true });
        return { status: "backfilled", askId: existing.id };
      }
      if (ss.phase === "sent") {
        const t = sentTimers.get(ss.attemptId);
        if (t) {
          clearTimeout(t);
          sentTimers.delete(ss.attemptId);
        }
        if (ss.confirmedMsg) {
          existing.messages = appendMessageDedup(existing.messages, ss.confirmedMsg);
        }
        existing.messages = appendMessageDedup(existing.messages, msg);
        existing.latestTs = msg.ts;
        existing.latestUserId = msg.user;
        existing.reason = classified.reason;
        existing.why = classified.why;
        existing.status = "open";
        existing.isNew = true;
        existing.draft = "";
        existing.originalDraft = "";
        existing.privateDraft = null;
        existing.sendState = null;
        searchHaystackCache.delete(existing.id);
        promoteAskOrder(existing.id);
        notifyTopics(["list", "ui", `ask:${existing.id}`, `draft:${existing.id}`], { persist: true });
        notifyArrival(existing, msg, isLive);
        return { status: "added", askId: existing.id };
      }
    }

    if (existing) {
      const wasDone = existing.status === "done";
      const isOlderThanLatest = Number(msg.ts) <= Number(existing.latestTs || 0);
      const doneHighWater = Number(existing.doneLatestTs || existing.latestTs || 0);

      // An older unseen message NEVER reopens a newer Done ask or replaces its current headline!
      if (wasDone && Number(msg.ts) <= doneHighWater) {
        existing.messages = appendMessageDedup(existing.messages, msg);
        searchHaystackCache.delete(existing.id);
        notifyTopics([`ask:${existing.id}`], { persist: true });
        return { status: "backfilled", askId: existing.id };
      }

      existing.messages = appendMessageDedup(existing.messages, msg);
      if (!isOlderThanLatest || wasDone) {
        existing.latestTs = msg.ts;
        existing.latestUserId = msg.user;
        existing.reason = classified.reason;
        existing.why = classified.why;
        const plain = formatSlackPlainText(msg.text, { users: state.users, channels: state.channels, selfUserId });
        const dl = extractDeadlineHint(plain);
        if (dl) existing.deadline = dl;
      }
      searchHaystackCache.delete(existing.id);
      if (wasDone) {
        existing.status = "open";
        existing.doneOutcome = null;
        existing.snoozedUntil = 0;
        existing.isNew = true;
        existing.privateDraft = null;
        promoteAskOrder(existing.id);
        ensureValidSelection();
        notifyTopics(["list", "ui", `ask:${existing.id}`], { persist: true });
        notifyArrival(existing, msg, isLive);
        return { status: "reopened", askId: existing.id };
      }
      if (!isOlderThanLatest) promoteAskOrder(existing.id);
      ensureValidSelection();
      notifyTopics(["list", `ask:${existing.id}`], { persist: true });
      return { status: "updated", askId: existing.id };
    }

    // Create brand-new ask row (one row per thread).
    const initialMsgs = [];
    if (threadRootMsg && threadRootMsg.ts && threadRootMsg.ts !== msg.ts) {
      const normRoot = normalizeIncomingMessage(threadRootMsg, channelId);
      initialMsgs.push(normRoot);
      markSeen(`${channelId}:${normRoot.ts}`);
    }
    initialMsgs.push(msg);

    const plain = formatSlackPlainText(msg.text, { users: state.users, channels: state.channels, selfUserId });
    const ask = {
      id: k,
      channelId,
      threadTs: msg.threadTs || (isDm ? "" : msg.ts),
      rootTs: initialMsgs[0].ts,
      reason: classified.reason,
      why: classified.why,
      deadline: extractDeadlineHint(plain),
      messages: initialMsgs,
      pendingReplies: [],
      latestTs: msg.ts,
      latestUserId: msg.user,
      status: "open",
      doneOutcome: null,
      doneAt: 0,
      doneLatestTs: "",
      snoozedUntil: 0,
      saved: false,
      isNew: isLive,
      unconfirmed: false,
      draft: "",
      originalDraft: "",
      draftVersion: 0,
      replyBroadcast: false,
      privateDraft: null,
      sendState: null,
    };

    state.asks[k] = ask;
    state.askOrder = [k, ...state.askOrder.filter((id) => id !== k)];
    state.totalSessionAsks += 1;
    ensureValidSelection();
    notifyTopics(["list", "ui", `ask:${k}`], { persist: true });
    notifyArrival(ask, msg, isLive);
    return { status: "added", askId: k };
  }

  /**
   * Single authoritative hydration path for conversations.replies (never bypasses seenMessageTs or review pause!).
   * - Marks all hydrated messages in seenMessageTs so future replay never causes a false pause.
   * - Preserves rootTs (opening message).
   * - If a truly newer unseen teammate message arrives while in review/undo/posting/unconfirmed,
   *   routes it into pendingReplies and pauses review so Send cannot fire blindly!
   */
  function ingestThreadMessages(askId, rawMessages) {
    const ask = state.asks[askId];
    if (!ask || !Array.isArray(rawMessages) || !rawMessages.length) return { added: 0, paused: false };
    const selfUserId = state.workspace?.userId || "";
    const activeProtectedPhase =
      ask.sendState &&
      (ask.sendState.phase === "review" ||
        ask.sendState.phase === "undo" ||
        ask.sendState.phase === "posting" ||
        ask.sendState.phase === "unconfirmed");

    const knownTs = new Set(ask.messages.map((m) => m.ts));
    const pendingTs = new Set((ask.pendingReplies || []).map((m) => m.ts));
    let added = 0;
    let paused = false;

    const normalized = rawMessages
      .filter((m) => m && m.ts)
      .map((m) => normalizeIncomingMessage(m, ask.channelId))
      .sort((a, b) => Number(a.ts) - Number(b.ts));

    for (const msg of normalized) {
      const msgKey = `${ask.channelId}:${msg.ts}`;
      if (pendingTs.has(msg.ts)) continue;
      const wasAlreadySeen = Boolean(state.seenMessageTs[msgKey] || knownTs.has(msg.ts));
      markSeen(msgKey);
      const chMeta = state.channels[ask.channelId];
      if (
        !chMeta?.isIm &&
        !chMeta?.isMpim &&
        selfUserId &&
        msg.user === selfUserId &&
        (msg.threadTs || ask.threadTs)
      ) {
        recordParticipation(ask.channelId, msg.threadTs || ask.threadTs);
      }

      if (
        !wasAlreadySeen &&
        activeProtectedPhase &&
        msg.user &&
        msg.user !== selfUserId &&
        Number(msg.ts) > Number(ask.latestTs || 0)
      ) {
        ask.pendingReplies = appendMessageDedup(ask.pendingReplies || [], msg);
        pendingTs.add(msg.ts);
        if (ask.sendState.phase === "review") {
          ask.sendState.reviewPaused = true;
        }
        paused = true;
        added += 1;
        continue;
      }

      ask.messages = appendMessageDedup(ask.messages, msg);
      if (!knownTs.has(msg.ts)) {
        knownTs.add(msg.ts);
        added += 1;
      }
    }

    if (ask.messages.length) {
      ask.rootTs = ask.messages[0].ts;
      if (!activeProtectedPhase) {
        const last = ask.messages[ask.messages.length - 1];
        if (Number(last.ts) > Number(ask.latestTs || 0)) {
          ask.latestTs = last.ts;
          ask.latestUserId = last.user;
        }
      }
    }
    searchHaystackCache.delete(ask.id);
    notifyTopics([`ask:${ask.id}`, "list"], { persist: true });
    return { added, paused };
  }

  /**
   * Opens any Slack thread directly by permalink or Channels browser (even if previously seen as a non-ask!).
   */
  function openDirectThread(channelId, threadTs, rawMessages, { isDm = false, why = "Opened from Slack" } = {}) {
    if (!channelId || !Array.isArray(rawMessages) || !rawMessages.length) return null;
    const normalized = rawMessages
      .filter((m) => m && m.ts)
      .map((m) => normalizeIncomingMessage(m, channelId))
      .sort((a, b) => Number(a.ts) - Number(b.ts));
    if (!normalized.length) return null;

    const effectiveThreadTs = threadTs || (isDm ? "" : normalized[0].ts);
    const k = threadKey(channelId, effectiveThreadTs, normalized[0].ts, isDm);

    let ask = state.asks[k];
    if (ask) {
      // A permalink can reveal a new reply while Review is open, just like a sync.
      ingestThreadMessages(k, rawMessages);
      if (ask.status !== "open") {
        ask.status = "open";
        ask.doneOutcome = null;
      }
      searchHaystackCache.delete(k);
    } else {
      for (const m of normalized) markSeen(`${channelId}:${m.ts}`);
      const last = normalized[normalized.length - 1];
      const selfUserId = state.workspace?.userId || "";
      const plain = formatSlackPlainText(last.text, { users: state.users, channels: state.channels, selfUserId });
      ask = {
        id: k,
        channelId,
        threadTs: effectiveThreadTs,
        rootTs: normalized[0].ts,
        reason: isDm ? ASK_REASONS.DM : ASK_REASONS.UNTAGGED,
        why,
        deadline: extractDeadlineHint(plain),
        messages: normalized,
        pendingReplies: [],
        latestTs: last.ts,
        latestUserId: last.user,
        status: "open",
        doneOutcome: null,
        doneAt: 0,
        doneLatestTs: "",
        snoozedUntil: 0,
        saved: false,
        isNew: false,
        unconfirmed: false,
        draft: "",
        originalDraft: "",
        draftVersion: 0,
        replyBroadcast: false,
        privateDraft: null,
        sendState: null,
      };
      state.asks[k] = ask;
      state.askOrder = [k, ...state.askOrder.filter((id) => id !== k)];
    }

    state.selectedAskId = k;
    state.activeTab = "needs";
    state.panelView = "detail";
    notifyTopics(["list", "ui", `ask:${k}`], { persist: true });
    return k;
  }

  function promoteAskOrder(askId) {
    state.askOrder = [askId, ...state.askOrder.filter((id) => id !== askId)];
  }

  function notifyArrival(ask, msg, isLive) {
    if (!isLive) return;
    const sender = state.users[msg.user]?.name || "Someone";
    const ch = state.channels[ask.channelId];
    const where = ch?.isIm || ch?.isMpim ? "a direct message" : `#${ch?.name || ask.channelId}`;
    const label =
      ask.reason === ASK_REASONS.THREAD
        ? `${sender} replied in a ${where} thread you're in`
        : ask.reason === ASK_REASONS.DM
          ? `${sender} sent you a direct message`
          : `${sender} mentioned you in ${where}`;
    try {
      onToast?.({
        message: label,
        tone: "info",
        action: {
          label: "Open",
          onClick: () => selectAsk(ask.id, { openDetail: true }),
        },
      });
    } catch {}
    try {
      onNotify?.(
        ask,
        label,
        formatSlackPlainText(msg.text, {
          users: state.users,
          channels: state.channels,
          selfUserId: state.workspace?.userId,
        }),
      );
    } catch {}
  }

  function selectAsk(askId, { openDetail = false } = {}) {
    const prevId = state.selectedAskId;
    if (prevId && prevId !== askId) {
      maybeMoveUndoToToast(prevId);
    }
    if (state.asks[askId]) {
      const wasNew = state.asks[askId].isNew;
      state.asks[askId].isNew = false;
      state.selectedAskId = askId;
      state.activeTab = "needs";
      if (openDetail) state.panelView = "detail";
      notifyTopics(wasNew ? ["ui", "list", `ask:${askId}`] : ["ui", `ask:${askId}`], { persist: false });
    }
  }

  function setPanelView(view) {
    if (view === "list" && state.selectedAskId) {
      maybeMoveUndoToToast(state.selectedAskId);
    }
    state.panelView = view;
    notifyTopics(["ui"], { persist: false });
  }

  function setActiveTab(tab) {
    if (tab !== "needs" && state.selectedAskId) {
      maybeMoveUndoToToast(state.selectedAskId);
    }
    state.activeTab = tab;
    notifyTopics(["ui"], { persist: false });
  }

  function resolveWorkHost(workId, { create = false } = {}) {
    if (!isChannelWorkId(workId)) {
      const ask = state.asks[workId];
      return ask ? { host: ask, isChannel: false, channelId: ask.channelId } : null;
    }
    const channelId = channelIdFromWorkId(workId);
    if (!channelId || !state.channels[channelId]) return null;
    if (!state.channelWork) state.channelWork = {};
    if (!state.channelWork[channelId]) {
      if (!create) return null;
      state.channelWork[channelId] = {
        id: workId,
        channelId,
        isChannelWork: true,
        status: "open",
        researchNotes: [],
        privateDraft: null,
        draftJob: null,
        draftVersion: 0,
        findingsUpdatedAfterDraft: false,
        lastWriterDraftText: "",
        lastWriterAgentName: "",
        handEditedAfterWriter: false,
        autoDraftedForTs: "",
      };
    }
    return { host: state.channelWork[channelId], isChannel: true, channelId };
  }

  function getWorkTarget(workId) {
    if (!isChannelWorkId(workId)) return state.asks[workId] || null;
    const channelId = channelIdFromWorkId(workId);
    if (!channelId || !state.channels[channelId]) return null;
    const work = state.channelWork?.[channelId];
    const msgs = state.channelHistory[channelId] || [];
    const comp = state.channelComposers[channelId];
    const latestTs = msgs.length ? msgs[msgs.length - 1].ts : "";
    return {
      id: workId,
      isChannelWork: true,
      channelId,
      status: "open",
      messages: msgs,
      pendingReplies: [],
      latestTs,
      draft: comp?.text || "",
      originalDraft: comp?.text || "",
      draftVersion: work?.draftVersion || 0,
      researchNotes: work?.researchNotes || [],
      privateDraft: work?.privateDraft || null,
      draftJob: work?.draftJob || null,
      findingsUpdatedAfterDraft: Boolean(work?.findingsUpdatedAfterDraft),
      lastWriterDraftText: work?.lastWriterDraftText || "",
      lastWriterAgentName: work?.lastWriterAgentName || "",
      handEditedAfterWriter: Boolean(work?.handEditedAfterWriter),
      autoDraftedForTs: work?.autoDraftedForTs || "",
      sendState: comp?.phase ? { phase: comp.phase } : null,
    };
  }

  function workTopics(resolved, extra = []) {
    if (resolved.isChannel) return [`draft:channel:${resolved.channelId}`, `work:channel:${resolved.channelId}`, ...extra];
    return [`ask:${resolved.host.id}`, `draft:${resolved.host.id}`, ...extra];
  }

  /**
   * High-frequency draft update: ONLY fires draft:<askId> (and list ONLY when draft badge flips empty<->non-empty).
   * Keeps typing latency < 2 ms even with 1,500+ asks in the inbox!
   */
  function setDraft(askId, text) {
    if (isChannelWorkId(askId)) {
      const channelId = channelIdFromWorkId(askId);
      const work = state.channelWork?.[channelId];
      if (work) {
        work.draftVersion = (work.draftVersion || 0) + 1;
        if (work.lastWriterDraftText && String(text || "").trim() !== String(work.lastWriterDraftText).trim()) {
          work.handEditedAfterWriter = true;
        }
      }
      setChannelComposer(channelId, text ? { text } : null);
      return;
    }
    const ask = state.asks[askId];
    if (!ask) return;
    const hadDraft = Boolean(ask.draft && ask.draft.trim());
    ask.draft = text;
    ask.draftVersion = (ask.draftVersion || 0) + 1;
    if (!ask.privateDraft) ask.originalDraft = text;
    if (ask.lastWriterDraftText && String(text || "").trim() !== String(ask.lastWriterDraftText).trim()) {
      ask.handEditedAfterWriter = true;
    }
    const hasDraft = Boolean(text && text.trim());
    const topics = [`draft:${askId}`];
    if (hadDraft !== hasDraft) topics.push("list", `ask:${askId}`);
    notifyTopics(topics, { persist: true, draftOnly: true });
  }

  function setReplyBroadcast(askId, enabled) {
    const ask = state.asks[askId];
    if (!ask) return;
    ask.replyBroadcast = Boolean(enabled);
    notifyTopics([`draft:${askId}`, `ask:${askId}`], { persist: true });
  }

  function setPrivateDraft(askId, draftObj) {
    const resolved = resolveWorkHost(askId, { create: Boolean(draftObj) });
    if (!resolved) return;
    const ask = resolved.host;
    const hadPrivate = Boolean(ask.privateDraft);
    const prevPrivateText = ask.privateDraft?.text || "";
    const latestTs = resolved.isChannel
      ? (state.channelHistory[resolved.channelId]?.slice(-1)[0]?.ts || "")
      : ask.latestTs;
    ask.privateDraft = draftObj ? { ...draftObj, latestTs: draftObj.latestTs || latestTs } : draftObj;
    if (draftObj?.text) {
      ask.lastWriterDraftText = draftObj.text;
      ask.lastWriterAgentName = draftObj.agentName || ask.lastWriterAgentName || "Writer";
      ask.handEditedAfterWriter = false;
      ask.findingsUpdatedAfterDraft = false;
    }
    const hasPrivate = Boolean(draftObj);
    const nextPrivateText = draftObj?.text || "";
    const extra = !resolved.isChannel && (hadPrivate !== hasPrivate || prevPrivateText !== nextPrivateText) ? ["list"] : [];
    notifyTopics(workTopics(resolved, extra), { persist: true });
  }

  function setDraftJob(askId, job) {
    const resolved = resolveWorkHost(askId, { create: Boolean(job) });
    if (!resolved) return;
    resolved.host.draftJob = job || null;
    notifyTopics(workTopics(resolved, resolved.isChannel ? [] : ["list"]), { persist: true });
  }

  function clearDraftJob(askId) {
    const resolved = resolveWorkHost(askId);
    if (!resolved || !resolved.host.draftJob) return;
    resolved.host.draftJob = null;
    notifyTopics(workTopics(resolved, resolved.isChannel ? [] : ["list"]), { persist: true });
  }

  function upsertResearchNote(askId, note) {
    const resolved = resolveWorkHost(askId, { create: true });
    if (!resolved || !note?.id) return;
    const ask = resolved.host;
    const existing = Array.isArray(ask.researchNotes) ? [...ask.researchNotes] : [];
    const idx = existing.findIndex((n) => n.id === note.id);
    if (idx >= 0) {
      existing[idx] = { ...existing[idx], ...note };
    } else {
      existing.push({
        id: String(note.id),
        requestId: note.requestId || note.id,
        agentName: String(note.agentName || "Agent"),
        agentPubkey: String(note.agentPubkey || ""),
        brief: String(note.brief || note.instruction || ""),
        status: note.status || "done",
        startedAt: Number(note.startedAt || now()),
        finishedAt: Number(note.finishedAt || 0),
        text: String(note.text || ""),
        findings: Array.isArray(note.findings) ? note.findings : [],
        caveat: String(note.caveat || ""),
        sources: Array.isArray(note.sources) ? note.sources : [],
        asOf: String(note.asOf || ""),
        range: String(note.range || ""),
        question: String(note.question || ""),
        queuedBehindLabel: String(note.queuedBehindLabel || ""),
        included: note.included !== false,
        error: String(note.error || ""),
      });
    }
    ask.researchNotes = existing.slice(-10);
    // Only "Question for you" (needs-input) marks the row unread again!
    if (!resolved.isChannel && note.status === "needs-input") {
      ask.isNew = true;
    }
    // If findings arrive or update after a writer draft already exists, surface a Redraft hint!
    if (note.status === "done" && (ask.privateDraft?.text || ask.lastWriterDraftText)) {
      ask.findingsUpdatedAfterDraft = true;
    }
    notifyTopics(workTopics(resolved, resolved.isChannel ? [] : ["list"]), { persist: true });
  }

  function toggleResearchNoteIncluded(askId, noteId) {
    const resolved = resolveWorkHost(askId);
    const ask = resolved?.host;
    if (!ask || !Array.isArray(ask.researchNotes)) return;
    ask.researchNotes = ask.researchNotes.map((n) =>
      n.id === noteId ? { ...n, included: n.included === false } : n,
    );
    if (ask.privateDraft?.text || ask.lastWriterDraftText) {
      ask.findingsUpdatedAfterDraft = true;
    }
    notifyTopics(workTopics(resolved, resolved.isChannel ? [] : ["list"]), { persist: true });
  }

  function removeResearchNote(askId, noteId) {
    const resolved = resolveWorkHost(askId);
    const ask = resolved?.host;
    if (!ask || !Array.isArray(ask.researchNotes)) return;
    ask.researchNotes = ask.researchNotes.filter((n) => n.id !== noteId);
    if (ask.privateDraft?.text) ask.findingsUpdatedAfterDraft = true;
    notifyTopics(workTopics(resolved, resolved.isChannel ? [] : ["list"]), { persist: true });
  }

  function acceptPrivateDraft(askId, { goToReview = false } = {}) {
    const resolved = resolveWorkHost(askId);
    if (!resolved) return;
    const ask = resolved.host;
    if (!ask.privateDraft) return;
    if (resolved.isChannel) {
      if (state.channelComposers[resolved.channelId]?.phase) return;
      const acceptedText = ask.privateDraft.text;
      ask.lastWriterDraftText = acceptedText;
      ask.lastWriterAgentName = ask.privateDraft.agentName || ask.lastWriterAgentName || "Writer";
      ask.handEditedAfterWriter = false;
      ask.draftVersion = (ask.draftVersion || 0) + 1;
      ask.privateDraft = null;
      setChannelComposer(resolved.channelId, acceptedText ? { text: acceptedText } : null);
      notifyTopics(workTopics(resolved), { persist: true });
      return;
    }
    if (ask.sendState) return;
    ask.draft = ask.privateDraft.text;
    ask.lastWriterDraftText = ask.privateDraft.text;
    ask.lastWriterAgentName = ask.privateDraft.agentName || ask.lastWriterAgentName || "Writer";
    ask.handEditedAfterWriter = false;
    ask.draftVersion = (ask.draftVersion || 0) + 1;
    ask.privateDraft = null;
    if (goToReview) openReview(askId);
    else notifyTopics([`ask:${askId}`, `draft:${askId}`, "list"], { persist: true });
  }

  function keepOriginalDraft(askId) {
    const resolved = resolveWorkHost(askId);
    if (!resolved) return;
    resolved.host.privateDraft = null;
    notifyTopics(workTopics(resolved, resolved.isChannel ? [] : ["list"]), { persist: true });
  }

  function openReview(askId) {
    const ask = state.asks[askId];
    if (!ask || (ask.sendState && ask.sendState.phase !== "review")) return;
    const text = String(ask.draft || "").trim();
    if (!text) return;
    const ch = state.channels[ask.channelId];
    const isDm = Boolean(ch?.isIm || ch?.isMpim);
    const hasPending = (ask.pendingReplies || []).length > 0;
    const pendingTsList = (ask.pendingReplies || []).map((m) => m.ts);
    // Freeze the exact reviewed destination so posting and Check Slack NEVER drift!
    const targetThreadTs = ask.threadTs || (isDm ? "" : ask.rootTs);
    ask.sendState = {
      phase: "review",
      attemptId: generateUuidV4(),
      text,
      deadline: 0,
      startedAt: now(),
      error: "",
      checkStatus: "",
      reviewPaused: hasPending,
      draftVersion: ask.draftVersion || 0,
      reviewedPendingTs: pendingTsList,
      destination: {
        channelId: ask.channelId,
        threadTs: targetThreadTs,
        rootTs: ask.rootTs || "",
        isDm,
        replyBroadcast: Boolean(targetThreadTs && ask.replyBroadcast),
        accountKey: getAccountKey(),
      },
    };
    notifyTopics([`ask:${askId}`, `draft:${askId}`], { persist: true });
  }

  function returnToEdit(askId) {
    const ask = state.asks[askId];
    if (!ask || !ask.sendState) return;
    if (ask.sendState.phase === "unconfirmed" || ask.sendState.phase === "posting") return;
    if ((ask.pendingReplies || []).length > 0) {
      for (const m of ask.pendingReplies) ask.messages = appendMessageDedup(ask.messages, m);
      ask.latestTs = ask.messages[ask.messages.length - 1].ts;
      ask.latestUserId = ask.messages[ask.messages.length - 1].user;
      ask.pendingReplies = [];
      searchHaystackCache.delete(ask.id);
    }
    ask.draft = ask.sendState.text;
    ask.draftVersion = (ask.draftVersion || 0) + 1;
    ask.sendState = null;
    notifyTopics([`ask:${askId}`, `draft:${askId}`, "list"], { persist: true });
  }

  /**
   * Unpauses review ONLY for the specific pending timestamps that were already seen/addressed.
   * If newer replies arrived after `includedPendingTs`, keeps review paused!
   */
  function acknowledgePendingAndUnpauseReview(askId, { includedPendingTs = null } = {}) {
    const ask = state.asks[askId];
    if (!ask || !ask.sendState || ask.sendState.phase !== "review") return;
    const includedSet = Array.isArray(includedPendingTs) ? new Set(includedPendingTs) : null;
    const remaining = [];
    for (const m of ask.pendingReplies || []) {
      if (!includedSet || includedSet.has(m.ts)) {
        ask.messages = appendMessageDedup(ask.messages, m);
      } else {
        remaining.push(m);
      }
    }
    if (ask.messages.length) {
      ask.latestTs = ask.messages[ask.messages.length - 1].ts;
      ask.latestUserId = ask.messages[ask.messages.length - 1].user;
    }
    ask.pendingReplies = remaining;
    ask.sendState.reviewPaused = remaining.length > 0;
    searchHaystackCache.delete(ask.id);
    notifyTopics([`ask:${askId}`, "list"], { persist: true });
  }

  /**
   * Begins the 5-second local Undo countdown with a BRAND-NEW canonical UUID attemptId.
   * Re-verifies connection, account, phase, and attempt ownership right before dispatch!
   */
  function beginSend(askId, executeSend) {
    const guard = canSendNow(askId);
    if (!guard.ok) return { ok: false, reason: guard.reason };
    const ask = state.asks[askId];
    const prevDest = ask.sendState.destination;
    const ch = state.channels[ask.channelId];
    const isDm = Boolean(ch?.isIm || ch?.isMpim);
    const destination = prevDest || {
      channelId: ask.channelId,
      threadTs: ask.threadTs || (isDm ? "" : ask.rootTs),
      rootTs: ask.rootTs || "",
      isDm,
      replyBroadcast: Boolean(ask.threadTs && ask.replyBroadcast),
      accountKey: getAccountKey(),
    };
    // ALWAYS generate a fresh canonical UUID v4 so Undo -> Send NEVER shares an ID with a stale toast!
    const attemptId = generateUuidV4();
    const text = ask.sendState.text;
    const startedAt = now();
    const deadline = startedAt + UNDO_WINDOW_MS;
    ask.sendState = {
      phase: "undo",
      attemptId,
      text,
      deadline,
      startedAt,
      error: "",
      checkStatus: "",
      reviewPaused: false,
      destination,
    };
    const timer = setTimeout(() => {
      undoTimers.delete(attemptId);
      void commitSendAttempt(askId, attemptId, executeSend);
    }, UNDO_WINDOW_MS);
    undoTimers.set(attemptId, timer);
    notifyTopics([`ask:${askId}`, `draft:${askId}`], { persist: true });
    return { ok: true, attemptId, deadline };
  }

  function undoSend(askId, attemptId) {
    const ask = state.asks[askId];
    if (!ask || !ask.sendState) return false;
    if (ask.sendState.phase !== "undo") return false;
    if (attemptId && ask.sendState.attemptId !== attemptId) return false;
    const timer = undoTimers.get(ask.sendState.attemptId);
    if (timer) {
      clearTimeout(timer);
      undoTimers.delete(ask.sendState.attemptId);
    }
    delete state.activeUndoToasts[ask.sendState.attemptId];
    const hasPending = (ask.pendingReplies || []).length > 0;
    ask.sendState = {
      ...ask.sendState,
      phase: "review",
      deadline: 0,
      reviewPaused: hasPending,
    };
    state.selectedAskId = askId;
    state.activeTab = "needs";
    state.panelView = "detail";
    notifyTopics(["ui", `ask:${askId}`, `draft:${askId}`], { persist: true });
    return true;
  }

  function maybeMoveUndoToToast(askId) {
    const ask = state.asks[askId];
    if (!ask?.sendState || ask.sendState.phase !== "undo") return;
    const { attemptId, deadline } = ask.sendState;
    if (state.activeUndoToasts[attemptId]) return;
    const remaining = Math.max(400, deadline - now());
    state.activeUndoToasts[attemptId] = { askId, deadline };
    const ch = state.channels[ask.channelId];
    const where = ch?.isIm || ch?.isMpim ? ch.name : `#${ch?.name || ask.channelId}`;
    try {
      onToast?.({
        message: `Sending reply to ${where}…`,
        tone: "info",
        duration: remaining,
        action: {
          label: "Undo",
          onClick: () => undoSend(askId, attemptId),
        },
      });
    } catch {}
  }

  async function commitSendAttempt(askId, attemptId, executeSend) {
    const ask = state.asks[askId];
    if (!ask || !ask.sendState || ask.sendState.attemptId !== attemptId || ask.sendState.phase !== "undo") {
      return;
    }
    delete state.activeUndoToasts[attemptId];

    // Re-check connection state AND account match right at dispatch time (no invisible post after disconnect!).
    const dest = ask.sendState.destination;
    const wrongAccount = dest?.accountKey && dest.accountKey !== getAccountKey();
    const disconnected = state.connectionState !== "live" && state.connectionState !== "polling";
    const hasPending = ask.pendingReplies?.length > 0;
    if (wrongAccount || disconnected || hasPending) {
      ask.sendState = {
        ...ask.sendState,
        phase: "review",
        deadline: 0,
        error: wrongAccount
          ? "Active Slack account changed before sending."
          : disconnected ? "Slack is disconnected. Your draft is saved." : "",
        reviewPaused: hasPending,
      };
      notifyTopics([`ask:${askId}`, `draft:${askId}`], { persist: true });
      return;
    }

    const dispatchAt = now();
    ask.sendState = {
      ...ask.sendState,
      phase: "posting",
      deadline: 0,
      startedAt: dispatchAt,
    };
    // Store the attempt before dispatch so a crash cannot turn it into a resend.
    notifyTopics([`ask:${askId}`, `draft:${askId}`], { persist: true, immediate: true });

    let result;
    try {
      result = await executeSend(ask, attemptId, ask.sendState.text, ask.sendState.destination);
    } catch (err) {
      result = { outcome: "unconfirmed", error: String(err?.message || err || "Slack didn't confirm this reply.") };
    }

    const current = state.asks[askId];
    if (current !== ask || current.sendState?.phase !== "posting" || current.sendState.attemptId !== attemptId) return;

    if (result?.outcome === "confirmed") {
      finalizeConfirmedReply(askId, attemptId, result.ts, current.sendState.text);
      return;
    }
    if (result?.outcome === "rejected") {
      current.sendState = {
        ...current.sendState,
        phase: "review",
        error: result.error || "Slack rejected this reply.",
        reviewPaused: (current.pendingReplies || []).length > 0,
      };
      notifyTopics([`ask:${askId}`, `draft:${askId}`], { persist: true });
      return;
    }
    current.unconfirmed = true;
    current.sendState = {
      ...current.sendState,
      phase: "unconfirmed",
      error: result?.error || "Slack didn't confirm this reply.",
      checkStatus: "",
    };
    notifyTopics([`ask:${askId}`, `draft:${askId}`, "list"], { persist: true });
  }

  function finalizeConfirmedReply(askId, attemptId, confirmedTs, text, { immediate = false } = {}) {
    const ask = state.asks[askId];
    if (!ask) return;
    const ch = state.channels[ask.channelId];
    const isDm = Boolean(ch?.isIm || ch?.isMpim);
    const selfUserId = state.workspace?.userId || "U_SELF";
    const ts = String(confirmedTs || `${Math.floor(now() / 1000)}.999999`);
    const threadTs = ask.sendState?.destination?.threadTs ?? (ask.threadTs || (isDm ? "" : ask.rootTs));
    const confirmedMsg = {
      ts,
      threadTs,
      channel: ask.channelId,
      user: selfUserId,
      text,
      reactions: [],
    };
    markSeen(`${ask.channelId}:${ts}`);
    if (state.channelHistory[ask.channelId] && (!threadTs || ask.sendState?.destination?.replyBroadcast)) {
      appendChannelMessage(ask.channelId, confirmedMsg);
    }
    ask.messages = appendMessageDedup(ask.messages, confirmedMsg);
    if (threadTs) recordParticipation(ask.channelId, threadTs);
    ask.unconfirmed = false;
    ask.draftVersion = (ask.draftVersion || 0) + 1;
    ask.draft = "";
    ask.originalDraft = "";
    ask.replyBroadcast = false;
    ask.privateDraft = null;
    searchHaystackCache.delete(ask.id);

    if ((ask.pendingReplies || []).length > 0) {
      const incoming = [...ask.pendingReplies];
      ask.pendingReplies = [];
      for (const m of incoming) ask.messages = appendMessageDedup(ask.messages, m);
      const lastIncoming = incoming[incoming.length - 1];
      ask.latestTs = lastIncoming.ts;
      ask.latestUserId = lastIncoming.user;
      ask.reason = isDm ? ASK_REASONS.DM : ASK_REASONS.THREAD;
      ask.why = isDm ? "Direct message" : "New reply in a thread you're in";
      ask.status = "open";
      ask.isNew = true;
      ask.sendState = null;
      promoteAskOrder(ask.id);
      notifyTopics(["list", "ui", `ask:${ask.id}`, `draft:${ask.id}`], { persist: true });
      notifyArrival(ask, lastIncoming, true);
      return;
    }

    if (immediate) {
      ask.sendState = null;
      moveAskToDone(askId, "replied", { showUndoToast: false, repliedTs: ts });
      return;
    }

    ask.sendState = {
      phase: "sent",
      attemptId,
      text,
      confirmedMsg,
      deadline: 0,
      startedAt: now(),
      error: "",
      checkStatus: "",
      reviewPaused: false,
    };
    notifyTopics([`ask:${askId}`, `draft:${askId}`, "list"], { persist: true, immediate: true });

    const timer = setTimeout(() => {
      sentTimers.delete(attemptId);
      const cur = state.asks[askId];
      if (!cur || cur.sendState?.phase !== "sent" || cur.sendState?.attemptId !== attemptId) return;
      cur.sendState = null;
      moveAskToDone(askId, "replied", { showUndoToast: false, repliedTs: ts });
    }, SENT_BANNER_MS);
    sentTimers.set(attemptId, timer);
  }

  function keepUnconfirmedForLater(askId) {
    const ask = state.asks[askId];
    if (!ask || ask.sendState?.phase !== "unconfirmed") return;
    ask.unconfirmed = true;
    advanceSelectionFrom(askId);
    notifyTopics(["list", "ui", `ask:${askId}`], { persist: true });
  }

  async function resolveUnconfirmedWithCheck(askId, checkFn) {
    const ask = state.asks[askId];
    if (!ask || ask.sendState?.phase !== "unconfirmed" || ask.sendState.checkStatus === "checking") {
      return { found: false, complete: false };
    }
    const attemptId = ask.sendState.attemptId;
    const text = ask.sendState.text;
    const startedAtMs = ask.sendState.startedAt || now();
    const afterTs = Math.floor(startedAtMs / 1000);
    const destination = ask.sendState.destination || null;
    ask.sendState = { ...ask.sendState, checkStatus: "checking" };
    notifyTopics([`ask:${askId}`], { persist: false });

    let res;
    try {
      res = await checkFn(ask, { text, afterTs, startedAtMs, destination });
    } catch (err) {
      const cur = state.asks[askId];
      if (cur === ask && cur.sendState?.attemptId === attemptId) {
        cur.sendState = {
          ...cur.sendState,
          checkStatus: "error",
          error: String(err?.message || err || "Couldn't check Slack right now."),
        };
        notifyTopics([`ask:${askId}`], { persist: false });
      }
      return { found: false, complete: false, error: true };
    }

    const cur = state.asks[askId];
    if (cur !== ask || cur.sendState?.attemptId !== attemptId) return { found: false, complete: false };

    if (res?.found && res.ts && res.complete !== false) {
      cur.sendState = { ...cur.sendState, checkStatus: "found" };
      notifyTopics([`ask:${askId}`], { persist: true });
      try {
        onToast?.({ message: "Found your reply in Slack. We didn't resend it.", tone: "success" });
      } catch {}
      finalizeConfirmedReply(askId, attemptId, res.ts, text, { immediate: true });
      return { found: true, complete: true, ts: res.ts };
    }

    // Incomplete or ambiguous check MUST keep the attempt Unconfirmed (never claim "Confirmed not posted"!).
    if (res?.complete !== true || res.found !== false) {
      cur.sendState = {
        ...cur.sendState,
        phase: "unconfirmed",
        checkStatus: "error",
        error: res?.error || "Couldn't finish checking Slack history. Open Slack to verify before retrying.",
      };
      notifyTopics([`ask:${askId}`], { persist: true });
      return { found: false, complete: false };
    }

    // Verified NOT in Slack across complete history: safe to return to Review now!
    cur.unconfirmed = false;
    cur.sendState = {
      ...cur.sendState,
      phase: "review",
      checkStatus: "not_found",
      error: "No matching message found. Review before trying again.",
      reviewPaused: (cur.pendingReplies || []).length > 0,
    };
    notifyTopics([`ask:${askId}`, "list"], { persist: true });
    return { found: false, complete: true };
  }

  function advanceSelectionFrom(askId) {
    // Undo and delivery can finish after the user has started another reply.
    if (state.selectedAskId && state.selectedAskId !== askId) return;
    const open = getOpenAsks().filter((a) => a.id !== askId);
    state.selectedAskId = open[0]?.id || null;
    if (!state.selectedAskId) state.panelView = "list";
  }

  function moveAskToDone(askId, outcome = "cleared", { showUndoToast = false, repliedTs = "", researchStopped = false } = {}) {
    const ask = state.asks[askId];
    if (!ask) return;
    if (ask.sendState?.phase === "undo") {
      maybeMoveUndoToToast(askId);
      return;
    }
    const maxTs = Math.max(
      Number(ask.doneLatestTs || 0),
      Number(ask.latestTs || 0),
      Number(repliedTs || 0),
      ...ask.messages.map((m) => Number(m.ts || 0)),
    );
    ask.status = "done";
    ask.doneOutcome = outcome;
    ask.doneAt = now();
    ask.doneLatestTs = maxTs ? String(maxTs) : ask.latestTs || "";
    ask.isNew = false;

    // NEVER clear an unresolved unconfirmed/posting send attempt when marking Done!
    if (ask.sendState?.phase === "unconfirmed" || ask.sendState?.phase === "posting") {
      ask.unconfirmed = true;
    } else {
      ask.sendState = null;
    }

    state.clearedCount += 1;
    advanceSelectionFrom(askId);
    notifyTopics(["list", "ui", `ask:${askId}`], { persist: true });

    if (showUndoToast && outcome === "cleared") {
      const ch = state.channels[ask.channelId];
      const where = ch?.isIm || ch?.isMpim ? ch.name : `#${ch?.name || ask.channelId}`;
      try {
        onToast?.({
          message: researchStopped ? "Cleared. Research stopped." : `Marked ${where} done`,
          tone: "info",
          action: {
            label: "Undo",
            onClick: () => undoDoneOrSnooze(askId),
          },
        });
      } catch {}
    }
  }

  function undoDoneOrSnooze(askId) {
    const ask = state.asks[askId];
    if (!ask) return;
    const wasDone = ask.status === "done";
    ask.status = "open";
    ask.doneOutcome = null;
    ask.doneAt = 0;
    ask.snoozedUntil = 0;
    if (wasDone && state.clearedCount > 0) state.clearedCount -= 1;
    state.selectedAskId = askId;
    state.activeTab = "needs";
    notifyTopics(["list", "ui", `ask:${askId}`], { persist: true });
  }

  function snoozeAsk(askId, untilMs, { researchStopped = false } = {}) {
    const ask = state.asks[askId];
    if (!ask) return;
    ask.status = "snoozed";
    ask.snoozedUntil = untilMs;
    ask.isNew = false;
    advanceSelectionFrom(askId);
    notifyTopics(["list", "ui", `ask:${askId}`], { persist: true });
    if (researchStopped) {
      try {
        onToast?.({
          message: "Snoozed. Research stopped.",
          tone: "info",
          action: {
            label: "Undo",
            onClick: () => undoDoneOrSnooze(askId),
          },
        });
      } catch {}
    }
  }

  function wakeExpiredSnoozes() {
    const t = now();
    let changed = false;
    for (const ask of Object.values(state.asks)) {
      if (ask.status === "snoozed" && ask.snoozedUntil > 0 && ask.snoozedUntil <= t) {
        ask.status = "open";
        ask.snoozedUntil = 0;
        ask.isNew = true;
        promoteAskOrder(ask.id);
        changed = true;
      }
    }
    if (changed) {
      ensureValidSelection();
      notifyTopics(["list", "ui"], { persist: true });
    }
  }

  function toggleSaved(askId) {
    const ask = state.asks[askId];
    if (!ask) return;
    ask.saved = !ask.saved;
    notifyTopics(["list", `ask:${askId}`], { persist: true });
  }

  // ── Two-Way Reactions ──────────────────────────────────────────────────────

  function mutateReactionsOnMessages(messages, messageTs, name, userId, added) {
    let touched = false;
    const next = messages.map((m) => {
      if (m.ts !== messageTs) return m;
      touched = true;
      const list = Array.isArray(m.reactions) ? m.reactions.map((r) => ({ ...r, users: [...(r.users || [])] })) : [];
      const idx = list.findIndex((r) => r.name === name);
      if (added) {
        if (idx >= 0) {
          if (!list[idx].users.includes(userId)) {
            list[idx].users.push(userId);
            list[idx].count = Math.max(list[idx].count + 1, list[idx].users.length);
          }
        } else {
          list.push({ name, count: 1, users: [userId] });
        }
      } else if (idx >= 0) {
        const hadUser = list[idx].users.includes(userId);
        list[idx].users = list[idx].users.filter((u) => u !== userId);
        if (hadUser) list[idx].count = Math.max(0, list[idx].count - 1);
        if (list[idx].count <= 0) list.splice(idx, 1);
      }
      return { ...m, reactions: list };
    });
    return touched ? next : null;
  }

  function applyReaction({ channelId, messageTs, name, userId, added }) {
    const cleanName = String(name || "").replace(/^:+|:+$/g, "");
    const uid = String(userId || state.workspace?.userId || "U_SELF");
    if (!channelId || !messageTs || !cleanName) return false;
    const topics = [];

    for (const ask of Object.values(state.asks)) {
      if (ask.channelId !== channelId) continue;
      const updated = mutateReactionsOnMessages(ask.messages, messageTs, cleanName, uid, added);
      if (updated) {
        ask.messages = updated;
        topics.push(`ask:${ask.id}`);
      }
    }

    if (state.channelHistory[channelId]) {
      const updated = mutateReactionsOnMessages(state.channelHistory[channelId], messageTs, cleanName, uid, added);
      if (updated) {
        state.channelHistory = { ...state.channelHistory, [channelId]: updated };
        topics.push("channels");
      }
    }

    if (state.briefingMessages[channelId]) {
      const updated = mutateReactionsOnMessages(state.briefingMessages[channelId], messageTs, cleanName, uid, added);
      if (updated) {
        state.briefingMessages = { ...state.briefingMessages, [channelId]: updated };
        topics.push("briefing");
      }
    }

    if (topics.length) {
      notifyTopics(topics, { persist: true });
      return true;
    }
    return false;
  }

  function updateOwnMessage({ channelId, ts, text }) {
    return handleMessageEdit({ channel: channelId, message: { ts, text, user: state.workspace?.userId || "", edited: { ts } } });
  }

  function removeOwnMessage({ channelId, ts }) {
    return handleMessageDelete({ channel: channelId, deleted_ts: ts });
  }

  // ── Channels & DMs Browser, Pins, Emoji, Remote Search ────────────────────

  function setChannelComposer(channelId, composer) {
    const previous = state.channelComposers[channelId];
    if (composer?.text) state.channelComposers[channelId] = composer;
    else delete state.channelComposers[channelId];
    const work = state.channelWork?.[channelId];
    if (work && composer && !composer.phase && !composer.error) {
      work.draftVersion = (work.draftVersion || 0) + 1;
      if (work.lastWriterDraftText && String(composer.text || "").trim() !== String(work.lastWriterDraftText).trim()) {
        work.handEditedAfterWriter = true;
      }
    }
    const typing = composer != null && !composer.phase && !composer.error;
    const topics = [`draft:channel:${channelId}`];
    if (Boolean(previous) !== Boolean(composer?.text) || previous?.phase !== composer?.phase) topics.push("channels");
    notifyTopics(topics, { persist: true, draftOnly: typing, immediate: !typing });
  }

  function setBrowseChannel(channelId) {
    state.browseChannelId = channelId || null;
    notifyTopics(["ui", "channels"], { persist: false });
  }

  function setChannelHistory(channelId, rawMessages, previous) {
    let normalized = (rawMessages || [])
      .filter((m) => m && m.ts)
      .map((m) => normalizeIncomingMessage(m, channelId))
      .sort((a, b) => Number(a.ts) - Number(b.ts))
      .slice(-100);
    // Events received while history loaded take precedence over the older snapshot.
    const current = state.channelHistory[channelId];
    if (previous && current && current !== previous) {
      const before = new Map(previous.map(m => [m.ts, m]));
      const merged = new Map(normalized.map(m => [m.ts, m]));
      for (const msg of current) {
        if (before.get(msg.ts) !== msg) merged.set(msg.ts, msg);
        before.delete(msg.ts);
      }
      for (const deletedTs of before.keys()) merged.delete(deletedTs);
      normalized = [...merged.values()].sort((a, b) => Number(a.ts) - Number(b.ts)).slice(-100);
    }
    state.channelHistory = { ...state.channelHistory, [channelId]: normalized };
    notifyTopics(["channels"], { persist: false });
  }

  function appendChannelMessage(channelId, rawMsg) {
    const msg = normalizeIncomingMessage(rawMsg, channelId);
    // Process a confirmed DM as our own reply before deduping its later Socket Mode echo.
    if (msg.user && msg.user === state.workspace?.userId && !state.seenMessageTs[`${channelId}:${msg.ts}`]) {
      receiveMessage({ ...rawMsg, channel: channelId }, { isLive: false });
      if (state.channelHistory[channelId] && (!msg.threadTs || msg.threadTs === msg.ts)) return;
    }
    markSeen(`${channelId}:${msg.ts}`);
    const cur = state.channelHistory[channelId] || [];
    state.channelHistory = {
      ...state.channelHistory,
      [channelId]: appendMessageDedup(cur, msg).slice(-100),
    };
    notifyTopics(["channels"], { persist: false });
  }

  function setChannelPins(channelId, pinnedTsList) {
    state.pinsByChannel = { ...state.pinsByChannel, [channelId]: [...new Set((pinnedTsList || []).map(String))] };
    notifyTopics(["channels", "ui"], { persist: false });
  }

  function setCustomEmoji(map) {
    state.customEmoji = { ...state.customEmoji, ...(map || {}) };
    notifyTopics(["ui", "channels"], { persist: false });
  }

  function setRemoteSearch(patch) {
    state.remoteSearch = { ...state.remoteSearch, ...patch };
    notifyTopics(["list", "ui"], { persist: false });
  }

  function setChannelRule(channelId, rule) {
    if (!Object.values(CHANNEL_RULES).includes(rule)) return;
    state.channelRules = { ...state.channelRules, [channelId]: rule };
    ensureValidSelection();
    notifyTopics(["list", "ui", "briefing"], { persist: true });
  }

  function setSpotAsks(enabled) {
    state.spotAsks = Boolean(enabled);
    notifyTopics(["ui"], { persist: true });
  }

  function markBriefingChannelRead(channelId) {
    const nextRead = Math.floor(now() / 1000);
    state.briefingLastReadAt = { ...state.briefingLastReadAt, [channelId]: nextRead };
    const nextSums = { ...state.briefingSummaries };
    delete nextSums[channelId];
    state.briefingSummaries = nextSums;
    notifyTopics(["briefing", "list"], { persist: true });
  }

  function markAllBriefingRead() {
    const t = Math.floor(now() / 1000);
    const next = { ...state.briefingLastReadAt };
    for (const ch of getFollowedChannels()) next[ch.id] = t;
    state.briefingLastReadAt = next;
    state.briefingSummaries = {};
    notifyTopics(["briefing", "list"], { persist: true });
  }

  function setBriefingSummary(channelId, summary) {
    state.briefingSummaries = { ...state.briefingSummaries, [channelId]: summary };
    notifyTopics(["briefing"], { persist: true });
  }

  function toggleBriefingExpanded(channelId) {
    state.briefingExpanded = { ...state.briefingExpanded, [channelId]: !state.briefingExpanded[channelId] };
    notifyTopics(["briefing"], { persist: false });
  }

  function setConnection(connectionState, connectionDetail = "", syncCoverage) {
    state.connectionState = connectionState;
    state.connectionDetail = connectionDetail;
    if (syncCoverage) state.syncCoverage = syncCoverage;
    notifyTopics(["ui"], { persist: false });
  }

  function setSyncStatus({ syncing, lastSyncedAt } = {}) {
    if (syncing !== undefined) state.syncing = Boolean(syncing);
    if (lastSyncedAt !== undefined) state.lastSyncedAt = Number(lastSyncedAt || 0);
    notifyTopics(["ui"], { persist: false });
  }

  function setFilterKind(filterKind) {
    state.filterKind = filterKind;
    notifyTopics(["list", "ui"], { persist: false });
  }

  function setSearchQuery(q) {
    state.searchQuery = q;
    notifyTopics(["list"], { persist: false });
  }

  function setSelectedAgent(pubkey) {
    state.selectedAgentPubkey = pubkey;
    notifyTopics(["ui"], { persist: true });
  }

  function setDefaultResearchAgent(pubkey) {
    state.defaultResearchAgentPubkey = String(pubkey || "").trim();
    notifyTopics(["ui"], { persist: true });
  }

  function acceptAgentConsent() {
    state.agentConsentAccepted = true;
    notifyTopics(["ui"], { persist: true });
  }

  function acceptBriefingConsent() {
    state.briefingConsentAccepted = true;
    notifyTopics(["ui", "briefing"], { persist: true });
  }

  function setAutoDraftReplies(enabled) {
    state.autoDraftReplies = Boolean(enabled);
    notifyTopics(["ui"], { persist: true });
  }

  function setDraftVoiceInstructions(text) {
    state.draftVoiceInstructions = String(text || "").slice(0, 1500);
    notifyTopics(["ui"], { persist: true });
  }

  function markAskAutoDrafted(askId, ts) {
    const resolved = resolveWorkHost(askId, { create: true });
    if (!resolved) return;
    resolved.host.autoDraftedForTs = String(ts || resolved.host.latestTs || "");
  }

  function setOrigin(target, label = "") {
    state.originTarget = target || null;
    state.originLabel = label || "";
    notifyTopics(["ui"], { persist: false });
  }

  function replaceState(nextState, persist = true) {
    for (const t of undoTimers.values()) clearTimeout(t);
    for (const t of sentTimers.values()) clearTimeout(t);
    undoTimers.clear();
    sentTimers.clear();
    searchHaystackCache.clear();
    seenQueue.length = 0;
    for (const k of Object.keys(nextState.seenMessageTs || {})) seenQueue.push(k);
    state = nextState;
    ensureValidSelection();
    emit(persist);
  }

  function upsertUsers(userMap) {
    state.users = { ...state.users, ...userMap };
    // Automatically refresh any DM channels still showing raw U0... IDs or raw mpdm-... slugs!
    const selfUserId = state.workspace?.userId || "";
    let channelsChanged = false;
    const nextChannels = { ...state.channels };
    for (const [id, ch] of Object.entries(nextChannels)) {
      if (!ch) continue;
      if (ch.isIm && ch.userId && state.users[ch.userId]?.name) {
        const resolved = state.users[ch.userId].name;
        if (ch.name !== resolved && (/^[UW][A-Z0-9]{6,}$/.test(ch.name || "") || ch.name === ch.userId || ch.name === "Direct message")) {
          nextChannels[id] = { ...ch, name: resolved };
          channelsChanged = true;
        }
      } else if (ch.isMpim && /^mpdm-/i.test(ch.name || "")) {
        const pretty = formatMpimName(ch.name, state.users, selfUserId);
        if (pretty && pretty !== ch.name) {
          nextChannels[id] = { ...ch, name: pretty };
          channelsChanged = true;
        }
      }
    }
    if (channelsChanged) state.channels = nextChannels;
    searchHaystackCache.clear();
    notifyTopics(["list", "ui", "channels"], { persist: channelsChanged });
  }

  function upsertChannels(channelList) {
    const next = { ...state.channels };
    const selfUserId = state.workspace?.userId || "";
    for (const ch of channelList) {
      if (!ch || !ch.id) continue;
      const isIm = Boolean(ch.is_im || ch.isIm);
      const isMpim = Boolean(ch.is_mpim || ch.isMpim);
      const userId = ch.user || ch.userId || next[ch.id]?.userId || "";
      const rawName = ch.name || next[ch.id]?.name || ch.id;
      const resolvedName = isIm
        ? (userId && state.users[userId]?.name) || rawName
        : isMpim
          ? formatMpimName(rawName, state.users, selfUserId)
          : rawName;
      next[ch.id] = {
        id: ch.id,
        name: resolvedName,
        isIm,
        isMpim,
        isPrivate: Boolean(ch.is_private || ch.isPrivate),
        userId,
        updated: normalizeChannelUpdatedSec(ch, next[ch.id]?.updated),
      };
    }
    state.channels = next;
    notifyTopics(["list", "ui", "channels", "briefing"], { persist: true });
  }

  function dispose() {
    for (const t of undoTimers.values()) clearTimeout(t);
    for (const t of sentTimers.values()) clearTimeout(t);
    undoTimers.clear();
    sentTimers.clear();
    listeners.clear();
    topicListeners.clear();
  }

  return {
    getState,
    getVersion,
    getWorkTarget,
    subscribe,
    subscribeTopic,
    getAccountKey,
    getChannelRule,
    isChannelMuted,
    getOpenAsks,
    getSnoozedAsks,
    getDoneAsks,
    getProgressCounts,
    getFilteredAsks,
    getFollowedChannels,
    getUnreadBriefingMessages,
    getUnreadBriefingChannels,
    canSendNow,
    receiveMessage,
    ingestThreadMessages,
    openDirectThread,
    selectAsk,
    setPanelView,
    setActiveTab,
    setDraft,
    setReplyBroadcast,
    setPrivateDraft,
    setDraftJob,
    clearDraftJob,
    upsertResearchNote,
    toggleResearchNoteIncluded,
    removeResearchNote,
    acceptPrivateDraft,
    keepOriginalDraft,
    openReview,
    returnToEdit,
    acknowledgePendingAndUnpauseReview,
    beginSend,
    undoSend,
    maybeMoveUndoToToast,
    keepUnconfirmedForLater,
    resolveUnconfirmedWithCheck,
    moveAskToDone,
    undoDoneOrSnooze,
    snoozeAsk,
    wakeExpiredSnoozes,
    toggleSaved,
    applyReaction,
    updateOwnMessage,
    removeOwnMessage,
    setChannelComposer,
    setBrowseChannel,
    setChannelHistory,
    appendChannelMessage,
    setChannelPins,
    setCustomEmoji,
    setRemoteSearch,
    setChannelRule,
    setSpotAsks,
    markBriefingChannelRead,
    markAllBriefingRead,
    setBriefingSummary,
    toggleBriefingExpanded,
    setConnection,
    setSyncStatus,
    setFilterKind,
    setSearchQuery,
    setSelectedAgent,
    setDefaultResearchAgent,
    acceptAgentConsent,
    acceptBriefingConsent,
    setAutoDraftReplies,
    setDraftVoiceInstructions,
    markAskAutoDrafted,
    setOrigin,
    replaceState,
    upsertUsers,
    upsertChannels,
    recordParticipation,
    dispose,
  };
}
