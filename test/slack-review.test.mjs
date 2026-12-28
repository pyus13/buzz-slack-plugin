// Put this file in buzz-slack/test/ and run node --test test/slack-review.test.mjs on Node 24.
// Offline. Expectations describe intended behavior. No Slack or Buzz connection is made.
import test from "node:test";
import assert from "node:assert/strict";
import { createSlackStore, createInitialState } from "../src/engine.js";
import {
  createSyncController,
  serializeState,
  hydratePersistedState,
} from "../src/sync.js";
import { createSlackClient } from "../src/slack-api.js";
import { createAgentBridge } from "../src/agent-bridge.js";
const tick = () => new Promise(setImmediate);
const root = "1710000000.000001";
const reply = "1710000001.000001";
function fixture(t, slack = {}, opts = {}) {
  const st = Object.assign(createInitialState(), {
    mode: "live",
    workspace: { userId: "U1", teamId: "T1", displayName: "Alex" },
    connectionState: "live",
    channels: { D1: { id: "D1", isIm: true, name: "Pat" } },
    users: { U2: { name: "Pat" } },
  });
  const store = createSlackStore({ initialState: st, ...opts });
  const storage = {
    getItem: (key) =>
      key.includes("creds") ? JSON.stringify({ userToken: "synthetic" }) : null,
  };
  const sync = createSyncController({
    ctx: {},
    store,
    slack,
    storage,
    agentBridge: { checkUntaggedAsk: async () => null },
  });
  t.after(() => {
    sync.dispose();
    store.dispose();
  });
  const message = {
    channel: "D1",
    user: "U2",
    ts: root,
    text: "Are you free?",
  };
  const { askId: id } = store.receiveMessage(message, { isLive: false });
  store.setDraft(id, "OK");
  store.openReview(id);
  return { store, sync, st, id, message, ask: st.asks[id] };
}
test("the real send path satisfies the Buzz desktop requestOnce contract", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let sent = 0,
    seen;
  const client = createSlackClient({
    request(req) {
      if (req.method !== "GET" || !req.url.includes("conversations.history")) throw Error("No unprotected fallback");
      return { status: 200, body: JSON.stringify({ ok: true, messages: [] }) };
    },
    requestOnce(req, { callId, isEligible }) {
      seen = callId;
      if (
        req.method !== "POST" ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(
          callId,
        )
      )
        throw Error(
          "Protected requests require POST and a canonical UUID callId",
        );
      if (!isEligible()) throw Error("ineligible");
      sent++;
      return { status: 200, body: JSON.stringify({ ok: true, ts: reply }) };
    },
  });
  const { sync, id, ask } = fixture(t, client);
  sync.sendAskReply(id);
  t.mock.timers.tick(5000);
  await tick();
  assert.equal(
    sent,
    1,
    seen + " → " + ask.sendState?.phase + " " + ask.sendState?.error,
  );
});
test("second Send gets a fresh ID and the first toast cannot undo it", (t) => {
  const { store, id } = fixture(t);
  const first = store.beginSend(id, () => {});
  store.undoSend(id, first.attemptId);
  const second = store.beginSend(id, () => {});
  assert.equal(
    store.undoSend(id, first.attemptId),
    false,
    "stale Undo cancelled the second send",
  );
  assert.notEqual(first.attemptId, second.attemptId);
});
test("Done then reopen cannot clear an unconfirmed attempt", (t) => {
  const { store, id, ask } = fixture(t);
  ask.sendState.phase = "unconfirmed";
  store.moveAskToDone(id);
  store.undoDoneOrSnooze(id);
  assert.equal(ask.sendState?.phase, "unconfirmed");
});
test("posting at restart requires Check Slack", (t) => {
  const { st, id, ask } = fixture(t);
  ask.sendState.phase = "posting";
  const restored = hydratePersistedState(serializeState(st));
  assert.equal(restored.asks[id].sendState?.phase, "unconfirmed");
});
test("pending reply during Undo still pauses restored review", (t) => {
  const { st, store, id, message } = fixture(t);
  store.beginSend(id, () => {});
  store.receiveMessage({
    ...message,
    ts: reply,
    text: "Wait, change of plan!",
  });
  const restored = hydratePersistedState(serializeState(st));
  assert.equal(restored.asks[id].pendingReplies.length, 1);
  assert.equal(restored.asks[id].sendState.reviewPaused, true);
});
test("incomplete history cannot establish non-delivery", async (t) => {
  const slack = createSlackClient({
    request: async (req) => {
      const next = new URL(req.url).searchParams.get("cursor");
      if (next) throw Error("second page unavailable");
      return {
        status: 200,
        body: JSON.stringify({
          ok: true,
          messages: [],
          has_more: true,
          response_metadata: { next_cursor: "next" },
        }),
      };
    },
  });
  const { sync, id, ask } = fixture(t, slack);
  ask.sendState.phase = "unconfirmed";
  await sync.checkUnconfirmedAsk(id);
  assert.equal(ask.sendState.phase, "unconfirmed", ask.sendState.error);
});
test("check does not confirm from same text sent before this attempt", async (t) => {
  const slack = createSlackClient({
    request: async () => ({
      status: 200,
      body: JSON.stringify({
        ok: true,
        messages: [{ ts: root, user: "U1", text: "OK" }],
      }),
    }),
  });
  const { sync, id, ask } = fixture(t, slack);
  Object.assign(ask.sendState, {
    phase: "unconfirmed",
    startedAt: (Number(root) + 6) * 1000,
  });
  const result = await sync.checkUnconfirmedAsk(id);
  assert.equal(result.found, false);
});
test("explicit permalink chooses the DM thread over top-level DM", async (t) => {
  const { st, sync, store, message } = fixture(t);
  const thread = store.receiveMessage({
    ...message,
    ts: reply,
    thread_ts: root,
    text: "In thread",
  });
  assert.ok(
    await sync.openSlackUrlInCompanion(
      "https://example.slack.com/archives/D1/p1710000001000001?thread_ts=" +
        root,
    ),
  );
  assert.equal(st.selectedAskId, thread.askId);
});
test("history for A arriving after disconnect never enters B", async (t) => {
  const delayed = Promise.withResolvers();
  const { store, sync, message } = fixture(t, {
    getHistory: (_, id) =>
      id === "D1" ? delayed.promise : Promise.resolve([]),
    authTest: async () => ({
      teamId: "TB",
      userId: "UB",
      userName: "Alex",
      scopes: [],
    }),
    listConversations: async () => [{ id: "DB", is_im: true, user: "U2" }],
    listUsergroups: async () => [],
    getUserInfo: async (_, id) => ({ id, name: "Person" }),
  });
  const pending = sync.catchUp();
  sync.disconnectSlack();
  await sync.connectSlack({ userToken: "xoxp-fakeB" });
  assert.equal(store.getState().workspace.teamId, "TB");
  delayed.resolve([
    { ...message, text: "Old account only: <@U1> <@UB>", ts: reply },
  ]);
  await pending;
  assert.equal(store.getOpenAsks().length, 0);
});
test("repeated polling covers every DM, including number 16", async (t) => {
  const visited = new Set();
  const { st, sync } = fixture(t, {
    getHistory: async (_, id) => {
      visited.add(id);
      return [];
    },
  });
  for (let i = 2; i <= 16; i++)
    st.channels["D" + i] = { id: "D" + i, isIm: true };
  await sync.catchUp({ initial: true });
  await sync.catchUp();
  await sync.catchUp();
  assert.equal(visited.size, 16);
});
test("a failed history request keeps a gap for backfill", async (t) => {
  const from = [];
  const { sync } = fixture(t, {
    getHistory: async (_, ch, { oldest }) => {
      from.push(+oldest);
      if (from.length === 1) throw Error("offline");
      return [];
    },
  });
  await sync.catchUp({ initial: true });
  await sync.catchUp();
  assert.ok(
    from[1] <= from[0],
    "skipped " + (from[1] - from[0]) + " seconds of history",
  );
});
test("a reply observed on hydrate during review cannot silently enable Send", async (t) => {
  const { store, sync } = fixture(t, {
    getReplies: async () => [
      { ts: root, text: "<@U1> OK?", user: "U2" },
      { ts: reply, thread_ts: root, user: "U2", text: "Wait!" },
    ],
  });
  const { askId } = store.receiveMessage({
    channel: "C1",
    ts: root,
    text: "<@U1> OK?",
    user: "U2",
  });
  store.setDraft(askId, "Yes");
  store.openReview(askId);
  await sync.hydrateAskThread(askId);
  assert.equal(store.canSendNow(askId).ok, false);
});
test("a previously seen non-ask can still open via its own permalink", async (t) => {
  const other = { user: "U2", ts: root, text: "General info", channel: "C1" };
  const { store, sync } = fixture(t, { getReplies: async () => [other] });
  store.receiveMessage(other);
  assert.ok(
    await sync.openSlackUrlInCompanion(
      "https://example.slack.com/archives/C1/p1710000000000001",
    ),
  );
});
test("a saved draft survives 120 newer asks", (t) => {
  const { store, st, id } = fixture(t);
  store.toggleSaved(id);
  for (let i = 0; i < 120; i++)
    store.receiveMessage({
      channel: "C1",
      user: "U2",
      ts: String(1710000002 + i),
      text: "<@U1> question",
    });
  assert.equal(hydratePersistedState(serializeState(st)).asks[id]?.draft, "OK");
});
test("an old unseen message cannot reopen a newer Done DM", (t) => {
  const { store, id, message, ask } = fixture(t);
  store.returnToEdit(id);
  store.moveAskToDone(id);
  store.receiveMessage({
    ...message,
    ts: "1709999900.000001",
    text: "earlier",
  });
  assert.equal(ask.status, "done");
});
test("no unrelated agent progress message becomes a private draft", async (t) => {
  let receive;
  const session = {
    channels: {
      list: () => ({
        channels: [{ id: "dm1", channelType: "dm", members: ["me", "writer"] }],
      }),
    },
    messages: { send() {} },
    subscribeIncoming: (f) => {
      receive = f;
      return () => {};
    },
  };
  const bridge = createAgentBridge({
    agents: {
      snapshot: () => ({ agents: [{ pubkey: "writer", name: "Writer" }] }),
    },
    relay: { snapshot: () => ({ session, status: "ready", viewer: "me" }) },
  });
  const stop = bridge.attachRelayFallback();
  t.after(() => {
    stop();
    bridge.dispose();
  });
  const { st, ask } = fixture(t);
  const ac = new AbortController();
  let draft;
  const p = bridge.requestDraft({ ask, state: st, signal: ac.signal }).then(
    (d) => (draft = d.text),
    () => {},
  );
  await tick();
  receive([
    { channelId: "dm1", authorId: "writer", content: "Working on this now." },
  ]);
  await tick();
  ac.abort();
  await p;
  assert.equal(draft, undefined);
});
test("foreign workspace socket messages never enter the active inbox", async (t) => {
  let socket;
  const { store, sync } = fixture(t, {
    authTest: async () => ({
      teamId: "TB",
      userId: "UB",
      userName: "Alex",
      scopes: [],
    }),
    openSocketUrl: async () => "wss://example.invalid",
    createSocket: (options) => {
      socket = options;
      return { stop() {} };
    },
    listConversations: async () => [],
    listUsergroups: async () => [],
    getUserInfo: async (_, id) => ({ id, name: "Person" }),
  });
  await sync.connectSlack({ userToken: "xoxp-fakeB", appToken: "xapp-fake" });
  const event = {
    type: "message",
    channel: "COLD",
    user: "U3",
    ts: reply,
    text: "<@UB> team A data",
  };
  socket.onEvent(event, {
    event,
    team_id: "TA",
    authorizations: [{ team_id: "TA", user_id: "UA" }],
  });
  await tick();
  assert.equal(store.getOpenAsks().length, 0);
});
test("an unlisted incoming direct message is recognized before the next sign in", async (t) => {
  let socket;
  const { store, sync } = fixture(t, {
    authTest: async () => ({
      teamId: "TB",
      userId: "UB",
      userName: "Alex",
      scopes: [],
    }),
    openSocketUrl: async () => "wss://example.invalid",
    createSocket: (options) => {
      socket = options;
      return { stop() {} };
    },
    listConversations: async () => [],
    listUsergroups: async () => [],
    getUserInfo: async (_, id) => ({ id, name: "Person" }),
  });
  await sync.connectSlack({ userToken: "xoxp-fakeB", appToken: "xapp-fake" });
  const event = {
    type: "message",
    channel: "DNEW",
    channel_type: "im",
    user: "U3",
    ts: reply,
    text: "Are you free?",
  };
  socket.onEvent(event, {
    event,
    team_id: "TB",
    authorizations: [{ team_id: "TB", user_id: "UB" }],
  });
  await tick();
  assert.equal(store.getOpenAsks().length, 1);
});
test("Check Slack after restart cannot be stuck waiting for a defunct request", (t) => {
  const { st, id, ask } = fixture(t);
  Object.assign(ask.sendState, {
    phase: "unconfirmed",
    checkStatus: "checking",
  });
  const ss = hydratePersistedState(serializeState(st)).asks[id].sendState;
  assert.equal(ss.phase, "unconfirmed");
  assert.notEqual(ss.checkStatus, "checking");
});
test("no invisible post after disconnecting during Undo", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { store, id } = fixture(t);
  let dispatches = 0;
  store.beginSend(id, async () => {
    dispatches++;
    return { outcome: "unconfirmed" };
  });
  store.setConnection("disconnected", "Lost connection");
  t.mock.timers.tick(5000);
  await tick();
  assert.equal(dispatches, 0);
});
test("matching an old message on hydrate cannot cause a false pause on replay", async (t) => {
  const { store, sync } = fixture(t, {
    getReplies: async () => [
      { ts: root, text: "<@U1> OK?", user: "U2" },
      { ts: reply, thread_ts: root, user: "U2", text: "More context" },
    ],
  });
  const { askId } = store.receiveMessage({
    channel: "C1",
    ts: root,
    text: "<@U1> OK?",
    user: "U2",
  });
  await sync.hydrateAskThread(askId);
  store.setDraft(askId, "Yes");
  store.openReview(askId);
  store.receiveMessage({
    channel: "C1",
    ts: reply,
    thread_ts: root,
    user: "U2",
    text: "More context",
  });
  assert.equal(store.canSendNow(askId).ok, true);
});
