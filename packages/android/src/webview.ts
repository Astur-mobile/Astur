// Finding WebView and Chrome DevTools sockets on the device.
import { get as httpGet, request as httpRequest } from 'node:http';
import { resolve } from 'node:path';
import type { MobileContextInfo, WebViewSelector } from '@astur-mobile/protocol';
import { AsturError } from '@astur-mobile/core';

export interface DevtoolsTarget {
  id?: string;
  title?: string;
  type?: string;
  url?: string;
  webSocketDebuggerUrl?: string;
}

export function webViewContextFromTarget(socket: string, target: DevtoolsTarget): MobileContextInfo {
  return {
    id: target.id ? `${socket}:${target.id}` : socket,
    type: 'webview',
    title: target.title,
    url: target.url,
    socket,
    pageId: target.id
  };
}

/** True for the browser's own debugging socket, as opposed to an app WebView's. */
export function isBrowserSocket(socket: string): boolean {
  return socket.startsWith('chrome_devtools_remote');
}

/**
 * Puts the sockets the caller actually wants first.
 *
 * Both kinds can be present at once — a suite that drives an app WebView while
 * Chrome happens to be open — and they sort alphabetically, which silently puts
 * the browser first. Neither is filtered out, because a device may name its
 * WebView socket in a way this cannot predict; only the order changes.
 */
export function orderSocketsForTarget(sockets: string[], target: 'webview' | 'browser'): string[] {
  const wanted = (socket: string) => isBrowserSocket(socket) === (target === 'browser');
  return [...sockets].sort((left, right) => Number(wanted(right)) - Number(wanted(left)));
}

export function matchesWebViewSelector(context: MobileContextInfo, selector: WebViewSelector): boolean {
  if (selector.id && selector.id !== context.id && selector.id !== context.socket && selector.id !== context.pageId) {
    return false;
  }

  if (selector.packageName && selector.packageName !== context.packageName) {
    return false;
  }

  if (selector.title && !matchesText(context.title, selector.title)) {
    return false;
  }

  if (selector.url && !matchesText(context.url, selector.url)) {
    return false;
  }

  return true;
}

function matchesText(actual: string | undefined, expected: string | RegExp): boolean {
  if (!actual) {
    return false;
  }

  return expected instanceof RegExp ? expected.test(actual) : actual.includes(expected);
}

/** Minimal HTTP call against Chrome's DevTools endpoint. */
export function devtoolsRequest(url: string, method: 'GET' | 'PUT'): Promise<string> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(url, { method }, (response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        if (response.statusCode && response.statusCode >= 200 && response.statusCode < 300) {
          resolve(body);
          return;
        }
        reject(new AsturError('BROWSER_DEVTOOLS_REQUEST_FAILED', `${method} ${url} responded ${response.statusCode}.`, { body }));
      });
    });

    request.on('error', reject);
    request.setTimeout(5_000, () => request.destroy(new Error(`${method} ${url} timed out.`)));
    request.end();
  });
}

export function readDevtoolsTargets(cdpUrl: string): Promise<DevtoolsTarget[]> {
  return new Promise((resolve, reject) => {
    const request = httpGet(`${cdpUrl}/json/list`, (response) => {
      const chunks: Buffer[] = [];

      response.on('data', (chunk: Buffer) => {
        chunks.push(chunk);
      });
      response.on('end', () => {
        try {
          const body = Buffer.concat(chunks).toString('utf8');
          const parsed = JSON.parse(body) as DevtoolsTarget[];
          resolve(parsed.filter((target) => !target.type || target.type === 'page' || target.type === 'webview'));
        } catch (error) {
          reject(error);
        }
      });
    });

    request.on('error', reject);
    request.setTimeout(3_000, () => {
      request.destroy(new Error(`Timed out reading ${cdpUrl}/json/list`));
    });
  });
}
