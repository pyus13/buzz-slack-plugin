// Scoped CSS for Slack in Buzz using Buzz's core design tokens only.
// Mounted once in apply(ctx) via ctx.effect and removed cleanly on unload/reload.

export const SLACK_STYLES = `
.done-host { position:relative; }
.done-anchor{position:fixed;opacity:0;pointer-events:none;visibility:hidden}
.done-inline { position:absolute;inset-inline-end:var(--space-6);top:5px;display:flex;opacity:0;pointer-events:none }
.done-when {display:inline-flex;justify-content:flex-end}
.done-host:is(.pointed:hover,:has(:focus-visible)) .done-inline { opacity:1;pointer-events:auto }
.done-host.quick:is(.pointed:hover,:has(:focus-visible)) .done-when {visibility:hidden;min-width:5.25rem}
@media(hover:none) {
  .done-inline {pointer-events:auto;opacity:1}
  .done-host.quick .done-when{visibility:hidden;min-width:5.25rem}
}
.private-editor {display:grid; gap:var(--space-2);width:100%;min-width:0;scroll-margin-block:12px;}
.private-editor input {width:100%;font-size:14px;min-height:38px}
.private-editor input:focus-visible {outline:2px solid var(--text-standard);outline-offset:1px}
.private-question {display:flex;gap:var(--space-2);align-items:baseline;flex-wrap:wrap;color:var(--text-standard);font-size:14px;border-top:1px solid var(--border-standard);padding-top:var(--space-3);overflow-wrap:anywhere}
.private-recipient {font-size:13px}
.sib-workroom .sib-research-body {font-size:14px}

.sib-root {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  width: 100%;
  color: var(--text-standard);
  background: var(--surface-panel);
  position: relative;
}
.sib-root:focus {
  outline: none;
}
.sib-root *, .sib-root *::before, .sib-root *::after {
  box-sizing: border-box;
}
.sib-header-row {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  padding: var(--space-2) var(--space-4);
  border-bottom: 1px solid var(--border-standard);
  flex-shrink: 0;
  min-height: 44px;
}
.sib-tabs-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
  padding: 0 var(--space-4);
  border-bottom: 1px solid var(--border-standard);
  flex-shrink: 0;
}
.sib-status-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--text-subtle);
  white-space: nowrap;
}
.sib-dot {
  width: 7px;
  height: 7px;
  border-radius: 999px;
  flex-shrink: 0;
  background: var(--text-metadata);
  transition: background-color 180ms ease, transform 180ms ease;
}
.sib-dot[data-state="live"] { background: var(--surface-status-success); }
.sib-dot[data-state="polling"] { background: var(--surface-status-success); opacity: 0.85; }
.sib-dot[data-state="connecting"],
.sib-dot[data-state="reconnecting"] { background: var(--text-warning); }
.sib-dot[data-state="error"],
.sib-dot[data-state="disconnected"] { background: var(--surface-status-danger); }

.sib-split {
  display: flex;
  flex: 1;
  min-height: 0;
  width: 100%;
  overflow: hidden;
}
.sib-list-col {
  display: flex;
  flex-direction: column;
  min-height: 0;
  flex-shrink: 0;
  width: clamp(292px, 28vw, 376px);
  border-right: 1px solid var(--border-standard);
  background: var(--surface-panel);
}
.sib-list-col.sib-full {
  width: 100%;
  border-right: 0;
}
.sib-detail-col {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  animation: sibFadeSlide 150ms cubic-bezier(0.2, 0, 0, 1);
}
@keyframes sibFadeSlide {
  from { opacity: 0.72; transform: translateY(3px); }
  to { opacity: 1; transform: translateY(0); }
}
.sib-search-wrap {
  padding: var(--space-3) var(--space-3) var(--space-2);
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  flex-shrink: 0;
}
.sib-filter-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
  font-size: 12px;
  color: var(--text-subtle);
}
.sib-scroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  overflow-x: hidden;
  padding: 0 var(--space-2) var(--space-3);
}
.sib-snooze-head {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  font-weight: 500;
  color: var(--text-subtle);
  padding: var(--space-3) var(--space-2) var(--space-1);
  margin-top: var(--space-2);
  border-top: 1px solid var(--border-standard);
}
.sib-snooze-row {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  padding: 8px 10px;
  border-radius: var(--radius-row);
  cursor: pointer;
  color: var(--text-secondary);
  font-size: 13px;
  border: 0;
  background: transparent;
  width: 100%;
  text-align: left;
  transition: background-color 140ms ease;
}
.sib-snooze-row:hover {
  background: var(--affordance-row-hover);
}
.sib-row-meta-prefix {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  margin-right: 4px;
}
.sib-tag-draft {
  color: var(--text-danger);
  font-weight: 600;
}
.sib-tag-unconfirmed {
  color: var(--text-warning);
  font-weight: 600;
}
.sib-tag-new {
  color: var(--text-accent);
  font-weight: 600;
}
.sib-tag-deadline {
  color: var(--text-primary);
  font-weight: 500;
}
.sib-tag-working {
  color: var(--text-subtle);
  font-weight: 600;
}
.sib-tag-attention {
  color: var(--text-warning);
  font-weight: 600;
}
.sib-tag-ready {
  color: var(--text-success);
  font-weight: 600;
}
.sib-source-inline {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}
.sib-backbar {
  display: flex;
  align-items: center;
  gap: var(--space-1);
  padding: var(--space-2) var(--space-3);
  border-bottom: 1px solid var(--border-standard);
  background: var(--surface-panel);
  flex-shrink: 0;
}
.sib-detail-header {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  padding: var(--space-2) var(--space-4);
  border-bottom: 1px solid var(--border-standard);
  background: var(--surface-panel);
  flex-shrink: 0;
  min-height: 44px;
  padding-inline-end: max(var(--space-4), calc(100% - 45rem - var(--space-4)));
}
.sib-ask-scroll {
  flex: 1 1 0%;
  min-height: 72px;
  overflow-y: auto;
  padding: var(--space-4);
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}
.sib-ask-scroll > *,
.sib-composer-dock > * {
  width: 100%;
  max-width: 45rem;
}
.sib-msg-next {
  gap: 4px;
  margin-top: 8px;
}
.sib-ask-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2);
  font-size: 12px;
  color: var(--text-subtle);
}
.sib-ask-headline {
  margin: 0;
  font-size: 20px;
  line-height: 1.28;
  font-weight: 650;
  letter-spacing: -0.015em;
  color: var(--text-primary);
  overflow-wrap: anywhere;
}
.sib-thread-card {
  border: 1px solid var(--border-standard);
  border-radius: var(--radius-container);
  background: var(--surface-inset-subtle);
  overflow: hidden;
  flex-shrink: 0;
}
.sib-thread-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 10px 14px;
  font-size: 12px;
  color: var(--text-subtle);
  border-bottom: 1px solid var(--border-standard);
}
.sib-msg {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 11px 14px;
  transition: background-color 140ms ease;
}
.sib-msg + .sib-msg {
  border-top: 1px solid color-mix(in srgb, var(--border-standard) 55%, transparent);
}
.sib-msg.sib-msg-highlight {
  background: var(--surface-message-highlight);
  box-shadow: inset 3px 0 0 var(--border-accent);
}
.sib-msg.sib-msg-pending {
  background: color-mix(in srgb, var(--affordance-warning) 18%, transparent);
  box-shadow: inset 3px 0 0 var(--border-warning);
}
.sib-msg-body {
  flex: 1;
  min-width: 0;
}
.sib-msg-author {
  display: flex;
  align-items: baseline;
  gap: 8px;
  font-size: 13px;
}
.sib-msg-author strong {
  color: var(--text-primary);
  font-weight: 600;
}
.sib-msg-author time {
  color: var(--text-metadata);
  font-size: 11.5px;
}
.sib-msg-text {
  margin-top: 3px;
  font-size: 13.5px;
  line-height: 1.5;
  color: var(--text-standard);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.sib-mention-self {
  border-radius: 5px;
  padding: 1px 4px;
  background: var(--affordance-mention-self);
  color: var(--text-mention-self);
  font-weight: 550;
}
.sib-mention {
  border-radius: 5px;
  padding: 1px 4px;
  background: var(--affordance-mention);
  color: var(--text-mention);
}
.sib-link {
  color: var(--text-link);
  text-decoration: underline;
  text-underline-offset: 2px;
  cursor: pointer;
}
.sib-expand-gap {
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 7px 12px;
  font-size: 12px;
  color: var(--text-subtle);
  background: transparent;
  border: 0;
  border-top: 1px solid color-mix(in srgb, var(--border-standard) 55%, transparent);
  width: 100%;
  cursor: pointer;
  transition: background-color 140ms ease, color 140ms ease;
}
.sib-expand-gap:hover {
  background: var(--affordance-row-hover);
  color: var(--text-primary);
}
.sib-composer-dock {
  flex-shrink: 0;
  max-height: 62%;
  overflow-y: auto;
  padding: var(--space-3) var(--space-4) var(--space-4);
  border-top: 1px solid var(--border-standard);
  background: var(--surface-panel);
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}
.sib-composer-box {
  border: 1px solid var(--border-standard);
  border-radius: var(--radius-container);
  background: var(--surface-composer);
  padding: 12px 14px;
  display: flex;
  flex-direction: column;
  gap: 10px;
  transition: border-color 150ms ease, box-shadow 150ms ease;
}
.sib-composer-box:focus-within {
  border-color: var(--border-focus);
}
.sib-textarea {
  width: 100%;
  min-height: 54px;
  max-height: 180px;
  resize: vertical;
  border: 0;
  outline: 0;
  background: transparent;
  color: var(--text-primary);
  font: inherit;
  font-size: 13.5px;
  line-height: 1.5;
}
.sib-textarea::placeholder {
  color: var(--text-metadata);
}
.sib-row {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  flex-wrap: wrap;
}
.sib-grow { flex: 1; min-width: 0; }
.sib-muted { color: var(--text-subtle); font-size: 12.5px; }

/* Private draft / tracked changes card */
.sib-draft-card {
  border: 1px solid var(--border-primary);
  border-radius: var(--radius-container);
  background: var(--surface-inset-subtle);
  padding: 12px 14px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  max-height: 100%;
  min-height: 0;
  animation: sibFadeSlide 160ms cubic-bezier(0.2, 0, 0, 1);
}
.sib-diff-body {
  font-size: 13.5px;
  line-height: 1.5;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  color: var(--text-primary);
  padding: 2px 0;
  flex: 1 1 auto;
  min-height: 44px;
  max-height: min(20vh, 128px);
  overflow-y: auto;
}
.sib-diff-del {
  text-decoration: line-through;
  color: var(--text-danger);
  background: color-mix(in srgb, var(--surface-status-danger) 14%, transparent);
  border-radius: 3px;
  padding: 0 2px;
}
.sib-diff-ins {
  color: var(--text-success);
  background: color-mix(in srgb, var(--surface-status-success) 16%, transparent);
  border-radius: 3px;
  padding: 0 2px;
  font-weight: 500;
}

/* Inline Review / Undo / Sent / Unconfirmed cards */
.sib-review-card {
  border: 1px solid var(--border-primary);
  border-radius: var(--radius-container);
  background: var(--surface-composer);
  padding: 12px 14px;
  display: flex;
  flex-direction: column;
  gap: 10px;
  animation: sibFadeSlide 150ms cubic-bezier(0.2, 0, 0, 1);
}
.sib-review-grid {
  display: grid;
  grid-template-columns: auto 1fr;
  gap: 4px 12px;
  font-size: 12.5px;
}
.sib-review-label {
  color: var(--text-metadata);
  font-weight: 500;
}
.sib-review-preview {
  background: var(--surface-inset);
  border-radius: var(--radius-row);
  padding: 10px 12px;
  font-size: 13.5px;
  line-height: 1.5;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  max-height: 150px;
  overflow-y: auto;
}
.sib-banner-warn {
  border: 1px solid var(--border-warning);
  background: color-mix(in srgb, var(--affordance-warning) 20%, var(--surface-panel));
  border-radius: var(--radius-row);
  padding: 10px 12px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  font-size: 13px;
}
.sib-banner-success {
  border: 1px solid var(--border-success-subtle);
  background: color-mix(in srgb, var(--surface-status-success) 12%, var(--surface-panel));
  border-radius: var(--radius-row);
  padding: 10px 12px;
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  color: var(--text-success);
}
.sib-banner-error {
  border: 1px solid var(--border-danger);
  background: color-mix(in srgb, var(--surface-status-danger) 12%, var(--surface-panel));
  border-radius: var(--radius-row);
  padding: 9px 12px;
  font-size: 12.5px;
  color: var(--text-danger);
}
.sib-shimmer {
  display: inline-block;
  background: linear-gradient(90deg, var(--text-subtle) 25%, var(--text-primary) 50%, var(--text-subtle) 75%);
  background-size: 200% 100%;
  -webkit-background-clip: text;
  background-clip: text;
  color: transparent;
  animation: sibShimmer 1.4s linear infinite;
  font-size: 13px;
  font-weight: 500;
}
@keyframes sibShimmer {
  from { background-position: 200% 0; }
  to { background-position: -200% 0; }
}
.sib-kbd-hint {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  font-size: 11.5px;
  color: var(--text-metadata);
  padding-top: 2px;
}
.sib-brief-card {
  border: 1px solid var(--border-standard);
  border-radius: var(--radius-container);
  background: var(--surface-panel);
  padding: 16px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.sib-brief-bullets {
  margin: 0;
  padding-left: 18px;
  list-style: disc;
  display: flex;
  flex-direction: column;
  gap: 6px;
  font-size: 13.5px;
  line-height: 1.5;
}
.sib-setup-wrap {
  max-width: 640px;
  margin: 0 auto;
  padding: var(--space-6) var(--space-5);
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
}
.sib-step-card {
  border: 1px solid var(--border-standard);
  border-radius: var(--radius-container);
  background: var(--surface-inset-subtle);
  padding: 16px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.sib-header-btn-wrap {
  position: relative;
  display: inline-flex;
}
.sib-header-dot {
  position: absolute;
  top: 3px;
  right: 3px;
  width: 7px;
  height: 7px;
  border-radius: 999px;
  background: var(--surface-status-danger);
  pointer-events: none;
}
.sib-avatar-badge {
  width: 15px;
  height: 15px;
  border-radius: 999px;
  background: var(--surface-panel);
  border: 1px solid var(--border-standard);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--text-primary);
}
.sib-preview-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
  width: 280px;
  padding: 4px 0;
}
.sib-preview-item {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 6px 8px;
  border-radius: var(--radius-row);
  border: 0;
  background: transparent;
  color: inherit;
  text-align: left;
  cursor: pointer;
}
.sib-preview-item:hover {
  background: var(--affordance-row-hover);
}
.sib-seg {
  display: inline-flex;
  border: 1px solid var(--border-standard);
  border-radius: var(--radius-capsule);
  padding: 2px;
  background: var(--surface-inset);
  gap: 2px;
}
.sib-seg button {
  border: 0;
  background: transparent;
  color: var(--text-subtle);
  font: inherit;
  font-size: 12px;
  font-weight: 500;
  padding: 4px 10px;
  border-radius: var(--radius-capsule);
  cursor: pointer;
  transition: background-color 140ms ease, color 140ms ease;
}
.sib-seg button[aria-checked="true"] {
  background: var(--surface-control-selected);
  color: var(--text-control-selected);
}
.sib-rule-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
  padding: 10px 0;
  border-bottom: 1px solid var(--border-standard);
}
.sib-rule-row:last-child { border-bottom: 0; }

/* Two-way Reactions & Message Actions */
.sib-msg-actions {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  margin-left: auto;
  opacity: 0.72;
  transition: opacity 120ms ease;
}
.sib-msg:hover .sib-msg-actions,
.sib-msg:focus-within .sib-msg-actions {
  opacity: 1;
}
.sib-mini-btn {
  border: 0;
  background: transparent;
  color: var(--text-subtle);
  padding: 2px 5px;
  border-radius: 6px;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 3px;
  font-size: 11.5px;
  line-height: 1;
  transition: background-color 120ms ease, color 120ms ease;
}
.sib-mini-btn:hover {
  background: var(--affordance-row-hover);
  color: var(--text-primary);
}
.sib-reactions-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 5px;
  margin-top: 6px;
}
.sib-reaction-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  border-radius: 999px;
  border: 1px solid var(--border-standard);
  background: var(--surface-panel);
  color: var(--text-standard);
  font-size: 12px;
  line-height: 1.3;
  cursor: pointer;
  transition: border-color 120ms ease, background-color 120ms ease;
}
.sib-reaction-pill:hover {
  background: var(--affordance-row-hover);
}
.sib-reaction-pill[data-mine="true"] {
  border-color: var(--border-accent);
  background: color-mix(in srgb, var(--affordance-mention-self) 70%, var(--surface-panel));
  color: var(--text-primary);
  font-weight: 550;
}
.sib-reaction-add {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 22px;
  border-radius: 999px;
  border: 1px dashed var(--border-standard);
  background: transparent;
  color: var(--text-subtle);
  cursor: pointer;
  font-size: 12px;
}
.sib-reaction-add:hover {
  background: var(--affordance-row-hover);
  color: var(--text-primary);
}
.sib-emoji-picker {
  margin-top: 6px;
  padding: 8px;
  border: 1px solid var(--border-standard);
  border-radius: var(--radius-row);
  background: var(--surface-panel);
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.14);
  display: flex;
  flex-direction: column;
  gap: 6px;
  max-width: 312px;
}
.sib-emoji-picker-head {
  display: flex;
  align-items: center;
  gap: 6px;
}
.sib-emoji-filter {
  flex: 1;
  min-width: 0;
  padding: 4px 8px;
  font-size: 12px;
  border-radius: 6px;
  border: 1px solid var(--border-standard);
  background: var(--surface-inset);
  color: inherit;
}
.sib-emoji-close {
  border: 0;
  background: transparent;
  color: var(--text-subtle);
  width: 24px;
  height: 24px;
  border-radius: 6px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  flex-shrink: 0;
}
.sib-emoji-close:hover {
  background: var(--affordance-row-hover);
  color: var(--text-primary);
}
.sib-emoji-grid {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  max-height: 156px;
  overflow-y: auto;
}
.sib-emoji-btn {
  border: 0;
  background: transparent;
  padding: 4px 6px;
  border-radius: 6px;
  cursor: pointer;
  font-size: 15px;
  line-height: 1.1;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  color: var(--text-primary);
}
.sib-emoji-btn:hover {
  background: var(--affordance-row-hover);
}
.sib-custom-emoji {
  width: 17px;
  height: 17px;
  object-fit: contain;
  display: inline-block;
  vertical-align: -3px;
}
.sib-attachments {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 6px;
}
.sib-file-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 5px 10px;
  border: 1px solid var(--border-standard);
  border-radius: var(--radius-row);
  background: var(--surface-panel);
  color: var(--text-standard);
  font-size: 12px;
  cursor: pointer;
}
.sib-file-chip:hover {
  background: var(--affordance-row-hover);
}
.sib-img-trigger {
  border: 0;
  padding: 0;
  background: transparent;
  cursor: zoom-in;
  display: inline-flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 4px;
  max-width: 100%;
}
.sib-img-preview {
  max-width: 280px;
  max-height: 200px;
  border-radius: var(--radius-row);
  border: 1px solid var(--border-standard);
  object-fit: cover;
  display: block;
  background: var(--surface-inset);
  transition: opacity 140ms ease, border-color 140ms ease;
}
.sib-img-trigger:hover .sib-img-preview {
  border-color: var(--border-primary);
}
.sib-lightbox-backdrop {
  position: fixed;
  inset: 0;
  z-index: 9999;
  background: rgba(0, 0, 0, 0.72);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
}
.sib-lightbox-card {
  max-width: min(92vw, 960px);
  max-height: 90vh;
  background: var(--surface-panel);
  border: 1px solid var(--border-standard);
  border-radius: var(--radius-container);
  display: flex;
  flex-direction: column;
  overflow: hidden;
  box-shadow: 0 20px 60px rgba(0, 0, 0, 0.45);
}
.sib-lightbox-head,
.sib-lightbox-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 10px 14px;
  border-bottom: 1px solid var(--border-standard);
}
.sib-lightbox-foot {
  border-bottom: 0;
  border-top: 1px solid var(--border-standard);
}
.sib-lightbox-img {
  max-width: min(88vw, 920px);
  max-height: 72vh;
  object-fit: contain;
  display: block;
  background: var(--surface-inset);
}
.sib-diag-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
  max-height: 55vh;
  overflow-y: auto;
}
.sib-diag-item {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 9px 11px;
  border: 1px solid var(--border-standard);
  border-radius: var(--radius-row);
  background: var(--surface-inset-subtle);
  font-size: 13px;
}
.sib-diag-dot {
  width: 9px;
  height: 9px;
  border-radius: 999px;
  margin-top: 5px;
  flex-shrink: 0;
}
.sib-diag-dot[data-status="pass"] { background: var(--surface-status-success); }
.sib-diag-dot[data-status="warn"] { background: var(--text-warning); }
.sib-diag-dot[data-status="fail"] { background: var(--surface-status-danger); }

/* Private Research & Multi-Agent Workroom */
.sib-workroom {
  display: flex;
  flex-direction: column;
  gap: 8px;
  flex-shrink: 0;
}
.sib-workroom-label {
  font-size: 11px;
  font-weight: 650;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  color: var(--text-metadata);
  display: flex;
  align-items: center;
  gap: 6px;
}
.sib-step-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11.5px;
  font-weight: 550;
  border: 1px solid var(--border-standard);
  background: var(--surface-panel);
  color: var(--text-subtle);
}
.sib-step-pill[data-tone="attention"] {
  border-color: var(--border-warning);
  color: var(--text-warning);
}
.sib-step-pill[data-tone="working"] {
  border-color: var(--border-standard);
  color: var(--text-subtle);
}
.sib-step-pill[data-tone="done"] {
  border-color: var(--border-success-subtle);
  color: var(--text-success);
}
.sib-step-pill[data-tone="error"] {
  border-color: var(--border-danger);
  color: var(--text-danger);
}
.sib-busy-dot {
  width: 6px;
  height: 6px;
  border-radius: 999px;
  background: currentColor;
  flex-shrink: 0;
  animation: sibPulseDot 1.3s ease-in-out infinite;
}
@keyframes sibPulseDot {
  0%, 100% { opacity: 0.35; }
  50% { opacity: 1; }
}
.sib-findings-table {
  display: flex;
  flex-direction: column;
  gap: 6px;
  max-width: 560px;
}
.sib-finding-row {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 16px;
  font-size: 13px;
  line-height: 1.45;
  padding-top: 5px;
  border-top: 1px solid color-mix(in srgb, var(--border-standard) 45%, transparent);
}
.sib-finding-row:first-child {
  padding-top: 0;
  border-top: 0;
}
.sib-finding-label {
  color: var(--text-standard);
  min-width: 0;
}
.sib-finding-val {
  color: var(--text-primary);
  font-weight: 650;
  white-space: nowrap;
  flex-shrink: 0;
  font-variant-numeric: tabular-nums;
}
.sib-findings-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
  max-width: 78ch;
  max-height: 360px;
  overflow-y: auto;
  padding-right: 4px;
}
.sib-finding-item {
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding-top: 9px;
  border-top: 1px solid color-mix(in srgb, var(--border-standard) 55%, transparent);
}
.sib-finding-item:first-child {
  padding-top: 0;
  border-top: 0;
}
.sib-finding-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--text-primary);
  line-height: 1.38;
  overflow-wrap: anywhere;
}
.sib-finding-answer {
  font-size: 13px;
  color: var(--text-standard);
  line-height: 1.5;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.sib-code {
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 0.88em;
  padding: 1px 5px;
  border-radius: 5px;
  background: var(--surface-inset);
  border: 1px solid color-mix(in srgb, var(--border-standard) 60%, transparent);
  color: var(--text-primary);
}
.sib-source-list {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  padding-top: 2px;
}
.sib-source-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 9px;
  border-radius: 999px;
  border: 1px solid var(--border-standard);
  background: var(--surface-panel);
  color: var(--text-link);
  font-size: 11.5px;
  line-height: 1.35;
  text-decoration: none;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sib-source-chip:hover {
  background: var(--affordance-row-hover);
  text-decoration: underline;
}
.sib-findings-caveat {
  font-size: 12.5px;
  color: var(--text-subtle);
  line-height: 1.45;
  border-left: 2px solid var(--border-standard);
  padding-left: 9px;
  max-width: 78ch;
  overflow-wrap: anywhere;
}
.sib-voice-textarea {
  width: 100%;
  min-height: 110px;
  max-height: 240px;
  resize: vertical;
  padding: 10px 12px;
  border-radius: var(--radius-row);
  border: 1px solid var(--border-standard);
  background: var(--surface-panel);
  color: var(--text-primary);
  font: inherit;
  font-size: 13px;
  line-height: 1.45;
}
.sib-voice-textarea:focus {
  outline: none;
  border-color: var(--border-focus);
}
.sib-findings-collapsed {
  border: 1px solid var(--border-standard);
  border-radius: var(--radius-row);
  background: var(--surface-inset-subtle);
  padding: 7px 11px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  width: 100%;
  text-align: left;
  font: inherit;
  font-size: 12.5px;
  color: var(--text-standard);
  cursor: pointer;
}
.sib-findings-collapsed:hover {
  background: var(--affordance-row-hover);
}
.sib-fig-match {
  text-decoration: underline;
  text-decoration-style: dashed;
  text-decoration-color: var(--text-subtle);
  text-underline-offset: 3px;
}
.sib-fig-unmatched {
  text-decoration: underline;
  text-decoration-style: dashed;
  text-decoration-color: var(--text-warning);
  text-underline-offset: 3px;
  background: color-mix(in srgb, var(--affordance-warning) 28%, transparent);
  border-radius: 3px;
  padding: 0 2px;
  color: var(--text-primary);
}
.sib-fig-pulse {
  outline: 2px solid var(--border-warning);
  outline-offset: 1px;
}
.sib-sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}
.sib-research-card {
  border: 1px solid var(--border-standard);
  border-radius: var(--radius-container);
  background: var(--surface-inset-subtle);
  padding: 11px 13px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.sib-research-body {
  font-size: 13px;
  line-height: 1.5;
  color: var(--text-standard);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  max-width: 78ch;
  max-height: 300px;
  overflow-y: auto;
}
.sib-inline-input {
  flex: 1;
  min-width: 0;
  padding: 6px 10px;
  border-radius: var(--radius-capsule);
  border: 1px solid var(--border-standard);
  background: var(--surface-inset);
  color: inherit;
  font: inherit;
  font-size: 12.5px;
}
.sib-refine-banner {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 10px;
  border-radius: var(--radius-row);
  background: var(--surface-inset);
  font-size: 12px;
}
.sib-fig-check {
  border-radius: var(--radius-row);
  padding: 8px 11px;
  font-size: 12.5px;
  display: flex;
  flex-direction: column;
  gap: 3px;
  border: 1px solid var(--border-success-subtle);
  background: color-mix(in srgb, var(--surface-status-success) 10%, var(--surface-panel));
}
.sib-fig-check[data-warn="true"] {
  border-color: var(--border-warning);
  background: color-mix(in srgb, var(--affordance-warning) 16%, var(--surface-panel));
}
.sib-brief-link {
  border: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
  padding: 0;
  cursor: pointer;
}
.sib-brief-link:hover {
  text-decoration: underline;
}
.sib-check-label {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--text-subtle);
  cursor: pointer;
  user-select: none;
}
.sib-chan-row {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 7px 10px;
  border: 0;
  border-radius: var(--radius-row);
  background: transparent;
  color: var(--text-standard);
  font: inherit;
  font-size: 13px;
  text-align: left;
  cursor: pointer;
}
.sib-chan-row:hover {
  background: var(--affordance-row-hover);
}
.sib-chan-row[data-selected="true"] {
  background: var(--surface-control-selected);
  color: var(--text-control-selected);
  font-weight: 550;
}
.sib-chan-section {
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.03em;
  text-transform: uppercase;
  color: var(--text-metadata);
  padding: 10px 10px 4px;
}
.sib-chan-section-btn {
  display: flex;
  align-items: center;
  gap: 5px;
  width: 100%;
  margin-top: 6px;
  padding: 5px 8px;
  border: 0;
  border-radius: var(--radius-row);
  background: transparent;
  color: var(--text-metadata);
  font: inherit;
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.03em;
  text-transform: uppercase;
  text-align: left;
  cursor: pointer;
}
.sib-chan-section-btn:first-child {
  margin-top: 2px;
}
.sib-chan-section-btn:hover {
  background: var(--affordance-row-hover);
  color: var(--text-subtle);
}
.sib-chan-section-count {
  margin-left: auto;
  font-weight: 500;
  font-variant-numeric: tabular-nums;
  opacity: 0.8;
}
.sib-chan-more-btn {
  display: flex;
  align-items: center;
  width: 100%;
  padding: 5px 10px 5px 28px;
  border: 0;
  border-radius: var(--radius-row);
  background: transparent;
  color: var(--text-metadata);
  font: inherit;
  font-size: 12px;
  text-align: left;
  cursor: pointer;
}
.sib-chan-more-btn:hover {
  background: var(--affordance-row-hover);
  color: var(--text-standard);
}
.sib-codeblock {
  margin: 6px 0;
  padding: 8px 10px;
  border-radius: 7px;
  border: 1px solid var(--border-standard);
  background: var(--surface-inset);
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 12px;
  line-height: 1.45;
  overflow-x: auto;
  white-space: pre;
  color: var(--text-primary);
}
.sib-blockquote {
  border-left: 3px solid var(--border-standard);
  padding-left: 10px;
  margin: 4px 0;
  color: var(--text-subtle);
}
.sib-quote-card {
  margin-top: 6px;
  padding: 7px 10px;
  border-radius: 6px;
  border: 1px solid color-mix(in srgb, var(--border-standard) 70%, transparent);
  border-left: 3px solid var(--border-accent);
  background: var(--surface-panel);
  display: flex;
  flex-direction: column;
  gap: 3px;
  font-size: 12.5px;
  line-height: 1.45;
}
.sib-reply-link {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  margin-top: 6px;
  padding: 2px 7px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--text-link);
  font: inherit;
  font-size: 12px;
  font-weight: 550;
  cursor: pointer;
}
.sib-reply-link:hover {
  background: var(--affordance-row-hover);
  text-decoration: underline;
}
@keyframes sibSpin {
  from { transform: rotate(0deg); }
  to { transform: rotate(360deg); }
}
.sib-spin {
  animation: sibSpin 900ms linear infinite;
}

@media (prefers-reduced-motion: reduce) {
  .sib-detail-col,
  .sib-draft-card,
  .sib-review-card,
  .sib-shimmer,
  .sib-busy-dot,
  .sib-spin {
    animation: none !important;
  }
  .sib-shimmer {
    background: none;
    color: var(--text-subtle);
  }
}
/* Unified Slack + Private work layout (wide side-by-side & narrow pinned-message) */
.sib-split[data-wide] .sib-list-col { width: clamp(268px, 23%, 340px); container-type: inline-size; }
.sib-panes {
  display: grid;
  grid-template-columns: minmax(0, var(--slack-share, 1fr)) 1px minmax(0, var(--private-share, 1fr));
  flex: 1;
  min-width: 0;
  min-height: 0;
}
.sib-panes[data-solo] { grid-template-columns: minmax(0, 1fr); }
.sib-panes .sib-detail-col, .sib-detail-col[data-unified] { animation: none; }
.sib-slack-pane .sib-ask-scroll > *, .sib-slack-pane .sib-composer-dock > * { max-width: none; }
.sib-slack-pane .sib-ask-scroll { padding: 0; gap: 0; }
.sib-scroll-wrap { position: relative; display: flex; flex-direction: column; flex: 1 1 0%; min-height: 0; }
.sib-slack-pane .sib-msgs { display: flex; flex-direction: column; margin-top: auto; padding-top: var(--space-2); }
.sib-new-below { position: absolute; inset-inline: 0; bottom: 8px; display: flex; justify-content: center; pointer-events: none; }
.sib-new-below > * { pointer-events: auto; background: var(--surface-popover); box-shadow: var(--shadow-sm); }
.sib-slack-pane .sib-msg { padding: 10px var(--space-4); }
.sib-slack-pane .sib-msg + .sib-msg { border-top: 0; }
@media (hover: hover) { .sib-slack-pane .sib-msg:not(:hover):not(:focus-within) .sib-msg-actions { opacity: 0; } }
.sib-slack-pane .sib-msg-text { font-size: 14px; }
.sib-slack-pane .sib-composer-dock { border-top: 0; padding-top: var(--space-2); max-height: calc(100% - 150px); }
.sib-slack-pane .sib-composer-box > .sib-row { min-height: 40px; }
.sib-slack-pane .sib-textarea { font-size: 14px; min-height: 63px; field-sizing: content; }
.sib-pane-head {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  min-height: 48px;
  padding: var(--space-2) var(--space-4);
  border-bottom: 1px solid var(--border-standard);
  flex-shrink: 0;
  font-size: 14px;
  white-space: nowrap;
  min-width: 0;
}
.sib-pane-head strong { color: var(--text-primary); overflow: hidden; text-overflow: ellipsis; min-width: 0; }
.sib-pane-head .sib-muted { overflow: hidden; text-overflow: ellipsis; min-width: 0; }
.sib-pinned-latest {
  display: flex;
  flex-direction: column;
  gap: 4px;
  max-height: 26%;
  min-height: 58px;
  flex-shrink: 0;
  overflow: hidden;
  padding: 10px var(--space-4);
  background: var(--surface-message-highlight);
  border-bottom: 1px solid var(--border-standard);
  font-size: 13px;
}
.sib-pinned-body {
  font-size: 13.5px;
  line-height: 1.45;
  color: var(--text-primary);
  white-space: pre-wrap;
  overflow-y: auto;
  overflow-wrap: anywhere;
}
.sib-your-reply { font-size: 13px; color: var(--text-subtle); }
.sib-your-reply summary { cursor: pointer; user-select: none; min-height: 22px; line-height: 22px; }
.sib-your-reply-text {
  margin-top: 4px;
  padding: 6px 8px;
  border-radius: var(--radius-control);
  background: var(--surface-panel);
  border: 1px solid var(--border-standard);
  color: var(--text-subtle);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.sib-divider { position: relative; background: var(--border-standard); cursor: col-resize; touch-action: none; z-index: 1; outline: 0; }
.sib-divider::before { content: ""; position: absolute; inset: 0 -6px; }
.sib-divider::after { content: ""; position: absolute; top: calc(50% - 20px); left: -2px; width: 5px; height: 40px; border-radius: 999px; background: var(--border-primary); opacity: 0; transition: opacity 140ms ease; }
.sib-divider:hover::after, .sib-divider:focus-visible::after { opacity: 1; }
.sib-divider:focus-visible::after { background: var(--border-focus); }
.sib-list-divider { flex: 0 0 1px; width: 1px; align-self: stretch; }
.sib-list-col[data-resizable="true"] { border-right: 0; }
.sib-format-bar {
  position: relative;
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 2px;
  padding-bottom: 5px;
  border-bottom: 1px solid color-mix(in srgb, var(--border-standard) 75%, transparent);
}
.sib-format-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 24px;
  height: 24px;
  padding: 0 5px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--text-subtle);
  font: inherit;
  font-size: 12px;
  font-weight: 600;
  line-height: 1;
  cursor: pointer;
}
.sib-format-btn:hover:not(:disabled) {
  background: var(--affordance-row-hover);
  color: var(--text-primary);
}
.sib-format-btn[aria-pressed="true"] {
  background: var(--surface-control-selected);
  color: var(--text-control-selected);
}
.sib-format-btn:disabled {
  opacity: 0.4;
  cursor: default;
}
.sib-format-sep {
  width: 1px;
  height: 14px;
  margin: 0 3px;
  background: var(--border-standard);
}
.sib-format-popover {
  position: absolute;
  left: 0;
  bottom: calc(100% + 6px);
  z-index: 20;
  width: 268px;
  max-height: 230px;
  overflow-y: auto;
  padding: 8px;
  border: 1px solid var(--border-standard);
  border-radius: var(--radius-container);
  background: var(--surface-popover, var(--surface-primary));
  box-shadow: var(--shadow-sm, 0 8px 24px rgba(0, 0, 0, 0.12));
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.sib-format-preview {
  padding: 7px 10px;
  border-radius: var(--radius-row);
  border: 1px solid color-mix(in srgb, var(--border-standard) 75%, transparent);
  background: var(--surface-inset-subtle, var(--surface-panel));
  font-size: 13px;
  line-height: 1.5;
  color: var(--text-primary);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  max-height: 130px;
  overflow-y: auto;
}
.sib-private {
  display: flex;
  flex-direction: column;
  flex: 1 1 0%;
  min-width: 0;
  min-height: 0;
  background: var(--surface-inset-subtle);
}
.sib-private-scroll {
  flex: 1 1 0%;
  min-height: 0;
  overflow-y: auto;
  padding: var(--space-4);
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
}
.sib-private-scroll > * { flex-shrink: 0; }
.sib-private-scroll::before { content: ""; margin-top: auto; }
.sib-turns { display: flex; flex-direction: column; gap: var(--space-2); }
.sib-turn-you { display: flex; margin-top: var(--space-2); }
.sib-turns .sib-turn-you:first-child { margin-top: 0; }
.sib-turn-q { font-size: 14px; font-weight: 600; line-height: 1.45; color: var(--text-primary); overflow-wrap: anywhere; }
.sib-turn-head { font-size: 13px; min-height: 28px; }
.sib-turn-head strong { color: var(--text-primary); }
.sib-turn-body { display: flex; flex-direction: column; gap: var(--space-2); font-size: 14px; line-height: 1.5; }
.sib-past {
  display: flex;
  align-items: center;
  gap: 4px;
  align-self: flex-start;
  max-width: 100%;
  padding: 4px 0;
  border: 0;
  background: transparent;
  color: var(--text-subtle);
  font: inherit;
  font-size: 13px;
  text-align: left;
  cursor: pointer;
}
.sib-past:hover { color: var(--text-primary); }
.sib-metrics { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--space-3) var(--space-4); padding: var(--space-1) 0 var(--space-2); }
.sib-metric { position: relative; display: flex; flex-direction: column-reverse; justify-content: flex-end; gap: 2px; min-width: 0; }
.sib-metric-value { font-size: 22px; line-height: 1.2; font-weight: 600; letter-spacing: -0.02em; color: var(--text-primary); font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
.sib-metric-label { font-size: 13px; line-height: 1.4; color: var(--text-subtle); overflow-wrap: anywhere; }
.sib-answers { display: flex; flex-direction: column; gap: var(--space-3); }
.sib-answer { position: relative; display: flex; flex-direction: column; gap: 2px; padding-inline-end: 36px; min-width: 0; }
.sib-answer .sib-metric-label { color: var(--text-primary); font-weight: 600; }
.sib-add { position: absolute; top: -2px; inset-inline-end: 0; opacity: 0; }
.sib-metric:hover .sib-add, .sib-answer:hover .sib-add, .sib-add:focus-within { opacity: 1; }
@media (hover: none) { .sib-add { opacity: 1; } }
.sib-answer-source { display: flex; flex-wrap: wrap; gap: 4px 12px; }
.sib-askbox {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  padding: 10px 12px;
  border: 1px solid var(--border-standard);
  border-radius: var(--radius-container);
  background: var(--surface-panel);
}
.sib-askbox:focus-within { border-color: var(--border-focus); }
.sib-askbox-input { width: 100%; min-height: 28px; border: 0; outline: 0; background: transparent; color: var(--text-primary); font: inherit; font-size: 14px; }
.sib-askbox-input::placeholder { color: var(--text-metadata); }
.sib-private-ask { flex-shrink: 0; padding: 0 var(--space-4) var(--space-4); }
.sib-private-dock {
  flex-shrink: 0;
  max-height: 55%;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  padding: var(--space-3) var(--space-4) var(--space-4);
  border-top: 1px solid var(--border-standard);
}
.sib-suggestion { font-size: 14px; line-height: 1.5; color: var(--text-primary); white-space: pre-wrap; overflow-wrap: anywhere; }
.sib-suggestion[data-stale] { color: var(--text-subtle); }
.sib-stale { font-size: 13px; line-height: 1.45; color: var(--text-primary); font-weight: 500; }
.sib-private[data-compact] .sib-pane-head { padding: var(--space-2) var(--space-3); min-height: 44px; }
.sib-private[data-compact] .sib-private-scroll { padding: var(--space-3); gap: var(--space-3); }
.sib-private[data-compact] .sib-private-ask { padding: 0 var(--space-3) var(--space-3); }
.sib-private[data-compact] .sib-private-dock { padding: var(--space-3); max-height: 48%; }
.sib-private[data-compact] .sib-metrics { gap: var(--space-2) var(--space-3); }
.sib-private[data-compact] .sib-metric-value { font-size: 20px; }
.sib-detail-col[data-unified] .sib-pane-head { padding: var(--space-2) var(--space-3); min-height: 44px; }
.sib-detail-col[data-unified] .sib-pinned-latest { padding: 8px var(--space-3); }
`;
