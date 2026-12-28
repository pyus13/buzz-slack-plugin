// Buzz-native UI components for Slack in Buzz.
// Uses ctx.react (classic React.createElement), Buzz ctx.ui controls + core tokens,
// fine-grained topic subscriptions, virtualized list rendering, two-way reactions,
// own-message edit/delete, inline Slack attachments, and a Channels & DMs browser.

import { STANDARD_EMOJI_MAP } from "./emoji-data.js";
import {
  ASK_REASONS,
  CHANNEL_RULES,
  DEFAULT_DRAFT_VOICE_INSTRUCTIONS,
  QUICK_REACTIONS,
  REASON_LABELS,
  applySlackFormat,
  channelWorkId,
  formatSlackPlainText,
  formatSlackTime,
  formatSnoozeLabel,
  formatWaitDuration,
  getLatestIncomingMessage,
  isChannelWorkId,
  organizeChannelSections,
  parseSlackText,
  resolveEmojiGlyph,
  verifyDraftFigures,
} from "./engine.js";
import { buildFallbackBriefingBullets, isDrafter } from "./agent-bridge.js";
import { buildSlackManifestUrl, formatSlackManifestJson, isSlackCompanionUrl } from "./slack-api.js";
import { makeIconHelpers } from "./icons.js";

export const PANEL_TARGET = "slack-in-buzz:needs";
const VIRTUAL_ROW_HEIGHT = 76;
const VIRTUAL_OVERSCAN = 8;

export function createSlackUi({ ctx, store, sync, agentBridge, pluginId }) {
  const React = ctx.react;
  const h = React.createElement;
  const ui = ctx.reflect?.get?.("ui") || {};
  const icons = makeIconHelpers(React);

  const FULL_PAGE_TARGET = { version: 1, kind: "page", pluginId, pageId: "inbox" };
  const SLACK_TAB_ICON = h(icons.SlackMark, { size: 15 });

  // Coordinate active emoji picker & image lightbox across message rows cleanly
  const pickerCloseListeners = new Set();
  function claimExclusivePicker(closeOthersFn) {
    for (const fn of pickerCloseListeners) {
      if (fn !== closeOthersFn) fn();
    }
  }
  const lightboxListeners = new Set();
  let currentLightbox = null;
  function setGlobalLightbox(next) {
    currentLightbox = next;
    for (const fn of lightboxListeners) fn(next);
  }
  function useGlobalLightbox() {
    const [val, setVal] = React.useState(currentLightbox);
    React.useEffect(() => {
      lightboxListeners.add(setVal);
      return () => lightboxListeners.delete(setVal);
    }, []);
    return val;
  }

  function useStoreTopics(topics) {
    const key = topics.join("|");
    const [, setTick] = React.useState(0);
    React.useEffect(() => {
      const bump = () => setTick((t) => t + 1);
      const unsubs = topics.map((topic) => (topic === "*" ? store.subscribe(bump) : store.subscribeTopic(topic, bump)));
      return () => {
        for (const fn of unsubs) fn();
      };
    }, [key]);
    return store.getState();
  }

  function useAgents() {
    const [, setTick] = React.useState(0);
    React.useEffect(() => ctx.agents?.subscribe?.(() => setTick((t) => t + 1)) || (() => {}), []);
    return agentBridge.listAvailableAgents();
  }

  function useBestiePubkey() {
    const [, setTick] = React.useState(0);
    React.useEffect(() => agentBridge.subscribeBestie?.(() => setTick((t) => t + 1)) || (() => {}), []);
    return agentBridge.getBestiePubkey?.() || "";
  }

  function showToast(options) {
    if (typeof ui.toast === "function") {
      return ui.toast(options);
    }
    return undefined;
  }

  async function copyText(text, label = "Copied") {
    try {
      if (typeof ctx.host?.writeClipboardText === "function") {
        await ctx.host.writeClipboardText(text);
      } else if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
      }
      showToast({ message: `${label} copied to clipboard`, tone: "success" });
    } catch {
      showToast({ message: "Couldn't copy to clipboard", tone: "error" });
    }
  }

  // Graceful wrappers around Buzz ctx.ui controls
  function Btn({
    variant = "subtle",
    size = "sm",
    shape = "capsule",
    loading,
    disabled,
    onClick,
    title,
    ariaLabel,
    children,
  }) {
    if (size === "xs") size = "sm"; // Buzz has no xs, so it fell back to the 40px default
    if (ui.Button) {
      return h(
        ui.Button,
        { variant, size, shape, loading, disabled, onClick, title, "aria-label": ariaLabel },
        children,
      );
    }
    return h(
      "button",
      { type: "button", disabled: disabled || loading, onClick, title, "aria-label": ariaLabel },
      children,
    );
  }

  function IconBtn({ icon, label, title, onClick, variant = "ghost", size = "sm", disabled, pressed }) {
    if (ui.IconButton) {
      return h(ui.IconButton, {
        icon,
        "aria-label": label,
        title: title || label,
        onClick,
        variant,
        size,
        disabled,
        "aria-pressed": pressed,
      });
    }
    return h(
      "button",
      { type: "button", "aria-label": label, title: title || label, onClick, disabled, "aria-pressed": pressed },
      icon,
    );
  }

  function UserAvatar({ name, src, size = "small", shape = "circle" }) {
    if (ui.Avatar) {
      return h(ui.Avatar, {
        src: src || undefined,
        alt: "",
        fallback: name || "?",
        size,
        shape,
      });
    }
    return h(
      "span",
      {
        style: {
          width: size === "fill" ? "100%" : 28,
          height: size === "fill" ? "100%" : 28,
          borderRadius: shape === "squircle" ? 7 : 999,
          background: "var(--surface-inset)",
          display: "inline-flex",
          alignItems: "center",
          justifyContent: "center",
          fontSize: 12,
          fontWeight: 600,
        },
      },
      (name || "?").charAt(0).toUpperCase(),
    );
  }

  function ReasonIcon({ reason, size = 13 }) {
    if (reason === ASK_REASONS.DM) return h(icons.DmIcon, { size });
    if (reason === ASK_REASONS.MENTION) return h(icons.AtIcon, { size });
    if (reason === ASK_REASONS.GROUP) return h(icons.UsersIcon, { size });
    if (reason === ASK_REASONS.THREAD) return h(icons.ThreadIcon, { size });
    return h(icons.BulbIcon, { size });
  }

  function EmojiGlyph({ name, customEmoji }) {
    const clean = String(name || "").replace(/^:+|:+$/g, "");
    const customVal = customEmoji?.[clean];
    if (typeof customVal === "string" && /^https:\/\//i.test(customVal)) {
      return h("img", { src: customVal, alt: `:${clean}:`, className: "sib-custom-emoji" });
    }
    const glyph = resolveEmojiGlyph(clean, customEmoji);
    return h("span", null, glyph || `:${clean}:`);
  }

  function renderSlackSegments(segs, keyPrefix = "") {
    return segs.map((seg, idx) => {
      const key = `${keyPrefix}${idx}`;
      if (seg.type === "mention") {
        return h("span", { key, className: seg.isSelf ? "sib-mention-self" : "sib-mention" }, seg.text);
      }
      if (seg.type === "channel") {
        return h("span", { key, className: "sib-mention" }, seg.text);
      }
      if (seg.type === "emoji") {
        return h("img", {
          key,
          src: seg.url,
          alt: seg.text,
          title: seg.text,
          className: "sib-custom-emoji",
        });
      }
      if (seg.type === "link") {
        return h(
          "a",
          {
            key,
            href: seg.url,
            className: "sib-link",
            onClick: (e) => {
              e.preventDefault();
              void sync.openExternalUrl(seg.url).catch(() => {
                showToast({ message: "Couldn't open link", tone: "error" });
              });
            },
          },
          seg.text,
        );
      }
      if (seg.type === "codeblock") {
        return h("pre", { key, className: "sib-codeblock" }, h("code", null, seg.text));
      }
      if (seg.type === "code") {
        return h("code", { key, className: "sib-code" }, seg.text);
      }
      if (seg.type === "bold") {
        return h("strong", { key }, seg.text);
      }
      if (seg.type === "italic") {
        return h("em", { key }, seg.text);
      }
      if (seg.type === "strike") {
        return h("del", { key }, seg.text);
      }
      if (seg.type === "quote") {
        return h(
          "div",
          { key, className: "sib-blockquote" },
          ...(Array.isArray(seg.children) && seg.children.length
            ? renderSlackSegments(seg.children, `${key}-`)
            : [seg.text]),
        );
      }
      return h(React.Fragment, { key }, seg.text);
    });
  }

  function SlackText({ text, state }) {
    const segs = parseSlackText(text, {
      users: state.users,
      channels: state.channels,
      selfUserId: state.workspace?.userId || "",
      customEmoji: state.customEmoji || {},
    });
    return h(React.Fragment, null, ...renderSlackSegments(segs));
  }

  function SlackRichAttachments({ attachments, state }) {
    if (!Array.isArray(attachments) || !attachments.length) return null;
    return h(
      React.Fragment,
      null,
      attachments.map((att, idx) =>
        h(
          "div",
          {
            key: idx,
            className: "sib-quote-card",
            style: att.color ? { borderLeftColor: att.color } : undefined,
          },
          att.pretext && h("div", { className: "sib-muted" }, h(SlackText, { text: att.pretext, state })),
          att.authorName && h("strong", { style: { fontSize: 12, color: "var(--text-primary)" } }, att.authorName),
          att.title &&
            (att.titleLink
              ? h(
                  "a",
                  {
                    href: att.titleLink,
                    className: "sib-link",
                    style: { fontWeight: 600 },
                    onClick: (e) => {
                      e.preventDefault();
                      void sync.openExternalUrl(att.titleLink).catch(() => {
                        showToast({ message: "Couldn't open link", tone: "error" });
                      });
                    },
                  },
                  att.title,
                )
              : h("strong", { style: { color: "var(--text-primary)" } }, att.title)),
          att.text &&
            h(
              "div",
              { style: { whiteSpace: "pre-wrap", overflowWrap: "anywhere" } },
              h(SlackText, { text: att.text, state }),
            ),
          !att.title && !att.text && !att.pretext && att.fallback && h("div", { className: "sib-muted" }, att.fallback),
        ),
      ),
    );
  }

  function SlackImageAttachment({ file }) {
    const [imgState, setImgState] = React.useState(() =>
      file?.dataUrl ? { url: file.dataUrl, reason: "", loading: false } : { url: "", reason: "", loading: true },
    );
    React.useEffect(() => {
      if (file?.dataUrl) {
        setImgState({ url: file.dataUrl, reason: "", loading: false });
        return undefined;
      }
      let alive = true;
      setImgState({ url: "", reason: "", loading: true });
      void sync.loadPrivateImageUrl(file).then((res) => {
        if (!alive) return;
        const url = typeof res === "string" ? res : res?.url || "";
        const reason = typeof res === "string" ? "" : res?.reason || "";
        setImgState({ url, reason, loading: false });
      });
      return () => {
        alive = false;
      };
    }, [file?.id, file?.thumbUrl, file?.urlPrivate, file?.dataUrl]);

    const label = file.title || file.name || "Image";

    if (imgState.url) {
      return h(
        "button",
        {
          type: "button",
          className: "sib-img-trigger",
          title: `Preview ${label}`,
          "aria-label": `Preview ${label}`,
          onClick: () =>
            setGlobalLightbox({
              url: imgState.url,
              title: label,
              permalink: file.permalink || "",
            }),
        },
        h("img", { src: imgState.url, alt: label, className: "sib-img-preview" }),
      );
    }
    const suffix = imgState.loading
      ? " (loading…)"
      : imgState.reason === "not_image_or_missing_scope"
        ? " · needs files:read scope"
        : "";
    return h(
      "button",
      {
        type: "button",
        className: "sib-file-chip",
        title:
          imgState.reason === "not_image_or_missing_scope"
            ? "Add files:read user scope in your Slack App manifest and reinstall to view inline images"
            : label,
        onClick: () => {
          if (file.permalink) void sync.openExternalUrl(file.permalink).catch(() => {});
        },
      },
      h(icons.PaperclipIcon, { size: 13 }),
      `${label}${suffix}`,
    );
  }

  function SlackAttachments({ files }) {
    if (!Array.isArray(files) || !files.length) return null;
    return h(
      "div",
      { className: "sib-attachments" },
      files.map((f, idx) =>
        f.isImage || f.mimetype?.startsWith("image/") || /\.(png|jpe?g|gif|webp)$/i.test(f.name || "")
          ? h(SlackImageAttachment, { key: f.id || idx, file: f })
          : h(
              "button",
              {
                key: f.id || idx,
                type: "button",
                className: "sib-file-chip",
                onClick: () => {
                  if (f.permalink) void sync.openExternalUrl(f.permalink).catch(() => {});
                  else showToast({ message: `Attachment: ${f.name}`, tone: "info" });
                },
              },
              h(icons.PaperclipIcon, { size: 13 }),
              f.title || f.name,
            ),
      ),
    );
  }

  function ImageLightbox({ image, onClose }) {
    React.useEffect(() => {
      if (!image) return undefined;
      const onKey = (e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          onClose();
        }
      };
      document.addEventListener("keydown", onKey, true);
      return () => document.removeEventListener("keydown", onKey, true);
    }, [image, onClose]);

    if (!image) return null;
    return h(
      "div",
      {
        className: "sib-lightbox-backdrop",
        role: "dialog",
        "aria-modal": "true",
        "aria-label": `Image preview: ${image.title}`,
        onClick: (e) => {
          if (e.target === e.currentTarget) onClose();
        },
      },
      h(
        "div",
        { className: "sib-lightbox-card" },
        h(
          "div",
          { className: "sib-lightbox-head" },
          h(
            "strong",
            { style: { fontSize: 13.5, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } },
            image.title,
          ),
          h(
            "button",
            {
              type: "button",
              className: "sib-emoji-close",
              "aria-label": "Close image preview",
              title: "Close (Esc)",
              onClick: onClose,
            },
            h(icons.CloseIcon, { size: 15 }),
          ),
        ),
        h("img", { src: image.url, alt: image.title, className: "sib-lightbox-img" }),
        h(
          "div",
          { className: "sib-lightbox-foot" },
          h("span", { className: "sib-muted" }, "Press Esc or click outside to close"),
          h(
            "div",
            { className: "sib-row" },
            image.permalink &&
              h(
                Btn,
                {
                  variant: "subtle",
                  size: "xs",
                  onClick: () => void sync.openExternalUrl(image.permalink).catch(() => {}),
                },
                h(
                  "span",
                  { className: "sib-row", style: { gap: 4 } },
                  h(icons.ExternalIcon, { size: 12 }),
                  "Open in Slack",
                ),
              ),
            h(Btn, { variant: "prominent", size: "xs", onClick: onClose }, "Close"),
          ),
        ),
      ),
    );
  }

  function DiagnosticsDialog({ open, onOpenChange }) {
    const [running, setRunning] = React.useState(false);
    const [report, setReport] = React.useState(null);

    const runChecks = React.useCallback(async () => {
      setRunning(true);
      try {
        const res = await sync.runReadOnlyDiagnostics();
        setReport(res);
      } catch (err) {
        setReport({
          mode: "error",
          ranAt: Date.now(),
          missingScopes: [],
          checks: [{ id: "err", label: "Self-test error", status: "fail", detail: String(err?.message || err) }],
        });
      } finally {
        setRunning(false);
      }
    }, []);

    React.useEffect(() => {
      if (open) void runChecks();
    }, [open, runChecks]);

    const body = h(
      "div",
      { style: { display: "flex", flexDirection: "column", gap: 12 } },
      h(
        "p",
        { className: "sib-muted", style: { margin: 0 } },
        "Strictly read-only checks. Verifies your Slack connection, scopes, Socket Mode, teammates, standard + custom emojis, authenticated image loading, and search without posting or changing anything in Slack.",
      ),
      running && !report
        ? h("div", { className: "sib-shimmer" }, "Running read-only checks…")
        : h(
            "div",
            { className: "sib-diag-list" },
            (report?.checks || []).map((c) =>
              h(
                "div",
                { key: c.id, className: "sib-diag-item" },
                h("span", { className: "sib-diag-dot", "data-status": c.status, "aria-label": c.status }),
                h(
                  "div",
                  { className: "sib-grow" },
                  h("div", { style: { fontWeight: 600, color: "var(--text-primary)" } }, c.label),
                  h("div", { className: "sib-muted", style: { marginTop: 2 } }, c.detail),
                ),
              ),
            ),
          ),
    );

    const actions = h(
      React.Fragment,
      null,
      report?.missingScopes?.length > 0 &&
        h(
          Btn,
          { variant: "subtle", onClick: () => void copyText(formatSlackManifestJson(), "Slack App manifest") },
          "Copy manifest JSON",
        ),
      h(Btn, { variant: "subtle", loading: running, disabled: running, onClick: runChecks }, "Re-run"),
      h(Btn, { variant: "prominent", onClick: () => onOpenChange(false) }, "Close"),
    );

    if (ui.Dialog) {
      return h(
        ui.Dialog,
        {
          open,
          onOpenChange,
          title: "Read-only Slack self-test",
          description: "Zero writes to Slack — safe to run anytime.",
          actions,
        },
        body,
      );
    }
    if (!open) return null;
    return h(
      "div",
      {
        className: "sib-lightbox-backdrop",
        role: "dialog",
        "aria-modal": "true",
        "aria-label": "Read-only Slack self-test",
        onClick: (e) => {
          if (e.target === e.currentTarget) onOpenChange(false);
        },
      },
      h(
        "div",
        { className: "sib-lightbox-card", style: { width: "min(92vw, 540px)", padding: 16, gap: 12 } },
        h("strong", { style: { fontSize: 15 } }, "Read-only Slack self-test"),
        body,
        h("div", { className: "sib-row", style: { justifyContent: "flex-end" } }, actions),
      ),
    );
  }

  // ── Shared Message Row with Two-Way Reactions + Edit/Delete Own Message + Pin ──
  function SlackMessageRow({
    msg,
    channelId,
    state,
    highlight = false,
    pending = false,
    pinned = false,
    rowRef = null,
    footer = null,
    onOpenThread = null,
    onTogglePin = null,
  }) {
    const [pickerOpen, setPickerOpen] = React.useState(false);
    const [emojiFilter, setEmojiFilter] = React.useState("");
    const [editing, setEditing] = React.useState(false);
    const [editText, setEditText] = React.useState(msg.text || "");
    const [confirmDel, setConfirmDel] = React.useState(false);
    const [busy, setBusy] = React.useState(false);
    const pickerRef = React.useRef(null);
    const triggerRefA = React.useRef(null);
    const triggerRefB = React.useRef(null);

    const closePicker = React.useCallback(() => {
      setPickerOpen(false);
      setEmojiFilter("");
    }, []);

    React.useEffect(() => {
      pickerCloseListeners.add(closePicker);
      return () => pickerCloseListeners.delete(closePicker);
    }, [closePicker]);

    React.useEffect(() => {
      if (!pickerOpen) return undefined;
      const onPointerDown = (e) => {
        const target = e.target;
        if (
          pickerRef.current?.contains(target) ||
          triggerRefA.current?.contains(target) ||
          triggerRefB.current?.contains(target)
        ) {
          return;
        }
        closePicker();
      };
      const onKeyDown = (e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          closePicker();
        }
      };
      document.addEventListener("pointerdown", onPointerDown, true);
      document.addEventListener("keydown", onKeyDown, true);
      return () => {
        document.removeEventListener("pointerdown", onPointerDown, true);
        document.removeEventListener("keydown", onKeyDown, true);
      };
    }, [pickerOpen, closePicker]);

    function togglePicker() {
      setPickerOpen((wasOpen) => {
        const next = !wasOpen;
        if (next) claimExclusivePicker(closePicker);
        else setEmojiFilter("");
        return next;
      });
    }

    const selfUserId = state.workspace?.userId || "";
    const isMine = Boolean(selfUserId && msg.user === selfUserId);
    const u = state.users[msg.user];
    const authorName = isMine ? state.workspace?.displayName || "You" : u?.name || msg.user || "Teammate";
    const reactions = Array.isArray(msg.reactions) ? msg.reactions : [];

    const filteredEmojis = React.useMemo(() => {
      const q = emojiFilter
        .trim()
        .toLowerCase()
        .replace(/^:+|:+$/g, "");
      if (!q) {
        const customTop = Object.keys(state.customEmoji || {}).slice(0, 8);
        return [...new Set([...QUICK_REACTIONS, ...customTop])];
      }
      const standard = Object.keys(STANDARD_EMOJI_MAP).filter((k) => k.includes(q));
      const custom = Object.keys(state.customEmoji || {}).filter((k) => k.toLowerCase().includes(q));
      return [...new Set([...standard, ...custom])].slice(0, 64);
    }, [emojiFilter, state.customEmoji]);

    async function handleToggleReaction(name) {
      const existing = reactions.find((r) => r.name === name);
      const mine = Boolean(existing?.users?.includes(selfUserId));
      setPickerOpen(false);
      setEmojiFilter("");
      await sync.toggleReaction({ channelId, messageTs: msg.ts, name, currentlyReacted: mine });
    }

    async function handleSaveEdit() {
      const trimmed = editText.trim();
      if (!trimmed) return;
      setBusy(true);
      try {
        await sync.editOwnMessage({ channelId, ts: msg.ts, text: trimmed });
        setEditing(false);
      } catch (err) {
        showToast({ message: String(err?.message || "Couldn't edit message"), tone: "error" });
      } finally {
        setBusy(false);
      }
    }

    async function handleDelete() {
      setBusy(true);
      try {
        await sync.deleteOwnMessage({ channelId, ts: msg.ts });
        setConfirmDel(false);
      } catch (err) {
        showToast({ message: String(err?.message || "Couldn't delete message"), tone: "error" });
      } finally {
        setBusy(false);
      }
    }

    return h(
      "div",
      { ref: rowRef, className: `sib-msg ${highlight ? "sib-msg-highlight" : ""} ${pending ? "sib-msg-pending" : ""}` },
      h(UserAvatar, { name: authorName, src: u?.avatar, size: "small" }),
      h(
        "div",
        { className: "sib-msg-body" },
        h(
          "div",
          { className: "sib-msg-author" },
          h("strong", null, authorName),
          h("time", null, pending ? "Just arrived" : formatSlackTime(msg.ts)),
          msg.edited && h("span", { className: "sib-muted", style: { fontSize: 11 } }, "(edited)"),
          pinned && h("span", { className: "sib-muted", style: { fontSize: 11 } }, "· Pinned"),
          !pending &&
            h(
              "span",
              { className: "sib-msg-actions" },
              h(
                "button",
                {
                  ref: triggerRefA,
                  type: "button",
                  className: "sib-mini-btn",
                  title: "Add reaction",
                  "aria-label": "Add reaction",
                  "aria-expanded": pickerOpen,
                  onClick: togglePicker,
                },
                h(icons.SmilePlusIcon, { size: 13 }),
              ),
              onOpenThread &&
                h(
                  "button",
                  {
                    type: "button",
                    className: "sib-mini-btn",
                    title: "Reply in thread",
                    onClick: () => onOpenThread(msg),
                  },
                  h(icons.ThreadIcon, { size: 13 }),
                  "Thread",
                ),
              onTogglePin &&
                h(
                  "button",
                  {
                    type: "button",
                    className: "sib-mini-btn",
                    title: pinned ? "Unpin message" : "Pin message",
                    "aria-label": pinned ? "Unpin message" : "Pin message",
                    onClick: () => onTogglePin(msg, pinned),
                  },
                  h(icons.PinIcon, { size: 13, filled: pinned }),
                ),
              isMine &&
                !editing &&
                h(
                  "button",
                  {
                    type: "button",
                    className: "sib-mini-btn",
                    title: "Edit message",
                    "aria-label": "Edit message",
                    onClick: () => {
                      setEditText(msg.text || "");
                      setEditing(true);
                      setConfirmDel(false);
                    },
                  },
                  h(icons.EditIcon, { size: 13 }),
                ),
              isMine &&
                !editing &&
                !confirmDel &&
                h(
                  "button",
                  {
                    type: "button",
                    className: "sib-mini-btn",
                    title: "Delete message",
                    "aria-label": "Delete message",
                    onClick: () => setConfirmDel(true),
                  },
                  h(icons.TrashIcon, { size: 13 }),
                ),
            ),
        ),
        editing
          ? h(
              "div",
              { style: { display: "flex", flexDirection: "column", gap: 6, marginTop: 6 } },
              h("textarea", {
                className: "sib-textarea",
                value: editText,
                "aria-label": "Edit Slack message",
                onChange: (e) => setEditText(e.target.value),
                style: {
                  border: "1px solid var(--border-standard)",
                  borderRadius: 8,
                  padding: "6px 8px",
                  minHeight: 46,
                  background: "var(--surface-panel)",
                },
              }),
              h(
                "div",
                { className: "sib-row" },
                h(Btn, { variant: "prominent", size: "xs", loading: busy, onClick: handleSaveEdit }, "Save edit"),
                h(Btn, { variant: "ghost", size: "xs", disabled: busy, onClick: () => setEditing(false) }, "Cancel"),
              ),
            )
          : h(
              React.Fragment,
              null,
              msg.text
                ? h("div", { className: "sib-msg-text" }, h(SlackText, { text: msg.text, state }))
                : msg.files?.length && !msg.attachments?.length
                  ? h("div", { className: "sib-muted", style: { marginTop: 3 } }, "Shared an attachment")
                  : null,
              h(SlackRichAttachments, { attachments: msg.attachments, state }),
              h(SlackAttachments, { files: msg.files }),
              onOpenThread &&
                msg.replyCount > 0 &&
                h(
                  "button",
                  {
                    type: "button",
                    className: "sib-reply-link",
                    onClick: () => onOpenThread(msg),
                  },
                  h(icons.ThreadIcon, { size: 12 }),
                  `${msg.replyCount} ${msg.replyCount === 1 ? "reply" : "replies"}`,
                ),
            ),
        confirmDel &&
          h(
            "div",
            { className: "sib-row", style: { marginTop: 6 } },
            h("span", { className: "sib-muted" }, "Delete this message in Slack?"),
            h(Btn, { variant: "destructive", size: "xs", loading: busy, onClick: handleDelete }, "Delete"),
            h(Btn, { variant: "ghost", size: "xs", disabled: busy, onClick: () => setConfirmDel(false) }, "Cancel"),
          ),
        !pending &&
          (reactions.length > 0 || pickerOpen) &&
          h(
            "div",
            { className: "sib-reactions-bar" },
            reactions.map((r) => {
              const mine = Boolean(r.users?.includes(selfUserId));
              const names = (r.users || [])
                .map((id) => (id === selfUserId ? "You" : state.users[id]?.name || id))
                .join(", ");
              return h(
                "button",
                {
                  key: r.name,
                  type: "button",
                  className: "sib-reaction-pill",
                  "data-mine": mine ? "true" : "false",
                  "aria-pressed": mine,
                  title: names ? `${names} reacted with :${r.name}:` : `:${r.name}:`,
                  onClick: () => void handleToggleReaction(r.name),
                },
                h(EmojiGlyph, { name: r.name, customEmoji: state.customEmoji }),
                h("span", null, String(r.count)),
              );
            }),
            h(
              "button",
              {
                ref: triggerRefB,
                type: "button",
                className: "sib-reaction-add",
                title: "React",
                "aria-label": "React to message",
                "aria-expanded": pickerOpen,
                onClick: togglePicker,
              },
              "+",
            ),
          ),
        footer,
        pickerOpen &&
          h(
            "div",
            { ref: pickerRef, className: "sib-emoji-picker", role: "dialog", "aria-label": "Pick a reaction" },
            h(
              "div",
              { className: "sib-emoji-picker-head" },
              h("input", {
                type: "text",
                autoFocus: true,
                className: "sib-emoji-filter",
                value: emojiFilter,
                "aria-label": "Filter emojis",
                placeholder: "Filter emoji (e.g. thumbsup, plus, rocket)…",
                onChange: (e) => setEmojiFilter(e.target.value),
                onKeyDown: (e) => {
                  if (e.key === "Escape") {
                    e.preventDefault();
                    e.stopPropagation();
                    closePicker();
                  }
                },
              }),
              h(
                "button",
                {
                  type: "button",
                  className: "sib-emoji-close",
                  "aria-label": "Close reaction picker",
                  title: "Close (Esc)",
                  onClick: closePicker,
                },
                h(icons.CloseIcon, { size: 14 }),
              ),
            ),
            h(
              "div",
              { className: "sib-emoji-grid" },
              filteredEmojis.length === 0
                ? h("span", { className: "sib-muted", style: { padding: "4px 6px" } }, "No matching emoji")
                : filteredEmojis.map((code) =>
                    h(
                      "button",
                      {
                        key: code,
                        type: "button",
                        className: "sib-emoji-btn",
                        title: `:${code}:`,
                        "aria-label": `React with ${code}`,
                        onClick: () => void handleToggleReaction(code),
                      },
                      h(EmojiGlyph, { name: code, customEmoji: state.customEmoji }),
                    ),
                  ),
            ),
          ),
      ),
    );
  }

  function StatusIndicator({ state }) {
    const label =
      state.mode === "demo"
        ? `Sample · ${state.workspace?.teamName || "Demo"}`
        : state.syncing
          ? `Syncing… · ${state.workspace?.teamName || "Slack"}`
          : state.connectionState === "live"
            ? `Live · ${state.workspace?.teamName || "Slack"}`
            : state.connectionState === "polling"
              ? `Synced · ${state.workspace?.teamName || "Slack"}`
              : state.connectionState === "reconnecting" || state.connectionState === "connecting"
                ? "Reconnecting…"
                : state.connectionState === "error"
                  ? "Auth issue"
                  : "Disconnected";
    const lastSyncNote =
      state.lastSyncedAt > 0
        ? `Last synced ${new Date(state.lastSyncedAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`
        : "";
    const tooltip = [state.connectionDetail || label, lastSyncNote].filter(Boolean).join(" · ");
    return h(
      "span",
      { className: "sib-status-pill", title: tooltip },
      h("span", { className: "sib-dot", "data-state": state.connectionState }),
      h("span", null, label),
    );
  }

  // Opens Slack beside current Buzz conversation when in one, otherwise opens full page
  function openSlackFromAnywhere(tab = "needs", askId = null) {
    store.setActiveTab(tab);
    if (askId) store.selectAsk(askId, { openDetail: true });
    const navSnap = ctx.navigation?.snapshot?.();
    const target = navSnap?.entry?.target;
    if (target?.kind === "conversation" && target.channelId) {
      const opened = ctx.panels?.requestOpen?.({ channelId: target.channelId, target: PANEL_TARGET });
      if (opened) return;
    }
    const focus = ctx.reflect?.get?.("conversationFocus")?.snapshot?.();
    if (focus?.channelId) {
      const opened = ctx.panels?.requestOpen?.({ channelId: focus.channelId, target: PANEL_TARGET });
      if (opened) return;
    }
    void ctx.navigation?.open?.(FULL_PAGE_TARGET);
  }

  function expandToFullPage() {
    const navSnap = ctx.navigation?.snapshot?.();
    const curTarget = navSnap?.entry?.target;
    if (curTarget?.kind === "conversation") {
      const session = ctx.relay?.snapshot?.()?.session;
      const ch = session?.channels?.list?.()?.channels?.find((c) => c.id === curTarget.channelId);
      const label = ch
        ? ch.channelType === "dm" || ch.channelType === "solo"
          ? ch.name || "chat"
          : `#${ch.name}`
        : "chat";
      store.setOrigin(curTarget, label);
    }
    void ctx.navigation?.open?.(FULL_PAGE_TARGET);
  }

  // ── Channel Rules Dialog ─────────────────────────────────────────────────────
  function ChannelRulesDialog({ open, onOpenChange }) {
    const state = useStoreTopics(["list", "ui"]);
    const [q, setQ] = React.useState("");
    const channels = Object.values(state.channels)
      .filter((c) => !c.isIm && !c.isMpim)
      .filter((c) => !q.trim() || c.name.toLowerCase().includes(q.trim().toLowerCase()))
      .sort((a, b) => a.name.localeCompare(b.name));

    const body = h(
      "div",
      { style: { display: "flex", flexDirection: "column", gap: 14, maxHeight: "62vh" } },
      ui.SwitchPreferenceRow
        ? h(ui.SwitchPreferenceRow, {
            label: "Spot asks that don't tag you (opt-in)",
            description:
              "Sends candidate messages that mention your name to Buzz's configured decision provider. Off by default; never runs on muted channels.",
            checked: state.spotAsks,
            onCheckedChange: (v) => store.setSpotAsks(v),
          })
        : h(
            "label",
            { className: "sib-row" },
            h("input", {
              type: "checkbox",
              checked: state.spotAsks,
              onChange: (e) => store.setSpotAsks(e.target.checked),
            }),
            "Spot asks that don't tag you (opt-in)",
          ),
      ui.SearchField
        ? h(ui.SearchField, {
            value: q,
            onValueChange: setQ,
            label: "Filter channels",
            placeholder: "Filter Slack channels…",
            variant: "capsule",
          })
        : h("input", {
            type: "text",
            value: q,
            onChange: (e) => setQ(e.target.value),
            placeholder: "Filter channels…",
          }),
      h(
        "div",
        { style: { overflowY: "auto", paddingRight: 4 } },
        channels.length === 0
          ? h("p", { className: "sib-muted" }, "No Slack channels match that search.")
          : channels.map((ch) => {
              const rule = store.getChannelRule(ch.id);
              return h(
                "div",
                { key: ch.id, className: "sib-rule-row" },
                h(
                  "div",
                  { className: "sib-row", style: { gap: 6 } },
                  h(icons.HashIcon, { size: 14 }),
                  h("span", { style: { fontWeight: 500, fontSize: 13.5 } }, ch.name),
                  ch.isPrivate && h("span", { className: "sib-muted" }, "Private"),
                ),
                h(
                  "div",
                  { className: "sib-seg", role: "radiogroup", "aria-label": `Rule for #${ch.name}` },
                  [
                    [CHANNEL_RULES.FOLLOW, "Follow"],
                    [CHANNEL_RULES.ASKS, "Asks only"],
                    [CHANNEL_RULES.MUTE, "Mute"],
                  ].map(([val, lbl]) =>
                    h(
                      "button",
                      {
                        key: val,
                        type: "button",
                        role: "radio",
                        "aria-checked": rule === val,
                        onClick: () => store.setChannelRule(ch.id, val),
                      },
                      lbl,
                    ),
                  ),
                ),
              );
            }),
      ),
      h(
        "p",
        { className: "sib-muted", style: { margin: 0 } },
        "Direct messages always come through. Mute removes a channel completely from Needs you, Briefing, Done, Channels, search, and counts.",
      ),
    );

    if (ui.Dialog) {
      return h(
        ui.Dialog,
        {
          open,
          onOpenChange,
          title: "Slack channel rules",
          description: "Choose which channels feed Briefing, surface asks only, or stay completely hidden.",
          actions: h(Btn, { variant: "prominent", onClick: () => onOpenChange(false) }, "Done"),
        },
        body,
      );
    }
    return open ? h("div", { className: "sib-step-card" }, body) : null;
  }

  function DefaultResearcherRow() {
    const state = useStoreTopics(["ui"]);
    const agents = useAgents();
    const bestiePk = useBestiePubkey();
    const bestieAgent = bestiePk ? agents.find((a) => a.pubkey === bestiePk) : null;
    const savedPk = state.defaultResearchAgentPubkey || "";
    const savedAgent = savedPk ? agents.find((a) => a.pubkey === savedPk) : null;
    const bestieLabel = bestieAgent ? `Buzz Bestie (${bestieAgent.name})` : "Buzz Bestie (auto)";
    const currentLabel = !savedPk ? bestieLabel : savedAgent ? savedAgent.name : `Unavailable (${bestieLabel})`;
    const orderedAgents = [
      ...(bestieAgent ? [bestieAgent] : []),
      ...agents.filter((a) => a.pubkey !== bestiePk && !isDrafter(a)),
      ...agents.filter((a) => a.pubkey !== bestiePk && isDrafter(a)),
    ];
    const items = [
      {
        label: bestieLabel + (!savedPk ? " ✓" : ""),
        onSelect: () => store.setDefaultResearchAgent(""),
      },
      ...orderedAgents.map((a) => ({
        label: `${a.name}${a.pubkey === bestiePk ? " · Bestie" : ""}${savedPk === a.pubkey ? " ✓" : ""}`,
        onSelect: () => store.setDefaultResearchAgent(a.pubkey),
      })),
    ];

    return h(
      "div",
      { style: { display: "flex", flexDirection: "column", gap: 4 } },
      h(
        "div",
        { className: "sib-row", style: { justifyContent: "space-between", gap: 10 } },
        h("strong", { style: { fontSize: 13 } }, "Default research agent"),
        ui.Menu
          ? h(ui.Menu, {
              "aria-label": `Default research agent: ${currentLabel}`,
              label: currentLabel,
              icon: h(UserAvatar, {
                name: (savedAgent || bestieAgent)?.name || "Bestie",
                src: (savedAgent || bestieAgent)?.picture,
                size: "tiny",
                shape: "squircle",
              }),
              align: "end",
              items,
            })
          : h(
              "select",
              {
                "aria-label": "Default research agent",
                value: savedPk,
                onChange: (e) => store.setDefaultResearchAgent(e.target.value),
              },
              h("option", { value: "" }, bestieLabel),
              orderedAgents.map((a) =>
                h("option", { key: a.pubkey, value: a.pubkey }, `${a.name}${a.pubkey === bestiePk ? " · Bestie" : ""}`),
              ),
            ),
      ),
      h(
        "span",
        { className: "sib-muted", style: { fontSize: 12 } },
        "Follows the agent you starred with Make my bestie in Buzz by default, or pick a specific agent for Slack research.",
      ),
    );
  }

  // ── Agent & Writing Defaults Dialog ─────────────────────────────────────────
  function DraftSettingsDialog({ open, onOpenChange }) {
    const state = useStoreTopics(["ui"]);
    const [voiceText, setVoiceText] = React.useState(state.draftVoiceInstructions || DEFAULT_DRAFT_VOICE_INSTRUCTIONS);

    React.useEffect(() => {
      if (open) {
        setVoiceText(state.draftVoiceInstructions || DEFAULT_DRAFT_VOICE_INSTRUCTIONS);
      }
    }, [open, state.draftVoiceInstructions]);

    const save = () => {
      const trimmed = voiceText.trim();
      store.setDraftVoiceInstructions(trimmed === DEFAULT_DRAFT_VOICE_INSTRUCTIONS ? "" : trimmed);
      onOpenChange(false);
    };

    const body = h(
      "div",
      { style: { display: "flex", flexDirection: "column", gap: 14, maxHeight: "62vh" } },
      h(DefaultResearcherRow),
      ui.SwitchPreferenceRow
        ? h(ui.SwitchPreferenceRow, {
            label: "Auto-draft replies",
            description:
              "Quietly drafts a human-sounding private reply when you open an ask or when research finishes. Never opens Review and never posts to Slack.",
            checked: state.autoDraftReplies !== false,
            onCheckedChange: (v) => store.setAutoDraftReplies(v),
          })
        : h(
            "label",
            { className: "sib-row" },
            h("input", {
              type: "checkbox",
              checked: state.autoDraftReplies !== false,
              onChange: (e) => store.setAutoDraftReplies(e.target.checked),
            }),
            "Auto-draft replies (never sends)",
          ),
      h(
        "div",
        { style: { display: "flex", flexDirection: "column", gap: 6 } },
        h(
          "div",
          { className: "sib-row", style: { justifyContent: "space-between" } },
          h("strong", { style: { fontSize: 13 } }, "Drafting instructions"),
          h(
            Btn,
            {
              variant: "ghost",
              size: "xs",
              onClick: () => setVoiceText(DEFAULT_DRAFT_VOICE_INSTRUCTIONS),
            },
            "Reset to default",
          ),
        ),
        h("textarea", {
          className: "sib-voice-textarea",
          value: voiceText,
          "aria-label": "Drafting instructions",
          placeholder: DEFAULT_DRAFT_VOICE_INSTRUCTIONS,
          onChange: (e) => setVoiceText(e.target.value),
        }),
        h(
          "span",
          { className: "sib-muted", style: { fontSize: 12 } },
          "Sent to your drafting agent on every auto-draft, draft, rewrite, and polish so replies match how you actually write in Slack.",
        ),
      ),
    );

    if (ui.Dialog) {
      return h(
        ui.Dialog,
        {
          open,
          onOpenChange,
          title: "Agent & writing defaults",
          description: "Choose your default research agent and control how private replies are drafted.",
          actions: h(
            React.Fragment,
            null,
            h(Btn, { variant: "subtle", onClick: () => onOpenChange(false) }, "Cancel"),
            h(Btn, { variant: "prominent", onClick: save }, "Save"),
          ),
        },
        body,
      );
    }
    return open ? h("div", { className: "sib-step-card" }, body) : null;
  }

  // ── Setup / Connect Slack View ───────────────────────────────────────────────
  function SetupView({ compact = false }) {
    const creds = sync.getCreds();
    const [userToken, setUserToken] = React.useState(creds.userToken || "");
    const [appToken, setAppToken] = React.useState(creds.appToken || "");
    const [rememberKeychain, setRememberKeychain] = React.useState(true);
    const [busy, setBusy] = React.useState(false);
    const [error, setError] = React.useState("");
    const [step, setStep] = React.useState(1);

    const state = useStoreTopics(["ui"]);

    async function handleConnect() {
      setError("");
      setBusy(true);
      try {
        const res = await sync.connectSlack({ userToken, appToken, rememberInKeychain: rememberKeychain });
        if (!res) return;
        if (res.missingScopes?.length) {
          showToast({
            message: `Connected to ${res.auth.teamName} (missing scopes: ${res.missingScopes.join(", ")})`,
            tone: "info",
          });
        } else {
          showToast({ message: `Connected to ${res.auth.teamName} (${res.channelCount} channels)`, tone: "success" });
        }
        setStep(2);
      } catch (err) {
        setError(String(err?.message || err));
      } finally {
        setBusy(false);
      }
    }

    if (step === 2 && state.mode === "live") {
      const channels = Object.values(state.channels)
        .filter((c) => !c.isIm && !c.isMpim)
        .sort((a, b) => a.name.localeCompare(b.name))
        .slice(0, 40);
      return h(
        "div",
        { className: "sib-scroll", style: { padding: compact ? 14 : 24 } },
        h(
          "div",
          { className: "sib-setup-wrap", style: { padding: 0 } },
          h("h2", { style: { margin: 0, fontSize: 18 } }, `Connected to ${state.workspace?.teamName}`),
          h(
            "p",
            { className: "sib-muted", style: { margin: 0 } },
            "Pick any channels to Follow in Briefing or Mute right away. You can adjust rules anytime.",
          ),
          h(
            "div",
            { className: "sib-step-card", style: { maxHeight: 320, overflowY: "auto" } },
            channels.map((ch) => {
              const rule = store.getChannelRule(ch.id);
              return h(
                "div",
                { key: ch.id, className: "sib-rule-row" },
                h("span", { style: { fontSize: 13.5, fontWeight: 500 } }, `#${ch.name}`),
                h(
                  "div",
                  { className: "sib-seg", role: "radiogroup", "aria-label": `Rule for #${ch.name}` },
                  [
                    [CHANNEL_RULES.FOLLOW, "Follow"],
                    [CHANNEL_RULES.ASKS, "Asks only"],
                    [CHANNEL_RULES.MUTE, "Mute"],
                  ].map(([val, lbl]) =>
                    h(
                      "button",
                      {
                        key: val,
                        type: "button",
                        role: "radio",
                        "aria-checked": rule === val,
                        onClick: () => store.setChannelRule(ch.id, val),
                      },
                      lbl,
                    ),
                  ),
                ),
              );
            }),
          ),
          h(
            "div",
            { className: "sib-row" },
            h(Btn, { variant: "prominent", onClick: () => setStep(1) }, "Open my Slack inbox"),
          ),
        ),
      );
    }

    const inputEl = (label, value, onValueChange, placeholder, description, optional = false) =>
      ui.Field && ui.Input
        ? h(
            ui.Field,
            { label, description, optional },
            h(ui.Input, { type: "password", value, onValueChange, placeholder }),
          )
        : h(
            "label",
            { style: { display: "flex", flexDirection: "column", gap: 4 } },
            h("span", { style: { fontSize: 13, fontWeight: 500 } }, label),
            h("input", {
              type: "password",
              value,
              onChange: (e) => onValueChange(e.target.value),
              placeholder,
              style: {
                padding: "8px 10px",
                borderRadius: 8,
                border: "1px solid var(--border-standard)",
                background: "var(--surface-panel)",
                color: "inherit",
              },
            }),
            description && h("span", { className: "sib-muted" }, description),
          );

    return h(
      "div",
      { className: "sib-scroll", style: { padding: compact ? 14 : 24 } },
      h(
        "div",
        { className: "sib-setup-wrap", style: { padding: compact ? 0 : undefined } },
        h(
          "div",
          { className: "sib-row", style: { gap: 10 } },
          h(icons.SlackMark, { size: 26 }),
          h(
            "div",
            null,
            h("h2", { style: { margin: 0, fontSize: 19, color: "var(--text-primary)" } }, "Connect Slack to Buzz"),
            h(
              "p",
              { className: "sib-muted", style: { margin: "2px 0 0" } },
              "Private to your Mac. Replies & reactions post as you only when you confirm.",
            ),
          ),
        ),
        h(
          "div",
          { className: "sib-step-card" },
          h("strong", { style: { fontSize: 14 } }, "1. Create your personal Slack App (pre-filled)"),
          h(
            "p",
            { className: "sib-muted", style: { margin: 0 } },
            "Opens Slack with every user scope (messages, reactions, custom emoji, search, pins, files), real-time user events, and Socket Mode pre-configured.",
          ),
          h(
            "div",
            { className: "sib-row" },
            h(
              Btn,
              {
                variant: "prominent",
                onClick: () =>
                  void sync.openExternalUrl(buildSlackManifestUrl(), { slackOnly: true }).catch(() => {
                    showToast({ message: "Couldn't open browser — copy the manifest JSON instead.", tone: "error" });
                  }),
              },
              h(
                "span",
                { className: "sib-row", style: { gap: 6 } },
                h(icons.ExternalIcon, { size: 14 }),
                "Create Slack App",
              ),
            ),
            h(
              Btn,
              { variant: "subtle", onClick: () => void copyText(formatSlackManifestJson(), "Slack App manifest") },
              h(
                "span",
                { className: "sib-row", style: { gap: 6 } },
                h(icons.CopyIcon, { size: 14 }),
                "Copy manifest JSON",
              ),
            ),
          ),
        ),
        h(
          "div",
          { className: "sib-step-card" },
          h("strong", { style: { fontSize: 14 } }, "2. Paste your tokens"),
          inputEl(
            "User OAuth Token",
            userToken,
            setUserToken,
            "xoxp-…",
            "From OAuth & Permissions → User OAuth Token. Never written to browser localStorage.",
          ),
          inputEl(
            "App-Level Token (for real-time Socket Mode)",
            appToken,
            setAppToken,
            "xapp-…",
            "From Basic Information → App-Level Tokens (scope: connections:write). Leave blank to sync via polling.",
            true,
          ),
          h(
            "label",
            { className: "sib-check-label" },
            h("input", {
              type: "checkbox",
              checked: rememberKeychain,
              onChange: (e) => setRememberKeychain(e.target.checked),
            }),
            "Remember tokens in macOS Keychain (uncheck for session-only in memory)",
          ),
          error && h("div", { className: "sib-banner-error", role: "alert" }, error),
          h(
            "div",
            { className: "sib-row", style: { paddingTop: 4 } },
            h(
              Btn,
              { variant: "prominent", loading: busy, disabled: !userToken.trim() || busy, onClick: handleConnect },
              "Connect Slack",
            ),
            h(Btn, { variant: "ghost", disabled: busy, onClick: () => sync.startDemoMode() }, "Try sample workspace"),
          ),
        ),
      ),
    );
  }

  function formatClockDuration(startedAt, endMs, { hideSubSecond = false } = {}) {
    if (!startedAt) return "";
    const secs = Math.max(0, Math.floor((endMs - startedAt) / 1000));
    if (hideSubSecond && secs < 1) return "";
    const mins = Math.floor(secs / 60);
    const rem = secs % 60;
    return `${mins}:${String(rem).padStart(2, "0")}`;
  }

  function hasNoteFindings(n) {
    return Boolean(n && (n.text || (Array.isArray(n.findings) && n.findings.length > 0)));
  }

  /** Renders inline `code` and **bold** cleanly as pure React nodes (zero raw HTML). */
  function renderRichInline(raw) {
    const s = String(raw || "");
    if (!s) return "";
    const out = [];
    const re = /(`[^`\n]+`|\*\*[^*\n]+\*\*)/g;
    let last = 0;
    let m;
    let key = 0;
    while ((m = re.exec(s)) !== null) {
      if (m.index > last) out.push(s.slice(last, m.index));
      const tok = m[0];
      if (tok.startsWith("`")) {
        out.push(h("code", { key: `c${key++}`, className: "sib-code" }, tok.slice(1, -1)));
      } else {
        out.push(h("strong", { key: `b${key++}` }, tok.slice(2, -2)));
      }
      last = re.lastIndex;
    }
    if (last < s.length) out.push(s.slice(last));
    return out.length === 1 && typeof out[0] === "string" ? out[0] : out;
  }

  function AnnotatedFigureText({ text, researchNotes, pulseUnmatched = false }) {
    const fig = verifyDraftFigures(text, researchNotes);
    if (!fig.active) return text;
    return fig.segments.map((seg, i) =>
      seg.type === "figure"
        ? h(
            "span",
            {
              key: i,
              className: seg.matched ? "sib-fig-match" : `sib-fig-unmatched${pulseUnmatched ? " sib-fig-pulse" : ""}`,
              title: seg.srLabel,
              "aria-label": seg.srLabel,
            },
            seg.text,
          )
        : h(React.Fragment, { key: i }, seg.text),
    );
  }

  // ── Unified Private Pane (side-by-side in wide windows, below pinned message in narrow panels) ──
  let splitShare = 0.5; // Slack's share of the two panes, kept while Buzz is open
  const askTexts = new Map(); // unsent private questions, so switching chats or expanding doesn't lose them
  const replacedReplies = new Map(); // what "Replace my reply" took out, until the new text is edited

  // A suggestion answers the chat and findings it was written from. Say when either has moved on.
  function suggestionStale(ask) {
    const pd = ask?.privateDraft;
    if (!pd) return "";
    if (pd.latestTs && ask.latestTs !== pd.latestTs) return "message";
    return ask.findingsUpdatedAfterDraft ? "research" : "";
  }

  function insertAtCursor(askId, textareaRef, snippet, { focus = true } = {}) {
    const cur = String(store.getWorkTarget(askId)?.draft || "");
    const el = textareaRef.current;
    const at = el && cur ? (el.selectionEnd ?? cur.length) : cur.length;
    const lead = at > 0 && !/\s$/.test(cur.slice(0, at)) ? " " : "";
    store.setDraft(askId, cur.slice(0, at) + lead + snippet + cur.slice(at));
    if (!focus) return;
    const pos = at + lead.length + snippet.length;
    requestAnimationFrame(() => {
      textareaRef.current?.focus();
      textareaRef.current?.setSelectionRange(pos, pos);
    });
  }

  function useResizableWidth(storageKey, defaultWidth, min, max) {
    const clamp = (w) => Math.round(Math.min(max, Math.max(min, w)));
    const [width, setWidthState] = React.useState(() => {
      if (typeof localStorage === "undefined") return defaultWidth;
      try {
        const saved = Number(localStorage.getItem(storageKey));
        return Number.isFinite(saved) && saved >= min ? clamp(saved) : defaultWidth;
      } catch {
        return defaultWidth;
      }
    });
    const setWidth = React.useCallback(
      (next) => {
        const v = clamp(next);
        setWidthState(v);
        if (typeof localStorage !== "undefined") {
          try {
            localStorage.setItem(storageKey, String(v));
          } catch {}
        }
      },
      [storageKey, min, max],
    );
    return [width, setWidth];
  }

  function ListDivider({ width, min, max, defaultWidth, label, onWidth }) {
    const ref = React.useRef(null);
    const dragRef = React.useRef(null);
    const applyClamped = (next) => {
      const parentWidth = ref.current?.parentElement?.getBoundingClientRect?.().width || 0;
      const effMax = parentWidth > 0 ? Math.max(min, Math.min(max, Math.floor(parentWidth - 340))) : max;
      onWidth(Math.min(effMax, Math.max(min, next)));
    };
    return h("div", {
      ref,
      className: "sib-divider sib-list-divider",
      role: "separator",
      tabIndex: 0,
      "aria-orientation": "vertical",
      "aria-label": label || "Resize sidebar",
      "aria-valuemin": min,
      "aria-valuemax": max,
      "aria-valuenow": Math.round(width),
      title: "Drag to resize · Double-click to reset",
      onDoubleClick: () => onWidth(defaultWidth),
      onKeyDown: (e) => {
        if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
        e.preventDefault();
        applyClamped(width + (e.key === "ArrowLeft" ? -16 : 16));
      },
      onPointerDown: (e) => {
        e.preventDefault();
        dragRef.current = { startX: e.clientX, startW: width };
        ref.current?.setPointerCapture?.(e.pointerId);
      },
      onPointerMove: (e) => {
        if (!dragRef.current || !ref.current?.hasPointerCapture?.(e.pointerId)) return;
        applyClamped(dragRef.current.startW + (e.clientX - dragRef.current.startX));
      },
      onPointerUp: () => {
        dragRef.current = null;
      },
      onPointerCancel: () => {
        dragRef.current = null;
      },
    });
  }

  function handleFormatKeyDown(e, { text, textareaRef, onChange, disabled }) {
    if (disabled || e.defaultPrevented || e.isComposing || e.nativeEvent?.isComposing) return false;
    if (!(e.metaKey || e.ctrlKey) || e.altKey) return false;
    const k = e.key.toLowerCase();
    let kind = "";
    if (!e.shiftKey && k === "b") kind = "bold";
    else if (!e.shiftKey && k === "i") kind = "italic";
    else if (e.shiftKey && k === "x") kind = "strike";
    else if (!e.shiftKey && k === "e") kind = "code";
    if (!kind) return false;
    e.preventDefault();
    e.stopPropagation();
    const el = textareaRef?.current;
    const res = applySlackFormat(text, el?.selectionStart ?? text.length, el?.selectionEnd ?? text.length, kind);
    onChange(res.text);
    requestAnimationFrame(() => {
      if (!textareaRef?.current) return;
      textareaRef.current.focus();
      textareaRef.current.setSelectionRange(res.selectionStart, res.selectionEnd);
    });
    return true;
  }

  function ComposerFormatBar({ text, onChange, textareaRef, state, disabled = false, previewOpen, onTogglePreview }) {
    const [popover, setPopover] = React.useState(""); // "" | "emoji" | "mention"
    const [query, setQuery] = React.useState("");
    const barRef = React.useRef(null);

    React.useEffect(() => {
      if (!popover) {
        setQuery("");
        return undefined;
      }
      const onPointerDown = (e) => {
        if (!barRef.current?.contains(e.target)) setPopover("");
      };
      const onKeyDown = (e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          setPopover("");
          textareaRef?.current?.focus();
        }
      };
      document.addEventListener("pointerdown", onPointerDown, true);
      document.addEventListener("keydown", onKeyDown, true);
      return () => {
        document.removeEventListener("pointerdown", onPointerDown, true);
        document.removeEventListener("keydown", onKeyDown, true);
      };
    }, [popover]);

    const apply = (kind) => {
      if (disabled) return;
      const el = textareaRef?.current;
      const res = applySlackFormat(text, el?.selectionStart ?? text.length, el?.selectionEnd ?? text.length, kind);
      onChange(res.text);
      requestAnimationFrame(() => {
        if (!textareaRef?.current) return;
        textareaRef.current.focus();
        textareaRef.current.setSelectionRange(res.selectionStart, res.selectionEnd);
      });
    };

    const insertToken = (token) => {
      if (disabled) return;
      const el = textareaRef?.current;
      const start = el?.selectionStart ?? text.length;
      const end = el?.selectionEnd ?? start;
      const before = text.slice(0, start);
      const after = text.slice(end);
      const lead = before && !/[\s(\[{]$/.test(before) ? " " : "";
      const trail = after && !/^\s/.test(after) ? " " : " ";
      const next = before + lead + token + trail + after;
      const pos = before.length + lead.length + token.length + trail.length;
      onChange(next);
      setPopover("");
      requestAnimationFrame(() => {
        if (!textareaRef?.current) return;
        textareaRef.current.focus();
        textareaRef.current.setSelectionRange(pos, pos);
      });
    };

    const q = query.trim().toLowerCase();
    const emojiChoices = React.useMemo(() => {
      if (popover !== "emoji") return [];
      const seen = new Set();
      const all = [];
      const add = (name) => {
        if (!name || seen.has(name)) return;
        seen.add(name);
        all.push(name);
      };
      if (!q) {
        for (const name of QUICK_REACTIONS) add(name);
        for (const name of ["wave", "tada", "sparkles", "rocket", "pray", "bulb", "warning", "memo", "checkered_flag", "100", "clap", "smile"]) {
          add(name);
        }
      }
      for (const name of Object.keys(state.customEmoji || {})) {
        if (!q || name.toLowerCase().includes(q)) add(name);
      }
      for (const name of Object.keys(STANDARD_EMOJI_MAP)) {
        if (!q || name.toLowerCase().includes(q)) add(name);
        if (all.length >= 64) break;
      }
      return all.slice(0, 64);
    }, [popover, q, state.customEmoji]);

    const mentionChoices = React.useMemo(() => {
      if (popover !== "mention") return [];
      return Object.values(state.users || {})
        .filter((u) => u && u.id && !u.isBot)
        .filter(
          (u) =>
            !q ||
            String(u.name || "").toLowerCase().includes(q) ||
            String(u.realName || "").toLowerCase().includes(q) ||
            String(u.handle || "").toLowerCase().includes(q),
        )
        .sort((a, b) => String(a.name || "").localeCompare(String(b.name || "")))
        .slice(0, 30);
    }, [popover, q, state.users]);

    const fmtBtn = (label, title, onClick, extra = {}) =>
      h(
        "button",
        {
          type: "button",
          className: "sib-format-btn",
          title,
          "aria-label": title,
          disabled,
          onClick,
          ...extra,
        },
        label,
      );

    return h(
      "div",
      { ref: barRef, className: "sib-format-bar", role: "toolbar", "aria-label": "Message formatting" },
      fmtBtn(h("strong", null, "B"), "Bold (⌘B)", () => apply("bold")),
      fmtBtn(h("em", null, "I"), "Italic (⌘I)", () => apply("italic")),
      fmtBtn(h("span", { style: { textDecoration: "line-through" } }, "S"), "Strikethrough (⌘⇧X)", () => apply("strike")),
      h("span", { className: "sib-format-sep", "aria-hidden": true }),
      fmtBtn("</>", "Inline code (⌘E)", () => apply("code"), { style: { fontFamily: "ui-monospace, monospace", fontSize: 11 } }),
      fmtBtn("{}", "Code block", () => apply("codeblock"), { style: { fontFamily: "ui-monospace, monospace", fontSize: 11 } }),
      fmtBtn("•", "Bulleted list", () => apply("bullet"), { style: { fontSize: 15 } }),
      fmtBtn("❝", "Quote", () => apply("quote")),
      fmtBtn("🔗", "Insert link", () => apply("link"), { style: { fontSize: 11.5 } }),
      h("span", { className: "sib-format-sep", "aria-hidden": true }),
      fmtBtn(h(icons.SmilePlusIcon, { size: 13 }), "Insert emoji", () => setPopover((p) => (p === "emoji" ? "" : "emoji")), {
        "aria-pressed": popover === "emoji" ? "true" : "false",
      }),
      fmtBtn("@", "Mention teammate", () => setPopover((p) => (p === "mention" ? "" : "mention")), {
        "aria-pressed": popover === "mention" ? "true" : "false",
      }),
      h("span", { className: "sib-grow" }),
      Boolean(String(text || "").trim()) &&
        onTogglePreview &&
        fmtBtn(previewOpen ? "Hide preview" : "Preview", "Preview formatted Slack message", onTogglePreview, {
          "aria-pressed": previewOpen ? "true" : "false",
          style: { fontWeight: 500, fontSize: 11.5, padding: "0 7px" },
        }),
      popover === "emoji" &&
        h(
          "div",
          { className: "sib-format-popover", role: "dialog", "aria-label": "Insert emoji" },
          h("input", {
            type: "text",
            autoFocus: true,
            className: "sib-emoji-filter",
            "aria-label": "Search emoji",
            placeholder: "Search emoji (e.g. rocket, thumbsup)…",
            value: query,
            onChange: (e) => setQuery(e.target.value),
          }),
          h(
            "div",
            { style: { display: "flex", flexWrap: "wrap", gap: 4 } },
            emojiChoices.map((name) =>
              h(
                "button",
                {
                  key: name,
                  type: "button",
                  className: "sib-format-btn",
                  title: `:${name}:`,
                  "aria-label": `:${name}:`,
                  onClick: () => insertToken(`:${name}:`),
                  style: { width: 28, height: 28, fontSize: 15 },
                },
                h(EmojiGlyph, { name, customEmoji: state.customEmoji }),
              ),
            ),
          ),
        ),
      popover === "mention" &&
        h(
          "div",
          { className: "sib-format-popover", role: "dialog", "aria-label": "Mention teammate" },
          h("input", {
            type: "text",
            autoFocus: true,
            className: "sib-emoji-filter",
            "aria-label": "Search teammates to mention",
            placeholder: "Search teammate…",
            value: query,
            onChange: (e) => setQuery(e.target.value),
          }),
          mentionChoices.length === 0
            ? h("span", { className: "sib-muted" }, "No matching teammates.")
            : mentionChoices.map((u) =>
                h(
                  "button",
                  {
                    key: u.id,
                    type: "button",
                    className: "sib-chan-row",
                    onClick: () => insertToken(`<@${u.id}>`),
                  },
                  h(UserAvatar, { name: u.name, src: u.avatar, size: "tiny" }),
                  h("span", { className: "sib-grow", style: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, u.name),
                  u.handle && h("span", { className: "sib-muted", style: { fontSize: 11.5 } }, `@${u.handle}`),
                ),
              ),
        ),
    );
  }

  function PaneDivider({ onShare }) {
    const ref = React.useRef(null);
    const [share, setShare] = React.useState(splitShare);
    const apply = (next) => {
      splitShare = Math.min(0.65, Math.max(0.4, next));
      setShare(splitShare);
      onShare(splitShare);
    };
    return h("div", {
      ref,
      className: "sib-divider",
      role: "separator",
      tabIndex: 0,
      "aria-orientation": "vertical",
      "aria-label": "Resize Slack and private work",
      "aria-valuemin": 40,
      "aria-valuemax": 65,
      "aria-valuenow": Math.round(share * 100),
      onDoubleClick: () => apply(0.5),
      onKeyDown: (e) => {
        if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
        e.preventDefault();
        apply(splitShare + (e.key === "ArrowLeft" ? -0.03 : 0.03));
      },
      onPointerDown: (e) => {
        e.preventDefault();
        ref.current.setPointerCapture(e.pointerId);
      },
      onPointerMove: (e) => {
        if (!ref.current.hasPointerCapture(e.pointerId)) return;
        const box = ref.current.parentElement.getBoundingClientRect();
        apply((e.clientX - box.left) / box.width);
      },
    });
  }

  function AnswerBody({ note, onInsert }) {
    const rows = Array.isArray(note.findings) ? note.findings : [];
    const metrics =
      rows.length > 0 && rows.every((r) => String(r.value || "").length <= 24 && !/[.!?]\s|\n/.test(String(r.value || "")));
    const add = (r) =>
      onInsert &&
      h(
        "span",
        { className: "sib-add" },
        h(IconBtn, {
          icon: h(icons.PlusIcon, { size: 14 }),
          label: `Add ${metrics ? r.value : "this"} to your reply`,
          onClick: () => onInsert(String(r.value || "").replace(/\*\*/g, "")),
        }),
      );
    return h(
      React.Fragment,
      null,
      rows.length > 0 &&
        h(
          "div",
          { className: metrics ? "sib-metrics" : "sib-answers" },
          rows.map((r, i) =>
            h(
              "div",
              { key: i, className: metrics ? "sib-metric" : "sib-answer" },
              h("span", { className: "sib-metric-label" }, renderRichInline(r.label)),
              h("span", { className: metrics ? "sib-metric-value" : "sib-finding-answer" }, renderRichInline(r.value)),
              add(r),
            ),
          ),
        ),
      note.text && h("div", { className: "sib-research-body" }, renderRichInline(note.text)),
      note.caveat && h("div", { className: "sib-muted" }, renderRichInline(note.caveat)),
      (note.sources?.length > 0 || note.range || note.asOf) &&
        h(
          "div",
          { className: "sib-muted sib-answer-source" },
          (note.sources || []).map((s, i) =>
            s.url
              ? h(
                  "a",
                  {
                    key: i,
                    href: s.url,
                    className: "sib-link",
                    onClick: (e) => {
                      e.preventDefault();
                      void sync.openExternalUrl(s.url).catch(() => {});
                    },
                  },
                  s.label,
                )
              : h("span", { key: i }, s.label),
          ),
          (note.range || note.asOf) &&
            h("span", null, [note.range, note.asOf && `as of ${note.asOf}`].filter(Boolean).join(", ")),
        ),
    );
  }

  const STARTERS = ["Summarize this chat", "Check the numbers", "Find past decisions"];
  const CHANNEL_STARTERS = ["Draft an update", "Check the numbers", "Summarize recent chat"];

  function PrivatePane({
    askId,
    textareaRef,
    askInputRef,
    compactPane = false,
    tight = false,
    onHide,
    onAfterInsert,
    onOpenDraftSettings,
  }) {
    const isChannel = isChannelWorkId(askId);
    const state = useStoreTopics(
      isChannel ? [`draft:${askId}`, `work:${askId}`, "channels", "ui"] : [`draft:${askId}`, `ask:${askId}`, "ui"],
    );
    const ask = store.getWorkTarget(askId);
    const noun = isChannel ? "message" : "reply";
    const starters = isChannel ? CHANNEL_STARTERS : STARTERS;
    const agents = useAgents();
    const bestiePk = useBestiePubkey();
    const [text, setTextState] = React.useState(() => askTexts.get(askId) || "");
    const setText = (v) => {
      askTexts.set(askId, v);
      setTextState(v);
    };
    const [agentKey, setAgentKey] = React.useState("");
    const [change, setChange] = React.useState(null);
    const [openTurns, setOpenTurns] = React.useState({});
    const [consent, setConsent] = React.useState(null);
    const [nowMs, setNowMs] = React.useState(() => Date.now());
    const scrollRef = React.useRef(null);
    const atEndRef = React.useRef(true);
    const notes = Array.isArray(ask?.researchNotes) ? ask.researchNotes : [];
    const job = ask?.draftJob || null;
    const drafting = job?.status === "running" || job?.status === "queued";
    const busy = drafting || notes.some((n) => n.status === "running");

    React.useEffect(() => {
      if (!busy) return undefined;
      setNowMs(Date.now());
      const id = setInterval(() => setNowMs(Date.now()), 1000);
      return () => clearInterval(id);
    }, [busy]);

    // Bring a new question or answer into view, from its start when it's taller than the pane.
    const print = notes.map((n) => `${n.id}:${n.status}:${n.startedAt}`).join("|");
    React.useLayoutEffect(() => {
      const el = scrollRef.current;
      const last = el && [...el.querySelectorAll("[data-turn]")].pop();
      if (!last) return;
      const top = el.scrollTop + last.getBoundingClientRect().top - el.getBoundingClientRect().top - 12;
      el.scrollTop = Math.min(el.scrollHeight - el.clientHeight, top);
      atEndRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 8;
    }, [print]);

    // A suggestion opening below must not cover the end of the answer (e.g. its source line).
    React.useEffect(() => {
      const el = scrollRef.current;
      if (!el) return undefined;
      const onScroll = () => {
        atEndRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 8;
      };
      const ro = new ResizeObserver(() => {
        if (atEndRef.current) el.scrollTop = el.scrollHeight;
      });
      ro.observe(el);
      el.addEventListener("scroll", onScroll, { passive: true });
      return () => {
        ro.disconnect();
        el.removeEventListener("scroll", onScroll);
      };
    }, []);

    if (!ask) return null;
    const pd = ask.sendState ? null : ask.privateDraft;
    const waiting = notes.find((n) => n.status === "needs-input");
    const defaultResearcher = agentBridge.resolveResearchAgent
      ? agentBridge.resolveResearchAgent("", state.defaultResearchAgentPubkey)
      : agents.find((a) => !isDrafter(a)) || agents[0];
    const agent =
      agents.find((a) => a.pubkey === (waiting?.agentPubkey || agentKey || notes[notes.length - 1]?.agentPubkey)) ||
      defaultResearcher ||
      agents[0];
    const seenPicker = new Set();
    const pickerAgents = [];
    for (const a of [
      bestiePk ? agents.find((x) => x.pubkey === bestiePk) : null,
      defaultResearcher,
      agent,
      ...agents.filter((x) => !isDrafter(x)),
    ]) {
      if (a && !seenPicker.has(a.pubkey)) {
        seenPicker.add(a.pubkey);
        pickerAgents.push(a);
      }
    }
    if (!pickerAgents.length) pickerAgents.push(...agents);
    const agentName = agent?.name || "Data analyst";
    const mine = notes.filter((n) => (n.agentPubkey || "") === (agent?.pubkey || ""));
    const current = waiting || [...mine].reverse().find((n) => n.status === "done");
    const drafter = agentBridge.resolveAgent(state.selectedAgentPubkey, { strict: false });
    const drafterName = drafter?.name || "Agent";
    const hasFindings = notes.some((n) => n.status === "done" && n.included !== false && hasNoteFindings(n));
    const reply = String(ask.draft || "").trim();
    const replaces = Boolean(reply && pd);
    const stale = suggestionStale(ask);
    const newest = getLatestIncomingMessage(ask, state.workspace?.userId || "");
    const newestName = (state.users[newest?.user]?.name || "Someone").split(" ")[0];

    const withConsent = (fn) =>
      state.mode === "demo" || state.agentConsentAccepted ? void fn() : setConsent(() => fn);
    const submit = () => {
      const q = text.trim();
      if (!q) return;
      withConsent(() => {
        const id = sync.startResearchJob(
          ask.id,
          current
            ? {
                brief: current.brief,
                preferredAgentPubkey: current.agentPubkey,
                existingNoteId: current.id,
                followUpAnswer: q,
              }
            : { brief: q, preferredAgentPubkey: agentKey || "" },
        );
        if (id) setText("");
      });
    };
    const draft = (opts, onStart) =>
      withConsent(() => {
        sync.startDraftJob(ask.id, { preferredAgentPubkey: drafter?.pubkey || "", separate: true, ...opts });
        setChange(null);
        onStart?.();
      });
    const update = () =>
      draft({
        mode: "rewrite",
        direction: "Keep this reply and change only what the newest message or findings affect.",
      });
    const insert = () => {
      if (!pd || ask.sendState) return;
      if (reply) replacedReplies.set(ask.id, { before: ask.draft, saved: pd });
      else replacedReplies.delete(ask.id);
      sync.cancelDraftJob(ask.id);
      store.acceptPrivateDraft(ask.id);
      onAfterInsert?.();
      const focusReply = () => {
        const el = textareaRef.current;
        if (!el) return false;
        el.focus();
        el.setSelectionRange(el.value.length, el.value.length);
        return true;
      };
      requestAnimationFrame(() => {
        if (!focusReply()) requestAnimationFrame(focusReply);
      });
    };
    const insertFigure = (v) => {
      insertAtCursor(ask.id, textareaRef, v, { focus: !compactPane });
      if (compactPane) showToast({ message: `Added “${v}” to your ${noun}`, tone: "info" });
    };

    const you = (q) =>
      h(
        "div",
        { className: "sib-turn-you", "data-turn": "" },
        h("span", { className: "sib-turn-q" }, q),
      );
    const agentHead = (n) =>
      h(
        "div",
        { className: "sib-row sib-turn-head" },
        h(UserAvatar, { name: n.agentName, size: "tiny", shape: "squircle" }),
        h("strong", null, n.agentName),
        n.status === "running" &&
          h("span", { className: "sib-shimmer" }, `Looking into it, ${formatClockDuration(n.startedAt, nowMs)}`),
        n.status === "queued" && h("span", { className: "sib-muted" }, "Queued"),
        n.status === "done" && n.included === false && h("span", { className: "sib-muted" }, "Left out of drafts"),
        h("span", { className: "sib-grow" }),
        (n.status === "running" || n.status === "queued") &&
          h(Btn, { variant: "ghost", onClick: () => sync.stopResearchJob(ask.id, n.id) }, "Stop"),
        n.status !== "running" &&
          n.status !== "queued" &&
          ui.Menu &&
          h(ui.Menu, {
            "aria-label": `Options for ${n.agentName}'s answer`,
            icon: h(icons.MoreHorizontalIcon, { size: 14 }),
            align: "end",
            items: [
              { label: "Check again", onSelect: () => withConsent(() => sync.retryResearchJob(ask.id, n.id)) },
              {
                label: n.included === false ? "Use in drafts" : "Leave out of drafts",
                onSelect: () => store.toggleResearchNoteIncluded(ask.id, n.id),
              },
              { label: "Remove", tone: "destructive", onSelect: () => store.removeResearchNote(ask.id, n.id) },
            ],
          }),
      );

    const timeline = notes.map((n) => {
      const past = n.transcript || [];
      const questions = [n.brief, ...past.map((t) => t.q)];
      return h(
        "div",
        { key: n.id, className: "sib-turns" },
        past.map((t, i) => {
          const key = `${n.id}:${i}`;
          const count = t.findings?.length || 0;
          return h(
            React.Fragment,
            { key },
            you(questions[i]),
            hasNoteFindings(t) &&
              h(
                "button",
                {
                  type: "button",
                  className: "sib-past",
                  "aria-expanded": Boolean(openTurns[key]),
                  onClick: () => setOpenTurns((p) => ({ ...p, [key]: !p[key] })),
                },
                h(openTurns[key] ? icons.ChevronDownIcon : icons.ChevronRightIcon, { size: 13 }),
                count
                  ? `Earlier answer: ${t.findings.map((r) => r.value).join(", ").slice(0, 60)}`
                  : `Earlier answer: ${String(t.text).slice(0, 60)}`,
              ),
            openTurns[key] && h("div", { className: "sib-turn-body" }, h(AnswerBody, { note: t })),
          );
        }),
        you(questions[questions.length - 1]),
        agentHead(n),
        h(
          "div",
          { className: "sib-turn-body" },
          n.status === "done" && h(AnswerBody, { note: n, onInsert: insertFigure }),
          n.status === "needs-input" && h("div", null, n.question || "I need one more detail to continue."),
          (n.status === "failed" || n.status === "stopped") &&
            h(
              "div",
              { className: "sib-row" },
              h("span", { className: "sib-muted" }, n.error || (n.status === "stopped" ? "Stopped." : "Couldn't finish.")),
              h(Btn, { variant: "subtle", onClick: () => withConsent(() => sync.retryResearchJob(ask.id, n.id)) }, "Try again"),
            ),
        ),
      );
    });

    const suggestLabel = !reply ? `Suggest ${noun}` : hasFindings ? `Add to ${noun}` : `Polish ${noun}`;
    const suggest = () => {
      const dir = text.trim();
      draft({ mode: !reply ? "draft" : hasFindings ? "rewrite" : "polish", direction: dir }, () => {
        if (dir) setText("");
      });
    };
    const askBox = h(
      "div",
      { className: "sib-askbox" },
      h("input", {
        ref: askInputRef,
        className: "sib-askbox-input",
        "aria-label": waiting ? `Answer ${agentName}` : "Private question or note",
        placeholder: waiting
          ? `Answer ${agentName}…`
          : pd || drafting
            ? `Ask ${agentName} ${current ? "a follow-up" : "a question"}…`
            : isChannel
              ? "Ask a question, or say what to write…"
              : "Ask a question, or say what to reply…",
        value: text,
        onChange: (e) => setText(e.target.value),
        onKeyDown: (e) => {
          if (e.nativeEvent.isComposing) return;
          if (e.key === "Enter") {
            e.preventDefault();
            e.stopPropagation();
            submit();
          } else if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            e.currentTarget.blur();
          }
        },
      }),
      h(
        "div",
        { className: "sib-row" },
        h(
          Btn,
          { variant: text.trim() ? "prominent" : "subtle", disabled: !text.trim(), title: "Ask privately (↵)", onClick: submit },
          waiting ? "Answer" : "Ask",
        ),
        !pd &&
          !drafting &&
          !ask.sendState &&
          !waiting &&
          h(
            Btn,
            { variant: "subtle", title: "Write a private suggestion (⌘J)", onClick: suggest },
            h("span", { className: "sib-row", style: { gap: 5 } }, h(icons.SparkleIcon, { size: 14 }), suggestLabel),
          ),
        h("span", { className: "sib-grow" }),
        ui.Menu &&
          pickerAgents.length > 0 &&
          !waiting &&
          h(ui.Menu, {
            "aria-label": `Research with ${agentName}. Choose another agent`,
            tooltip: "Choose who researches",
            label: agentName,
            icon: h(UserAvatar, { name: agentName, src: agent?.picture, size: "tiny", shape: "squircle" }),
            align: "end",
            items: [
              ...pickerAgents.map((a) => ({
                label: `${a.name}${a.pubkey === bestiePk ? " · Bestie" : ""}${a.pubkey === agent?.pubkey ? " ✓" : ""}`,
                onSelect: () => setAgentKey(a.pubkey),
              })),
              ...(onOpenDraftSettings ? [{ label: "Default researcher…", onSelect: onOpenDraftSettings }] : []),
            ],
          }),
      ),
    );

    const changeBox =
      change !== null &&
      h("input", {
        className: "sib-inline-input",
        autoFocus: true,
        "aria-label": "What to change",
        placeholder: "What should change? For example, add an ETA",
        value: change,
        onChange: (e) => setChange(e.target.value),
        onKeyDown: (e) => {
          if (e.nativeEvent.isComposing) return;
          if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            setChange(null);
          } else if (e.key === "Enter" && change.trim()) {
            e.preventDefault();
            e.stopPropagation();
            draft({ mode: "polish", direction: change.trim() });
          }
        },
      });

    let dock;
    if (ask.sendState) dock = null;
    else if (pd)
      dock = h(
        React.Fragment,
        null,
        h(
          "div",
          { className: "sib-row sib-turn-head" },
          h("strong", null, isChannel ? "Suggested message" : "Suggested reply"),
          h("span", { className: "sib-muted" }, pd.agentName || drafterName),
          drafting && h("span", { className: "sib-shimmer" }, "Updating…"),
        ),
        job?.status === "error" && h("div", { className: "sib-banner-error", role: "alert" }, job.error),
        stale &&
          !drafting &&
          h(
            "div",
            { className: "sib-stale", role: "status" },
            stale === "message" ? `${newestName} wrote again after this was written.` : "Your research changed after this was written.",
          ),
        h(
          "div",
          { className: "sib-suggestion", "data-stale": stale ? "" : undefined },
          h(AnnotatedFigureText, { text: pd.text, researchNotes: ask.researchNotes }),
        ),
        compactPane &&
          reply &&
          h(
            "details",
            { className: "sib-your-reply" },
            h("summary", null, isChannel ? "Your current message" : "Your current reply"),
            h("div", { className: "sib-your-reply-text" }, ask.draft),
          ),
        changeBox,
        h(
          "div",
          { className: "sib-row" },
          stale
            ? h(Btn, { variant: "prominent", disabled: drafting, onClick: update }, "Update suggestion")
            : h(
                "span",
                { "data-insert": "" },
                h(
                  Btn,
                  { variant: "prominent", disabled: drafting, title: `Put this in your Slack ${noun} (I)`, onClick: insert },
                  h(
                    "span",
                    { className: "sib-row", style: { gap: 5 } },
                    h(icons.BackIcon, { size: 14 }),
                    replaces ? `Replace my ${noun}` : "Insert",
                  ),
                ),
              ),
          ui.Menu &&
            h(ui.Menu, {
              label: "Change",
              align: "start",
              items: [
                ...(stale ? [{ label: replaces ? `Replace my ${noun} anyway` : "Insert anyway", onSelect: insert }] : []),
                { label: "Shorter", onSelect: () => draft({ mode: "polish", tone: "shorter" }) },
                { label: "Warmer", onSelect: () => draft({ mode: "polish", tone: "warmer" }) },
                { label: "More direct", onSelect: () => draft({ mode: "polish", tone: "direct" }) },
                { label: "Something else…", onSelect: () => setChange("") },
                ...(onOpenDraftSettings ? [{ label: "Writing voice…", onSelect: onOpenDraftSettings }] : []),
              ],
            }),
          h(
            Btn,
            {
              variant: "ghost",
              onClick: () => {
                sync.cancelDraftJob(ask.id);
                store.keepOriginalDraft(ask.id);
              },
            },
            "Discard",
          ),
        ),
      );
    else if (drafting)
      dock = h(
        "div",
        { className: "sib-row" },
        h(
          "span",
          { className: "sib-shimmer sib-grow" },
          job.status === "queued"
            ? `Waiting for ${job.agentName}`
            : `${job.agentName} is writing, ${formatClockDuration(job.startedAt, nowMs)}`,
        ),
        h(Btn, { variant: "ghost", onClick: () => sync.cancelDraftJob(ask.id) }, "Stop"),
      );
    else if (job?.status === "error") dock = h("div", { className: "sib-banner-error", role: "alert" }, job.error);

    return h(
      "section",
      { className: "sib-private", "aria-label": "Private work", "data-compact": compactPane ? "" : undefined },
      consent &&
        ui.Dialog &&
        h(ui.Dialog, {
          open: true,
          onOpenChange: (o) => !o && setConsent(null),
          title: "Share this Slack thread with your agents?",
          description:
            "Only this thread, your draft and a short summary of how you write go to the agent you choose, in a private Buzz DM. Nothing posts to Slack until you press Send.",
          actions: h(
            React.Fragment,
            null,
            h(Btn, { variant: "subtle", onClick: () => setConsent(null) }, "Cancel"),
            h(
              Btn,
              {
                variant: "prominent",
                onClick: () => {
                  const fn = consent;
                  setConsent(null);
                  store.acceptAgentConsent();
                  void fn();
                },
              },
              "Continue",
            ),
          ),
        }),
      h(
        "div",
        { className: "sib-pane-head" },
        h(icons.LockIcon, { size: 14 }),
        h("strong", null, "Private"),
        !tight && h("span", { className: "sib-muted" }, "Only you see this"),
        h("span", { className: "sib-grow" }),
        compactPane
          ? h(
              Btn,
              { variant: "subtle", size: "xs", onClick: onHide },
              h("span", { className: "sib-row", style: { gap: 4 } }, h(icons.BackIcon, { size: 13 }), "Conversation"),
            )
          : h(IconBtn, { icon: h(icons.CloseIcon, { size: 15 }), label: "Hide private pane", onClick: onHide }),
      ),
      h(
        "div",
        { ref: scrollRef, className: "sib-private-scroll", role: "log", "aria-label": "Research" },
        timeline,
        !notes.length &&
          h(
            "div",
            { className: "sib-row sib-starters" },
            starters.map((s) =>
              h(
                Btn,
                {
                  key: s,
                  variant: "outline-subtle",
                  onClick: () => {
                    setText(s);
                    askInputRef.current?.focus();
                  },
                },
                s,
              ),
            ),
          ),
      ),
      h("div", { className: "sib-private-ask" }, askBox),
      dock && h("div", { className: "sib-private-dock" }, dock),
    );
  }

  // ── Reply Composer (Subscribes ONLY to draft:<askId> + ask:<askId> — O(1) typing, NEVER aborts on switch!) ──
  function ReplyComposer({ askId, compact = false, textareaRef, onOpenPrivate }) {
    const state = useStoreTopics([`draft:${askId}`, `ask:${askId}`, "ui"]);
    const ask = state.asks[askId];
    const chosenAgent = agentBridge.resolveAgent(state.selectedAgentPubkey, {
      strict: state.mode !== "demo" && Boolean(state.selectedAgentPubkey),
    });
    const agentName = chosenAgent?.name || (state.selectedAgentPubkey ? "Choose agent" : "Agent");

    const [consentPending, setConsentPending] = React.useState(null);
    const [undoSecsLeft, setUndoSecsLeft] = React.useState(5);
    const [pulseUnmatched, setPulseUnmatched] = React.useState(false);
    const [previewOpen, setPreviewOpen] = React.useState(false);
    const dockRef = React.useRef(null);
    const reviewPreviewRef = React.useRef(null);
    const pulseTimerRef = React.useRef(null);

    React.useEffect(() => () => clearTimeout(pulseTimerRef.current), []);

    const ss = ask?.sendState;
    const draftJob = ask?.draftJob || null;
    const drafting = Boolean(draftJob && (draftJob.status === "running" || draftJob.status === "queued"));
    const phase = ss?.phase || "";

    // Keep keyboard focus inside this Slack surface when Review replaces the textarea so a second ⌘↵ sends.
    React.useEffect(() => {
      if (phase === "review" && document.activeElement === document.body) {
        dockRef.current?.closest?.(".sib-root")?.focus();
      }
    }, [phase]);

    React.useEffect(() => {
      if (ss?.phase !== "undo" || !ss.deadline) return undefined;
      const tick = () => setUndoSecsLeft(Math.max(1, Math.ceil((ss.deadline - Date.now()) / 1000)));
      tick();
      const id = setInterval(tick, 200);
      return () => clearInterval(id);
    }, [ss?.phase, ss?.deadline]);

    if (!ask) return null;

    const ch = state.channels[ask.channelId];
    const isDm = Boolean(ch?.isIm || ch?.isMpim);
    const whereLabel = isDm ? `Direct message with ${ch?.name || "teammate"}` : `#${ch?.name || ask.channelId}`;
    const hasThreadDestination = Boolean(ask.threadTs || !isDm);
    const rootMsg = ask.messages[0];
    const rootPreview = formatSlackPlainText(rootMsg?.text || "", {
      users: state.users,
      channels: state.channels,
      selfUserId: state.workspace?.userId || "",
    });
    const quotedRoot = rootPreview.length > 64 ? `${rootPreview.slice(0, 61)}…` : rootPreview;

    function runWithConsent(fn) {
      if (state.mode === "demo" || state.agentConsentAccepted) {
        void fn();
        return;
      }
      setConsentPending(() => fn);
    }

    function invokeAgent({ mode, tone = "default", overrideDir = "", agentPubkey = "", separate = false }) {
      sync.startDraftJob(ask.id, {
        mode,
        separate,
        tone,
        direction: overrideDir,
        preferredAgentPubkey: agentPubkey || state.selectedAgentPubkey || chosenAgent?.pubkey || "",
      });
    }

    function triggerSend() {
      const res = sync.sendAskReply(ask.id);
      if (!res.ok && res.reason) {
        showToast({ message: res.reason, tone: "info" });
      }
    }

    const consentDialog =
      consentPending &&
      (ui.Dialog
        ? h(ui.Dialog, {
            open: true,
            onOpenChange: (o) => {
              if (!o) setConsentPending(null);
            },
            title: `Share this Slack thread with ${agentName}?`,
            description:
              "Only this selected thread, your current draft and a short summary of how you write (message length, punctuation, emoji) are sent to your chosen agent in a private 1:1 Buzz DM (framed as untrusted data). Unrelated channels stay private, and nothing posts to Slack until you press Send.",
            actions: h(
              React.Fragment,
              null,
              h(Btn, { variant: "subtle", onClick: () => setConsentPending(null) }, "Cancel"),
              h(
                Btn,
                {
                  variant: "prominent",
                  onClick: () => {
                    const fn = consentPending;
                    setConsentPending(null);
                    store.acceptAgentConsent();
                    void fn();
                  },
                },
                `Continue with ${agentName}`,
              ),
            ),
          })
        : null);

    // Unconfirmed delivery ("Check Slack" — never auto-resends, no direct Send button!)
    if (ss?.phase === "unconfirmed") {
      return h(
        "div",
        { className: "sib-composer-dock" },
        h(
          "div",
          { className: "sib-banner-warn", role: "alert" },
          h(
            "div",
            { className: "sib-row", style: { gap: 6, fontWeight: 600 } },
            h(icons.AlertIcon, { size: 15 }),
            "Slack didn't confirm this reply",
          ),
          h(
            "div",
            { style: { fontSize: 12.5, lineHeight: 1.45 } },
            "It may have posted. It stays unresolved until you check, so the thread doesn't get the same reply twice.",
          ),
          h("div", { className: "sib-muted", style: { fontStyle: "italic" } }, `“${ss.text}”`),
          ss.checkStatus === "error" && ss.error && h("div", { className: "sib-banner-error" }, ss.error),
          h(
            "div",
            { className: "sib-row", style: { paddingTop: 2 } },
            h(
              Btn,
              {
                variant: "prominent",
                loading: ss.checkStatus === "checking",
                disabled: ss.checkStatus === "checking",
                onClick: () => void sync.checkUnconfirmedAsk(ask.id),
              },
              ss.checkStatus === "checking" ? "Checking Slack…" : "Check Slack",
            ),
            h(
              Btn,
              {
                variant: "subtle",
                disabled: ss.checkStatus === "checking",
                onClick: () => store.keepUnconfirmedForLater(ask.id),
              },
              "Keep for later",
            ),
            h(
              Btn,
              {
                variant: "ghost",
                onClick: () =>
                  void sync.openAskInSlack(ask).then((r) => {
                    if (r?.demo) showToast({ message: `Sample workspace: opens ${r.where} in Slack.`, tone: "info" });
                  }),
              },
              "Open in Slack",
            ),
          ),
        ),
      );
    }

    // 5-second local Undo countdown
    if (ss?.phase === "undo") {
      return h(
        "div",
        { className: "sib-composer-dock" },
        h(
          "div",
          { className: "sib-review-card" },
          h(
            "div",
            { className: "sib-row" },
            h(
              Btn,
              {
                variant: "prominent",
                onClick: (e) => {
                  if (!(e?.detail > 1)) store.undoSend(ask.id, ss.attemptId); // a double-click on Send must not undo it
                },
              },
              "Undo",
            ),
            h("strong", { style: { fontSize: 13.5 } }, `Sending to ${whereLabel} in ${undoSecsLeft}s…`),
          ),
          h(
            "div",
            { className: "sib-muted", style: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } },
            ss.text,
          ),
        ),
      );
    }

    // Posting to Slack
    if (ss?.phase === "posting") {
      return h(
        "div",
        { className: "sib-composer-dock" },
        h(
          "div",
          { className: "sib-review-card" },
          h("span", { className: "sib-shimmer" }, `Posting to ${whereLabel}…`),
        ),
      );
    }

    // Sent confirmation banner (1.5s)
    if (ss?.phase === "sent") {
      return h(
        "div",
        { className: "sib-composer-dock" },
        h(
          "div",
          { className: "sib-banner-success" },
          h(icons.CheckIcon, { size: 16 }),
          h("strong", null, `Sent to ${whereLabel}`),
        ),
      );
    }

    // Inline Review state (thread stays visible above!)
    if (ss?.phase === "review") {
      const guard = store.canSendNow(ask.id);
      const pending = ask.pendingReplies || [];
      const latestPending = pending[pending.length - 1];
      const pendingSender = latestPending ? state.users[latestPending.user]?.name || "Someone" : "";
      const destLabel = hasThreadDestination ? `${whereLabel} › thread: “${quotedRoot}”` : whereLabel;

      return h(
        "div",
        { ref: dockRef, className: "sib-composer-dock" },
        consentDialog,
        h(
          "div",
          { className: "sib-review-card" },
          h(
            "div",
            { className: "sib-review-grid" },
            h("span", { className: "sib-review-label" }, "To"),
            h(
              "span",
              { style: { color: "var(--text-primary)", fontWeight: 500 } },
              destLabel,
              ss.destination?.replyBroadcast && h("span", { className: "sib-muted" }, ` · also sends to ${whereLabel}`),
            ),
            h("span", { className: "sib-review-label" }, "As"),
            h("span", null, `${state.workspace?.displayName || "You"} in ${state.workspace?.teamName || "Slack"}`),
          ),
          h(
            "div",
            { ref: reviewPreviewRef, className: "sib-review-preview" },
            h(AnnotatedFigureText, { text: ss.text, researchNotes: ask.researchNotes, pulseUnmatched }),
          ),
          (() => {
            const fig = verifyDraftFigures(ss.text, ask.researchNotes);
            if (!fig.active) return null;
            const hasUnmatched = fig.unmatched.length > 0;
            const hasWarn = hasUnmatched || fig.stale;
            const headline =
              fig.total === 0
                ? "Built from your findings"
                : hasUnmatched
                  ? fig.unmatched.length === 1
                    ? `1 figure isn't in your findings: ${fig.unmatched[0]}`
                    : `${fig.unmatched.length} figures aren't in your findings: ${fig.unmatched.slice(0, 4).join(", ")}`
                  : fig.total === 1
                    ? "1 figure matches your findings"
                    : `All ${fig.total} figures match your findings`;
            const writerName = ask.lastWriterAgentName || "";
            const sourcePartsText = fig.sourceLineParts.length
              ? fig.sourceLineParts.join(" and ")
              : fig.builtFrom.join(", ");
            const sourceLine = `Built from ${sourcePartsText}.${writerName ? ` Written by ${writerName}.` : ""}${
              ask.handEditedAfterWriter ? ` You edited this after ${writerName || "the agent"} finished.` : ""
            }`;
            const jumpToUnmatched = () => {
              const target = reviewPreviewRef.current?.querySelector?.(".sib-fig-unmatched");
              target?.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
              clearTimeout(pulseTimerRef.current);
              setPulseUnmatched(true);
              pulseTimerRef.current = setTimeout(() => setPulseUnmatched(false), 1600);
            };
            return h(
              "div",
              { className: "sib-fig-check", "data-warn": hasWarn ? "true" : "false" },
              h(
                "div",
                { className: "sib-row", style: { justifyContent: "space-between", fontWeight: 600, gap: 8 } },
                h(
                  "span",
                  { style: { color: hasUnmatched ? "var(--text-warning)" : "var(--text-success)" } },
                  `● ${headline}`,
                ),
                hasUnmatched
                  ? h(Btn, { variant: "ghost", size: "xs", onClick: jumpToUnmatched }, "Show in draft")
                  : fig.latestAsOf && h("span", { className: "sib-muted" }, `as of ${fig.latestAsOf}`),
              ),
              fig.stale &&
                h(
                  "div",
                  { className: "sib-row", style: { justifyContent: "space-between", gap: 8 } },
                  h("span", { style: { color: "var(--text-warning)", fontWeight: 500, fontSize: 12 } }, fig.staleLabel),
                  h(
                    Btn,
                    {
                      variant: "ghost",
                      size: "xs",
                      onClick: () =>
                        runWithConsent(() => {
                          for (const nid of fig.staleNoteIds) sync.retryResearchJob(ask.id, nid);
                          store.returnToEdit(ask.id);
                        }),
                    },
                    "Refresh research",
                  ),
                ),
              h("div", { className: "sib-muted", style: { fontSize: 12 } }, sourceLine),
            );
          })(),
          ss.reviewPaused &&
            latestPending &&
            h(
              "div",
              { className: "sib-banner-warn", role: "alert" },
              h(
                "div",
                { className: "sib-row", style: { gap: 6, fontWeight: 600 } },
                h(icons.AlertIcon, { size: 15 }),
                `${pendingSender} replied while you were reviewing`,
              ),
              h(
                "div",
                { style: { fontSize: 13 } },
                `“${formatSlackPlainText(latestPending.text, { users: state.users, channels: state.channels, selfUserId: state.workspace?.userId })}”`,
              ),
              h(
                "div",
                { className: "sib-row" },
                h(
                  Btn,
                  {
                    variant: "prominent",
                    loading: drafting,
                    disabled: drafting,
                    onClick: () => runWithConsent(() => invokeAgent({ mode: "update" })),
                  },
                  h(
                    "span",
                    { className: "sib-row", style: { gap: 5 } },
                    h(icons.SparkleIcon, { size: 13 }),
                    `Update with ${agentName}`,
                  ),
                ),
                h(Btn, { variant: "subtle", onClick: () => store.returnToEdit(ask.id) }, "Edit my reply"),
                h(
                  Btn,
                  {
                    variant: "ghost",
                    onClick: () => {
                      sync.cancelDraftJob(ask.id);
                      store.acknowledgePendingAndUnpauseReview(ask.id, { includedPendingTs: pending.map((m) => m.ts) });
                    },
                  },
                  "Keep my reply",
                ),
              ),
            ),
          ss.error && h("div", { className: "sib-banner-error", role: "alert" }, ss.error),
          h(
            "div",
            { className: "sib-row" },
            h(
              Btn,
              {
                variant: "prominent",
                disabled: !guard.ok,
                title: guard.ok ? "Send to Slack (⌘↵)" : guard.reason,
                onClick: (e) => {
                  if (!(e?.detail > 1)) triggerSend(); // a double-click on Review must not send
                },
              },
              h(
                "span",
                { className: "sib-row", style: { gap: 6 } },
                h(icons.SendIcon, { size: 13 }),
                "Send to Slack",
                !compact && ui.KeyboardShortcut && h(ui.KeyboardShortcut, { text: "⌘↵", label: "Command Enter" }),
              ),
            ),
            h(Btn, { variant: "ghost", onClick: () => store.returnToEdit(ask.id) }, "Edit"),
            h("span", { className: "sib-muted" }, "You get 5 seconds to undo."),
          ),
        ),
      );
    }

    // Slack reply composer (Private research & suggestions live in PrivatePane)
    const hasDraft = Boolean(String(ask.draft || "").trim());
    const notes = Array.isArray(ask.researchNotes) ? ask.researchNotes : [];
    const hasFindings = notes.some((n) => n.status === "done" && n.included !== false && hasNoteFindings(n));

    return h(
      "div",
      { ref: dockRef, className: "sib-composer-dock" },
      consentDialog,
      h(
        "div",
        { className: "sib-composer-box" },
        h(ComposerFormatBar, {
          text: ask.draft || "",
          onChange: (next) => store.setDraft(ask.id, next),
          textareaRef,
          state,
          previewOpen,
          onTogglePreview: () => setPreviewOpen((v) => !v),
        }),
        previewOpen &&
          hasDraft &&
          h("div", { className: "sib-format-preview", role: "region", "aria-label": "Formatted preview" }, h(SlackText, { text: ask.draft, state })),
        h("textarea", {
          ref: textareaRef,
          className: "sib-textarea",
          "aria-label": "Slack reply",
          placeholder: `Reply to ${isDm ? ch?.name || "this message" : `#${ch?.name || "thread"}`} in Slack`,
          value: ask.draft,
          onChange: (e) => {
            store.setDraft(ask.id, e.target.value);
          },
          onKeyDown: (e) => {
            if (handleFormatKeyDown(e, { text: ask.draft || "", textareaRef, onChange: (next) => store.setDraft(ask.id, next) })) {
              return;
            }
            if (e.defaultPrevented || e.repeat || e.isComposing || e.nativeEvent?.isComposing) return;
            if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "j") {
              e.preventDefault();
              e.stopPropagation();
              runWithConsent(() => {
                onOpenPrivate?.();
                invokeAgent({ mode: hasDraft ? (hasFindings ? "rewrite" : "polish") : "draft", separate: true });
              });
            } else if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
              // STRICT: first ⌘Enter opens Review ONLY and stops propagation so it NEVER jumps straight to Undo!
              e.preventDefault();
              e.stopPropagation();
              if (hasDraft) store.openReview(ask.id);
            }
          },
        }),
        !isDm &&
          hasThreadDestination &&
          h(
            "label",
            { className: "sib-check-label" },
            h("input", {
              type: "checkbox",
              checked: Boolean(ask.replyBroadcast),
              onChange: (e) => store.setReplyBroadcast(ask.id, e.target.checked),
            }),
            `Also send to ${whereLabel}`,
          ),
        h(
          "div",
          { className: "sib-row" },
          h(
            Btn,
            {
              variant: hasDraft ? "prominent" : "subtle",
              disabled: !hasDraft,
              title: "Review before posting (⌘↵)",
              onClick: () => store.openReview(ask.id),
            },
            h(
              "span",
              { className: "sib-row", style: { gap: 5 } },
              "Review",
              hasDraft && !compact && ui.KeyboardShortcut && h(ui.KeyboardShortcut, { text: "⌘↵", label: "Command Enter" }),
            ),
          ),
          replacedReplies.get(ask.id)?.saved.text === ask.draft &&
            h(
              Btn,
              {
                variant: "ghost",
                title: "Put your own reply back",
                onClick: () => {
                  const { before, saved } = replacedReplies.get(ask.id);
                  replacedReplies.delete(ask.id);
                  store.setDraft(ask.id, before);
                  store.setPrivateDraft(ask.id, saved);
                  textareaRef.current?.focus();
                },
              },
              "Undo replace",
            ),
        ),
      ),
    );
  }

  // ── Ask Detail View (Subscribes ONLY to ask:<askId> + ui — never re-renders on draft keystrokes!) ──
  function AskDetail({
    wide = false,
    privateOpen = true,
    onSetPrivateOpen,
    narrowPrivateOpen = false,
    onSetNarrowPrivateOpen,
    askInputRef,
    listHidden,
    onToggleList,
    askId,
    compact,
    tightComposer = compact,
    onBack,
    positionText,
    onNext,
    textareaRef,
    onOpenDraftSettings,
  }) {
    const state = useStoreTopics(askId ? [`ask:${askId}`, "ui"] : ["ui"]);
    const ask = askId ? state.asks[askId] : null;
    const [showAllReplies, setShowAllReplies] = React.useState(false);
    const panesRef = React.useRef(null);
    const askScrollRef = React.useRef(null);
    const latestMsgRef = React.useRef(null);
    const atEndRef = React.useRef(true);
    const seenCountRef = React.useRef({ id: "", count: 0 });
    const [behind, setBehind] = React.useState(false);
    const slackCount = (ask?.messages?.length || 0) + (ask?.pendingReplies?.length || 0);
    const showNarrowPrivate = !wide && narrowPrivateOpen && !ask?.sendState;
    const slackVisible = wide || !showNarrowPrivate;

    const toEnd = () => {
      const el = askScrollRef.current;
      if (el) el.scrollTop = el.scrollHeight;
    };

    React.useEffect(() => {
      setShowAllReplies(false);
      if (askId) void sync.hydrateAskThread(askId);
    }, [askId]);

    // Keep the last Slack message in view when the reply box grows, a photo loads or a message arrives.
    React.useLayoutEffect(() => {
      const el = askScrollRef.current;
      if (!slackVisible || !el) return undefined;
      atEndRef.current = true;
      setBehind(false);
      toEnd();
      const onScroll = () => {
        atEndRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 8;
        if (atEndRef.current) setBehind(false);
      };
      const ro = new ResizeObserver(() => atEndRef.current && toEnd());
      ro.observe(el);
      if (el.firstElementChild) ro.observe(el.firstElementChild);
      el.addEventListener("scroll", onScroll, { passive: true });
      return () => {
        ro.disconnect();
        el.removeEventListener("scroll", onScroll);
      };
    }, [slackVisible, askId]);

    React.useLayoutEffect(() => {
      const prev = seenCountRef.current;
      seenCountRef.current = { id: askId, count: slackCount };
      if (!slackVisible) return;
      if (atEndRef.current) toEnd();
      else if (prev.id === askId && slackCount > prev.count) setBehind(true);
    }, [slackVisible, askId, slackCount]);

    // Dwell 700ms before quietly auto-drafting with Writer so rapid J/K skimming doesn't queue drafts!
    React.useEffect(() => {
      if (!askId || !ask || ask.status !== "open") return undefined;
      if (state.mode !== "live" || !state.agentConsentAccepted || state.autoDraftReplies === false) return undefined;
      const timer = setTimeout(() => {
        sync.maybeAutoDraftAsk?.(askId);
      }, 700);
      return () => clearTimeout(timer);
    }, [askId, ask?.latestTs, ask?.status, state.mode, state.agentConsentAccepted, state.autoDraftReplies]);

    if (!ask) {
      return h(
        "div",
        { className: "sib-detail-col", style: { alignItems: "center", justifyContent: "center", padding: 28 } },
        ui.EmptyState
          ? h(ui.EmptyState, {
              title: "You're all caught up",
              description: "New mentions, DMs, and replies in threads you're in will appear here automatically.",
              icon: h(icons.CheckIcon, { size: 22 }),
              frame: "none",
            })
          : h("p", { className: "sib-muted" }, "You're all caught up."),
      );
    }

    const ch = state.channels[ask.channelId];
    const isDm = Boolean(ch?.isIm || ch?.isMpim);
    const channelTitle = isDm ? ch?.name || "Direct message" : `#${ch?.name || ask.channelId}`;
    const selfUserId = state.workspace?.userId || "";
    const headlineMsg = getLatestIncomingMessage(ask, selfUserId);
    const sender = state.users[ask.latestUserId]?.name || state.users[headlineMsg?.user]?.name || "Teammate";
    const headlinePlain = formatSlackPlainText(headlineMsg?.text || "", {
      users: state.users,
      channels: state.channels,
      selfUserId,
    });
    const headline =
      headlinePlain ||
      (headlineMsg?.files?.length
        ? `Shared ${headlineMsg.files[0].title || headlineMsg.files[0].name}`
        : "Slack message");

    const snoozeItems = [
      { label: "In 1 hour", onSelect: () => sync.snoozeAskStoppingResearch(ask.id, Date.now() + 3600000) },
      {
        label: "Later today (4:00 PM)",
        onSelect: () => {
          const d = new Date();
          d.setHours(16, 0, 0, 0);
          if (d.getTime() <= Date.now()) d.setDate(d.getDate() + 1);
          sync.snoozeAskStoppingResearch(ask.id, d.getTime());
        },
      },
      {
        label: "Tomorrow, 9:00 AM",
        onSelect: () => {
          const d = new Date(Date.now() + 86400000);
          d.setHours(9, 0, 0, 0);
          sync.snoozeAskStoppingResearch(ask.id, d.getTime());
        },
      },
    ];

    const actionControls = h(
      "div",
      { className: "sib-row", style: { gap: 2 } },
      h(IconBtn, {
        icon: h(icons.BookmarkIcon, { size: 15, filled: ask.saved }),
        label: ask.saved ? "Remove bookmark" : "Save for later",
        pressed: ask.saved,
        onClick: () => store.toggleSaved(ask.id),
      }),
      h(IconBtn, {
        icon: h(icons.ExternalIcon, { size: 15 }),
        label: "Open in Slack",
        onClick: () =>
          void sync
            .openAskInSlack(ask)
            .then((res) => {
              if (res?.demo) {
                showToast({
                  message: `Sample workspace: in live Slack this opens ${res.where} at this exact thread.`,
                  tone: "info",
                });
              }
            })
            .catch(() => {
              showToast({ message: "Couldn't open Slack link", tone: "error" });
            }),
      }),
      onNext && h(IconBtn, { icon: h(icons.NextIcon, { size: 15 }), label: "Next ask (J)", onClick: onNext }),
    );

    const messageActions = h(
      "div",
      { className: "sib-row sib-msg-next" },
      ask.status === "done"
        ? h(Btn, { variant: "subtle", size: "xs", onClick: () => store.undoDoneOrSnooze(ask.id) }, "Reopen")
        : h(
            Btn,
            { variant: "subtle", size: "xs", title: "Mark done (E)", onClick: () => sync.clearAskDone(ask.id) },
            h("span", { className: "sib-row", style: { gap: 5 } }, h(icons.CheckIcon, { size: 13 }), "Done"),
          ),
      ui.Menu &&
        h(ui.Menu, { label: "Remind me", icon: h(icons.ClockIcon, { size: 14 }), items: snoozeItems, align: "start" }),
    );

    const allMsgs = ask.messages || [];
    let visibleIdx = allMsgs.map((_, i) => i);
    if (compact && !showAllReplies && allMsgs.length > 3) {
      const keep = new Set([0, allMsgs.length - 2, allMsgs.length - 1]);
      if (ask.reason === ASK_REASONS.THREAD) {
        for (let i = allMsgs.length - 1; i >= 0; i--) {
          if (allMsgs[i].user === selfUserId) {
            keep.add(i);
            break;
          }
        }
      }
      visibleIdx = [...keep].sort((a, b) => a - b);
    }

    const renderedMsgs = [];
    for (let vi = 0; vi < visibleIdx.length; vi++) {
      const idx = visibleIdx[vi];
      if (vi > 0 && idx > visibleIdx[vi - 1] + 1) {
        const hiddenCount = idx - visibleIdx[vi - 1] - 1;
        renderedMsgs.push(
          h(
            "button",
            {
              key: `gap-${idx}`,
              type: "button",
              className: "sib-expand-gap",
              onClick: () => setShowAllReplies(true),
            },
            `Show ${hiddenCount} more ${hiddenCount === 1 ? "reply" : "replies"}`,
          ),
        );
      }
      const m = allMsgs[idx];
      const isHighlighted = Boolean(headlineMsg && m.ts === headlineMsg.ts);
      renderedMsgs.push(
        h(SlackMessageRow, {
          key: m.ts,
          msg: m,
          channelId: ask.channelId,
          state,
          highlight: isHighlighted,
          rowRef: isHighlighted ? latestMsgRef : null,
          footer: isHighlighted ? messageActions : null,
        }),
      );
    }

    for (const pm of ask.pendingReplies || []) {
      renderedMsgs.push(
        h(SlackMessageRow, {
          key: `pending-${pm.ts}`,
          msg: pm,
          channelId: ask.channelId,
          state,
          pending: true,
        }),
      );
    }

    const notes = Array.isArray(ask.researchNotes) ? ask.researchNotes : [];
    const needsInput = notes.some((n) => n.status === "needs-input");
    const running = notes.some((n) => n.status === "running" || n.status === "queued");
    const drafting = ask.draftJob?.status === "running" || ask.draftJob?.status === "queued";
    const stale = suggestionStale(ask);
    const waited = formatWaitDuration(ask.latestTs);
    const statusSummary =
      ask.status === "done"
        ? "Done"
        : `${waited === "Just now" ? waited : `${isDm ? "Waiting" : `${sender} is waiting,`} ${waited}`}${ask.deadline ? `, ${ask.deadline}` : ""}`;
    const privateBtnLabel = needsInput
      ? "Question for you"
      : running
        ? "Researching…"
        : ask.privateDraft && stale
          ? "Update suggestion"
          : ask.privateDraft
            ? "Suggested reply"
            : drafting
              ? "Writing…"
              : "Private";

    if (wide) {
      const setShare = (v) => {
        panesRef.current?.style.setProperty("--slack-share", `${v}fr`);
        panesRef.current?.style.setProperty("--private-share", `${1 - v}fr`);
      };
      return h(
        "div",
        {
          ref: panesRef,
          className: "sib-panes",
          key: ask.id,
          "data-solo": privateOpen ? undefined : "",
          style: { "--slack-share": `${splitShare}fr`, "--private-share": `${1 - splitShare}fr` },
        },
        h(
          "section",
          { className: "sib-detail-col sib-slack-pane", "aria-label": `Slack, ${channelTitle}` },
          h(
            "div",
            { className: "sib-pane-head" },
            h(IconBtn, {
              icon: h(icons.PanelIcon, { size: 16 }),
              label: listHidden ? "Show inbox" : "Hide inbox",
              onClick: onToggleList,
            }),
            h("strong", null, channelTitle),
            h("span", { className: "sib-muted sib-grow" }, statusSummary),
            actionControls,
            !privateOpen &&
              h(
                Btn,
                { variant: "subtle", onClick: () => onSetPrivateOpen?.(true) },
                h("span", { className: "sib-row", style: { gap: 5 } }, h(icons.LockIcon, { size: 13 }), privateBtnLabel),
              ),
          ),
          h(
            "div",
            { className: "sib-scroll-wrap" },
            h("div", { ref: askScrollRef, className: "sib-ask-scroll" }, h("div", { className: "sib-msgs" }, ...renderedMsgs)),
            behind && h("div", { className: "sib-new-below" }, h(Btn, { variant: "outline-subtle", onClick: toEnd }, "New message below")),
          ),
          h(ReplyComposer, {
            askId: ask.id,
            compact: tightComposer,
            textareaRef,
            onOpenPrivate: () => onSetPrivateOpen?.(true),
          }),
        ),
        privateOpen && h(PaneDivider, { onShare: setShare }),
        privateOpen &&
          h(PrivatePane, {
            askId: ask.id,
            textareaRef,
            askInputRef,
            onOpenDraftSettings,
            onHide: () => onSetPrivateOpen?.(false),
          }),
      );
    }

    return h(
      "div",
      { className: "sib-detail-col sib-slack-pane", key: ask.id, "data-unified": "" },
      compact &&
        h(
          "div",
          { className: "sib-backbar" },
          h(
            Btn,
            { variant: "ghost", size: "xs", onClick: onBack },
            h("span", { className: "sib-row", style: { gap: 4 } }, h(icons.BackIcon, { size: 14 }), "Back to list"),
          ),
          positionText && h("span", { className: "sib-muted" }, positionText),
          h("span", { className: "sib-grow" }),
          actionControls,
        ),
      showNarrowPrivate
        ? h(
            React.Fragment,
            null,
            h(
              "div",
              { className: "sib-pinned-latest", role: "status", key: headlineMsg?.ts },
              h(
                "div",
                { className: "sib-row", style: { gap: 6 } },
                h(icons.SlackMark, { size: 14 }),
                h("strong", null, sender),
                !isDm && h("span", { className: "sib-muted" }, channelTitle),
                h("span", { className: "sib-muted" }, "Latest message"),
                stale === "message" && h("span", { className: "sib-tag-new" }, "New"),
              ),
              h("div", { className: "sib-pinned-body", tabIndex: 0 }, headline),
            ),
            h(PrivatePane, {
              askId: ask.id,
              textareaRef,
              askInputRef,
              compactPane: true,
              tight: tightComposer,
              onOpenDraftSettings,
              onAfterInsert: () => onSetNarrowPrivateOpen?.(false),
              onHide: () => {
                onSetNarrowPrivateOpen?.(false);
                requestAnimationFrame(() => textareaRef.current?.focus());
              },
            }),
          )
        : h(
            React.Fragment,
            null,
            h(
              "div",
              { className: "sib-pane-head" },
              h("strong", null, channelTitle),
              h("span", { className: "sib-muted sib-grow" }, tightComposer ? (ask.status === "done" ? "Done" : waited) : statusSummary),
              !compact && actionControls,
              !ask.sendState &&
                h(
                  Btn,
                  { variant: "subtle", size: "xs", onClick: () => onSetNarrowPrivateOpen?.(true) },
                  h("span", { className: "sib-row", style: { gap: 5 } }, h(icons.LockIcon, { size: 13 }), privateBtnLabel),
                ),
            ),
            h(
              "div",
              { className: "sib-scroll-wrap" },
              h("div", { ref: askScrollRef, className: "sib-ask-scroll" }, h("div", { className: "sib-msgs" }, ...renderedMsgs)),
              behind &&
                h("div", { className: "sib-new-below" }, h(Btn, { variant: "outline-subtle", onClick: toEnd }, "New message below")),
            ),
            h(ReplyComposer, {
              askId: ask.id,
              compact: tightComposer,
              textareaRef,
              onOpenPrivate: () => onSetNarrowPrivateOpen?.(true),
            }),
          ),
    );
  }

  // ── Memoized Virtualized Ask List Row ────────────────────────────────────────
  function QuickDoneRow({ ask, label, children, onDone }) {
    const host = React.useRef(null);
    const anchor = React.useRef(null);
    const [menuTs, setMenuTs] = React.useState("");
    const [pointed, setPointed] = React.useState(false);
    const safe =
      !ask.sendState &&
      !ask.unconfirmed &&
      !ask.draft?.trim() &&
      !ask.privateDraft &&
      !["running", "queued"].includes(ask.draftJob?.status) &&
      !ask.researchNotes?.some((n) => ["running", "queued", "needs-input"].includes(n.status));
    const clear = (ts) => {
      const current = store.getState().asks[ask.id];
      if (!safe || current?.status !== "open" || current.latestTs !== ts) return;
      sync.clearAskDone(ask.id);
      onDone(ask.id);
    };
    const open = (e) => {
      if (!ui.Menu || !safe) return;
      e.preventDefault();
      e.stopPropagation();
      const box = host.current.getBoundingClientRect();
      const x = e.clientX || box.left + box.width / 2,
        y = e.clientY || box.top + box.height / 2;
      setMenuTs(ask.latestTs);
      Object.assign(anchor.current.style, { left: x + "px", top: y - 13 + "px" });
      anchor.current.querySelector("button").click();
    };
    return h(
      "div",
      {
        ref: host,
        className: "done-host" + (safe ? " quick" : "") + (pointed ? " pointed" : ""),
        onPointerMove: () => setPointed(true),
        onPointerLeave: () => setPointed(false),
        onClickCapture: (e) => {
          if (e.detail > 1) {
            e.stopPropagation();
            e.preventDefault();
          }
        },
        "data-done": ask.id,
        onContextMenu: open,
        onKeyDown: (e) => {
          if (e.key === "Escape" && anchor.current?.querySelector('button[aria-expanded="true"]')) {
            e.preventDefault();
            e.stopPropagation();
            anchor.current.querySelector("button").click();
            host.current.querySelector("button").focus();
            return;
          }
          if (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) open(e);
        },
      },
      children,
      safe &&
        h(
          "span",
          { className: "done-inline" },
          h(
            Btn,
            { size: "sm", variant: "subtle", ariaLabel: "Mark " + label + " done", onClick: () => clear(ask.latestTs) },
            h("span", { className: "sib-row", style: { gap: 4 } }, h(icons.CheckIcon, { size: 15 }), "Done"),
          ),
        ),
      safe &&
        ui.Menu &&
        h(
          "span",
          { ref: anchor, className: "done-anchor", "aria-hidden": true },
          h(ui.Menu, {
            "aria-label": "Conversation options",
            items: [
              {
                label: "Mark done",
                disabled: menuTs !== ask.latestTs,
                description:
                  menuTs !== ask.latestTs
                    ? "New message. Read it first."
                    : ask.reason === ASK_REASONS.DM
                      ? "Returns on the next DM"
                      : "Move to Done in Buzz",
                onSelect: () => clear(menuTs),
              },
              {
                label: ask.saved ? "Remove bookmark" : "Save for later",
                description: "Keep in Needs you",
                onSelect: () => store.toggleSaved(ask.id),
              },
            ],
          }),
        ),
    );
  }

  const AskListRow = React.memo(function AskListRow({
    ask,
    channel,
    senderUser,
    selfUserId,
    users,
    channels,
    selected,
    onSelect,
    onDone,
  }) {
    const isDm = Boolean(channel?.isIm || channel?.isMpim);
    const senderName = senderUser?.name || "Teammate";
    const latest = getLatestIncomingMessage(ask, selfUserId);
    const plain =
      formatSlackPlainText(latest?.text || "", { users, channels, selfUserId }) ||
      (latest?.files?.length ? `Attachment: ${latest.files[0].title || latest.files[0].name}` : "");
    const staleSuggestion = suggestionStale(ask);
    const hasDraft = Boolean(ask.draft?.trim() || (ask.privateDraft?.text?.trim() && !staleSuggestion));
    const notes = Array.isArray(ask.researchNotes) ? ask.researchNotes : [];
    const needsInput = notes.some((n) => n.status === "needs-input");
    const isResearching = notes.some((n) => n.status === "running");
    const isDraftRunning = ask.draftJob?.status === "running";
    const isQueued = ask.draftJob?.status === "queued" || notes.some((n) => n.status === "queued");
    const hasJobFailure = ask.draftJob?.status === "error" || notes.some((n) => n.status === "failed");
    const hasDraftReady = Boolean(ask.privateDraft?.text?.trim()) && !isDraftRunning && !staleSuggestion;
    const hasFindings = notes.some((n) => n.status === "done" && n.included !== false && hasNoteFindings(n));

    // Amber is strictly reserved for Question for you; active background work stays neutral.
    const statusBadge = needsInput
      ? h("span", { className: "sib-tag-attention" }, "Question for you ")
      : isResearching
        ? h("span", { className: "sib-tag-working" }, "Researching ")
        : isDraftRunning
          ? h(
              "span",
              { className: "sib-tag-working" },
              ask.draftJob?.tone === "shorter"
                ? "Shortening "
                : ask.draftJob?.mode === "draft"
                  ? "Writing "
                  : "Refining ",
            )
          : isQueued
            ? h("span", { className: "sib-tag-working" }, "Queued ")
            : hasJobFailure
              ? h("span", { className: "sib-tag-draft" }, "Couldn't finish ")
              : staleSuggestion === "message"
                ? h("span", { className: "sib-tag-new" }, "New reply ")
                : hasDraftReady
                  ? h("span", { className: "sib-tag-ready" }, "Draft ready ")
                  : hasFindings
                    ? h("span", { className: "sib-tag-ready" }, "Findings ")
                    : null;

    const avatarBadge = ask.unconfirmed
      ? h("span", { className: "sib-avatar-badge", title: "Delivery unconfirmed" }, h(icons.AlertIcon, { size: 10 }))
      : hasDraft
        ? h("span", { className: "sib-avatar-badge", title: "Draft saved" }, h(icons.EditIcon, { size: 9 }))
        : ask.saved
          ? h(
              "span",
              { className: "sib-avatar-badge", title: "Saved" },
              h(icons.BookmarkIcon, { size: 9, filled: true }),
            )
          : undefined;

    const preview = h(
      "span",
      null,
      ask.unconfirmed && h("span", { className: "sib-tag-unconfirmed" }, "Unconfirmed "),
      statusBadge,
      ask.isNew && !ask.unconfirmed && !statusBadge && h("span", { className: "sib-tag-new" }, "New "),
      ask.deadline && h("span", { className: "sib-tag-deadline" }, `${ask.deadline} `),
      hasDraft && !hasDraftReady && !isDraftRunning && h("span", { className: "sib-tag-draft" }, "Draft "),
      hasDraft && staleSuggestion !== "message" ? ((!staleSuggestion && ask.privateDraft?.text) || ask.draft || plain).trim() : plain,
    );

    const source = h(
      "span",
      { className: "sib-source-inline" },
      h(ReasonIcon, { reason: ask.reason, size: 12 }),
      isDm ? "DM" : `#${channel?.name || ask.channelId}`,
    );

    if (ui.MessageListRow) {
      return h(
        QuickDoneRow,
        { ask, label: senderName, onDone },
        h(ui.MessageListRow, {
          avatar: h(UserAvatar, { name: senderName, src: senderUser?.avatar, size: "fill" }),
          avatarBadge,
          sender: senderName,
          source,
          time: h("span", { className: "done-when" }, formatSlackTime(ask.latestTs)),
          preview,
          unread: ask.isNew,
          selected,
          current: "true",
          onClick: () => onSelect(ask.id),
        }),
      );
    }

    return h(
      "button",
      { type: "button", className: "sib-snooze-row", onClick: () => onSelect(ask.id) },
      h("strong", null, senderName),
      h("span", { className: "sib-grow" }, plain),
    );
  });

  // ── Windowed Needs You List View (Subscribes ONLY to list + ui — O(1) DOM at 1,500 rows!) ──
  function AskList({ fullWidth, width, onSelectAsk }) {
    const state = useStoreTopics(["list", "ui"]);
    const scrollRef = React.useRef(null);
    const [scrollTop, setScrollTop] = React.useState(0);
    const [viewportHeight, setViewportHeight] = React.useState(700);

    React.useLayoutEffect(() => {
      const el = scrollRef.current;
      if (!el || typeof ResizeObserver === "undefined") return;
      const update = () => setViewportHeight(el.clientHeight || 700);
      update();
      const obs = new ResizeObserver(update);
      obs.observe(el);
      return () => obs.disconnect();
    }, []);

    const [lastDone, setLastDone] = React.useState(null);
    const recentlyDone = lastDone && state.asks[lastDone]?.status === "done";
    React.useEffect(() => {
      if (!lastDone) return;
      if (!recentlyDone) {
        setLastDone(null);
        return;
      }
      const timer = setTimeout(() => setLastDone(null), 7500);
      return () => clearTimeout(timer);
    }, [lastDone, recentlyDone]);
    function focusList() {
      requestAnimationFrame(() => {
        const el = scrollRef.current;
        if (!el) return;
        (
          el.querySelector('[data-done="' + store.getState().selectedAskId + '"] button') ||
          el.querySelector("[data-done] button") ||
          el.closest(".sib-root")
        )?.focus({ preventScroll: true });
      });
    }
    const filtered = store.getFilteredAsks();
    const snoozed = state.filterKind === "all" && !state.searchQuery.trim() ? store.getSnoozedAsks() : [];
    const progress = store.getProgressCounts();
    const selfUserId = state.workspace?.userId || "";

    const activeChannels = Object.values(state.channels)
      .filter((c) => !c.isIm && !c.isMpim && !store.isChannelMuted(c.id))
      .sort((a, b) => a.name.localeCompare(b.name));

    const filterLabels = {
      all: "All asks",
      dm: "Direct messages",
      mention: "Mentions",
      thread: "Thread replies",
      untagged: "Asked you without a tag",
      saved: "Saved",
    };
    const currentFilterLabel = state.filterKind.startsWith("channel:")
      ? `#${state.channels[state.filterKind.slice(8)]?.name || "channel"}`
      : filterLabels[state.filterKind] || "All asks";

    const filterItems = [
      ...Object.entries(filterLabels).map(([k, lbl]) => ({
        label: lbl + (state.filterKind === k ? " ✓" : ""),
        onSelect: () => store.setFilterKind(k),
      })),
      ...(activeChannels.length && ui.menuItemKinds ? [{ kind: "separator" }] : []),
      ...activeChannels.slice(0, 12).map((ch) => ({
        label: `#${ch.name}` + (state.filterKind === `channel:${ch.id}` ? " ✓" : ""),
        onSelect: () => store.setFilterKind(`channel:${ch.id}`),
      })),
    ];

    // Windowed slice for large inboxes (> 35 rows keeps DOM count tiny even at 1,500+ asks!)
    const useWindow = filtered.length > 35;
    const startIdx = useWindow ? Math.max(0, Math.floor(scrollTop / VIRTUAL_ROW_HEIGHT) - VIRTUAL_OVERSCAN) : 0;
    const visibleCount = useWindow
      ? Math.ceil((viewportHeight || 700) / VIRTUAL_ROW_HEIGHT) + VIRTUAL_OVERSCAN * 2
      : filtered.length;
    const endIdx = useWindow ? Math.min(filtered.length, startIdx + visibleCount) : filtered.length;
    const topSpacer = useWindow ? startIdx * VIRTUAL_ROW_HEIGHT : 0;
    const bottomSpacer = useWindow ? Math.max(0, (filtered.length - endIdx) * VIRTUAL_ROW_HEIGHT) : 0;
    const visibleRows = useWindow ? filtered.slice(startIdx, endIdx) : filtered;

    const remote = state.remoteSearch || {};
    const showRemoteMatches = Boolean(state.searchQuery.trim() && remote.query === state.searchQuery.trim());

    return h(
      "div",
      {
        className: `sib-list-col ${fullWidth ? "sib-full" : ""}`,
        "data-resizable": !fullWidth && width ? "true" : undefined,
        style: !fullWidth && width ? { width } : undefined,
      },
      h(
        "div",
        {
          className: "sib-search-wrap",
          onKeyDown: (e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.isComposing && state.searchQuery.trim()) {
              e.preventDefault();
              void sync.searchWorkspace(state.searchQuery);
            }
          },
        },
        ui.SearchField
          ? h(ui.SearchField, {
              value: state.searchQuery,
              onValueChange: (v) => store.setSearchQuery(v),
              label: "Search Slack",
              placeholder: "Search Slack",
              variant: "capsule",
            })
          : h("input", {
              type: "text",
              value: state.searchQuery,
              onChange: (e) => store.setSearchQuery(e.target.value),
              placeholder: "Search Slack",
            }),
        state.searchQuery.trim() &&
          h(
            "div",
            { className: "sib-row", style: { justifyContent: "space-between" } },
            h(
              Btn,
              {
                variant: "outline-subtle",
                size: "xs",
                loading: Boolean(remote.loading),
                onClick: () => void sync.searchWorkspace(state.searchQuery),
              },
              h(
                "span",
                { className: "sib-row", style: { gap: 4 } },
                h(icons.SearchIcon, { size: 12 }),
                "Search all of Slack",
              ),
            ),
            showRemoteMatches &&
              !remote.loading &&
              h("span", { className: "sib-muted" }, `${remote.matches.length} workspace matches`),
          ),
        h(
          "div",
          { className: "sib-filter-bar" },
          ui.Menu
            ? h(ui.Menu, {
                label: currentFilterLabel,
                icon: h(icons.FilterIcon, { size: 13 }),
                items: filterItems,
                align: "start",
              })
            : h("span", null, currentFilterLabel),
          recentlyDone
            ? h(
                "div",
                { className: "sib-row", role: "status" },
                "Moved to Done",
                h(
                  Btn,
                  {
                    size: "sm",
                    variant: "subtle",
                    onClick: () => {
                      store.undoDoneOrSnooze(lastDone);
                      focusList();
                    },
                  },
                  "Undo",
                ),
              )
            : h("span", null, `${progress.cleared} of ${progress.total} cleared`),
        ),
      ),
      h(
        "div",
        {
          ref: scrollRef,
          className: "sib-scroll",
          onScroll: useWindow ? (e) => setScrollTop(e.currentTarget.scrollTop) : undefined,
        },
        filtered.length === 0
          ? ui.EmptyState
            ? h(ui.EmptyState, {
                title: state.searchQuery || state.filterKind !== "all" ? "No matching Slack asks" : "You're caught up",
                description:
                  state.searchQuery || state.filterKind !== "all"
                    ? "Try Search all of Slack above, or clear your filter."
                    : "Mentions, DMs, and new replies in threads you're in will land here.",
                action:
                  state.searchQuery || state.filterKind !== "all"
                    ? h(
                        Btn,
                        {
                          variant: "subtle",
                          onClick: () => {
                            store.setSearchQuery("");
                            store.setFilterKind("all");
                          },
                        },
                        "Reset filter",
                      )
                    : undefined,
                frame: "none",
              })
            : h("p", { className: "sib-muted", style: { padding: 14 } }, "No matching Slack asks.")
          : h(
              React.Fragment,
              null,
              topSpacer > 0 && h("div", { style: { height: topSpacer, flexShrink: 0 } }),
              visibleRows.map((ask) =>
                h(AskListRow, {
                  key: ask.id,
                  ask,
                  version: store.getVersion(`ask:${ask.id}`),
                  channel: state.channels[ask.channelId],
                  senderUser: state.users[ask.latestUserId],
                  selfUserId,
                  users: state.users,
                  channels: state.channels,
                  selected: state.selectedAskId === ask.id,
                  onSelect: onSelectAsk,
                  onDone: (id) => {
                    setLastDone(id);
                    focusList();
                  },
                }),
              ),
              bottomSpacer > 0 && h("div", { style: { height: bottomSpacer, flexShrink: 0 } }),
            ),
        showRemoteMatches &&
          (remote.error
            ? h("div", { className: "sib-banner-error", style: { marginTop: 8 } }, remote.error)
            : remote.matches.length > 0 &&
              h(
                React.Fragment,
                null,
                h(
                  "div",
                  { className: "sib-snooze-head" },
                  h(icons.SearchIcon, { size: 12 }),
                  `Slack workspace results · ${remote.matches.length}`,
                ),
                remote.matches.map((m, idx) =>
                  h(
                    "button",
                    {
                      key: `${m.channelId}:${m.ts}:${idx}`,
                      type: "button",
                      className: "sib-snooze-row",
                      onClick: () => {
                        if (m.permalink) {
                          void sync.openSlackUrlInCompanion(m.permalink).then((ok) => {
                            if (!ok) {
                              store.openDirectThread(
                                m.channelId,
                                m.isIm ? "" : m.ts,
                                [{ ts: m.ts, user: m.user, text: m.text }],
                                { isDm: m.isIm || m.isMpim, why: "Opened from Slack search" },
                              );
                            }
                          });
                        }
                      },
                    },
                    h(
                      "strong",
                      { style: { flexShrink: 0 } },
                      m.isIm ? m.username || "DM" : `#${m.channelName || m.channelId}`,
                    ),
                    h(
                      "span",
                      {
                        className: "sib-grow",
                        style: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
                      },
                      formatSlackPlainText(m.text, { users: state.users, channels: state.channels, selfUserId }),
                    ),
                    h("span", { className: "sib-muted" }, formatSlackTime(m.ts)),
                  ),
                ),
              )),
        snoozed.length > 0 &&
          h(
            React.Fragment,
            null,
            h("div", { className: "sib-snooze-head" }, h(icons.ClockIcon, { size: 13 }), `Snoozed · ${snoozed.length}`),
            snoozed.map((ask) => {
              const senderName = state.users[ask.latestUserId]?.name || "Teammate";
              const latest = ask.messages[ask.messages.length - 1];
              const plain = formatSlackPlainText(latest?.text || "", {
                users: state.users,
                channels: state.channels,
                selfUserId,
              });
              return h(
                "button",
                {
                  key: ask.id,
                  type: "button",
                  className: "sib-snooze-row",
                  onClick: () => {
                    store.undoDoneOrSnooze(ask.id);
                    onSelectAsk(ask.id);
                  },
                },
                h(UserAvatar, { name: senderName, src: state.users[ask.latestUserId]?.avatar, size: "tiny" }),
                h(
                  "span",
                  {
                    className: "sib-grow",
                    style: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
                  },
                  plain,
                ),
                h("span", { className: "sib-muted" }, formatSnoozeLabel(ask.snoozedUntil)),
              );
            }),
          ),
      ),
    );
  }

  // ── Channels & DMs 1:1 Browser View (lives inside Slack tab — Buzz sidebar stays clean!) ──
  function ChannelDraftBadge({ draft }) {
    if (draft.phase === "posting") return h("span", { className: "sib-tag-working" }, "Sending");
    if (draft.phase) return h("span", { className: "sib-tag-unconfirmed" }, "Check Slack");
    return h("span", { className: "sib-tag-draft" }, "Draft");
  }

  function ChannelComposer({ channel, textareaRef, onOpenPrivate }) {
    const id = channel.id;
    const wid = channelWorkId(id);
    const state = useStoreTopics([`draft:channel:${id}`, `work:channel:${id}`, "ui"]);
    const draft = state.channelComposers[id];
    const work = store.getWorkTarget(wid);
    const text = draft?.text || "";
    const hasText = Boolean(text.trim());
    const busy = draft?.phase === "posting" || draft?.phase === "checking";
    const checking = draft?.phase === "checking" || draft?.phase === "unconfirmed";
    const destination = channel.isIm || channel.isMpim ? channel.name : `#${channel.name}`;
    const [previewOpen, setPreviewOpen] = React.useState(false);
    const [consentPending, setConsentPending] = React.useState(null);
    const notes = Array.isArray(work?.researchNotes) ? work.researchNotes : [];
    const hasFindings = notes.some((n) => n.status === "done" && n.included !== false && hasNoteFindings(n));
    const drafting = work?.draftJob?.status === "running" || work?.draftJob?.status === "queued";
    const chosenAgent = agentBridge.resolveAgent(state.selectedAgentPubkey, {
      strict: state.mode !== "demo" && Boolean(state.selectedAgentPubkey),
    });
    const agentName = chosenAgent?.name || "Agent";
    const send = () => void sync.submitChannelDraft(id);

    const runWithConsent = (fn) => {
      if (state.mode === "demo" || state.agentConsentAccepted) {
        void fn();
        return;
      }
      setConsentPending(() => fn);
    };

    const triggerDraftOrPolish = () => {
      runWithConsent(() => {
        onOpenPrivate?.();
        sync.startDraftJob(wid, {
          mode: hasText ? (hasFindings ? "rewrite" : "polish") : "draft",
          separate: true,
          preferredAgentPubkey: state.selectedAgentPubkey || chosenAgent?.pubkey || "",
        });
      });
    };

    return h(
      "div",
      { className: "sib-composer-dock" },
      consentPending &&
        ui.Dialog &&
        h(ui.Dialog, {
          open: true,
          onOpenChange: (o) => {
            if (!o) setConsentPending(null);
          },
          title: `Share ${destination} context with ${agentName}?`,
          description:
            "Only recent messages in this channel, your current draft, and a short summary of how you write are sent to your chosen agent in a private Buzz DM. Nothing posts to Slack until you press Send.",
          actions: h(
            React.Fragment,
            null,
            h(Btn, { variant: "subtle", onClick: () => setConsentPending(null) }, "Cancel"),
            h(
              Btn,
              {
                variant: "prominent",
                onClick: () => {
                  const fn = consentPending;
                  setConsentPending(null);
                  store.acceptAgentConsent();
                  void fn();
                },
              },
              `Continue with ${agentName}`,
            ),
          ),
        }),
      h(
        "div",
        { className: "sib-composer-box" },
        h(ComposerFormatBar, {
          text,
          onChange: (next) => store.setChannelComposer(id, next ? { text: next } : null),
          textareaRef,
          state,
          disabled: Boolean(draft?.phase),
          previewOpen,
          onTogglePreview: () => setPreviewOpen((v) => !v),
        }),
        previewOpen &&
          hasText &&
          h("div", { className: "sib-format-preview", role: "region", "aria-label": "Formatted preview" }, h(SlackText, { text, state })),
        h("textarea", {
          ref: textareaRef,
          className: "sib-textarea",
          "aria-label": `Message ${channel.name}`,
          placeholder: `Message ${destination} in Slack…`,
          value: text,
          readOnly: Boolean(draft?.phase),
          onChange: (e) => store.setChannelComposer(id, e.target.value ? { text: e.target.value } : null),
          onKeyDown: (e) => {
            if (
              handleFormatKeyDown(e, {
                text,
                textareaRef,
                disabled: Boolean(draft?.phase),
                onChange: (next) => store.setChannelComposer(id, next ? { text: next } : null),
              })
            ) {
              return;
            }
            if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "j") {
              e.preventDefault();
              e.stopPropagation();
              if (!e.repeat && !e.isComposing && !e.nativeEvent?.isComposing && !draft?.phase) triggerDraftOrPolish();
              return;
            }
            if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
              e.preventDefault();
              e.stopPropagation();
              if (!e.repeat && !e.isComposing && !e.nativeEvent?.isComposing && !draft?.phase) send();
            }
          },
        }),
        draft?.error && h("div", { className: "sib-banner-error", role: "alert" }, draft.error),
        h(
          "div",
          { className: "sib-row", style: { flexWrap: "wrap" } },
          !checking &&
            !busy &&
            h(
              Btn,
              {
                variant: "subtle",
                size: "xs",
                disabled: drafting,
                title: hasText ? "Polish or rewrite privately (⌘J)" : "Draft a message privately (⌘J)",
                onClick: triggerDraftOrPolish,
              },
              h(
                "span",
                { className: "sib-row", style: { gap: 4 } },
                h(icons.SparkleIcon, { size: 13 }),
                drafting ? "Writing…" : hasText ? (hasFindings ? "Add findings" : "Polish") : "Draft",
              ),
            ),
          !checking &&
            !busy &&
            h(
              Btn,
              {
                variant: "ghost",
                size: "xs",
                title: "Research or ask an agent privately before writing",
                onClick: () => onOpenPrivate?.(true),
              },
              h("span", { className: "sib-row", style: { gap: 4 } }, h(icons.LockIcon, { size: 12 }), "Research"),
            ),
          replacedReplies.get(wid)?.saved.text === text &&
            h(
              Btn,
              {
                variant: "ghost",
                size: "xs",
                title: "Put your previous message back",
                onClick: () => {
                  const { before, saved } = replacedReplies.get(wid);
                  replacedReplies.delete(wid);
                  store.setDraft(wid, before);
                  store.setPrivateDraft(wid, saved);
                  textareaRef?.current?.focus();
                },
              },
              "Undo replace",
            ),
          h(
            "span",
            { className: "sib-muted", role: "status", style: { flex: "1 1 110px", overflowWrap: "anywhere", textAlign: "right" } },
            checking
              ? "This may have posted. Check Slack before retrying."
              : busy
                ? `Sending to ${destination}…`
                : `Posts to ${destination}`,
          ),
          checking
            ? h(
                Btn,
                { variant: "prominent", loading: busy, disabled: busy, onClick: () => void sync.checkChannelDraft(id) },
                busy ? "Checking…" : "Check Slack",
              )
            : h(
                Btn,
                { variant: "prominent", loading: busy, disabled: !hasText || busy, onClick: send },
                h("span", { className: "sib-row", style: { gap: 5 } }, h(icons.SendIcon, { size: 13 }), "Send"),
              ),
        ),
      ),
    );
  }

  function readCollapsedSections(key) {
    if (typeof localStorage === "undefined") return {};
    try {
      const parsed = JSON.parse(localStorage.getItem(key) || "{}");
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      return {};
    }
  }

  function ChannelPrivateButton({ channelId, open, onToggle }) {
    useStoreTopics([`work:channel:${channelId}`, "ui"]);
    const work = store.getWorkTarget(channelWorkId(channelId));
    const notes = Array.isArray(work?.researchNotes) ? work.researchNotes : [];
    const label = notes.some((n) => n.status === "needs-input")
      ? "Question for you"
      : notes.some((n) => n.status === "running" || n.status === "queued")
        ? "Researching…"
        : work?.privateDraft
          ? "Suggested message"
          : work?.draftJob?.status === "running" || work?.draftJob?.status === "queued"
            ? "Writing…"
            : "Private";
    return h(
      Btn,
      {
        variant: open ? "outline-subtle" : "subtle",
        size: "xs",
        title: "Research, draft, or polish privately for this channel",
        onClick: onToggle,
      },
      h("span", { className: "sib-row", style: { gap: 5 } }, h(icons.LockIcon, { size: 13 }), label),
    );
  }

  function ChannelsView({ narrow, wide = false, onOpenDraftSettings }) {
    const state = useStoreTopics(["channels", "ui", "list"]);
    const [chanQuery, setChanQuery] = React.useState("");
    const [newDmOpen, setNewDmOpen] = React.useState(false);
    const [newDmQuery, setNewDmQuery] = React.useState("");
    const [mobileShowFeed, setMobileShowFeed] = React.useState(false);
    const [privateOpen, setPrivateOpen] = React.useState(false);
    const [listWidth, setListWidth] = useResizableWidth("sib.listWidth.v1:channels", 260, 200, 460);
    const collapseStorageKey = `sib.chanSections.v1:${store.getAccountKey()}`;
    const [collapsedSections, setCollapsedSections] = React.useState(() => readCollapsedSections(collapseStorageKey));
    const [expandedLimits, setExpandedLimits] = React.useState({});
    const newDmRef = React.useRef(null);
    const feedScrollRef = React.useRef(null);
    const lastScrollRef = React.useRef({ id: "", count: 0 });
    const chanTextareaRef = React.useRef(null);
    const chanAskInputRef = React.useRef(null);
    const chanPanesRef = React.useRef(null);

    React.useEffect(() => {
      setCollapsedSections(readCollapsedSections(collapseStorageKey));
      setExpandedLimits({});
    }, [collapseStorageKey]);

    const updateCollapsedSections = (updater) => {
      setCollapsedSections((prev) => {
        const next = typeof updater === "function" ? updater(prev) : updater;
        if (typeof localStorage !== "undefined") {
          try {
            localStorage.setItem(collapseStorageKey, JSON.stringify(next));
          } catch {}
        }
        return next;
      });
    };

    React.useEffect(() => {
      if (!newDmOpen) {
        setNewDmQuery("");
        return undefined;
      }
      const onPointerDown = (e) => {
        if (!newDmRef.current?.contains(e.target)) setNewDmOpen(false);
      };
      const onKeyDown = (e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          setNewDmOpen(false);
        }
      };
      document.addEventListener("pointerdown", onPointerDown, true);
      document.addEventListener("keydown", onKeyDown, true);
      return () => {
        document.removeEventListener("pointerdown", onPointerDown, true);
        document.removeEventListener("keydown", onKeyDown, true);
      };
    }, [newDmOpen]);

    const searching = Boolean(chanQuery.trim());
    const sections = organizeChannelSections(state.channels, {
      isMuted: (id) => store.isChannelMuted(id),
      query: chanQuery,
      channelHistory: state.channelHistory,
      asks: state.asks,
      channelComposers: state.channelComposers,
    });
    const visibleChannels = sections.flatMap((s) => s.channels);
    const allCollapsed = sections.length > 0 && sections.every((s) => Boolean(collapsedSections[s.id]));

    const activeId =
      state.browseChannelId && state.channels[state.browseChannelId] && !store.isChannelMuted(state.browseChannelId)
        ? state.browseChannelId
        : visibleChannels[0]?.id || null;
    const activeCh = activeId ? state.channels[activeId] : null;
    const messages = activeId ? state.channelHistory[activeId] || [] : [];
    const pinnedSet = new Set(activeId ? state.pinsByChannel[activeId] || [] : []);

    React.useEffect(() => {
      if (activeId && state.mode === "live" && !state.channelHistory[activeId]) {
        void sync.loadChannelHistory(activeId);
      }
    }, [activeId, state.mode]);

    // Auto-scroll channel feed to the latest message when switching channels or receiving new messages.
    React.useEffect(() => {
      const el = feedScrollRef.current;
      if (!el || !activeId) return;
      const prev = lastScrollRef.current;
      const switched = prev.id !== activeId;
      const grew = !switched && messages.length > prev.count;
      lastScrollRef.current = { id: activeId, count: messages.length };
      if (switched || grew) {
        el.scrollTop = el.scrollHeight;
      }
    }, [activeId, messages.length]);

    const dmQueryLower = newDmQuery.trim().toLowerCase();
    const dmCandidates = Object.values(state.users)
      .filter((u) => u.id && u.id !== state.workspace?.userId && !u.isBot)
      .filter(
        (u) =>
          !dmQueryLower ||
          String(u.name || "")
            .toLowerCase()
            .includes(dmQueryLower) ||
          String(u.realName || "")
            .toLowerCase()
            .includes(dmQueryLower) ||
          String(u.handle || "")
            .toLowerCase()
            .includes(dmQueryLower),
      )
      .sort((a, b) => a.name.localeCompare(b.name));
    const shownDmCandidates = dmCandidates.slice(0, 35);

    const renderChannelRow = (ch) => {
      const dmUser = ch.isIm && ch.userId ? state.users[ch.userId] : null;
      return h(
        "button",
        {
          key: ch.id,
          type: "button",
          className: "sib-chan-row",
          "data-selected": ch.id === activeId ? "true" : "false",
          onClick: () => {
            store.setBrowseChannel(ch.id);
            setMobileShowFeed(true);
            if (state.mode === "live") void sync.loadChannelHistory(ch.id);
          },
        },
        ch.isIm
          ? h(UserAvatar, { name: dmUser?.name || ch.name, src: dmUser?.avatar, size: "tiny" })
          : ch.isMpim
            ? h(icons.UsersIcon, { size: 14 })
            : h(icons.HashIcon, { size: 14 }),
        h(
          "span",
          { className: "sib-grow", style: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } },
          ch.name,
        ),
        state.channelComposers[ch.id] && h(ChannelDraftBadge, { draft: state.channelComposers[ch.id] }),
        ch.isPrivate && !ch.isIm && !ch.isMpim && h(icons.LockIcon, { size: 11 }),
      );
    };

    const showList = !narrow || !mobileShowFeed;
    const showFeed = !narrow || mobileShowFeed;
    const activeWorkId = activeCh ? channelWorkId(activeCh.id) : "";
    const openPrivate = (focusAsk = false) => {
      setPrivateOpen(true);
      if (focusAsk) {
        requestAnimationFrame(() => chanAskInputRef.current?.focus());
      }
    };

    const channelFeedPane = h(
      "div",
      { className: "sib-detail-col" },
      activeCh &&
        h(
          "div",
          { className: "sib-backbar" },
          narrow &&
            h(
              Btn,
              { variant: "ghost", size: "xs", onClick: () => setMobileShowFeed(false) },
              h("span", { className: "sib-row", style: { gap: 4 } }, h(icons.BackIcon, { size: 14 }), "Channels"),
            ),
          activeCh.isIm || activeCh.isMpim ? h(icons.DmIcon, { size: 15 }) : h(icons.HashIcon, { size: 15 }),
          h("strong", { style: { fontSize: 14 } }, activeCh.name),
          h("span", { className: "sib-grow" }),
          h(ChannelPrivateButton, {
            channelId: activeCh.id,
            open: privateOpen,
            onToggle: () => setPrivateOpen((v) => !v),
          }),
          messages.length > 0 &&
            h(
              Btn,
              {
                variant: "ghost",
                size: "xs",
                onClick: () => void sync.markChannelRead(activeCh.id, messages[messages.length - 1].ts),
              },
              h(
                "span",
                { className: "sib-row", style: { gap: 4 } },
                h(icons.CheckIcon, { size: 13 }),
                "Mark read in Slack",
              ),
            ),
          state.mode === "live" &&
            h(IconBtn, {
              icon: h(icons.RefreshIcon, { size: 14 }),
              label: "Refresh channel",
              onClick: () => void sync.loadChannelHistory(activeCh.id),
            }),
        ),
      h(
        "div",
        { ref: feedScrollRef, className: "sib-ask-scroll" },
        !activeCh
          ? h("p", { className: "sib-muted" }, "Select a channel or direct message.")
          : messages.length === 0
            ? h("p", { className: "sib-muted" }, "No messages loaded in this channel yet.")
            : h(
                "div",
                { className: "sib-thread-card" },
                messages.map((m) =>
                  h(SlackMessageRow, {
                    key: m.ts,
                    msg: m,
                    channelId: activeCh.id,
                    state,
                    pinned: pinnedSet.has(m.ts),
                    onOpenThread: (msg) => {
                      const isDmCh = Boolean(activeCh.isIm || activeCh.isMpim);
                      const targetThreadTs = msg.threadTs || (!isDmCh || msg.replyCount > 0 ? msg.ts : "");
                      const existingAsk = Object.values(state.asks).find(
                        (a) =>
                          a.channelId === activeCh.id &&
                          (targetThreadTs
                            ? a.threadTs === targetThreadTs || a.rootTs === targetThreadTs
                            : !a.threadTs && isDmCh),
                      );
                      if (existingAsk) {
                        store.selectAsk(existingAsk.id, { openDetail: true });
                        void sync.hydrateAskThread(existingAsk.id, { force: true });
                        return;
                      }
                      const openedId = store.openDirectThread(activeCh.id, targetThreadTs, [msg], {
                        isDm: isDmCh,
                        why: "Opened from channel",
                      });
                      if (openedId) void sync.hydrateAskThread(openedId, { force: true });
                    },
                    onTogglePin: (msg, wasPinned) =>
                      void sync.togglePin({ channelId: activeCh.id, ts: msg.ts, pinned: wasPinned }),
                  }),
                ),
              ),
      ),
      activeCh &&
        h(ChannelComposer, {
          key: activeId,
          channel: activeCh,
          textareaRef: chanTextareaRef,
          onOpenPrivate: openPrivate,
        }),
    );

    const setChanShare = (v) => {
      chanPanesRef.current?.style.setProperty("--slack-share", `${v}fr`);
      chanPanesRef.current?.style.setProperty("--private-share", `${1 - v}fr`);
    };

    return h(
      "div",
      { className: "sib-split" },
      showList &&
        h(
          "div",
          {
            className: `sib-list-col ${narrow ? "sib-full" : ""}`,
            "data-resizable": !narrow ? "true" : undefined,
            style: { width: narrow ? "100%" : listWidth },
          },
          h(
            "div",
            { className: "sib-search-wrap" },
            ui.SearchField
              ? h(ui.SearchField, {
                  value: chanQuery,
                  onValueChange: setChanQuery,
                  label: "Filter channels and DMs",
                  placeholder: "Jump to channel or DM…",
                  variant: "capsule",
                })
              : h("input", {
                  type: "text",
                  value: chanQuery,
                  onChange: (e) => setChanQuery(e.target.value),
                  placeholder: "Jump to channel or DM…",
                }),
            h(
              "div",
              { className: "sib-row", style: { justifyContent: "space-between", gap: 4 } },
              h(
                "span",
                { className: "sib-muted", style: { whiteSpace: "nowrap" } },
                sections.length > 1 && !searching
                  ? `${visibleChannels.length} chats`
                  : `${visibleChannels.length} channels & DMs`,
              ),
              h(
                "div",
                { className: "sib-row", style: { gap: 2 } },
                sections.length > 1 &&
                  !searching &&
                  h(
                    Btn,
                    {
                      variant: "ghost",
                      size: "xs",
                      onClick: () => {
                        if (allCollapsed) {
                          updateCollapsedSections({});
                        } else {
                          const next = {};
                          for (const s of sections) next[s.id] = true;
                          updateCollapsedSections(next);
                        }
                      },
                    },
                    allCollapsed ? "Expand" : "Collapse",
                  ),
                h(
                  Btn,
                  { variant: "ghost", size: "xs", onClick: () => setNewDmOpen((v) => !v) },
                  h("span", { className: "sib-row", style: { gap: 4 } }, h(icons.PlusIcon, { size: 12 }), "New DM"),
                ),
              ),
            ),
            newDmOpen &&
              h(
                "div",
                {
                  ref: newDmRef,
                  className: "sib-step-card",
                  style: { padding: 8, maxHeight: 230, overflowY: "auto", gap: 4 },
                },
                h(
                  "div",
                  { className: "sib-row", style: { justifyContent: "space-between", paddingBottom: 2 } },
                  h("span", { className: "sib-muted", style: { fontWeight: 550 } }, "Start a DM"),
                  h(
                    "button",
                    {
                      type: "button",
                      className: "sib-emoji-close",
                      "aria-label": "Close new DM picker",
                      title: "Close (Esc)",
                      onClick: () => setNewDmOpen(false),
                    },
                    h(icons.CloseIcon, { size: 13 }),
                  ),
                ),
                h("input", {
                  type: "text",
                  autoFocus: true,
                  className: "sib-inline-input",
                  "aria-label": "Search teammates",
                  value: newDmQuery,
                  placeholder: "Search teammates by name…",
                  onChange: (e) => setNewDmQuery(e.target.value),
                }),
                shownDmCandidates.length === 0
                  ? h(
                      "span",
                      { className: "sib-muted" },
                      dmQueryLower ? "No matching teammates." : "No teammates loaded yet.",
                    )
                  : shownDmCandidates.map((u) =>
                      h(
                        "button",
                        {
                          key: u.id,
                          type: "button",
                          className: "sib-chan-row",
                          onClick: () => {
                            setNewDmOpen(false);
                            void sync.startDirectMessage(u.id).then(() => setMobileShowFeed(true));
                          },
                        },
                        h(UserAvatar, { name: u.name, src: u.avatar, size: "tiny" }),
                        h(
                          "span",
                          { style: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } },
                          u.name,
                        ),
                      ),
                    ),
                dmCandidates.length > shownDmCandidates.length &&
                  h(
                    "span",
                    { className: "sib-muted", style: { padding: "2px 8px", fontSize: 11.5 } },
                    `Type to filter ${dmCandidates.length} teammates…`,
                  ),
              ),
          ),
          h(
            "div",
            { className: "sib-scroll" },
            sections.length === 0
              ? h("div", { className: "sib-muted", style: { padding: "12px 10px" } }, "No matching channels or DMs.")
              : sections.map((sec) => {
                  const isCollapsed = !searching && Boolean(collapsedSections[sec.id]);
                  const hasCap = !searching && sec.defaultLimit > 0 && sec.channels.length > sec.defaultLimit;
                  const isExpandedMore = Boolean(expandedLimits[sec.id]);
                  let shown = sec.channels;
                  if (hasCap && !isExpandedMore) {
                    shown = sec.channels.slice(0, sec.defaultLimit);
                    if (activeId && !shown.some((c) => c.id === activeId)) {
                      const activeInSec = sec.channels.find((c) => c.id === activeId);
                      if (activeInSec) shown = [...shown, activeInSec];
                    }
                  }
                  const hiddenCount = sec.channels.length - shown.length;
                  return h(
                    React.Fragment,
                    { key: sec.id },
                    h(
                      "button",
                      {
                        type: "button",
                        className: "sib-chan-section-btn",
                        "aria-expanded": isCollapsed ? "false" : "true",
                        "data-section-id": sec.id,
                        onClick: () =>
                          updateCollapsedSections((prev) => {
                            const next = { ...prev };
                            if (next[sec.id]) delete next[sec.id];
                            else next[sec.id] = true;
                            return next;
                          }),
                      },
                      isCollapsed
                        ? h(icons.ChevronRightIcon, { size: 12 })
                        : h(icons.ChevronDownIcon, { size: 12 }),
                      h(
                        "span",
                        { style: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } },
                        sec.label,
                      ),
                      h("span", { className: "sib-chan-section-count" }, String(sec.channels.length)),
                    ),
                    !isCollapsed && shown.map(renderChannelRow),
                    !isCollapsed &&
                      hasCap &&
                      (hiddenCount > 0 || isExpandedMore) &&
                      h(
                        "button",
                        {
                          type: "button",
                          className: "sib-chan-more-btn",
                          onClick: () =>
                            setExpandedLimits((prev) => ({ ...prev, [sec.id]: !prev[sec.id] })),
                        },
                        isExpandedMore
                          ? "Show fewer"
                          : `Show ${hiddenCount} more ${sec.kind === "dm" ? "DMs" : "group DMs"}`,
                      ),
                  );
                }),
          ),
        ),
      !narrow &&
        showList &&
        showFeed &&
        h(ListDivider, {
          width: listWidth,
          min: 200,
          max: 460,
          defaultWidth: 260,
          label: "Resize channels list",
          onWidth: setListWidth,
        }),
      showFeed &&
        (wide && activeCh && privateOpen
          ? h(
              "div",
              {
                ref: chanPanesRef,
                className: "sib-panes",
                style: { "--slack-share": `${splitShare}fr`, "--private-share": `${1 - splitShare}fr` },
              },
              channelFeedPane,
              h(PaneDivider, { onShare: setChanShare }),
              h(PrivatePane, {
                key: activeWorkId,
                askId: activeWorkId,
                textareaRef: chanTextareaRef,
                askInputRef: chanAskInputRef,
                onOpenDraftSettings,
                onHide: () => setPrivateOpen(false),
              }),
            )
          : !wide && activeCh && privateOpen
            ? h(
                "div",
                { className: "sib-detail-col" },
                h(PrivatePane, {
                  key: activeWorkId,
                  askId: activeWorkId,
                  textareaRef: chanTextareaRef,
                  askInputRef: chanAskInputRef,
                  compactPane: true,
                  onOpenDraftSettings,
                  onAfterInsert: () => setPrivateOpen(false),
                  onHide: () => {
                    setPrivateOpen(false);
                    requestAnimationFrame(() => chanTextareaRef.current?.focus());
                  },
                }),
              )
            : channelFeedPane),
    );
  }

  // ── Briefing View (Explicit Consent + Unread-Only Summaries + Clickable Source Bullets!) ──
  function BriefingView({ onJumpToAsk, onOpenRules }) {
    const state = useStoreTopics(["briefing", "ui"]);
    const followed = store.getFollowedChannels();
    const chosenAgent = agentBridge.resolveAgent(state.selectedAgentPubkey, {
      strict: state.mode !== "demo" && Boolean(state.selectedAgentPubkey),
    });
    const agentName = chosenAgent?.name || "Agent";
    const [generating, setGenerating] = React.useState(false);
    const [briefConsentOpen, setBriefConsentOpen] = React.useState(false);

    async function runGenerateBriefing() {
      setGenerating(true);
      try {
        const res = await agentBridge.requestBriefing({
          state,
          channelsList: followed,
          preferredAgentPubkey: state.selectedAgentPubkey || chosenAgent?.pubkey || "",
        });
        for (const [chId, summary] of Object.entries(res)) {
          store.setBriefingSummary(chId, summary);
        }
        showToast({ message: `Briefing refreshed by ${agentName}`, tone: "success" });
      } catch (err) {
        showToast({ message: String(err?.message || err), tone: "error" });
      } finally {
        setGenerating(false);
      }
    }

    function handleClickSummarize() {
      if (state.mode === "demo" || state.briefingConsentAccepted) {
        void runGenerateBriefing();
        return;
      }
      setBriefConsentOpen(true);
    }

    if (!followed.length) {
      return h(
        "div",
        { className: "sib-scroll", style: { padding: 24 } },
        ui.EmptyState
          ? h(ui.EmptyState, {
              title: "No followed channels yet",
              description:
                "Set channels to Follow in Channel rules to get a clean Briefing here without turning them into Buzz channels.",
              action: h(Btn, { variant: "prominent", onClick: onOpenRules }, "Choose channels to follow"),
              frame: "card",
            })
          : h(Btn, { variant: "prominent", onClick: onOpenRules }, "Choose channels to follow"),
      );
    }

    const openAsks = store.getOpenAsks();
    const ctxMap = { users: state.users, channels: state.channels, selfUserId: state.workspace?.userId || "" };

    return h(
      "div",
      { className: "sib-scroll", style: { padding: 18 } },
      briefConsentOpen &&
        ui.Dialog &&
        h(ui.Dialog, {
          open: true,
          onOpenChange: (o) => {
            if (!o) setBriefConsentOpen(false);
          },
          title: `Summarize unread followed channels with ${agentName}?`,
          description: `Unread messages from your ${followed.length} followed Slack channel(s) will be sent to ${agentName} in a private 1:1 Buzz DM (framed as untrusted data). Muted and Asks-only channels are never shared.`,
          actions: h(
            React.Fragment,
            null,
            h(Btn, { variant: "subtle", onClick: () => setBriefConsentOpen(false) }, "Cancel"),
            h(
              Btn,
              {
                variant: "prominent",
                onClick: () => {
                  setBriefConsentOpen(false);
                  store.acceptBriefingConsent();
                  void runGenerateBriefing();
                },
              },
              `Summarize with ${agentName}`,
            ),
          ),
        }),
      h(
        "div",
        { style: { maxWidth: 740, margin: "0 auto", display: "flex", flexDirection: "column", gap: 14 } },
        h(
          "div",
          { className: "sib-row" },
          h(
            "div",
            { className: "sib-grow" },
            h(
              "strong",
              { style: { fontSize: 14 } },
              `Updates from ${followed.length} followed ${followed.length === 1 ? "channel" : "channels"}`,
            ),
            h(
              "div",
              { className: "sib-muted" },
              "Followed channels stay right here — no mirrored Slack channels in your Buzz sidebar.",
            ),
          ),
          h(
            Btn,
            { variant: "subtle", loading: generating, disabled: generating, onClick: handleClickSummarize },
            h(
              "span",
              { className: "sib-row", style: { gap: 5 } },
              h(icons.SparkleIcon, { size: 13 }),
              `Summarize with ${agentName}`,
            ),
          ),
          h(
            Btn,
            { variant: "ghost", onClick: () => store.markAllBriefingRead() },
            h("span", { className: "sib-row", style: { gap: 5 } }, h(icons.CheckIcon, { size: 13 }), "Mark all read"),
          ),
        ),
        followed.map((ch) => {
          const msgs = state.briefingMessages[ch.id] || [];
          const unreadMsgs = store.getUnreadBriefingMessages(ch.id);
          const summary = state.briefingSummaries[ch.id];
          const displayMsgs = unreadMsgs.length > 0 ? unreadMsgs : msgs;
          const bullets = summary?.bullets?.length
            ? summary.bullets
            : buildFallbackBriefingBullets(displayMsgs, ctxMap).map((b) => ({ ...b, channelId: ch.id }));
          const expanded = Boolean(state.briefingExpanded[ch.id]);
          const matchingAsk = openAsks.find((a) => a.channelId === ch.id);
          const matchingSender = matchingAsk ? state.users[matchingAsk.latestUserId]?.name?.split(" ")[0] : "";

          return h(
            "div",
            { key: ch.id, className: "sib-brief-card" },
            h(
              "div",
              { className: "sib-row" },
              h("strong", { style: { fontSize: 14.5 } }, `#${ch.name}`),
              h("span", { className: "sib-muted" }, unreadMsgs.length ? `${unreadMsgs.length} new` : "Caught up"),
              h("span", { className: "sib-grow" }),
              unreadMsgs.length > 0 &&
                h(IconBtn, {
                  icon: h(icons.CheckIcon, { size: 14 }),
                  label: `Mark #${ch.name} read`,
                  onClick: () => store.markBriefingChannelRead(ch.id),
                }),
            ),
            bullets.length === 0
              ? h("p", { className: "sib-muted", style: { margin: 0 } }, "No recent messages yet.")
              : h(
                  "ul",
                  { className: "sib-brief-bullets" },
                  bullets.map((b, idx) =>
                    h(
                      "li",
                      { key: idx },
                      h(
                        "button",
                        {
                          type: "button",
                          className: "sib-brief-link",
                          title: "Open source message",
                          onClick: () => {
                            const src = msgs.find((m) => m.ts === b.ts);
                            if (src) {
                              const openedId = store.openDirectThread(ch.id, src.threadTs || src.ts, [src], {
                                isDm: false,
                                why: `From #${ch.name} Briefing`,
                              });
                              if (openedId) void sync.hydrateAskThread(openedId, { force: true });
                            } else if (matchingAsk) {
                              onJumpToAsk(matchingAsk.id);
                            }
                          },
                        },
                        b.text,
                        b.author &&
                          h(
                            "span",
                            { className: "sib-muted" },
                            ` · ${b.author}${b.ts ? `, ${formatSlackTime(b.ts)}` : ""}`,
                          ),
                      ),
                    ),
                  ),
                ),
            h(
              "div",
              { className: "sib-row" },
              msgs.length > 0 &&
                h(
                  Btn,
                  { variant: "subtle", size: "xs", onClick: () => store.toggleBriefingExpanded(ch.id) },
                  expanded ? "Hide messages" : "Show messages",
                ),
              matchingAsk &&
                h(
                  Btn,
                  { variant: "outline-subtle", size: "xs", onClick: () => onJumpToAsk(matchingAsk.id) },
                  `Go to ${matchingSender ? `${matchingSender}'s` : "open"} ask`,
                ),
            ),
            expanded &&
              h(
                "div",
                { className: "sib-thread-card" },
                msgs.slice(-6).map((m) =>
                  h(SlackMessageRow, {
                    key: m.ts,
                    msg: m,
                    channelId: ch.id,
                    state,
                  }),
                ),
              ),
          );
        }),
      ),
    );
  }

  // ── Done View ────────────────────────────────────────────────────────────────
  function DoneView() {
    const state = useStoreTopics(["list", "ui"]);
    const done = store.getDoneAsks();
    const ctxMap = { users: state.users, channels: state.channels, selfUserId: state.workspace?.userId || "" };

    if (!done.length) {
      return h(
        "div",
        { className: "sib-scroll", style: { padding: 24 } },
        ui.EmptyState
          ? h(ui.EmptyState, {
              title: "Nothing cleared yet",
              description:
                "Replies you send and asks you mark Done appear here so you can review or undo them anytime.",
              frame: "none",
            })
          : h("p", { className: "sib-muted" }, "Nothing cleared yet."),
      );
    }

    return h(
      "div",
      { className: "sib-scroll", style: { padding: 18 } },
      h(
        "div",
        { style: { maxWidth: 740, margin: "0 auto", display: "flex", flexDirection: "column", gap: 10 } },
        done.map((ask) => {
          const ch = state.channels[ask.channelId];
          const where = ch?.isIm || ch?.isMpim ? ch.name : `#${ch?.name || ask.channelId}`;
          const last = ask.messages[ask.messages.length - 1];
          return h(
            "div",
            { key: ask.id, className: "sib-brief-card", style: { padding: 12 } },
            h(
              "div",
              { className: "sib-row" },
              ui.Badge
                ? h(
                    ui.Badge,
                    { tone: ask.doneOutcome === "replied" ? "success" : "neutral" },
                    ask.doneOutcome === "replied" ? "Replied" : "Done",
                  )
                : h("span", { className: "sib-muted" }, ask.doneOutcome === "replied" ? "Replied" : "Done"),
              h("strong", { style: { fontSize: 13.5 } }, where),
              ask.unconfirmed &&
                h("span", { className: "sib-tag-unconfirmed", style: { fontSize: 12 } }, "Unconfirmed"),
              h("span", { className: "sib-grow" }),
              h(
                Btn,
                {
                  variant: "subtle",
                  size: "xs",
                  onClick: () => {
                    store.selectAsk(ask.id, { openDetail: true });
                    void sync.hydrateAskThread(ask.id);
                  },
                },
                "Open",
              ),
              h(Btn, { variant: "ghost", size: "xs", onClick: () => store.undoDoneOrSnooze(ask.id) }, "Undo"),
            ),
            h("div", { className: "sib-muted" }, formatSlackPlainText(last?.text || "", ctxMap)),
          );
        }),
      ),
    );
  }

  // ── Isolated Tab Bar (subscribes to list + briefing + ui for live counts without touching composer!) ──
  function SlackTabsBar({ mode, onOpenRules, moreMenuItems }) {
    const state = useStoreTopics(["list", "briefing", "ui"]);
    const totalOpenCount = store.getOpenAsks().length;
    const unreadBriefCount = store.getUnreadBriefingChannels().length;

    const tabItems = [
      {
        value: "needs",
        label: "Needs you",
        trailing:
          totalOpenCount > 0
            ? ui.CountBadge
              ? h(ui.CountBadge, { count: totalOpenCount, label: `${totalOpenCount} waiting` })
              : String(totalOpenCount)
            : undefined,
      },
      {
        value: "briefing",
        label: "Briefing",
        trailing:
          unreadBriefCount > 0
            ? ui.CountBadge
              ? h(ui.CountBadge, { count: unreadBriefCount, label: `${unreadBriefCount} unread channels` })
              : String(unreadBriefCount)
            : undefined,
      },
      { value: "channels", label: "Channels" },
      ...(mode === "page" ? [{ value: "done", label: "Done" }] : []),
    ];

    return h(
      "div",
      { className: "sib-tabs-bar" },
      ui.Tabs
        ? h(ui.Tabs, {
            items: tabItems,
            value: state.activeTab,
            onValueChange: (v) => store.setActiveTab(v),
            label: "Slack views",
            variant: "panel",
          })
        : h(
            "div",
            { className: "sib-row" },
            tabItems.map((it) =>
              h(
                Btn,
                {
                  key: it.value,
                  variant: state.activeTab === it.value ? "prominent" : "ghost",
                  onClick: () => store.setActiveTab(it.value),
                },
                it.label,
              ),
            ),
          ),
      mode === "panel" &&
        h(
          "div",
          { className: "sib-row", style: { gap: 4 } },
          h("span", {
            className: "sib-dot",
            "data-state": state.connectionState,
            title: state.connectionDetail || state.connectionState,
          }),
          state.mode === "live" &&
            h(IconBtn, {
              icon: h(icons.RefreshIcon, { size: 14, className: state.syncing ? "sib-spin" : undefined }),
              label: state.syncing ? "Syncing Slack…" : "Refresh Slack now",
              disabled: Boolean(state.syncing),
              onClick: () => void sync.catchUp({ initial: false }),
            }),
          h(IconBtn, { icon: h(icons.SlidersIcon, { size: 14 }), label: "Channel rules", onClick: onOpenRules }),
          h(IconBtn, {
            icon: h(icons.ExpandIcon, { size: 14 }),
            label: "Expand Slack inbox",
            onClick: expandToFullPage,
          }),
          ui.Menu && h(ui.Menu, { "aria-label": "Slack options", items: moreMenuItems, align: "end" }),
        ),
    );
  }

  // ── Shared Shell (Subscribes ONLY to ui — typing in composer NEVER re-renders the shell or list!) ──
  function SlackWorkspaceShell({ mode = "page" }) {
    const state = useStoreTopics(["ui"]);
    const rootRef = React.useRef(null);
    const textareaRef = React.useRef(null);
    const askInputRef = React.useRef(null);
    const [narrow, setNarrow] = React.useState(mode === "panel");
    const [wide, setWide] = React.useState(false);
    const [tightComposer, setTightComposer] = React.useState(mode === "panel");
    const [listHidden, setListHidden] = React.useState(false);
    const [needsListWidth, setNeedsListWidth] = useResizableWidth("sib.listWidth.v1:needs", 308, 220, 480);
    const [widePrivateOpen, setWidePrivateOpen] = React.useState(true);
    const [narrowPrivateOpen, setNarrowPrivateOpen] = React.useState(false);
    const [rulesOpen, setRulesOpen] = React.useState(false);
    const [draftSettingsOpen, setDraftSettingsOpen] = React.useState(false);
    const [diagOpen, setDiagOpen] = React.useState(false);
    const [disconnectConfirmOpen, setDisconnectConfirmOpen] = React.useState(false);
    const lightboxImage = useGlobalLightbox();

    React.useLayoutEffect(() => {
      const el = rootRef.current;
      if (mode === "panel") {
        setNarrow(true);
        setWide(false);
        if (!el || typeof ResizeObserver === "undefined") {
          setTightComposer(true);
          return undefined;
        }
        const checkPanel = () => setTightComposer(el.clientWidth < 420);
        checkPanel();
        const obs = new ResizeObserver(checkPanel);
        obs.observe(el);
        return () => obs.disconnect();
      }
      if (!el || typeof ResizeObserver === "undefined") return undefined;
      const check = () => {
        const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
        setNarrow(el.clientWidth < rem * 42);
        setWide(el.clientWidth >= rem * 62);
        setTightComposer(el.clientWidth < 420);
      };
      check();
      const obs = new ResizeObserver(check);
      obs.observe(el);
      return () => obs.disconnect();
    }, [mode]);

    const openAsks = store.getFilteredAsks();
    const selectedAsk =
      state.selectedAskId &&
      state.asks[state.selectedAskId] &&
      !store.isChannelMuted(state.asks[state.selectedAskId].channelId)
        ? state.asks[state.selectedAskId]
        : openAsks[0] || null;
    const selectedIdx = selectedAsk ? openAsks.findIndex((a) => a.id === selectedAsk.id) : -1;

    React.useEffect(() => {
      setNarrowPrivateOpen(false);
    }, [selectedAsk?.id]);

    function moveSelection(delta) {
      const curList = store.getFilteredAsks();
      if (!curList.length) return;
      const curIdx = selectedAsk ? curList.findIndex((a) => a.id === selectedAsk.id) : -1;
      const nextIdx = curIdx < 0 ? 0 : (curIdx + delta + curList.length) % curList.length;
      store.selectAsk(curList[nextIdx].id, { openDetail: state.panelView === "detail" });
    }

    // Scoped keyboard navigation (strict visibility guard for ⌘Enter!)
    function onKeyDown(e) {
      if (e.defaultPrevented || e.repeat || e.isComposing) return;
      const curState = store.getState();
      const detailVisible = curState.activeTab === "needs" && (!narrow || curState.panelView === "detail");
      const activeAsk =
        curState.selectedAskId &&
        curState.asks[curState.selectedAskId] &&
        !store.isChannelMuted(curState.asks[curState.selectedAskId].channelId)
          ? curState.asks[curState.selectedAskId]
          : null;

      const tag = e.target?.tagName?.toLowerCase();
      const typing = tag === "input" || tag === "textarea" || e.target?.isContentEditable;
      if (typing || e.nativeEvent?.isComposing || e.target?.closest?.('[role="menu"]')) return;
      if (rulesOpen || draftSettingsOpen || diagOpen || disconnectConfirmOpen || lightboxImage) return;

      // STRICT: ⌘Enter ONLY confirms Send when Review is actively visible on the Needs you tab and no modal is open!
      if (
        (e.metaKey || e.ctrlKey) &&
        e.key === "Enter" &&
        detailVisible &&
        !e.target?.closest?.('[role="dialog"]') &&
        activeAsk?.sendState?.phase === "review"
      ) {
        e.preventDefault();
        const res = sync.sendAskReply(activeAsk.id);
        if (!res.ok && res.reason) showToast({ message: res.reason, tone: "info" });
        return;
      }

      if (e.key === "Escape") {
        if (detailVisible && activeAsk?.sendState?.phase === "review") {
          e.preventDefault();
          store.returnToEdit(activeAsk.id);
        } else if (!wide && detailVisible && narrowPrivateOpen) {
          e.preventDefault();
          setNarrowPrivateOpen(false);
          requestAnimationFrame(() => textareaRef.current?.focus?.());
        } else if (narrow && curState.activeTab === "needs" && curState.panelView === "detail") {
          e.preventDefault();
          store.setPanelView("list");
        }
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (curState.activeTab !== "needs") return;

      const key = e.key.toLowerCase();
      if (key === "j") {
        e.preventDefault();
        moveSelection(1);
      } else if (key === "k") {
        e.preventDefault();
        moveSelection(-1);
      } else if (key === "e" && activeAsk) {
        e.preventDefault();
        sync.clearAskDone(activeAsk.id);
      } else if (
        key === "i" &&
        activeAsk?.privateDraft &&
        !activeAsk.draftJob &&
        !activeAsk.sendState &&
        !suggestionStale(activeAsk)
      ) {
        const insertBtn = rootRef.current?.querySelector("[data-insert] button");
        if (insertBtn) {
          e.preventDefault();
          insertBtn.click();
        }
      } else if (key === "a" && activeAsk) {
        e.preventDefault();
        if (narrow) store.setPanelView("detail");
        if (wide) setWidePrivateOpen(true);
        else setNarrowPrivateOpen(true);
        setTimeout(() => askInputRef.current?.focus?.(), 20);
      } else if (key === "r" && activeAsk) {
        e.preventDefault();
        if (narrow) store.setPanelView("detail");
        if (!wide) setNarrowPrivateOpen(false);
        setTimeout(() => textareaRef.current?.focus?.(), 20);
      }
    }

    React.useEffect(() => {
      return () => {
        const cur = store.getState();
        if (cur.selectedAskId) store.maybeMoveUndoToToast(cur.selectedAskId);
      };
    }, []);

    if (state.mode === "setup") {
      return h("div", { ref: rootRef, className: "sib-root" }, h(SetupView, { compact: mode === "panel" }));
    }

    const moreMenuItems = [
      { label: "Agent & writing defaults…", onSelect: () => setDraftSettingsOpen(true) },
      { label: "Channel rules…", onSelect: () => setRulesOpen(true) },
      { label: "Run read-only self-test…", onSelect: () => setDiagOpen(true) },
      ...(state.mode === "live"
        ? [{ label: "Refresh now", onSelect: () => void sync.catchUp({ initial: false }) }]
        : []),
      ...(state.mode === "demo"
        ? [
            {
              label: "Simulate reply in thread you're in",
              onSelect: () => {
                const eng = Object.values(store.getState().asks).find((a) => a.channelId === "C_ENG");
                if (eng) {
                  store.receiveMessage(
                    {
                      channel: "C_ENG",
                      ts: `${Math.floor(Date.now() / 1000)}.${String(Date.now() % 1000).padStart(6, "0")}`,
                      thread_ts: eng.threadTs,
                      user: "U_SAM",
                      text: "Just checked telemetry — crash count is flat since yesterday, so Thursday 4.2 feels safe.",
                    },
                    { isLive: true },
                  );
                }
              },
            },
            {
              label: "Simulate unconfirmed delivery",
              onSelect: () => {
                if (selectedAsk) {
                  if (!selectedAsk.draft.trim()) store.setDraft(selectedAsk.id, "Approved — looks good to ship.");
                  store.openReview(selectedAsk.id);
                  sync.sendAskReply(selectedAsk.id, { simulateUnconfirmed: true });
                }
              },
            },
            { label: "Connect real Slack…", onSelect: () => sync.disconnectSlack() },
          ]
        : [{ label: "Disconnect Slack…", tone: "destructive", onSelect: () => setDisconnectConfirmOpen(true) }]),
    ];

    const header =
      mode === "page"
        ? h(
            "div",
            { className: "sib-header-row" },
            state.originTarget &&
              h(
                Btn,
                {
                  variant: "ghost",
                  size: "xs",
                  onClick: () => {
                    store.setOrigin(null, "");
                    ctx.navigation?.back?.();
                  },
                },
                h(
                  "span",
                  { className: "sib-row", style: { gap: 4 } },
                  h(icons.BackIcon, { size: 14 }),
                  `Back to ${state.originLabel || "chat"}`,
                ),
              ),
            h(icons.SlackMark, { size: 19 }),
            h("strong", { style: { fontSize: 15, color: "var(--text-primary)" } }, "Slack"),
            h("span", { className: "sib-grow" }),
            h(StatusIndicator, { state }),
            state.mode === "live" &&
              h(IconBtn, {
                icon: h(icons.RefreshIcon, { size: 14, className: state.syncing ? "sib-spin" : undefined }),
                label: state.syncing ? "Syncing Slack…" : "Refresh Slack now",
                disabled: Boolean(state.syncing),
                onClick: () => void sync.catchUp({ initial: false }),
              }),
            h(IconBtn, {
              icon: h(icons.SlidersIcon, { size: 15 }),
              label: "Channel rules",
              onClick: () => setRulesOpen(true),
            }),
            ui.Menu && h(ui.Menu, { "aria-label": "Slack options", items: moreMenuItems, align: "end" }),
          )
        : null;

    let mainBody;
    if (state.activeTab === "briefing") {
      mainBody = h(BriefingView, {
        onOpenRules: () => setRulesOpen(true),
        onJumpToAsk: (askId) => store.selectAsk(askId, { openDetail: true }),
      });
    } else if (state.activeTab === "channels") {
      mainBody = h(ChannelsView, {
        narrow,
        wide,
        onOpenDraftSettings: () => setDraftSettingsOpen(true),
      });
    } else if (state.activeTab === "done") {
      mainBody = h(DoneView);
    } else {
      const showList = !(wide && listHidden && selectedAsk) && (!narrow || state.panelView !== "detail");
      const showDetail = !narrow || state.panelView === "detail";
      mainBody = h(
        "div",
        { className: "sib-split", "data-wide": wide ? "" : undefined },
        showList &&
          h(AskList, {
            fullWidth: narrow,
            width: narrow ? undefined : needsListWidth,
            onSelectAsk: (id) => store.selectAsk(id, { openDetail: true }),
          }),
        !narrow &&
          showList &&
          showDetail &&
          h(ListDivider, {
            width: needsListWidth,
            min: 220,
            max: 480,
            defaultWidth: 308,
            label: "Resize inbox list",
            onWidth: setNeedsListWidth,
          }),
        showDetail &&
          h(AskDetail, {
            key: selectedAsk?.id,
            askId: selectedAsk?.id || null,
            compact: narrow,
            wide,
            privateOpen: widePrivateOpen,
            onSetPrivateOpen: setWidePrivateOpen,
            narrowPrivateOpen,
            onSetNarrowPrivateOpen: setNarrowPrivateOpen,
            askInputRef,
            listHidden,
            onToggleList: () => setListHidden((v) => !v),
            tightComposer,
            onBack: () => {
              setNarrowPrivateOpen(false);
              store.setPanelView("list");
            },
            positionText: selectedIdx >= 0 ? `${selectedIdx + 1} of ${openAsks.length}` : "",
            onNext: openAsks.length > 1 ? () => moveSelection(1) : null,
            textareaRef,
            onOpenDraftSettings: () => setDraftSettingsOpen(true),
          }),
      );
    }

    return h(
      "div",
      { ref: rootRef, className: "sib-root", tabIndex: -1, "data-tab-focus": "", onKeyDown },
      header,
      h(SlackTabsBar, { mode, onOpenRules: () => setRulesOpen(true), moreMenuItems }),
      mainBody,
      h(ChannelRulesDialog, { open: rulesOpen, onOpenChange: setRulesOpen }),
      h(DraftSettingsDialog, { open: draftSettingsOpen, onOpenChange: setDraftSettingsOpen }),
      h(DiagnosticsDialog, { open: diagOpen, onOpenChange: setDiagOpen }),
      h(ImageLightbox, { image: lightboxImage, onClose: () => setGlobalLightbox(null) }),
      disconnectConfirmOpen &&
        ui.Dialog &&
        h(ui.Dialog, {
          open: true,
          onOpenChange: (o) => {
            if (!o) setDisconnectConfirmOpen(false);
          },
          title: "Disconnect Slack from Buzz?",
          description:
            "This stops live sync, removes your saved Keychain tokens, and clears locally cached Slack drafts and channel rules for this workspace.",
          actions: h(
            React.Fragment,
            null,
            h(Btn, { variant: "subtle", onClick: () => setDisconnectConfirmOpen(false) }, "Cancel"),
            h(
              Btn,
              {
                variant: "destructive",
                onClick: () => {
                  setDisconnectConfirmOpen(false);
                  sync.disconnectSlack();
                },
              },
              "Disconnect Slack",
            ),
          ),
        }),
    );
  }

  // ── Buzz Surface Contributions ───────────────────────────────────────────────

  // 1. Two-row Slack card in Buzz's Messages sidebar (Needs you + Briefing ONLY!)
  function SidebarCard({ target: where, open }) {
    const state = useStoreTopics(["list", "briefing", "ui"]);
    const needsCount = store.getOpenAsks().length;
    const briefCount = store.getUnreadBriefingChannels().length;

    const go = (tab) => {
      store.setActiveTab(tab);
      if (where?.kind === "conversation" && where.channelId) {
        if (ctx.panels?.requestOpen?.({ channelId: where.channelId, target: PANEL_TARGET })) return;
      }
      if (where?.kind !== "page" || where.pluginId !== pluginId) {
        open(FULL_PAGE_TARGET);
      }
    };

    const rowEl = (label, icon, count, tab) =>
      ui.NavigationItem
        ? h(ui.NavigationItem, {
            label,
            icon,
            trailing: count > 0 ? count : undefined,
            selected: where?.kind === "page" && where.pluginId === pluginId && state.activeTab === tab,
            onClick: () => go(tab),
          })
        : h(Btn, { variant: "ghost", onClick: () => go(tab) }, `${label}${count > 0 ? ` (${count})` : ""}`);

    return h(
      React.Fragment,
      null,
      rowEl("Needs you", h(icons.AtIcon, { size: 16 }), needsCount, "needs"),
      rowEl("Briefing", h(icons.BriefingIcon, { size: 16 }), briefCount, "briefing"),
    );
  }

  // 2. Channel header button (Slack mark + dot when asks wait)
  function ChannelHeaderButton({ toggle, pressed }) {
    useStoreTopics(["list"]);
    const count = store.getOpenAsks().length;
    return h(
      "span",
      { className: "sib-header-btn-wrap" },
      h(IconBtn, {
        icon: h(icons.SlackMark, { size: 17 }),
        label: count > 0 ? `Open Slack beside chat (${count} waiting)` : "Open Slack beside chat",
        pressed,
        onClick: () => toggle(PANEL_TARGET),
      }),
      count > 0 && h("span", { className: "sib-header-dot", "aria-hidden": true }),
    );
  }

  // 3. Page count badge (marks sidebar label unread when asks > 0)
  function PageBadge() {
    useStoreTopics(["list"]);
    const count = store.getOpenAsks().length;
    if (count <= 0) return null;
    return h(
      "span",
      { "data-navigation-unread": "true" },
      ui.CountBadge ? h(ui.CountBadge, { count, label: `${count} Slack asks waiting` }) : String(count),
    );
  }

  // 4. Hover preview on Slack nav entry (top 3 waiting asks)
  function PagePreview({ close }) {
    const state = useStoreTopics(["list"]);
    const top = store.getOpenAsks().slice(0, 3);
    const ctxMap = { users: state.users, channels: state.channels, selfUserId: state.workspace?.userId || "" };
    if (!top.length) {
      return h(
        "div",
        { className: "sib-preview-list" },
        h("span", { className: "sib-muted" }, "All caught up on Slack."),
      );
    }
    return h(
      "div",
      { className: "sib-preview-list" },
      top.map((ask) => {
        const ch = state.channels[ask.channelId];
        const where = ch?.isIm || ch?.isMpim ? "DM" : `#${ch?.name || ask.channelId}`;
        const who = state.users[ask.latestUserId]?.name || "Teammate";
        const plain = formatSlackPlainText(ask.messages[ask.messages.length - 1]?.text || "", ctxMap);
        return h(
          "button",
          {
            key: ask.id,
            type: "button",
            className: "sib-preview-item",
            onClick: () => {
              close();
              openSlackFromAnywhere("needs", ask.id);
            },
          },
          h(
            "div",
            { className: "sib-row", style: { fontSize: 12.5 } },
            h("strong", null, who),
            h("span", { className: "sib-muted" }, where),
          ),
          h(
            "div",
            { className: "sib-muted", style: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } },
            plain,
          ),
        );
      }),
    );
  }

  // 5. Settings card under Buzz Settings → Plugins
  function SettingsCard() {
    const state = useStoreTopics(["ui"]);
    const [confirmOpen, setConfirmOpen] = React.useState(false);
    const [diagOpen, setDiagOpen] = React.useState(false);
    const [draftSettingsOpen, setDraftSettingsOpen] = React.useState(false);
    if (state.mode === "setup") {
      return h(SetupView, { compact: true });
    }
    return h(
      "div",
      { style: { display: "flex", flexDirection: "column", gap: 14 } },
      h(
        "div",
        { className: "sib-step-card" },
        h(
          "div",
          { className: "sib-row" },
          h(icons.SlackMark, { size: 20 }),
          h("strong", null, state.workspace?.teamName || "Slack"),
          h("span", { className: "sib-grow" }),
          h(StatusIndicator, { state }),
        ),
        h(
          "div",
          { className: "sib-muted" },
          `Signed in as ${state.workspace?.displayName || state.workspace?.userName || "you"}`,
        ),
        state.workspace?.missingScopes?.length > 0 &&
          h(
            "div",
            { className: "sib-banner-warn" },
            `Missing Slack user scopes: ${state.workspace.missingScopes.join(", ")}`,
          ),
        h(
          "div",
          { className: "sib-row" },
          state.mode === "live" &&
            h(Btn, { variant: "subtle", onClick: () => void sync.catchUp({ initial: false }) }, "Sync now"),
          h(
            Btn,
            { variant: "subtle", onClick: () => setDiagOpen(true) },
            h(
              "span",
              { className: "sib-row", style: { gap: 5 } },
              h(icons.ShieldCheckIcon, { size: 13 }),
              "Run read-only self-test",
            ),
          ),
          h(
            Btn,
            { variant: "subtle", onClick: () => void copyText(formatSlackManifestJson(), "Slack App manifest") },
            "Copy manifest JSON",
          ),
          h(
            Btn,
            {
              variant: "destructive",
              onClick: () => (state.mode === "demo" ? sync.disconnectSlack() : setConfirmOpen(true)),
            },
            state.mode === "demo" ? "Exit sample workspace" : "Disconnect Slack",
          ),
        ),
      ),
      h(DiagnosticsDialog, { open: diagOpen, onOpenChange: setDiagOpen }),
      h(DraftSettingsDialog, { open: draftSettingsOpen, onOpenChange: setDraftSettingsOpen }),
      h(DefaultResearcherRow),
      ui.SwitchPreferenceRow &&
        h(ui.SwitchPreferenceRow, {
          label: "Auto-draft replies",
          description:
            "Automatically drafts a human-sounding private reply when you open an ask or after research finishes. Never opens Review and never posts to Slack.",
          checked: state.autoDraftReplies !== false,
          onCheckedChange: (v) => store.setAutoDraftReplies(v),
        }),
      h(
        "div",
        { className: "sib-row" },
        h(Btn, { variant: "subtle", onClick: () => setDraftSettingsOpen(true) }, "Edit drafting instructions…"),
      ),
      ui.SwitchPreferenceRow &&
        h(ui.SwitchPreferenceRow, {
          label: "Spot asks that don't tag you (opt-in)",
          description:
            "Sends candidate messages naming you to Buzz's configured decision provider. Off by default; never runs on muted channels.",
          checked: state.spotAsks,
          onCheckedChange: (v) => store.setSpotAsks(v),
        }),
      confirmOpen &&
        ui.Dialog &&
        h(ui.Dialog, {
          open: true,
          onOpenChange: (o) => {
            if (!o) setConfirmOpen(false);
          },
          title: "Disconnect Slack from Buzz?",
          description: "Removes saved Keychain tokens and local cache for this workspace.",
          actions: h(
            React.Fragment,
            null,
            h(Btn, { variant: "subtle", onClick: () => setConfirmOpen(false) }, "Cancel"),
            h(
              Btn,
              {
                variant: "destructive",
                onClick: () => {
                  setConfirmOpen(false);
                  sync.disconnectSlack();
                },
              },
              "Disconnect Slack",
            ),
          ),
        }),
    );
  }

  function SidePanel({ target }) {
    ctx.panels?.useTabTitle?.("Slack", SLACK_TAB_ICON);
    React.useEffect(() => {
      if (target && target !== PANEL_TARGET && isSlackCompanionUrl(target)) {
        void sync.openSlackUrlInCompanion(target).then((ok) => {
          if (!ok) {
            showToast({
              message: "Couldn't load that Slack link inside Buzz.",
              tone: "info",
              action: {
                label: "Open in Slack",
                onClick: () => void sync.openExternalUrl(target, { slackOnly: true }).catch(() => {}),
              },
            });
          }
        });
      }
    }, [target]);
    return h(SlackWorkspaceShell, { mode: "panel" });
  }

  function FullPage({ navigation }) {
    const routeAskId = typeof navigation?.target?.route?.params === "string" ? navigation.target.route.params : null;
    React.useEffect(() => {
      if (routeAskId && store.getState().asks[routeAskId]) {
        store.selectAsk(routeAskId, { openDetail: true });
      }
    }, [routeAskId]);
    React.useEffect(
      () =>
        navigation?.onReload?.(() => {
          void sync.catchUp({ initial: false });
          return true;
        }) || (() => {}),
      [navigation],
    );
    return h(SlackWorkspaceShell, { mode: "page" });
  }

  return {
    SidebarCard,
    ChannelHeaderButton,
    PageBadge,
    PagePreview,
    SettingsCard,
    SidePanel,
    FullPage,
    TabIcon: () => h(icons.SlackMark, { size: 16 }),
    showToast,
    openSlackFromAnywhere,
  };
}
