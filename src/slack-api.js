// Slack Web API + Socket Mode transport for Buzz Desktop plugins.
// Uses Buzz's ctx.host.request / ctx.host.requestOnce / ctx.host.requestBytes
// (manifest.host.networkOrigins: ["https://slack.com", "https://files.slack.com"])
// and native WebSocket (wss:// is permitted by Buzz Desktop CSP).

export const SLACK_API_ORIGIN = "https://slack.com";
export const SLACK_FILES_ORIGIN = "https://files.slack.com";

export const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Generates a canonical RFC-4122 UUID v4 (required by Buzz's host.requestOnce). */
export function generateUuidV4() {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return globalThis.crypto.randomUUID().toLowerCase();
  }
  const bytes = new Uint8Array(16);
  if (typeof globalThis.crypto?.getRandomValues === "function") {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export const SLACK_APP_MANIFEST = {
  display_information: {
    name: "Buzz Slack Companion",
    description: "Private 1:1 Slack companion inside Buzz Desktop.",
    background_color: "#1b1d21",
  },
  oauth_config: {
    scopes: {
      user: [
        "channels:read",
        "channels:history",
        "channels:write",
        "groups:read",
        "groups:history",
        "groups:write",
        "im:read",
        "im:history",
        "im:write",
        "mpim:read",
        "mpim:history",
        "mpim:write",
        "users:read",
        "usergroups:read",
        "chat:write",
        "reactions:read",
        "reactions:write",
        "emoji:read",
        "search:read",
        "pins:read",
        "pins:write",
        "files:read",
      ],
    },
  },
  settings: {
    event_subscriptions: {
      user_events: [
        "message.channels",
        "message.groups",
        "message.im",
        "message.mpim",
        "reaction_added",
        "reaction_removed",
      ],
    },
    org_deploy_enabled: false,
    socket_mode_enabled: true,
    token_rotation_enabled: false,
  },
};

export function formatSlackManifestJson() {
  return JSON.stringify(SLACK_APP_MANIFEST, null, 2);
}

/** One-click Slack URL that pre-fills Create App from Manifest with every scope and Socket Mode enabled. */
export function buildSlackManifestUrl() {
  return `https://api.slack.com/apps?new_app=1&manifest_json=${encodeURIComponent(JSON.stringify(SLACK_APP_MANIFEST))}`;
}

/** Native macOS/desktop deep link to a Slack channel. */
export function buildSlackDeepLink(teamId, channelId) {
  if (!teamId || !channelId) return "";
  return `slack://channel?team=${encodeURIComponent(teamId)}&id=${encodeURIComponent(channelId)}`;
}

/**
 * Parses a Slack web permalink (/archives/… or app.slack.com/client/…) into
 * { channelId, messageTs, threadTs, isExplicitThread, workspaceHost }.
 */
export function parseSlackPermalink(url) {
  const raw = String(url || "").trim();
  const archive = raw.match(
    /^https:\/\/((?:[a-z0-9-]+\.)?slack\.com)\/archives\/([A-Z0-9_]+)(?:\/p(\d{10})(\d{6}))?/i,
  );
  if (archive) {
    const workspaceHost = archive[1].toLowerCase();
    const channelId = archive[2];
    const messageTs = archive[3] && archive[4] ? `${archive[3]}.${archive[4]}` : "";
    let queryThreadTs = "";
    try {
      const u = new URL(raw);
      queryThreadTs = u.searchParams.get("thread_ts") || "";
    } catch {}
    return {
      workspaceHost,
      channelId,
      messageTs,
      threadTs: queryThreadTs || messageTs,
      isExplicitThread: Boolean(queryThreadTs),
    };
  }
  const client = raw.match(
    /^https:\/\/(app\.slack\.com)\/client\/([A-Z0-9_]+)\/([A-Z0-9_]+)(?:\/thread\/[A-Z0-9_]+-(\d+\.\d+))?/i,
  );
  if (client) {
    const workspaceHost = client[1].toLowerCase();
    const teamId = client[2];
    const channelId = client[3];
    const threadTs = client[4] || "";
    return {
      workspaceHost,
      teamId,
      channelId,
      messageTs: threadTs,
      threadTs,
      isExplicitThread: Boolean(threadTs),
    };
  }
  return null;
}

/** True when a URL points to a Slack channel, message, or thread that can open in Slack companion. */
export function isSlackCompanionUrl(url) {
  return parseSlackPermalink(url) !== null;
}

/** Strict Slack-only URL validator before opening externally via macOS `open`. */
export function isSafeSlackExternalUrl(url) {
  const clean = String(url || "").trim();
  if (!clean || clean.startsWith("-") || /[\x00-\x1f\x7f]/.test(clean)) return false;
  return /^(?:https:\/\/(?:[a-z0-9-]+\.)*slack\.com\/|slack:\/\/)/i.test(clean);
}

/** Strict validator for general external links inside Slack messages (https/http/slack only). */
export function isSafeExternalUrl(url) {
  const clean = String(url || "").trim();
  if (!clean || clean.startsWith("-") || /[\x00-\x1f\x7f]/.test(clean)) return false;
  try {
    const parsed = new URL(clean);
    return parsed.protocol === "https:" || parsed.protocol === "http:" || parsed.protocol === "slack:";
  } catch {
    return false;
  }
}

/** Formats a Slack permalink fallback URL when chat.getPermalink isn't cached. */
export function buildSlackPermalink(teamUrl, channelId, ts, threadTs) {
  const base = String(teamUrl || "https://slack.com/").replace(/\/+$/, "");
  const cleanTs = String(ts || "").replace(".", "");
  if (!channelId || !cleanTs) return base;
  const url = `${base}/archives/${encodeURIComponent(channelId)}/p${cleanTs}`;
  if (threadTs && threadTs !== ts) {
    return `${url}?thread_ts=${encodeURIComponent(threadTs)}&cid=${encodeURIComponent(channelId)}`;
  }
  return url;
}

/**
 * Normalizes raw user text and Slack-stored mrkdwn for delivery comparison.
 * Slack encodes &, <, > as HTML entities and wraps URLs/emails in <url|label>.
 */
export function normalizeSlackCompareText(text) {
  return String(text || "")
    .replace(/<(?:mailto:)?([^|>]+)\|([^>]+)>/g, (_, target, label) => {
      // Slack rewrites bare URLs as <https://example.com|example.com> or keeps label
      return String(label || target).trim();
    })
    .replace(/<(https?:\/\/[^>]+)>/g, "$1")
    .replace(/<mailto:([^>]+)>/g, "$1")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\s+/g, " ")
    .trim();
}

/** Normalizes Slack API error strings into clear, actionable messages. */
export function describeSlackError(code, fallback) {
  switch (code) {
    case "invalid_auth":
    case "token_revoked":
    case "account_inactive":
      return "Your Slack token is no longer valid. Update it in Slack setup.";
    case "missing_scope":
      return "Your Slack app is missing a required user scope. Check the app manifest and reinstall it in Slack.";
    case "channel_not_found":
      return "Slack couldn't find that channel or you no longer have access.";
    case "not_in_channel":
      return "You're not a member of that Slack channel.";
    case "ratelimited":
      return "Slack rate-limited requests briefly. Retrying automatically.";
    case "msg_too_long":
      return "That reply is longer than Slack allows in a single message.";
    case "already_reacted":
      return "You already added that reaction.";
    case "no_reaction":
      return "That reaction was already removed.";
    case "cant_update_message":
    case "cant_delete_message":
      return "You can only edit or delete your own Slack messages.";
    case "already_pinned":
      return "That message is already pinned.";
    case "no_pin":
      return "That message isn't pinned.";
    default:
      return fallback || (code ? `Slack returned: ${code}` : "Couldn't reach Slack.");
  }
}

/**
 * Creates a Slack API client backed by Buzz's ctx.host.
 * All HTTP traffic stays strictly on https://slack.com (and https://files.slack.com for private files).
 */
export function createSlackClient(host, { WebSocketCtor } = {}) {
  if (!host || typeof host.request !== "function") {
    throw new Error("Buzz host.request capability is required");
  }

  async function apiGet(method, token, params = {}, timeoutMs = 20000) {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null && v !== "") qs.set(k, String(v));
    }
    const query = qs.toString();
    const url = `${SLACK_API_ORIGIN}/api/${method}${query ? `?${query}` : ""}`;
    const res = await host.request({
      url,
      method: "GET",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
      },
      timeoutMs,
    });
    return parseApiResponse(res);
  }

  async function apiPost(method, token, payload = {}, { timeoutMs = 20000, once } = {}) {
    const url = `${SLACK_API_ORIGIN}/api/${method}`;
    const req = {
      url,
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json; charset=utf-8",
        Accept: "application/json",
      },
      body: JSON.stringify(payload),
      timeoutMs,
    };
    if (once) {
      if (typeof host.requestOnce === "function") {
        const res = await host.requestOnce(req, once);
        return parseApiResponse(res);
      }
      // Only fall back to host.request if the host itself does not expose requestOnce (e.g. legacy mock).
    }
    const res = await host.request(req);
    return parseApiResponse(res);
  }

  function parseApiResponse(res) {
    const status = Number(res?.status || 0);
    const retryAfter = Number(res?.headers?.["retry-after"] || res?.headers?.["Retry-After"] || 0);
    if (status === 429) {
      const err = new Error(describeSlackError("ratelimited"));
      err.code = "ratelimited";
      err.retryAfterSec = retryAfter > 0 ? retryAfter : 5;
      err.httpStatus = 429;
      throw err;
    }
    let data = null;
    try {
      data = JSON.parse(res?.body || "{}");
    } catch {
      const err = new Error(`Unexpected response from Slack (HTTP ${status || "?"})`);
      err.code = "invalid_json";
      err.httpStatus = status;
      throw err;
    }
    if (status < 200 || status >= 300) {
      const err = new Error(describeSlackError(data?.error, `Slack HTTP ${status}`));
      err.code = data?.error || `http_${status}`;
      err.httpStatus = status;
      throw err;
    }
    if (!data?.ok) {
      const err = new Error(describeSlackError(data?.error));
      err.code = data?.error || "slack_error";
      err.needed = data?.needed;
      err.provided = data?.provided;
      err.httpStatus = status;
      throw err;
    }
    const rawScopes = res?.headers?.["x-oauth-scopes"] || res?.headers?.["X-OAuth-Scopes"] || "";
    if (rawScopes) {
      data._oauthScopes = String(rawScopes)
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    }
    return data;
  }

  async function authTest(userToken) {
    const data = await apiPost("auth.test", userToken, {});
    return {
      userId: data.user_id,
      userName: data.user,
      teamId: data.team_id,
      teamName: data.team,
      teamUrl: data.url || "https://slack.com/",
      enterpriseId: data.enterprise_id || null,
      scopes: Array.isArray(data._oauthScopes) ? data._oauthScopes : [],
    };
  }

  async function getPermalink(userToken, channel, messageTs) {
    const data = await apiGet("chat.getPermalink", userToken, {
      channel,
      message_ts: messageTs,
    });
    return data.permalink || "";
  }

  async function openSocketUrl(appToken) {
    const data = await apiPost("apps.connections.open", appToken, {});
    if (!data.url || !String(data.url).startsWith("wss://")) {
      throw new Error("Slack did not return a Socket Mode WebSocket URL.");
    }
    return data.url;
  }

  async function listConversations(userToken, { maxPages = 10 } = {}) {
    const out = [];
    let cursor = "";
    for (let page = 0; page < maxPages; page++) {
      const data = await apiGet("users.conversations", userToken, {
        types: "public_channel,private_channel,im,mpim",
        exclude_archived: "true",
        limit: 200,
        cursor,
      });
      if (Array.isArray(data.channels)) out.push(...data.channels);
      cursor = data.response_metadata?.next_cursor || "";
      if (!cursor) break;
    }
    return out;
  }

  async function listUsers(userToken, { maxPages = 12 } = {}) {
    const out = [];
    let cursor = "";
    for (let page = 0; page < maxPages; page++) {
      const data = await apiGet("users.list", userToken, { limit: 200, cursor });
      if (Array.isArray(data.members)) {
        for (const u of data.members) {
          if (!u?.id || u.deleted) continue;
          const p = u.profile || {};
          out.push({
            id: u.id,
            name: p.display_name_normalized || p.display_name || p.real_name_normalized || u.real_name || u.name || u.id,
            realName: p.real_name || u.real_name || u.name || u.id,
            handle: u.name || u.id,
            avatar: p.image_72 || p.image_48 || p.image_32 || "",
            isBot: Boolean(u.is_bot),
          });
        }
      }
      cursor = data.response_metadata?.next_cursor || "";
      if (!cursor) break;
    }
    return out;
  }

  async function getUserInfo(userToken, userId) {
    const data = await apiGet("users.info", userToken, { user: userId });
    const u = data.user || {};
    const p = u.profile || {};
    return {
      id: u.id || userId,
      name: p.display_name_normalized || p.display_name || p.real_name_normalized || u.real_name || u.name || userId,
      realName: p.real_name || u.real_name || u.name || userId,
      handle: u.name || userId,
      avatar: p.image_72 || p.image_48 || p.image_32 || "",
      isBot: Boolean(u.is_bot),
    };
  }

  async function listUsergroups(userToken) {
    try {
      const data = await apiGet("usergroups.list", userToken, {
        include_users: "true",
        include_disabled: "false",
      });
      return Array.isArray(data.usergroups) ? data.usergroups : [];
    } catch {
      return [];
    }
  }

  async function listEmoji(userToken, { strict = false } = {}) {
    try {
      const data = await apiGet("emoji.list", userToken, {});
      const raw = data.emoji || {};
      const resolved = {};
      for (const [name, val] of Object.entries(raw)) {
        let cur = String(val || "");
        let hops = 0;
        while (cur.startsWith("alias:") && hops < 5) {
          const target = cur.slice(6);
          if (raw[target]) {
            cur = String(raw[target]);
          } else {
            cur = `alias:${target}`;
            break;
          }
          hops++;
        }
        if (/^https:\/\//i.test(cur) || cur.startsWith("alias:")) {
          resolved[name] = cur;
        }
      }
      return resolved;
    } catch (err) {
      if (strict) throw err;
      return {};
    }
  }

  async function getHistoryPage(userToken, channel, { oldest, latest, limit = 50, cursor, inclusive } = {}) {
    const data = await apiGet("conversations.history", userToken, {
      channel,
      oldest,
      latest,
      limit,
      cursor,
      inclusive: inclusive ? "true" : undefined,
    });
    return {
      messages: Array.isArray(data.messages) ? data.messages : [],
      missingMessages: !Array.isArray(data.messages),
      hasMore: Boolean(data.has_more),
      nextCursor: data.response_metadata?.next_cursor || "",
    };
  }

  /** Reads one page, or every page with `all`. A read that can't be completed throws, so sync cursors never skip a gap. */
  async function collectMessages(fetchPage, all) {
    const first = await fetchPage();
    const messages = first.messages;
    const cursors = new Set();
    for (let page = first; all && (page.hasMore || page.nextCursor || page.missingMessages); ) {
      if (page.missingMessages || !page.nextCursor || cursors.has(page.nextCursor)) {
        throw Object.assign(new Error("Slack returned an incomplete page."), { code: "incomplete_read" });
      }
      cursors.add(page.nextCursor);
      page = await fetchPage(page.nextCursor);
      messages.push(...page.messages);
    }
    return messages;
  }

  async function getHistory(userToken, channel, { all = false, ...opts } = {}) {
    return collectMessages((cursor) => getHistoryPage(userToken, channel, { ...opts, cursor }), all);
  }

  async function getRepliesPage(userToken, channel, threadTs, { oldest, latest, limit = 60, cursor, inclusive } = {}) {
    const data = await apiGet("conversations.replies", userToken, {
      channel,
      ts: threadTs,
      oldest,
      latest,
      limit,
      cursor,
      inclusive: inclusive ? "true" : undefined,
    });
    return {
      messages: Array.isArray(data.messages) ? data.messages : [],
      missingMessages: !Array.isArray(data.messages),
      hasMore: Boolean(data.has_more),
      nextCursor: data.response_metadata?.next_cursor || "",
    };
  }

  async function getReplies(userToken, channel, threadTs, { all = false, ...opts } = {}) {
    return collectMessages((cursor) => getRepliesPage(userToken, channel, threadTs, { ...opts, cursor }), all);
  }

  /**
   * Sends a Slack reply as the authenticated user.
   * Requires canonical UUID callId for Buzz's host.requestOnce so IPC never resends.
   * Separates definite pre-dispatch / 4xx rejection from ambiguous unconfirmed delivery.
   */
  async function postReply(userToken, { channel, threadTs, text, replyBroadcast = false, callId, isEligible }) {
    const id = callId || generateUuidV4();
    if (!UUID_V4_RE.test(id)) {
      return {
        outcome: "rejected",
        code: "invalid_call_id",
        error: "Send request requires a valid UUID callId.",
      };
    }
    const payload = {
      channel,
      text,
      ...(threadTs ? { thread_ts: threadTs } : {}),
      ...(threadTs && replyBroadcast ? { reply_broadcast: true } : {}),
    };
    try {
      const data = await apiPost("chat.postMessage", userToken, payload, {
        timeoutMs: 20000,
        once: {
          callId: id,
          isEligible: typeof isEligible === "function" ? isEligible : () => true,
        },
      });
      if (data?.ts) {
        return {
          outcome: "confirmed",
          ts: data.ts,
          channel: data.channel || channel,
          message: data.message || null,
        };
      }
      return {
        outcome: "unconfirmed",
        error: "Slack returned no message timestamp.",
      };
    } catch (err) {
      const msg = String(err?.message || "");
      // Definite local pre-dispatch rejection (never left the host!)
      const localPreDispatch =
        /Protected requests require|ineligible|Host requests require/i.test(msg);
      const definitive = new Set([
        "invalid_auth",
        "token_revoked",
        "account_inactive",
        "missing_scope",
        "channel_not_found",
        "not_in_channel",
        "is_archived",
        "msg_too_long",
        "no_text",
        "restricted_action",
        "cannot_reply_to_message",
      ]);
      if (localPreDispatch || (err?.code && definitive.has(err.code))) {
        return {
          outcome: "rejected",
          code: err?.code || "rejected",
          error: err?.message || describeSlackError(err?.code),
        };
      }
      return {
        outcome: "unconfirmed",
        code: err?.code || "unconfirmed",
        error: err?.message || "Slack didn't confirm this reply.",
      };
    }
  }

  /**
   * Checks whether an unconfirmed reply actually landed in Slack before allowing any retry.
   * Paginates exhaustively, compares normalized Slack text, enforces strict dispatch-time floor,
   * and NEVER reports "not posted" when pagination is incomplete or errored.
   */
  async function checkReplyDelivered(userToken, { channel, threadTs, userId, text, afterTs, startedAtMs }) {
    const want = normalizeSlackCompareText(text);
    // Strict lower bound: dispatch start time minus 1s clock skew (NEVER 10s earlier!).
    const floorSec = startedAtMs
      ? Math.max(0, startedAtMs / 1000 - 1)
      : Math.max(0, Number(afterTs || 0));

    const matches = [];
    let cursor = "";
    const MAX_PAGES = 10;

    for (let pageIdx = 0; pageIdx < MAX_PAGES; pageIdx++) {
      let page;
      try {
        page = threadTs
          ? await getRepliesPage(userToken, channel, threadTs, {
              oldest: floorSec ? String(floorSec) : undefined,
              limit: 100,
              cursor: cursor || undefined,
              inclusive: true,
            })
          : await getHistoryPage(userToken, channel, {
              oldest: floorSec ? String(floorSec) : undefined,
              limit: 100,
              cursor: cursor || undefined,
              inclusive: true,
            });
      } catch (err) {
        return {
          found: false,
          complete: false,
          error: err?.message || "Couldn't read full Slack history to verify delivery.",
        };
      }

      if (page.missingMessages) {
        return { found: false, complete: false, error: "Slack didn't return message history. Check again before retrying." };
      }
      for (const m of page.messages) {
        if (!m?.ts || m.user !== userId) continue;
        // Thread results include the parent. History can include broadcast replies.
        if (threadTs && (m.ts === threadTs || (m.thread_ts && m.thread_ts !== threadTs))) continue;
        if (!threadTs && m.thread_ts && m.thread_ts !== m.ts) continue;
        const mts = Number(m.ts || 0);
        if (floorSec && mts < floorSec) continue;
        if (normalizeSlackCompareText(m.text) === want) {
          matches.push(m);
        }
      }

      if (page.hasMore && !page.nextCursor) {
        return { found: false, complete: false, error: "Slack returned partial history. Check again before retrying." };
      }
      if (!page.nextCursor) {
        if (matches.length === 1) {
          return { found: true, complete: true, ts: matches[0].ts, message: matches[0] };
        }
        if (matches.length > 1) {
          return {
            found: false,
            complete: false,
            ambiguous: true,
            error: "Found multiple similar replies in Slack. Open Slack to verify before retrying.",
          };
        }
        return { found: false, complete: true };
      }
      cursor = page.nextCursor;
    }

    // Reached page cap with more pages remaining: incomplete verification — stay unconfirmed!
    return {
      found: false,
      complete: false,
      error: "Slack returned too many messages to finish checking. Open Slack to verify.",
    };
  }

  // ── 1:1 Slack Actions ──────────────────────────────────────────────────────

  async function addReaction(userToken, { channel, timestamp, name }) {
    const cleanName = String(name || "").replace(/^:+|:+$/g, "");
    try {
      await apiPost("reactions.add", userToken, { channel, timestamp, name: cleanName });
      return { ok: true };
    } catch (err) {
      if (err?.code === "already_reacted") return { ok: true, already: true };
      throw err;
    }
  }

  async function removeReaction(userToken, { channel, timestamp, name }) {
    const cleanName = String(name || "").replace(/^:+|:+$/g, "");
    try {
      await apiPost("reactions.remove", userToken, { channel, timestamp, name: cleanName });
      return { ok: true };
    } catch (err) {
      if (err?.code === "no_reaction") return { ok: true, already: true };
      throw err;
    }
  }

  async function updateMessage(userToken, { channel, ts, text }) {
    const data = await apiPost("chat.update", userToken, { channel, ts, text });
    return { ts: data.ts || ts, text: data.text || text, channel: data.channel || channel };
  }

  async function deleteMessage(userToken, { channel, ts }) {
    await apiPost("chat.delete", userToken, { channel, ts });
    return { ok: true };
  }

  async function openConversation(userToken, { users }) {
    const userList = Array.isArray(users) ? users.join(",") : String(users || "");
    const data = await apiPost("conversations.open", userToken, { users: userList });
    return data.channel || null;
  }

  async function markConversation(userToken, { channel, ts }) {
    await apiPost("conversations.mark", userToken, { channel, ts });
    return { ok: true };
  }

  async function searchMessages(userToken, { query, count = 25, page = 1, sort = "timestamp" }) {
    const data = await apiGet("search.messages", userToken, {
      query,
      count,
      page,
      sort,
      sort_dir: "desc",
    });
    const matches = Array.isArray(data.messages?.matches) ? data.messages.matches : [];
    return {
      total: Number(data.messages?.total || matches.length),
      matches: matches.map((m) => ({
        ts: String(m.ts || ""),
        channelId: m.channel?.id || "",
        channelName: m.channel?.name || "",
        isIm: Boolean(m.channel?.is_im),
        isMpim: Boolean(m.channel?.is_mpim),
        user: m.user || "",
        username: m.username || "",
        text: String(m.text || ""),
        permalink: m.permalink || "",
      })),
    };
  }

  async function listPins(userToken, channel) {
    try {
      const data = await apiGet("pins.list", userToken, { channel });
      return Array.isArray(data.items)
        ? data.items
            .map((it) => it?.message?.ts)
            .filter(Boolean)
            .map(String)
        : [];
    } catch {
      return [];
    }
  }

  async function addPin(userToken, { channel, timestamp }) {
    try {
      await apiPost("pins.add", userToken, { channel, timestamp });
      return { ok: true };
    } catch (err) {
      if (err?.code === "already_pinned") return { ok: true };
      throw err;
    }
  }

  async function removePin(userToken, { channel, timestamp }) {
    try {
      await apiPost("pins.remove", userToken, { channel, timestamp });
      return { ok: true };
    } catch (err) {
      if (err?.code === "no_pin") return { ok: true };
      throw err;
    }
  }

  /**
   * Detects real image MIME type from base64 magic bytes (rejects Slack HTML login redirects!).
   */
  function detectImageMimeFromBase64(b64) {
    const clean = String(b64 || "").trim();
    if (!clean || clean.length < 16) return "";
    if (clean.startsWith("iVBORw0KGgo")) return "image/png";
    if (clean.startsWith("/9j/")) return "image/jpeg";
    if (clean.startsWith("R0lGOD")) return "image/gif";
    if (clean.startsWith("UklGR")) return "image/webp";
    return "";
  }

  /**
   * Fetches an authenticated private Slack image (https://files.slack.com/...) using
   * Buzz's declared `fetch-slack-file` host command (curl -K - on stdin, zero argv/ps exposure),
   * returning a CSP-safe `data:image/...;base64,...` URL after verifying image magic bytes.
   */
  async function fetchPrivateImageDataUrl(userToken, url) {
    const cleanUrl = String(url || "").trim();
    if (!/^https:\/\/files\.slack\.com\/[^\s"'\\]+$/i.test(cleanUrl)) {
      return { url: "", reason: "invalid_url" };
    }
    if (!userToken || /[\r\n"'\\]/.test(userToken)) {
      return { url: "", reason: "invalid_token" };
    }
    if (typeof host.runCommand !== "function") {
      return { url: "", reason: "command_unavailable" };
    }
    try {
      const b64 = await host.runCommand("fetch-slack-file", `${userToken}\n${cleanUrl}\n`);
      if (!b64 || !b64.trim()) {
        return { url: "", reason: "empty_or_too_large" };
      }
      const trimmed = b64.trim();
      const mime = detectImageMimeFromBase64(trimmed);
      if (!mime) {
        // Slack returned an HTML sign-in page instead of image bytes (usually missing files:read scope)
        return { url: "", reason: "not_image_or_missing_scope" };
      }
      return { url: `data:${mime};base64,${trimmed}`, reason: "" };
    } catch {
      return { url: "", reason: "fetch_failed" };
    }
  }

  /**
   * Manages a resilient Slack Socket Mode WebSocket connection with sleep/wake liveness check.
   */
  function createSocket({ appToken, onEvent, onStatus, onReconnect }) {
    const WS = WebSocketCtor || (typeof WebSocket !== "undefined" ? WebSocket : null);
    let stopped = false;
    let ws = null;
    let retryTimer = null;
    let watchdogTimer = null;
    let lastTickAt = Date.now();
    let attempt = 0;
    let everConnected = false;
    let connectSeq = 0;
    let helloAt = 0;

    const closeSocket = (target) => {
      try { target?.close(); } catch {}
    };

    const setStatus = (state, detail = "") => {
      try {
        onStatus?.(state, detail);
      } catch {}
    };

    const scheduleReconnect = (reason) => {
      if (stopped) return;
      clearTimeout(retryTimer);
      const delay = Math.min(30000, 1500 * Math.pow(2, Math.min(attempt, 4))) + Math.floor(Math.random() * 600);
      attempt += 1;
      setStatus("reconnecting", reason || "Reconnecting to Slack…");
      retryTimer = setTimeout(() => {
        if (!stopped) void connect();
      }, delay);
    };

    async function connect() {
      if (stopped) return;
      clearTimeout(retryTimer);
      const seq = ++connectSeq;
      if (!WS) {
        setStatus("disconnected", "WebSocket is unavailable in this environment.");
        return;
      }
      setStatus(everConnected ? "reconnecting" : "connecting", "");
      let url;
      try {
        url = await openSocketUrl(appToken);
      } catch (err) {
        if (stopped || seq !== connectSeq) return;
        if (err?.code === "invalid_auth" || err?.code === "token_revoked") {
          setStatus("error", describeSlackError(err.code));
          return;
        }
        scheduleReconnect(err?.message || "Couldn't open Slack Socket Mode.");
        return;
      }
      if (stopped || seq !== connectSeq) return;
      const previous = ws;
      let current;
      try {
        current = new WS(url);
      } catch (err) {
        scheduleReconnect(err?.message || "WebSocket error");
        return;
      }
      ws = current;

      current.onmessage = (ev) => {
        if (stopped) return;
        let frame;
        try {
          frame = JSON.parse(String(ev.data || "{}"));
        } catch {
          return;
        }
        // Ack on the socket that delivered the envelope: a retiring socket can still deliver during a handover.
        if (frame.envelope_id && current.readyState === 1) {
          try {
            current.send(JSON.stringify({ envelope_id: frame.envelope_id }));
          } catch {}
        }
        if (frame.type === "events_api" && frame.payload?.event) {
          try {
            onEvent?.(frame.payload.event, frame.payload);
          } catch {}
          return;
        }
        if (current !== ws) return;
        if (frame.type === "hello") {
          const wasConnected = everConnected;
          everConnected = true;
          attempt = 0;
          helloAt = Date.now();
          closeSocket(previous);
          setStatus("live", "");
          if (wasConnected) {
            try { onReconnect?.(); } catch {}
          }
        } else if (frame.type === "disconnect") {
          // Open the replacement first so no events are lost, but back off if Slack keeps dropping us.
          if (Date.now() - helloAt > 10000) void connect();
          else scheduleReconnect("Slack requested reconnect…");
        }
      };

      current.onerror = () => {};

      current.onclose = () => {
        if (stopped || current !== ws) return;
        ws = null;
        scheduleReconnect("Connection dropped.");
      };
    }

    const reconnectNow = () => {
      if (stopped) return;
      attempt = 0;
      const old = ws;
      ws = null;
      closeSocket(old);
      void connect();
    };

    // Liveness / macOS sleep-wake watchdog: if wall-clock jumped > 60s, reconnect & catch up!
    watchdogTimer = setInterval(() => {
      if (stopped) return;
      const nowMs = Date.now();
      const gap = nowMs - lastTickAt;
      lastTickAt = nowMs;
      if (gap > 60000) reconnectNow();
    }, 25000);

    void connect();

    return {
      stop() {
        stopped = true;
        clearTimeout(retryTimer);
        clearInterval(watchdogTimer);
        closeSocket(ws);
        ws = null;
      },
      reconnectNow,
    };
  }

  return {
    authTest,
    getPermalink,
    openSocketUrl,
    listConversations,
    listUsers,
    getUserInfo,
    listUsergroups,
    listEmoji,
    getHistory,
    getHistoryPage,
    getReplies,
    getRepliesPage,
    postReply,
    checkReplyDelivered,
    addReaction,
    removeReaction,
    updateMessage,
    deleteMessage,
    openConversation,
    markConversation,
    searchMessages,
    listPins,
    addPin,
    removePin,
    fetchPrivateImageDataUrl,
    createSocket,
  };
}
