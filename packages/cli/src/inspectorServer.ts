import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { constants } from 'node:fs';
import { access, chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { basename, dirname, join, normalize, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, type WebSocket } from 'ws';
import type {
  Bounds,
  Coordinates,
  DeviceInfo,
  ElementSelector,
  InspectorSession,
  LocatorSuggestion,
  MobileElementSnapshot,
  MobileRole,
  SwipeGesture,
  WebElementSnapshot,
  WebLocatorDescriptor,
  WebTreeSnapshot,
} from '@astur-mobile/protocol';
import {
  buildInspectorHtml,
  getInspectorDeviceActionDefinitions,
  inspectorDeviceActionLabel,
  toBootstrapDevice
} from './inspectorPage.js';

export type { InspectorDeviceActionDefinition } from './inspectorPage.js';

// ─── WebSocket protocol ───────────────────────────────────────────────────────

export type ServerEvent =
  | { type: 'bootstrap'; device: DeviceBootstrapInfo; viewport: Viewport; nodes: UiNode[]; suggestions: LocatorSuggestion[]; initialUid?: string; logoDataUri?: string }
  | { type: 'devices'; devices: DeviceBootstrapInfo[] }
  | { type: 'frame'; dataUri: string; timestamp: number }
  | { type: 'gesture_ack' }
  | { type: 'tree'; nodes: UiNode[]; viewport: Viewport; revision: number }
  | { type: 'selection'; uid: string; node: UiNode; suggestions: LocatorSuggestion[] }
  | { type: 'step'; index: number; action: string; locator: string; value?: string; assertion?: AssertionKind; gesture?: SwipeGesture; point?: Coordinates }
  | { type: 'steps'; steps: RecordingStep[] }
  | { type: 'status'; message: string }
  | { type: 'terminated'; message: string };

export type AssertionKind =
  | 'visible'
  | 'text'
  | 'containsText'
  | 'value'
  | 'label'
  | 'type'
  | 'enabled'
  | 'disabled'
  | 'selected'
  | 'focused'
  | 'count';
export type InspectorDeviceAction =
  | 'refresh'
  | 'tree.refresh'
  | 'orientation.portrait'
  | 'orientation.landscape'
  | 'keyboard.dismiss'
  | 'device.lock'
  | 'device.unlock'
  | 'navigation.back'
  | 'navigation.home'
  | 'navigation.recents';

export type InspectorDirectActionKind = 'tap' | 'fill';

export type ClientEvent =
  | { type: 'click'; x: number; y: number; record?: boolean; perform?: boolean }
  | { type: 'select'; uid: string }
  | { type: 'list_devices' }
  | { type: 'switch_device'; deviceId: string }
  | { type: 'app_action'; action: InspectorAppActionKind; identifier?: string; permission?: string }
  | { type: 'swipe'; gesture: SwipeGesture; record?: boolean }
  | { type: 'drag'; gesture: SwipeGesture; record?: boolean }
  | { type: 'record_toggle' }
  | { type: 'add_step'; action: 'tap' | 'fill' | 'expect'; locator: string; value?: string; assertion?: AssertionKind }
  | { type: 'direct_action'; action: InspectorDirectActionKind; selector: ElementSelector; value?: string }
  | { type: 'device_action'; action: InspectorDeviceAction }
  | { type: 'clear_steps' }
  | { type: 'export'; lang: 'typescript' | 'javascript' }
  | { type: 'terminate_session' }
  | { type: 'release_session' };

export type InspectorAppActionKind =
  | 'launch'
  | 'clearData'
  | 'clearCache'
  | 'grantPermission'
  | 'revokePermission';

export interface DeviceBootstrapInfo {
  id: string;
  name: string;
  platform: string;
  kind: string;
}

export interface Viewport {
  width: number;
  height: number;
}

export interface UiNode {
  uid: string;
  parentUid?: string;
  depth: number;
  title: string;
  type: string;
  id?: string;
  label?: string;
  text?: string;
  value?: string;
  visible: boolean;
  enabled: boolean;
  bounds: Bounds;
  /** Set on DOM nodes spliced in from a WebView; carries the web DOM locator. */
  web?: WebLocatorDescriptor;
}

export interface RecordingStep {
  index: number;
  action: string;
  locator: string;
  value?: string;
  assertion?: AssertionKind;
  gesture?: SwipeGesture;
  point?: Coordinates;
  /**
   * When true, `locator` is a WebView DOM call (e.g. `getByTestId('astur-password')`)
   * driven through `device.webContext()`, so codegen emits `web.<locator>.fill(...)`
   * and a one-time `const web = await device.webContext();` setup line.
   */
  web?: boolean;
}

export interface InspectorSessionBinding {
  device: DeviceInfo;
  inspector: InspectorSession;
  /**
   * Set when a requested switch could not be honored but the session recovered
   * onto another (usually the previous) device. The server rebinds to the
   * returned device and shows this as an error, instead of "Switched to ...".
   */
  notice?: string;
}

// ─── Server options ───────────────────────────────────────────────────────────

export interface InspectorServerOptions {
  /** Port to listen on. Picks a free port when 0 or omitted. */
  port?: number;
  /** How often to push screenshots to clients (ms). Default 500. */
  frameIntervalMs?: number;
  /** How often to poll the UI tree (ms). Default 500. */
  treeIntervalMs?: number;
  /**
   * Callback when the server starts, with the actual port and the page URL to
   * open. Only that URL works: it carries the session's access token.
   */
  onListen?: (port: number, url: string) => void;
  /** Capture screenshot for a device. */
  captureScreenshot: () => Promise<Buffer | undefined>;
  /** Perform a device action from the inspector UI. */
  performDeviceAction?: (action: InspectorDeviceAction) => Promise<void>;
  /** Perform a coordinate tap; used by recording mode for responsive mirror clicks. */
  performTap?: (point: Coordinates) => Promise<void>;
  /** Perform a swipe gesture from the mirror. */
  performSwipe?: (gesture: SwipeGesture) => Promise<void>;
  /** Perform a press-and-drag gesture from the mirror (no swipe/scroll shortcut). */
  performDrag?: (gesture: SwipeGesture) => Promise<void>;
  /** Install an uploaded app artifact. */
  installApp?: (path: string) => Promise<void>;
  /** Launch or manage an app by package/bundle identifier. */
  performAppAction?: (action: InspectorAppActionKind, options: { identifier?: string; permission?: string }) => Promise<InspectorSessionBinding | void>;
  /** List switchable devices. */
  listDevices?: () => Promise<DeviceInfo[]>;
  /** Switch the active inspector session to another device. */
  switchDevice?: (deviceId: string) => Promise<InspectorSessionBinding>;
  /**
   * Terminate the inspector session: close the active device session (kill the
   * native agent / XCUITest runner so host memory is released) and power off
   * the emulator/simulator. Real devices are left running.
   */
  terminateSession?: () => Promise<void>;
  /**
   * Release the inspector session: close the active device session (kill the
   * native agent / XCUITest runner) but leave the emulator/simulator running so
   * it can be reused without a cold boot.
   */
  releaseSession?: () => Promise<void>;
}

export interface InspectorServerHandle {
  port: number;
  /** The page URL, including the access token in its fragment. */
  url: string;
  close(): void;
}

type InspectorRefreshResult = 'updated' | 'busy' | 'failed' | 'reported';


// ─── Main export ─────────────────────────────────────────────────────────────

export function startInspectorServer(
  inspector: InspectorSession,
  device: DeviceInfo,
  options: InspectorServerOptions
): Promise<InspectorServerHandle> {
  return new Promise((resolveHandle, rejectHandle) => {
    const baseFrameIntervalMs = options.frameIntervalMs ?? 750;
    const baseTreeIntervalMs = options.treeIntervalMs ?? 1200;
    // When the screen/tree stays unchanged we back off polling up to this cap to
    // reduce device load (slow adb dumps, simulator screenshots) while idle. The
    // interval snaps back to the base value as soon as something changes or an
    // action runs, so responsiveness is preserved during active inspection.
    const maxIdleIntervalMs = 4_000;

    // ── State ──────────────────────────────────────────────────────────────
    let activeInspector = inspector;
    let frameIdleStreak = 0;
    let treeIdleStreak = 0;
    let lastTreeSignature: string | undefined;
    let lastFrameBuffer: Buffer | undefined;
    let activeDevice = device;
    let currentNodes: UiNode[] = [];
    let currentViewport: Viewport = { width: 1, height: 1 };
    let revision = 0;
    let recording = false;
    let selectedUid: string | undefined;
    const steps: RecordingStep[] = [];
    let logoDataUri: string | undefined;
    let initialSuggestions: LocatorSuggestion[] = [];
    let gestureCommandInFlight = false;
    let lastGestureCommandAt = 0;
    const bundleUploads = new Map<string, string>();
    // Every tap, fill, and app install the inspector can do is one request
    // away, and loopback alone does not stop a web page in the user's browser
    // from sending that request. The page gets this token in its URL fragment,
    // which browsers never transmit, and must present it on the socket and API.
    const accessToken = randomBytes(24).toString('base64url');

    // ── WebView DOM probe ──────────────────────────────────────────────────────
    // Pulling a WebView's DOM means opening a remote-debugging transport, which is
    // far heavier than a native tree read — so probe it on its own adaptive cadence
    // (fast while a WebView is present, slow while absent) and cache the raw DOM.
    // Each native tree push re-splices the cached DOM against the *current* native
    // nodes (cheap, in-memory) so coordinates track the live host node.
    let cachedWebTree: WebTreeSnapshot | undefined;
    let webProbeNextAt = 0;
    let webProbeInFlight = false;
    const WEB_PROBE_PRESENT_MS = 1_500;
    const WEB_PROBE_ABSENT_MS = 6_000;

    // ── Device-action scheduler ────────────────────────────────────────────
    // Serialize device actions ahead of the background screenshot/tree/WebView
    // polls. While a fill/tap/swipe/etc. runs, polling is paused so it cannot
    // pile commands onto the single-threaded agent, re-focus the field mid-type
    // (the "autofill tag keeps reappearing" retry feel), or dispose the WebView
    // context between two fills. After the last action settles, refresh once.
    let pendingDeviceActions = 0;
    let actionSettleTimer: ReturnType<typeof setTimeout> | undefined;
    const ACTION_SETTLE_MS = 350;
    const devicePollingPaused = (): boolean =>
      pendingDeviceActions > 0 || actionSettleTimer !== undefined;

    async function runDeviceAction<T>(fn: () => Promise<T>): Promise<T> {
      pendingDeviceActions += 1;
      if (actionSettleTimer) {
        clearTimeout(actionSettleTimer);
        actionSettleTimer = undefined;
      }
      try {
        return await fn();
      } finally {
        pendingDeviceActions -= 1;
        if (pendingDeviceActions === 0) {
          // Let the keyboard/scroll animation finish, then do a single refresh
          // (one tree+frame read) instead of many mid-action reads.
          actionSettleTimer = setTimeout(() => {
            actionSettleTimer = undefined;
            void syncInspectorState();
          }, ACTION_SETTLE_MS);
        }
      }
    }

    function maybeProbeWebTree(): void {
      if (!activeInspector.webSnapshot || webProbeInFlight || Date.now() < webProbeNextAt) {
        return;
      }
      webProbeInFlight = true;
      void (async () => {
        try {
          const web = await activeInspector.webSnapshot?.();
          const had = Boolean(cachedWebTree);
          cachedWebTree = web ?? undefined;
          webProbeNextAt = Date.now() + (cachedWebTree ? WEB_PROBE_PRESENT_MS : WEB_PROBE_ABSENT_MS);
          // Surface a newly found (or newly lost) WebView DOM promptly.
          if (Boolean(cachedWebTree) !== had) {
            void pushTree({ reportFirstError: false }).catch(() => undefined);
          }
        } catch {
          cachedWebTree = undefined;
          webProbeNextAt = Date.now() + WEB_PROBE_ABSENT_MS;
        } finally {
          webProbeInFlight = false;
        }
      })();
    }

    // ── HTTP server ────────────────────────────────────────────────────────
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const url = req.url ?? '/';

      const access = checkInspectorAccess(req, listeningPort(), accessToken, url.startsWith('/api/'));
      if (access !== 'allowed') {
        res.writeHead(access === 'forbidden' ? 403 : 401);
        res.end();
        return;
      }

      if (url === '/' || url === '/index.html') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(buildInspectorHtml(activeDevice));
        return;
      }

      if (url === '/api/bootstrap') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          device: {
            id: activeDevice.id,
            name: activeDevice.name,
            platform: activeDevice.platform,
            kind: activeDevice.kind,
          },
          nodes: currentNodes,
          viewport: currentViewport,
          logoDataUri,
          initialUid: pickInitialUid(currentNodes),
          suggestions: initialSuggestions,
        }));
        return;
      }

      if (url.startsWith('/api/upload-app-file')) {
        handleAppBundleFileUpload(req, res).catch((error) => {
          res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end(formatActionError(error));
        });
        return;
      }

      if (url.startsWith('/api/upload-app-bundle')) {
        handleAppBundleFinalize(req, res).catch((error) => {
          res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end(formatActionError(error));
        });
        return;
      }

      if (url.startsWith('/api/upload-app')) {
        handleAppUpload(req, res).catch((error) => {
          res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end(formatActionError(error));
        });
        return;
      }

      if (url.startsWith('/api/export')) {
        const params = new URLSearchParams(url.split('?')[1] ?? '');
        const lang = params.get('lang') === 'javascript' ? 'javascript' : 'typescript';
        const code = generateTestCode(steps, lang);
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(code);
        return;
      }

      res.writeHead(404);
      res.end('Not found');
    });

    async function handleAppUpload(req: IncomingMessage, res: ServerResponse): Promise<void> {
      if (req.method !== 'POST') {
        res.writeHead(405);
        res.end('Method not allowed');
        return;
      }

      if (!options.installApp) {
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('App install is unavailable in this inspector session.');
        return;
      }

      const params = new URLSearchParams((req.url ?? '').split('?')[1] ?? '');
      const name = basename(params.get('filename') || 'astur-uploaded-app');
      const dir = await mkdtemp(join(tmpdir(), 'astur-inspector-upload-'));
      const path = join(dir, name);
      try {
        const payload = await readRequestBuffer(req);
        await writeFile(path, payload);
        await options.installApp(path);
        await syncInspectorState();
        broadcast({ type: 'status', message: `Action OK: Installed ${name}` });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, path }));
      } finally {
        await rm(dir, { recursive: true, force: true }).catch(() => undefined);
      }
    }

    async function handleAppBundleFileUpload(req: IncomingMessage, res: ServerResponse): Promise<void> {
      if (req.method !== 'POST') {
        res.writeHead(405);
        res.end('Method not allowed');
        return;
      }

      if (!options.installApp) {
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('App install is unavailable in this inspector session.');
        return;
      }

      const params = new URLSearchParams((req.url ?? '').split('?')[1] ?? '');
      const uploadId = normalizeUploadId(params.get('uploadId'));
      const relativePath = normalizeClientUploadPath(params.get('relativePath'));
      if (!uploadId || !relativePath) {
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('uploadId and relativePath are required for bundle uploads.');
        return;
      }

      const dir = await getBundleUploadDir(uploadId);
      const targetPath = resolveBundleUploadPath(dir, relativePath);
      const payload = await readRequestBuffer(req);
      await mkdir(dirname(targetPath), { recursive: true });
      await writeFile(targetPath, payload);
      if (looksLikeExecutableBinary(payload)) {
        await chmod(targetPath, 0o755).catch(() => undefined);
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, path: relativePath }));
    }

    async function handleAppBundleFinalize(req: IncomingMessage, res: ServerResponse): Promise<void> {
      if (req.method !== 'POST') {
        res.writeHead(405);
        res.end('Method not allowed');
        return;
      }

      if (!options.installApp) {
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('App install is unavailable in this inspector session.');
        return;
      }

      const params = new URLSearchParams((req.url ?? '').split('?')[1] ?? '');
      const uploadId = normalizeUploadId(params.get('uploadId'));
      const rootName = basename(params.get('rootName') || '').trim();
      if (!uploadId || !rootName) {
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('uploadId and rootName are required to finalize a bundle upload.');
        return;
      }

      if (!rootName.toLowerCase().endsWith('.app')) {
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Bundle uploads must finalize to a .app root.');
        return;
      }

      const dir = bundleUploads.get(uploadId);
      if (!dir) {
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('No bundle upload exists for this uploadId.');
        return;
      }

      const installPath = resolveBundleUploadPath(dir, rootName);

      try {
        await options.installApp(installPath);
        await syncInspectorState();
        broadcast({ type: 'status', message: `Action OK: Installed ${rootName}` });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, path: installPath }));
      } finally {
        bundleUploads.delete(uploadId);
        await rm(dir, { recursive: true, force: true }).catch(() => undefined);
      }
    }

    async function getBundleUploadDir(uploadId: string): Promise<string> {
      const existing = bundleUploads.get(uploadId);
      if (existing) {
        return existing;
      }

      const dir = await mkdtemp(join(tmpdir(), `astur-inspector-bundle-${uploadId}-`));
      bundleUploads.set(uploadId, dir);
      return dir;
    }

    async function readRequestBuffer(req: IncomingMessage): Promise<Buffer> {
      const chunks: Buffer[] = [];

      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }

      return Buffer.concat(chunks);
    }

    function normalizeUploadId(value: string | null): string | undefined {
      const normalized = String(value ?? '').trim().replace(/[^a-zA-Z0-9._-]+/g, '-').slice(0, 80);
      return normalized || undefined;
    }

    function normalizeClientUploadPath(value: string | null): string | undefined {
      const normalized = normalize(String(value ?? '').replace(/\\/g, '/')).replace(/^\/+/, '');
      if (!normalized || normalized === '.' || normalized.startsWith('..')) {
        return undefined;
      }

      return normalized.replace(/\\/g, '/');
    }

    function resolveBundleUploadPath(rootDir: string, relativePath: string): string {
      const target = resolve(rootDir, relativePath);
      const root = resolve(rootDir);
      if (target !== root && !target.startsWith(root + sep)) {
        throw new Error(`Invalid upload path: ${relativePath}`);
      }

      return target;
    }

    function looksLikeExecutableBinary(payload: Buffer): boolean {
      if (payload.length < 4) {
        return false;
      }

      const magic = payload.subarray(0, 4).toString('hex');
      return [
        'feedface',
        'feedfacf',
        'cefaedfe',
        'cffaedfe',
        'cafebabe',
        'bebafeca',
        'cafebabf',
        'bfbabeca'
      ].includes(magic);
    }

    // ── WebSocket server ───────────────────────────────────────────────────
    const wss = new WebSocketServer({
      server,
      maxPayload: MAX_INSPECTOR_MESSAGE_BYTES,
      verifyClient: ({ req }: { req: IncomingMessage }) =>
        checkInspectorAccess(req, listeningPort(), accessToken, true) === 'allowed'
    });

    function listeningPort(): number {
      const address = server.address();
      return typeof address === 'object' && address ? address.port : 0;
    }
    const clients = new Set<WebSocket>();
    let lastFrameDataUri: string | undefined;
    let lastFrameTimestamp = 0;

    function broadcast(event: ServerEvent): void {
      const data = JSON.stringify(event);
      for (const client of clients) {
        if (client.readyState === 1 /* OPEN */) {
          client.send(data, () => { /* ignore send errors */ });
        }
      }
    }

    wss.on('connection', (ws: WebSocket) => {
      clients.add(ws);
      ws.on('error', () => { /* swallow per-socket errors */ });

      // Send full bootstrap on connect
      const bootstrapEvent: ServerEvent = {
        type: 'bootstrap',
        device: toBootstrapDevice(activeDevice),
        viewport: currentViewport,
        nodes: currentNodes,
        suggestions: initialSuggestions,
        initialUid: pickInitialUid(currentNodes),
        logoDataUri,
      };
      ws.send(JSON.stringify(bootstrapEvent), () => { /* ignore send errors */ });
      if (lastFrameDataUri) {
        ws.send(JSON.stringify({
          type: 'frame',
          dataUri: lastFrameDataUri,
          timestamp: lastFrameTimestamp,
        } satisfies ServerEvent), () => { /* ignore send errors */ });
      }

      ws.on('close', () => clients.delete(ws));

      ws.on('message', (raw) => {
        let event: ClientEvent;
        try {
          event = JSON.parse(raw.toString()) as ClientEvent;
        } catch {
          return;
        }

        handleClientEvent(event, ws).catch(() => undefined);
      });
    });

    async function handleClientEvent(event: ClientEvent, ws: WebSocket): Promise<void> {
      switch (event.type) {
        case 'click': {
          let uid: string | undefined;
          let node: UiNode | undefined;
          let suggestions: LocatorSuggestion[] = [];
          const shouldRecordTap = recording && event.record !== false;
          const shouldPerformTap = event.perform === true && !shouldRecordTap;

          const localNode = findUiNodeAtPoint(currentNodes, { x: event.x, y: event.y }, {
            preferActionable: shouldRecordTap
          });
          if (localNode) {
            uid = localNode.uid;
            node = localNode;
            suggestions = suggestLocatorsForNode(localNode, currentNodes);
          }

          if (!node && currentNodes.length > 0 && !shouldRecordTap && !shouldPerformTap) {
            const hit = await activeInspector.hitTest({ x: event.x, y: event.y });
            if (!hit) {
              return;
            }

            uid = nodeUid(hit, currentNodes);
            node = uid
              ? currentNodes.find((candidate) => candidate.uid === uid)
              : flattenNode(hit, 0, '0');
            node = node ? resolveInspectableNode(node, currentNodes, {
              preferActionable: shouldRecordTap
            }) : undefined;
            uid = node?.uid ?? uid;
            suggestions = node ? suggestLocatorsForNode(node, currentNodes) : [];
          }

          if (!node || !uid) {
            if (shouldPerformTap) {
              await performInspectorCoordinateTap({ x: event.x, y: event.y }, ws);
            } else if (shouldRecordTap) {
              await recordInspectorCoordinateTap({ x: event.x, y: event.y }, ws);
            } else {
              ws.send(JSON.stringify({
                type: 'status',
                message: 'Action Pending: UI tree is still loading. Use Interact mode to tap by coordinate until elements are inspectable.'
              }));
            }
            return;
          }

          selectedUid = uid;
          const selectionEvent: ServerEvent = { type: 'selection', uid, node, suggestions };
          ws.send(JSON.stringify(selectionEvent));

          if (shouldPerformTap) {
            await performInspectorCoordinateTap({ x: event.x, y: event.y }, ws);
            break;
          }

          if (shouldRecordTap && !suggestions[0]) {
            await recordInspectorCoordinateTap({ x: event.x, y: event.y }, ws);
          }

          if (shouldRecordTap && suggestions[0]) {
            try {
              await runDeviceAction(async () => {
                if (options.performTap) {
                  await options.performTap({ x: event.x, y: event.y });
                } else {
                  await activeInspector.executeAction({
                    kind: 'tap',
                    selector: suggestions[0].selector,
                    options: { timeout: 2_000 }
                  });
                }
              });
            } catch (error) {
              ws.send(JSON.stringify({
                type: 'status',
                message: `Action Error: Tap failed: ${formatActionError(error)}`
              }));
              return;
            }

            const recordedLocator = normalizeRecordingLocator(suggestions[0].code);
            const step: RecordingStep = recordedLocator
              ? { index: steps.length, action: 'tap', locator: recordedLocator }
              : { index: steps.length, action: 'tapPoint', locator: '', point: { x: event.x, y: event.y } };
            steps.push(step);
            broadcast({ type: 'step', ...step });
            broadcast({ type: 'status', message: 'Action OK: Tap recorded' });
          }
          break;
        }

        case 'direct_action': {
          // The fill/tap buttons act on the currently selected node. When that is a
          // spliced WebView DOM node, drive it by its DOM locator (in-page JS)
          // instead of the native driver.
          const selectedNode = selectedUid
            ? currentNodes.find((node) => node.uid === selectedUid)
            : undefined;
          const selectedWebNode = selectedNode
            ? webActionTargetForSelectedNode(selectedNode, currentNodes, event.action)
            : undefined;
          try {
            const runNative = () => activeInspector.executeAction(
              event.action === 'fill'
                ? { kind: 'fill', selector: event.selector, value: event.value ?? '', options: { timeout: 2_000 } }
                : { kind: 'tap', selector: event.selector, options: { timeout: 2_000 } }
            );
            let usedWeb = false;
            await runDeviceAction(async () => {
              if (selectedWebNode?.web && activeInspector.webAct) {
                try {
                  await activeInspector.webAct(
                    selectedWebNode.web,
                    event.action === 'fill' ? 'fill' : 'tap',
                    event.value
                  );
                  usedWeb = true;
                } catch {
                  // The WebView DOM context may have momentarily dropped — fall back to
                  // the native driver rather than failing the action outright.
                  await runNative();
                }
              } else {
                await runNative();
              }
            });

            // Record the Fill/Tap button action while recording so codegen captures it.
            // Web actions record as a webContext call; native actions as a device locator.
            if (recording) {
              const value = event.action === 'fill' ? (event.value ?? '') : undefined;
              const step: RecordingStep = usedWeb && selectedWebNode?.web
                ? { index: steps.length, action: event.action, locator: webContextLocatorCall(selectedWebNode.web), web: true, value }
                : {
                    index: steps.length,
                    action: event.action,
                    locator: normalizeRecordingLocator(
                      selectedNode ? (suggestLocatorsForNode(selectedNode, currentNodes)[0]?.code ?? '') : ''
                    ),
                    value
                  };
              steps.push(step);
              broadcast({ type: 'step', ...step });
            }

            broadcast({ type: 'status', message: `Action OK: ${event.action === 'fill' ? 'Filled' : 'Tapped'}${usedWeb ? ' (web)' : ''}` });
          } catch (error) {
            ws.send(JSON.stringify({
              type: 'status',
              message: `Action Error: ${event.action === 'fill' ? 'Fill' : 'Tap'} failed: ${formatActionError(error)}`
            }));
          }
          break;
        }

        case 'select': {
          const rawNode = currentNodes.find((n) => n.uid === event.uid);
          const node = rawNode ? resolveInspectableNode(rawNode, currentNodes) : undefined;
          if (!node) {
            return;
          }

          const suggestions = suggestLocatorsForNode(node, currentNodes);
          selectedUid = node.uid;
          const selectionEvent: ServerEvent = { type: 'selection', uid: node.uid, node, suggestions };
          ws.send(JSON.stringify(selectionEvent));
          break;
        }

        case 'list_devices': {
          if (!options.listDevices) {
            ws.send(JSON.stringify({ type: 'devices', devices: [toBootstrapDevice(activeDevice)] }));
            break;
          }

          const devices = await options.listDevices();
          ws.send(JSON.stringify({ type: 'devices', devices: devices.map(toBootstrapDevice) }));
          break;
        }

        case 'switch_device': {
          if (!options.switchDevice) {
            ws.send(JSON.stringify({ type: 'status', message: 'Action Error: Device switching is unavailable in this session.' }));
            break;
          }

          try {
            broadcast({ type: 'status', message: 'Action Pending: Switching device...' });
            const binding = await options.switchDevice(event.deviceId);
            activeDevice = binding.device;
            activeInspector = binding.inspector;
            currentNodes = [];
            currentViewport = { width: 1, height: 1 };
            selectedUid = undefined;
            initialSuggestions = [];
            revision += 1;
            broadcast({
              type: 'bootstrap',
              device: toBootstrapDevice(activeDevice),
              viewport: currentViewport,
              nodes: currentNodes,
              suggestions: [],
              logoDataUri
            });
            await syncInspectorState();
            if (binding.notice) {
              broadcast({ type: 'status', message: `Action Error: ${binding.notice}` });
            } else {
              broadcast({ type: 'status', message: `Action OK: Switched to ${activeDevice.name}` });
            }
          } catch (error) {
            ws.send(JSON.stringify({
              type: 'status',
              message: `Action Error: Device switch failed: ${formatActionError(error)}`
            }));
          }
          break;
        }

        case 'terminate_session': {
          if (!options.terminateSession) {
            ws.send(JSON.stringify({ type: 'status', message: 'Action Error: Terminate is unavailable in this session.' }));
            break;
          }

          broadcast({ type: 'status', message: 'Action Pending: Terminating session...' });
          try {
            await options.terminateSession();
          } catch (error) {
            broadcast({
              type: 'status',
              message: `Action Error: Terminate failed: ${formatActionError(error)}`
            });
            break;
          }

          broadcast({
            type: 'terminated',
            message: 'Session terminated. The device session was closed and any emulator/simulator was shut down. You can close this tab.'
          });
          // Let the terminated event flush to clients, then stop the CLI — the
          // inspector cannot continue once its device session is gone.
          setTimeout(() => process.exit(0), 300);
          break;
        }

        case 'release_session': {
          if (!options.releaseSession) {
            ws.send(JSON.stringify({ type: 'status', message: 'Action Error: Release is unavailable in this session.' }));
            break;
          }

          broadcast({ type: 'status', message: 'Action Pending: Releasing session...' });
          try {
            await options.releaseSession();
          } catch (error) {
            broadcast({
              type: 'status',
              message: `Action Error: Release failed: ${formatActionError(error)}`
            });
            break;
          }

          broadcast({
            type: 'terminated',
            message: 'Session released. The device session was closed; the emulator/simulator was left running. You can close this tab.'
          });
          setTimeout(() => process.exit(0), 300);
          break;
        }

        case 'app_action': {
          if (!options.performAppAction) {
            ws.send(JSON.stringify({ type: 'status', message: 'Action Error: App actions are unavailable in this session.' }));
            break;
          }

          try {
            const binding = await options.performAppAction(event.action, {
              identifier: event.identifier,
              permission: event.permission
            });
            if (binding) {
              activeDevice = binding.device;
              activeInspector = binding.inspector;
              currentNodes = [];
              currentViewport = { width: 1, height: 1 };
              selectedUid = undefined;
              initialSuggestions = [];
              revision += 1;
              broadcast({
                type: 'bootstrap',
                device: toBootstrapDevice(activeDevice),
                viewport: currentViewport,
                nodes: currentNodes,
                suggestions: [],
                logoDataUri
              });
            }
            await syncInspectorState();
            broadcast({ type: 'status', message: `Action OK: ${inspectorAppActionLabel(event.action)}` });
          } catch (error) {
            ws.send(JSON.stringify({
              type: 'status',
              message: `Action Error: ${inspectorAppActionLabel(event.action)} failed: ${formatActionError(error)}`
            }));
          }
          break;
        }

        case 'swipe': {
          if (!options.performSwipe) {
            ws.send(JSON.stringify({ type: 'status', message: 'Action Error: Swipe is unavailable in this session.' }));
            break;
          }

          const now = Date.now();
          if (gestureCommandInFlight || now - lastGestureCommandAt < 350) {
            ws.send(JSON.stringify({ type: 'gesture_ack' }));
            break;
          }

          gestureCommandInFlight = true;
          lastGestureCommandAt = now;
          try {
            await options.performSwipe(event.gesture);
            if (recording && event.record !== false) {
              const step: RecordingStep = {
                index: steps.length,
                action: 'swipe',
                locator: '',
                gesture: event.gesture
              };
              steps.push(step);
              broadcast({ type: 'step', ...step });
            }
            await syncInspectorState();
            broadcast({ type: 'status', message: recording ? 'Action OK: Swipe recorded' : 'Action OK: Swiped' });
          } catch (error) {
            ws.send(JSON.stringify({
              type: 'status',
              message: `Action Error: Swipe failed: ${formatActionError(error)}`
            }));
          } finally {
            gestureCommandInFlight = false;
          }
          break;
        }

        case 'drag': {
          if (!options.performDrag) {
            ws.send(JSON.stringify({ type: 'status', message: 'Action Error: Drag is unavailable in this session.' }));
            break;
          }

          const now = Date.now();
          if (gestureCommandInFlight || now - lastGestureCommandAt < 350) {
            ws.send(JSON.stringify({ type: 'gesture_ack' }));
            break;
          }

          gestureCommandInFlight = true;
          lastGestureCommandAt = now;
          try {
            await runDeviceAction(() => options.performDrag!(event.gesture));
            if (recording && event.record !== false) {
              // Record element-sourced when the drag start resolves to a stable
              // locator (getByTestId(...).dragTo({x,y})); else fall back to a raw
              // coordinate drag.
              const startNode = findUiNodeAtPoint(currentNodes, event.gesture.start, { preferActionable: true });
              const srcSuggestions = startNode ? suggestLocatorsForNode(startNode, currentNodes) : [];
              const srcLocator = srcSuggestions[0] ? normalizeRecordingLocator(srcSuggestions[0].code) : '';
              const step: RecordingStep = {
                index: steps.length,
                action: 'drag',
                locator: srcLocator,
                gesture: event.gesture
              };
              steps.push(step);
              broadcast({ type: 'step', ...step });
            }
            broadcast({ type: 'status', message: recording ? 'Action OK: Drag recorded' : 'Action OK: Dragged' });
          } catch (error) {
            ws.send(JSON.stringify({
              type: 'status',
              message: `Action Error: Drag failed: ${formatActionError(error)}`
            }));
          } finally {
            gestureCommandInFlight = false;
          }
          break;
        }

        case 'record_toggle': {
          recording = !recording;
          broadcast({ type: 'status', message: recording ? 'Recording ON' : 'Recording OFF' });
          break;
        }

        case 'add_step': {
          const locator = normalizeRecordingLocator(event.locator);

          // fill/expect steps are locator-addressed — refuse an empty locator up
          // front instead of recording a step the code generator cannot emit.
          if (!locator) {
            broadcast({
              type: 'status',
              message: `Action Error: Cannot add ${event.action} step without a locator — pick an element first.`
            });
            break;
          }

          if (event.assertion === 'count' && !/^\d+$/.test((event.value ?? '').trim())) {
            broadcast({
              type: 'status',
              message: 'Action Error: "match count equals" needs a whole number (0 or more) in the value field.'
            });
            break;
          }

          const step: RecordingStep = {
            index: steps.length,
            action: event.action,
            locator,
            value: event.value,
            assertion: event.assertion,
          };
          steps.push(step);
          broadcast({ type: 'step', ...step });
          break;
        }

        case 'device_action': {
          if (event.action === 'refresh') {
            const result = await pushFrame();
            if (result === 'updated') {
              broadcast({ type: 'status', message: 'Action OK: Screen refreshed' });
            } else if (result === 'busy') {
              broadcast({ type: 'status', message: 'Action Pending: Screen refresh already running' });
            } else {
              broadcast({ type: 'status', message: 'Action Error: Screen refresh failed' });
            }
            break;
          }

          if (event.action === 'tree.refresh') {
            const result = await pushTree({ reportFirstError: true });
            if (result === 'updated') {
              broadcast({ type: 'status', message: 'Action OK: UI tree refreshed' });
            } else if (result === 'busy') {
              broadcast({ type: 'status', message: 'Action Pending: UI tree refresh already running' });
            } else if (result === 'failed') {
              broadcast({ type: 'status', message: 'Action Error: UI tree refresh did not return an update' });
            }
            break;
          }

          if (!options.performDeviceAction) {
            ws.send(JSON.stringify({ type: 'status', message: 'Action Error: Device actions are unavailable in this session.' }));
            break;
          }

          try {
            await options.performDeviceAction(event.action);
            await syncInspectorState();
            broadcast({ type: 'status', message: `Action OK: ${inspectorDeviceActionLabel(event.action)}` });
          } catch (error) {
            ws.send(JSON.stringify({
              type: 'status',
              message: `Action Error: ${inspectorDeviceActionLabel(event.action)} failed: ${formatActionError(error)}`
            }));
          }
          break;
        }

        case 'clear_steps': {
          steps.length = 0;
          broadcast({ type: 'steps', steps: [] });
          break;
        }

        case 'export': {
          const code = generateTestCode(steps, event.lang);
          ws.send(JSON.stringify({ type: 'status', message: `Export:\n${code}` }));
          break;
        }
      }
    }

    async function performInspectorCoordinateTap(point: Coordinates, ws: WebSocket): Promise<void> {
      if (!options.performTap) {
        ws.send(JSON.stringify({ type: 'status', message: 'Action Error: Tap is unavailable in this session.' }));
        return;
      }

      try {
        await options.performTap(point);
        await syncInspectorState();
        broadcast({ type: 'status', message: 'Action OK: Tapped' });
      } catch (error) {
        ws.send(JSON.stringify({
          type: 'status',
          message: `Action Error: Tap failed: ${formatActionError(error)}`
        }));
      }
    }

    async function recordInspectorCoordinateTap(point: Coordinates, ws: WebSocket): Promise<void> {
      if (!options.performTap) {
        ws.send(JSON.stringify({
          type: 'status',
          message: 'Action Error: Tap could not be recorded because coordinate tapping is unavailable in this session.'
        }));
        return;
      }

      try {
        await options.performTap(point);
        const step: RecordingStep = {
          index: steps.length,
          action: 'tapPoint',
          locator: '',
          point
        };
        steps.push(step);
        broadcast({ type: 'step', ...step });
        await syncInspectorState();
        broadcast({ type: 'status', message: 'Action OK: Coordinate tap recorded' });
      } catch (error) {
        ws.send(JSON.stringify({
          type: 'status',
          message: `Action Error: Tap failed: ${formatActionError(error)}`
        }));
      }
    }

    // ── Frame streaming loop ────────────────────────────────────────────────
    let frameTimer: ReturnType<typeof setTimeout> | undefined;
    let frameInFlight = false;

    async function pushFrame(): Promise<InspectorRefreshResult> {
      // Keep the mirror live even during a device action. A screenshot is read-only:
      // it can't disturb the fill, re-focus the field, or drop the WebView context.
      // Pausing it (only the heavy tree/WebView reads are paused — see pushTree) made
      // a fill look like nothing happened in the mirror while the simulator already
      // showed the typed text and keyboard.
      if (clients.size === 0 || frameInFlight) {
        return 'busy';
      }

      frameInFlight = true;
      try {
        const buf = await options.captureScreenshot();
        if (buf && buf.length > 0) {
          // Skip re-encoding and re-broadcasting identical frames (common on
          // static screens such as forms); this saves base64 work and socket
          // bandwidth and lets the poll loop back off while the screen is idle.
          if (lastFrameBuffer && buf.equals(lastFrameBuffer)) {
            frameIdleStreak += 1;
            return 'updated';
          }

          lastFrameBuffer = buf;
          lastFrameDataUri = `data:image/png;base64,${buf.toString('base64')}`;
          lastFrameTimestamp = Date.now();
          frameIdleStreak = 0;
          broadcast({
            type: 'frame',
            dataUri: lastFrameDataUri,
            timestamp: lastFrameTimestamp,
          });
          return 'updated';
        }
        return 'failed';
      } catch {
        // device may be busy
        return 'failed';
      } finally {
        frameInFlight = false;
      }
    }

    function scheduleFrame(): void {
      const interval = clients.size === 0
        ? maxIdleIntervalMs
        : nextPollInterval(baseFrameIntervalMs, frameIdleStreak, maxIdleIntervalMs);
      frameTimer = setTimeout(async () => {
        await pushFrame();
        scheduleFrame();
      }, interval);
    }

    // ── Tree polling loop ──────────────────────────────────────────────────
    let treeTimer: ReturnType<typeof setTimeout> | undefined;
    let treeInFlight = false;
    let lastTreeErrorMessage: string | undefined;
    let lastTreeErrorAt = 0;
    let consecutiveTreeErrors = 0;

    async function pushTree(options: { reportFirstError?: boolean } = {}): Promise<InspectorRefreshResult> {
      // Bootstrap/manual refreshes (reportFirstError) bypass the action gate;
      // background polls pause while a device action is running or settling.
      if (treeInFlight || (devicePollingPaused() && !options.reportFirstError)) {
        return 'busy';
      }

      // Avoid expensive UI-tree reads (e.g. adb `uiautomator dump`, broad XCUI
      // queries) when nobody is watching. Bootstrap/manual refreshes pass
      // reportFirstError and are always honoured.
      if (clients.size === 0 && !options.reportFirstError) {
        return 'busy';
      }

      treeInFlight = true;
      try {
        for await (const update of activeInspector.subscribeTree({ maxUpdates: 1 })) {
          const nodes = flattenSnapshot(update.root);
          // Splice any WebView DOM (cached from the adaptive probe) under its native
          // host so its elements appear in the tree with real DOM locators.
          maybeProbeWebTree();
          if (cachedWebTree) {
            try {
              nodes.push(...buildWebNodes(cachedWebTree, nodes));
            } catch {
              // Best-effort: never let WebView DOM block the native tree.
            }
          }
          const viewport = estimateViewport(nodes);
          currentNodes = nodes;
          currentViewport = viewport;
          consecutiveTreeErrors = 0;
          lastTreeErrorMessage = undefined;

          const signature = computeTreeSignature(nodes);
          if (signature === lastTreeSignature && !options.reportFirstError) {
            // Tree is unchanged: keep the freshly captured nodes for hit-testing
            // but skip the broadcast and suggestion recompute, and let the poll
            // loop back off.
            treeIdleStreak += 1;
            return 'updated';
          }

          lastTreeSignature = signature;
          treeIdleStreak = 0;
          revision += 1;
          const initialUid = selectedUid ?? pickInitialUid(currentNodes);
          const initialNode = initialUid
            ? currentNodes.find((node) => node.uid === initialUid)
            : undefined;
          initialSuggestions = initialNode ? suggestLocatorsForNode(initialNode, currentNodes) : [];
          broadcast({ type: 'tree', nodes, viewport, revision });
          return 'updated';
        }
        return 'failed';
      } catch (error) {
        consecutiveTreeErrors += 1;
        const message = formatActionError(error);
        const now = Date.now();
        if (!options.reportFirstError && consecutiveTreeErrors < 2 && currentNodes.length > 0) {
          return 'failed';
        }

        if (options.reportFirstError || message !== lastTreeErrorMessage || now - lastTreeErrorAt > 8_000) {
          lastTreeErrorMessage = message;
          lastTreeErrorAt = now;
          const prefix = currentNodes.length > 0 ? 'Action Pending' : 'Action Error';
          const label = currentNodes.length > 0 ? 'UI tree refresh delayed' : 'UI tree unavailable';
          broadcast({
            type: 'status',
            message: `${prefix}: ${label}: ${message}`
          });
          return 'reported';
        }

        return 'failed';
      } finally {
        treeInFlight = false;
      }
    }

    async function syncInspectorState(): Promise<{ frame: InspectorRefreshResult; tree: InspectorRefreshResult }> {
      // An action just ran: snap polling back to the responsive base interval so
      // the resulting screen/tree change surfaces immediately.
      frameIdleStreak = 0;
      treeIdleStreak = 0;
      const frame = await pushFrame();
      void pushTree({ reportFirstError: true }).catch(() => undefined);
      return { frame, tree: 'busy' };
    }

    function scheduleTree(): void {
      // Back off hard when the tree read keeps failing/timing out — e.g. XCUITest
      // stalling on a heavy WebView snapshot. Retrying every interval just piles
      // commands onto an already-stuck agent; poll slowly until it recovers (a
      // successful read resets consecutiveTreeErrors and snaps back to base).
      const stalled = consecutiveTreeErrors >= 3;
      const interval = clients.size === 0 || stalled
        ? maxIdleIntervalMs
        : nextPollInterval(baseTreeIntervalMs, treeIdleStreak, maxIdleIntervalMs);
      treeTimer = setTimeout(async () => {
        await pushTree();
        scheduleTree();
      }, interval);
    }

    // ── Startup ────────────────────────────────────────────────────────────
    // Bind to loopback only: the inspector grants full device control (tap,
    // fill, swipe, app install) and must never be reachable from other hosts on
    // the network. checkInspectorAccess covers what loopback cannot.
    server.listen(options.port ?? 0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;

      // Resolve the handle immediately — browser opens now, data streams in
      scheduleFrame();
      scheduleTree();
      void syncInspectorState();

      const url = `http://localhost:${port}/#token=${accessToken}`;
      options.onListen?.(port, url);
      resolveHandle({
        port,
        url,
        close() {
          clearTimeout(frameTimer);
          clearTimeout(treeTimer);
          for (const dir of bundleUploads.values()) {
            void rm(dir, { recursive: true, force: true }).catch(() => undefined);
          }
          bundleUploads.clear();
          wss.close();
          server.close();
        },
      });

      // Load logo asynchronously and push to any connected clients
      readAsturLogoDataUri().then((uri) => {
        logoDataUri = uri;
      }).catch(() => undefined);
    });

    server.on('error', rejectHandle);
  });
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

/** UI commands are small; anything larger is not from the inspector page. */
const MAX_INSPECTOR_MESSAGE_BYTES = 1024 * 1024;

/**
 * Whether a request may reach the inspector.
 *
 * - `Host` must name loopback on this port. A DNS-rebinding page reaches
 *   127.0.0.1 under its own host name, so this is what stops it.
 * - `Origin`, when a browser sends one, must be the inspector page itself.
 *   That turns away cross-site sockets and form posts.
 * - The access token proves the caller was handed the page URL. `Origin`
 *   is only a browser convention and any other client can set it.
 */
function checkInspectorAccess(
  req: IncomingMessage,
  port: number,
  token: string,
  requireToken: boolean
): 'allowed' | 'forbidden' | 'unauthorized' {
  const origins = [`http://localhost:${port}`, `http://127.0.0.1:${port}`];
  const hosts = [`localhost:${port}`, `127.0.0.1:${port}`];

  if (!hosts.includes(req.headers.host ?? '')) {
    return 'forbidden';
  }

  const origin = req.headers.origin;
  if (origin !== undefined && !origins.includes(origin)) {
    return 'forbidden';
  }

  if (!requireToken) {
    return 'allowed';
  }

  const query = new URLSearchParams((req.url ?? '').split('?')[1] ?? '');
  const header = req.headers['x-astur-inspector-token'];
  const presented = query.get('token') ?? (typeof header === 'string' ? header : '');
  return tokensMatch(presented, token) ? 'allowed' : 'unauthorized';
}

function tokensMatch(presented: string, expected: string): boolean {
  const a = Buffer.from(presented);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Back off a polling interval the longer the device stays idle, capped at
 * maxMs. The interval returns to the base value (streak 0) the moment a change
 * or action is observed, keeping active inspection responsive while idle
 * sessions stop hammering slow device transports.
 */
function nextPollInterval(baseMs: number, idleStreak: number, maxMs: number): number {
  if (idleStreak <= 1) {
    return baseMs;
  }

  const factor = 1 + Math.min(3, (idleStreak - 1) * 0.5);
  return Math.min(maxMs, Math.round(baseMs * factor));
}

/**
 * Compact, order-sensitive fingerprint of the visible UI tree used to detect
 * whether anything changed between polls. Hashing keeps the stored value small
 * and the comparison O(1) regardless of tree size.
 */
function computeTreeSignature(nodes: UiNode[]): string {
  const hash = createHash('sha1');
  for (const node of nodes) {
    hash.update(node.uid);
    hash.update('|');
    hash.update(node.type);
    hash.update('|');
    hash.update(`${node.bounds.x},${node.bounds.y},${node.bounds.width},${node.bounds.height}`);
    hash.update('|');
    hash.update(node.visible ? '1' : '0');
    hash.update(node.enabled ? '1' : '0');
    hash.update('|');
    hash.update(node.id ?? '');
    hash.update('|');
    hash.update(node.label ?? '');
    hash.update('|');
    hash.update(node.text ?? '');
    hash.update('|');
    hash.update(node.value ?? '');
    hash.update('\n');
  }
  return hash.digest('hex');
}

function flattenSnapshot(root: MobileElementSnapshot): UiNode[] {
  const nodes: UiNode[] = [];

  const visit = (node: MobileElementSnapshot, depth: number, uid: string, parentUid?: string): void => {
    nodes.push(flattenNode(node, depth, uid, parentUid));
    for (const [i, child] of node.children.entries()) {
      visit(child, depth + 1, `${uid}.${i}`, uid);
    }
  };

  visit(root, 0, '0');
  return nodes;
}

function flattenNode(node: MobileElementSnapshot, depth: number, uid: string, parentUid?: string): UiNode {
  return {
    uid,
    parentUid,
    depth,
    title: titleForNode({
      id: node.id,
      label: node.label,
      text: node.text,
      value: node.value,
      type: node.type,
    }),
    type: node.type,
    id: node.id,
    label: node.label,
    text: node.text,
    value: node.value,
    visible: node.visible,
    enabled: node.enabled,
    bounds: node.bounds,
  };
}

function webLocatorCode(descriptor: WebLocatorDescriptor): string {
  switch (descriptor.strategy) {
    case 'testid': return `device.getByTestId(${JSON.stringify(descriptor.value)})`;
    case 'id': return `device.getById(${JSON.stringify(descriptor.value)})`;
    case 'role': return `device.getByRole(${JSON.stringify(descriptor.value)}${descriptor.name ? `, { name: ${JSON.stringify(descriptor.name)} }` : ''})`;
    case 'text': return `device.getByText(${JSON.stringify(descriptor.value)})`;
    default: return `device.locator(${JSON.stringify(descriptor.value)})`;
  }
}

// Call form for a WebView DOM locator under a `web` context handle (no `device.`
// prefix), e.g. `getByTestId('astur-password')` — used in recorded codegen as
// `web.<call>.fill(...)` after `const web = await device.webContext();`.
function webContextLocatorCall(descriptor: WebLocatorDescriptor): string {
  switch (descriptor.strategy) {
    case 'testid': return `getByTestId(${JSON.stringify(descriptor.value)})`;
    case 'role': return `getByRole(${JSON.stringify(descriptor.value)}${descriptor.name ? `, { name: ${JSON.stringify(descriptor.name)} }` : ''})`;
    case 'text': return `getByText(${JSON.stringify(descriptor.value)})`;
    case 'id':
    default: return `getById(${JSON.stringify(descriptor.value)})`;
  }
}

function webLocatorSuggestion(descriptor: WebLocatorDescriptor): LocatorSuggestion {
  const code = webLocatorCode(descriptor);
  // Web actions are routed by the DOM locator (node.web), not this selector, so it
  // only needs to be a valid placeholder for display/typing.
  const selector: ElementSelector =
    descriptor.strategy === 'role' ? { strategy: 'role', value: descriptor.value, name: descriptor.name }
    : descriptor.strategy === 'text' ? { strategy: 'text', value: descriptor.value }
    : { strategy: 'id', value: descriptor.value };
  return { code, selector, score: 0.96, uniqueness: 1, stability: 0.9, readable: code.length <= 88, crossPlatform: true };
}

function webNodeTitle(node: WebElementSnapshot): string {
  const tag = node.tag.toLowerCase();
  const handle = node.testId ? `[testid=${node.testId}]` : node.id ? `#${node.id}` : '';
  const name = (node.name ?? '').replace(/\s+/g, ' ').trim().slice(0, 40);
  return `<${tag}>${handle ? ` ${handle}` : ''}${name ? ` ${name}` : ''}`.trim();
}

/**
 * Locate the native node that hosts the WebView surface: the one whose device-px
 * bounds best match the web viewport scaled by the device pixel ratio. Used to
 * map DOM (CSS px) coordinates onto the device screen for overlays/hit-testing.
 */
function findWebHostNode(web: WebTreeSnapshot, nativeNodes: UiNode[]): UiNode | undefined {
  const dpr = web.devicePixelRatio || 1;
  const targetW = web.viewport.width * dpr;
  const targetH = web.viewport.height * dpr;
  if (targetW < 8 || targetH < 8) {
    return undefined;
  }
  let best: UiNode | undefined;
  let bestScore = Number.POSITIVE_INFINITY;
  for (const node of nativeNodes) {
    if (!node.visible || node.bounds.width < 8 || node.bounds.height < 8) {
      continue;
    }
    const dw = Math.abs(node.bounds.width - targetW);
    const dh = Math.abs(node.bounds.height - targetH);
    if (dw <= targetW * 0.25 && dh <= targetH * 0.25 && dw + dh < bestScore) {
      best = node;
      bestScore = dw + dh;
    }
  }
  return best;
}

/**
 * Flatten a WebView DOM snapshot into UiNodes spliced under its native host. DOM
 * actions run by locator (engine JS), so even when the host can't be matched the
 * nodes stay browsable/fillable — only the screenshot overlay needs the bounds.
 */
function buildWebNodes(web: WebTreeSnapshot, nativeNodes: UiNode[]): UiNode[] {
  if (!web.root) {
    return [];
  }
  const host = findWebHostNode(web, nativeNodes);
  const dpr = web.devicePixelRatio || 1;
  const mapBounds = (b: WebElementSnapshot['bounds']): Bounds =>
    host
      ? {
        x: Math.round(host.bounds.x + b.x * dpr),
        y: Math.round(host.bounds.y + b.y * dpr),
        width: Math.round(b.width * dpr),
        height: Math.round(b.height * dpr)
      }
      : { x: 0, y: 0, width: 0, height: 0 };

  const out: UiNode[] = [];
  const visit = (node: WebElementSnapshot, depth: number, uid: string, parentUid?: string): void => {
    out.push({
      uid,
      parentUid,
      depth,
      title: webNodeTitle(node),
      type: `web:${node.tag.toLowerCase()}`,
      id: node.id,
      label: node.name,
      text: node.role ? undefined : node.name,
      value: node.value,
      visible: node.visible,
      enabled: node.enabled,
      bounds: mapBounds(node.bounds),
      web: node.locator
    });
    node.children.forEach((child, index) => visit(child, depth + 1, `${uid}/${index}`, uid));
  };

  visit(web.root, host ? host.depth + 1 : 1, 'web', host?.uid);
  return out;
}

function estimateViewport(nodes: UiNode[]): Viewport {
  const root = nodes[0];
  if (root?.bounds && root.bounds.width > 0 && root.bounds.height > 0) {
    return {
      width: Math.max(1, root.bounds.x + root.bounds.width),
      height: Math.max(1, root.bounds.y + root.bounds.height)
    };
  }

  const visible = nodes.filter((n) => n.visible && n.bounds.width > 0 && n.bounds.height > 0);
  const right = Math.max(1, ...visible.map((n) => n.bounds.x + n.bounds.width));
  const bottom = Math.max(1, ...visible.map((n) => n.bounds.y + n.bounds.height));
  return { width: right, height: bottom };
}

function pickInitialUid(nodes: UiNode[]): string | undefined {
  return [...nodes]
    .filter((node) => node.visible && node.enabled && !isRootNode(node))
    .sort((left, right) => scoreInspectableNode(right, { preferActionable: true })
      - scoreInspectableNode(left, { preferActionable: true }))[0]?.uid ?? nodes[0]?.uid;
}

function findUiNodeAtPoint(
  nodes: UiNode[],
  point: { x: number; y: number },
  options: { preferActionable?: boolean } = {}
): UiNode | undefined {
  let best: UiNode | undefined;
  let bestScore = Number.NEGATIVE_INFINITY;

  for (const node of nodes) {
    if (!node.visible || node.bounds.width <= 0 || node.bounds.height <= 0) {
      continue;
    }

    if (!containsPoint(node.bounds, point)) {
      continue;
    }

    const score = scoreInspectableNode(node, options);
    if (!best || score > bestScore) {
      best = node;
      bestScore = score;
      continue;
    }

    const bestArea = best.bounds.width * best.bounds.height;
    const nodeArea = node.bounds.width * node.bounds.height;
    if (score === bestScore && (node.depth > best.depth || (node.depth === best.depth && nodeArea <= bestArea))) {
      best = node;
    }
  }

  return best ? resolveInspectableNode(best, nodes, options) : undefined;
}

function nodeUid(hit: MobileElementSnapshot, nodes: UiNode[]): string | undefined {
  // Try to find by bounds + type match in the flattened tree
  return nodes.find((n) =>
    n.type === hit.type &&
    n.bounds.x === hit.bounds.x &&
    n.bounds.y === hit.bounds.y &&
    n.bounds.width === hit.bounds.width &&
    n.bounds.height === hit.bounds.height
  )?.uid;
}

interface LocalLocatorCandidate {
  selector: ElementSelector;
  code: string;
  baseScore: number;
  crossPlatform: boolean;
  stabilityHint: number;
}

const INSPECTOR_ROLES: readonly MobileRole[] = [
  'button',
  'checkbox',
  'image',
  'img',
  'link',
  'menuitem',
  'radio',
  'slider',
  'switch',
  'tab',
  'text',
  'textbox'
];

function suggestLocatorsForNode(node: UiNode, nodes: UiNode[]): LocatorSuggestion[] {
  if (node.web) {
    // DOM nodes carry the in-page best locator; the native ranking doesn't apply.
    return [webLocatorSuggestion(node.web)];
  }
  const target = resolveInspectableNode(node, nodes);
  const candidates = buildLocalLocatorCandidates(target);
  const suggestions: LocatorSuggestion[] = [];
  const seen = new Set<string>();

  for (const candidate of candidates) {
    const code = normalizeRecordingLocator(candidate.code);
    if (seen.has(code)) {
      continue;
    }

    seen.add(code);
    const matched = nodes.filter((candidateNode) => uiNodeMatchesSelector(candidateNode, candidate.selector));
    const uniqueness = matched.length > 0 ? 1 / matched.length : 0;
    const stability = clampScore(candidate.stabilityHint);
    const readable = code.length <= 88;
    const score = scoreLocatorCandidate(candidate.baseScore, uniqueness, stability, readable);

    suggestions.push({
      code,
      selector: candidate.selector,
      score,
      uniqueness: roundScore(uniqueness),
      stability: roundScore(stability),
      readable,
      crossPlatform: candidate.crossPlatform,
    });
  }

  return suggestions
    .sort((left, right) => {
      if (right.score !== left.score) {
        return right.score - left.score;
      }

      return left.code.length - right.code.length;
    })
    .slice(0, 8);
}

function buildLocalLocatorCandidates(node: UiNode): LocalLocatorCandidate[] {
  const candidates: LocalLocatorCandidate[] = [];
  const id = normalizeLocatorToken(node.id);
  const label = normalizeLocatorToken(node.label);
  const text = normalizeLocatorToken(node.text);
  const value = normalizeLocatorToken(node.value);
  const name = label ?? text ?? value;
  const role = inferUiRole(node, name);

  if (id) {
    candidates.push({
      selector: { strategy: 'id', value: id, exact: true },
      code: `getByTestId('${escapeSingleQuotes(id)}')`,
      baseScore: 0.99,
      crossPlatform: true,
      stabilityHint: scoreStableToken(id, 'id')
    });

    candidates.push({
      selector: { strategy: 'id', value: id, exact: true },
      code: `getById('${escapeSingleQuotes(id)}')`,
      baseScore: 0.96,
      crossPlatform: true,
      stabilityHint: scoreStableToken(id, 'id')
    });
  }

  if (role && name) {
    candidates.push({
      selector: { strategy: 'role', value: role, name, exact: true },
      code: `getByRole('${escapeSingleQuotes(role)}', { name: '${escapeSingleQuotes(name)}' })`,
      baseScore: 0.92,
      crossPlatform: true,
      stabilityHint: scoreStableToken(name, 'text')
    });
  }

  if (label) {
    candidates.push({
      selector: { strategy: 'accessibility', value: label, exact: true },
      code: `getByLabel('${escapeSingleQuotes(label)}')`,
      baseScore: 0.89,
      crossPlatform: true,
      stabilityHint: scoreStableToken(label, 'accessibility')
    });
  }

  if (text) {
    candidates.push({
      selector: { strategy: 'text', value: text, exact: true },
      code: `getByText('${escapeSingleQuotes(text)}')`,
      baseScore: 0.84,
      crossPlatform: true,
      stabilityHint: scoreStableToken(text, 'text')
    });
  }

  const type = normalizeLocatorToken(node.type);
  if (type && candidates.length === 0) {
    candidates.push({
      selector: { strategy: 'type', value: type, exact: true },
      code: `getByType('${escapeSingleQuotes(type)}')`,
      baseScore: 0.45,
      crossPlatform: false,
      stabilityHint: 0.45
    });
  }

  return candidates;
}

function resolveInspectableNode(
  node: UiNode,
  nodes: UiNode[],
  options: { preferActionable?: boolean } = {}
): UiNode {
  // WebView DOM nodes are already their own best target — never re-resolve them to
  // a native ancestor, or selection/action routing would lose the DOM locator.
  if (node.web) {
    return node;
  }
  const targetIsUsable = hasUsableLocator(node) && !isDecorativeNode(node);
  const targetIsActionable = targetIsUsable && isActionableNode(node);

  if (!options.preferActionable && targetIsUsable) {
    return node;
  }

  if (options.preferActionable && targetIsActionable) {
    return node;
  }

  for (const ancestor of ancestorsOf(node, nodes)) {
    if (!hasUsableLocator(ancestor) || isDecorativeNode(ancestor)) {
      continue;
    }

    if (!options.preferActionable || isActionableNode(ancestor) || !targetIsUsable) {
      return ancestor;
    }
  }

  return targetIsUsable ? node : nearestUsableDescendant(node, nodes) ?? node;
}

function ancestorsOf(node: UiNode, nodes: UiNode[]): UiNode[] {
  const ancestors: UiNode[] = [];
  let parentUid = node.parentUid;

  while (parentUid) {
    const parent = nodes.find((candidate) => candidate.uid === parentUid);
    if (!parent) {
      break;
    }

    ancestors.push(parent);
    parentUid = parent.parentUid;
  }

  return ancestors;
}

function nearestUsableDescendant(node: UiNode, nodes: UiNode[]): UiNode | undefined {
  return nodes
    .filter((candidate) => candidate.uid.startsWith(`${node.uid}.`) && hasUsableLocator(candidate))
    .sort((left, right) => left.depth - right.depth)[0];
}

function scoreInspectableNode(node: UiNode, options: { preferActionable?: boolean } = {}): number {
  if (!node.visible || node.bounds.width <= 0 || node.bounds.height <= 0) {
    return Number.NEGATIVE_INFINITY;
  }

  let score = 0;
  // Prefer the WebView DOM node over an overlapping native accessibility node at the
  // same point. Inside a WebView both exist; the DOM node fills/taps reliably (webAct),
  // while the native overlay — especially secure text fields — often fails. This only
  // affects spliced web nodes (WebView regions); native screens are unchanged, and the
  // tree still lets you pick the native node explicitly.
  if (node.web) score += 100;
  if (normalizeLocatorToken(node.id)) score += 80;
  if (normalizeLocatorToken(node.label)) score += 70;
  if (normalizeLocatorToken(node.text)) score += 42;
  if (normalizeLocatorToken(node.value)) score += 28;
  if (node.enabled) score += 12;
  if (isActionableNode(node)) score += options.preferActionable ? 72 : 24;
  if (isFillableNode(node)) score += 24;
  if (isRootNode(node)) score -= 160;
  if (isGenericContainer(node) && !hasUsableLocator(node)) score -= 50;
  if (isDecorativeNode(node)) score -= 90;

  const area = node.bounds.width * node.bounds.height;
  if (area > 0) {
    score -= Math.min(24, Math.log10(area) * 3);
  }

  return score + Math.min(node.depth, 14);
}

function webActionTargetForSelectedNode(
  selected: UiNode,
  nodes: UiNode[],
  action: 'fill' | 'tap'
): UiNode | undefined {
  if (selected.web && webNodeSupportsAction(selected, action)) {
    return selected;
  }

  const selectedArea = selected.bounds.width * selected.bounds.height;
  if (selectedArea <= 0) {
    return undefined;
  }

  const selectedCenter = centerOfBounds(selected.bounds);
  let best: UiNode | undefined;
  let bestScore = Number.NEGATIVE_INFINITY;

  for (const node of nodes) {
    if (!node.web || !node.visible || !node.enabled || !webNodeSupportsAction(node, action)) {
      continue;
    }

    const overlap = intersectionArea(selected.bounds, node.bounds);
    const nodeArea = node.bounds.width * node.bounds.height;
    if (nodeArea <= 0 || overlap <= 0) {
      continue;
    }

    const overlapRatio = overlap / Math.min(selectedArea, nodeArea);
    const centerHit = containsPoint(node.bounds, selectedCenter);
    if (!centerHit && overlapRatio < 0.55) {
      continue;
    }

    const score = overlapRatio * 100
      + (centerHit ? 20 : 0)
      + Math.min(node.depth, 20)
      - Math.log10(nodeArea) * 2;
    if (!best || score > bestScore) {
      best = node;
      bestScore = score;
    }
  }

  return best;
}

function webNodeSupportsAction(node: UiNode, action: 'fill' | 'tap'): boolean {
  if (!node.web) {
    return false;
  }

  if (action === 'fill') {
    return isFillableNode(node);
  }

  return isActionableNode(node);
}

function uiNodeMatchesSelector(node: UiNode, selector: ElementSelector): boolean {
  switch (selector.strategy) {
    case 'accessibility':
      return matchSelectorValue(node.label, selector) || matchSelectorValue(node.id, selector);
    case 'id':
      return matchSelectorValue(node.id, selector);
    case 'role':
      return rolesForNode(node).includes(normalizeRole(selector.value)) && matchAccessibleName(node, selector);
    case 'text':
      return matchSelectorValue(node.text, selector) || matchSelectorValue(node.label, selector);
    case 'type':
      return selector.value.trim().toLowerCase() === 'any' || matchSelectorValue(node.type, selector);
    case 'placeholder':
      // The Inspector's node carries no raw driver attributes, so only the
      // empty-field fallback is available here: a field showing text is
      // showing content, not a placeholder.
      return (node.text === undefined || node.text.length === 0)
        && (matchSelectorValue(node.value, selector) || matchSelectorValue(node.label, selector));
    case 'coordinates':
    case 'xpath':
    case 'native':
      // Native selectors resolve on the agent, not against the Inspector's
      // cached tree snapshot — never considered a match here.
      return false;
  }
}

function matchAccessibleName(node: UiNode, selector: ElementSelector): boolean {
  if (selector.name === undefined) {
    return true;
  }

  return [node.label, node.text, node.value, node.id]
    .some((value) => matchExpected(value, selector.name!, selector.exact));
}

function matchSelectorValue(actual: string | undefined, selector: ElementSelector): boolean {
  return matchExpected(actual, selector.value, selector.exact);
}

function matchExpected(actual: string | undefined, expected: string | RegExp, exact = true): boolean {
  if (!actual) {
    return false;
  }

  if (expected instanceof RegExp) {
    expected.lastIndex = 0;
    const result = expected.test(actual);
    expected.lastIndex = 0;
    return result;
  }

  return exact === false ? actual.includes(expected) : actual === expected;
}

function inferUiRole(node: UiNode, name?: string): MobileRole | undefined {
  return INSPECTOR_ROLES.find((role) => {
    if (!rolesForNode(node).includes(role)) {
      return false;
    }

    return name ? matchAccessibleName(node, { strategy: 'role', value: role, name, exact: true }) : true;
  });
}

function rolesForNode(node: UiNode): MobileRole[] {
  const type = node.type.toLowerCase();
  const roles = new Set<MobileRole>();

  if (type.includes('button')) roles.add('button');
  if (type.includes('checkbox')) roles.add('checkbox');
  if (type.includes('image')) {
    roles.add('image');
    roles.add('img');
  }
  if (type.includes('link')) roles.add('link');
  if (type.includes('menuitem')) roles.add('menuitem');
  if (type.includes('radiobutton') || type.endsWith('.radio') || type.includes('radio')) roles.add('radio');
  if (type.includes('seekbar') || type.includes('slider')) roles.add('slider');
  if (type.includes('switch')) roles.add('switch');
  if (type.includes('tab')) roles.add('tab');
  if (type.includes('edittext') || type.includes('textfield') || type.includes('securetextfield') || type.includes('searchfield') || type.includes('textinput')) roles.add('textbox');
  if (type === 'web:input' || type === 'web:textarea' || type.includes('contenteditable')) roles.add('textbox');
  if (type.includes('textview') || type.includes('statictext') || type.includes('label')) roles.add('text');

  return [...roles];
}

function isActionableNode(node: UiNode): boolean {
  const roles = rolesForNode(node);
  return roles.some((role) => role !== 'text' && role !== 'image' && role !== 'img')
    || node.type.toLowerCase().includes('button');
}

function isFillableNode(node: UiNode): boolean {
  return rolesForNode(node).includes('textbox');
}

function isRootNode(node: UiNode): boolean {
  return node.type.endsWith('.root') || node.type === 'root' || node.uid === '0';
}

function isGenericContainer(node: UiNode): boolean {
  const type = node.type.toLowerCase();
  return type.includes('viewgroup')
    || type.includes('framelayout')
    || type.includes('linearlayout')
    || type.includes('scrollview')
    || type.includes('recyclerview')
    || type.endsWith('.view');
}

function hasUsableLocator(node: UiNode): boolean {
  return Boolean(normalizeLocatorToken(node.id)
    || normalizeLocatorToken(node.label)
    || normalizeLocatorToken(node.text)
    || normalizeLocatorToken(node.value));
}

function isDecorativeNode(node: UiNode): boolean {
  if (normalizeLocatorToken(node.id)
    || normalizeLocatorToken(node.label)
    || normalizeLocatorToken(node.text)
    || normalizeLocatorToken(node.value)) {
    return false;
  }

  return Boolean(
    isDecorativeToken(node.text)
      || isDecorativeToken(node.label)
      || isDecorativeToken(node.value)
  );
}

function titleForNode(node: Pick<UiNode, 'id' | 'label' | 'text' | 'value' | 'type'>): string {
  return normalizeLocatorToken(node.label)
    ?? normalizeLocatorToken(node.text)
    ?? normalizeLocatorToken(node.value)
    ?? shortId(node.id)
    ?? node.type;
}

function shortId(value: string | undefined): string | undefined {
  const id = normalizeLocatorToken(value);
  if (!id) {
    return undefined;
  }

  return id.split('/').pop() ?? id;
}

function normalizeLocatorToken(value: string | undefined): string | undefined {
  const token = value
    ?.replace(/&#x[0-9a-f]+;?/gi, '')
    .replace(/&#\d+;?/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .trim();

  if (!token || isDecorativeToken(token)) {
    return undefined;
  }

  return token;
}

function isDecorativeToken(value: string | undefined): boolean {
  const token = value?.trim();
  if (!token) {
    return false;
  }

  return /^&#(?:x[0-9a-f]+|\d+);?$/i.test(token)
    || (token.length <= 2 && !/[A-Za-z0-9]/.test(token));
}

function scoreLocatorCandidate(baseScore: number, uniqueness: number, stability: number, readable: boolean): number {
  const uniquenessWeight = 0.45 + clampScore(uniqueness) * 0.55;
  const stabilityWeight = 0.6 + clampScore(stability) * 0.4;
  const readabilityWeight = readable ? 1 : 0.92;
  return roundScore(clampScore(baseScore * uniquenessWeight * stabilityWeight * readabilityWeight));
}

function scoreStableToken(value: string, strategy: ElementSelector['strategy']): number {
  let score = 1;

  if (value.length > 72) score -= 0.1;
  if (/\b(tmp|temp|debug|sample|placeholder)\b/i.test(value)) score -= 0.25;
  if (/\d{3,}/.test(value)) score -= strategy === 'id' ? 0.08 : 0.2;
  if (/[a-f0-9]{8,}/i.test(value)) score -= 0.2;
  if (strategy === 'text' && value.length <= 2) score -= 0.2;
  if (strategy === 'type') score = Math.min(score, 0.45);

  return clampScore(score);
}

function normalizeRole(role: string): MobileRole {
  return (role === 'img' ? 'img' : role.trim().toLowerCase()) as MobileRole;
}

function normalizeRecordingLocator(locator: string): string {
  return locator.trim().replace(/^device\./, '');
}

/** Coerce the composer's free-text value into a safe non-negative integer for toHaveCount. */
function normalizeCountValue(value: string | undefined): number {
  const parsed = Number.parseInt((value ?? '').trim(), 10);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : 1;
}

function escapeSingleQuotes(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll("'", "\\'");
}

function clampScore(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }

  return Math.max(0, Math.min(1, value));
}

function roundScore(value: number): number {
  return Math.round(value * 100) / 100;
}

function containsPoint(bounds: Bounds, point: { x: number; y: number }): boolean {
  return point.x >= bounds.x
    && point.y >= bounds.y
    && point.x <= bounds.x + bounds.width
    && point.y <= bounds.y + bounds.height;
}

function centerOfBounds(bounds: Bounds): Coordinates {
  return {
    x: Math.round(bounds.x + bounds.width / 2),
    y: Math.round(bounds.y + bounds.height / 2)
  };
}

function intersectionArea(a: Bounds, b: Bounds): number {
  const left = Math.max(a.x, b.x);
  const top = Math.max(a.y, b.y);
  const right = Math.min(a.x + a.width, b.x + b.width);
  const bottom = Math.min(a.y + a.height, b.y + b.height);
  return Math.max(0, right - left) * Math.max(0, bottom - top);
}

async function readAsturLogoDataUri(): Promise<string | undefined> {
  const candidates = [
    fileURLToPath(new URL('../assets/brand/astur-logo-dark.png', import.meta.url)),
    fileURLToPath(new URL('../assets/brand/astur-logo-light.png', import.meta.url)),
    resolve(process.cwd(), 'packages/cli/assets/brand/astur-logo-dark.png'),
    resolve(process.cwd(), 'packages/cli/assets/brand/astur-logo-light.png'),
  ];

  for (const p of candidates) {
    try {
      await access(p, constants.F_OK);
      const buf = await readFile(p);
      return `data:image/png;base64,${buf.toString('base64')}`;
    } catch {
      // try next
    }
  }
  return undefined;
}


function generateTestCode(steps: RecordingStep[], lang: 'typescript' | 'javascript'): string {
  if (!steps.length) {
    return '// No steps recorded yet';
  }

  const importLine = lang === 'typescript'
    ? `import { test, expect } from '@astur-mobile/test';`
    : `const { test, expect } = require('@astur-mobile/test');`;

  // Web steps run through a WebView DOM context — emit the handle once.
  const setup = steps.some((s) => s.web) ? ['  const web = await device.webContext();'] : [];
  const lines = setup.concat(steps.map((s) => generateRecordedStepCode(s)));

  return `${importLine}\n\ntest('recorded flow', async ({ device }) => {\n${lines.join('\n')}\n});\n`;
}

function generateRecordedStepCode(step: RecordingStep): string {
  const locator = normalizeRecordingLocator(step.locator);

  if (step.web && locator) {
    // WebView DOM action via the `web` context handle.
    return step.action === 'fill'
      ? `  await web.${locator}.fill(${JSON.stringify(step.value ?? '')});`
      : `  await web.${locator}.tap();`;
  }

  if (step.action === 'swipe' && step.gesture) {
    return `  await device.swipe(${JSON.stringify(step.gesture)});`;
  }

  if (step.action === 'drag' && step.gesture) {
    if (locator) {
      return `  await device.${locator}.dragTo({ x: ${step.gesture.end.x}, y: ${step.gesture.end.y} });`;
    }
    return `  await device.drag(${JSON.stringify(step.gesture)});`;
  }

  if (step.action === 'tapPoint' && step.point) {
    return `  await device.tap(${JSON.stringify(step.point)});`;
  }

  if (!locator) {
    // Never emit broken `device..tap()` / `device..fill()` — fall back to a
    // coordinate tap when we have a point, otherwise leave a clear marker to
    // re-record. Applies to every locator-addressed action, including fill and
    // expect steps.
    return step.point
      ? `  await device.tap(${JSON.stringify(step.point)});`
      : `  // TODO: ${step.action} target had no stable locator — re-record this step in Inspect mode`;
  }

  if (step.action === 'fill') {
    return `  await device.${locator}.fill(${JSON.stringify(step.value ?? '')});`;
  }

  if (step.action === 'expect') {
    const actual = `device.${locator}`;
    switch (step.assertion ?? 'visible') {
      case 'text':
        return `  await expect(${actual}).toHaveText(${JSON.stringify(step.value ?? '')});`;
      case 'containsText':
        return `  await expect(${actual}).toContainText(${JSON.stringify(step.value ?? '')});`;
      case 'value':
        return `  await expect(${actual}).toHaveValue(${JSON.stringify(step.value ?? '')});`;
      case 'label':
        return `  await expect(${actual}).toHaveLabel(${JSON.stringify(step.value ?? '')});`;
      case 'type':
        return `  await expect(${actual}).toHaveType(${JSON.stringify(step.value ?? '')});`;
      case 'enabled':
        return `  await expect(${actual}).toBeEnabled();`;
      case 'disabled':
        return `  await expect(${actual}).toBeDisabled();`;
      case 'selected':
        return `  await expect(${actual}).toBeSelected();`;
      case 'focused':
        return `  await expect(${actual}).toBeFocused();`;
      case 'count':
        return `  await expect(${actual}).toHaveCount(${normalizeCountValue(step.value)});`;
      case 'visible':
      default:
        return `  await expect(${actual}).toBeVisible();`;
    }
  }

  return `  await device.${locator}.tap();`;
}


function formatActionError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}


function inspectorAppActionLabel(action: InspectorAppActionKind): string {
  switch (action) {
    case 'launch':
      return 'Launch app';
    case 'clearData':
      return 'Clear app data';
    case 'clearCache':
      return 'Clear app cache';
    case 'grantPermission':
      return 'Grant permission';
    case 'revokePermission':
      return 'Revoke permission';
  }
}

export const __testing = {
  buildInspectorHtml,
  generateTestCode,
  generateRecordedStepCode,
  getInspectorDeviceActionDefinitions,
  inspectorDeviceActionLabel,
  findUiNodeAtPoint,
  normalizeRecordingLocator,
  suggestLocatorsForNode,
};
