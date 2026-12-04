(function(){
'use strict';

// ── State ──────────────────────────────────────────────────────────────────
let nodes = [];
let viewport = { width: 1, height: 1 };
let selectedUid = null;
let currentSuggestions = [];
let activeLocator = '';
let activeSelector = null;
let recording = false;
let mirrorMode = 'inspect';
let steps = [];
let codeLang = 'typescript';
let activeTab = 'code';
let currentDevice = /*@device*/null;
let devices = [currentDevice];
let busyCount = 0;
let busyWatchdog = null;
// Hard ceiling on how long the "Running action…" overlay may stay up. If the
// device/agent stops responding (e.g. XCUITest stalls while snapshotting a heavy
// WebView), no status ever comes back and the overlay would otherwise spin
// forever, bricking the session. The watchdog force-clears it so the user can
// keep working (switch screens, terminate, etc.).
//
// Must sit ABOVE the native agent command timeout (iOS default 30s) — otherwise a
// slow-but-succeeding action gets a premature, misleading "timed out" while the
// agent is still completing it (e.g. filling a field inside a never-idle WKWebView,
// where each keystroke's bounded idle-wait makes a clear+type land around ~16s). At
// 35s the agent's own success/timeout response always arrives first, so the user
// sees the real outcome; this stays purely a backstop for a truly hung session.
const BUSY_WATCHDOG_MS = 35000;
let socketConnected = false;
let hasFrame = false;
let hasTree = false;
let composerMode = null;
let dragStart = null;
let suppressNextClick = false;
let gestureInFlight = false;
let gestureReleaseTimer = null;
let nextGestureAllowedAt = 0;

// ── DOM refs ───────────────────────────────────────────────────────────────
/** @typedef {HTMLButtonElement & { _copyResetTimer?: ReturnType<typeof setTimeout> }} CopyButton */
const $ = id => document.getElementById(id);
const logo = /** @type {HTMLImageElement} */ ($('logo'));
const liveBadge = $('live-badge');
const deviceSwitcher = $('device-switcher');
const deviceControls = $('device-controls');
const deviceChip = $('device-chip');
const deviceListMenu = $('device-list-menu');
const deviceMenu = $('device-menu');
const deviceMenuBtn = $('device-menu-btn');
const deviceName = $('device-name');
const deviceList = $('device-list');
const deviceStatus = $('device-status');
const recordBtn = $('record-btn');
const exportBtn = $('export-btn');
const mirrorImg = /** @type {HTMLImageElement} */ ($('mirror-img'));
const mirrorStage = $('mirror-stage');
const busyOverlay = $('busy-overlay');
const busyLabel = $('busy-label');
const busySubtitle = $('busy-subtitle');
const centerPanel = $('center-panel');
const highlightOverlay = $('highlight-overlay');
const inspectorHint = $('inspector-hint');
const inspectModeBtn = $('inspect-mode-btn');
const interactModeBtn = $('interact-mode-btn');
const dragModeBtn = $('drag-mode-btn');
const elementTapBtn = /** @type {HTMLButtonElement} */ ($('element-tap-btn'));
const elementFillInput = /** @type {HTMLInputElement} */ ($('element-fill-input'));
const elementFillBtn = /** @type {HTMLButtonElement} */ ($('element-fill-btn'));
const bestLocatorCode = $('best-locator-code');
const alternativesList = $('alternatives-list');
const detailsBody = $('details-body');
const treeList = $('tree-list');
const treeSearch = /** @type {HTMLInputElement} */ ($('tree-search'));
const treeBadge = $('tree-badge');
const codeBlock = $('code-block');
const codeScriptCopyBtn = /** @type {CopyButton} */ ($('code-script-copy-btn'));
const stepsBody = $('steps-body');
const codeView = $('code-view');
const stepsView = $('steps-view');
const addTapBtn = /** @type {HTMLButtonElement} */ ($('add-tap-btn'));
const addFillBtn = /** @type {HTMLButtonElement} */ ($('add-fill-btn'));
const addExpectBtn = /** @type {HTMLButtonElement} */ ($('add-expect-btn'));
const clearBtn = $('clear-btn');
const stepComposer = $('step-composer');
const composerAssertion = /** @type {HTMLSelectElement} */ ($('composer-assertion'));
const composerValue = /** @type {HTMLInputElement} */ ($('composer-value'));
const composerCancelBtn = $('composer-cancel-btn');
const composerAddBtn = $('composer-add-btn');
const appIdentifierInput = /** @type {HTMLInputElement} */ ($('app-identifier-input'));
const appUploadRow = $('app-upload-row');
const appUploadInput = /** @type {HTMLInputElement} */ ($('app-upload-input'));
const appUploadHint = $('app-upload-hint');
const appUploadSelection = $('app-upload-selection');
const permissionInput = /** @type {HTMLInputElement} */ ($('permission-input'));
const launchAppBtn = $('launch-app-btn');
const installAppBtn = $('install-app-btn');
const grantPermissionBtn = $('grant-permission-btn');
const revokePermissionBtn = $('revoke-permission-btn');
const clearDataBtn = $('clear-data-btn');
const clearCacheBtn = $('clear-cache-btn');
const terminateSessionBtn = /** @type {HTMLButtonElement} */ ($('terminate-session-btn'));
const releaseSessionBtn = /** @type {HTMLButtonElement} */ ($('release-session-btn'));
const treeRefreshBtn = $('tree-refresh-btn');
const main = $('main');
const leftColumnSplitter = $('left-column-splitter');
const rightColumnSplitter = $('right-column-splitter');
const rightPanel = $('right-panel');
const rightSplitter = $('right-splitter');
let deviceStatusTimer;
let pendingInstallSelection = null;

// ── Access token ───────────────────────────────────────────────────────────
// Arrives in the URL fragment, which is never sent to a server or leaked in a
// Referer. Kept for this tab so a reload still works, then cleared from view.
const inspectorToken = (() => {
  const fromUrl = new URLSearchParams(location.hash.slice(1)).get('token');
  if (fromUrl) {
    try { sessionStorage.setItem('asturInspectorToken', fromUrl); } catch (_) {}
    history.replaceState(null, '', location.pathname + location.search);
    return fromUrl;
  }
  try { return sessionStorage.getItem('asturInspectorToken') || ''; } catch (_) { return ''; }
})();
const tokenHeaders = { 'x-astur-inspector-token': inspectorToken };

// ── WebSocket ──────────────────────────────────────────────────────────────
let ws;
function connectWs() {
  ws = new WebSocket('ws://' + location.host + '/?token=' + encodeURIComponent(inspectorToken));
  ws.onopen = () => {
    socketConnected = true;
    updateDeviceReadiness();
  };
  ws.onclose = () => {
    socketConnected = false;
    liveBadge.textContent = 'Disconnected';
    liveBadge.className = 'connecting';
    updateDeviceReadiness('Connection lost. Reconnecting…');
    setTimeout(connectWs, 2000);
  };
  ws.onerror = () => ws.close();
  ws.onmessage = e => {
    let ev;
    try { ev = JSON.parse(e.data); } catch { return; }
    handleServerEvent(ev);
  };
}

function send(obj) {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
}

function sessionTerminated(message) {
  // The server exits on purpose after terminating, so stop the auto-reconnect
  // loop (otherwise the socket close handler would spam "Reconnecting…").
  if (ws) { try { ws.onclose = null; ws.close(); } catch (e) { /* ignore */ } }
  if (document.getElementById('terminated-overlay')) return;
  const overlay = document.createElement('div');
  overlay.id = 'terminated-overlay';
  const card = document.createElement('div');
  card.className = 'terminated-card';
  const heading = document.createElement('h2');
  heading.textContent = 'Session terminated';
  const body = document.createElement('p');
  body.textContent = message;
  card.appendChild(heading);
  card.appendChild(body);
  overlay.appendChild(card);
  document.body.appendChild(overlay);
}

// ── Server event handler ───────────────────────────────────────────────────
function handleServerEvent(ev) {
  switch (ev.type) {
    case 'bootstrap':
      resetDeviceReadiness('Inspector is not ready yet');
      currentDevice = ev.device || currentDevice;
      devices = mergeDevices(devices, currentDevice);
      renderDeviceHeader();
      renderDeviceList();
      if (ev.logoDataUri) { logo.src = ev.logoDataUri; logo.style.display = ''; }
      nodes = ev.nodes || [];
      viewport = ev.viewport || { width: 1, height: 1 };
      hasTree = nodes.length > 0;
      if (ev.suggestions) currentSuggestions = ev.suggestions;
      renderTree();
      if (ev.initialUid) selectUid(ev.initialUid, ev.suggestions || [], false);
      updateDeviceReadiness();
      break;

    case 'devices':
      devices = ev.devices || [];
      renderDeviceList();
      break;

    case 'frame':
      hasFrame = true;
      mirrorImg.src = ev.dataUri;
      mirrorImg.classList.remove('placeholder');
      $('mirror-status').textContent = '';
      sizeMirror();
      updateDeviceReadiness();
      break;

    case 'tree':
      nodes = ev.nodes || [];
      viewport = ev.viewport || viewport;
      sizeMirror();
      hasTree = nodes.length > 0;
      renderTree();
      if (deviceStatus.textContent.startsWith('UI tree unavailable') || deviceStatus.textContent.startsWith('UI tree refresh delayed')) {
        showDeviceStatus('', '');
      }
      if (selectedUid && nodes.some(n => n.uid === selectedUid)) {
        updateHighlight(selectedUid);
      } else {
        selectedUid = null;
        updateStepControls();
        // Auto-select first interesting node on first tree arrival
        const auto = nodes.find(n => n.visible && n.enabled && !n.type.endsWith('.root') && (n.id || n.label || n.text));
        if (auto) send({ type: 'select', uid: auto.uid });
      }
      updateDeviceReadiness();
      break;

    case 'selection':
      nodes = updateNodeInList(nodes, ev.uid, ev.node);
      selectUid(ev.uid, ev.suggestions || [], true);
      break;

    case 'step':
      steps.push(ev);
      renderStep(ev);
      updateCodeBlock();
      break;

    case 'steps':
      steps = ev.steps || [];
      renderAllSteps();
      updateCodeBlock();
      break;

    case 'status':
      if (ev.message.startsWith('Action OK: ') || ev.message.startsWith('Action Error: ')) {
        releaseGestureLock();
      }
      if (ev.message.startsWith('Recording ON')) {
        recording = true;
        recordBtn.classList.add('active');
        recordBtn.textContent = 'Recording';
        showDeviceStatus('Click the mirror to tap and record', 'pending');
      }
      else if (ev.message.startsWith('Recording OFF')) {
        recording = false;
        recordBtn.classList.remove('active');
        recordBtn.textContent = 'Record';
        showDeviceStatus('Recording paused', 'success');
      }
      else if (ev.message.startsWith('Action Pending: ')) {
        showDeviceStatus(ev.message.slice(16), 'pending');
        break;
      }
      else if (ev.message.startsWith('Action OK: ')) { showDeviceStatus(ev.message.slice(11), 'success'); }
      else if (ev.message.startsWith('Action Error: ')) { showDeviceStatus(ev.message.slice(14), 'error'); }
      setBusy(false);
      break;

    case 'terminated':
      sessionTerminated(ev.message || 'Session terminated.');
      break;

    case 'gesture_ack':
      releaseGestureLock();
      setBusy(false);
      break;
  }
}

function showDeviceStatus(message, tone) {
  deviceStatus.textContent = message || '';
  deviceStatus.dataset.tone = tone || '';
  clearTimeout(deviceStatusTimer);
  if (!message) {
    return;
  }

  deviceStatusTimer = setTimeout(() => {
    deviceStatus.textContent = '';
    deviceStatus.dataset.tone = '';
  }, tone === 'error' ? 5000 : 2600);
}

function closeDeviceMenu() {
  deviceControls.classList.remove('open');
  deviceMenuBtn.setAttribute('aria-expanded', 'false');
}

function toggleDeviceMenu() {
  const nextOpen = !deviceControls.classList.contains('open');
  closeDeviceSwitcher();
  deviceControls.classList.toggle('open', nextOpen);
  deviceMenuBtn.setAttribute('aria-expanded', String(nextOpen));
}

function closeDeviceSwitcher() {
  deviceSwitcher.classList.remove('open');
  deviceChip.setAttribute('aria-expanded', 'false');
}

function toggleDeviceSwitcher() {
  const nextOpen = !deviceSwitcher.classList.contains('open');
  closeDeviceMenu();
  deviceSwitcher.classList.toggle('open', nextOpen);
  deviceChip.setAttribute('aria-expanded', String(nextOpen));
  if (nextOpen) {
    send({ type: 'list_devices' });
  }
}

function setBusy(active) {
  busyCount = Math.max(0, busyCount + (active ? 1 : -1));
  if (busyWatchdog) {
    clearTimeout(busyWatchdog);
    busyWatchdog = null;
  }
  if (busyCount > 0) {
    busyWatchdog = setTimeout(onBusyWatchdogExpired, BUSY_WATCHDOG_MS);
  }
  updateDeviceReadiness();
}

// Fires when an action's overlay has been up too long with no response. Clears
// the overlay and tells the user the session is still live so they can recover
// (common when a native+web hybrid screen leaves XCUITest mid-snapshot).
function onBusyWatchdogExpired() {
  busyWatchdog = null;
  if (busyCount === 0) return;
  busyCount = 0;
  releaseGestureLock();
  showDeviceStatus('Action timed out — the device is slow to respond (a heavy web view can stall the UI tree). The session is still live; try again or switch screens.', 'error');
  updateDeviceReadiness();
}

function resetDeviceReadiness(message) {
  hasFrame = false;
  hasTree = false;
  selectedUid = null;
  currentSuggestions = [];
  activeLocator = '';
  activeSelector = null;
  mirrorImg.src = '';
  mirrorImg.classList.add('placeholder');
  highlightOverlay.innerHTML = '';
  renderLocators([]);
  detailsBody.innerHTML = '';
  updateDeviceReadiness(message);
}

function updateDeviceReadiness(message) {
  const screenReady = socketConnected && hasFrame;
  const overlayActive = busyCount > 0 || !screenReady;
  busyOverlay.classList.toggle('active', overlayActive);
  busyOverlay.setAttribute('aria-busy', overlayActive ? 'true' : 'false');

  if (!socketConnected) {
    liveBadge.textContent = 'Connecting…';
    liveBadge.className = 'connecting';
    busyLabel.textContent = message || 'Connecting to Inspector…';
    busySubtitle.textContent = 'Waiting for the local Inspector session. The device is not ready yet.';
    $('mirror-status').textContent = message || 'Connecting to Inspector…';
    return;
  }

  if (!hasFrame) {
    liveBadge.textContent = 'Preparing';
    liveBadge.className = 'connecting';
    busyLabel.textContent = message || 'Preparing device…';
    busySubtitle.textContent = 'Astur is waiting for the first screen frame. If this is the first real-device run, Xcode/agent setup may take a few minutes.';
    $('mirror-status').textContent = message || 'Waiting for device…';
    return;
  }

  if (!hasTree) {
    liveBadge.textContent = 'Live';
    liveBadge.className = '';
    busyLabel.textContent = busyCount > 0 ? 'Running action…' : 'Screen ready';
    busySubtitle.textContent = busyCount > 0
      ? 'Waiting for device response.'
      : 'The screen is visible. The UI tree is still loading, so inspection and locator ranking may lag behind the mirror.';
    if (busyCount === 0 && !$('device-status').textContent) {
      $('mirror-status').textContent = 'UI tree still loading…';
    }
    return;
  }

  liveBadge.textContent = 'Live';
  liveBadge.className = '';
  busyLabel.textContent = busyCount > 0 ? 'Running action…' : 'Ready';
  busySubtitle.textContent = busyCount > 0 ? 'Waiting for device response.' : '';
  if (busyCount === 0) {
    $('mirror-status').textContent = '';
  }
}

function releaseGestureLock() {
  gestureInFlight = false;
  if (gestureReleaseTimer) {
    clearTimeout(gestureReleaseTimer);
    gestureReleaseTimer = null;
  }
}

function renderDeviceHeader() {
  deviceName.textContent = currentDevice ? currentDevice.name : 'Device';
  applyDeviceInstallSpec(currentDevice);
}

function deviceInstallSpec(device) {
  if (device && device.platform === 'android') {
    return {
      installKind: 'file',
      accept: '.apk',
      extensions: ['.apk'],
      identifierPlaceholder: 'package id, e.g. com.example.app',
      hint: 'Android installs use .apk files. You can choose a file or drag one into this area.',
      emptyMessage: 'Choose an .apk to install on Android.',
      invalidMessage: 'Android installs require an .apk file.'
    };
  }

  if (device && device.platform === 'ios' && device.kind === 'simulator') {
    return {
      installKind: 'bundle',
      accept: '.app',
      extensions: ['.app'],
      identifierPlaceholder: 'bundle id, e.g. com.example.app',
      hint: 'iOS Simulator installs use a simulator-built .app bundle from Xcode. Choose the .app bundle directory or drag it into this area.',
      emptyMessage: 'Choose a simulator-built .app bundle for iOS Simulator.',
      invalidMessage: 'iOS Simulator installs require a simulator-built .app bundle from Xcode.'
    };
  }

  if (device && device.platform === 'ios') {
    return {
      installKind: 'file',
      accept: '.ipa',
      extensions: ['.ipa'],
      identifierPlaceholder: 'bundle id, e.g. com.example.app',
      hint: 'Real iPhone and iPad installs use a signed .ipa with a valid provisioning profile trusted on the device. You can choose a file or drag one into this area.',
      emptyMessage: 'Choose a signed .ipa to install on iPhone or iPad.',
      invalidMessage: 'Real iPhone and iPad installs require a signed .ipa.'
    };
  }

  return {
    installKind: 'file',
    accept: '.apk,.app,.ipa',
    extensions: ['.apk', '.app', '.ipa'],
    identifierPlaceholder: 'package or bundle id',
    hint: 'Android installs use .apk. iOS Simulator uses a simulator-built .app from Xcode. Real iPhone and iPad installs use a signed .ipa.',
    emptyMessage: 'Choose an install artifact.',
    invalidMessage: 'Choose a valid install artifact for the current device.'
  };
}

function applyDeviceInstallSpec(device) {
  const spec = deviceInstallSpec(device);
  appIdentifierInput.placeholder = spec.identifierPlaceholder;
  if (spec.installKind === 'bundle') {
    appUploadInput.removeAttribute('accept');
    appUploadInput.setAttribute('webkitdirectory', '');
    appUploadInput.setAttribute('directory', '');
    appUploadInput.multiple = true;
  } else {
    appUploadInput.accept = spec.accept;
    appUploadInput.removeAttribute('webkitdirectory');
    appUploadInput.removeAttribute('directory');
    appUploadInput.multiple = false;
  }
  appUploadInput.title = '';
  const specKey = spec.installKind + ':' + spec.accept;
  if (appUploadInput.dataset.acceptSpec !== specKey) {
    appUploadInput.value = '';
    appUploadInput.dataset.acceptSpec = specKey;
    pendingInstallSelection = null;
  }
  if (appUploadHint) {
    appUploadHint.textContent = spec.hint;
  }
  renderInstallSelection();
}

function isAllowedInstallArtifact(file, spec) {
  const name = String(file && file.name || '').toLowerCase();
  return spec.extensions.some((extension) => name.endsWith(extension));
}

function renderInstallSelection() {
  if (!appUploadSelection) return;
  if (!pendingInstallSelection) {
    appUploadSelection.textContent = '';
    return;
  }

  if (pendingInstallSelection.kind === 'bundle') {
    appUploadSelection.textContent = 'Selected bundle: ' + pendingInstallSelection.rootName + ' (' + pendingInstallSelection.files.length + ' files)';
    return;
  }

  appUploadSelection.textContent = 'Selected file: ' + pendingInstallSelection.file.name;
}

function setPendingInstallSelection(selection) {
  pendingInstallSelection = selection;
  renderInstallSelection();
}

function clearPendingInstallSelection() {
  pendingInstallSelection = null;
  renderInstallSelection();
}

function normalizeBundleEntries(files) {
  return Array.from(files || []).map((file) => ({
    file,
    relativePath: String(file.webkitRelativePath || file.name).replace(/\\/g, '/')
  }));
}

function inferBundleRootName(entries) {
  const roots = [...new Set(entries.map((entry) => String(entry.relativePath || '').split('/')[0]).filter(Boolean))];
  return roots.length === 1 ? roots[0] : undefined;
}

function createInstallSelectionFromFiles(files, spec) {
  const list = Array.from(files || []);
  if (!list.length) {
    return null;
  }

  if (spec.installKind === 'bundle') {
    const entries = normalizeBundleEntries(list);
    const rootName = inferBundleRootName(entries);
    if (!rootName || !rootName.toLowerCase().endsWith('.app')) {
      throw new Error(spec.invalidMessage);
    }

    return {
      kind: 'bundle',
      rootName,
      files: entries
    };
  }

  const file = list[0];
  if (!isAllowedInstallArtifact(file, spec)) {
    throw new Error(spec.invalidMessage);
  }

  return {
    kind: 'file',
    file
  };
}

function readDirectoryEntries(reader) {
  return new Promise((resolve) => {
    const entries = [];
    const readBatch = () => {
      reader.readEntries((batch) => {
        if (!batch.length) {
          resolve(entries);
          return;
        }
        entries.push(...batch);
        readBatch();
      }, () => resolve(entries));
    };
    readBatch();
  });
}

async function readDroppedEntry(entry, prefix) {
  if (entry.isFile) {
    return new Promise((resolve) => {
      entry.file((file) => {
        resolve([{ file, relativePath: prefix + file.name }]);
      }, () => resolve([]));
    });
  }

  if (!entry.isDirectory) {
    return [];
  }

  const nextPrefix = prefix + entry.name + '/';
  const children = await readDirectoryEntries(entry.createReader());
  const nested = await Promise.all(children.map((child) => readDroppedEntry(child, nextPrefix)));
  return nested.flat();
}

async function createInstallSelectionFromDrop(dataTransfer, spec) {
  if (spec.installKind !== 'bundle') {
    return createInstallSelectionFromFiles(dataTransfer.files, spec);
  }

  const items = Array.from(dataTransfer.items || []);
  const nested = await Promise.all(items.map(async (item) => {
    const entry = item.webkitGetAsEntry ? item.webkitGetAsEntry() : null;
    if (entry) {
      return readDroppedEntry(entry, '');
    }
    const file = item.getAsFile ? item.getAsFile() : null;
    return file ? [{ file, relativePath: file.name }] : [];
  }));
  const entries = nested.flat();

  if (entries.length) {
    const rootName = inferBundleRootName(entries);
    if (!rootName || !rootName.toLowerCase().endsWith('.app')) {
      throw new Error(spec.invalidMessage);
    }

    return {
      kind: 'bundle',
      rootName,
      files: entries
    };
  }

  return createInstallSelectionFromFiles(dataTransfer.files, spec);
}

async function uploadInstallSelection(selection) {
  if (!selection) {
    return;
  }

  if (selection.kind === 'bundle') {
    const uploadId = self.crypto && self.crypto.randomUUID
      ? self.crypto.randomUUID()
      : String(Date.now()) + Math.random().toString(16).slice(2);

    for (const entry of selection.files) {
      const response = await fetch('/api/upload-app-file?uploadId=' + encodeURIComponent(uploadId) + '&relativePath=' + encodeURIComponent(entry.relativePath), {
        method: 'POST',
        headers: tokenHeaders,
        body: entry.file
      });
      if (!response.ok) {
        throw new Error(await response.text());
      }
    }

    const finalize = await fetch('/api/upload-app-bundle?uploadId=' + encodeURIComponent(uploadId) + '&rootName=' + encodeURIComponent(selection.rootName), {
      method: 'POST',
      headers: tokenHeaders
    });
    if (!finalize.ok) {
      throw new Error(await finalize.text());
    }
    return;
  }

  const response = await fetch('/api/upload-app?filename=' + encodeURIComponent(selection.file.name), {
    method: 'POST',
    headers: tokenHeaders,
    body: selection.file
  });
  if (!response.ok) {
    throw new Error(await response.text());
  }
}

function mergeDevices(list, device) {
  if (!device) return list;
  const without = list.filter(d => d.id !== device.id);
  return [device, ...without];
}

function renderDeviceList() {
  deviceList.innerHTML = '';
  if (!devices.length) {
    const empty = document.createElement('div');
    empty.className = 'tree-title';
    empty.textContent = 'No devices found';
    deviceList.appendChild(empty);
    return;
  }

  for (const device of devices) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'device-choice' + (currentDevice && device.id === currentDevice.id ? ' active' : '');
    button.innerHTML = '<span>' + escHtml(device.name || device.id) + '</span><small>' + escHtml(device.platform + ' ' + device.kind) + '</small>';
    button.addEventListener('click', () => {
      if (currentDevice && device.id === currentDevice.id) return;
      setBusy(true);
      closeDeviceSwitcher();
      send({ type: 'switch_device', deviceId: device.id });
    });
    deviceList.appendChild(button);
  }
}

function updateNodeInList(list, uid, node) {
  const idx = list.findIndex(n => n.uid === uid);
  if (idx >= 0) { const updated = [...list]; updated[idx] = node; return updated; }
  return list;
}

// ── Tree rendering ─────────────────────────────────────────────────────────
function renderTree() {
  const query = treeSearch.value.toLowerCase();
  treeBadge.textContent = nodes.length ? '(' + nodes.length + ')' : '';
  const frag = document.createDocumentFragment();
  if (!nodes.length) {
    const empty = document.createElement('div');
    empty.className = 'tree-empty';
    empty.textContent = socketConnected ? 'Reading UI tree…' : 'Connecting to Inspector…';
    treeList.innerHTML = '';
    treeList.appendChild(empty);
    return;
  }
  for (const node of nodes) {
    const haystack = [node.title, node.type, node.id, node.label, node.text, node.value]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();
    if (query && !haystack.includes(query)) continue;
    const el = document.createElement('div');
    el.className = 'tree-node' + (!node.visible ? ' hidden' : '') + (node.uid === selectedUid ? ' selected' : '');
    el.style.paddingLeft = (8 + node.depth * 12) + 'px';
    el.dataset.uid = node.uid;

    const expander = document.createElement('span');
    expander.className = 'tree-expander';
    expander.textContent = nodes.some(n => n.parentUid === node.uid) ? '▾' : ' ';

    const type = document.createElement('span');
    type.className = 'tree-type';
    type.textContent = node.type.split('.').pop() || node.type;

    const title = document.createElement('span');
    title.className = 'tree-title';
    title.textContent = node.title !== node.type ? node.title : '';

    el.append(expander, type, title);
    el.addEventListener('click', () => {
      send({ type: 'select', uid: node.uid });
    });
    frag.appendChild(el);
  }
  treeList.innerHTML = '';
  treeList.appendChild(frag);
}

// ── Selection ──────────────────────────────────────────────────────────────
function selectUid(uid, suggestions, scroll) {
  selectedUid = uid;
  currentSuggestions = suggestions;
  renderTree();
  updateHighlight(uid);
  renderLocators(suggestions);
  const node = nodes.find(n => n.uid === uid);
  if (node) renderDetails(node);
  updateStepControls();
  if (scroll !== false) {
    const el = treeList.querySelector('[data-uid="' + uid + '"]');
    if (el) el.scrollIntoView({ block: 'nearest' });
  }
}

function updateHighlight(uid) {
  highlightOverlay.innerHTML = '';
  const node = nodes.find(n => n.uid === uid);
  if (!node || !node.visible) return;
  const imgW = viewport.width || mirrorImg.naturalWidth || 1;
  const imgH = viewport.height || mirrorImg.naturalHeight || 1;
  const dispW = mirrorImg.clientWidth || 1;
  const dispH = mirrorImg.clientHeight || 1;
  const sx = dispW / imgW;
  const sy = dispH / imgH;
  const div = document.createElement('div');
  div.className = 'el-highlight';
  div.style.left = (node.bounds.x * sx) + 'px';
  div.style.top = (node.bounds.y * sy) + 'px';
  div.style.width = (node.bounds.width * sx) + 'px';
  div.style.height = (node.bounds.height * sy) + 'px';
  const lbl = document.createElement('div');
  lbl.className = 'el-label';
  lbl.textContent = node.type.split('.').pop() || node.type;
  div.appendChild(lbl);
  highlightOverlay.appendChild(div);
}

// ── Locators ──────────────────────────────────────────────────────────────
function renderLocators(suggestions) {
  const list = suggestions || [];
  currentSuggestions = list;
  const best = list[0];
  activeLocator = best ? best.code : '';
  activeSelector = best ? best.selector : null;
  renderBestLocator();
  alternativesList.innerHTML = '';
  for (const s of list.slice(1, 5)) {
    const div = document.createElement('div');
    div.className = 'alt-item';
    const code = document.createElement('span');
    code.className = 'alt-code';
    code.textContent = s.code;
    const score = document.createElement('span');
    score.className = 'alt-score';
    score.textContent = Math.round(s.score * 100) + '';
    const copy = createCopyButton(() => s.code, 'Copy alternative locator');
    div.append(code, score, copy);
    div.addEventListener('click', () => {
      activeLocator = s.code;
      activeSelector = s.selector;
      renderBestLocator();
    });
    alternativesList.appendChild(div);
  }
}

function renderBestLocator() {
  bestLocatorCode.innerHTML = '';
  bestLocatorCode.dataset.locator = activeLocator;
  if (!activeLocator) {
    bestLocatorCode.textContent = '—';
    activeSelector = null;
    updateStepControls();
    return;
  }

  const code = document.createElement('span');
  code.className = 'locator-code';
  code.textContent = activeLocator;
  const copy = createCopyButton(() => activeLocator, 'Copy locator');
  bestLocatorCode.append(code, copy);
  updateStepControls();
}

function createCopyButton(getText, label) {
  const button = /** @type {CopyButton} */ (document.createElement('button'));
  button.type = 'button';
  button.className = 'copy-btn';
  button.title = label;
  button.setAttribute('aria-label', label);
  button.addEventListener('click', async (event) => {
    event.stopPropagation();
    const text = getText();
    if (!text || text === '—') return;
    const copied = await copyText(text);
    if (!copied) return;
    button.classList.add('copied');
    button.title = 'Copied';
    clearTimeout(button._copyResetTimer);
    button._copyResetTimer = setTimeout(() => {
      button.classList.remove('copied');
      button.title = label;
    }, 1200);
  });
  return button;
}

async function copyText(text) {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fall through to execCommand fallback
  }

  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', 'true');
  textarea.style.position = 'fixed';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);
  textarea.select();
  textarea.setSelectionRange(0, textarea.value.length);
  const copied = document.execCommand('copy');
  document.body.removeChild(textarea);
  return copied;
}

function getSelectedNode() {
  return selectedUid ? nodes.find(n => n.uid === selectedUid) : undefined;
}

function nodeRoles(node) {
  if (!node || !node.type) return [];
  const type = node.type.toLowerCase();
  const roles = [];
  if (type.includes('button')) roles.push('button');
  if (type.includes('checkbox')) roles.push('checkbox');
  if (type.includes('radiobutton') || type.includes('radio')) roles.push('radio');
  if (type.includes('seekbar') || type.includes('slider')) roles.push('slider');
  if (type.includes('switch')) roles.push('switch');
  if (type.includes('tab')) roles.push('tab');
  if (type.includes('edittext') || type.includes('textfield') || type.includes('securetextfield') || type.includes('searchfield') || type.includes('textinput')) roles.push('textbox');
  // Spliced WebView DOM nodes ('web:input', 'web:textarea'): text inputs are fillable
  // (and contenteditable surfaces). Without this the Fill control stays disabled for
  // web-context elements even though the server routes them through webAct.
  if (type === 'web:input' || type === 'web:textarea' || type.includes('contenteditable')) roles.push('textbox');
  return roles;
}

function isFillableSelectedNode() {
  return nodeRoles(getSelectedNode()).includes('textbox');
}

function updateStepControls() {
  const hasLocator = !!activeLocator && activeLocator !== '—';
  const canRunAction = hasLocator && !!activeSelector;
  const canFill = canRunAction && isFillableSelectedNode();
  addTapBtn.disabled = !hasLocator;
  addExpectBtn.disabled = !hasLocator;
  addFillBtn.disabled = !hasLocator || !isFillableSelectedNode();
  addFillBtn.title = addFillBtn.disabled && hasLocator
    ? 'Fill is only available for text input elements'
    : '';
  elementTapBtn.disabled = !canRunAction;
  elementFillInput.disabled = !canFill;
  elementFillBtn.disabled = !canFill;
  elementFillBtn.title = !canFill && canRunAction
    ? 'Fill is only available for text input elements'
    : '';
}

function setMirrorMode(mode) {
  mirrorMode = mode;
  inspectModeBtn.classList.toggle('active', mode === 'inspect');
  interactModeBtn.classList.toggle('active', mode === 'interact');
  dragModeBtn.classList.toggle('active', mode === 'drag');
  mirrorStage.dataset.mode = mode;
  inspectorHint.textContent =
    mode === 'interact'
      ? 'Tap the screen to interact with the device without recording.'
      : mode === 'drag'
        ? 'Press and drag on the mirror to move an element. Turn on Record to capture it as a drag step.'
        : 'Tap on the screen or select an element in the tree to generate locators.';
}

// ── Details ────────────────────────────────────────────────────────────────
function renderDetails(node) {
  const fields = [
    ['Type', node.type],
    ['Text', node.text],
    ['Label', node.label],
    ['Resource-id', node.id],
    ['Value', node.value],
    ['Enabled', node.enabled ? 'true' : 'false'],
    ['Visible', node.visible ? 'true' : 'false'],
    ['Bounds', node.bounds ? '[' + node.bounds.x + ', ' + node.bounds.y + '][' + (node.bounds.x+node.bounds.width) + ', ' + (node.bounds.y+node.bounds.height) + ']' : ''],
  ];
  detailsBody.innerHTML = '';
  for (const [k, v] of fields) {
    if (!v && v !== 'false') continue;
    const tr = document.createElement('tr');
    tr.innerHTML = '<td>' + escHtml(k) + '</td><td>' + escHtml(String(v)) + '</td>';
    detailsBody.appendChild(tr);
  }
}

// ── Mirror click ───────────────────────────────────────────────────────────
function resolveMirrorSourceSize() {
  // Size the stage to the screenshot's own pixels first: those are exactly what
  // gets drawn, and the image is sized with explicit width/height (no
  // object-fit), so any aspect-ratio mismatch stretches it. On rotation the
  // landscape frame arrives a tick before the tree's viewport updates — if we
  // trusted the (still portrait) viewport here, the landscape image would be
  // squeezed into a portrait stage. Fall back to the viewport, then a square,
  // until the first frame has loaded.
  const naturalWidth = Number(mirrorImg.naturalWidth || 0);
  const naturalHeight = Number(mirrorImg.naturalHeight || 0);
  if (naturalWidth > 1 && naturalHeight > 1) {
    return { width: naturalWidth, height: naturalHeight };
  }

  const viewportWidth = Number(viewport.width || 0);
  const viewportHeight = Number(viewport.height || 0);
  if (viewportWidth > 1 && viewportHeight > 1) {
    return { width: viewportWidth, height: viewportHeight };
  }

  return { width: 1, height: 1 };
}

function sizeMirror() {
  const source = resolveMirrorSourceSize();
  const sourceW = source.width;
  const sourceH = source.height;
  const ratio = sourceH / sourceW;
  const availableW = Math.max(240, centerPanel.clientWidth - 44);
  const availableH = Math.max(320, centerPanel.clientHeight - 40);
  const maxW = Math.min(availableW, 520);
  const maxH = Math.min(availableH, window.innerHeight - 88);
  let w = maxW;
  let h = w * ratio;
  if (h > maxH) { h = maxH; w = h / ratio; }
  mirrorStage.style.width = w + 'px';
  mirrorStage.style.height = h + 'px';
  mirrorImg.style.width = w + 'px';
  mirrorImg.style.height = h + 'px';
  if (selectedUid) updateHighlight(selectedUid);
}

mirrorImg.addEventListener('load', () => {
  sizeMirror();
  if (selectedUid) updateHighlight(selectedUid);
});

mirrorStage.addEventListener('click', e => {
  if (suppressNextClick) {
    suppressNextClick = false;
    return;
  }

  const point = mirrorEventPoint(e);
  const performTap = mirrorMode === 'interact' && !recording;
  // In Drag mode a click only selects/inspects — it must never record a tap, so a
  // small-movement drag can't leak a locator-less tap into the recording.
  const recordTap = recording && mirrorMode !== 'drag';
  if (recordTap || performTap) setBusy(true);
  send({ type: 'click', x: point.x, y: point.y, record: recordTap, perform: performTap });
});

mirrorStage.addEventListener('wheel', e => {
  e.preventDefault();
  sendGesture(wheelSwipeGesture(e));
}, { passive: false });

mirrorStage.addEventListener('pointerdown', e => {
  if (e.button !== 0) return;
  dragStart = {
    pointerId: e.pointerId,
    clientX: e.clientX,
    clientY: e.clientY,
    point: mirrorEventPoint(e)
  };
  mirrorStage.classList.add('dragging');
  mirrorStage.setPointerCapture?.(e.pointerId);
});

mirrorStage.addEventListener('pointerup', e => {
  if (!dragStart || dragStart.pointerId !== e.pointerId) return;
  const start = dragStart;
  dragStart = null;
  mirrorStage.classList.remove('dragging');
  mirrorStage.releasePointerCapture?.(e.pointerId);

  const moved = Math.hypot(e.clientX - start.clientX, e.clientY - start.clientY);
  if (moved < 10) return;

  suppressNextClick = true;
  const end = mirrorEventPoint(e);
  if (mirrorMode === 'drag') {
    // Press-and-hold then drag — routes to device.drag (no swipe/scroll shortcut),
    // so draggable tiles actually pick up instead of scrolling the screen.
    sendDrag({ start: start.point, end, durationMs: 700 });
  } else {
    sendGesture({ start: start.point, end, durationMs: 350 });
  }
});

mirrorStage.addEventListener('pointercancel', e => {
  if (!dragStart || dragStart.pointerId !== e.pointerId) return;
  dragStart = null;
  mirrorStage.classList.remove('dragging');
});

function mirrorEventPoint(e) {
  const rect = mirrorStage.getBoundingClientRect();
  const px = Math.max(0, Math.min(rect.width, e.clientX - rect.left));
  const py = Math.max(0, Math.min(rect.height, e.clientY - rect.top));
  const dx = Math.round((px / Math.max(1, rect.width)) * (viewport.width || 1));
  const dy = Math.round((py / Math.max(1, rect.height)) * (viewport.height || 1));
  return {
    x: Math.max(0, Math.min(Math.max(0, viewport.width - 1), dx)),
    y: Math.max(0, Math.min(Math.max(0, viewport.height - 1), dy))
  };
}

function sendMirrorGesture(type, gesture) {
  const now = Date.now();
  if (gestureInFlight || now < nextGestureAllowedAt) {
    return false;
  }

  gestureInFlight = true;
  nextGestureAllowedAt = now + 450;
  setBusy(true);
  send({
    type,
    record: recording,
    gesture
  });

  if (gestureReleaseTimer) {
    clearTimeout(gestureReleaseTimer);
  }
  gestureReleaseTimer = setTimeout(() => {
    gestureInFlight = false;
    gestureReleaseTimer = null;
    setBusy(false);
  }, 1800);

  return true;
}

function sendGesture(gesture) {
  return sendMirrorGesture('swipe', gesture);
}

function sendDrag(gesture) {
  return sendMirrorGesture('drag', gesture);
}

function wheelSwipeGesture(e) {
  const horizontal = Math.abs(e.deltaX) > Math.abs(e.deltaY);
  const width = viewport.width || 1;
  const height = viewport.height || 1;
  const cx = Math.round(width / 2);
  const cy = Math.round(height / 2);

  if (horizontal) {
    const direction = e.deltaX >= 0 ? 1 : -1;
    const distance = Math.round(width * 0.38) * direction;
    const startX = Math.round(width * (direction > 0 ? 0.72 : 0.28));
    const endX = Math.max(10, Math.min(width - 10, startX - distance));
    return {
      start: { x: startX, y: cy },
      end: { x: endX, y: cy },
      durationMs: 350
    };
  }

  const direction = e.deltaY >= 0 ? 1 : -1;
  const distance = Math.round(height * 0.38) * direction;
  const startY = Math.round(height * (direction > 0 ? 0.72 : 0.32));
  const endY = Math.max(10, Math.min(height - 10, startY - distance));
  return {
    start: { x: cx, y: startY },
    end: { x: cx, y: endY },
    durationMs: 350
  };
}

function clampTreePanelHeight(nextHeight) {
  const splitterHeight = 10;
  const minTreeHeight = 220;
  const minCodeHeight = 160;
  const maxTreeHeight = Math.max(minTreeHeight, rightPanel.clientHeight - minCodeHeight - splitterHeight);
  return Math.min(Math.max(nextHeight, minTreeHeight), maxTreeHeight);
}

function setTreePanelHeight(nextHeight) {
  const clamped = clampTreePanelHeight(nextHeight);
  rightPanel.style.gridTemplateRows = clamped + 'px 10px minmax(160px, 1fr)';
}

function syncTreePanelHeight() {
  const current = rightPanel.style.gridTemplateRows;
  if (!current) {
    return;
  }

  const height = Number.parseFloat(current);
  if (Number.isFinite(height)) {
    setTreePanelHeight(height);
  }
}

function readMainColumnWidths() {
  const columns = getComputedStyle(main).gridTemplateColumns.split(' ');
  return {
    left: Number.parseFloat(columns[0]) || 300,
    right: Number.parseFloat(columns[4]) || 340,
  };
}

function clampPanelWidths(leftWidth, rightWidth) {
  const splitterWidth = 20;
  const minLeft = 220;
  const minRight = 280;
  const minCenter = 360;
  const total = main.clientWidth;
  const maxLeft = Math.max(minLeft, total - minCenter - minRight - splitterWidth);
  const clampedLeft = Math.min(Math.max(leftWidth, minLeft), maxLeft);
  const maxRight = Math.max(minRight, total - minCenter - clampedLeft - splitterWidth);
  const clampedRight = Math.min(Math.max(rightWidth, minRight), maxRight);
  return { left: clampedLeft, right: clampedRight };
}

function setMainColumnWidths(leftWidth, rightWidth) {
  const clamped = clampPanelWidths(leftWidth, rightWidth);
  main.style.gridTemplateColumns = clamped.left + 'px 10px minmax(0,1fr) 10px ' + clamped.right + 'px';
}

function syncMainColumnWidths() {
  if (!main.style.gridTemplateColumns) {
    return;
  }

  const widths = readMainColumnWidths();
  setMainColumnWidths(widths.left, widths.right);
}

function installColumnSplitter(splitter, side) {
  splitter.addEventListener('pointerdown', e => {
    e.preventDefault();
    const pointerId = e.pointerId;
    splitter.setPointerCapture(pointerId);
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';

    const startingWidths = readMainColumnWidths();
    const move = event => {
      const rect = main.getBoundingClientRect();
      if (side === 'left') {
        setMainColumnWidths(event.clientX - rect.left, startingWidths.right);
      } else {
        setMainColumnWidths(startingWidths.left, rect.right - event.clientX);
      }
    };

    const finish = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', finish);
      window.removeEventListener('pointercancel', finish);
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      if (splitter.hasPointerCapture(pointerId)) {
        splitter.releasePointerCapture(pointerId);
      }
    };

    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', finish);
    window.addEventListener('pointercancel', finish);
  });

  splitter.addEventListener('dblclick', () => {
    const defaults = side === 'left'
      ? { left: 300, right: readMainColumnWidths().right }
      : { left: readMainColumnWidths().left, right: 340 };
    setMainColumnWidths(defaults.left, defaults.right);
  });
}

installColumnSplitter(leftColumnSplitter, 'left');
installColumnSplitter(rightColumnSplitter, 'right');

rightSplitter.addEventListener('pointerdown', e => {
  e.preventDefault();
  const pointerId = e.pointerId;
  rightSplitter.setPointerCapture(pointerId);
  document.body.style.cursor = 'row-resize';
  document.body.style.userSelect = 'none';

  const move = event => {
    const rect = rightPanel.getBoundingClientRect();
    setTreePanelHeight(event.clientY - rect.top);
  };

  const finish = () => {
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', finish);
    window.removeEventListener('pointercancel', finish);
    document.body.style.cursor = '';
    document.body.style.userSelect = '';
    if (rightSplitter.hasPointerCapture(pointerId)) {
      rightSplitter.releasePointerCapture(pointerId);
    }
  };

  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', finish);
  window.addEventListener('pointercancel', finish);
});

rightSplitter.addEventListener('dblclick', () => {
  rightPanel.style.gridTemplateRows = '';
});

window.addEventListener('resize', () => {
  sizeMirror();
  syncTreePanelHeight();
  syncMainColumnWidths();
});

// ── Tabs ───────────────────────────────────────────────────────────────────
/** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll('#code-tabs .code-tab')).forEach(tab => {
  tab.addEventListener('click', () => {
    document.querySelectorAll('#code-tabs .code-tab').forEach(t => t.classList.remove('active'));
    tab.classList.add('active');
    activeTab = tab.dataset.tab;
    codeView.style.display = activeTab === 'code' ? 'flex' : 'none';
    stepsView.style.display = activeTab === 'steps' ? 'flex' : 'none';
  });
});

/** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll('#code-lang-tabs .code-tab')).forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('#code-lang-tabs .code-tab').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    codeLang = btn.dataset.lang;
    updateCodeBlock();
  });
});

if (codeScriptCopyBtn) {
  codeScriptCopyBtn.addEventListener('click', async (event) => {
    event.stopPropagation();
    const text = codeBlock.textContent || '';
    const copied = await copyText(text);
    if (!copied) return;
    codeScriptCopyBtn.classList.add('copied');
    codeScriptCopyBtn.title = 'Copied';
    clearTimeout(codeScriptCopyBtn._copyResetTimer);
    codeScriptCopyBtn._copyResetTimer = setTimeout(() => {
      codeScriptCopyBtn.classList.remove('copied');
      codeScriptCopyBtn.title = 'Copy script';
    }, 1200);
  });
}

// ── Code block ────────────────────────────────────────────────────────────
function updateCodeBlock() {
  // Generate code client-side from steps for display; actual export goes server-side
  if (!steps.length) { codeBlock.textContent = '// No steps recorded yet'; return; }
  const lines = steps.map(s => {
    const locator = normalizeLocatorCode(s.locator);
    if (s.web && locator) {
      return s.action === 'fill'
        ? '  await web.' + locator + '.fill(' + JSON.stringify(s.value || '') + ');'
        : '  await web.' + locator + '.tap();';
    }
    if (s.action === 'swipe' && s.gesture) return '  await device.swipe(' + JSON.stringify(s.gesture) + ');';
    if (s.action === 'drag' && s.gesture) {
      if (locator) return '  await device.' + locator + '.dragTo({ x: ' + s.gesture.end.x + ', y: ' + s.gesture.end.y + ' });';
      return '  await device.drag(' + JSON.stringify(s.gesture) + ');';
    }
    if (s.action === 'tapPoint' && s.point) return '  await device.tap(' + JSON.stringify(s.point) + ');';
    if (s.action === 'fill') return '  await device.' + locator + '.fill(' + JSON.stringify(s.value || '') + ');';
    if (s.action === 'expect') {
      const actual = 'device.' + locator;
      switch (s.assertion || 'visible') {
        case 'text':
          return '  await expect(' + actual + ').toHaveText(' + JSON.stringify(s.value || '') + ');';
        case 'containsText':
          return '  await expect(' + actual + ').toContainText(' + JSON.stringify(s.value || '') + ');';
        case 'value':
          return '  await expect(' + actual + ').toHaveValue(' + JSON.stringify(s.value || '') + ');';
        case 'label':
          return '  await expect(' + actual + ').toHaveLabel(' + JSON.stringify(s.value || '') + ');';
        case 'type':
          return '  await expect(' + actual + ').toHaveType(' + JSON.stringify(s.value || '') + ');';
        default:
          return '  await expect(' + actual + ').toBeVisible();';
      }
    }
    if (!locator) {
      return s.point ? '  await device.tap(' + JSON.stringify(s.point) + ');' : '  // TODO: tap target had no stable locator';
    }
    return '  await device.' + locator + '.tap();';
  });
  const imp = codeLang === 'typescript'
    ? "import { test, expect } from '@astur-mobile/test';"
    : "const { test, expect } = require('@astur-mobile/test');";
  const allLines = steps.some(s => s.web)
    ? ['  const web = await device.webContext();'].concat(lines)
    : lines;
  const body = imp + "\n\ntest('recorded flow', async ({ device }) => {\n" + allLines.join('\n') + "\n});\n";
  codeBlock.textContent = body;
}

// ── Steps ─────────────────────────────────────────────────────────────────
function renderStep(step) {
  const tr = document.createElement('tr');
  const locator = step.action === 'swipe' && step.gesture
    ? formatGesture(step.gesture)
    : step.action === 'tapPoint' && step.point
    ? formatPoint(step.point)
    : step.locator;
  tr.innerHTML = '<td>' + (step.index+1) + '</td><td>' + escHtml(formatStepAction(step)) + '</td><td>' + escHtml(locator) + '</td><td>' + escHtml(step.value || '') + '</td>';
  stepsBody.appendChild(tr);
}

function formatStepAction(step) {
  if (step.action === 'swipe') return 'swipe';
  if (step.action === 'tapPoint') return 'tap.point';
  if (step.action !== 'expect') return step.action;
  switch (step.assertion || 'visible') {
    case 'text':
      return 'expect.text';
    case 'containsText':
      return 'expect.containsText';
    case 'value':
      return 'expect.value';
    case 'label':
      return 'expect.label';
    case 'type':
      return 'expect.type';
    default:
      return 'expect.visible';
  }
}

function formatGesture(gesture) {
  return '(' + gesture.start.x + ',' + gesture.start.y + ') -> (' + gesture.end.x + ',' + gesture.end.y + ')';
}

function formatPoint(point) {
  return '(' + point.x + ',' + point.y + ')';
}

function renderAllSteps() {
  stepsBody.innerHTML = '';
  for (const s of steps) renderStep(s);
}

addTapBtn.addEventListener('click', () => {
  const locator = activeLocator;
  if (!locator || locator === '—') return;
  send({ type: 'add_step', action: 'tap', locator });
});

addFillBtn.addEventListener('click', () => {
  const locator = activeLocator;
  if (!locator || locator === '—' || !isFillableSelectedNode()) return;
  openStepComposer('fill');
});

addExpectBtn.addEventListener('click', () => {
  const locator = activeLocator;
  if (!locator || locator === '—') return;
  openStepComposer('expect');
});

clearBtn.addEventListener('click', () => send({ type: 'clear_steps' }));

function openStepComposer(mode) {
  composerMode = mode;
  const node = getSelectedNode();
  stepComposer.classList.add('active');
  composerAssertion.style.display = mode === 'expect' ? '' : 'none';
  composerValue.style.display = mode === 'expect' && composerAssertion.value === 'visible' ? 'none' : '';

  if (mode === 'fill') {
    composerValue.placeholder = 'value to fill';
    composerValue.value = '';
  } else {
    const defaultAssertion = node && node.text ? 'text' : node && node.value ? 'value' : node && node.label ? 'label' : 'visible';
    composerAssertion.value = defaultAssertion;
    syncComposerValue();
  }

  composerValue.focus();
}

function closeStepComposer() {
  composerMode = null;
  stepComposer.classList.remove('active');
}

function syncComposerValue() {
  const node = getSelectedNode();
  const assertion = composerAssertion.value;
  const needsValue = assertion !== 'visible';
  composerValue.style.display = needsValue ? '' : 'none';
  composerValue.placeholder = assertion === 'containsText' ? 'expected substring' : 'expected value';
  composerValue.value = needsValue
    ? assertion === 'type'
      ? (node && node.type) || ''
      : assertion === 'label'
      ? ((node && node.label) || (node && node.text) || '')
      : assertion === 'value'
      ? ((node && node.value) || (node && node.text) || '')
      : ((node && node.text) || (node && node.value) || (node && node.label) || '')
    : '';
}

composerAssertion.addEventListener('change', syncComposerValue);
composerCancelBtn.addEventListener('click', closeStepComposer);
composerAddBtn.addEventListener('click', () => {
  const locator = activeLocator;
  if (!locator || locator === '—' || !composerMode) return;
  if (composerMode === 'fill') {
    send({ type: 'add_step', action: 'fill', locator, value: composerValue.value });
  } else {
    const assertion = composerAssertion.value;
    const valueless = ['visible', 'enabled', 'disabled', 'selected', 'focused'];
    send({
      type: 'add_step',
      action: 'expect',
      locator,
      assertion,
      value: valueless.includes(assertion) ? undefined : composerValue.value
    });
  }
  closeStepComposer();
});

// ── Direct Actions ────────────────────────────────────────────────────────
function runSelectedElementTap() {
  if (!activeSelector) return;
  showDeviceStatus('Tapping selected element...', 'pending');
  setBusy(true);
  send({ type: 'direct_action', action: 'tap', selector: activeSelector });
}

function runSelectedElementFill() {
  if (!activeSelector || !isFillableSelectedNode()) return;
  showDeviceStatus('Filling selected element...', 'pending');
  setBusy(true);
  send({
    type: 'direct_action',
    action: 'fill',
    selector: activeSelector,
    value: elementFillInput.value
  });
}

dragModeBtn.addEventListener('click', () => setMirrorMode('drag'));
inspectModeBtn.addEventListener('click', () => setMirrorMode('inspect'));
interactModeBtn.addEventListener('click', () => setMirrorMode('interact'));
elementTapBtn.addEventListener('click', runSelectedElementTap);
elementFillBtn.addEventListener('click', runSelectedElementFill);
elementFillInput.addEventListener('keydown', event => {
  if (event.key !== 'Enter' || elementFillBtn.disabled) return;
  event.preventDefault();
  runSelectedElementFill();
});
setMirrorMode('inspect');

// ── Record & Export ────────────────────────────────────────────────────────
recordBtn.addEventListener('click', () => send({ type: 'record_toggle' }));

exportBtn.addEventListener('click', () => exportCode());
document.addEventListener('keydown', e => {
  if ((e.ctrlKey || e.metaKey) && e.key === 's') { e.preventDefault(); exportCode(); }
});

function exportCode() {
  send({ type: 'export', lang: codeLang });
  // Also trigger download
  const content = codeBlock.textContent;
  const ext = codeLang === 'javascript' ? 'js' : 'ts';
  const blob = new Blob([content], { type: 'text/plain' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'astur-test.' + ext;
  a.click();
  URL.revokeObjectURL(a.href);
}

deviceControls.addEventListener('click', event => {
  event.stopPropagation();
});

deviceSwitcher.addEventListener('click', event => {
  event.stopPropagation();
});

deviceChip.addEventListener('click', event => {
  event.preventDefault();
  event.stopPropagation();
  toggleDeviceSwitcher();
});

deviceMenuBtn.addEventListener('click', event => {
  event.preventDefault();
  event.stopPropagation();
  toggleDeviceMenu();
});

deviceMenu.addEventListener('click', event => {
  const button = /** @type {HTMLElement | null} */ (/** @type {Element} */ (event.target).closest('.device-action-btn'));
  if (!button) return;
  const action = button.dataset.action;
  const label = button.dataset.label || 'Action';
  if (!action) return;
  closeDeviceMenu();
  showDeviceStatus('Running ' + label + '...', 'pending');
  send({ type: 'device_action', action });
});

function appIdentifier() {
  return appIdentifierInput.value.trim();
}

launchAppBtn.addEventListener('click', () => {
  const identifier = appIdentifier();
  if (!identifier) return showDeviceStatus('Enter package or bundle id', 'error');
  closeDeviceMenu();
  setBusy(true);
  send({ type: 'app_action', action: 'launch', identifier });
});

installAppBtn.addEventListener('click', async () => {
  const spec = deviceInstallSpec(currentDevice);
  let selection;
  try {
    selection = pendingInstallSelection || createInstallSelectionFromFiles(appUploadInput.files, spec);
  } catch (error) {
    return showDeviceStatus((error && error.message) || spec.invalidMessage, 'error');
  }
  if (!selection) return showDeviceStatus(spec.emptyMessage, 'error');
  closeDeviceMenu();
  setBusy(true);
  try {
    await uploadInstallSelection(selection);
    appUploadInput.value = '';
    clearPendingInstallSelection();
  } catch (error) {
    setBusy(false);
    showDeviceStatus((error && error.message) || String(error), 'error');
  }
});

appUploadInput.addEventListener('change', () => {
  const spec = deviceInstallSpec(currentDevice);
  try {
    const selection = createInstallSelectionFromFiles(appUploadInput.files, spec);
    if (!selection) {
      clearPendingInstallSelection();
      return;
    }
    setPendingInstallSelection(selection);
    appUploadInput.value = '';
  } catch (error) {
    appUploadInput.value = '';
    clearPendingInstallSelection();
    showDeviceStatus((error && error.message) || spec.invalidMessage, 'error');
  }
});

['dragenter', 'dragover'].forEach((eventName) => {
  appUploadRow.addEventListener(eventName, (/** @type {DragEvent} */ event) => {
    event.preventDefault();
    event.stopPropagation();
    appUploadRow.classList.add('drag-active');
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = 'copy';
    }
  });
});

['dragleave', 'dragend'].forEach((eventName) => {
  appUploadRow.addEventListener(eventName, (event) => {
    event.preventDefault();
    event.stopPropagation();
    appUploadRow.classList.remove('drag-active');
  });
});

appUploadRow.addEventListener('drop', async (event) => {
  event.preventDefault();
  event.stopPropagation();
  appUploadRow.classList.remove('drag-active');
  const spec = deviceInstallSpec(currentDevice);
  try {
    const selection = await createInstallSelectionFromDrop(event.dataTransfer, spec);
    if (!selection) {
      throw new Error(spec.emptyMessage);
    }
    appUploadInput.value = '';
    setPendingInstallSelection(selection);
  } catch (error) {
    clearPendingInstallSelection();
    showDeviceStatus((error && error.message) || spec.invalidMessage, 'error');
  }
});

clearDataBtn.addEventListener('click', () => {
  const identifier = appIdentifier();
  if (!identifier) return showDeviceStatus('Enter package or bundle id', 'error');
  closeDeviceMenu();
  setBusy(true);
  send({ type: 'app_action', action: 'clearData', identifier });
});

clearCacheBtn.addEventListener('click', () => {
  const identifier = appIdentifier();
  if (!identifier) return showDeviceStatus('Enter package or bundle id', 'error');
  closeDeviceMenu();
  setBusy(true);
  send({ type: 'app_action', action: 'clearCache', identifier });
});

grantPermissionBtn.addEventListener('click', () => {
  const identifier = appIdentifier();
  const permission = permissionInput.value.trim();
  if (!identifier || !permission) return showDeviceStatus('Enter app id and permission', 'error');
  closeDeviceMenu();
  setBusy(true);
  send({ type: 'app_action', action: 'grantPermission', identifier, permission });
});

revokePermissionBtn.addEventListener('click', () => {
  const identifier = appIdentifier();
  const permission = permissionInput.value.trim();
  if (!identifier || !permission) return showDeviceStatus('Enter app id and permission', 'error');
  closeDeviceMenu();
  setBusy(true);
  send({ type: 'app_action', action: 'revokePermission', identifier, permission });
});

terminateSessionBtn.addEventListener('click', () => {
  if (!confirm('Terminate this inspector session?\n\nThe device session will be closed and any emulator or simulator will be powered off. Real devices stay on.')) return;
  closeDeviceMenu();
  terminateSessionBtn.disabled = true;
  releaseSessionBtn.disabled = true;
  send({ type: 'terminate_session' });
});

releaseSessionBtn.addEventListener('click', () => {
  if (!confirm('Release this inspector session?\n\nThe device session will be closed, but the emulator or simulator will stay running so it can be reused without a cold boot.')) return;
  closeDeviceMenu();
  releaseSessionBtn.disabled = true;
  terminateSessionBtn.disabled = true;
  send({ type: 'release_session' });
});

treeRefreshBtn.addEventListener('click', () => {
  showDeviceStatus('Refreshing UI tree...', 'pending');
  send({ type: 'device_action', action: 'tree.refresh' });
});

document.addEventListener('click', () => {
  closeDeviceMenu();
  closeDeviceSwitcher();
});

// ── Tree search ────────────────────────────────────────────────────────────
treeSearch.addEventListener('input', renderTree);

// ── Utilities ─────────────────────────────────────────────────────────────
function escHtml(s) {
  return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}

function normalizeLocatorCode(locator) {
  return String(locator || '').trim().replace(/^device\./, '');
}

// ── Init ───────────────────────────────────────────────────────────────────
sizeMirror();
updateStepControls();
renderDeviceHeader();
renderDeviceList();
connectWs();

})();
