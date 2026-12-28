// Buzz Desktop plugin entrypoint for Slack in Buzz.
// Exports `inject` and `apply(ctx)` with zero top-level side effects.

import { createSlackClient, isSlackCompanionUrl } from "./slack-api.js";
import { createSlackStore, formatSlackPlainText } from "./engine.js";
import { createAgentBridge } from "./agent-bridge.js";
import { createSyncController } from "./sync.js";
import { SLACK_STYLES } from "./styles.js";
import { SLACK_MARK_DATA_URI } from "./icons.js";
import { PANEL_TARGET, createSlackUi } from "./ui.js";

export const inject = [
  "react",
  "host",
  "pages",
  "panels",
  "settingsCards",
  "navigation",
  "agents",
  "relay",
  "decisions",
  "notifications",
  "shortcuts",
];

export function apply(ctx) {
  const pluginId = ctx.pluginOwner?.id || "local.slack";
  const slack = createSlackClient(ctx.host);
  const agentBridge = createAgentBridge(ctx);

  let uiApi = null;
  let notifier = null;
  let sync = null;

  try {
    notifier = ctx.notifications?.register?.({
      id: "slack-asks",
      label: "Slack asks",
    });
  } catch {
    notifier = null;
  }

  const store = createSlackStore({
    onToast: (opts) => uiApi?.showToast?.(opts),
    onNotify: (ask, title, body) => {
      try {
        notifier?.submit?.({
          sourceKey: `slack:${ask.id}:${ask.latestTs}`,
          target: { version: 1, kind: "page", pluginId, pageId: "inbox", route: { version: 1, params: ask.id } },
          title,
          body,
        });
      } catch {}
    },
    onSchedulePersist: (state, immediate) => sync?.schedulePersist?.(state, immediate),
    onScheduleDraftPersist: (state) => sync?.scheduleDraftPersist?.(state),
  });

  sync = createSyncController({
    ctx,
    store,
    slack,
    agentBridge,
    onToast: (opts) => uiApi?.showToast?.(opts),
  });
  uiApi = createSlackUi({ ctx, store, sync, agentBridge, pluginId });

  // Register agent tools + relay fallback
  agentBridge.registerTools();

  ctx.agents?.addTool?.({
    name: "slack_sync_status",
    description: "Read how well the Slack plugin is syncing: connection state, delays and missed-message counts. Contains no Slack messages, names or tokens.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    call: async () => JSON.stringify(sync.getSyncStatus()),
  });

  // Mount scoped stylesheet & start live sync cleanly inside ctx.effect
  ctx.effect(() => {
    let styleEl = null;
    if (typeof document !== "undefined") {
      styleEl = document.createElement("style");
      styleEl.id = "sib-plugin-styles";
      styleEl.textContent = SLACK_STYLES;
      document.head.appendChild(styleEl);
    }
    const stopFallback = agentBridge.attachRelayFallback();
    sync.start();
    return () => {
      stopFallback();
      sync.dispose();
      agentBridge.dispose();
      store.dispose();
      if (styleEl && styleEl.parentNode) styleEl.parentNode.removeChild(styleEl);
    };
  });

  // 1. Two-row Slack card in Buzz's Messages sidebar (Needs you + Briefing only; never mirrored channels)
  const sidebarSections = ctx.reflect?.get?.("sidebarSections");
  if (typeof sidebarSections?.registerCard === "function") {
    sidebarSections.registerCard({
      id: "slack",
      title: "Slack",
      icon: uiApi.TabIcon(),
      component: uiApi.SidebarCard,
    });
  }

  // 2. Side-panel tab beside any Buzz chat (inline: false keeps it a tab beside your main work!)
  ctx.panels.register({
    id: "slack",
    title: "Slack",
    matches: (target) => target === PANEL_TARGET || isSlackCompanionUrl(target),
    channelPlacement: "tab",
    keepOpen: true,
    addressable: true,
    inline: false,
    linkMenu: { label: "Open in Slack companion" },
    channelLauncher: uiApi.ChannelHeaderButton,
    tabIcon: uiApi.TabIcon,
    component: uiApi.SidePanel,
  });

  // 3. Full expanded Slack page (conversationNavigation: true keeps Buzz's left sidebar visible!)
  ctx.pages.register({
    id: "inbox",
    title: "Slack",
    primary: true,
    layout: "workspace",
    conversationNavigation: true,
    icon: SLACK_MARK_DATA_URI,
    badge: uiApi.PageBadge,
    preview: uiApi.PagePreview,
    route: {
      version: 1,
      validate: (params) => params === null || typeof params === "string",
    },
    component: uiApi.FullPage,
  });

  // 4. Settings card under Buzz Settings → Plugins
  ctx.settingsCards.register({
    id: "slack",
    title: "Slack",
    component: uiApi.SettingsCard,
  });

  // 5. Global Buzz Search (⌘K) supplement (strictly excludes muted channels!)
  if (typeof ctx.pages.registerSearchSupplement === "function") {
    try {
      ctx.pages.registerSearchSupplement({
        id: "slack-asks",
        title: "Slack",
        subscribe: (listener) => store.subscribe(listener),
        search: ({ query, scope, limit }) => {
          const q = String(query || "").trim().toLowerCase();
          const state = store.getState();
          if (!q || state.mode === "setup") return { items: [] };
          const ctxMap = {
            users: state.users,
            channels: state.channels,
            selfUserId: state.workspace?.userId || "",
          };
          const items = [];
          for (const ask of store.getOpenAsks({ includeSnoozed: true })) {
            if (items.length >= limit) break;
            const ch = state.channels[ask.channelId];
            const where = ch?.isIm || ch?.isMpim ? ch.name : `#${ch?.name || ask.channelId}`;
            const sender = state.users[ask.latestUserId]?.name || "Teammate";
            const plain = formatSlackPlainText(ask.messages[ask.messages.length - 1]?.text || "", ctxMap);
            const hay = `${sender} ${where} ${plain}`.toLowerCase();
            if (!hay.includes(q)) continue;
            items.push({
              id: ask.id,
              label: `${sender} (${where})`,
              detail: plain.slice(0, 96),
              target: {
                version: 1,
                kind: "page",
                pluginId,
                pageId: "inbox",
                scope,
                route: { version: 1, params: ask.id },
              },
            });
          }
          return { items };
        },
      });
    } catch {
      // Optional on older hosts
    }
  }

  // 6. Refresh Slack on ordinary Reload Buzz (⌘R)
  if (typeof ctx.shortcuts?.onReload === "function") {
    ctx.shortcuts.onReload(async () => {
      await sync.catchUp({ initial: false });
    });
  }
}
