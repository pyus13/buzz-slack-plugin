import assert from "node:assert/strict";
import test from "node:test";
import { buildDemoState, createSlackStore } from "../src/engine.js";
import { createSlackClient } from "../src/slack-api.js";
import { createSyncController, hydratePersistedState, serializeState } from "../src/sync.js";

const tick = () => new Promise(setImmediate);
const dm = "D_JORDAN";
const id = dm + ":dm";

function fixture(t, slack = {}, agentBridge = {}) {
  const data = new Map();
  const storage = {
    getItem: (key) => key.includes("creds") ? JSON.stringify({ userToken: "fake" }) : data.get(key),
    setItem: (key, value) => data.set(key, value),
    removeItem: (key) => data.delete(key),
  };
  const state = buildDemoState(1700000000000);
  state.mode = "live";
  state.agentConsentAccepted = true;
  const store = createSlackStore({
    initialState: state,
    onSchedulePersist: (...args) => sync.schedulePersist(...args),
    onScheduleDraftPersist: (...args) => sync.scheduleDraftPersist(...args),
  });
  const client = { getHistory: async () => [], getReplies: async () => [], ...slack };
  const sync = createSyncController({ ctx: {}, store, slack: client, storage, agentBridge });
  t.after(() => { sync.dispose(); store.dispose(); });
  const read = (key) => JSON.parse(data.get("sib:" + key + ":v2:" + store.getAccountKey()) || "null");
  const reload = () => hydratePersistedState(read("state"), read("drafts"));
  return { state, store, sync, read, reload, ask: state.asks[id] };
}

test("a slow channel post cannot be sent twice, follow navigation or erase the next draft", async (t) => {
  const pending = Promise.withResolvers();
  const posts = [];
  const { store, state, sync, reload } = fixture(t, {
    postReply: (_, req) => { posts.push(req); return pending.promise; },
  });
  store.setChannelComposer(dm, { text: "Private" });
  const sent = sync.submitChannelDraft(dm);
  await sync.submitChannelDraft(dm);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].channel, dm);
  assert.equal(reload().channelComposers[dm].phase, "unconfirmed");
  store.setBrowseChannel("C_REL");
  store.setChannelComposer("C_REL", { text: "Public" });
  pending.resolve({ outcome: "confirmed", ts: "1700000001.000001" });
  await sent;
  assert.equal(state.channelComposers[dm], undefined);
  assert.equal(reload().channelComposers.C_REL.text, "Public");
});

test("a timeout requires Check Slack, incomplete checks stay locked and a match never resends", async (t) => {
  let posts = 0;
  const replies = [{ complete: false }, { found: true, complete: true, ts: "1700000002.000001" }];
  const { store, sync, state } = fixture(t, {
    postReply: async () => { posts++; return { outcome: "unconfirmed" }; },
    checkReplyDelivered: async (_, req) => {
      assert.equal(req.channel, dm);
      assert.equal(req.text, "hello");
      return replies.shift();
    },
  });
  store.setChannelComposer(dm, { text: "hello" });
  await sync.submitChannelDraft(dm);
  await sync.checkChannelDraft(dm);
  await sync.submitChannelDraft(dm);
  assert.equal(state.channelComposers[dm].phase, "unconfirmed");
  await sync.checkChannelDraft(dm);
  assert.equal(state.channelComposers[dm], undefined);
  assert.equal(posts, 1);
});

test("draft cache cannot replace unconfirmed or delivered status on restart", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pending = Promise.withResolvers();
  const { store, sync, read, reload } = fixture(t, { postReply: () => pending.promise });
  store.setDraft(id, "early");
  t.mock.timers.tick(400);
  store.setDraft(id, "final");
  t.mock.timers.tick(300);
  const old = read("drafts");
  assert.equal(reload().asks[id].draft, "final");
  store.openReview(id);
  sync.sendAskReply(id);
  t.mock.timers.tick(5000);
  assert.equal(reload().asks[id].sendState.phase, "unconfirmed");
  assert.equal(hydratePersistedState(read("state"), old).asks[id].sendState.phase, "unconfirmed");
  pending.resolve({ outcome: "confirmed", ts: "1800000000.001000" });
  await tick();
  const restored = hydratePersistedState(read("state"), old).asks[id];
  assert.equal(restored.status, "done");
  assert.equal(restored.draft, "");
});

test("clearing a draft and shutting down immediately preserve the last edit, including across tabs", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { store, sync, reload } = fixture(t);
  store.setDraft(id, "should disappear");
  t.mock.timers.tick(500);
  store.setDraft(id, "");
  t.mock.timers.tick(300);
  assert.equal(reload().asks[id].draft, "");
  store.setDraft(id, "last keystroke");
  store.setChannelComposer(dm, { text: "not a thread reply" });
  sync.dispose();
  assert.equal(reload().asks[id].draft, "last keystroke");
  assert.equal(reload().channelComposers[dm].text, "not a thread reply");
});

test("a previous plugin version's stale delta cannot erase a held reply or restore sent text", (t) => {
  const { state, ask } = fixture(t);
  ask.draftVersion = 2;
  const old = { version: 2, drafts: { [id]: { draft: "old", draftVersion: 2, sendState: null, pendingReplies: [] } } };
  ask.sendState = { phase: "posting", text: "old" };
  ask.pendingReplies = [{ ts: "1800000000.123450", text: "Wait" }];
  const restored = hydratePersistedState(serializeState(state), old).asks[id];
  assert.equal(restored.sendState.phase, "unconfirmed");
  assert.equal(restored.pendingReplies.length, 1);
  ask.sendState = null;
  ask.draft = "";
  ask.status = "done";
  assert.equal(hydratePersistedState(serializeState(state), old).asks[id].draft, "");
});

test("Check Slack follows cursor-only pages, fails closed on a missing cursor and ignores other threads", async () => {
  let pages;
  const slack = createSlackClient({
    request: async () => ({ status: 200, body: JSON.stringify({ ok: true, ...pages.shift() }) }),
  });
  const check = () => slack.checkReplyDelivered("fake", { channel: dm, text: "yes", userId: "U_SELF" });
  const msg = { ts: "20.01", user: "U_SELF", text: "yes" };
  pages = [{}];
  assert.equal((await check()).complete, false);
  pages = [{ messages: [], has_more: true }];
  assert.equal((await check()).complete, false);
  pages = [
    { messages: [{ ...msg, thread_ts: "12.34" }], response_metadata: { next_cursor: "next" } },
    { messages: [msg] },
  ];
  assert.equal((await check()).found, true);
  assert.equal(pages.length, 0);
});

test("a new reply discovered through a permalink pauses Review and cannot reset a pending send", (t) => {
  const { store, ask } = fixture(t);
  store.setDraft(id, "my draft");
  store.openReview(id);
  store.openDirectThread(dm, "", [{ ts: String(Number(ask.latestTs) + 5), user: "U_JORDAN", text: "Wait" }], { isDm: true });
  assert.equal(store.canSendNow(id).ok, false);
  store.acknowledgePendingAndUnpauseReview(id);
  store.beginSend(id, () => {});
  store.openReview(id);
  assert.equal(ask.sendState.phase, "undo");
});

test("late Polish cannot interrupt typing or cause Keep mine to roll back a newer edit", async (t) => {
  const job = Promise.withResolvers();
  const { ask, sync, store } = fixture(t, {}, {
    resolveAgent: () => ({ pubkey: "writer", name: "Writer" }),
    requestDraft: () => job.promise,
  });
  store.setDraft(id, "original");
  sync.startDraftJob(id, { mode: "polish" });
  await tick();
  store.setDraft(id, "new edit");
  job.resolve({ text: "older revision" });
  await tick();
  assert.equal(ask.privateDraft, null);
  store.setPrivateDraft(id, { original: "original", text: "older revision" });
  store.keepOriginalDraft(id);
  assert.equal(ask.draft, "new edit");
});

test("failed channel posts preserve the text for correction and deliberate retry", async (t) => {
  let posts = 0;
  const { store, sync, state } = fixture(t, {
    postReply: async () => ++posts === 1
      ? { outcome: "rejected", error: "Too long" }
      : { outcome: "confirmed", ts: "1800000001.001000" },
  });
  store.setChannelComposer(dm, { text: "first" });
  await sync.submitChannelDraft(dm);
  assert.deepEqual(state.channelComposers[dm], { text: "first", error: "Too long" });
  store.setChannelComposer(dm, { text: "fixed" });
  await sync.submitChannelDraft(dm);
  assert.equal(state.channelComposers[dm], undefined);
  assert.equal(posts, 2);
});

test("a new Slack reply does not discard a different unsent draft", (t) => {
  const { ask, store } = fixture(t);
  store.setDraft(id, "still writing");
  store.receiveMessage({ channel: dm, ts: String(Number(ask.latestTs) + 10), user: "U_SELF", text: "sent elsewhere" });
  assert.equal(ask.draft, "still writing");
  assert.equal(ask.status, "open");
});

test("DM replies update both Channels and Needs you once, whichever surface sent them", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { state, store, sync, ask } = fixture(t, {
    postReply: async () => ({ outcome: "confirmed", ts: "1800000003.000001" }),
  });
  store.setChannelComposer(dm, { text: "reply from Channels" });
  await sync.submitChannelDraft(dm);
  assert.equal(ask.status, "done");
  store.receiveMessage({ channel: dm, user: "U_SELF", text: "reply from Channels", ts: "1800000003.000001" });
  assert.equal(ask.messages.filter(m => m.text === "reply from Channels").length, 1);
  store.receiveMessage({ channel: dm, user: "U_JORDAN", text: "one more thing", ts: "1800000004.000001" });
  assert.equal(ask.status, "open");
  store.setDraft(id, "reply from Needs you");
  store.openReview(id);
  store.beginSend(id, async () => ({ outcome: "confirmed", ts: "1800000005.000001" }));
  t.mock.timers.tick(5000);
  await tick();
  assert.equal(state.channelHistory[dm].filter(m => m.text === "reply from Needs you").length, 1);
});

test("finishing a background send leaves the thread being edited selected", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { store, state } = fixture(t);
  store.selectAsk(id);
  store.setDraft(id, "sending");
  store.openReview(id);
  store.beginSend(id, async () => ({ outcome: "confirmed", ts: "1800000005.001000" }));
  const other = state.askOrder.find(key => key.startsWith("C_ENG:"));
  store.selectAsk(other);
  store.setDraft(other, "still writing here");
  t.mock.timers.tick(5000);
  await tick();
  t.mock.timers.tick(2000);
  assert.equal(state.selectedAskId, other);
  assert.equal(state.asks[other].draft, "still writing here");
});

test("a held reply appears once, follows Slack edits, and releases Review when deleted", (t) => {
  const { store, ask } = fixture(t);
  store.setDraft(id, "typing");
  store.openReview(id);
  const message = { channel: dm, ts: "1800000001.000005", text: "wait", user: "U_JORDAN" };
  store.receiveMessage(message);
  store.ingestThreadMessages(id, [message]);
  assert.equal(ask.messages.some(m => m.ts === message.ts), false);
  assert.equal(ask.pendingReplies.length, 1);
  store.receiveMessage({ channel: dm, subtype: "message_changed", message: { ...message, text: "wait until tomorrow", edited: true } });
  assert.equal(ask.pendingReplies[0].text, "wait until tomorrow");
  assert.equal(store.canSendNow(id).ok, false);
  store.receiveMessage({ channel: dm, subtype: "message_deleted", deleted_ts: message.ts });
  assert.equal(ask.pendingReplies.length, 0);
  assert.equal(store.canSendNow(id).ok, true);
  assert.equal(ask.sendState.text, "typing");
});

const waitMessage = { channel: dm, ts: "1800000001.000005", user: "U_JORDAN", text: "Please hold off" };

test("a reply during Undo or found at dispatch returns to Review without posting", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const posts = [];
  const { store, sync, ask } = fixture(t, {
    getHistory: async () => [{ ...waitMessage, ts: "1800000002.000001" }],
    postReply: async (_, req) => { posts.push(req); return { outcome: "confirmed", ts: "1800000003" }; },
  });
  store.setDraft(id, "Approved");
  store.openReview(id);
  sync.sendAskReply(id);
  store.receiveMessage(waitMessage);
  t.mock.timers.tick(5000);
  await tick();
  assert.equal(posts.length, 0);
  assert.equal(ask.sendState.reviewPaused, true);
  store.acknowledgePendingAndUnpauseReview(id);
  assert.equal(sync.sendAskReply(id).ok, true);
  t.mock.timers.tick(5000);
  await tick();
  assert.equal(posts.length, 0);
  assert.equal(ask.sendState.text, "Approved");
  assert.equal(ask.sendState.reviewPaused, true);
  store.acknowledgePendingAndUnpauseReview(id);
  sync.sendAskReply(id);
  t.mock.timers.tick(5000);
  await tick();
  assert.equal(posts.length, 1);
});

test("manual Polish loses authority when a newer reply arrives", async (t) => {
  const result = Promise.withResolvers();
  const { store, sync, ask } = fixture(t, {}, {
    resolveAgent: () => ({ name: "Writer" }),
    requestDraft: () => result.promise,
  });
  store.setDraft(id, "ok to ship");
  sync.startDraftJob(id, { mode: "polish" });
  await tick();
  store.receiveMessage(waitMessage);
  result.resolve({ text: "Approved" });
  await tick();
  assert.equal(ask.privateDraft, null);
  assert.equal(ask.draft, "ok to ship");
});

test("research and Writer wait for the same thread, including its last page", async (t) => {
  const page2 = Promise.withResolvers();
  const inputs = [];
  const { state, sync } = fixture(t, {
    getReplies: async (_, channel, ts, { all }) =>
      all ? page2.promise : [{ ts, user: "U_MAYA", text: "Ready?" }],
  }, {
    resolveAgent: key => ({ name: key, pubkey: key }),
    requestDraft: async ({ ask }) => { inputs.push(ask.messages.at(-1).text); return { text: "Wait" }; },
    requestResearch: async ({ ask }) => { inputs.push(ask.messages.at(-1).text); return { text: "Checking" }; },
  });
  state.autoDraftReplies = false;
  const key = state.askOrder.find(k => k.startsWith("C_ENG:"));
  const first = sync.hydrateAskThread(key);
  sync.startResearchJob(key, { brief: "Check QA", preferredAgentPubkey: "analyst" });
  sync.startDraftJob(key, { preferredAgentPubkey: "writer" });
  await tick();
  assert.deepEqual(inputs, []);
  page2.resolve([{ ...waitMessage, channel: "C_ENG", thread_ts: state.asks[key].threadTs }]);
  await first;
  await tick();
  assert.deepEqual(inputs, ["Please hold off", "Please hold off"]);
});

test("a slow channel read cannot drop a newer event or wait for pins or names", async (t) => {
  const history = Promise.withResolvers();
  const pins = Promise.withResolvers();
  const { store, sync, state } = fixture(t, {
    getHistory: () => history.promise, listPins: () => pins.promise,
    getUserInfo: () => pins.promise,
  });
  delete state.channelHistory[dm];
  const load = sync.loadChannelHistory(dm);
  store.receiveMessage(waitMessage);
  history.resolve([{ ts: "1800000000.100000", user: "U12345678", text: "Ready?" }]);
  await tick();
  assert.deepEqual(state.channelHistory[dm]?.map(m => m.text), ["Ready?", "Please hold off"]);
  pins.resolve([]);
  await load;
});

test("an incomplete thread check leaves the draft in Review for retry", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let posts = 0;
  const { store, sync, state } = fixture(t, {
    getReplies: async () => { throw new Error("Incomplete read"); },
    postReply: async () => { posts++; },
  });
  const key = state.askOrder.find(k => k.startsWith("C_ENG:"));
  store.setDraft(key, "Ready");
  store.openReview(key);
  sync.sendAskReply(key);
  t.mock.timers.tick(5000);
  await tick();
  assert.equal(posts, 0);
  assert.equal(state.asks[key].sendState.phase, "review");
  assert.equal(state.asks[key].sendState.text, "Ready");
  assert.equal(store.canSendNow(key).ok, true);
});

test("opening a Done DM cannot swallow the new reply before the socket sees it", async (t) => {
  const { ask, store, sync } = fixture(t, { getHistory: async () => [waitMessage] });
  store.moveAskToDone(id);
  await sync.hydrateAskThread(id);
  store.receiveMessage(waitMessage);
  assert.equal(ask.status, "open");
  assert.equal(ask.messages.filter(m => m.ts === waitMessage.ts).length, 1);
});

test("retry keeps the clarification and only drafts the corrected findings", async (t) => {
  const oldDraft = Promise.withResolvers();
  const questions = [];
  const { ask, sync } = fixture(t, {}, {
    resolveAgent: () => ({ name: "Analyst", pubkey: "a" }),
    resolveWriterAgent: () => ({ name: "Writer", pubkey: "w" }),
    requestDraft: ({ researchNotes: [note] }) => note.text === "51.8%" ? oldDraft.promise : { text: note.text },
    requestResearch: ({ followUpAnswer }) => {
      questions.push(followUpAnswer);
      if (questions.length === 1) return { text: "51.8%" };
      if (questions.length === 2) return { question: "Which dates?" };
      if (questions.length === 3) throw new Error("Offline");
      return { text: "49.4%" };
    },
  });
  const brief = "Completion?";
  const existingNoteId = sync.startResearchJob(id, { brief });
  await tick();
  for (const followUpAnswer of ["Android?", "November"]) {
    sync.startResearchJob(id, { brief, existingNoteId, followUpAnswer });
    await tick();
  }
  sync.retryResearchJob(id, existingNoteId);
  await tick();
  oldDraft.resolve({ text: "51.8%" });
  await tick();
  assert.equal(ask.privateDraft.text, "49.4%");
  assert.equal(questions[3], questions[2]);
  assert.match(questions[3], /Android.*November/s);
});

test("separate private suggestion survives typing, stamps latestTs, and still blocks on a new message", async (t) => {
  const pending1 = Promise.withResolvers();
  const pending2 = Promise.withResolvers();
  let n = 0;
  const { ask, store, sync } = fixture(t, {}, {
    resolveAgent: () => ({ name: "Writer", pubkey: "w" }),
    requestDraft: () => (++n === 1 ? pending1.promise : pending2.promise),
  });
  const tsBefore = ask.latestTs;
  sync.startDraftJob(id, { mode: "draft", separate: true });
  await tick();
  store.setDraft(id, "still typing my own words");
  pending1.resolve({ text: "yes, up to 51.8%" });
  await tick();
  assert.equal(ask.draft, "still typing my own words");
  assert.equal(ask.privateDraft.text, "yes, up to 51.8%");
  assert.equal(ask.privateDraft.latestTs, tsBefore);

  // Removing or excluding a research note marks the suggestion stale and notifies list subscribers.
  let listTicks = 0;
  const off = store.subscribeTopic("list", () => { listTicks++; });
  store.upsertResearchNote(id, { id: "note-1", status: "done", text: "51.8%" });
  store.setPrivateDraft(id, { text: "yes, up to 51.8%" });
  listTicks = 0;
  store.toggleResearchNoteIncluded(id, "note-1");
  assert.equal(ask.findingsUpdatedAfterDraft, true);
  assert.ok(listTicks > 0);
  store.setPrivateDraft(id, { text: "yes, up to 51.8%" });
  store.removeResearchNote(id, "note-1");
  assert.equal(ask.findingsUpdatedAfterDraft, true);
  off();

  // Even a separate suggestion fails closed if a newer Slack message arrives mid-flight.
  sync.startDraftJob(id, { mode: "draft", separate: true });
  await tick();
  store.receiveMessage(waitMessage);
  pending2.resolve({ text: "stale reply" });
  await tick();
  assert.equal(ask.privateDraft.text, "yes, up to 51.8%");
  assert.equal(ask.draftJob.status, "error");
});
