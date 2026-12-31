/** 仅在 Studio 主面板挂载样式；色彩跟随宿主明暗主题。 */
export const styles = `
.as-studio {
  --as-inset: clamp(14px, 3.5vw, 36px);
  --as-width: 64rem;
  --as-web-bubble: #D2E3FF; --as-mirror-bubble: #F2F3F5;
  --as-agent-bubble: var(--dsw-alias-bg-layer-1, #ffffff); --as-agent-border: var(--dsw-alias-border-l1, #dee0e3);
  --as-bubble-ink: var(--dsw-alias-label-primary, #1f2329);
  display: flex; flex-direction: column; height: 100%; min-height: 0; min-width: 0;
  container: as-studio / inline-size;
  background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary);
}
body[data-ds-dark-theme] .as-studio {
  --as-web-bubble: #123062; --as-mirror-bubble: #2B2D30;
  --as-agent-bubble: var(--dsw-alias-bg-layer-1, #1a1a1a); --as-agent-border: var(--dsw-alias-border-l1, #33353a);
  --as-bubble-ink: var(--dsw-alias-label-primary, #f0f2f5);
}
.as-studio *, .as-studio { box-sizing: border-box; }
.as-studio :is(h1, h2, h3, h4, p) { margin: 0; }
.as-studio h1 { font-size: 19px; line-height: 1.4; font-weight: 650; }
.as-studio h2 { font-size: 23px; line-height: 1.35; font-weight: 650; }
.as-studio h3 { font-size: 15px; line-height: 1.35; font-weight: 630; }
.as-studio .as-header {
  padding: 14px var(--as-inset) 10px;
  padding-inline-start: max(var(--as-inset), var(--dsh-frame-leading-clearance, 0px));
  padding-block-start: max(14px, var(--dsh-frame-top-clearance, 0px));
  border-bottom: 1px solid var(--dsw-alias-border-l2);
  flex: none;
}
.as-studio .as-brand, .as-studio .as-nav, .as-studio .as-banner {
  max-width: var(--as-width); margin-inline: auto; width: 100%;
}
.as-studio .as-brand, .as-studio .as-nav, .as-studio .as-meta, .as-studio .as-actions, .as-studio .as-pager {
  display: flex; align-items: center; flex-wrap: wrap; gap: 6px 9px; min-width: 0;
}
.as-studio .as-brand { justify-content: space-between; }
.as-studio .as-workspace { display: flex; flex: 1; min-height: 0; min-width: 0; }
.as-studio .as-sidebar {
  flex: 0 0 13rem; min-width: 0; padding: 12px; overflow: auto; overscroll-behavior: contain;
  border-inline-end: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-1);
}
.as-studio .as-nav, .as-studio .as-project-nav { display: grid; gap: 5px; align-items: stretch; }
.as-studio .as-nav .as-count { margin-inline-start: auto; }
.as-studio .as-project-nav { border-top: 1px solid var(--dsw-alias-border-l2); margin-top: 12px; padding-top: 12px; }
.as-studio .as-project-nav h3 { color: var(--dsw-alias-label-secondary); font-size: 12px; }
.as-studio .as-project-nav .as-card { padding: 8px; }
.as-studio .as-project-nav-archived summary { cursor: pointer; color: var(--dsw-alias-label-secondary); padding: 5px 3px; }
.as-studio .as-project-nav-archived .as-button { width: 100%; }
.as-studio .as-banner { padding: 8px var(--as-inset) 0; }
.as-studio .as-content { min-height: 0; flex: 1; overflow: auto; overscroll-behavior: contain; }
.as-studio .as-chat, .as-studio .as-detail {
  width: 100%; max-width: calc(var(--as-width) + 2 * var(--as-inset)); margin-inline: auto; padding: 16px var(--as-inset);
  display: flex; flex-direction: column; gap: 12px; min-width: 0;
}
.as-studio .as-chat {
  height: 100%; min-height: 260px; max-width: none; position: relative; isolation: isolate;
  padding-inline: max(var(--as-inset), calc((100% - var(--as-width)) / 2));
}
.as-studio .as-drop-overlay {
  position: absolute; inset: 6px; z-index: 1; pointer-events: none; display: grid; place-items: center;
  border: 2px dashed var(--dsw-alias-state-business-primary, #245bdb); border-radius: 12px;
  background: color-mix(in srgb, var(--as-agent-bubble) 86%, transparent);
}
.as-studio .as-drop-overlay strong { color: var(--dsw-alias-state-business-primary, #245bdb); font-size: 18px; }
.as-studio .as-view-heading { display: flex; align-items: flex-start; flex-wrap: wrap; gap: 8px 12px; }
.as-studio .as-heading-copy { min-width: 0; flex: 1 1 12rem; overflow-wrap: anywhere; }
.as-studio .as-heading-copy p { margin-top: 4px; color: var(--dsw-alias-label-secondary); }
.as-studio .as-back { align-self: start; }
.as-studio .as-detail { padding-bottom: 32px; align-items: stretch; }
.as-studio .as-detail > .as-button { align-self: start; }
.as-studio .as-timeline {
  min-height: 0; flex: 1; overflow: auto; overscroll-behavior: contain;
  display: flex; flex-direction: column; gap: 14px; scrollbar-gutter: stable; padding: 2px 4px 4px 2px;
}
.as-studio .as-button, .as-studio input, .as-studio select, .as-studio textarea {
  font: inherit; color: var(--dsw-alias-label-primary);
  border: 1px solid var(--dsw-alias-border-l2); border-radius: 8px; background: var(--dsw-alias-bg-layer-1);
  min-height: 30px; padding: 4px 9px; min-width: 0; max-width: 100%;
}
.as-studio .as-button { display: inline-flex; align-items: center; gap: 5px; cursor: pointer; text-align: start; overflow-wrap: anywhere; }
.as-studio .as-nav button { background: transparent; border-color: transparent; }
.as-studio .as-button:not(:disabled):hover, .as-studio .as-button[aria-current='page'] {
  background: var(--dsw-alias-bg-module-platform);
}
.as-studio .as-button.as-primary { background: var(--dsw-alias-button-primary-fill); color: var(--dsw-alias-label-primary-foreground); }
.as-studio .as-button.as-primary:not(:disabled):hover { background: var(--dsw-alias-button-primary-hover); }
.as-studio :is(button, textarea, input, select):disabled { opacity: .55; cursor: not-allowed; }
.as-studio :is(button, textarea, input, select, summary, [tabindex]):focus-visible {
  outline: 2px solid var(--dsw-alias-state-business-primary); outline-offset: 2px;
}
.as-studio textarea { display: block; padding: 7px 10px; width: 100%; min-height: 52px; resize: vertical; }
.as-studio .as-card {
  padding: 12px 14px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 12px;
  background: var(--dsw-alias-bg-layer-1); display: grid; gap: 8px; overflow-wrap: anywhere;
}
.as-studio .as-message {
  --as-foot-motion: 200ms cubic-bezier(.2, .8, .2, 1);
  flex: none; width: 100%; min-width: 0; align-self: start; display: grid;
  grid-template-columns: 32px minmax(0, 1fr); align-items: start; column-gap: 9px; overflow-wrap: anywhere;
}
.as-studio .as-message-column { grid-column: 2; min-width: 0; display: grid; grid-template-columns: minmax(0, 1fr); justify-items: start; container-type: inline-size; }
.as-studio .as-byline { margin-bottom: 4px; }
.as-studio .as-channel { padding: 0 5px; border-radius: 4px; background: var(--as-mirror-bubble); }
.as-studio :is(.as-bubble-wrap, .as-bubble) { width: fit-content; min-width: 0; max-width: min(680px, 100%); }
.as-studio :is(.as-bubble-wrap, .as-bubble):has(.as-code-block, .as-table-scroll, .as-artifacts) { max-width: 100%; }
.as-studio .as-bubble {
  display: grid; grid-template-columns: minmax(0, 1fr); gap: 6px; padding: 8px 12px; color: var(--as-bubble-ink);
  border-radius: 10px; background: var(--as-agent-bubble); border: 1px solid var(--as-agent-border);
}
.as-studio .as-message[data-role='user'] .as-bubble { background: var(--as-mirror-bubble); border: 0; }
.as-studio .as-message[data-role='user'][data-channel='gui'] .as-bubble { background: var(--as-web-bubble); }
.as-studio .as-message:is([data-group='middle'], [data-group='end']) { margin-top: -8px; }
.as-studio [data-group='start'] .as-bubble { border-radius: 10px 10px 10px 4px; }
.as-studio [data-group='middle'] .as-bubble { border-radius: 4px 10px 10px 4px; }
.as-studio [data-group='end'] .as-bubble { border-radius: 4px 10px 10px 10px; }
.as-studio .as-replies {
  display: inline-flex; align-items: center; gap: 4px; margin-top: 4px; padding: 2px 6px; min-height: 24px; border: 0; border-radius: 6px;
  background: transparent; font-size: 13px; color: var(--dsw-alias-state-business-primary, #245bdb);
}
.as-studio .as-replies:not(:disabled):hover { background: var(--dsw-alias-state-business-tertiary, var(--as-web-bubble)); }
/* 仿飞书轻回复头：竖线加单行摘录，点击打开话题或被回复的消息。 */
.as-studio .as-reply-context {
  display: block; min-width: 0; max-width: 100%; padding: 0 8px; text-align: start; font: inherit; font-size: 12px; line-height: 1.6;
  color: var(--dsw-alias-label-secondary); background: transparent; border: 0; border-inline-start: 2px solid var(--dsw-alias-border-l2, #bbbfc4);
  cursor: pointer; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.as-studio .as-reply-context:hover { color: var(--dsw-alias-state-business-primary, #245bdb); }
.as-studio .as-bubble :is(.as-fields, .as-artifacts) { grid-template-columns: minmax(0, 1fr); }
.as-studio .as-message-foot { display: grid; grid-template-rows: 1fr; max-width: 100%; min-width: 0; margin-top: 4px; }
.as-studio .as-message-foot-row { display: flex; align-items: center; flex-wrap: wrap; row-gap: 2px; min-height: 0; min-width: 0; }
.as-studio .as-message-foot[data-has-status='false'] .as-message-foot-row { overflow: clip; }
.as-studio .as-message-tools { max-width: 100%; min-width: 0; }
.as-studio .as-delivery[data-tone] { font-weight: 650; }
.as-studio .as-message-tools .as-actions { gap: 3px; }
.as-studio .as-message-tools .as-button {
  min-height: 22px; font-size: 12px; padding: 1px 7px; border-radius: 6px; color: var(--dsw-alias-label-secondary); background: transparent;
}
.as-studio .as-message-tools .as-button:focus-visible { outline-offset: -2px; }
/* 只裁剪正在收起的轨道，不用轨道宽度重排按钮；窄屏仍按消息列宽换行。 */
.as-studio .as-message-foot[data-has-status='true'] .as-message-tools {
  display: grid; grid-template-columns: minmax(0, 1fr); overflow: clip; margin-inline-end: 6px;
}
.as-studio .as-message-foot[data-has-status='true'] .as-actions { width: max-content; max-width: calc(100cqi - 6px); }
/* 触屏默认展开。只有支持悬停且整条消息没有焦点时才收起，按钮始终保留在 Tab 顺序中。 */
@media (hover: hover) {
  .as-studio .as-message { transition: margin-top var(--as-foot-motion); }
  .as-studio .as-message-foot { transition: grid-template-rows var(--as-foot-motion), opacity var(--as-foot-motion), margin-top var(--as-foot-motion); }
  .as-studio .as-message-tools {
    transition: grid-template-columns var(--as-foot-motion), opacity var(--as-foot-motion), margin-inline-end var(--as-foot-motion), transform var(--as-foot-motion);
  }
  .as-studio .as-message:not(:hover, :focus-within) .as-message-foot[data-has-status='true'] .as-message-tools {
    grid-template-columns: minmax(0, 0fr); opacity: 0; margin-inline-end: 0; transform: translateX(-4px); pointer-events: none;
  }
  .as-studio .as-message:not(:hover, :focus-within) .as-message-foot[data-has-status='false'] {
    grid-template-rows: 0fr; opacity: 0; margin-top: 0; pointer-events: none;
  }
  .as-studio .as-message:has(.as-message-foot[data-has-status='false']):is(:hover, :focus-within) + .as-message:is([data-group='middle'], [data-group='end']) { margin-top: -2px; }
}
.as-studio .as-working { transition: opacity .16s; }
.as-studio .as-working[aria-hidden='true'] { opacity: 0; }
.as-studio .as-working .as-dot { animation: as-breathe 1.3s ease-in-out infinite alternate; }
@keyframes as-breathe { from { opacity: .35; } to { opacity: 1; } }
@media (prefers-reduced-motion: reduce) {
  .as-studio :is(.as-message, .as-message-foot, .as-message-tools, .as-working, .as-switch input) { transition: none; }
  .as-studio .as-switch input::after { transition: none; }
  .as-studio .as-working .as-dot { animation: none; }
}
.as-studio .as-avatar {
  width: 32px; height: 32px; padding: 6px; border-radius: 50%; color: var(--dsw-alias-label-primary);
  background: var(--dsw-alias-bg-layer-2); border: 1px solid var(--dsw-alias-border-l2);
}
.as-studio [data-role='assistant'] .as-avatar { color: var(--dsw-alias-state-business-primary); }
.as-studio [data-role='leader'] .as-avatar { color: var(--dsw-alias-state-success-primary); }
.as-studio .as-markdown { display: grid; grid-template-columns: minmax(0, 1fr); gap: .65em; min-width: 0; line-height: 1.55; }
.as-studio .as-markdown :is(p, blockquote) { white-space: pre-wrap; }
.as-studio .as-markdown :is(ul, ol, blockquote, pre, h5, h6) { margin: 0; }
.as-studio .as-markdown h1 { font-size: 1.5em; }
.as-studio .as-markdown h2 { font-size: 1.3em; }
.as-studio .as-markdown h3 { font-size: 1.15em; }
.as-studio .as-markdown :is(ul, ol) { padding-inline-start: 1.6em; }
.as-studio .as-markdown blockquote { padding-inline-start: .85em; border-inline-start: 3px solid var(--dsw-alias-border-selected); color: var(--dsw-alias-label-secondary); }
.as-studio .as-markdown hr { width: 100%; margin: .3em 0; border: 0; border-top: 1px solid var(--dsw-alias-border-l2); }
.as-studio .as-markdown a { color: var(--dsw-alias-state-business-primary); text-decoration: underline; }
.as-studio .as-markdown code { font-family: ui-monospace, monospace; }
.as-studio .as-markdown :not(pre) > code { padding: 1px 4px; background: var(--dsw-alias-bg-layer-2); border-radius: 4px; }
.as-studio .as-code-block { min-width: 0; background: var(--dsw-alias-bg-layer-2); border-radius: 8px; }
.as-studio .as-code-block pre { overflow: auto; padding: 8px 12px; white-space: pre; }
.as-studio .as-code-tools { display: flex; align-items: center; gap: 8px; padding: 4px 6px 0 12px; color: var(--dsw-alias-label-secondary); font-size: 12px; }
.as-studio .as-code-tools [role='status'] { margin-inline-start: auto; }
.as-studio .as-table-scroll { overflow-x: auto; }
.as-studio .as-markdown table { border-collapse: collapse; }
.as-studio .as-markdown :is(th, td) { border: 1px solid var(--dsw-alias-border-l2); text-align: start; padding: 4px 9px; }
.as-studio .as-markdown th { background: var(--dsw-alias-bg-layer-2); }
.as-studio .as-nav .as-count { color: var(--dsw-alias-state-error-primary); }
.as-studio [data-focused] { outline: 2px solid var(--dsw-alias-state-business-primary); outline-offset: 1px; }
.as-studio .as-message-text { white-space: pre-wrap; overflow-wrap: anywhere; line-height: 1.55; }
.as-studio .as-meta, .as-studio .as-muted { color: var(--dsw-alias-label-secondary); font-size: 12px; }
.as-studio .as-meta strong, .as-studio .as-meta h3 { color: var(--dsw-alias-label-primary); }
.as-studio .as-pill {
  display: inline-flex; align-items: center; gap: 4px; min-height: 19px; padding: 1px 6px; border-radius: 99px;
  border: 1px solid var(--dsw-alias-border-l2); font-size: 12px; font-weight: 500;
}
.as-studio .as-count { font-variant-numeric: tabular-nums; }
.as-studio .as-dot { width: 6px; height: 6px; border-radius: 50%; background: currentColor; }
.as-studio [data-tone='warn'], .as-studio .as-warning { color: var(--dsw-alias-state-warn-label); }
.as-studio [data-tone='error'], .as-studio .as-error { color: var(--dsw-alias-state-error-primary); }
.as-studio [data-tone='success'], .as-studio .as-success { color: var(--dsw-alias-label-primary); }
.as-studio [data-tone='success'] .as-dot { background: var(--dsw-alias-state-success-primary); }
.as-studio [data-card-tone='red'] { --as-card-accent: #df3939; }
.as-studio [data-card-tone='orange'] { --as-card-accent: #eb8012; }
.as-studio [data-card-tone='blue'] { --as-card-accent: #3976eb; }
.as-studio [data-card-tone='green'] { --as-card-accent: #15965d; }
.as-studio [data-card-tone='grey'] { --as-card-accent: #8290a2; }
.as-studio :is(.as-bubble, .as-card)[data-card-tone] {
  grid-template-columns: minmax(0, 1fr); min-width: 0; padding: 0 12px 10px; border-radius: 12px;
  border-color: color-mix(in srgb, var(--as-card-accent) 32%, var(--as-agent-border)); background: var(--as-agent-bubble);
}
.as-studio .as-bubble:has(> .as-pending-item:only-child) { padding: 0; border: 0; background: transparent; }
.as-studio .as-card-header {
  display: flex; flex-wrap: wrap; align-items: center; gap: 5px 8px; margin: 0 -12px 3px; padding: 10px 12px;
  border-radius: 11px 11px 0 0; font-size: 12px; color: var(--as-bubble-ink);
  background: color-mix(in srgb, var(--as-card-accent) 17%, var(--as-agent-bubble));
}
.as-studio .as-card-header :is(h3, svg) { color: color-mix(in srgb, var(--as-card-accent) 35%, var(--as-bubble-ink)); }
.as-studio .as-card-header h3 { min-width: 0; }
.as-studio .as-bubble > hr { margin: 3px 0; border: 0; border-top: 1px solid var(--as-agent-border); }
.as-studio .as-pending-badge { border: 0; }
.as-studio .as-pending-badge[data-tone='info'] {
  color: color-mix(in srgb, var(--dsw-alias-state-business-primary, #245bdb) 75%, var(--as-bubble-ink));
  background: var(--dsw-alias-state-business-tertiary, var(--as-web-bubble));
}
.as-studio .as-pending-badge[data-tone='success'] {
  color: color-mix(in srgb, var(--dsw-alias-state-success-primary, #13864a) 45%, var(--as-bubble-ink));
  background: var(--dsw-alias-state-success-tertiary, color-mix(in srgb, #27ad68 16%, var(--as-agent-bubble)));
}
.as-studio .as-pending-badge[data-tone='neutral'] { color: var(--dsw-alias-label-secondary); background: var(--as-mirror-bubble); }
.as-studio .as-error, .as-studio .as-warning {
  display: flex; align-items: center; gap: 8px; flex-wrap: wrap; padding: 6px 9px;
  border: 1px solid var(--dsw-alias-border-l2); border-radius: 8px; overflow-wrap: anywhere;
}
.as-studio .as-end { justify-content: flex-end; }
.as-studio .as-empty { margin: 12px 0; padding: 12px 4px; color: var(--dsw-alias-label-secondary); }
.as-studio .as-topic-root { display: grid; gap: 6px; }
.as-studio .as-topic-divider {
  display: flex; align-items: center; gap: 10px; padding-block: 4px; font-size: 12px; color: var(--dsw-alias-label-secondary);
}
.as-studio .as-topic-divider::after { content: ''; flex: 1; border-top: 1px solid var(--dsw-alias-border-l2); }
.as-studio .as-topic-divider span { display: inline-flex; align-items: center; gap: 4px; }
.as-studio .as-topic-divider[data-thread] span { color: var(--dsw-alias-state-business-primary, #245bdb); }
.as-studio .as-topics-entry { margin-inline-start: auto; font-size: 13px; }
.as-studio .as-topic-list { padding: 0; margin: 0; list-style: none; display: grid; gap: 8px; }
.as-studio .as-topic-row {
  width: 100%; padding: 10px 12px; background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary);
  border: 1px solid var(--dsw-alias-border-l2); border-radius: 10px; text-align: start; font: inherit; cursor: pointer;
  display: grid; gap: 5px; min-width: 0; overflow-wrap: anywhere;
}
.as-studio .as-topic-row:hover { background: var(--dsw-alias-bg-module-platform); }
.as-studio :is(.as-topic-row-head, .as-topic-row-foot) { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; }
.as-studio .as-topic-row-latest {
  padding-inline-start: 8px; border-inline-start: 2px solid var(--dsw-alias-border-l2, #bbbfc4); font-size: 13px;
  color: var(--dsw-alias-label-secondary); white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.as-studio .as-topic-row-latest strong { color: var(--dsw-alias-label-primary); font-weight: 600; }
.as-studio .as-quote {
  display: block; min-width: 0; max-width: 100%; padding: 2px 8px; text-align: start; font: inherit; font-size: 12px;
  color: var(--dsw-alias-label-secondary); background: transparent; border: 0;
  border-inline-start: 2px solid var(--dsw-alias-border-l2, #bbbfc4); cursor: pointer; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.as-studio .as-quote:hover { background: var(--dsw-alias-bg-overlay); }
.as-studio .as-reference { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; min-width: 0; overflow-wrap: anywhere; }
.as-studio .as-reference .as-quote { flex: 1 1 11rem; }
/* 仿飞书底部回复条：左侧关闭，竖线后是单行摘录。 */
.as-studio .as-reply-bar {
  display: flex; align-items: center; gap: 6px; min-width: 0; padding: 3px 8px 3px 4px; border-radius: 8px;
  background: var(--as-mirror-bubble); color: var(--dsw-alias-label-secondary); font-size: 12px;
}
.as-studio .as-reply-close {
  flex: none; display: inline-grid; place-items: center; width: 22px; height: 22px; min-height: 0; padding: 0; border: 0; border-radius: 50%;
  font: inherit; font-size: 15px; line-height: 1; color: inherit; background: transparent; cursor: pointer;
}
.as-studio .as-reply-close:hover { background: var(--dsw-alias-bg-overlay); color: var(--dsw-alias-label-primary); }
.as-studio .as-reply-bar-text {
  min-width: 0; padding-inline-start: 8px; border-inline-start: 2px solid var(--dsw-alias-border-l2, #bbbfc4);
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.as-studio .as-artifacts, .as-studio .as-composer, .as-studio .as-fields { display: grid; gap: 7px; min-width: 0; }
.as-studio .as-composer {
  flex: none; border: 1px solid var(--dsw-alias-border-l2); border-radius: 12px; padding: 9px;
  background: var(--dsw-alias-bg-layer-1);
}
.as-studio .as-composer-tools .as-send-mode { margin-inline-start: auto; }
.as-studio .as-path-attach input { flex: 1 1 14rem; }
.as-studio .as-pending-assets { display: flex; flex-wrap: wrap; gap: 5px; padding: 2px; margin: 0; max-height: 7rem; overflow: auto; list-style: none; }
.as-studio .as-pending-assets li, .as-studio .as-asset { border: 1px solid var(--dsw-alias-border-l2); border-radius: 8px; background: var(--dsw-alias-bg-layer-1); }
.as-studio .as-pending-assets li { display: flex; flex-wrap: wrap; align-items: center; gap: 5px; padding: 2px 5px; min-width: 0; max-width: 100%; font-size: 12px; overflow-wrap: anywhere; }
.as-studio .as-pending-assets .as-button { padding: 1px 5px; min-height: 24px; }
.as-studio .as-asset { display: grid; min-width: 0; grid-template-columns: minmax(0, 1fr); gap: 5px; padding: 7px 9px; overflow-wrap: anywhere; }
.as-studio .as-asset[data-merge-patch] { border-inline-start: 3px solid var(--dsw-alias-border-selected); }
.as-studio .as-asset-meta { line-height: 1.5; }
.as-studio .as-asset-meta span { display: inline-block; }
.as-studio .as-asset-meta [data-tone] { font-weight: 600; }
.as-studio .as-asset-meta span + span::before { content: '·'; margin-inline: .4em; color: var(--dsw-alias-label-secondary); }
.as-studio .as-asset .as-button[aria-pressed='true'] { border-color: var(--dsw-alias-border-selected); }
.as-studio .as-asset .as-button { font-size: 12px; }
.as-studio .as-asset-image { display: block; max-height: 22rem; max-width: 100%; object-fit: contain; }
.as-studio .as-asset-preview pre { margin: 0; padding: 8px; max-height: 20rem; overflow: auto; background: var(--dsw-alias-bg-layer-2); border-radius: 6px; }
.as-studio .as-composer textarea { min-height: min(38px, 22vh); max-height: 22vh; resize: none; overflow-y: auto; }
.as-studio .as-send-mode { color: var(--dsw-alias-label-secondary); font-size: 12px; border-color: transparent; background: transparent; }
.as-studio .as-send-choices label { display: flex; align-items: center; gap: 6px; width: fit-content; padding-block: 4px; cursor: pointer; }
.as-studio .as-send-choices input { min-height: 0; }
.as-studio .as-switch-field { display: grid; gap: 4px; padding-top: 8px; border-top: 1px solid var(--dsw-alias-border-l2); }
.as-studio .as-switch { display: flex; align-items: center; gap: 8px; width: fit-content; padding-block: 4px; cursor: pointer; }
.as-studio .as-switch input {
  appearance: none; flex: none; position: relative; width: 32px; height: 18px; min-height: 0; padding: 0; margin: 0;
  border: 0; border-radius: 99px; background: var(--dsw-alias-border-l2, #bbbfc4); cursor: pointer; transition: background .16s;
}
.as-studio .as-switch input::after {
  content: ''; position: absolute; top: 2px; inset-inline-start: 2px; width: 14px; height: 14px; border-radius: 50%;
  background: #ffffff; box-shadow: 0 1px 2px rgb(0 0 0 / .2); transition: inset-inline-start .16s;
}
.as-studio .as-switch input:checked { background: var(--dsw-alias-state-business-primary, #245bdb); }
.as-studio .as-switch input:checked::after { inset-inline-start: 16px; }
.as-studio .as-artifact { padding: 7px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 8px; }
.as-studio .as-artifact summary { cursor: pointer; }
.as-studio :is(.as-guard-disclosure, .as-receipt) { min-width: 0; border-top: 1px solid var(--as-agent-border); font-size: 13px; }
.as-studio :is(.as-guard-disclosure, .as-receipt, .as-tech) > summary {
  cursor: pointer; padding: 4px 0; font-size: 12px; line-height: 1.5; color: var(--dsw-alias-label-secondary);
}
.as-studio .as-receipt[data-tone='warn'] > summary { color: color-mix(in srgb, #db7300 45%, var(--as-bubble-ink)); font-weight: 600; }
.as-studio .as-receipt > .as-fields { padding-block: 6px; color: var(--as-bubble-ink); }
.as-studio .as-guard-interceptions { display: grid; gap: 6px; margin: 0; padding: 0; list-style: none; }
.as-studio .as-interception { display: grid; gap: 3px; font-size: 13px; overflow-wrap: anywhere; }
.as-studio .as-interception + .as-interception { border-top: 1px solid var(--as-agent-border); padding-top: 7px; }
.as-studio .as-tech .as-message-text { padding: 5px 8px; background: var(--as-mirror-bubble); }
.as-studio .as-guard-audits { margin: 0; padding: 0; list-style: none; font-size: 13px; }
.as-studio .as-guard-audits li { display: grid; gap: 4px; padding: 8px 0; overflow-wrap: anywhere; }
.as-studio .as-guard-audits li + li { border-top: 1px solid var(--dsw-alias-border-l2); }
.as-studio .as-guard-audits figure { margin: 0; padding-inline-start: 8px; border-inline-start: 2px solid var(--dsw-alias-border-l2); }
.as-studio .as-guard-audits blockquote { margin: 0; }
.as-studio .as-artifact[open] :is(.as-message-text, .as-artifact-body) { margin: 6px 0; max-height: 22rem; overflow: auto; }
.as-studio .as-search { display: flex; gap: 8px; }
.as-studio .as-search input { flex: 1; }
.as-studio .as-record-list, .as-studio .as-event-list { padding: 0; margin: 0; list-style: none; display: grid; gap: 7px; }
.as-studio .as-record-row {
  width: 100%; padding: 8px 10px; background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary);
  border: 1px solid var(--dsw-alias-border-l2); border-radius: 8px; text-align: start; font: inherit; cursor: pointer;
  display: grid; gap: 4px; overflow-wrap: anywhere;
}
.as-studio .as-record-row:hover, .as-studio .as-task-row[aria-pressed='true'] { background: var(--dsw-alias-bg-module-platform); }
.as-studio .as-task-row[aria-pressed='true'] { border-color: var(--dsw-alias-border-selected); }
.as-studio .as-task-filters { display: flex; flex-wrap: wrap; gap: 8px; }
.as-studio .as-task-filters label { flex: 0 1 14rem; }
.as-studio .as-tasks-layout { display: grid; gap: 12px; align-items: start; }
.as-studio .as-tasks-layout[data-selected] { grid-template-columns: minmax(0, 2fr) minmax(0, 3fr); }
.as-studio .as-task-list { display: grid; min-width: 0; gap: 8px; }
.as-studio .as-task-row-title { display: flex; align-items: baseline; justify-content: space-between; flex-wrap: wrap; gap: 6px 9px; }
.as-studio .as-task-snippet { color: var(--dsw-alias-label-secondary); font-size: 13px; }
.as-studio .as-facts {
  display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 9rem), 1fr));
  margin: 0; gap: 8px 12px; overflow-wrap: anywhere;
}
.as-studio .as-facts dt { color: var(--dsw-alias-label-secondary); font-size: 12px; }
.as-studio .as-facts dd { margin: 2px 0 0; min-width: 0; }
.as-studio .as-copy-id { font-size: 12px; min-height: 24px; padding: 2px 6px; background: transparent; color: var(--dsw-alias-label-secondary); }
.as-studio .as-tech .as-facts { margin-top: 6px; grid-template-columns: minmax(0, 1fr); }
.as-studio .as-tech dd { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; }
.as-studio .as-tech code { flex: 1 1 12rem; min-width: 0; user-select: all; }
.as-studio .as-task-section { border-top: 1px solid var(--dsw-alias-border-l2); padding-top: 8px; }
.as-studio .as-task-section h4 { font-size: 14px; }
.as-studio .as-task-files { margin: 0; padding-inline-start: 20px; }
.as-studio .as-check-output {
  margin: 4px 0 0; padding: 6px 8px; background: var(--dsw-alias-bg-layer-2); border-radius: 6px;
}
.as-studio .as-project-bar {
  display: grid; gap: 8px; background: var(--dsw-alias-bg-layer-1); flex: none;
  border: 1px solid var(--dsw-alias-border-l2); border-radius: 12px; padding: 9px 12px;
}
.as-studio .as-project-bar-top { display: flex; align-items: start; flex-wrap: wrap; gap: 8px 12px; }
.as-studio .as-project-facts { flex: 1 1 20rem; font-size: 13px; }
.as-studio .as-project-facts .as-message-text { max-height: 5rem; overflow: auto; }
.as-studio .as-project-drawer {
  max-height: min(38vh, 24rem); overflow: auto; overscroll-behavior: contain;
  border-top: 1px solid var(--dsw-alias-border-l2); padding: 10px 2px 2px;
}
.as-studio .as-project-actions { margin-top: 10px; padding-top: 8px; border-top: 1px solid var(--dsw-alias-border-l2); }
.as-studio .as-model-fields { border: 1px solid var(--dsw-alias-border-l2); padding: 6px 10px 10px; border-radius: 8px; min-width: 0; }
.as-studio .as-model-fields legend { font-weight: 630; }
.as-studio .as-model-grid { display: grid; gap: 8px; grid-template-columns: repeat(auto-fit, minmax(min(100%, 11rem), 1fr)); }
.as-studio .as-model-grid label { display: grid; gap: 4px; min-width: 0; font-size: 12px; color: var(--dsw-alias-label-secondary); }
.as-studio .as-model-grid select { width: 100%; font-size: 13px; }
.as-studio .as-feishu-state { display: inline-flex; align-items: center; gap: 5px; }
.as-studio :is(.as-settings-navigation, .as-settings-nav) { display: flex; flex-wrap: wrap; gap: 6px; align-items: start; }
.as-studio .as-settings-navigation { border-bottom: 1px solid var(--dsw-alias-border-l2); padding-bottom: 10px; }
.as-studio .as-settings-update-nav { padding-inline-start: 6px; border-inline-start: 1px solid var(--dsw-alias-border-l2); }
.as-studio .as-settings-navigation [aria-current='page'] { border-color: var(--dsw-alias-border-selected); font-weight: 650; }
.as-studio .as-config-view { display: grid; gap: 12px; min-width: 0; }
.as-studio .as-config-view[hidden] { display: none; }
.as-studio .as-update-heading { justify-content: space-between; }
.as-studio .as-update-health { border-top: 1px solid var(--dsw-alias-border-l2); padding-top: 8px; }
.as-studio .as-update-record[data-confirming] { border-inline-start: 3px solid var(--dsw-alias-state-warn-label); }
.as-studio .as-setting-panel { padding: 0; border: 0; margin: 0; min-width: 0; }
.as-studio .as-setting-field { display: grid; gap: 4px; min-width: 0; align-content: start; }
.as-studio .as-setting-field select { width: 100%; }
.as-studio .as-setting-row { display: grid; gap: 4px; min-width: 0; }
.as-studio .as-settings-code { display: block; padding: 7px 9px; background: var(--dsw-alias-bg-layer-2); border-radius: 7px; overflow-wrap: anywhere; }
.as-studio .as-settings a { color: var(--dsw-alias-label-primary); text-decoration: underline; text-underline-offset: 2px; }
.as-studio .as-settings-dialog {
  width: min(90%, 34rem); max-height: 85vh; padding: 16px; overflow: auto; margin: auto;
  border: 1px solid var(--dsw-alias-border-l2); border-radius: 12px;
  color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-layer-1);
}
.as-studio .as-settings-dialog::backdrop { background: var(--dsw-alias-bg-overlay); }
.as-studio .as-settings-dialog form { display: grid; gap: 12px; }
.as-studio .as-settings-changes { margin-block: 0; padding-inline-start: 22px; }
.as-studio .as-visually-hidden { position: absolute; clip-path: inset(50%); width: 1px; height: 1px; overflow: hidden; white-space: nowrap; }
@container as-studio (max-width: 58rem) {
  .as-studio .as-tasks-layout[data-selected] { grid-template-columns: minmax(0, 1fr); }
  .as-studio .as-task-detail { grid-row: 1; }
}
@container as-studio (max-width: 42rem) {
  .as-studio .as-workspace { flex-direction: column; }
  .as-studio .as-sidebar {
    flex: none; max-height: min(40%, 20rem); border-inline-end: 0; border-bottom: 1px solid var(--dsw-alias-border-l2);
    padding: 8px var(--as-inset);
  }
  .as-studio .as-nav { display: flex; }
  .as-studio .as-project-nav { grid-template-columns: repeat(2, minmax(0, 1fr)); padding-top: 6px; margin-top: 6px; }
  .as-studio .as-project-nav > :is(h3, div, details) { grid-column: 1 / -1; }
}
@media (pointer: coarse) {
  .as-studio :is(button, input, select, summary), .as-studio .as-message-tools .as-button, .as-studio .as-replies,
  .as-studio .as-send-choices label, .as-studio .as-switch { min-height: 44px; }
  .as-studio .as-reply-close { width: 36px; height: 36px; min-height: 36px; }
  .as-studio .as-switch input { min-height: 0; }
  .as-studio .as-artifact summary { padding-block: 10px; }
}
`
