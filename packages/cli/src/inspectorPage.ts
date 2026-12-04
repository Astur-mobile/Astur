import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { DeviceInfo } from '@astur-mobile/protocol';
import type { DeviceBootstrapInfo, InspectorDeviceAction } from './inspectorServer.js';

// The Inspector's browser page: the HTML, CSS and client script the server
// sends, plus the device actions its menus offer. Kept apart from the server
// so each can be read on its own.

const INSPECTOR_VERSION = readInspectorVersion();

export interface InspectorDeviceActionDefinition {
  id: InspectorDeviceAction;
  label: string;
  group: 'device' | 'navigation';
}

const BASE_INSPECTOR_DEVICE_ACTIONS: readonly InspectorDeviceActionDefinition[] = [
  { id: 'refresh', label: 'Refresh Screen', group: 'device' },
  { id: 'tree.refresh', label: 'Refresh UI Tree', group: 'device' },
  { id: 'orientation.portrait', label: 'Portrait', group: 'device' },
  { id: 'orientation.landscape', label: 'Landscape', group: 'device' },
  { id: 'keyboard.dismiss', label: 'Dismiss Keyboard', group: 'device' },
];

const LOCK_INSPECTOR_DEVICE_ACTIONS: readonly InspectorDeviceActionDefinition[] = [
  { id: 'device.lock', label: 'Lock', group: 'device' },
  { id: 'device.unlock', label: 'Unlock', group: 'device' },
];

const ANDROID_NAVIGATION_ACTIONS: readonly InspectorDeviceActionDefinition[] = [
  { id: 'navigation.back', label: 'Back', group: 'navigation' },
  { id: 'navigation.home', label: 'Home', group: 'navigation' },
  { id: 'navigation.recents', label: 'Recents', group: 'navigation' },
];

const ALL_INSPECTOR_DEVICE_ACTIONS = [
  ...BASE_INSPECTOR_DEVICE_ACTIONS,
  ...LOCK_INSPECTOR_DEVICE_ACTIONS,
  ...ANDROID_NAVIGATION_ACTIONS,
] as const;

export function getInspectorDeviceActionDefinitions(device: Pick<DeviceInfo, 'platform' | 'kind'>): InspectorDeviceActionDefinition[] {
  const actions = [...BASE_INSPECTOR_DEVICE_ACTIONS];

  if (device.platform === 'android' || (device.platform === 'ios' && device.kind === 'simulator')) {
    actions.push(...LOCK_INSPECTOR_DEVICE_ACTIONS);
  }

  if (device.platform === 'android') {
    actions.push(...ANDROID_NAVIGATION_ACTIONS);
  }

  return actions;
}

export function inspectorDeviceActionLabel(action: InspectorDeviceAction): string {
  return ALL_INSPECTOR_DEVICE_ACTIONS.find((candidate) => candidate.id === action)?.label ?? action;
}

function renderInspectorDeviceActionMenu(device: DeviceInfo): string {
  const actions = getInspectorDeviceActionDefinitions(device);
  const groups = [
    { id: 'device', label: 'Device' },
    { id: 'navigation', label: 'Navigation' },
  ] as const;

  return groups.map((group) => {
    const groupActions = actions.filter((action) => action.group === group.id);
    if (!groupActions.length) {
      return '';
    }

    const items = groupActions.map((action) => (
      `<button type="button" class="device-action-btn icon" data-action="${action.id}" data-label="${escHtml(action.label)}" title="${escHtml(action.label)}" aria-label="${escHtml(action.label)}">${inspectorDeviceActionIcon(action.id)}</button>`
    )).join('');

    return `<div class="device-menu-section"><div class="device-menu-label">${group.label}</div><div class="device-menu-actions">${items}</div></div>`;
  }).join('');
}

function inspectorDeviceActionIcon(action: InspectorDeviceAction): string {
  switch (action) {
    case 'refresh':
      return iconSvg('<path d="M21 12a9 9 0 0 1-9 9 8.7 8.7 0 0 1-6.2-2.6"/><path d="M3 12a9 9 0 0 1 15.2-6.5"/><path d="M18 2v4h-4"/><path d="M6 22v-4h4"/>');
    case 'tree.refresh':
      return iconSvg('<path d="M21 12a9 9 0 0 1-9 9 8.7 8.7 0 0 1-6.2-2.6"/><path d="M3 12a9 9 0 0 1 15.2-6.5"/><path d="M18 2v4h-4"/><path d="M6 22v-4h4"/><path d="M12 7v4"/><path d="M9 11h6"/><path d="M8 16h8"/>');
    case 'orientation.portrait':
      return iconSvg('<rect x="7" y="2" width="10" height="20" rx="2"/><path d="M11 18h2"/>');
    case 'orientation.landscape':
      return iconSvg('<rect x="2" y="7" width="20" height="10" rx="2"/><path d="M18 11v2"/>');
    case 'keyboard.dismiss':
      return iconSvg('<rect x="3" y="5" width="18" height="12" rx="2"/><path d="M7 9h.01M11 9h.01M15 9h.01M19 9h.01M7 13h10"/><path d="m8 21 4-4 4 4"/>');
    case 'device.lock':
      return iconSvg('<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>');
    case 'device.unlock':
      return iconSvg('<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 7.7-1.5"/>');
    case 'navigation.back':
      return iconSvg('<path d="m12 19-7-7 7-7"/><path d="M19 12H5"/>');
    case 'navigation.home':
      return iconSvg('<path d="m3 10 9-7 9 7"/><path d="M5 10v10h14V10"/><path d="M9 20v-6h6v6"/>');
    case 'navigation.recents':
      return iconSvg('<rect x="4" y="5" width="14" height="14" rx="2"/><path d="M8 3h12v12"/>');
  }
}

function iconSvg(paths: string): string {
  return `<svg viewBox="0 0 24 24" aria-hidden="true">${paths}</svg>`;
}

export function toBootstrapDevice(device: DeviceInfo): DeviceBootstrapInfo {
  return {
    id: device.id,
    name: device.name,
    platform: device.platform,
    kind: device.kind
  };
}

// ─── Inspector HTML app ───────────────────────────────────────────────────────

export function buildInspectorHtml(device: DeviceInfo): string {
  const title = `Astur Inspector — ${device.name}`;
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>${escHtml(title)}</title>
<style>
*,*::before,*::after{box-sizing:border-box;margin:0;padding:0}
:root{
  --bg:#0d1117;--surface:#161b22;--surface2:#21262d;--border:#30363d;
  --text:#e6edf3;--text-dim:#8b949e;--text-muted:#484f58;
  --accent:#1f6feb;--accent-hover:#388bfd;--green:#3fb950;--red:#f85149;
  --yellow:#d29922;--purple:#8b5cf6;--radius:6px;--font:system-ui,sans-serif;
  --mono:"SFMono-Regular",Consolas,monospace;
}
html,body{height:100%;overflow:hidden;background:var(--bg);color:var(--text);font:13px/1.5 var(--font)}
/* Layout */
#app{display:grid;grid-template-rows:48px 1fr;height:100vh}
#topbar{display:flex;align-items:center;gap:10px;padding:0 14px;border-bottom:1px solid var(--border);background:var(--surface);flex-shrink:0}
#main{display:grid;grid-template-columns:300px 10px minmax(0,1fr) 10px 340px;overflow:hidden}
/* Top bar */
#logo{height:22px;object-fit:contain;flex-shrink:0}
#logo-text{font-weight:700;font-size:14px;color:var(--text);margin-right:4px}
#version-chip{padding:2px 8px;border:1px solid var(--border);border-radius:999px;font-size:11px;line-height:1;color:var(--text-muted);background:rgba(255,255,255,.03)}
.tb-sep{width:1px;height:24px;background:var(--border);margin:0 4px}
#device-switcher{position:relative;display:flex;align-items:center}
#device-chip{display:flex;align-items:center;gap:6px;padding:4px 10px;background:var(--surface2);border-radius:var(--radius);font-size:12px;color:var(--text-dim)}
#device-chip{cursor:pointer;border:1px solid transparent}
#device-chip:hover,#device-switcher.open #device-chip{border-color:var(--accent);color:var(--accent-hover)}
#device-list-menu{display:none;position:absolute;top:calc(100% + 8px);left:0;width:min(380px,calc(100vw - 28px));max-height:min(420px,calc(100vh - 70px));overflow:auto;padding:10px;border:1px solid var(--border);border-radius:10px;background:var(--surface);box-shadow:0 18px 40px rgba(0,0,0,.35);z-index:35}
#device-switcher.open #device-list-menu{display:flex;flex-direction:column;gap:8px}
#live-badge{padding:3px 8px;border-radius:10px;font-size:11px;font-weight:600;background:#1a3d1a;color:var(--green);border:1px solid #2e6b2e;display:flex;align-items:center;gap:4px}
#live-badge.connecting{background:#3a2a10;color:var(--yellow);border-color:#6a4e20}
#live-badge::before{content:'';width:7px;height:7px;border-radius:50%;background:currentColor;flex-shrink:0}
#device-controls{position:relative;display:flex;align-items:center;gap:8px}
#device-menu-btn{padding:6px 12px;border-radius:var(--radius);border:1px solid var(--border);font-size:12px;font-weight:600;cursor:pointer;background:var(--surface2);color:var(--text);transition:all .15s}
#device-menu-btn:hover,#device-controls.open #device-menu-btn{border-color:var(--accent);color:var(--accent-hover)}
#device-status{flex:1;min-width:0;font-size:11px;color:var(--text-muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;text-align:center;padding:0 12px}
#device-status[data-tone="pending"]{color:var(--yellow)}
#device-status[data-tone="success"]{color:var(--green)}
#device-status[data-tone="error"]{color:var(--red)}
#device-menu{display:none;position:absolute;top:calc(100% + 8px);right:0;width:min(440px,calc(100vw - 28px));max-height:min(620px,calc(100vh - 70px));overflow:auto;padding:10px;border:1px solid var(--border);border-radius:10px;background:var(--surface);box-shadow:0 18px 40px rgba(0,0,0,.35);z-index:30}
#device-controls.open #device-menu{display:flex;flex-direction:column;gap:10px}
.device-menu-section{display:flex;flex-direction:column;gap:6px}
.device-menu-label{font-size:10px;font-weight:700;letter-spacing:.06em;color:var(--text-muted);text-transform:uppercase}
.device-menu-actions{display:flex;flex-wrap:wrap;gap:6px}
.device-action-btn{padding:5px 10px;border-radius:var(--radius);border:1px solid var(--border);font-size:11px;font-weight:600;cursor:pointer;background:var(--surface2);color:var(--text)}
.device-action-btn:hover{border-color:var(--accent);color:var(--accent-hover)}
.device-action-btn.danger{color:var(--red);border-color:#4a1414}
.device-action-btn.danger:hover{border-color:var(--red);color:var(--red);background:rgba(248,81,73,.08)}
.device-action-btn.danger:disabled{opacity:.55;cursor:not-allowed}
#terminated-overlay{position:fixed;inset:0;z-index:9999;display:flex;align-items:center;justify-content:center;background:rgba(7,17,31,.82);backdrop-filter:blur(4px)}
#terminated-overlay .terminated-card{max-width:420px;margin:24px;padding:28px 32px;border-radius:12px;border:1px solid var(--border);background:var(--surface);text-align:center;box-shadow:0 20px 60px rgba(0,0,0,.45)}
#terminated-overlay h2{margin:0 0 10px;font-size:18px;color:var(--text)}
#terminated-overlay p{margin:0;font-size:13px;line-height:1.5;color:var(--text-muted)}
.device-action-btn.icon{width:32px;height:30px;padding:0;display:inline-flex;align-items:center;justify-content:center}
.device-action-btn.icon svg{width:15px;height:15px;stroke:currentColor;stroke-width:2;fill:none;stroke-linecap:round;stroke-linejoin:round}
.device-row{display:flex;gap:6px;align-items:center}
.device-row.upload-zone.drag-active .device-input,.device-row.upload-zone.drag-active .device-action-btn{border-color:var(--accent);background:rgba(31,111,235,.08)}
.device-help{font-size:10px;line-height:1.45;color:var(--text-muted);padding:0 2px}
#app-upload-selection{min-height:14px;color:var(--text-dim)}
.device-input{min-width:0;flex:1;background:var(--surface2);border:1px solid var(--border);border-radius:var(--radius);padding:6px 8px;font:11px var(--font);color:var(--text);outline:none}
.device-input:focus{border-color:var(--accent)}
.device-list{display:flex;flex-direction:column;gap:4px;max-height:150px;overflow:auto}
.device-choice{display:flex;justify-content:space-between;gap:8px;width:100%;text-align:left;padding:7px 8px;border-radius:var(--radius);border:1px solid var(--border);background:var(--surface2);color:var(--text);cursor:pointer;font-size:11px}
.device-choice.active{border-color:var(--accent);color:var(--accent-hover)}
.device-choice small{color:var(--text-muted)}
#record-btn{padding:6px 14px;border-radius:var(--radius);border:none;font-size:12px;font-weight:600;cursor:pointer;background:var(--surface2);color:var(--text);border:1px solid var(--border);display:flex;align-items:center;gap:6px;transition:all .15s}
#record-btn.active{background:#3a0a0a;color:var(--red);border-color:#6e1515}
#record-btn::before{content:'';width:8px;height:8px;border-radius:50%;background:currentColor;flex-shrink:0}
#export-btn{padding:6px 14px;border-radius:var(--radius);border:1px solid var(--accent);font-size:12px;font-weight:600;cursor:pointer;background:var(--accent);color:#fff;transition:all .15s}
#export-btn:hover{background:var(--accent-hover)}
/* Left panel */
#left-panel{display:flex;flex-direction:column;overflow:hidden;background:var(--surface);min-width:0}
.panel-header{padding:10px 14px;font-size:11px;font-weight:700;letter-spacing:.05em;color:var(--text-dim);text-transform:uppercase;border-bottom:1px solid var(--border);flex-shrink:0}
#inspector-section{display:flex;flex-direction:column;overflow:hidden;flex:1}
#inspector-hint{padding:12px 14px;font-size:12px;color:var(--text-dim);border-bottom:1px solid var(--border);flex-shrink:0}
#action-section{display:flex;flex-direction:column;gap:8px;padding:10px 14px;border-bottom:1px solid var(--border);flex-shrink:0}
.action-mode-row{display:grid;grid-template-columns:1fr 1fr;gap:6px}
.mode-btn,.element-action-btn{min-height:30px;padding:5px 10px;border-radius:var(--radius);border:1px solid var(--border);font-size:11px;font-weight:700;cursor:pointer;background:var(--surface2);color:var(--text);transition:border-color .15s,color .15s,background .15s}
.mode-btn:hover,.element-action-btn:hover{border-color:var(--accent);color:var(--accent-hover)}
.mode-btn.active{border-color:var(--accent);color:var(--accent-hover);background:rgba(31,111,235,.12)}
.element-action-row{display:grid;grid-template-columns:auto minmax(0,1fr) auto;gap:6px;align-items:center}
.element-action-input{min-width:0;height:30px;background:var(--surface2);border:1px solid var(--border);border-radius:var(--radius);padding:5px 8px;font:11px var(--font);color:var(--text);outline:none}
.element-action-input:focus{border-color:var(--accent)}
.mode-btn:disabled,.element-action-btn:disabled,.element-action-input:disabled{opacity:.45;cursor:not-allowed;color:var(--text-muted)}
.mode-btn:disabled:hover,.element-action-btn:disabled:hover{border-color:var(--border);color:var(--text-muted)}
#locator-section{padding:12px 14px;flex-shrink:0}
#best-locator-label{font-size:10px;font-weight:700;letter-spacing:.06em;color:var(--text-muted);text-transform:uppercase;margin-bottom:6px}
#best-locator-code{display:flex;align-items:flex-start;gap:8px;background:var(--surface2);border:1px solid var(--border);border-radius:var(--radius);padding:8px 10px;font:12px/1.4 var(--mono);color:var(--accent-hover);word-break:break-all}
#alternatives-label{font-size:10px;font-weight:700;letter-spacing:.06em;color:var(--text-muted);text-transform:uppercase;margin:10px 0 6px}
#alternatives-list{display:flex;flex-direction:column;gap:3px}
.alt-item{display:flex;align-items:center;gap:8px;padding:5px 8px;border-radius:var(--radius);cursor:pointer;border:1px solid transparent}
.alt-item:hover{background:var(--surface2);border-color:var(--border)}
.locator-code{flex:1;min-width:0}
.alt-code{flex:1;font:11px/1.3 var(--mono);color:var(--text-dim);word-break:break-all}
.alt-score{font-size:10px;padding:1px 5px;border-radius:3px;font-weight:700;background:var(--surface2);color:var(--green);flex-shrink:0}
.copy-btn{position:relative;flex-shrink:0;width:28px;height:28px;border:1px solid var(--border);border-radius:var(--radius);background:transparent;color:var(--text-muted);cursor:pointer;transition:border-color .15s,color .15s,background .15s}
.copy-btn:hover{border-color:var(--accent);color:var(--accent-hover);background:rgba(31,111,235,.08)}
.copy-btn.copied{border-color:var(--green);color:var(--green);background:rgba(63,185,80,.08)}
.copy-btn::before,.copy-btn::after{content:'';position:absolute;border:1.5px solid currentColor;border-radius:2px}
.copy-btn::before{top:7px;left:9px;width:10px;height:12px;background:var(--surface)}
.copy-btn::after{top:10px;left:6px;width:10px;height:12px}
#details-section{flex:1;overflow-y:auto;border-top:1px solid var(--border)}
#details-table{width:100%;border-collapse:collapse;font-size:12px}
#details-table td{padding:5px 14px;border-bottom:1px solid var(--border)}
#details-table td:first-child{color:var(--text-muted);width:40%;font-size:11px}
#details-table td:last-child{color:var(--text);font:11px/1.4 var(--mono);word-break:break-all}
#inspector-footer{display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;padding:10px 14px;border-top:1px solid var(--border);flex-shrink:0}
#legal-note{font-size:10px;color:var(--text-muted);line-height:1.4}
/* Center mirror */
#center-panel{display:flex;flex-direction:column;align-items:center;justify-content:center;padding:12px 18px 16px;overflow:hidden;background:var(--bg)}
#phone-shell{position:relative;background:transparent;border:none;padding:0;box-shadow:none;flex-shrink:0}
#phone-notch{display:none}
#mirror-stage{position:relative;cursor:crosshair;overflow:hidden;border-radius:28px;background:#0a0a0f;box-shadow:0 24px 64px rgba(0,0,0,.48),0 0 0 1px rgba(255,255,255,.08);width:360px;height:720px;max-width:calc(100vw - 420px);max-height:calc(100vh - 96px)}
#mirror-stage[data-mode="interact"]{cursor:pointer}
#mirror-stage[data-mode="drag"]{cursor:grab}
#mirror-stage.dragging{cursor:grabbing}
#mirror-img{display:block;max-width:100%;user-select:none;pointer-events:none;border-radius:inherit}
#mirror-img.placeholder{opacity:.15}
#highlight-overlay{position:absolute;top:0;left:0;width:100%;height:100%;pointer-events:none}
.el-highlight{position:absolute;border:2px solid var(--purple);background:rgba(139,92,246,.12);border-radius:2px;transition:all .1s}
.el-label{position:absolute;top:-18px;left:0;background:var(--purple);color:#fff;font:10px/18px var(--mono);padding:0 5px;border-radius:3px;white-space:nowrap}
#mirror-status{margin-top:12px;font-size:11px;color:var(--text-muted);text-align:center}
#busy-overlay{position:absolute;inset:0;display:none;align-items:center;justify-content:center;flex-direction:column;gap:10px;background:rgba(13,17,23,.72);z-index:5;text-align:center;padding:24px}
#busy-overlay.active{display:flex}
.spinner{width:34px;height:34px;border-radius:50%;border:3px solid rgba(255,255,255,.18);border-top-color:var(--accent-hover);animation:spin .8s linear infinite}
.busy-label{font-size:12px;font-weight:600;color:var(--text)}
.busy-subtitle{font-size:11px;color:var(--text-muted);max-width:220px}
@keyframes spin{to{transform:rotate(360deg)}}
#left-column-splitter,#right-column-splitter{position:relative;cursor:col-resize;background:var(--surface);border-left:1px solid var(--border);border-right:1px solid var(--border)}
#left-column-splitter::before,#right-column-splitter::before{content:'';position:absolute;top:50%;left:50%;width:4px;height:44px;border-radius:999px;background:var(--border);transform:translate(-50%,-50%)}
/* Right panel */
#right-panel{display:grid;grid-template-rows:minmax(240px,1.2fr) 10px minmax(180px,.8fr);overflow:hidden;background:var(--surface);min-width:0}
#right-splitter{position:relative;cursor:row-resize;background:var(--surface);border-top:1px solid var(--border);border-bottom:1px solid var(--border)}
#right-splitter::before{content:'';position:absolute;top:50%;left:50%;width:44px;height:4px;border-radius:999px;background:var(--border);transform:translate(-50%,-50%)}
/* Tree panel */
#tree-panel{display:flex;flex-direction:column;overflow:hidden;min-height:0}
#tree-search-row{padding:8px 10px;border-bottom:1px solid var(--border);flex-shrink:0;display:flex;gap:6px}
#tree-search{flex:1;background:var(--surface2);border:1px solid var(--border);border-radius:var(--radius);padding:5px 8px;font:12px var(--font);color:var(--text);outline:none}
#tree-search:focus{border-color:var(--accent)}
#tree-list{flex:1;overflow:auto;padding:4px 0}
.tree-empty{padding:16px 12px;font-size:12px;color:var(--text-muted);text-align:center}
.tree-node{display:flex;align-items:center;gap:4px;padding:2px 8px;cursor:pointer;border-left:2px solid transparent;transition:background .1s;min-width:100%;width:max-content}
.tree-node:hover{background:var(--surface2)}
.tree-node.selected{background:rgba(31,111,235,.15);border-left-color:var(--accent)}
.tree-node.hidden{opacity:.35}
.tree-expander{width:14px;flex-shrink:0;font-size:10px;color:var(--text-muted);cursor:pointer;user-select:none}
.tree-type{font:10px/1 var(--mono);color:var(--text-muted);flex-shrink:0;white-space:nowrap}
.tree-title{font-size:11px;color:var(--text-dim);flex:0 0 auto;white-space:nowrap}
/* Code panel */
#code-panel{display:flex;flex-direction:column;overflow:hidden;min-height:0}
#code-tabs{display:flex;border-bottom:1px solid var(--border);flex-shrink:0}
.code-tab{padding:7px 14px;font-size:12px;font-weight:600;font-family:inherit;cursor:pointer;color:var(--text-muted);background:transparent;border:none;border-bottom:2px solid transparent;appearance:none;-webkit-appearance:none;transition:all .1s}
.code-tab:hover{color:var(--text)}
.code-tab.active{color:var(--accent-hover);border-bottom-color:var(--accent-hover)}
#code-view{flex:1;display:flex;flex-direction:column;overflow:hidden}
#code-lang-tabs{display:flex;gap:0;border-bottom:1px solid var(--border);flex-shrink:0;align-items:center;padding-right:8px}
#code-script-copy-btn{margin-left:auto}
#code-block{flex:1;overflow:auto;padding:10px 12px;font:11px/1.6 var(--mono);color:#c9d1d9;background:var(--bg);white-space:pre;tab-size:2}
#steps-view{flex:1;display:flex;flex-direction:column;overflow:hidden}
#steps-toolbar{display:flex;gap:6px;padding:8px 10px;border-bottom:1px solid var(--border);flex-shrink:0}
.step-btn{padding:4px 10px;font-size:11px;font-weight:600;border-radius:var(--radius);border:1px solid var(--border);background:var(--surface2);color:var(--text);cursor:pointer}
.step-btn:hover{border-color:var(--accent);color:var(--accent-hover)}
.step-btn:disabled{opacity:.45;cursor:not-allowed;color:var(--text-muted)}
.step-btn:disabled:hover{border-color:var(--border);color:var(--text-muted)}
#clear-btn{margin-left:auto;color:var(--red);border-color:#4a1414}
#steps-table-wrap{flex:1;overflow-y:auto}
#steps-table{width:100%;border-collapse:collapse;font-size:11px}
#steps-table th{padding:5px 10px;text-align:left;color:var(--text-muted);font-size:10px;text-transform:uppercase;letter-spacing:.05em;border-bottom:1px solid var(--border);background:var(--surface)}
#steps-table td{padding:5px 10px;border-bottom:1px solid var(--border);font:11px/1.4 var(--mono)}
#steps-table td:first-child{color:var(--text-muted);width:30px}
#steps-table td:nth-child(2){color:var(--green)}
#steps-table td:nth-child(3){color:var(--text-dim);word-break:break-all}
#steps-table td:last-child{color:var(--yellow)}
#step-composer{display:none;padding:10px;border-bottom:1px solid var(--border);background:var(--surface)}
#step-composer.active{display:block}
.composer-grid{display:grid;grid-template-columns:1fr;gap:8px}
.composer-row{display:flex;gap:6px}
.composer-input,.composer-select{min-width:0;flex:1;background:var(--surface2);border:1px solid var(--border);border-radius:var(--radius);padding:6px 8px;font:11px var(--font);color:var(--text)}
.composer-actions{display:flex;justify-content:flex-end;gap:6px}
/* Scrollbars */
::-webkit-scrollbar{width:6px;height:6px}::-webkit-scrollbar-track{background:transparent}::-webkit-scrollbar-thumb{background:var(--border);border-radius:3px}
</style>
</head>
<body>
<div id="app">
  <!-- Top bar -->
  <header id="topbar">
    <img id="logo" src="" alt="" onerror="this.style.display='none'"/>
    <span id="logo-text">Inspector</span>
    <div class="tb-sep"></div>
    <div id="device-switcher">
      <button id="device-chip" type="button" title="Switch device" aria-haspopup="true" aria-expanded="false">
        <span id="platform-icon">📱</span>
        <span id="device-name">${escHtml(device.name)}</span>
      </button>
      <div id="device-list-menu">
        <div class="device-menu-label">Devices</div>
        <div id="device-list" class="device-list"></div>
      </div>
    </div>
    <div id="live-badge" class="connecting">Connecting…</div>
    <span id="device-status" aria-live="polite"></span>
    <div id="device-controls">
      <button id="device-menu-btn" type="button" aria-haspopup="true" aria-expanded="false">Controls</button>
      <div id="device-menu">
        <div class="device-menu-section">
          <div class="device-menu-label">App</div>
          <div class="device-row">
            <input id="app-identifier-input" class="device-input" placeholder="package or bundle id"/>
            <button type="button" class="device-action-btn" id="launch-app-btn">Launch</button>
          </div>
          <div id="app-upload-row" class="device-row upload-zone">
            <input id="app-upload-input" class="device-input" type="file" accept=".apk,.ipa,.app"/>
            <button type="button" class="device-action-btn" id="install-app-btn">Install</button>
          </div>
          <div id="app-upload-hint" class="device-help">Android installs use .apk. iOS Simulator uses a simulator-built .app from Xcode. Real iPhone/iPad installs use a signed .ipa.</div>
          <div id="app-upload-selection" class="device-help"></div>
          <div class="device-row">
            <input id="permission-input" class="device-input" placeholder="permission, e.g. camera"/>
            <button type="button" class="device-action-btn" id="grant-permission-btn">Grant</button>
            <button type="button" class="device-action-btn" id="revoke-permission-btn">Revoke</button>
          </div>
          <div class="device-row">
            <button type="button" class="device-action-btn" id="clear-data-btn">Clear Data</button>
            <button type="button" class="device-action-btn" id="clear-cache-btn">Clear Cache</button>
          </div>
        </div>
        ${renderInspectorDeviceActionMenu(device)}
        <div class="device-menu-section">
          <div class="device-menu-label">Session</div>
          <div class="device-menu-actions">
            <button type="button" class="device-action-btn icon" id="release-session-btn" title="Release session" aria-label="Release session">${iconSvg('<path d="M5 17h14"/><path d="M12 4 5 13h14z"/>')}</button>
            <button type="button" class="device-action-btn icon danger" id="terminate-session-btn" title="Terminate session" aria-label="Terminate session">${iconSvg('<path d="M12 2v10"/><path d="M18.4 6.6a9 9 0 1 1-12.8 0"/>')}</button>
          </div>
          <div class="device-help"><strong>Release</strong> closes the device session but leaves the emulator/simulator running for reuse. <strong>Terminate</strong> also powers it off to free memory. Real devices stay on.</div>
        </div>
      </div>
    </div>
    <button id="record-btn" title="Toggle recording">Record</button>
    <button id="export-btn" title="Export test code (Ctrl/Cmd+S)">Export Code</button>
  </header>

  <!-- Main 3-column layout -->
  <div id="main">
    <!-- Left: Inspector panel -->
    <div id="left-panel">
      <div class="panel-header">Inspector</div>
      <div id="inspector-section">
        <div id="inspector-hint">Tap on the screen or select an element in the tree to generate locators.</div>
        <div id="action-section">
          <div class="action-mode-row" role="group" aria-label="Mirror click mode">
            <button type="button" id="inspect-mode-btn" class="mode-btn active" title="Select elements in the mirror">Inspect</button>
            <button type="button" id="interact-mode-btn" class="mode-btn" title="Tap the device without recording">Interact</button>
            <button type="button" id="drag-mode-btn" class="mode-btn" title="Press and drag on the mirror to move an element (e.g. drag-and-drop)">Drag</button>
          </div>
          <div class="element-action-row">
            <button type="button" id="element-tap-btn" class="element-action-btn" disabled>Tap</button>
            <input id="element-fill-input" class="element-action-input" placeholder="text" disabled/>
            <button type="button" id="element-fill-btn" class="element-action-btn" disabled>Fill</button>
          </div>
        </div>
        <div id="locator-section">
          <div id="best-locator-label">Best Locator</div>
          <div id="best-locator-code">—</div>
          <div id="alternatives-label">Alternatives</div>
          <div id="alternatives-list"></div>
        </div>
        <div id="details-section">
          <table id="details-table">
            <tbody id="details-body"></tbody>
          </table>
        </div>
        <div id="inspector-footer">
          <span id="legal-note">© ${new Date().getFullYear()} Astur · Open source, Apache-2.0</span>
          <span id="version-chip">v${escHtml(INSPECTOR_VERSION)}</span>
        </div>
      </div>
    </div>

    <div id="left-column-splitter" title="Drag to resize the Inspector panel"></div>

    <!-- Center: Device mirror -->
    <div id="center-panel">
      <div id="phone-shell">
        <div id="phone-notch"></div>
        <div id="mirror-stage">
          <img id="mirror-img" class="placeholder" src="" alt="Device mirror" draggable="false"/>
          <div id="highlight-overlay"></div>
          <div id="busy-overlay" class="active" aria-live="polite" aria-busy="true">
            <div class="spinner"></div>
            <div id="busy-label" class="busy-label">Inspector is not ready yet</div>
            <div id="busy-subtitle" class="busy-subtitle">Astur is preparing the device, screen stream, and UI tree. This can take a few minutes on first real-device runs.</div>
          </div>
        </div>
      </div>
      <div id="mirror-status">Waiting for device…</div>
    </div>

    <div id="right-column-splitter" title="Drag to resize the UI Tree panel"></div>

    <!-- Right: Tree + Code -->
    <div id="right-panel">
      <!-- Tree -->
      <div id="tree-panel">
        <div class="panel-header" style="display:flex;align-items:center;gap:8px">
          <span>UI Tree</span>
          <span id="tree-badge" style="font-weight:400;color:var(--text-muted)"></span>
          <button type="button" class="device-action-btn icon" id="tree-refresh-btn" title="Refresh UI tree" aria-label="Refresh UI tree" style="margin-left:auto;width:26px;height:24px">${inspectorDeviceActionIcon('tree.refresh')}</button>
        </div>
        <div id="tree-search-row">
          <input id="tree-search" type="search" placeholder="Search element…"/>
        </div>
        <div id="tree-list"></div>
      </div>
      <div id="right-splitter" title="Drag to resize the UI tree"></div>
      <!-- Code / Steps -->
      <div id="code-panel">
        <div id="code-tabs">
          <div class="code-tab active" data-tab="code">Code</div>
          <div class="code-tab" data-tab="steps">Recording Steps</div>
        </div>
        <div id="code-view">
          <div id="code-lang-tabs">
            <button class="code-tab active" data-lang="typescript">TypeScript</button>
            <button class="code-tab" data-lang="javascript">JavaScript</button>
            <button id="code-script-copy-btn" class="copy-btn" type="button" title="Copy script" aria-label="Copy script"></button>
          </div>
          <pre id="code-block">// No steps recorded yet</pre>
        </div>
        <div id="steps-view" style="display:none">
          <div id="steps-toolbar">
            <button class="step-btn" id="add-tap-btn">+ Tap</button>
            <button class="step-btn" id="add-fill-btn">+ Fill</button>
            <button class="step-btn" id="add-expect-btn">+ Expect</button>
            <button class="step-btn" id="clear-btn">Clear</button>
          </div>
          <div id="step-composer">
            <div class="composer-grid">
              <div class="composer-row">
                <select id="composer-assertion" class="composer-select">
                  <option value="visible">visible</option>
                  <option value="text">text equals</option>
                  <option value="containsText">text contains</option>
                  <option value="value">value equals</option>
                  <option value="label">label equals</option>
                  <option value="type">type equals</option>
                  <option value="enabled">enabled</option>
                  <option value="disabled">disabled</option>
                  <option value="selected">selected</option>
                  <option value="focused">focused</option>
                  <option value="count">match count equals</option>
                </select>
                <input id="composer-value" class="composer-input" placeholder="value"/>
              </div>
              <div class="composer-actions">
                <button class="step-btn" id="composer-cancel-btn">Cancel</button>
                <button class="step-btn" id="composer-add-btn">Add</button>
              </div>
            </div>
          </div>
          <div id="steps-table-wrap">
            <table id="steps-table">
              <thead><tr><th>#</th><th>Action</th><th>Locator</th><th>Value</th></tr></thead>
              <tbody id="steps-body"></tbody>
            </table>
          </div>
        </div>
      </div>
    </div>
  </div>
</div>
<script>
${inspectorClientScript(device)}</script>
</body>
</html>`;
}

/**
 * JSON for a value written inside a <script>. JSON.stringify leaves "<" alone,
 * so a string holding "</script>" would end the script early, and U+2028 and
 * U+2029 end a line in older JavaScript parsers. All three are written as
 * escapes, which JSON.parse and the browser read back as the same characters.
 */
function scriptJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/**
 * The page's client script, kept in assets/inspector-client.js so it can be
 * type-checked as browser code. Its one server value, the device the page
 * starts on, goes in where the file has a placeholder.
 */
function inspectorClientScript(device: DeviceInfo): string {
  const bootstrap = scriptJson(toBootstrapDevice(device));
  // A function, so `$&` and friends in a device name are not read as patterns.
  return readInspectorClient().replace(INSPECTOR_CLIENT_DEVICE_PLACEHOLDER, () => bootstrap);
}

const INSPECTOR_CLIENT_DEVICE_PLACEHOLDER = '/*@device*/null';
let inspectorClient: string | undefined;

function readInspectorClient(): string {
  inspectorClient ??= readFileSync(fileURLToPath(new URL('../assets/inspector-client.js', import.meta.url)), 'utf8');
  return inspectorClient;
}

function escHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function readInspectorVersion(): string {
  try {
    const packageJsonPath = fileURLToPath(new URL('../package.json', import.meta.url));
    const packageJson = JSON.parse(readFileSync(packageJsonPath, 'utf8')) as { version?: string };
    return packageJson.version ?? 'dev';
  } catch {
    return 'dev';
  }
}
