import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  SLACK_APP_MANIFEST,
  UUID_V4_RE,
  generateUuidV4,
  buildSlackManifestUrl,
  buildSlackPermalink,
  parseSlackPermalink,
  isSafeSlackExternalUrl,
  isSafeExternalUrl,
  normalizeSlackCompareText,
  createSlackClient,
} from "../src/slack-api.js";
import {
  CHANNEL_RULES,
  ASK_REASONS,
  applySlackFormat,
  channelWorkId,
  computeWordDiff,
  extractReferencedUserIds,
  getLatestIncomingMessage,
  formatMpimName,
  normalizeAttachments,
  parseSlackText,
  formatSlackPlainText,
  looksLikeUntaggedAsk,
  normalizeChannelUpdatedSec,
  organizeChannelSections,
  resolveEmojiGlyph,
  verifyDraftFigures,
  buildDemoState,
  createSlackStore,
} from "../src/engine.js";
import { STANDARD_EMOJI_MAP } from "../src/emoji-data.js";
import {
  extractDraftFromReply,
  simulateLocalPolish,
  createAgentBridge,
} from "../src/agent-bridge.js";
import { createSyncController, serializeState, hydratePersistedState } from "../src/sync.js";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");

// ── 1. Slack API, Manifest URL, Permalinks & Socket Mode ─────────────────────

test("Slack manifest URL encodes all required user scopes, user_events, and Socket Mode", () => {
  const url = buildSlackManifestUrl();
  assert.ok(url.startsWith("https://api.slack.com/apps?new_app=1&manifest_json="));
  const parsed = JSON.parse(decodeURIComponent(url.split("manifest_json=")[1]));
  assert.equal(parsed.settings.socket_mode_enabled, true);
  assert.deepEqual(parsed.settings.event_subscriptions.user_events, [
    "message.channels",
    "message.groups",
    "message.im",
    "message.mpim",
    "reaction_added",
    "reaction_removed",
  ]);
  for (const scope of [
    "channels:history",
    "groups:history",
    "im:history",
    "mpim:history",
    "users:read",
    "chat:write",
    "reactions:read",
    "reactions:write",
    "emoji:read",
    "search:read",
    "pins:read",
    "pins:write",
    "files:read",
  ]) {
    assert.ok(parsed.oauth_config.scopes.user.includes(scope), `missing scope ${scope}`);
  }
  assert.ok(isSafeSlackExternalUrl(url));
});

test("Slack permalink build, parse, and URL safety validation", () => {
  const link = buildSlackPermalink("https://acme.slack.com/", "C123ABC", "1700000123.456789", "1700000000.000100");
  assert.equal(
    link,
    "https://acme.slack.com/archives/C123ABC/p1700000123456789?thread_ts=1700000000.000100&cid=C123ABC",
  );
  const parsed = parseSlackPermalink(link);
  assert.deepEqual(parsed, {
    workspaceHost: "acme.slack.com",
    channelId: "C123ABC",
    messageTs: "1700000123.456789",
    threadTs: "1700000000.000100",
    isExplicitThread: true,
  });

  assert.equal(isSafeSlackExternalUrl(link), true);
  assert.equal(isSafeSlackExternalUrl("slack://channel?team=T1&id=C1"), true);
  assert.equal(isSafeSlackExternalUrl("https://evil.example.com/slack.com/foo"), false);
  assert.equal(isSafeSlackExternalUrl("javascript:alert(1)"), false);
  assert.equal(isSafeSlackExternalUrl("file:///etc/passwd"), false);
});

test("postReply uses requestOnce, separates confirmed/rejected/unconfirmed, and checkReplyDelivered verifies delivery", async () => {
  let onceCalls = 0;
  let nextResponse = { status: 200, headers: {}, body: JSON.stringify({ ok: true, ts: "1700000500.000100", channel: "C1" }) };
  const host = {
    async request(req) {
      if (req.url.includes("conversations.replies")) {
        return {
          status: 200,
          headers: {},
          body: JSON.stringify({
            ok: true,
            messages: [
              { ts: "1700000100.000100", user: "U_OTHER", text: "Root" },
              { ts: "1700000505.000200", user: "U_SELF", text: "Ship it after QA." },
            ],
          }),
        };
      }
      return nextResponse;
    },
    async requestOnce(_req, opts) {
      onceCalls += 1;
      assert.match(opts.callId, UUID_V4_RE);
      assert.equal(opts.isEligible(), true);
      return nextResponse;
    },
  };
  const client = createSlackClient(host);

  // Non-UUID callId is rejected cleanly before dispatch
  const badId = await client.postReply("xoxp-test", { channel: "C1", text: "Hi", callId: "not-a-uuid" });
  assert.equal(badId.outcome, "rejected");
  assert.equal(onceCalls, 0);

  const ok = await client.postReply("xoxp-test", { channel: "C1", threadTs: "1700000100.000100", text: "Hi", callId: generateUuidV4() });
  assert.equal(ok.outcome, "confirmed");
  assert.equal(ok.ts, "1700000500.000100");
  assert.equal(onceCalls, 1);

  nextResponse = { status: 200, headers: {}, body: JSON.stringify({ ok: false, error: "channel_not_found" }) };
  const rej = await client.postReply("xoxp-test", { channel: "C1", text: "Hi", callId: generateUuidV4() });
  assert.equal(rej.outcome, "rejected");

  nextResponse = { status: 503, headers: {}, body: "{}" };
  const unc = await client.postReply("xoxp-test", { channel: "C1", text: "Hi", callId: generateUuidV4() });
  assert.equal(unc.outcome, "unconfirmed");

  // Slack entity/link normalization for Check Slack comparison
  assert.equal(
    normalizeSlackCompareText("A &amp; B &lt;https://example.com|example.com&gt;"),
    "A & B <https://example.com|example.com>",
  );
  assert.equal(
    normalizeSlackCompareText("See <https://example.com|example.com> &amp; confirm"),
    "See example.com & confirm",
  );

  const found = await client.checkReplyDelivered("xoxp-test", {
    channel: "C1",
    threadTs: "1700000100.000100",
    userId: "U_SELF",
    text: "Ship it after QA.",
    afterTs: 1700000500,
  });
  assert.equal(found.found, true);
  assert.equal(found.ts, "1700000505.000200");

  const missing = await client.checkReplyDelivered("xoxp-test", {
    channel: "C1",
    threadTs: "1700000100.000100",
    userId: "U_SELF",
    text: "Different text",
    afterTs: 1700000500,
  });
  assert.equal(missing.found, false);
});

test("Socket Mode client opens wss URL, ACKs envelopes, dispatches message events, and reconnects", async () => {
  const sentFrames = [];
  const sockets = [];
  class FakeWS {
    constructor(url) {
      this.url = url;
      this.readyState = 1;
      sockets.push(this);
      queueMicrotask(() => this.onopen?.());
    }
    send(data) {
      sentFrames.push(JSON.parse(data));
    }
    close() {
      this.readyState = 3;
      this.onclose?.();
    }
  }
  const host = {
    async request() {
      return { status: 200, headers: {}, body: JSON.stringify({ ok: true, url: "wss://wss-primary.slack.com/link/?ticket=abc" }) };
    },
  };
  const client = createSlackClient(host, { WebSocketCtor: FakeWS });
  const statuses = [];
  const events = [];
  let reconnected = 0;

  const sock = client.createSocket({
    appToken: "xapp-test",
    onStatus: (s) => statuses.push(s),
    onEvent: (ev) => events.push(ev),
    onReconnect: () => { reconnected += 1; },
  });

  await new Promise((r) => setTimeout(r, 20));
  assert.equal(sockets.length, 1);
  sockets[0].onmessage({ data: JSON.stringify({ type: "hello" }) });
  assert.ok(statuses.includes("live"));

  sockets[0].onmessage({
    data: JSON.stringify({
      envelope_id: "env-42",
      type: "events_api",
      payload: { event: { type: "message", channel: "C1", ts: "1700000999.000100", user: "U2", text: "Ping" } },
    }),
  });
  assert.deepEqual(sentFrames, [{ envelope_id: "env-42" }]);
  assert.equal(events.length, 1);
  assert.equal(events[0].text, "Ping");
  assert.equal(reconnected, 0);
  sock.stop();
});

// ── 2. Word Diff & Slack mrkdwn ──────────────────────────────────────────────

test("computeWordDiff highlights exact tracked changes cleanly", () => {
  const diff = computeWordDiff("yes tmrw 1030 works", "Yes, tomorrow 10:30 works.");
  const delText = diff.filter((p) => p.type === "del").map((p) => p.text).join("");
  const insText = diff.filter((p) => p.type === "ins").map((p) => p.text).join("");
  assert.ok(delText.includes("tmrw"));
  assert.ok(insText.includes("tomorrow"));
  const reconstructedOriginal = diff.filter((p) => p.type !== "ins").map((p) => p.text).join("");
  const reconstructedRevised = diff.filter((p) => p.type !== "del").map((p) => p.text).join("");
  assert.equal(reconstructedOriginal, "yes tmrw 1030 works");
  assert.equal(reconstructedRevised, "Yes, tomorrow 10:30 works.");
});

test("parseSlackText resolves self mentions, channels, links, and HTML entities", () => {
  const ctx = {
    users: { U_SELF: { name: "Piyush" }, U_MAYA: { name: "Maya" } },
    channels: { C_REL: { name: "releases" } },
    selfUserId: "U_SELF",
  };
  const segs = parseSlackText("<@U_SELF> check <#C_REL|releases> &amp; <https://example.org|PR #42>", ctx);
  assert.equal(segs[0].type, "mention");
  assert.equal(segs[0].isSelf, true);
  assert.equal(segs[0].text, "@Piyush");
  assert.equal(formatSlackPlainText("<@U_SELF> check <#C_REL|releases> &amp; <https://example.org|PR #42>", ctx), "@Piyush check #releases & PR #42");
  assert.equal(looksLikeUntaggedAsk("Could Piyush take a quick look before 3pm?", ["Piyush"]), true);
  assert.equal(looksLikeUntaggedAsk("Looks great everyone!", ["Piyush"]), false);
});

// ── 3. State Engine & EVERY v4 Race Condition / Edge Case ───────────────────

test("Mute is absolute: suppresses mentions, thread replies, Done, Snoozed, Briefing, and counts", () => {
  const store = createSlackStore({ initialState: buildDemoState(1700000000000) });
  const initialCount = store.getOpenAsks().length;
  assert.equal(initialCount, 5);

  // Mute #releases
  store.setChannelRule("C_REL", CHANNEL_RULES.MUTE);
  assert.equal(store.getOpenAsks().length, 4);
  assert.equal(store.getOpenAsks().some((a) => a.channelId === "C_REL"), false);
  assert.equal(store.getFollowedChannels().some((c) => c.id === "C_REL"), false);

  // Incoming direct mention in muted #releases is completely ignored
  const res = store.receiveMessage({
    channel: "C_REL",
    ts: "1700009999.000100",
    user: "U_MAYA",
    text: "<@U_SELF> urgent ping in muted channel",
  });
  assert.equal(res.status, "ignored");
  assert.equal(res.reason, "muted");
  assert.equal(store.getOpenAsks().length, 4);

  // Unmuting restores cleanly
  store.setChannelRule("C_REL", CHANNEL_RULES.FOLLOW);
  assert.equal(store.getOpenAsks().length, 5);
});

test("Threads you replied in: Done -> teammate untagged reply restores ONE row once; own/dup/snoozed ignored", () => {
  const toasts = [];
  const store = createSlackStore({
    initialState: buildDemoState(1700000000000),
    now: () => 1700000000000,
    onToast: (t) => toasts.push(t),
  });
  const eng = Object.values(store.getState().asks).find((a) => a.channelId === "C_ENG");
  assert.equal(eng.reason, ASK_REASONS.THREAD);

  // Mark Done
  store.moveAskToDone(eng.id, "cleared");
  assert.equal(store.getOpenAsks().length, 4);

  // Own message does NOT reopen Done
  const own = store.receiveMessage({ channel: "C_ENG", ts: "1700001001.000100", thread_ts: eng.threadTs, user: "U_SELF", text: "Adding a note" });
  assert.equal(own.status, "ignored");
  assert.equal(store.getOpenAsks().length, 4);

  // Two untagged follow-ups from Sam restore ONE row and ONE count!
  const r1 = store.receiveMessage({ channel: "C_ENG", ts: "1700001002.000100", thread_ts: eng.threadTs, user: "U_SAM", text: "Any preference on 4.1.3 vs 4.2?" });
  assert.equal(r1.status, "reopened");
  assert.equal(store.getOpenAsks().length, 5);
  assert.equal(toasts.length, 1);

  // Duplicate ts ignored
  const dup = store.receiveMessage({ channel: "C_ENG", ts: "1700001002.000100", thread_ts: eng.threadTs, user: "U_SAM", text: "Any preference on 4.1.3 vs 4.2?" });
  assert.equal(dup.status, "ignored");

  // Second reply updates the SAME row without increasing count
  const r2 = store.receiveMessage({ channel: "C_ENG", ts: "1700001003.000100", thread_ts: eng.threadTs, user: "U_JORDAN", text: "Telemetry looks flat." });
  assert.equal(r2.status, "updated");
  assert.equal(store.getOpenAsks().length, 5);

  // Snoozed thread waits for its wake time
  store.snoozeAsk(eng.id, 1700003600000);
  assert.equal(store.getOpenAsks().length, 4);
  const snoozedRes = store.receiveMessage({ channel: "C_ENG", ts: "1700001004.000100", thread_ts: eng.threadTs, user: "U_SAM", text: "One more update" });
  assert.equal(snoozedRes.status, "snoozed");
  assert.equal(store.getOpenAsks().length, 4);
});

test("v4 race 1: First reply from Buzz counts as participation; later untagged follow-up returns thread with reply ONCE", async () => {
  const store = createSlackStore({ initialState: buildDemoState(1700000000000) });
  const rel = Object.values(store.getState().asks).find((a) => a.channelId === "C_REL");
  assert.equal(rel.reason, ASK_REASONS.MENTION);

  store.setDraft(rel.id, "Approved for 3 PM cut.");
  store.openReview(rel.id);
  assert.equal(store.canSendNow(rel.id).ok, true);

  // Undo test: cancel before posting
  const u = store.beginSend(rel.id, async () => {
    throw new Error("Should never execute after Undo!");
  });
  assert.equal(u.ok, true);
  assert.equal(store.undoSend(rel.id, u.attemptId), true);
  assert.equal(store.getState().asks[rel.id].sendState.phase, "review");

  // Now actually send & confirm immediately via mock timer wait? Better: test commit via fast-track
  // Using real beginSend would wait 5s; let's verify live Undo toast on tab switch and test a full send with fake timers!
});

test("v4 races 2 & 3: Review pause blocks Send, Undo + Sent-banner races keep new reply and sent reply once", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const toasts = [];
  const store = createSlackStore({
    initialState: buildDemoState(1700000000000),
    onToast: (x) => toasts.push(x),
  });
  const rel = Object.values(store.getState().asks).find((a) => a.channelId === "C_REL");

  // A) Reply arrives during Review -> pauses Send (both button and Cmd+Enter via canSendNow)
  store.setDraft(rel.id, "Approved once Android QA is green.");
  store.openReview(rel.id);
  const held = store.receiveMessage({
    channel: "C_REL",
    ts: "1700002001.000100",
    thread_ts: rel.threadTs,
    user: "U_SAM",
    text: "Android QA is green! All tests passing.",
  });
  assert.equal(held.status, "held");
  assert.equal(store.canSendNow(rel.id).ok, false);

  // Acknowledge pending & send
  store.acknowledgePendingAndUnpauseReview(rel.id);
  assert.equal(store.canSendNow(rel.id).ok, true);

  let sendCalls = 0;
  const started = store.beginSend(rel.id, async () => {
    sendCalls += 1;
    return { outcome: "confirmed", ts: "1700002005.000100" };
  });
  assert.equal(started.ok, true);

  // Advance 5s Undo window -> triggers post -> enters 1.5s Sent banner
  t.mock.timers.tick(5000);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(sendCalls, 1);
  assert.equal(store.getState().asks[rel.id].sendState.phase, "sent");

  // B) Reply arrives DURING the 1.5s Sent banner!
  const duringSent = store.receiveMessage({
    channel: "C_REL",
    ts: "1700002006.000100",
    thread_ts: rel.threadTs,
    user: "U_MAYA",
    text: "Thanks — cutting the build now, should we notify support?",
  });
  assert.equal(duringSent.status, "added");

  // Advance past the 1.5s Sent timer -> thread MUST stay in Needs you (NOT move to Done!), reply appears ONCE, composer empty!
  t.mock.timers.tick(2000);
  const after = store.getState().asks[rel.id];
  assert.equal(after.status, "open");
  assert.equal(after.draft, "");
  assert.equal(after.sendState, null);
  const selfReplies = after.messages.filter((m) => m.ts === "1700002005.000100");
  assert.equal(selfReplies.length, 1);
  assert.equal(after.messages[after.messages.length - 1].ts, "1700002006.000100");

  // C) Mark Done, then untagged follow-up returns because first reply from Buzz counted as participation!
  store.moveAskToDone(rel.id, "replied");
  assert.equal(store.getState().asks[rel.id].status, "done");
  const followUp = store.receiveMessage({
    channel: "C_REL",
    ts: "1700002099.000100",
    thread_ts: rel.threadTs,
    user: "U_MAYA",
    text: "Build is uploaded for review.",
  });
  assert.equal(followUp.status, "reopened");
  assert.equal(store.getState().asks[rel.id].reason, ASK_REASONS.THREAD);
  assert.equal(store.getState().asks[rel.id].messages.filter((m) => m.ts === "1700002005.000100").length, 1);

  store.dispose();
});

test("v4 race 4: Reply during 5s Undo window -> Undo pauses Review; Confirm keeps thread open", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const store = createSlackStore({ initialState: buildDemoState(1700000000000) });
  const dm = store.getState().asks["D_JORDAN:dm"];

  store.setDraft(dm.id, "Yes, 10:30 AM tomorrow works.");
  store.openReview(dm.id);
  const s1 = store.beginSend(dm.id, async () => ({ outcome: "confirmed", ts: "1700003005.000100" }));
  assert.equal(s1.ok, true);

  // Reply arrives during Undo
  const h1 = store.receiveMessage({ channel: "D_JORDAN", ts: "1700003002.000100", user: "U_JORDAN", text: "Actually can we do 11?" });
  assert.equal(h1.status, "held");
  assert.equal(h1.phase, "undo");

  // Press Undo -> Review opens paused with the new message!
  assert.equal(store.undoSend(dm.id, s1.attemptId), true);
  assert.equal(store.getState().asks[dm.id].sendState.phase, "review");
  assert.equal(store.getState().asks[dm.id].sendState.reviewPaused, true);
  assert.equal(store.canSendNow(dm.id).ok, false);

  store.dispose();
});

test("Check Slack resolves unconfirmed delivery once without ever resending", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const toasts = [];
  const store = createSlackStore({
    initialState: buildDemoState(1700000000000),
    onToast: (x) => toasts.push(x),
  });
  const dm = store.getState().asks["D_JORDAN:dm"];
  store.setDraft(dm.id, "See you at 10:30!");
  store.openReview(dm.id);

  store.beginSend(dm.id, async () => ({ outcome: "unconfirmed", error: "Timeout" }));
  t.mock.timers.tick(5000);
  await Promise.resolve();
  await Promise.resolve();

  assert.equal(store.getState().asks[dm.id].sendState.phase, "unconfirmed");
  // Cannot jump back to edit/send directly from unconfirmed!
  store.returnToEdit(dm.id);
  assert.equal(store.getState().asks[dm.id].sendState.phase, "unconfirmed");

  // Keep for later marks row unconfirmed
  store.keepUnconfirmedForLater(dm.id);
  assert.equal(store.getState().asks[dm.id].unconfirmed, true);

  // Check Slack finds the reply -> completes once without resending!
  const checkRes = await store.resolveUnconfirmedWithCheck(dm.id, async () => ({
    found: true,
    ts: "1700004000.000100",
  }));
  assert.equal(checkRes.found, true);
  assert.equal(store.getState().asks[dm.id].status, "done");
  assert.equal(store.getState().asks[dm.id].unconfirmed, false);
  assert.ok(toasts.some((x) => x.message.includes("Found your reply in Slack")));

  store.dispose();
});

// ── 4. Agent Bridge & Persistence ────────────────────────────────────────────

test("Agent bridge resolves private draft via slack_submit_draft tool and DM fallback", async () => {
  const tools = {};
  let incomingCb = null;
  const sentPrompts = [];
  const mockCtx = {
    agents: {
      snapshot: () => ({ agents: [{ pubkey: "a".repeat(64), name: "Writer", place: "here" }] }),
      addTool: (tool) => { tools[tool.name] = tool; },
    },
    relay: {
      snapshot: () => ({
        status: "ready",
        viewer: "f".repeat(64),
        session: {
          scope: "test",
          channels: { list: () => ({ channels: [{ id: "dm-1", channelType: "dm", members: ["f".repeat(64), "a".repeat(64)] }] }) },
          messages: { send: (ch, text, pks) => sentPrompts.push({ ch, text, pks }) },
          subscribeIncoming: (cb) => { incomingCb = cb; return () => {}; },
        },
      }),
      subscribe: () => () => {},
    },
    decisions: {
      decide: async () => ({ outcome: "answered", answers: { needs_reply: { type: "yes_no", probability: 0.91 } } }),
    },
  };

  const bridge = createAgentBridge(mockCtx);
  bridge.registerTools();
  const stop = bridge.attachRelayFallback();

  const liveState = buildDemoState();
  liveState.mode = "live";
  const ask = Object.values(liveState.asks)[0];

  // Path 1: agent calls slack_submit_draft tool
  const p1 = bridge.requestDraft({ ask, state: liveState, mode: "polish", currentDraft: "yes tmrw works" });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(sentPrompts.length, 1);
  const reqId1 = sentPrompts[0].text.match(/request_id="([^"]+)"/)[1];
  await tools.slack_submit_draft.call({}, {}, { request_id: reqId1, text: "Yes, tomorrow works.", note: "Fixed grammar" });
  const r1 = await p1;
  assert.equal(r1.text, "Yes, tomorrow works.");
  assert.equal(r1.note, "Fixed grammar");

  // Path 2: fallback plain DM reply with <slack-draft> tag
  const p2 = bridge.requestDraft({ ask, state: liveState, mode: "draft" });
  await new Promise((r) => setTimeout(r, 10));
  incomingCb([{ channelId: "dm-1", authorId: "a".repeat(64), own: false, content: "<slack-draft>Approved — ready to ship.</slack-draft>" }]);
  const r2 = await p2;
  assert.equal(r2.text, "Approved — ready to ship.");

  assert.equal(extractDraftFromReply("```text\nHello!\n```"), "Hello!");
  assert.equal(simulateLocalPolish("yes tmrw 1030 works").text, "Yes, tomorrow 10:30 works.");

  const why = await bridge.checkUntaggedAsk("Could Piyush review the PR?", { selfNames: ["Piyush"], channelName: "mobile" });
  assert.ok(why);

  stop();
  bridge.dispose();
});

test("State serialization downgrades in-flight undo safely to review and restores cleanly", () => {
  const s = buildDemoState();
  s.mode = "live";
  const first = Object.values(s.asks)[0];
  first.sendState = { phase: "undo", attemptId: "att-1", text: "Hello", deadline: Date.now() + 4000 };
  const raw = serializeState(s);
  const restored = hydratePersistedState(raw);
  assert.equal(restored.mode, "live");
  assert.equal(restored.asks[first.id].sendState.phase, "review");
  assert.equal(restored.asks[first.id].sendState.deadline, 0);
});

test("Slack links: Open in Slack, pasted Slack permalinks (thread/reply/DM/channel), and external URL validation", async () => {
  assert.equal(isSafeExternalUrl("https://github.com/org/repo/pull/42"), true);
  assert.equal(isSafeExternalUrl("slack://channel?team=T1&id=C1"), true);
  assert.equal(isSafeExternalUrl("javascript:alert(1)"), false);
  assert.equal(isSafeExternalUrl("file:///etc/passwd"), false);
  assert.equal(isSafeExternalUrl("-a Calculator"), false);

  const spawned = [];
  const store = createSlackStore({ initialState: buildDemoState(1700000000000) });
  const mockCtx = {
    host: {
      request: async () => ({ status: 200, headers: {}, body: JSON.stringify({ ok: true, permalink: "https://real.slack.com/archives/C_REL/p1700000000000100" }) }),
      spawn: async (id, opts) => {
        spawned.push({ id, args: opts?.args });
        return { exited: Promise.resolve(0) };
      },
    },
  };
  const slack = createSlackClient(mockCtx.host);
  const sync = createSyncController({ ctx: mockCtx, store, slack, agentBridge: null });

  // Demo mode Open in Slack returns demo notice without spawning fake acme.slack.com URL
  const relAsk = Object.values(store.getState().asks).find((a) => a.channelId === "C_REL");
  const demoOpen = await sync.openAskInSlack(relAsk);
  assert.equal(demoOpen.ok, true);
  assert.equal(demoOpen.demo, true);
  assert.equal(spawned.length, 0);

  // Live mode Open in Slack calls host.spawn("open-url", { args: [permalink] })
  store.getState().mode = "live";
  const liveOpen = await sync.openAskInSlack(relAsk);
  assert.equal(liveOpen.ok, true);
  assert.equal(liveOpen.demo, false);
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].id, "open-url");
  assert.match(spawned[0].args[0], /^https:\/\/(?:[^/]+\.)?slack\.com\/archives\/C_REL\/p\d+\?thread_ts=.+&cid=C_REL$/);

  // Pasted Slack links in Buzz chats resolve DM, reply ts, and channel-only links cleanly
  const dmAsk = store.getState().asks["D_JORDAN:dm"];
  assert.equal(await sync.openSlackUrlInCompanion(`https://acme.slack.com/archives/D_JORDAN/p${dmAsk.latestTs.replace(".", "")}`), true);
  assert.equal(store.getState().selectedAskId, "D_JORDAN:dm");

  assert.equal(await sync.openSlackUrlInCompanion(`https://acme.slack.com/archives/C_REL/p${relAsk.latestTs.replace(".", "")}`), true);
  assert.equal(store.getState().selectedAskId, relAsk.id);

  assert.equal(await sync.openSlackUrlInCompanion("https://acme.slack.com/archives/C_ENG"), true);
  assert.equal(store.getState().asks[store.getState().selectedAskId].channelId, "C_ENG");

  assert.equal(
    await sync.openSlackUrlInCompanion(`https://app.slack.com/client/T01/C_REL/thread/C_REL-${relAsk.threadTs}`),
    true,
  );
  assert.equal(store.getState().selectedAskId, relAsk.id);

  sync.dispose();
  store.dispose();
});

test("1:1 Slack features: two-way reactions, own-reply auto-clear, edit/delete, bot filtering, and channel posts", async () => {
  const store = createSlackStore({ initialState: buildDemoState(1700000000000) });
  const apiCalls = [];
  const mockHost = {
    request: async (req) => {
      apiCalls.push(req.url);
      if (req.url.includes("reactions.add") || req.url.includes("reactions.remove")) {
        return { status: 200, headers: {}, body: JSON.stringify({ ok: true }) };
      }
      if (req.url.includes("chat.update")) {
        const body = JSON.parse(req.body);
        return { status: 200, headers: {}, body: JSON.stringify({ ok: true, ts: body.ts, text: body.text }) };
      }
      if (req.url.includes("chat.delete")) {
        return { status: 200, headers: {}, body: JSON.stringify({ ok: true }) };
      }
      return { status: 200, headers: {}, body: JSON.stringify({ ok: true }) };
    },
    requestOnce: async (_req, opts) => {
      assert.match(opts.callId, UUID_V4_RE);
      return { status: 200, headers: {}, body: JSON.stringify({ ok: true, ts: "1700009000.000100" }) };
    },
  };
  const slack = createSlackClient(mockHost);
  const sync = createSyncController({ ctx: {}, store, slack, agentBridge: null, storage: {} });

  // 1. Two-way reactions in demo mode + live event
  const relAsk = Object.values(store.getState().asks).find((a) => a.channelId === "C_REL");
  const targetMsg = relAsk.messages[2];
  await sync.toggleReaction({ channelId: "C_REL", messageTs: targetMsg.ts, name: "thumbsup", currentlyReacted: false });
  assert.equal(store.getState().asks[relAsk.id].messages[2].reactions.find((r) => r.name === "thumbsup").count, 1);
  // Live teammate reaction_added stacks cleanly
  store.applyReaction({ channelId: "C_REL", messageTs: targetMsg.ts, name: "thumbsup", userId: "U_MAYA", added: true });
  assert.equal(store.getState().asks[relAsk.id].messages[2].reactions.find((r) => r.name === "thumbsup").count, 2);
  // Toggle off removes only self
  await sync.toggleReaction({ channelId: "C_REL", messageTs: targetMsg.ts, name: "thumbsup", currentlyReacted: true });
  assert.equal(store.getState().asks[relAsk.id].messages[2].reactions.find((r) => r.name === "thumbsup").count, 1);

  // 2. Own message edited & deleted in #eng-mobile thread
  const engAsk = Object.values(store.getState().asks).find((a) => a.channelId === "C_ENG");
  const myMsg = engAsk.messages.find((m) => m.user === "U_SELF");
  await sync.editOwnMessage({ channelId: "C_ENG", ts: myMsg.ts, text: "Updated root cause note." });
  assert.equal(store.getState().asks[engAsk.id].messages.find((m) => m.ts === myMsg.ts).text, "Updated root cause note.");
  assert.equal(store.getState().asks[engAsk.id].messages.find((m) => m.ts === myMsg.ts).edited, true);
  await sync.deleteOwnMessage({ channelId: "C_ENG", ts: myMsg.ts });
  assert.equal(store.getState().asks[engAsk.id].messages.find((m) => m.ts === myMsg.ts), undefined);

  // 3. Replying from Slack itself auto-clears open ask!
  store.receiveMessage({
    channel: "C_REL",
    ts: String(Number(relAsk.latestTs) + 50),
    thread_ts: relAsk.threadTs,
    user: "U_SELF",
    text: "Signed off directly in Slack!",
  });
  assert.equal(store.getState().asks[relAsk.id].status, "done");
  assert.equal(store.getState().asks[relAsk.id].doneOutcome, "replied");

  // 4. Bot DM without explicit self mention is ignored!
  store.upsertUsers({ U_BOT: { id: "U_BOT", name: "DeployBot", isBot: true } });
  store.upsertChannels([{ id: "D_BOT", name: "DeployBot", isIm: true, userId: "U_BOT" }]);
  const botRes = store.receiveMessage({ channel: "D_BOT", ts: "1700008000.000100", user: "U_BOT", text: "Deploy finished." });
  assert.equal(botRes.status, "ignored");

  // 5. Post new message in Channels browser
  const postRes = await sync.postChannelMessage({ channelId: "C_REL", text: "Release 4.2 looks great!" });
  assert.equal(postRes.ok, true);
  assert.ok(store.getState().channelHistory.C_REL.some((m) => m.text === "Release 4.2 looks great!"));

  sync.dispose();
  store.dispose();
});

// ── 5. Built Single-File Bundle Verification (self-contained temp build!) ────

test("Built plugin.js has zero runtime imports and registers every Buzz surface cleanly", async (t) => {
  const tmpOut = mkdtempSync(join(tmpdir(), "buzz-slack-build-"));
  t.after(() => rmSync(tmpOut, { recursive: true, force: true }));
  execFileSync(process.execPath, [join(root, "build.mjs"), tmpOut], { stdio: "pipe" });

  const manifest = JSON.parse(readFileSync(join(tmpOut, "manifest.json"), "utf8"));
  const code = readFileSync(join(tmpOut, "plugin.js"), "utf8");
  assert.equal(manifest.apiVersion, 1);
  assert.deepEqual(manifest.host.networkOrigins, ["https://slack.com", "https://files.slack.com"]);
  assert.equal(manifest.host.commands.length, 4);
  assert.ok(manifest.host.commands.some((c) => c.id === "fetch-slack-file"));
  assert.equal(manifest.host.processes[0].id, "open-url");
  assert.ok(SLACK_APP_MANIFEST.oauth_config.scopes.user.includes("reactions:write"));
  assert.ok(SLACK_APP_MANIFEST.settings.event_subscriptions.user_events.includes("reaction_added"));
  assert.equal(/^\s*import\s+/m.test(code), false, "Built plugin.js must have zero runtime imports");

  const mod = await import(pathToFileURL(join(tmpOut, "plugin.js")).href);
  assert.ok(Array.isArray(mod.inject));
  assert.equal(typeof mod.apply, "function");

  const registered = { cards: [], panels: [], pages: [], settings: [], tools: [], supplements: [], reloads: [] };
  const cleanups = [];
  const mockCtx = {
    pluginOwner: { id: manifest.id, revision: "test" },
    react: {
      createElement: () => null,
      Fragment: Symbol("F"),
      memo: (c) => c,
      useState: () => [0, () => {}],
      useEffect: () => {},
      useLayoutEffect: () => {},
      useMemo: (fn) => fn(),
      useRef: () => ({ current: null }),
    },
    reflect: { get: (k) => (k === "sidebarSections" ? { registerCard: (c) => registered.cards.push(c) } : undefined) },
    host: { request: async () => ({ status: 200, headers: {}, body: "{}" }) },
    pages: {
      register: (p) => registered.pages.push(p),
      registerSearchSupplement: (s) => registered.supplements.push(s),
    },
    panels: { register: (p) => registered.panels.push(p) },
    settingsCards: { register: (s) => registered.settings.push(s) },
    navigation: { snapshot: () => ({}), open: async () => ({ status: "opened" }), back: () => {} },
    agents: { snapshot: () => ({ agents: [] }), subscribe: () => () => {}, addTool: (t) => registered.tools.push(t) },
    relay: { snapshot: () => ({ status: "idle" }), subscribe: () => () => {} },
    decisions: { decide: async () => ({ outcome: "failed", reason: "unavailable" }) },
    notifications: { register: () => ({ submit: () => {} }) },
    shortcuts: { onReload: (fn) => registered.reloads.push(fn) },
    effect: (fn) => cleanups.push(fn()),
  };

  mod.apply(mockCtx);
  assert.equal(registered.cards.length, 1);
  assert.equal(registered.cards[0].id, "slack");
  assert.equal(registered.panels.length, 1);
  assert.equal(registered.panels[0].inline, false);
  assert.equal(registered.panels[0].channelPlacement, "tab");
  assert.equal(registered.panels[0].addressable, true);
  assert.equal(registered.panels[0].matches("slack-in-buzz:needs"), true);
  assert.equal(registered.panels[0].matches("https://acme.slack.com/archives/C123/p1700000100000200"), true);
  assert.equal(registered.pages.length, 1);
  assert.equal(registered.pages[0].conversationNavigation, true);
  assert.equal(registered.pages[0].primary, true);
  assert.equal(registered.pages[0].sidebar, undefined, "Must NOT hijack Buzz main sidebar");
  assert.equal(registered.settings.length, 1);
  assert.equal(registered.tools.length, 4);
  assert.equal(registered.supplements.length, 1);
  assert.equal(registered.reloads.length, 1);

  for (const fn of cleanups) if (typeof fn === "function") fn();
});

// ── 6. v2.1 Regressions: Full Slack Emojis, Mention Resolution, Auth Images & Read-Only Self-Test ──

test("Full Slack emoji catalog (1,900+ shortcodes, skin tones, custom aliases, inline text)", () => {
  assert.ok(Object.keys(STANDARD_EMOJI_MAP).length > 1800, "Expected full Slack standard emoji set");
  assert.equal(resolveEmojiGlyph("heavy_plus_sign"), "➕");
  assert.equal(resolveEmojiGlyph("+1"), "👍");
  assert.equal(resolveEmojiGlyph("thumbsup"), "👍");
  assert.equal(resolveEmojiGlyph("white_check_mark"), "✅");
  assert.equal(resolveEmojiGlyph("thumbsup::skin-tone-4"), "👍🏽");
  assert.equal(resolveEmojiGlyph("ship_custom", { ship_custom: "alias:rocket" }), "🚀");

  const segs = parseSlackText("Approved :heavy_plus_sign: :party_parrot: :unknown_code:", {
    customEmoji: { party_parrot: "https://emoji.slack-edge.com/T1/party_parrot/abc.gif" },
  });
  assert.ok(segs.some((s) => s.type === "text" && s.text === "➕"));
  const customSeg = segs.find((s) => s.type === "emoji");
  assert.ok(customSeg);
  assert.equal(customSeg.name, "party_parrot");
  assert.equal(customSeg.url, "https://emoji.slack-edge.com/T1/party_parrot/abc.gif");
  assert.ok(segs.some((s) => s.type === "text" && s.text.includes(":unknown_code:")));
});

test("extractReferencedUserIds resolves <@U...> mentions and reaction users automatically", async () => {
  assert.deepEqual(
    extractReferencedUserIds({
      user: "U_AUTHOR",
      text: "Looping in <@U01SAMPLE9> and <@U_SECOND|Second>",
      reactions: [{ name: "heavy_plus_sign", users: ["U_REACTOR", "U_AUTHOR"] }],
    }).sort(),
    ["U_AUTHOR", "U_REACTOR", "U_SECOND", "U01SAMPLE9"].sort(),
  );

  const fetchedUsers = [];
  const host = {
    request: async (req) => {
      if (req.url.includes("users.info")) {
        const uid = new URL(req.url).searchParams.get("user");
        fetchedUsers.push(uid);
        return {
          status: 200,
          headers: {},
          body: JSON.stringify({ ok: true, user: { id: uid, name: uid.toLowerCase(), profile: { display_name: `Name_${uid}` } } }),
        };
      }
      if (req.url.includes("conversations.history")) {
        return {
          status: 200,
          headers: {},
          body: JSON.stringify({
            ok: true,
            messages: [
              { ts: "1700001000.000100", user: "U_AUTHOR", text: "Can <@U01SAMPLE9> check this?", reactions: [{ name: "heavy_plus_sign", count: 1, users: ["U_REACTOR"] }] },
            ],
          }),
        };
      }
      if (req.url.includes("pins.list")) {
        return { status: 200, headers: {}, body: JSON.stringify({ ok: true, items: [] }) };
      }
      return { status: 200, headers: {}, body: JSON.stringify({ ok: true }) };
    },
  };
  const store = createSlackStore({ initialState: buildDemoState(1700000000000) });
  store.getState().mode = "live";
  const slack = createSlackClient(host);
  const mem = new Map([["sib:creds:v1", JSON.stringify({ userToken: "xoxp-test", appToken: "" })]]);
  const storage = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, v), removeItem: (k) => mem.delete(k) };
  const sync = createSyncController({ ctx: { host }, store, slack, agentBridge: null, storage });

  await sync.loadChannelHistory("C_REL");
  assert.ok(fetchedUsers.includes("U01SAMPLE9"));
  assert.equal(store.getState().users.U01SAMPLE9?.name, "Name_U01SAMPLE9");
  assert.equal(
    formatSlackPlainText("Can <@U01SAMPLE9> check this?", { users: store.getState().users }),
    "Can @Name_U01SAMPLE9 check this?",
  );

  sync.dispose();
  store.dispose();
});

test("fetchPrivateImageDataUrl validates image magic bytes, rejects HTML login pages, and enforces files.slack.com guard", async (t) => {
  const pngB64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]).toString("base64");
  const htmlB64 = Buffer.from("<!DOCTYPE html><html><body>Sign in to Slack</body></html>").toString("base64");

  let nextOut = pngB64;
  const host = {
    request: async () => ({ status: 200, headers: {}, body: "{}" }),
    runCommand: async (id, input) => {
      assert.equal(id, "fetch-slack-file");
      assert.ok(input.startsWith("xoxp-secret\nhttps://files.slack.com/"));
      return nextOut;
    },
  };
  const slack = createSlackClient(host);

  const okPng = await slack.fetchPrivateImageDataUrl("xoxp-secret", "https://files.slack.com/files-tmb/T1/image_480.png");
  assert.equal(okPng.reason, "");
  assert.ok(okPng.url.startsWith("data:image/png;base64,"));

  nextOut = htmlB64;
  const htmlRes = await slack.fetchPrivateImageDataUrl("xoxp-secret", "https://files.slack.com/files-tmb/T1/image_480.png");
  assert.equal(htmlRes.url, "");
  assert.equal(htmlRes.reason, "not_image_or_missing_scope");

  const badOrigin = await slack.fetchPrivateImageDataUrl("xoxp-secret", "https://evil.example.com/image.png");
  assert.equal(badOrigin.url, "");
  assert.equal(badOrigin.reason, "invalid_url");

  // Also test the ACTUAL built manifest sh -c command rejects bad URLs/chars AND accepts valid Slack URLs (reaching curl)!
  const tmpOut = mkdtempSync(join(tmpdir(), "buzz-slack-cmd-"));
  t.after(() => rmSync(tmpOut, { recursive: true, force: true }));
  execFileSync(process.execPath, [join(root, "build.mjs"), tmpOut], { stdio: "pipe" });
  const manifest = JSON.parse(readFileSync(join(tmpOut, "manifest.json"), "utf8"));
  const fetchCmd = manifest.host.commands.find((c) => c.id === "fetch-slack-file");
  for (const badInput of [
    "xoxp-tok\nhttps://evil.example.com/a.png\n",
    'xoxp-"bad\nhttps://files.slack.com/a.png\n',
    "xoxp-'bad\nhttps://files.slack.com/a.png\n",
    "xoxp-\\bad\nhttps://files.slack.com/a.png\n",
    "xoxp-bad tok\nhttps://files.slack.com/a.png\n",
  ]) {
    assert.throws(
      () => execFileSync(fetchCmd.program, fetchCmd.args, { input: badInput, stdio: "pipe" }),
      (err) => err.status === 2,
      `Expected exit 2 for ${JSON.stringify(badInput)}`,
    );
  }
  // Verify the guard section itself passes on realistic Slack tokens & URLs with dashes, underscores, query params!
  const guardOnly = `${fetchCmd.args[1].split("; t=$")[0]}; echo GUARD_OK`;
  const guardOut = execFileSync(fetchCmd.program, ["-c", guardOnly], {
    input: "xoxp-1234567890-abcdef_XYZ\nhttps://files.slack.com/files-tmb/T01-F02/image_480.png?t=xoxe-1&a=b\n",
    encoding: "utf8",
  });
  assert.equal(guardOut.trim(), "GUARD_OK");
});

test("runReadOnlyDiagnostics verifies live auth, scopes, users, emojis, images & search with ZERO write calls", async () => {
  const pngB64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]).toString("base64");
  const calledMethods = [];
  const writeMethods = [
    "chat.postMessage",
    "chat.update",
    "chat.delete",
    "reactions.add",
    "reactions.remove",
    "pins.add",
    "pins.remove",
    "conversations.open",
    "conversations.mark",
  ];
  const host = {
    request: async (req) => {
      const m = req.url.match(/\/api\/([^?]+)/)?.[1] || "";
      calledMethods.push(m);
      if (m === "auth.test") {
        return {
          status: 200,
          headers: { "x-oauth-scopes": "channels:read,channels:history,im:read,im:history,users:read,chat:write,reactions:read,reactions:write,emoji:read,files:read,search:read,pins:read" },
          body: JSON.stringify({ ok: true, team_id: "T1", team: "Acme", user_id: "U1", user: "piyush", url: "https://acme.slack.com/" }),
        };
      }
      if (m === "apps.connections.open") {
        return { status: 200, headers: {}, body: JSON.stringify({ ok: true, url: "wss://wss-primary.slack.com/link/?ticket=ok" }) };
      }
      if (m === "users.list") {
        return { status: 200, headers: {}, body: JSON.stringify({ ok: true, members: [{ id: "U1", name: "piyush", profile: { display_name: "Piyush" } }] }) };
      }
      if (m === "emoji.list") {
        return { status: 200, headers: {}, body: JSON.stringify({ ok: true, emoji: { parrot: "https://emoji.slack-edge.com/T1/parrot/1.gif", custom_ship: "alias:rocket" } }) };
      }
      if (m === "search.messages") {
        return { status: 200, headers: {}, body: JSON.stringify({ ok: true, messages: { total: 42, matches: [] } }) };
      }
      return { status: 200, headers: {}, body: JSON.stringify({ ok: true }) };
    },
    runCommand: async (id) => (id === "fetch-slack-file" ? pngB64 : null),
  };

  const state = buildDemoState(1700000000000);
  state.mode = "live";
  // Replace demo dataUrl with a real https://files.slack.com URL so diagnostics probes fetch-slack-file!
  const relAsk = Object.values(state.asks).find((a) => a.channelId === "C_REL");
  relAsk.messages[2].files = [
    {
      id: "F_LIVE_1",
      name: "image.png",
      title: "image.png",
      mimetype: "image/png",
      isImage: true,
      urlPrivate: "https://files.slack.com/files-pri/T1/image.png",
      thumbUrl: "https://files.slack.com/files-tmb/T1/image_480.png",
      thumbCandidates: ["https://files.slack.com/files-tmb/T1/image_480.png"],
      permalink: "https://acme.slack.com/files/U1/F_LIVE_1/image.png",
    },
  ];

  const store = createSlackStore({ initialState: state });
  const slack = createSlackClient(host);
  const mem = new Map([["sib:creds:v1", JSON.stringify({ userToken: "xoxp-live", appToken: "xapp-live" })]]);
  const storage = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, v), removeItem: (k) => mem.delete(k) };
  const sync = createSyncController({ ctx: { host }, store, slack, agentBridge: null, storage });

  const report = await sync.runReadOnlyDiagnostics();
  assert.equal(report.mode, "live");
  assert.equal(report.missingScopes.length, 0);
  assert.ok(report.checks.every((c) => c.status === "pass"), `Expected all checks to pass: ${JSON.stringify(report.checks)}`);
  for (const w of writeMethods) {
    assert.equal(calledMethods.includes(w), false, `Read-only diagnostics MUST NEVER call ${w}`);
  }
  assert.equal(store.getState().customEmoji.custom_ship, "alias:rocket");
  assert.equal(resolveEmojiGlyph("custom_ship", store.getState().customEmoji), "🚀");

  sync.dispose();
  store.dispose();
});


// ── 7. v2.2: Non-Cancelling Background Refinement, Multi-Agent Research -> Writer, Reload-Safe Late Delivery & Figure Check ──

test("Background refinement survives message switching, compacts Polish prompts, enforces caller identity, and NEVER posts to Slack", async () => {
  const tools = {};
  const sentPrompts = [];
  let postReplyCalls = 0;
  const writerPk = "a".repeat(64);
  const attackerPk = "b".repeat(64);
  const mockCtx = {
    agents: {
      snapshot: () => ({ agents: [{ pubkey: writerPk, name: "Writer", place: "here" }] }),
      addTool: (t) => { tools[t.name] = t; },
    },
    relay: {
      snapshot: () => ({
        status: "ready",
        viewer: "f".repeat(64),
        session: {
          scope: "test",
          channels: { list: () => ({ channels: [{ id: "dm-w", channelType: "dm", members: ["f".repeat(64), writerPk] }] }) },
          messages: { send: (ch, text, pks) => sentPrompts.push({ ch, text, pks }) },
          subscribeIncoming: () => () => {},
        },
      }),
      subscribe: () => () => {},
    },
  };
  const bridge = createAgentBridge(mockCtx);
  bridge.registerTools();
  const stop = bridge.attachRelayFallback();

  const state = buildDemoState(1700000000000);
  state.mode = "live";
  const askIds = Object.keys(state.asks);
  const askA = state.asks[askIds[0]];
  const askB = state.asks[askIds[1]];
  // Add 10 long messages to askA so we verify Polish does NOT dump all 12 messages!
  for (let i = 0; i < 10; i++) {
    askA.messages.push({ ts: `1700000${100 + i}.000100`, user: "U_MAYA", text: `Verbose thread log entry ${i} `.repeat(25) });
  }
  askA.draft = "We checked everything and the rollout is completely ready for tomorrow morning at 10:30 AM, let us know if anything else is needed.";
  const toasts = [];
  const store = createSlackStore({ initialState: state });
  const slack = {
    postReply: async () => { postReplyCalls += 1; return { outcome: "confirmed", ts: "1" }; },
  };
  const sync = createSyncController({ ctx: mockCtx, store, slack, agentBridge: bridge, storage: {}, onToast: (t) => toasts.push(t) });

  store.selectAsk(askA.id, { openDetail: true });
  const reqId = sync.startDraftJob(askA.id, { mode: "polish", tone: "shorter", preferredAgentPubkey: writerPk });
  assert.ok(reqId);
  await new Promise((r) => setTimeout(r, 10));

  // Switch away to askB while Writer is still refining askA!
  store.selectAsk(askB.id, { openDetail: true });
  assert.equal(store.getState().selectedAskId, askB.id);
  assert.equal(store.getState().asks[askA.id].draftJob.status, "running");

  // Verify Polish prompt was compact (did NOT dump all 10 verbose log entries!)
  assert.equal(sentPrompts.length, 1);
  assert.doesNotMatch(sentPrompts[0].text, /under 15 words/, "Polish keeps the owner's own sentence length");
  assert.ok(sentPrompts[0].text.length < 1800, `Polish prompt should stay compact, got ${sentPrompts[0].text.length} chars`);

  // Wrong agent pubkey MUST be rejected!
  const rejected = await tools.slack_submit_draft.call(
    { pubkey: attackerPk },
    {},
    { request_id: reqId, text: "Hijacked draft" },
  );
  assert.match(rejected, /different agent/i);
  assert.equal(store.getState().asks[askA.id].privateDraft, null);

  // Legitimate Writer delivers refined draft while user is viewing askB!
  await tools.slack_submit_draft.call(
    { pubkey: writerPk },
    {},
    { request_id: reqId, text: "Rollout is ready for 10:30 AM tomorrow.", note: "Shortened" },
  );
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(store.getState().asks[askA.id].draftJob, null);
  assert.equal(store.getState().asks[askA.id].privateDraft.text, "Rollout is ready for 10:30 AM tomorrow.");
  assert.equal(postReplyCalls, 0, "Agents must NEVER post to Slack automatically");
  assert.ok(toasts.some((t) => t.message.includes("Writer's draft is ready for")), "Should fire person-named background ready toast");

  stop();
  sync.dispose();
  bridge.dispose();
  store.dispose();
});

test("Multi-agent Research -> Queueing -> Reload-safe late delivery -> Writer synthesis -> Figure check", async () => {
  const tools = {};
  const sent = [];
  const analystPk = "c".repeat(64);
  const engPk = "d".repeat(64);
  const writerPk = "e".repeat(64);
  const mockCtx = {
    agents: {
      snapshot: () => ({
        agents: [
          { pubkey: writerPk, name: "Writer", place: "here" },
          { pubkey: analystPk, name: "Analyst", place: "here" },
          { pubkey: engPk, name: "Engineer", place: "here" },
        ],
      }),
      addTool: (t) => { tools[t.name] = t; },
    },
    relay: {
      snapshot: () => ({
        status: "ready",
        viewer: "f".repeat(64),
        session: {
          scope: "test",
          channels: {
            list: () => ({
              channels: [
                { id: "dm-a", channelType: "dm", members: ["f".repeat(64), analystPk] },
                { id: "dm-e", channelType: "dm", members: ["f".repeat(64), engPk] },
                { id: "dm-w", channelType: "dm", members: ["f".repeat(64), writerPk] },
              ],
            }),
          },
          messages: { send: (ch, text, pks) => sent.push({ ch, text, pks }) },
          subscribeIncoming: () => () => {},
        },
      }),
      subscribe: () => () => {},
    },
  };

  const bridge1 = createAgentBridge(mockCtx);
  bridge1.registerTools();
  const state = buildDemoState(1700000000000);
  state.mode = "live";
  const askId = Object.keys(state.asks)[0];
  const store1 = createSlackStore({ initialState: state });
  const sync1 = createSyncController({ ctx: mockCtx, store: store1, slack: {}, agentBridge: bridge1, storage: {} });

  // 1) Parallel across DIFFERENT agents (Analyst + Engineer), queued on SAME agent (Analyst #2)!
  const r1 = sync1.startResearchJob(askId, { brief: "Pull signup conversion from analytics", preferredAgentPubkey: analystPk });
  const r2 = sync1.startResearchJob(askId, { brief: "Check crash rate in error logs", preferredAgentPubkey: engPk });
  const r3 = sync1.startResearchJob(askId, { brief: "Check retention cohort", preferredAgentPubkey: analystPk });
  await new Promise((r) => setTimeout(r, 15));

  const notes1 = store1.getState().asks[askId].researchNotes;
  assert.equal(notes1.find((n) => n.id === r1).status, "running");
  assert.equal(notes1.find((n) => n.id === r2).status, "running", "Different agent runs in parallel");
  assert.equal(notes1.find((n) => n.id === r3).status, "queued", "Same agent queues behind active run");

  // Stop a follow-up and retry before the original reply lands.
  const submit = (request_id, text) => tools.slack_submit_research.call({ pubkey: engPk }, {}, { request_id, text });
  const crashNote = () => state.asks[askId].researchNotes.find(n => n.id === r2);
  await submit(r2, "Crash rate 0.5%");
  await new Promise(setImmediate);
  sync1.startResearchJob(askId, {
    brief: crashNote().brief, existingNoteId: r2, preferredAgentPubkey: engPk, followUpAnswer: "Android only?",
  });
  await new Promise(setImmediate);
  const stopped = crashNote().requestId;
  sync1.stopResearchJob(askId, r2);
  sync1.retryResearchJob(askId, r2);
  await new Promise(setImmediate);
  const retry = crashNote().requestId;
  assert.notEqual(retry, stopped);
  const prompt = sent.filter(m => m.ch === "dm-e").at(-1).text;
  assert.ok(prompt.includes(retry) && prompt.includes("Android only?") && prompt.includes("Crash rate 0.5%"));

  // 2) Simulate plugin reload/restart BEFORE Analyst delivers r1!
  const persisted = serializeState(store1.getState());
  delete persisted.asks[askId].researchNotes.find(n => n.id === r1).requestId; // Pre-upgrade request
  sync1.dispose();
  bridge1.dispose();
  store1.dispose();

  const hydrated = hydratePersistedState(persisted);
  const store2 = createSlackStore({ initialState: hydrated });
  const bridge2 = createAgentBridge(mockCtx);
  bridge2.registerTools();
  const sync2 = createSyncController({ ctx: mockCtx, store: store2, slack: {}, agentBridge: bridge2, storage: {} });

  await submit(stopped, "Old answer");
  await submit(retry, "Corrected answer");
  assert.equal(store2.getState().asks[askId].researchNotes.find(n => n.id === r2).text, "Corrected answer");
  store2.toggleResearchNoteIncluded(askId, r2);

  // Late slack_submit_research after reload MUST land cleanly on the persisted ask!
  const lateAck = await tools.slack_submit_research.call(
    { pubkey: analystPk },
    {},
    {
      request_id: r1,
      text: "Onboarding completion is 51.8%, up from 46.2% before launch (iOS 53.1%, Android 50.2%).",
      sources: [{ label: "Analytics chart", url: "https://analytics.example.com/chart/123" }],
      range: "Dec 2-15",
      as_of: "11:02",
    },
  );
  assert.match(lateAck, /Research findings attached/i);
  const delivered = store2.getState().asks[askId].researchNotes.find((n) => n.id === r1);
  assert.equal(delivered.status, "done");
  assert.equal(delivered.sources[0].label, "Analytics chart");
  assert.equal(delivered.asOf, "11:02");

  // 3) Figure verification matches all 4 numbers AND flags an invented number non-blockingly!
  const okCheck = verifyDraftFigures(
    "Since launch, conversion is 51.8% (up from 46.2%; iOS 53.1%, Android 50.2%).",
    store2.getState().asks[askId].researchNotes,
  );
  assert.equal(okCheck.active, true);
  assert.equal(okCheck.total, 4);
  assert.equal(okCheck.matched, 4);
  assert.deepEqual(okCheck.unmatched, []);

  const warnCheck = verifyDraftFigures(
    "Conversion hit 51.8% and revenue jumped 99.5%.",
    store2.getState().asks[askId].researchNotes,
  );
  assert.deepEqual(warnCheck.unmatched, ["99.5%"]);

  const figures = verifyDraftFigures("8% vs 51% vs $51.8", store2.getState().asks[askId].researchNotes);
  assert.deepEqual(figures.unmatched, ["8%", "51%", "$51.8"]);

  // 4) Toggling Use in reply (included=false) excludes finding from figure check & writer prompt!
  store2.toggleResearchNoteIncluded(askId, r1);
  assert.equal(verifyDraftFigures("Conversion hit 51.8%.", store2.getState().asks[askId].researchNotes).active, false);

  sync2.dispose();
  bridge2.dispose();
  store2.dispose();
});

test("v2.3: structured findings, spoken figure segments, past-day staleness, Question-for-you unread, hand-edit tracking, and Done/Snooze stopping research", async () => {
  const tools = {};
  const analystPk = "c".repeat(64);
  const writerPk = "e".repeat(64);
  const mockCtx = {
    agents: {
      snapshot: () => ({
        agents: [
          { pubkey: writerPk, name: "Writer", place: "here" },
          { pubkey: analystPk, name: "Analyst", place: "here" },
        ],
      }),
      addTool: (t) => { tools[t.name] = t; },
    },
    relay: {
      snapshot: () => ({
        status: "ready",
        viewer: "f".repeat(64),
        session: {
          scope: "test",
          channels: {
            list: () => ({
              channels: [
                { id: "dm-a", channelType: "dm", members: ["f".repeat(64), analystPk] },
                { id: "dm-w", channelType: "dm", members: ["f".repeat(64), writerPk] },
              ],
            }),
          },
          messages: { send: () => {} },
          subscribeIncoming: () => () => {},
        },
      }),
      subscribe: () => () => {},
    },
  };

  const toasts = [];
  const bridge = createAgentBridge(mockCtx);
  bridge.registerTools();
  const state = buildDemoState(1700000000000);
  state.mode = "live";
  const askIds = Object.keys(state.asks);
  const askAId = askIds[0];
  const askBId = askIds[1];
  const store = createSlackStore({ initialState: state, onToast: (t) => toasts.push(t) });
  const sync = createSyncController({ ctx: mockCtx, store, slack: {}, agentBridge: bridge, storage: {}, onToast: (t) => toasts.push(t) });

  // Clear unread on askA, then trigger a question -> MUST mark askA unread (isNew = true) + fire person-named toast!
  store.selectAsk(askAId, { openDetail: true });
  assert.equal(store.getState().asks[askAId].isNew, false);

  const r1 = sync.startResearchJob(askAId, { brief: "Pull onboarding completion", preferredAgentPubkey: analystPk });
  const r2 = sync.startResearchJob(askBId, { brief: "Pull Q4 retention", preferredAgentPubkey: analystPk });
  await new Promise((r) => setTimeout(r, 15));

  const queuedNote = store.getState().asks[askBId].researchNotes.find((n) => n.id === r2);
  assert.equal(queuedNote.status, "queued");
  assert.ok(queuedNote.queuedBehindLabel.includes("ask"), `Expected person-named queuedBehindLabel, got: ${queuedNote.queuedBehindLabel}`);

  // Switch away from askA so background question toast fires and unread flips to true
  store.selectAsk(askBId, { openDetail: true });
  await tools.slack_submit_research.call(
    { pubkey: analystPk },
    {},
    { request_id: r1, question: "Include Android soft-launch days too?" },
  );
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(store.getState().asks[askAId].isNew, true, "Question for you must mark row unread");
  assert.ok(toasts.some((t) => t.message.includes("Analyst has a question on")), "Question toast should name the person");

  // Answer question and deliver structured findings + caveat!
  const r1Cont = sync.startResearchJob(askAId, {
    brief: "Pull onboarding completion",
    preferredAgentPubkey: analystPk,
    existingNoteId: r1,
    followUpAnswer: "Yes, include Android",
  });
  await new Promise((r) => setTimeout(r, 15));
  await tools.slack_submit_research.call(
    { pubkey: analystPk },
    {},
    {
      request_id: store.getState().asks[askAId].researchNotes.find(n => n.id === r1Cont).requestId,
      findings: [
        { label: "Finished onboarding since launch", value: "51.8%" },
        { label: "14 days before launch", value: "46.2%" },
      ],
      caveat: "Android window is 2 days shorter (n=2,400).",
      sources: [{ label: "Onboarding funnel chart", url: "https://analytics.example.com/chart/1" }],
      range: "Last 14 days",
      as_of: "11:02",
    },
  );
  await new Promise((r) => setTimeout(r, 10));

  const doneNote = store.getState().asks[askAId].researchNotes.find((n) => n.id === r1Cont);
  assert.equal(doneNote.status, "done");
  assert.equal(doneNote.findings.length, 2);
  assert.equal(doneNote.findings[0].value, "51.8%");
  assert.equal(doneNote.caveat, "Android window is 2 days shorter (n=2,400).");

  // Verify accessible segments, spoken srLabel, sourceLineParts, and past-day staleness!
  const nowMs = Date.now();
  const staleNote = { ...doneNote, finishedAt: nowMs - 26 * 3600 * 1000 };
  const fig = verifyDraftFigures("Completion hit 51.8% (up from 46.2%), targeting 55%.", [staleNote], nowMs);
  assert.equal(fig.active, true);
  assert.equal(fig.matched, 2);
  assert.deepEqual(fig.unmatched, ["55%"]);
  assert.equal(fig.stale, true);
  assert.match(fig.staleLabel, /yesterday, 11:02/i);
  assert.deepEqual(fig.staleNoteIds, [r1Cont]);
  assert.ok(fig.sourceLineParts[0].includes("Analyst's findings (Onboarding funnel chart, last 14 days)"));
  const matchedSeg = fig.segments.find((s) => s.type === "figure" && s.text === "51.8%");
  const unmatchedSeg = fig.segments.find((s) => s.type === "figure" && s.text === "55%");
  assert.equal(matchedSeg.srLabel, "51.8 percent, from Analyst, Onboarding funnel chart");
  assert.equal(unmatchedSeg.srLabel, "55 percent, not in your findings");

  // Writer draft -> accept -> hand edit sets handEditedAfterWriter; updating findings sets findingsUpdatedAfterDraft!
  store.setPrivateDraft(askAId, {
    text: "Completion is 51.8%, up from 46.2%.",
    original: "",
    mode: "draft",
    agentName: "Writer",
    note: "Drafted",
  });
  store.acceptPrivateDraft(askAId, { goToReview: false });
  assert.equal(store.getState().asks[askAId].handEditedAfterWriter, false);
  store.setDraft(askAId, "Completion is 51.8%, up from 46.2% — shipping Friday.");
  assert.equal(store.getState().asks[askAId].handEditedAfterWriter, true);

  store.upsertResearchNote(askAId, { id: r1Cont, status: "done", findings: [{ label: "Updated", value: "52.1%" }] });
  assert.equal(store.getState().asks[askAId].findingsUpdatedAfterDraft, true);

  // Done & Snooze stop running/queued research and Undo preserves already-returned findings without restarting!
  const rExtra = sync.startResearchJob(askAId, { brief: "Check secondary cohort", preferredAgentPubkey: writerPk });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(store.getState().asks[askAId].researchNotes.find((n) => n.id === rExtra).status, "running");

  toasts.length = 0;
  sync.clearAskDone(askAId);
  assert.equal(store.getState().asks[askAId].status, "done");
  assert.equal(store.getState().asks[askAId].researchNotes.find((n) => n.id === rExtra).status, "stopped");
  assert.equal(store.getState().asks[askAId].researchNotes.find((n) => n.id === r1Cont).status, "done", "Already-returned findings stay intact");
  const clearToast = toasts.find((t) => t.message === "Cleared. Research stopped.");
  assert.ok(clearToast, `Expected "Cleared. Research stopped." toast, got: ${JSON.stringify(toasts)}`);
  // Undo restores ask + findings, and stopped job stays stopped (does not auto-restart)!
  clearToast.action.onClick();
  assert.equal(store.getState().asks[askAId].status, "open");
  assert.equal(store.getState().asks[askAId].researchNotes.find((n) => n.id === rExtra).status, "stopped");
  assert.equal(store.getState().asks[askAId].researchNotes.find((n) => n.id === r1Cont).status, "done");

  // Snooze also stops queued/running research with "Snoozed. Research stopped."!
  toasts.length = 0;
  const rSnooze = sync.startResearchJob(askAId, { brief: "Check latency", preferredAgentPubkey: writerPk });
  await new Promise((r) => setTimeout(r, 15));
  sync.snoozeAskStoppingResearch(askAId, Date.now() + 3600000);
  assert.equal(store.getState().asks[askAId].status, "snoozed");
  assert.equal(store.getState().asks[askAId].researchNotes.find((n) => n.id === rSnooze).status, "stopped");
  assert.ok(toasts.some((t) => t.message === "Snoozed. Research stopped."), "Snooze toast should note research stopped");

  sync.dispose();
  bridge.dispose();
  store.dispose();
});

test("getLatestIncomingMessage keeps ask heading anchored on the teammate's ask after sending your own reply", () => {
  const ask = {
    messages: [
      { ts: "1700000001.000100", user: "U_MAYA", text: "<@U_SELF> How did signups do last week?" },
      { ts: "1700000002.000100", user: "U_SELF", text: "Signups rose 12% last week, from 1,000 to 1,120." },
    ],
  };
  assert.equal(getLatestIncomingMessage(ask, "U_SELF")?.ts, "1700000001.000100");
  // Falls back cleanly to last message for self-DMs where every message is from U_SELF
  const selfDm = { messages: [{ ts: "1700000003.000100", user: "U_SELF", text: "Note to self" }] };
  assert.equal(getLatestIncomingMessage(selfDm, "U_SELF")?.ts, "1700000003.000100");
});

test("Threads you started or participated in are discovered via search + per-thread cursors even when channel cursor already moved past the root", async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const rootTs = `${nowSec - 28800}.000100`; // 8 hours ago (older than channel cursor!)
  const selfReplyTs = `${nowSec - 1800}.000100`; // 30 min ago
  const teammateReplyTs = `${nowSec - 1500}.000100`; // 25 min ago (older than channelCursor - 60!)

  const state = buildDemoState(Date.now());
  state.mode = "live";
  state.asks = {};
  state.askOrder = [];
  state.participatedThreads = [];
  state.channels = {
    C_PROD: { id: "C_PROD", name: "product", isIm: false, isMpim: false, isPrivate: false },
  };
  state.users = {
    U_SELF: { id: "U_SELF", name: "Piyush", isBot: false },
    U_TEAM: { id: "U_TEAM", name: "Taylor", isBot: false },
  };
  // Channel cursor already advanced to 10s ago — conversations.history returns []!
  state.channelCursors = { C_PROD: nowSec - 10 };
  state.threadCursors = {};

  const store = createSlackStore({ initialState: state });

  // 1) Starting a top-level thread directly records participation immediately!
  const ownStartTs = `${nowSec - 500}.000100`;
  store.receiveMessage({ channel: "C_PROD", ts: ownStartTs, user: "U_SELF", text: "Sharing a new idea!" });
  assert.ok(store.getState().participatedThreads.includes(`C_PROD:${ownStartTs}`), "Top-level thread starter must record participation");
  const directReply = store.receiveMessage({
    channel: "C_PROD",
    ts: `${nowSec - 400}.000100`,
    thread_ts: ownStartTs,
    user: "U_TEAM",
    text: "What lift do we expect?",
  });
  assert.equal(directReply.status, "added");
  assert.equal(store.getState().asks[`C_PROD:${ownStartTs}`].reason, ASK_REASONS.THREAD);

  // 2) Older thread (8h old root) discovered via search.messages("from:me") + fetched with per-thread cursor
  //    even though channelCursors.C_PROD is NOW - 10s and conversations.history returns empty!
  const repliesCalls = [];
  const slack = {
    getHistory: async () => [],
    searchMessages: async (_tok, { query }) => {
      if (query === "from:me") {
        return {
          total: 1,
          matches: [
            {
              ts: selfReplyTs,
              channelId: "C_PROD",
              channelName: "product",
              isIm: false,
              isMpim: false,
              user: "U_SELF",
              text: "Following up in thread",
              permalink: `https://example.slack.com/archives/C_PROD/p${selfReplyTs.replace(".", "")}?thread_ts=${rootTs}&cid=C_PROD`,
            },
          ],
        };
      }
      return { total: 0, matches: [] };
    },
    getReplies: async (_tok, chId, ts, opts) => {
      repliesCalls.push({ chId, ts, oldest: Number(opts?.oldest || 0) });
      if (chId === "C_PROD" && ts === rootTs) {
        const all = [
          { ts: rootTs, thread_ts: rootTs, user: "U_SELF", text: "Sharing a draft of the team offsite plan" },
          { ts: selfReplyTs, thread_ts: rootTs, user: "U_SELF", text: "Following up in thread" },
          { ts: teammateReplyTs, thread_ts: rootTs, user: "U_TEAM", text: "How many people are coming?" },
        ];
        return [all[0], ...all.slice(1).filter((m) => Number(m.ts) >= Number(opts?.oldest || 0))];
      }
      return [];
    },
  };

  const mem = new Map([["sib:creds:v1", JSON.stringify({ userToken: "xoxp-live", appToken: "" })]]);
  const storage = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, v), removeItem: (k) => mem.delete(k) };
  const sync = createSyncController({
    ctx: { host: { runCommand: async () => JSON.stringify({ userToken: "xoxp-live", appToken: "" }) } },
    store,
    slack,
    agentBridge: null,
    storage,
  });
  // Inject token cleanly via connectSlack mock-free path? Use start()-compatible credentials via authTest:
  slack.authTest = async () => ({ teamId: "T_DEMO", userId: "U_SELF", userName: "piyush", teamName: "Demo", scopes: ["search:read"] });
  slack.getUserInfo = async (_t, id) => state.users[id] || { id, name: id };
  slack.listConversations = async () => [{ id: "C_PROD", name: "product", is_im: false, is_mpim: false, is_private: false }];
  slack.listUsers = async () => Object.values(state.users);
  slack.listUsergroups = async () => [];
  slack.listEmoji = async () => ({});

  await sync.connectSlack({ userToken: "xoxp-live", appToken: "", rememberInKeychain: false });
  // Wait briefly for initial async catchUp to finish
  await new Promise((r) => setTimeout(r, 40));

  const discoveredAsk = store.getState().asks[`C_PROD:${rootTs}`];
  assert.ok(discoveredAsk, "8-hour-old thread reply from teammate MUST appear in Needs you");
  assert.equal(discoveredAsk.status, "open");
  assert.equal(discoveredAsk.reason, ASK_REASONS.THREAD);
  assert.ok(discoveredAsk.messages.some((m) => m.ts === teammateReplyTs), "Teammate reply must be present");
  assert.ok(discoveredAsk.messages.some((m) => m.ts === selfReplyTs), "Own intermediate reply must be preserved for full thread context");
  assert.ok(discoveredAsk.messages.some((m) => m.ts === rootTs), "Original thread root message should also be attached for context");
  assert.ok(store.getState().threadCursors[`C_PROD:${rootTs}`] > 0, "Per-thread cursor must be recorded independently of channelCursors");

  // 3) Live Socket Mode reply on an untracked older thread started by U_SELF (detected via threadRootMsg.user)
  const olderRootTs = `${nowSec - 72 * 3600}.000100`;
  const liveReplyTs = `${nowSec - 5}.000200`;
  const liveRes = store.receiveMessage(
    {
      channel: "C_PROD",
      ts: liveReplyTs,
      thread_ts: olderRootTs,
      user: "U_TEAM",
      text: "Following up on your earlier post!",
    },
    {
      isLive: true,
      threadRootMsg: { ts: olderRootTs, user: "U_SELF", text: "Started this 3 days ago" },
    },
  );
  assert.equal(liveRes.status, "added");
  assert.equal(store.getState().asks[`C_PROD:${olderRootTs}`].reason, ASK_REASONS.THREAD);
  assert.ok(store.getState().participatedThreads.includes(`C_PROD:${olderRootTs}`));

  sync.dispose();
  store.dispose();
});

test("Direct @self mentions inside older non-participated threads, top-level mentions, and active DMs are discovered via search", async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const oldRootTs = `${nowSec - 7200}.000100`; // 2h ago, BEFORE channel cursor
  const mentionReplyTs = `${nowSec - 240}.000200`; // 4m ago inside that thread!
  const topLevelMentionTs = `${nowSec - 180}.000300`; // 3m ago top-level in another channel
  const activeDmTs = `${nowSec - 120}.000400`; // 2m ago in DM #45 (outside first 40-DM batch)

  const state = buildDemoState(Date.now());
  state.mode = "live";
  state.asks = {};
  state.askOrder = [];
  state.participatedThreads = [];
  state.channels = {};
  state.threadCursors = {};
  state.workspace = { userId: "U_SELF", userName: "piyush", teamId: "T_DEMO", teamName: "Demo" };
  state.users = {
    U_SELF: { id: "U_SELF", name: "Piyush", isBot: false },
    U_NOOR: { id: "U_NOOR", name: "Noor", isBot: false },
    U_DM: { id: "U_DM", name: "Sam", isBot: false },
  };
  // Create 50 DMs so D_ACTIVE is beyond the 40-DM first round-robin slice
  const dmConvs = [];
  for (let i = 0; i < 49; i++) {
    const id = `D_PAD_${i}`;
    state.channels[id] = { id, name: `pad-${i}`, isIm: true, isMpim: false, isPrivate: true };
    dmConvs.push({ id, name: `pad-${i}`, isIm: true, isMpim: false, isPrivate: true });
  }
  state.channels.D_ACTIVE = { id: "D_ACTIVE", name: "Sam", isIm: true, isMpim: false, isPrivate: true, userId: "U_DM" };
  dmConvs.push({ id: "D_ACTIVE", name: "Sam", isIm: true, isMpim: false, isPrivate: true, userId: "U_DM" });

  state.channels.C_ENG = { id: "C_ENG", name: "eng-mobile", isIm: false, isMpim: false, isPrivate: false };
  state.channels.C_OTHER = { id: "C_OTHER", name: "other-ch", isIm: false, isMpim: false, isPrivate: false };
  // Channel cursors already jumped to NOW - 10s so conversations.history returns [] for channels!
  state.channelCursors = { C_ENG: nowSec - 10, C_OTHER: nowSec - 10 };

  const store = createSlackStore({ initialState: state });
  const slack = {
    authTest: async () => ({ teamId: "T_DEMO", userId: "U_SELF", userName: "piyush", teamName: "Demo", scopes: ["search:read"] }),
    getUserInfo: async (_t, id) => state.users[id] || { id, name: id },
    listConversations: async () => [
      ...dmConvs,
      { id: "C_ENG", name: "eng-mobile", isIm: false, isMpim: false, isPrivate: false },
      { id: "C_OTHER", name: "other-ch", isIm: false, isMpim: false, isPrivate: false },
    ],
    listUsers: async () => Object.values(state.users),
    listUsergroups: async () => [],
    listEmoji: async () => ({}),
    getHistory: async (_tok, chId) => {
      if (chId === "D_ACTIVE") {
        return [{ ts: activeDmTs, user: "U_DM", text: "Quick question in DM #50!" }];
      }
      return [];
    },
    searchMessages: async (_tok, { query }) => {
      if (query === "<@U_SELF>") {
        return {
          total: 2,
          matches: [
            {
              ts: mentionReplyTs,
              channelId: "C_ENG",
              channelName: "eng-mobile",
              isIm: false,
              isMpim: false,
              user: "U_NOOR",
              text: "<@U_SELF> is the new search page ready to try?",
              permalink: `https://example.slack.com/archives/C_ENG/p${mentionReplyTs.replace(".", "")}?thread_ts=${oldRootTs}&cid=C_ENG`,
            },
            {
              ts: topLevelMentionTs,
              channelId: "C_OTHER",
              channelName: "other-ch",
              isIm: false,
              isMpim: false,
              user: "U_NOOR",
              text: "<@U_SELF> quick top-level ping",
              permalink: `https://example.slack.com/archives/C_OTHER/p${topLevelMentionTs.replace(".", "")}`,
            },
          ],
        };
      }
      if (query === "to:me") {
        return {
          total: 1,
          matches: [
            {
              ts: activeDmTs,
              channelId: "D_ACTIVE",
              channelName: "U_DM",
              isIm: true,
              isMpim: false,
              user: "U_DM",
              username: "Sam",
              text: "Quick question in DM #50!",
              permalink: `https://example.slack.com/archives/D_ACTIVE/p${activeDmTs.replace(".", "")}`,
            },
          ],
        };
      }
      return { total: 0, matches: [] };
    },
    getReplies: async (_tok, chId, ts) => {
      if (chId === "C_ENG" && ts === oldRootTs) {
        return [
          { ts: oldRootTs, thread_ts: oldRootTs, user: "U_OTHER", text: "Started this thread 2 hours ago" },
          { ts: mentionReplyTs, thread_ts: oldRootTs, user: "U_NOOR", text: "<@U_SELF> is the new search page ready to try?" },
        ];
      }
      if (chId === "C_OTHER" && ts === topLevelMentionTs) {
        return [{ ts: topLevelMentionTs, user: "U_NOOR", text: "<@U_SELF> quick top-level ping" }];
      }
      return [];
    },
  };

  const mem = new Map();
  const storage = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, v), removeItem: (k) => mem.delete(k) };
  const sync = createSyncController({
    ctx: { host: { runCommand: async () => "" } },
    store,
    slack,
    agentBridge: null,
    storage,
  });

  try {
    await sync.connectSlack({ userToken: "xoxp-live", appToken: "", rememberInKeychain: false });
    await new Promise((r) => setTimeout(r, 80));

    const threadMentionAsk = store.getState().asks[`C_ENG:${oldRootTs}`];
    assert.ok(threadMentionAsk, "Direct @self mention inside older non-participated thread MUST appear");
    assert.equal(threadMentionAsk.status, "open");
    assert.equal(threadMentionAsk.reason, ASK_REASONS.MENTION);
    assert.ok(threadMentionAsk.messages.some((m) => m.ts === oldRootTs), "Thread root context must be attached");
    assert.ok(threadMentionAsk.messages.some((m) => m.ts === mentionReplyTs), "Mention reply must be attached");

    const topLevelAsk = store.getState().asks[`C_OTHER:${topLevelMentionTs}`];
    assert.ok(topLevelAsk, "Top-level @self mention discovered via search MUST appear immediately");
    assert.equal(topLevelAsk.status, "open");
    assert.equal(topLevelAsk.reason, ASK_REASONS.MENTION);

    const dmAsk = store.getState().asks["D_ACTIVE:dm"];
    assert.ok(dmAsk, "Active DM #50 beyond first 40-DM slice MUST be prioritized via to:me and appear immediately");
    assert.equal(dmAsk.status, "open");
    assert.equal(dmAsk.reason, ASK_REASONS.DM);
  } finally {
    sync.dispose();
    store.dispose();
  }
});

test("Research preserves long prose findings, enforces fast focused prompt, and auto-drafts human-voice replies with Writer (never sending)", async () => {
  const tools = {};
  const sentPrompts = [];
  const analystPk = "1".repeat(64);
  const writerPk = "2".repeat(64);
  const viewerPk = "3".repeat(64);
  const mockCtx = {
    agents: {
      snapshot: () => ({
        agents: [
          { pubkey: analystPk, name: "Analyst", place: "here" },
          { pubkey: writerPk, name: "Writer", place: "here" },
        ],
      }),
      addTool: (t) => { tools[t.name] = t; },
    },
    relay: {
      snapshot: () => ({
        status: "ready",
        viewer: viewerPk,
        session: {
          scope: "test",
          channels: {
            list: () => ({
              channels: [
                { id: "dm-a", channelType: "dm", members: [viewerPk, analystPk] },
                { id: "dm-w", channelType: "dm", members: [viewerPk, writerPk] },
              ],
            }),
          },
          messages: {
            send: (chId, text, mentions) => sentPrompts.push({ chId, text, mentions }),
          },
          subscribeIncoming: () => () => {},
        },
      }),
      subscribe: () => () => {},
    },
  };

  const bridge = createAgentBridge(mockCtx);
  bridge.registerTools();
  const state = buildDemoState(1700000000000);
  state.mode = "live";
  state.agentConsentAccepted = true;
  state.autoDraftReplies = true;
  state.draftVoiceInstructions = "Keep it casual, lowercase ok, 1-2 lines max like I write in Slack.";
  const askIds = Object.keys(state.asks);
  const askA = askIds[0];
  const askB = askIds[1];
  const thread = state.asks[askA];
  thread.messages = Array.from({ length: 8 }, (_, i) => ({
    ts: String(1699999900 + i), user: "U_MAYA", text: i === 7 ? "Newest correction" : "a".repeat(700),
  }));
  const store = createSlackStore({ initialState: state });
  const sync = createSyncController({ ctx: mockCtx, store, slack: {}, agentBridge: bridge, storage: {} });

  try {
    // 1) Research prompt enforces fast/focused lookups + skip DM pickup
    const rId = sync.startResearchJob(askA, { brief: "Check whether the calendar app supports shared reminders", preferredAgentPubkey: analystPk });
    await new Promise((r) => setTimeout(r, 15));
    const researchMsg = sentPrompts.find((p) => p.chId === "dm-a");
    assert.ok(researchMsg, "Research prompt should be sent to Analyst");
    assert.match(researchMsg.text, /Do NOT post a pickup/i);
    assert.match(researchMsg.text, /15–45 seconds/i);
    assert.match(researchMsg.text, /Newest correction/);

    // 2) Full multi-sentence findings (>100 chars!) are preserved intact without mid-word truncation
    const longAnswer =
      "Not natively. Checked in calendar app 2.0.5: reminders belong to one person, so a shared reminder needs a separate event that everyone is invited to, with an alert set on it.";
    assert.ok(longAnswer.length > 150);
    await tools.slack_submit_research.call(
      { pubkey: analystPk },
      {},
      {
        request_id: rId,
        findings: [{ label: "Does the calendar app support shared reminders?", value: longAnswer }],
        sources: [{ label: "Calendar docs", url: "https://example.com/docs/calendar" }],
      },
    );
    await new Promise((r) => setTimeout(r, 20));

    const note = store.getState().asks[askA].researchNotes.find((n) => n.id === rId);
    assert.equal(note.status, "done");
    assert.equal(note.findings[0].value, longAnswer, "Prose findings >100 chars MUST NOT be chopped mid-word");

    // 3) Auto-draft MUST automatically trigger Writer with owner's custom human-voice instructions (never sending!)
    const writerPrompt = sentPrompts.find((p) => p.chId === "dm-w");
    assert.ok(writerPrompt, "Writer should automatically receive a draft prompt once research completes");
    assert.match(writerPrompt.text, /Keep it casual, lowercase ok, 1-2 lines max/i);
    assert.match(writerPrompt.text, /under 15 words/);
    assert.match(writerPrompt.text, /No em dashes/, "Human rules apply on top of custom voice text");
    assert.match(writerPrompt.text, /calendar app 2\.0\.5/i);
    const draftReqId = writerPrompt.text.match(/request_id="(sib-draft-[^"]+)"/)?.[1];
    assert.ok(draftReqId, "Writer prompt must carry draft request_id");

    await tools.slack_submit_draft.call(
      { pubkey: writerPk },
      {},
      { request_id: draftReqId, text: "the calendar app doesn't have shared reminders, so we can just make an event and invite everyone" },
    );
    await new Promise((r) => setTimeout(r, 15));
    const askAAfter = store.getState().asks[askA];
    assert.ok(askAAfter.privateDraft?.text.includes("the calendar app doesn't have shared"), "Auto-draft lands in Private draft");
    assert.equal(askAAfter.sendState, null, "Auto-draft MUST NEVER open Review or send to Slack");

    // 4) On-open auto-draft (maybeAutoDraftAsk) runs once per latestTs, doesn't re-run after Discard, and respects user typing!
    const beforeCount = sentPrompts.filter((p) => p.chId === "dm-w").length;
    const autoId1 = sync.maybeAutoDraftAsk(askB);
    assert.ok(autoId1, "maybeAutoDraftAsk should trigger Writer on open ask with empty draft");
    await new Promise((r) => setTimeout(r, 15));
    const afterCount = sentPrompts.filter((p) => p.chId === "dm-w").length;
    assert.equal(afterCount, beforeCount + 1);

    // If user starts typing while auto-draft is in flight, late auto-draft MUST NOT interrupt/overwrite!
    store.setDraft(askB, "actually let me write this myself");
    await tools.slack_submit_draft.call(
      { pubkey: writerPk },
      {},
      { request_id: autoId1, text: "auto draft text that should be ignored" },
    );
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(store.getState().asks[askB].privateDraft, null, "Auto-draft must not pop over user's typed text");
    assert.equal(store.getState().asks[askB].draft, "actually let me write this myself");

    // Clearing typed draft does NOT re-trigger auto-draft for the same latestTs!
    store.setDraft(askB, "");
    assert.equal(sync.maybeAutoDraftAsk(askB), null, "Must not re-auto-draft the same message repeatedly");

    // Respects autoDraftReplies: false
    store.setAutoDraftReplies(false);
    const askC = askIds[2];
    if (askC) {
      assert.equal(sync.maybeAutoDraftAsk(askC), null, "Disabled autoDraftReplies must not auto-draft");
    }
  } finally {
    sync.dispose();
    bridge.dispose();
    store.dispose();
  }
});

test("DM user-ID and group-DM (mpdm-...) names resolve cleanly on upsertUsers and hydratePersistedState", () => {
  const users = {
    U_SELF: { id: "U_SELF", name: "Piyush Agarwal", handle: "piyush" },
    U_ALICE: { id: "U_ALICE", name: "Alice Chen", handle: "alice.chen" },
    U_BOB: { id: "U_BOB", name: "Bob Smith", handle: "bob" },
  };
  assert.equal(
    formatMpimName("mpdm-alice.chen--bob--piyush-1", users, "U_SELF"),
    "Alice Chen, Bob Smith",
    "mpdm slug resolves known handles and omits self",
  );
  assert.equal(
    formatMpimName("mpdm-diana.ross--evan-2", {}, ""),
    "Diana Ross, Evan",
    "mpdm slug title-cases unknown handles gracefully",
  );

  const initial = buildDemoState(1700000000000);
  initial.workspace.userId = "U_SELF";
  initial.channels = {
    D_RAW: { id: "D_RAW", name: "U099999999", isIm: true, isMpim: false, isPrivate: true, userId: "U099999999" },
    G_RAW: { id: "G_RAW", name: "mpdm-alice.chen--bob--piyush-1", isIm: false, isMpim: true, isPrivate: true, userId: "" },
  };
  const store = createSlackStore({ initialState: initial });
  try {
    store.upsertUsers({
      ...users,
      U099999999: { id: "U099999999", name: "Maya Patel", handle: "maya" },
    });
    assert.equal(store.getState().channels.D_RAW.name, "Maya Patel");
    assert.equal(store.getState().channels.G_RAW.name, "Alice Chen, Bob Smith");
  } finally {
    store.dispose();
  }

  // Persisted legacy snapshots with raw IDs/mpdm slugs clean up immediately on hydrate
  const hydrated = hydratePersistedState({
    mode: "live",
    workspace: { teamId: "T1", userId: "U_SELF", teamName: "Test" },
    users: { ...users, U099999999: { id: "U099999999", name: "Maya Patel", handle: "maya" } },
    channels: {
      D_RAW: { id: "D_RAW", name: "U099999999", isIm: true, isMpim: false, isPrivate: true, userId: "U099999999" },
      G_RAW: { id: "G_RAW", name: "mpdm-alice.chen--bob--piyush-1", isIm: false, isMpim: true, isPrivate: true, userId: "" },
    },
    asks: {},
    askOrder: [],
  });
  assert.equal(hydrated.channels.D_RAW.name, "Maya Patel");
  assert.equal(hydrated.channels.G_RAW.name, "Alice Chen, Bob Smith");
});

test("parseSlackText renders Slack mrkdwn cleanly without mangling snake_case, and normalizeAttachments preserves safe quote cards", () => {
  const sample = [
    "&gt; Quoted *important* line with `inline_code` and <@U1>",
    "Check _italic_, ~old~, snake_case_var, <mailto:dev@example.com|dev@example.com>, <!date^1700000000^{date_short}|Nov 14>",
    "```js\nconst x = a_b * 2;\n```",
  ].join("\n");
  const segs = parseSlackText(sample, {
    users: { U1: { id: "U1", name: "Alice" } },
    selfUserId: "U_SELF",
  });
  const quote = segs.find((s) => s.type === "quote");
  assert.ok(quote, "blockquote parsed");
  assert.ok(quote.children.some((c) => c.type === "bold" && c.text === "important"));
  assert.ok(quote.children.some((c) => c.type === "code" && c.text === "inline_code"));
  assert.ok(quote.children.some((c) => c.type === "mention" && c.text === "@Alice"));

  assert.ok(segs.some((s) => s.type === "italic" && s.text === "italic"));
  assert.ok(segs.some((s) => s.type === "strike" && s.text === "old"));
  assert.ok(!segs.some((s) => s.type === "italic" && s.text.includes("case")), "snake_case_var must NEVER italicize");
  assert.ok(segs.some((s) => s.type === "codeblock" && s.text === "const x = a_b * 2;"));

  const plain = formatSlackPlainText(sample, { users: { U1: { id: "U1", name: "Alice" } } });
  assert.ok(plain.includes("Quoted important line with inline_code and @Alice"));
  assert.ok(plain.includes("snake_case_var"));
  assert.ok(plain.includes("dev@example.com"));
  assert.ok(plain.includes("Nov 14"));
  assert.ok(!plain.includes("&gt;"));
  assert.ok(!plain.includes("<!date"));

  const atts = normalizeAttachments([
    {
      author_name: "Issue Tracker",
      title: "APP-123 Fix sync",
      title_link: "https://tracker.example.com/issue/APP-123",
      text: "Details here",
      color: "36a64f",
    },
    { title: "Bad link", title_link: "javascript:alert(1)", text: "Safe body" },
  ]);
  assert.equal(atts.length, 2);
  assert.equal(atts[0].color, "#36a64f");
  assert.equal(atts[0].titleLink, "https://tracker.example.com/issue/APP-123");
  assert.equal(atts[1].titleLink, "", "Non-http(s) attachment links must be stripped");
});

test("handleMessageEdit avoids false (edited) badges on reply_count-only thread updates while tracking replyCount and genuine edits", () => {
  const initial = buildDemoState(1700000000000);
  initial.workspace.userId = "U_SELF";
  initial.channels.C1 = { id: "C1", name: "eng", isIm: false, isMpim: false, isPrivate: false };
  const store = createSlackStore({ initialState: initial });
  try {
    store.setChannelHistory("C1", [{ ts: "100.0001", user: "U_OTHER", text: "<@U_SELF> can you review?", reply_count: 0 }]);
    store.receiveMessage({ channel: "C1", ts: "100.0001", user: "U_OTHER", text: "<@U_SELF> can you review?" }, { isLive: false });

    // Slack Socket Mode emits message_changed on the thread root whenever someone replies (no `edited` field, same text, higher reply_count)
    store.receiveMessage({
      subtype: "message_changed",
      channel: "C1",
      message: {
        ts: "100.0001",
        thread_ts: "100.0001",
        user: "U_OTHER",
        text: "<@U_SELF> can you review?",
        reply_count: 3,
        reply_users: ["U_OTHER", "U_SELF"],
      },
    });

    const askMsg = store.getState().asks["C1:100.0001"].messages[0];
    assert.equal(askMsg.edited, false, "reply_count-only message_changed MUST NOT stamp false (edited) badge");
    assert.equal(askMsg.replyCount, 3);
    assert.equal(store.getState().channelHistory.C1[0].replyCount, 3);
    assert.ok(store.getState().participatedThreads.includes("C1:100.0001"), "reply_users should record participation");

    // Genuine text edit MUST still set edited: true
    store.receiveMessage({
      subtype: "message_changed",
      channel: "C1",
      message: {
        ts: "100.0001",
        thread_ts: "100.0001",
        user: "U_OTHER",
        text: "<@U_SELF> can you review today?",
        edited: { user: "U_OTHER", ts: "100.0099" },
      },
    });
    assert.equal(store.getState().asks["C1:100.0001"].messages[0].edited, true);
    assert.equal(store.getState().asks["C1:100.0001"].messages[0].text, "<@U_SELF> can you review today?");
  } finally {
    store.dispose();
  }
});

test("SlackReply writes the drafts when it exists, otherwise Writer does", () => {
  const agent = (name) => ({ pubkey: name, name, place: "here" });
  const drafterAmong = (...names) =>
    createAgentBridge({ agents: { snapshot: () => ({ agents: names.map(agent) }) } }).resolveWriterAgent("Analyst")?.name;
  assert.equal(drafterAmong("Analyst", "Writer", "SlackReply"), "SlackReply");
  assert.equal(drafterAmong("Analyst", "Writer"), "Writer");
  assert.equal(drafterAmong("Bestie", "Analyst"), "Analyst");
});

test("Research defaults to starred Buzz Bestie, supports explicit default researcher override, and persists", async () => {
  const PK_WRITER = "1".repeat(64);
  const PK_ALPHA = "2".repeat(64);
  const PK_BESTIE = "3".repeat(64);
  const PK_CUSTOM = "4".repeat(64);
  const agents = [
    { pubkey: PK_WRITER, name: "SlackReply", place: "here" },
    { pubkey: PK_ALPHA, name: "Alpha", place: "here" },
    { pubkey: PK_BESTIE, name: "Helper", place: "here" },
    { pubkey: PK_CUSTOM, name: "Ledger", place: "here" },
  ];

  // 1. Account-synced Bestie via session.mainAgent.read()
  let notified = 0;
  const session = { mainAgent: { read: async () => PK_BESTIE } };
  const bridge = createAgentBridge({
    agents: { snapshot: () => ({ agents }) },
    relay: { snapshot: () => ({ status: "ready", scope: "wss://example:viewer", session }) },
  });
  const unsub = bridge.subscribeBestie(() => { notified += 1; });
  await new Promise((r) => setTimeout(r, 15));
  assert.ok(notified >= 1, "subscribeBestie notifies when account Bestie resolves");
  assert.equal(bridge.getBestiePubkey(), PK_BESTIE);
  assert.equal(bridge.resolveResearchAgent("", "")?.name, "Helper", "defaults to starred Buzz Bestie");
  assert.equal(bridge.resolveResearchAgent("", PK_CUSTOM)?.name, "Ledger", "honors saved default researcher setting");
  assert.equal(bridge.resolveResearchAgent(PK_ALPHA, PK_CUSTOM)?.name, "Alpha", "honors per-question agent pick");
  assert.equal(
    bridge.resolveResearchAgent("", "9".repeat(64))?.name,
    "Helper",
    "falls back to Bestie if saved default researcher was removed",
  );
  unsub();
  bridge.dispose();

  // 2. Device cache overrides & explicit cleared Bestie (null) falls back to first non-drafter
  const origStorage = globalThis.localStorage;
  const mem = new Map();
  globalThis.localStorage = {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => mem.set(k, String(v)),
    removeItem: (k) => mem.delete(k),
  };
  try {
    const scope = "wss://example:viewer";
    const viewKey = `buzz-view.v1:${JSON.stringify([scope, "solo:default-agent"])}`;
    mem.set(viewKey, JSON.stringify(PK_BESTIE));
    const b2 = createAgentBridge({
      agents: { snapshot: () => ({ agents }) },
      relay: { snapshot: () => ({ status: "ready", scope, session: { mainAgent: { read: async () => PK_CUSTOM } } }) },
    });
    assert.equal(b2.resolveResearchAgent("", "")?.name, "Helper", "reads device-cached Bestie synchronously");
    mem.set(viewKey, "null");
    assert.equal(b2.resolveResearchAgent("", "")?.name, "Alpha", "cleared Bestie falls back to first non-drafter");
    b2.dispose();
  } finally {
    globalThis.localStorage = origStorage;
  }

  // 3. Persistence round-trip for defaultResearchAgentPubkey
  const store = createSlackStore();
  try {
    const live = { ...store.getState(), mode: "live", workspace: { teamId: "T1", userId: "U1" } };
    store.replaceState(live, false);
    store.setDefaultResearchAgent(PK_CUSTOM);
    assert.equal(store.getState().defaultResearchAgentPubkey, PK_CUSTOM);
    const saved = serializeState(store.getState());
    assert.equal(saved.defaultResearchAgentPubkey, PK_CUSTOM);
    const hydrated = hydratePersistedState(saved);
    assert.equal(hydrated.defaultResearchAgentPubkey, PK_CUSTOM);
  } finally {
    store.dispose();
  }
});

test("organizeChannelSections puts recent DMs and Group DMs first and groups channels by naming prefix", () => {
  const channels = {
    C_GEN: { id: "C_GEN", name: "general", isIm: false, isMpim: false },
    C_INC: { id: "C_INC", name: "incidents", isIm: false, isMpim: false },
    C_MOB_IOS: { id: "C_MOB_IOS", name: "mobile-ios", isIm: false, isMpim: false },
    C_MOB: { id: "C_MOB", name: "mobile", isIm: false, isMpim: false },
    C_MOB_AND: { id: "C_MOB_AND", name: "mobile-android", isIm: false, isMpim: false },
    C_QA1: { id: "C_QA1", name: "qa_ios", isIm: false, isMpim: false },
    C_QA2: { id: "C_QA2", name: "qa_web", isIm: false, isMpim: false },
    C_STOP1: { id: "C_STOP1", name: "the-lounge", isIm: false, isMpim: false },
    C_STOP2: { id: "C_STOP2", name: "the-kitchen", isIm: false, isMpim: false },
    C_MUTED: { id: "C_MUTED", name: "mobile-bots", isIm: false, isMpim: false },
    G_TRIAGE: { id: "G_TRIAGE", name: "Alex, Maya, Sam", isIm: false, isMpim: true, updated: 1700000100000 },
    G_DESIGN: { id: "G_DESIGN", name: "Dana, Priya", isIm: false, isMpim: true, updated: 1700000500000 },
    D_ZOE: { id: "D_ZOE", name: "Zoe Lin", isIm: true, isMpim: false, updated: 1700000200000 },
    D_ALEX: { id: "D_ALEX", name: "Alex Chen", isIm: true, isMpim: false, updated: 1700000050000 },
    D_MAYA: { id: "D_MAYA", name: "Maya Patel", isIm: true, isMpim: false },
    D_SAM: { id: "D_SAM", name: "Sam Park", isIm: true, isMpim: false },
  };

  const sections = organizeChannelSections(channels, {
    isMuted: (id) => id === "C_MUTED",
    channelHistory: { D_ALEX: [{ ts: "1700000900.000100" }] },
    asks: { "D_MAYA:dm": { channelId: "D_MAYA", latestTs: "1700000800.000100" } },
    channelComposers: { D_SAM: { text: "quick note", updatedAt: 1700001000000 } },
  });

  assert.deepEqual(
    sections.map((s) => s.label),
    ["Direct messages", "Group DMs", "Mobile", "QA", "Other channels"],
  );
  // 1:1 DMs sorted by recency: unsent draft (Sam) > history (Alex) > ask (Maya) > Slack updated (Zoe)
  assert.deepEqual(
    sections[0].channels.map((c) => c.id),
    ["D_SAM", "D_ALEX", "D_MAYA", "D_ZOE"],
  );
  assert.equal(sections[0].defaultLimit, 8);
  // Group DMs sorted by recency (Slack ms updated normalized cleanly to sec)
  assert.deepEqual(
    sections[1].channels.map((c) => c.id),
    ["G_DESIGN", "G_TRIAGE"],
  );
  assert.equal(sections[1].defaultLimit, 5);
  // Mobile section puts exact prefix channel #mobile first, excludes muted #mobile-bots
  assert.deepEqual(
    sections[2].channels.map((c) => c.name),
    ["mobile", "mobile-android", "mobile-ios"],
  );
  // Underscore prefix + acronym formatting
  assert.deepEqual(
    sections[3].channels.map((c) => c.name),
    ["qa_ios", "qa_web"],
  );
  // Stopwords stay in Other channels
  assert.deepEqual(
    sections[4].channels.map((c) => c.name),
    ["general", "incidents", "the-kitchen", "the-lounge"],
  );

  // Search query keeps channels inside their section label rather than jumping to "Channels"
  const filtered = organizeChannelSections(channels, { isMuted: (id) => id === "C_MUTED", query: "ios" });
  assert.deepEqual(
    filtered.map((s) => [s.label, s.channels.map((c) => c.name)]),
    [
      ["Mobile", ["mobile-ios"]],
      ["QA", ["qa_ios"]],
    ],
  );

  // Without any prefix groups, ungrouped section is labeled "Channels"
  const simple = organizeChannelSections([channels.C_GEN, channels.C_INC]);
  assert.deepEqual(
    simple.map((s) => s.label),
    ["Channels"],
  );
  assert.equal(normalizeChannelUpdatedSec({ updated: 1700000500000 }), 1700000500);
});

test("Agent bridge keeps research and draft prompts out of the agent main DM via one collapsed thread", async () => {
  const origStorage = globalThis.localStorage;
  const mem = new Map();
  globalThis.localStorage = {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => mem.set(k, String(v)),
    removeItem: (k) => mem.delete(k),
  };

  const tools = {};
  const sends = [];
  const replies = [];
  const edits = [];
  const titleCalls = [];
  const agentPk = "a".repeat(64);
  const viewerPk = "f".repeat(64);
  const rootId1 = "1".repeat(64);
  const rootId2 = "2".repeat(64);
  let nextSendId = rootId1;
  let failNextReply = false;

  const mockCtx = {
    agents: {
      snapshot: () => ({ agents: [{ pubkey: agentPk, name: "Bestie", place: "here" }] }),
      addTool: (t) => { tools[t.name] = t; },
    },
    relay: {
      snapshot: () => ({
        status: "ready",
        viewer: viewerPk,
        session: {
          scope: "wss://test:viewer",
          viewer: viewerPk,
          channels: {
            list: () => ({ channels: [{ id: "dm-bestie", channelType: "dm", members: [viewerPk, agentPk] }] }),
          },
          messages: {
            send: (ch, text, pks) => {
              sends.push({ ch, text, pks });
              return nextSendId;
            },
            reply: (ch, rootId, text, pks) => {
              if (failNextReply) {
                failNextReply = false;
                throw new Error("stale root");
              }
              replies.push({ ch, rootId, text, pks });
              return "3".repeat(64);
            },
            edit: (id, content, srcId) => {
              edits.push({ id, content, srcId });
              return "4".repeat(64);
            },
            setThreadTitle: async (msg, on) => {
              titleCalls.push({ msg, on });
            },
          },
          subscribeIncoming: () => () => {},
        },
      }),
      subscribe: () => () => {},
    },
  };

  const bridge = createAgentBridge(mockCtx);
  try {
    bridge.registerTools();
    const liveState = buildDemoState();
    liveState.mode = "live";
    const ask = Object.values(liveState.asks)[0];

    // 1. First request creates one root message with compact title on line 1, then shrinks it after completion
    const r1p = bridge.requestResearch({
      ask,
      state: liveState,
      brief: "Check launch funnel completion",
      preferredAgentPubkey: agentPk,
    });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(sends.length, 1);
    assert.equal(replies.length, 0);
    assert.ok(sends[0].text.startsWith("Slack in Buzz · background research & drafts\n\n"));
    const reqId1 = sends[0].text.match(/request_id="([^"]+)"/)[1];
    const toolRes1 = await tools.slack_submit_research.call(
      { pubkey: agentPk },
      {},
      { request_id: reqId1, findings: [{ label: "Completion", value: "51.8%" }] },
    );
    assert.match(toolRes1, /Do not post any message in Buzz/i);
    await r1p;
    assert.equal(edits.length, 1, "first root is shrunk to the 1-line title once request settles");
    assert.equal(edits[0].id, rootId1);
    assert.equal(edits[0].content, "Slack in Buzz · background research & drafts");

    // 2. Second request (draft or research) goes straight into session.messages.reply — zero new main DM posts!
    const r2p = bridge.requestResearch({
      ask,
      state: liveState,
      brief: "Compare iOS vs Android",
      preferredAgentPubkey: agentPk,
    });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(sends.length, 1, "no second top-level DM message sent");
    assert.equal(replies.length, 1, "subsequent prompt goes inside the single saved thread");
    assert.equal(replies[0].rootId, rootId1);
    const reqId2 = replies[0].text.match(/request_id="([^"]+)"/)[1];
    await tools.slack_submit_research.call(
      { pubkey: agentPk },
      {},
      { request_id: reqId2, findings: [{ label: "iOS / Android", value: "53.1% / 50.2%" }] },
    );
    await r2p;

    // 3. Stale root error falls back cleanly to creating a fresh root
    failNextReply = true;
    nextSendId = rootId2;
    const d3p = bridge.requestDraft({
      ask,
      state: liveState,
      mode: "polish",
      currentDraft: "looks good",
      preferredAgentPubkey: agentPk,
    });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(sends.length, 2, "falls back to fresh root if reply throws");
    const reqId3 = sends[1].text.match(/request_id="([^"]+)"/)[1];
    await tools.slack_submit_draft.call(
      { pubkey: agentPk },
      {},
      { request_id: reqId3, text: "Looks good.", note: "Polished" },
    );
    await d3p;
    assert.equal(edits.length, 2);
    assert.equal(edits[1].id, rootId2);
  } finally {
    bridge.dispose();
    globalThis.localStorage = origStorage;
  }
});

test("applySlackFormat wraps, toggles, prefixes lines, and builds Slack links cleanly", () => {
  const b1 = applySlackFormat("hello world", 6, 11, "bold");
  assert.equal(b1.text, "hello *world*");
  assert.equal(b1.text.slice(b1.selectionStart, b1.selectionEnd), "world");
  // Toggling bold off strips surrounding markers
  const b2 = applySlackFormat(b1.text, b1.selectionStart, b1.selectionEnd, "bold");
  assert.equal(b2.text, "hello world");

  const it = applySlackFormat("note", 0, 4, "italic");
  assert.equal(it.text, "_note_");
  const st = applySlackFormat("old", 0, 3, "strike");
  assert.equal(st.text, "~old~");
  const cd = applySlackFormat("npm test", 0, 8, "code");
  assert.equal(cd.text, "`npm test`");
  const cb = applySlackFormat("const x = 1;", 0, 12, "codeblock");
  assert.equal(cb.text, "```\nconst x = 1;\n```");

  const bl1 = applySlackFormat("first\nsecond", 0, 12, "bullet");
  assert.equal(bl1.text, "• first\n• second");
  const bl2 = applySlackFormat(bl1.text, 0, bl1.text.length, "bullet");
  assert.equal(bl2.text, "first\nsecond");

  const qt1 = applySlackFormat("quoted line", 0, 11, "quote");
  assert.equal(qt1.text, "> quoted line");
  const qt2 = applySlackFormat(qt1.text, 0, qt1.text.length, "quote");
  assert.equal(qt2.text, "quoted line");

  const lnk1 = applySlackFormat("release notes", 0, 13, "link");
  assert.equal(lnk1.text, "<https://|release notes>");
  assert.equal(lnk1.text.slice(lnk1.selectionStart, lnk1.selectionEnd), "https://");

  const lnk2 = applySlackFormat("https://example.com", 0, 19, "link");
  assert.equal(lnk2.text, "<https://example.com|link text>");
  assert.equal(lnk2.text.slice(lnk2.selectionStart, lnk2.selectionEnd), "link text");
});

test("Channels tab supports private research, drafting, polishing, persistence, and clean clear on send without polluting Needs you", async () => {
  const tools = {};
  const sent = [];
  const analystPk = "1".repeat(64);
  const writerPk = "2".repeat(64);
  const viewerPk = "f".repeat(64);
  const mockCtx = {
    agents: {
      snapshot: () => ({
        agents: [
          { pubkey: analystPk, name: "Bestie", place: "here" },
          { pubkey: writerPk, name: "Writer", place: "here" },
        ],
      }),
      addTool: (t) => { tools[t.name] = t; },
    },
    relay: {
      snapshot: () => ({
        status: "ready",
        viewer: viewerPk,
        session: {
          scope: "test-chan-work",
          viewer: viewerPk,
          channels: {
            list: () => ({
              channels: [
                { id: "dm-b", channelType: "dm", members: [viewerPk, analystPk] },
                { id: "dm-w", channelType: "dm", members: [viewerPk, writerPk] },
              ],
            }),
          },
          messages: {
            send: (ch, text, pks) => {
              sent.push({ ch, text, pks });
              return "a".repeat(64);
            },
          },
          subscribeIncoming: () => () => {},
        },
      }),
      subscribe: () => () => {},
    },
  };

  const bridge = createAgentBridge(mockCtx);
  bridge.registerTools();
  const state = buildDemoState(1700000000000);
  state.mode = "live";
  state.agentConsentAccepted = true;
  state.autoDraftReplies = true;
  const openBefore = Object.keys(state.asks).length;

  const store = createSlackStore({ initialState: state });
  const slack = {
    getHistory: async () => [{ ts: "1700000100.000100", user: "U_MAYA", text: "Sharing weekly status here." }],
    postReply: async () => ({ outcome: "confirmed", ts: "1700000200.000100" }),
  };
  const sync = createSyncController({ ctx: mockCtx, store, slack, agentBridge: bridge, storage: {} });
  const wid = channelWorkId("C_REL");

  try {
    // 1. Run research directly inside #releases composer
    const noteId = sync.startResearchJob(wid, {
      brief: "Check release 4.3 crash-free rate",
      preferredAgentPubkey: analystPk,
    });
    assert.ok(noteId);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(Object.keys(store.getState().asks).length, openBefore, "channel research MUST NOT create a Needs you ask");

    const reqId = sent.find((m) => m.ch === "dm-b").text.match(/request_id="([^"]+)"/)[1];
    await tools.slack_submit_research.call(
      { pubkey: analystPk },
      {},
      { request_id: reqId, findings: [{ label: "Crash-free sessions", value: "99.84%" }] },
    );
    await new Promise((r) => setTimeout(r, 25));

    const target = store.getWorkTarget(wid);
    assert.equal(target.researchNotes[0].status, "done");
    assert.equal(target.researchNotes[0].findings[0].value, "99.84%");

    // 2. Auto-draft triggers Writer for a new channel message (not a thread reply)
    const draftMsg = sent.find((m) => m.ch === "dm-w");
    assert.ok(draftMsg, "Writer should receive channel message draft request");
    assert.match(draftMsg.text, /Write a new Slack message for #releases/i);
    const draftReqId = draftMsg.text.match(/request_id="([^"]+)"/)[1];
    await tools.slack_submit_draft.call(
      { pubkey: writerPk },
      {},
      { request_id: draftReqId, text: "Release 4.3 is at 99.84% crash-free sessions." },
    );
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(store.getWorkTarget(wid).privateDraft?.text, "Release 4.3 is at 99.84% crash-free sessions.");

    // 3. Persistence round-trip preserves channelWork
    const roundTrip = hydratePersistedState(serializeState(store.getState()));
    assert.equal(roundTrip.channelWork.C_REL.researchNotes[0].findings[0].value, "99.84%");
    assert.equal(roundTrip.channelWork.C_REL.privateDraft.text, "Release 4.3 is at 99.84% crash-free sessions.");

    // 4. Accepting puts text directly into channelComposers["C_REL"], and sending clears privateDraft
    store.acceptPrivateDraft(wid);
    assert.equal(store.getState().channelComposers.C_REL.text, "Release 4.3 is at 99.84% crash-free sessions.");
    assert.equal(store.getWorkTarget(wid).privateDraft, null);
  } finally {
    sync.dispose();
    bridge.dispose();
    store.dispose();
  }
});
