#!/usr/bin/env node
/*
 * Scramjet Gateway: the same file is the browser service worker and the
 * Node server, or a browser-only JavaScript Wisp API when included as a script.
 * Run `node server.js` with Node 18 or newer. Only index.html
 * and server.js are needed. GitHub Pages can host the browser UI, but not
 * the independent Node content API.
 *
 * GET /api/fetch?url=https%3A%2F%2Fexample.com   -> JSON content
 * Add &raw=1 for downloaded bytes. This is a direct HTTP fetch, not
 * Scramjet's browser-side rewrite/rendering pipeline. It needs no open tab.
 *
 * Optional own Wisp: npm install --no-save --no-package-lock
 * @mercuryworkshop/wisp-js@0.5.4, then ENABLE_WISP=1 node server.js.
 * Wisp is a general TCP relay; do NOT expose it publicly without access
 * control and network-level restrictions. Public relays can be used instead.
 */
"use strict";

if (typeof window !== "undefined" && typeof document !== "undefined") {
  // Browser-only API: can be loaded by any HTML page; no gateway tab, Node
  // process, service worker, or account is required. Network work occurs in
  // the calling page using a third-party Wisp relay.
  (function () {
    // Capture the script's own origin while it executes, not the calling page's.
    const libraryScript = document.currentScript?.src || '';
    const TRANSPORT_URL = 'https://cdn.jsdelivr.net/npm/@mercuryworkshop/libcurl-transport@2.0.6/dist/index.js';
    const RELAYS = ['wss://wisp.freewisp.org/', 'wss://wisp.webmc.fun/', 'wss://wisp.terbiumon.top/wisp/', 'wss://anura.pro/'];
    let loader;
    const transports = new Map();
    function loadTransport() {
      if (globalThis.LibcurlTransport && globalThis.LibcurlTransport.LibcurlClient) return Promise.resolve();
      if (!loader) loader = new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.src = TRANSPORT_URL;
        script.onload = () => globalThis.LibcurlTransport?.LibcurlClient ? resolve() : reject(new Error('Invalid libcurl transport bundle'));
        script.onerror = () => reject(new Error('Could not load Wisp transport from CDN'));
        document.head.appendChild(script);
      }).catch(error => { loader = null; throw error; });
      return loader;
    }
    async function transportFor(relay) {
      if (!transports.has(relay)) {
        const ready = (async () => {
          await loadTransport();
          const transport = new globalThis.LibcurlTransport.LibcurlClient({ wisp: relay });
          // The embedded WASM can become ready shortly after script load.
          for (let i = 0; ; i++) {
            try { await transport.init(); break; }
            catch (err) { if (i >= 50) throw err; await new Promise(r => setTimeout(r, 100)); }
          }
          return transport;
        })().catch(error => { transports.delete(relay); throw error; });
        transports.set(relay, ready);
      }
      return transports.get(relay);
    }
    function targetUrl(input) {
      const url = new URL(String(input));
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new TypeError('Only absolute HTTP(S) URLs without credentials are supported');
      return url;
    }
    function relayUrl(input) {
      const url = new URL(String(input));
      if (!['ws:', 'wss:'].includes(url.protocol) || url.username || url.password || url.hash) throw new TypeError('Relay must be a ws:// or wss:// URL without credentials or a fragment');
      if (location.protocol === 'https:' && url.protocol !== 'wss:') throw new TypeError('HTTPS pages require a wss:// relay');
      return url.href;
    }
    async function hop(target, method, headers, relays, signal, timeout) {
      let lastError;
      for (const relay of relays) {
        if (signal?.aborted) throw new DOMException('Request aborted', 'AbortError');
        const ctrl = new AbortController();
        const aborted = () => ctrl.abort();
        signal?.addEventListener('abort', aborted, {once: true});
        let timer;
        try {
          const request = (async () => {
            const transport = await transportFor(relay);
            if (ctrl.signal.aborted) throw new DOMException('Request aborted', 'AbortError');
            return transport.request(target, method, null, headers, ctrl.signal);
          })();
          const deadline = new Promise((_, reject) => {
            timer = setTimeout(() => { ctrl.abort(); reject(new Error('Wisp request timed out')); }, timeout);
            ctrl.signal.addEventListener('abort', () => reject(new DOMException('Request aborted or timed out', 'AbortError')), {once:true});
          });
          const result = await Promise.race([request, deadline]);
          if (!(result.status >= 200 && result.status <= 599)) throw new Error('Invalid response from Wisp transport');
          return {result, relay};
        } catch (error) {
          if (signal?.aborted) throw new DOMException('Request aborted', 'AbortError');
          lastError = error;
          transports.delete(relay); // A later attempt may create a fresh transport.
        } finally {
          clearTimeout(timer);
          signal?.removeEventListener('abort', aborted);
        }
      }
      throw new Error('All selected Wisp relays failed: ' + (lastError?.message || 'unknown error'));
    }
    async function fetchViaWisp(input, options = {}) {
      const method = String(options.method || 'GET').toUpperCase();
      if (!['GET', 'HEAD'].includes(method)) throw new TypeError('The browser API currently supports GET and HEAD only');
      if (options.body != null) throw new TypeError('GET and HEAD requests cannot contain a body');
      const timeout = options.timeout == null ? 25000 : Number(options.timeout);
      if (!Number.isFinite(timeout) || timeout < 100 || timeout > 120000) throw new TypeError('timeout must be between 100 and 120000 milliseconds');
      const relays = options.wisp ? [relayUrl(options.wisp)] : RELAYS;
      let headers = Array.from(new Headers(options.headers || {}));
      let target = targetUrl(input);
      for (let redirects = 0; ; redirects++) {
        const {result, relay} = await hop(target, method, headers, relays, options.signal, timeout);
        const responseHeaders = new Headers(result.headers);
        const locationHeader = responseHeaders.get('location');
        if ([301, 302, 303, 307, 308].includes(result.status) && locationHeader) {
          if (redirects >= 5) throw new Error('Too many redirects');
          // Discard the current stream before following the next hop.
          if (result.body && typeof result.body.cancel === 'function') await result.body.cancel().catch(() => {});
          const next = targetUrl(new URL(locationHeader, target).href);
          // Never send caller-supplied credentials to a different origin.
          if (next.origin !== target.origin) headers = headers.filter(([name]) => !['authorization', 'cookie', 'proxy-authorization'].includes(name.toLowerCase()));
          target = next;
          continue;
        }
        const noBody = method === 'HEAD' || [204, 205, 304].includes(result.status);
        const response = new Response(noBody ? null : result.body, {status: result.status, statusText: result.statusText || '', headers: responseHeaders});
        Object.defineProperties(response, {
          url: {value: target.href, enumerable: true},
          wisp: {value: relay, enumerable: true}
        });
        return response;
      }
    }
    // Live mode embeds the gateway, which runs the controller and its own
    // service worker on its origin. The caller needs only this one script.
    function createBrowser(container, options = {}) {
      if (!container || typeof container.appendChild !== 'function') throw new TypeError('Pass a container element');
      if (!libraryScript && !options.gateway) throw new Error('Cannot locate the gateway; load server.js with a script tag or set options.gateway');
      const gateway = new URL(options.gateway || '.', libraryScript || location.href);
      if (!['http:', 'https:'].includes(gateway.protocol)) throw new TypeError('Gateway must use HTTP or HTTPS');
      gateway.search = ''; gateway.hash = '';
      if (!gateway.pathname.endsWith('/')) gateway.pathname += '/';
      gateway.searchParams.set('embed', '1');
      if (options.wisp) gateway.searchParams.set('wisp', relayUrl(options.wisp));
      const frame = document.createElement('iframe');
      frame.title = options.title || 'Live Scramjet browser';
      frame.style.cssText = 'display:block;width:100%;height:100%;border:0';
      frame.setAttribute('allow', 'fullscreen; autoplay; encrypted-media; picture-in-picture; clipboard-read; clipboard-write; web-share');
      frame.setAttribute('allowfullscreen', '');
      let resolveReady, rejectReady, settled = false, destroyed = false;
      const ready = new Promise((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
      // Mark the promise handled even if the caller waits before attaching a catch.
      ready.catch(() => {});
      const readyTimeout = options.readyTimeout == null ? 60000 : Number(options.readyTimeout);
      if (!Number.isFinite(readyTimeout) || readyTimeout < 3000 || readyTimeout > 120000) throw new TypeError('readyTimeout must be between 3000 and 120000 milliseconds');
      const timer = setTimeout(() => fail(new Error('Live browser did not start. Check gateway hosting, browser privacy settings, and Wisp availability.')), readyTimeout);
      function fail(error) {
        if (settled) return;
        settled = true; clearTimeout(timer); rejectReady(error);
      }
      function onMessage(event) {
        if (destroyed || event.origin !== gateway.origin || event.source !== frame.contentWindow || !event.data) return;
        if (event.data.type === 'scramjet-live-ready' && !settled) {
          settled = true; clearTimeout(timer); resolveReady();
        } else if (event.data.type === 'scramjet-live-error') {
          const error = new Error(String(event.data.message || 'Live browser failed'));
          if (!settled) fail(error);
          if (typeof options.onError === 'function') options.onError(error);
        }
      }
      window.addEventListener('message', onMessage);
      frame.src = gateway.href;
      container.appendChild(frame);
      const api = {
        element: frame,
        ready,
        async go(input) {
          const url = targetUrl(input).href;
          await ready;
          if (destroyed) throw new Error('Live browser has been destroyed');
          frame.contentWindow.postMessage({type: 'scramjet-live-navigate', url}, gateway.origin);
        },
        destroy() {
          if (destroyed) return;
          destroyed = true; window.removeEventListener('message', onMessage);
          fail(new Error('Live browser was destroyed'));
          frame.remove();
        }
      };
      if (options.url) api.go(options.url).catch(error => {
        if (typeof options.onError === 'function') options.onError(error);
      });
      return api;
    }
    globalThis.ScramjetAPI = Object.freeze({fetch: fetchViaWisp, createBrowser, relays: Object.freeze([...RELAYS])});
  })();
} else if (typeof importScripts === "function" && typeof self !== "undefined" && !("window" in self)) {
  const CORE = "https://cdn.jsdelivr.net/npm/@mercuryworkshop/scramjet@2.1.0/dist/scramjet.js";
  importScripts("https://cdn.jsdelivr.net/npm/@mercuryworkshop/scramjet-controller@0.1.0/dist/controller.sw.js");
  const base = new URL(self.registration.scope).pathname;
  let runtime;
  self.addEventListener("fetch", event => {
    const url = new URL(event.request.url);
    if (url.origin === self.location.origin && url.pathname === base + "sj-runtime.js") {
      event.respondWith((runtime ||= fetch(CORE).then(res => {
        if (!res.ok) throw new Error("Scramjet runtime: HTTP " + res.status);
        return res.text();
      }).catch(err => { runtime = null; throw err; })).then(code => new Response(code, {
        headers: { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "no-cache" }
      })).catch(() => new Response("Unable to load Scramjet runtime", {status: 502})));
    } else if ($scramjetController.shouldRoute(event)) {
      event.respondWith($scramjetController.route(event));
    } else if (url.origin === self.location.origin && url.pathname.startsWith(base + "scramjet/") && event.request.mode === "navigate") {
      event.respondWith(new Response("This Scramjet session is no longer active. Open the gateway using ?u=<encoded URL> to start a new session.", {status: 410, headers: {"Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store"}}));
    }
  });
} else {
  const http = require("node:http");
  const https = require("node:https");
  const dns = require("node:dns").promises;
  const net = require("node:net");
  const fs = require("node:fs");
  const path = require("node:path");
  const PORT = Number(process.env.PORT || 8080);
  const MAX = 5 * 1024 * 1024;
  const TIMEOUT = 20000;
  const hits = new Map();

  // Only globally routable IPv4 is allowed. Pin the validated DNS result to
  // the actual socket, and recheck every redirect to prevent DNS rebinding
  // and redirect-based access to internal services. IPv6 is intentionally
  // disabled until it can be validated equivalently.
  function publicIPv4(ip) {
    if (net.isIP(ip) !== 4) return false;
    const n = ip.split('.').map(Number);
    const [a,b,c] = n;
    return !(a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
      (a === 192 && b === 0 && (c === 0 || c === 2)) ||
      (a === 192 && b === 88 && c === 99) ||
      (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
      (a === 203 && b === 0 && c === 113));
  }
  function parseTarget(raw) {
    if (!raw) throw new Error("Missing ?url= parameter");
    if (raw.length > 8192) throw new Error("URL is too long");
    const u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : "https://" + raw);
    if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password) throw new Error("Only HTTP(S) URLs without credentials are allowed");
    if (u.port && !['80', '443'].includes(u.port)) throw new Error("Only ports 80 and 443 are allowed");
    return u;
  }
  async function getPublicAddress(hostname) {
    const name = hostname.replace(/^\[|\]$/g, '');
    if (net.isIP(name)) {
      if (!publicIPv4(name)) throw new Error("Target address is not public IPv4");
      return name;
    }
    const addresses = await dns.lookup(name, { all: true, family: 4 });
    const valid = addresses.find(a => publicIPv4(a.address));
    if (!valid) throw new Error("No public IPv4 address found for target");
    return valid.address;
  }
  async function fetchHop(url, signal) {
    const ip = await getPublicAddress(url.hostname);
    if (signal.aborted) throw new Error("Fetch timed out");
    return new Promise((resolve, reject) => {
      const client = url.protocol === 'https:' ? https : http;
      const req = client.request(url, {
        method: 'GET', signal, family: 4, autoSelectFamily: false,
        headers: {'user-agent': 'Scramjet-Gateway-Content-API/1.0', 'accept': '*/*', 'accept-encoding': 'identity'},
        lookup: (_host, _opts, callback) => callback(null, ip, 4),
      }, response => {
        if ([301, 302, 303, 307, 308].includes(response.statusCode) && response.headers.location) {
          response.resume();
          return resolve({redirect: response.headers.location});
        }
        const chunks = []; let size = 0;
        response.on('data', chunk => {
          size += chunk.length;
          if (size > MAX) { response.destroy(); reject(new Error('Response exceeds 5 MiB limit')); }
          else chunks.push(chunk);
        });
        response.on('end', () => resolve({status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks)}));
        response.on('error', reject);
        response.on('aborted', () => reject(new Error('Upstream response was interrupted')));
      });
      req.on('error', reject);
      req.end();
    });
  }
  async function getContent(target) {
    let url = target;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT);
    try {
      for (let i = 0; i <= 5; i++) {
        const result = await fetchHop(url, controller.signal);
        if (!result.redirect) return {...result, url: url.href};
        if (i === 5) throw new Error('Too many redirects');
        url = parseTarget(new URL(result.redirect, url).href);
      }
    } finally { clearTimeout(timer); }
  }
  function json(res, status, obj) {
    res.writeHead(status, {'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store'});
    res.end(JSON.stringify(obj));
  }
  function limited(ip) {
    const now = Date.now();
    for (const [key, value] of hits) if (now - value.time >= 60000) hits.delete(key);
    let h = hits.get(ip);
    if (!h) { h = {time: now, count: 0}; hits.set(ip, h); }
    return ++h.count > 60;
  }
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname.startsWith('/api')) {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
      if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
      if (req.method !== 'GET') return json(res, 405, {error: 'GET only'});
      if (limited(req.socket.remoteAddress || 'unknown')) return json(res, 429, {error: 'Rate limit exceeded (60 requests per minute)'});
      if (url.pathname === '/api' || url.pathname === '/api/') return json(res, 200, {
        name: 'scramjet-gateway API', health: '/api/health', fetch: '/api/fetch?url=https%3A%2F%2Fexample.com',
        note: 'Independent direct HTTP content fetch; not Scramjet-rendered. Use &raw=1 for bytes. Browser proxy: /?u=<encoded URL>.'
      });
      if (url.pathname === '/api/health') return json(res, 200, {ok: true, service: 'scramjet-gateway', uptime_s: Math.round(process.uptime())});
      if (url.pathname === '/api/encode') {
        try { const target = parseTarget(url.searchParams.get('url') || ''); return json(res, 200, {url: target.href, open_path: '/?u=' + encodeURIComponent(target.href), note: 'This starts a browser session; Scramjet v2 paths are session-specific.'}); }
        catch (e) { return json(res, 400, {error: e.message}); }
      }
      if (url.pathname !== '/api/fetch') return json(res, 404, {error: 'Unknown endpoint'});
      let target;
      try { target = parseTarget(url.searchParams.get('url') || ''); }
      catch (e) { return json(res, 400, {error: e.message}); }
      try {
        const result = await getContent(target);
        const ct = result.headers['content-type'] || 'application/octet-stream';
        if (url.searchParams.get('raw') === '1') {
          // Download rather than executing arbitrary HTML on the gateway origin.
          res.writeHead(result.status, {'Content-Type': 'application/octet-stream', 'Content-Disposition': 'attachment', 'X-Content-Type-Options': 'nosniff', 'X-Upstream-Content-Type': ct, 'Cache-Control': 'no-store'});
          return res.end(result.body);
        }
        const text = /^(text\/|application\/(json|[^;]+\+json|xml|[^;]+\+xml|javascript|xhtml)|image\/svg)/i.test(ct);
        return json(res, 200, {ok: result.status >= 200 && result.status < 400, status: result.status, url: result.url, contentType: ct, via: 'direct', bytes: result.body.length, truncated: false, encoding: text ? 'utf8' : 'base64', body: result.body.toString(text ? 'utf8' : 'base64')});
      } catch (e) { return json(res, 502, {error: 'Fetch failed', detail: e.message}); }
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, {error: 'GET only'});
    const file = url.pathname === '/' || url.pathname === '/index.html' ? 'index.html' : url.pathname === '/server.js' ? 'server.js' : null;
    if (!file) return json(res, 404, {error: 'Not found'});
    fs.readFile(path.join(__dirname, file), (err, data) => {
      if (err) return json(res, 500, {error: 'Unable to read file'});
      res.writeHead(200, {'Content-Type': file.endsWith('.js') ? 'text/javascript; charset=utf-8' : 'text/html; charset=utf-8', 'Cache-Control': 'no-cache'});
      res.end(req.method === 'HEAD' ? undefined : data);
    });
  });
  if (process.env.ENABLE_WISP === '1') {
    let wisp;
    try { wisp = require('@mercuryworkshop/wisp-js/server').server; }
    catch { console.error('Wisp enabled but unavailable. Install @mercuryworkshop/wisp-js@0.5.4 without saving a package file.'); process.exit(1); }
    console.warn('WARNING: Wisp is a TCP relay. Restrict access and outbound traffic before exposing it.');
    server.on('upgrade', (req, socket, head) => {
      if (req.url && req.url.split('?')[0] === '/wisp/') wisp.routeRequest(req, socket, head);
      else socket.destroy();
    });
  }
  server.listen(PORT, '0.0.0.0', () => console.log(`Gateway and independent content API listening on port ${PORT}`));
}
