import test from "node:test";
import assert from "node:assert/strict";
import { buildDemoState, createSlackStore, createInitialState, describeWritingStyle, plainPunctuation, verifyDraftFigures } from "../src/engine.js";
import { createSyncController } from "../src/sync.js";
import { createSlackClient } from "../src/slack-api.js";

const settle = async () => { for (let i = 0; i < 10; i++) await new Promise(setImmediate); };
const ago = (sec) => `${Math.floor(Date.now() / 1000) - sec}.000100`;

function fixture(t, slack, { state = {}, ctx = {}, savedCreds = { userToken: "xoxp-test" } } = {}) {
  const initialState = Object.assign(createInitialState(), {
    mode: "live",
    workspace: { userId: "U1", teamId: "T1" },
    connectionState: "live",
    channels: { D1: { id: "D1", isIm: true, name: "Pat" } },
    users: { U2: { name: "Pat" } },
    lastSyncedAt: Date.now(),
  }, state);
  const store = createSlackStore({ initialState });
  const storage = { getItem: (key) => (key.includes("creds") && savedCreds ? JSON.stringify(savedCreds) : null), setItem() {}, removeItem() {} };
  const sync = createSyncController({ ctx, store, slack, storage, agentBridge: null });
  t.after(() => { sync.dispose(); store.dispose(); });
  return { store, sync };
}

const identity = {
  authTest: async () => ({ teamId: "T1", userId: "U1", userName: "alex", scopes: [] }),
  openSocketUrl: async () => "wss://example.invalid",
  listConversations: async () => [{ id: "D1", is_im: true, user: "U2" }],
  listUsergroups: async () => [],
  getUserInfo: async (_, id) => ({ id, name: "Pat" }),
  getHistory: async () => [],
};

test("an old socket closing late cannot drop its replacement, and acks go to the socket that delivered", async () => {
  const sockets = [];
  class FakeWS {
    constructor() { this.readyState = 1; this.sent = []; sockets.push(this); }
    send(data) { this.sent.push(JSON.parse(data).envelope_id); }
    close() { this.readyState = 2; }
  }
  const request = async () => ({ status: 200, body: JSON.stringify({ ok: true, url: "wss://example.invalid" }) });
  const events = [];
  const statuses = [];
  const client = createSlackClient({ request }, { WebSocketCtor: FakeWS });
  const socket = client.createSocket({ appToken: "xapp-test", onEvent: (e) => events.push(e.ts), onStatus: (s) => statuses.push(s) });
  const frame = (ws, data) => ws.onmessage({ data: JSON.stringify(data) });
  const message = (id) => ({ envelope_id: id, type: "events_api", payload: { event: { type: "message", ts: id } } });
  await settle();
  frame(sockets[0], { type: "hello" });

  socket.reconnectNow();
  await settle();
  frame(sockets[1], { type: "hello" });
  sockets[0].onclose();
  frame(sockets[1], message("after"));
  await settle();

  assert.equal(sockets.length, 2);
  assert.equal(statuses.at(-1), "live");
  assert.deepEqual(sockets[1].sent, ["after"]);
  assert.deepEqual(events, ["after"]);
  socket.stop();
});

test("starting Buzz offline connects once Slack is reachable", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let online = false;
  const creds = [...new TextEncoder().encode(JSON.stringify({ userToken: "xoxp-test" }))].map((b) => b.toString(16).padStart(2, "0")).join("");
  const { store, sync } = fixture(
    t,
    { ...identity, authTest: async () => { if (!online) throw Error("offline"); return identity.authTest(); } },
    { state: { mode: "setup", workspace: null }, savedCreds: null, ctx: { host: { runCommand: async () => creds } } },
  );
  await sync.start();
  assert.equal(store.getState().mode, "setup");
  online = true;
  t.mock.timers.tick(3000);
  await settle();
  assert.equal(store.getState().mode, "live");
});

test("a refresh requested during a sync still runs", async (t) => {
  const firstFetch = Promise.withResolvers();
  let fetches = 0;
  const { store, sync } = fixture(t, {
    getHistory: async () => (++fetches === 1 ? firstFetch.promise : [{ ts: ago(5), user: "U2", text: "New one" }]),
  });
  const running = sync.catchUp();
  await settle();
  void sync.catchUp();
  firstFetch.resolve([]);
  await running;
  assert.equal(store.getOpenAsks().length, 1);
});

test("a rate-limited chat is retried in the same sync", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let calls = 0;
  const { store, sync } = fixture(t, {
    getHistory: async () => {
      if (++calls === 1) throw Object.assign(Error("slow down"), { code: "ratelimited", retryAfterSec: 7 });
      return [{ ts: ago(5), user: "U2", text: "Still here?" }];
    },
  });
  const running = sync.catchUp();
  await settle();
  t.mock.timers.tick(7000);
  await settle();
  t.mock.timers.tick(7000);
  await running;
  assert.equal(store.getOpenAsks().length, 1);
});

test("a sync reads every page, and an incomplete read is an error", async () => {
  const read = (lastPage) =>
    createSlackClient({
      request: async ({ url }) => ({
        status: 200,
        body: JSON.stringify(new URL(url).searchParams.get("cursor") ? lastPage : { ok: true, messages: [{ ts: "2" }], has_more: true, response_metadata: { next_cursor: "p2" } }),
      }),
    }).getHistory("xoxp-test", "D1", { all: true });
  assert.deepEqual((await read({ ok: true, messages: [{ ts: "1" }] })).map((m) => m.ts), ["2", "1"]);
  await assert.rejects(read({ ok: true }), { code: "incomplete_read" });
  await assert.rejects(read({ ok: true, messages: [], response_metadata: { next_cursor: "p2" } }), { code: "incomplete_read" });
  await assert.rejects(read({ ok: true, messages: [], has_more: true }), { code: "incomplete_read" });
});

test("a reply in an old DM thread is found", async (t) => {
  const rootTs = ago(90000);
  const replyTs = ago(20);
  const { store, sync } = fixture(t, {
    getHistory: async () => [],
    getReplies: async (_, _ch, ts) => (ts === rootTs ? [{ ts: rootTs, user: "U1", text: "Plan" }, { ts: replyTs, user: "U2", text: "Agreed?" }] : []),
    searchMessages: async (_, { query }) => ({
      matches: query === "to:me" ? [{ ts: replyTs, channelId: "D1", isIm: true, user: "U2", permalink: `https://example.slack.com/archives/D1/p${replyTs.replace(".", "")}?thread_ts=${rootTs}` }] : [],
    }),
  });
  await sync.catchUp();
  assert.ok(store.getState().seenMessageTs[`D1:${replyTs}`]);
});

test("live messages don't wait for a slow name lookup, and a silent socket is replaced", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 1_800_000_000_000 });
  let live;
  let restarts = 0;
  let history = [];
  const { store, sync } = fixture(t, {
    ...identity,
    getUserInfo: async (_, id) => (id === "U9" ? new Promise(() => {}) : { id, name: "Pat" }),
    getHistory: async () => history,
    createSocket: (options) => { live = options; return { stop() {}, reconnectNow: () => { restarts += 1; } }; },
  });
  await sync.connectSlack({ userToken: "xoxp-test", appToken: "xapp-test" });
  await settle();
  live.onStatus("live", "");

  live.onEvent({ type: "message", channel: "D1", channel_type: "im", user: "U9", ts: ago(0), text: "Hi" }, { team_id: "T1" });
  await settle();
  t.mock.timers.tick(1500);
  await settle();
  assert.equal(store.getOpenAsks().length, 1);
  assert.equal(restarts, 0);

  t.mock.timers.tick(20000);
  history = [{ ts: ago(5), user: "U2", text: "Did you see this?" }];
  t.mock.timers.tick(43500);
  await settle();
  t.mock.timers.tick(1500);
  await settle();
  assert.equal(restarts, 1);
});

test("the active Needs you conversation is checked even when outside this sweep", async (t) => {
  const root = ago(100);
  const checked = [];
  const { store, sync } = fixture(t, {
    getHistory: async (_, id) => { checked.push(id); return []; },
    getReplies: async (_, id, ts) => { checked.push(id + ":" + ts); return []; },
  });
  for (let i = 0; i < 40; i++) {
    store.recordParticipation("C" + i, root);
    store.upsertChannels([{ id: "D" + i, isIm: true, name: "DM " + i }]);
  }
  for (const channel of ["C99", "D39"]) {
    const { askId } = store.receiveMessage({ channel, ts: root, user: "U2", text: "<@U1> Ready?" });
    store.selectAsk(askId, { openDetail: true });
    await sync.catchUp();
    assert.ok(checked.includes(channel === "D39" ? channel : askId), "Skipped " + askId);
    checked.length = 0;
  }
});

test("drafts lose AI punctuation but keep links, ranges and line breaks", () => {
  assert.equal(plainPunctuation("Yep — it’s “done”\nsee https://a.co/x-y"), "Yep, it's \"done\"\nsee https://a.co/x-y");
  assert.equal(plainPunctuation("takes 2–3 days"), "takes 2-3 days");
});

test("the writing style describes habits without quoting any message", () => {
  const messages = ["yes works", "can you check the secretproject one ?", "ok thanks", "lets do tomorrow", "merged it", "looks good to me", "not yet", "on it"];
  const style = describeWritingStyle(messages);
  assert.match(style, /about 2 words/);
  assert.match(style, /usually start in lowercase/);
  assert.match(style, /rarely end with a full stop/);
  assert.doesNotMatch(style, /secretproject/);
  assert.equal(describeWritingStyle(messages.slice(0, 3)), "");
});

for (const how of ["follow-up", "refresh"]) {
  test(`a text-only ${how} answer replaces the old figures`, async (t) => {
    const askId = "D_JORDAN:dm";
    const answers = [
      { findings: [{ label: "Completion", value: "51.8%" }], range: "Last 14 days", asOf: "Dec 21" },
      { text: "Completion was 49.4%.", findings: [], asOf: "Dec 22" },
    ];
    const store = createSlackStore({ initialState: buildDemoState() });
    const agentBridge = { resolveAgent: () => ({ name: "Analyst", pubkey: "a" }), requestResearch: async () => answers.shift() };
    const sync = createSyncController({ ctx: {}, store, slack: {}, storage: {}, agentBridge });
    t.after(() => { sync.dispose(); store.dispose(); });

    const noteId = sync.startResearchJob(askId, { brief: "Completion?" });
    await settle();
    if (how === "refresh") sync.retryResearchJob(askId, noteId);
    else sync.startResearchJob(askId, { brief: "Completion?", existingNoteId: noteId, followUpAnswer: "Is that right?" });
    await settle();

    const note = store.getState().asks[askId].researchNotes.find((n) => n.id === noteId);
    assert.equal(note.range, "");
    assert.equal(verifyDraftFigures("Completion was 51.8%", [note]).matched, 0);
    assert.equal(verifyDraftFigures("Completion was 49.4%", [note]).matched, 1);
  });
}

test("slack_sync_status records the latest sync error code only, without chat names or IDs", async (t) => {
  const errors = [
    Object.assign(new Error("C_SECRET #private failed"), { code: "not_in_channel" }),
    Object.assign(new Error("bad response"), { code: "failed on #private C_SECRET" }),
  ];
  const { sync } = fixture(t, { getHistory: async () => { throw errors.shift(); } });
  assert.equal(sync.getSyncStatus().lastSyncError, null);
  await sync.catchUp();
  assert.equal(sync.getSyncStatus().lastSyncError, "not_in_channel");
  assert.equal(sync.getSyncStatus().syncErrors, 1);

  await sync.catchUp();
  assert.equal(sync.getSyncStatus().lastSyncError, "unknown");
  assert.equal(sync.getSyncStatus().syncErrors, 2);
});

test("channel_not_found skips the chat in later syncs without deleting saved state, and resumes if listConversations returns it", async (t) => {
  let historyCalls = 0;
  let replyCalls = 0;
  let returnedByList = [];
  const { store, sync } = fixture(
    t,
    {
      listConversations: async () => returnedByList,
      getHistory: async () => {
        historyCalls += 1;
        if (historyCalls === 1) throw Object.assign(new Error("gone"), { code: "channel_not_found" });
        return [];
      },
      getReplies: async () => {
        replyCalls += 1;
        return [];
      },
    },
    { state: { participatedThreads: ["D1:1700000001.000100"] } },
  );

  await sync.catchUp();
  assert.equal(historyCalls, 1);
  assert.equal(sync.getSyncStatus().lastSyncError, "channel_not_found");
  assert.ok(store.getState().channels.D1, "saved channel state stays intact");

  // Second sync skips both conversation history and threads in D1.
  await sync.catchUp();
  assert.equal(historyCalls, 1);
  assert.equal(replyCalls, 1);

  // If listConversations returns D1 again, it syncs normally.
  returnedByList = [{ id: "D1", isIm: true, name: "Pat" }];
  await sync.catchUp();
  assert.equal(historyCalls, 2);
  assert.equal(replyCalls, 2);
});
