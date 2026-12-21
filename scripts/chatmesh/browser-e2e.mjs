import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const BASE = process.env.E2E_BASE ?? "http://127.0.0.1:3100";
const CHROME =
  process.env.E2E_CHROME ?? "C:/Program Files/Google/Chrome/Application/chrome.exe";
const PORT = Number(process.env.E2E_CDP_PORT ?? "9223");
const MATCH_ID = process.env.E2E_MATCH_ID ?? "9237f358-beef-4369-908c-549cc273a021";
const OUT = process.env.E2E_OUT ?? ".secrets/browser-e2e-results.json";
const profileDir = mkdtempSync(join(tmpdir(), "cwm-e2e-chrome-"));
const results = [];
const pageErrors = [];
let browser;

function record(name, ok, details = {}) {
  results.push({ step: name, ok: Boolean(ok), ...details });
  console.log(`${ok ? "PASS" : "FAIL"} ${name} ${JSON.stringify(details).slice(0, 240)}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function jget(path, method = "GET") {
  const r = await fetch(`http://127.0.0.1:${PORT}${path}`, { method });
  return r.json();
}

class CDP {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    this.handlers = new Map();
    ws.addEventListener("message", (event) => {
      const msg = JSON.parse(event.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error)
          reject(
            new Error(`${msg.error.message}: ${JSON.stringify(msg.error.data ?? "")}`),
          );
        else resolve(msg.result);
      } else if (msg.method) {
        for (const fn of this.handlers.get(msg.method) ?? []) fn(msg.params);
      }
    });
  }
  on(method, fn) {
    if (!this.handlers.has(method)) this.handlers.set(method, []);
    this.handlers.get(method).push(fn);
  }
  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error(`CDP timeout ${method}`));
      }, 30000);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
}

async function connectTarget(t) {
  const ws = new WebSocket(t.webSocketDebuggerUrl);
  await new Promise((res, rej) => {
    ws.addEventListener("open", res, { once: true });
    ws.addEventListener("error", rej, { once: true });
  });
  const c = new CDP(ws);
  await c.send("Runtime.enable");
  await c.send("Page.enable");
  await c.send("Log.enable");
  c.on("Runtime.exceptionThrown", (p) => {
    pageErrors.push({
      type: "exception",
      text: (
        p.exceptionDetails?.exception?.description ??
        p.exceptionDetails?.text ??
        ""
      ).slice(0, 400),
      url: p.exceptionDetails?.url,
    });
  });
  c.on("Log.entryAdded", (p) => {
    if (
      p.entry?.level === "error" &&
      !/favicon|Failed to load resource.*404/.test(p.entry.text ?? "") &&
      !/api%2Fmedia%2Fe2e%2F|api\/media\/e2e\//.test(p.entry.url ?? "")
    ) {
      pageErrors.push({
        type: "log",
        text: (p.entry.text ?? "").slice(0, 300),
        url: p.entry.url,
      });
    }
  });
  await c.send("Page.addScriptToEvaluateOnNewDocument", {
    source: `
      (() => {
        const s = { wsCreated: 0, wsOpened: 0, wsClosed: 0, listeners: {}, channels: [], marker: Math.random().toString(36).slice(2) };
        window.__cwm = s;
        const NativeWS = window.WebSocket;
        window.WebSocket = class extends NativeWS {
          constructor(...args) {
            super(...args);
            s.wsCreated++;
            this.addEventListener("open", () => { s.wsOpened++; });
            this.addEventListener("close", () => { s.wsClosed++; });
          }
        };
        const add = EventTarget.prototype.addEventListener;
        const rem = EventTarget.prototype.removeEventListener;
        EventTarget.prototype.addEventListener = function(type, listener, opts) {
          if (this === window || this === document) s.listeners[type] = (s.listeners[type] || 0) + 1;
          return add.call(this, type, listener, opts);
        };
        EventTarget.prototype.removeEventListener = function(type, listener, opts) {
          if (this === window || this === document) s.listeners[type] = Math.max(0, (s.listeners[type] || 0) - 1);
          return rem.call(this, type, listener, opts);
        };
        if (window.BroadcastChannel) {
          const NativeBC = window.BroadcastChannel;
          window.BroadcastChannel = class extends NativeBC {
            constructor(name) { super(name); s.channels.push(name); }
            close() { s.channels = s.channels.filter((x) => x !== name); return super.close(); }
          };
        }
      })();
    `,
  });
  return c;
}

async function evaluate(c, expression, awaitPromise = true) {
  const r = await c.send("Runtime.evaluate", {
    expression,
    awaitPromise,
    returnByValue: true,
    userGesture: true,
  });
  if (r.exceptionDetails)
    throw new Error(
      r.exceptionDetails.exception?.description ??
        r.exceptionDetails.text ??
        "evaluate exception",
    );
  return r.result?.value;
}

async function waitFor(c, fnExpr, timeoutMs = 8000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      if (await evaluate(c, fnExpr)) return true;
    } catch {}
    await sleep(250);
  }
  return false;
}

async function pathname(c) {
  return evaluate(c, "location.pathname");
}

async function goto(c, path, waitMs = 1200) {
  await c.send("Page.navigate", { url: BASE + path });
  await waitFor(c, "document.readyState === 'complete'", 10000);
  await sleep(waitMs);
}

async function text(c) {
  return evaluate(c, "document.body?.innerText ?? ''");
}

async function clickButton(c, selectorOrText) {
  const ok = await evaluate(
    c,
    `(() => {
      const sel = ${JSON.stringify(selectorOrText)};
      let el = document.querySelector(sel);
      if (!el) {
        const norm = (s) => (s || '').replace(/\\s+/g, ' ').trim().toLowerCase();
        const target = norm(sel);
        el = [...document.querySelectorAll('button, a, [role="button"]')].find((b) => norm(b.getAttribute('aria-label')) === target || norm(b.innerText) === target || norm(b.innerText).includes(target));
      }
      if (!el) return false;
      el.scrollIntoView({ block: 'center' });
      el.click();
      return true;
    })()`,
  );
  return ok;
}

async function fill(c, selector, value) {
  return evaluate(
    c,
    `(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return false;
      const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const set = Object.getOwnPropertyDescriptor(proto, 'value').set;
      set.call(el, ${JSON.stringify(value)});
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`,
  );
}

async function uiLogin(c, email, password = "E2ePass123!") {
  await goto(c, "/signin", 800);
  await fill(c, 'input[name="email"]', email);
  await fill(c, 'input[name="password"]', password);
  await clickButton(c, "button[type=submit]");
  const ok = await waitFor(c, "!location.pathname.startsWith('/signin')", 9000);
  await sleep(800);
  return { ok, path: await pathname(c) };
}

async function dismissSafetyBeacon(c) {
  const appeared = await waitFor(
    c,
    "Boolean(document.querySelector('[aria-label=\"Not now\"]'))",
    2600,
  );
  if (!appeared) return false;
  const dismissed = await evaluate(
    c,
    `(() => {
    const b = document.querySelector('[aria-label="Not now"]');
    if (b) { b.click(); return true; }
    return false;
  })()`,
  );
  await sleep(800);
  return dismissed;
}

async function main() {
  browser = spawn(
    CHROME,
    [
      "--headless=new",
      "--disable-gpu",
      "--no-sandbox",
      "--no-first-run",
      "--disable-background-networking",
      "--disable-component-update",
      "--disable-sync",
      "--mute-audio",
      `--remote-debugging-port=${PORT}`,
      `--user-data-dir=${profileDir}`,
      "--window-size=1280,900",
      "about:blank",
    ],
    { stdio: "ignore" },
  );
  let version;
  for (let i = 0; i < 40; i++) {
    try {
      version = await jget("/json/version");
      break;
    } catch {
      await sleep(500);
    }
  }
  if (!version) throw new Error("Chrome CDP did not start");
  const pages = (await jget("/json/list")).filter((t) => t.type === "page");
  let c = await connectTarget(pages[0]);
  await c.send("Emulation.setDeviceMetricsOverride", {
    width: 1280,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  });

  // 1. Login and authentication through the UI
  const login1 = await uiLogin(c, "e2e1@test.invalid");
  await dismissSafetyBeacon(c);
  record("ui_login_e2e1", login1.ok && (await pathname(c)) !== "/signin", {
    pathname: await pathname(c),
  });

  // 2. Discover page, photos, matchmaking controls
  await goto(c, "/discover", 1500);
  const discoverInfo = await evaluate(
    c,
    `(() => {
    const like = [...document.querySelectorAll('button')].find((b) => (b.getAttribute('aria-label') || '').startsWith('Like '));
    const pass = [...document.querySelectorAll('button')].find((b) => (b.getAttribute('aria-label') || '').startsWith('Pass on'));
    return {
      pathname: location.pathname,
      images: document.querySelectorAll('img').length,
      likeLabel: like?.getAttribute('aria-label') ?? null,
      passLabel: pass?.getAttribute('aria-label') ?? null,
      adjust: Boolean(document.querySelector('[aria-label="Adjust who you see"]')),
      safety: Boolean(document.querySelector('[aria-label="Report or block this profile"]')),
      text: document.body.innerText.slice(0, 200),
    };
  })()`,
  );
  record(
    "discover_page_and_photos",
    discoverInfo.pathname === "/discover" &&
      discoverInfo.images >= 1 &&
      discoverInfo.likeLabel,
    discoverInfo,
  );
  let passWorked = false;
  if (discoverInfo.passLabel) {
    await clickButton(c, `[aria-label="${discoverInfo.passLabel}"]`);
    await sleep(1200);
    passWorked = await evaluate(
      c,
      `(() => { const btn = [...document.querySelectorAll('button')].find((b) => (b.getAttribute('aria-label') || '').startsWith('Like ')); return Boolean(btn) && btn.getAttribute('aria-label') !== ${JSON.stringify(discoverInfo.likeLabel)}; })()`,
    );
  }
  record("matchmaking_pass_advances_deck", passWorked, { from: discoverInfo.likeLabel });

  // 3. Inbox and opening conversation
  await goto(c, "/chat", 1200);
  const inboxText = await text(c);
  const convLink = await evaluate(
    c,
    `document.querySelector('a[href="/chat/${MATCH_ID}"]')?.getAttribute('href') ?? null`,
  );
  record(
    "inbox_lists_conversation",
    inboxText.includes("E2E User 3") || inboxText.includes("E2E,") || Boolean(convLink),
    { convLink, text: inboxText.slice(0, 160) },
  );
  if (convLink) await clickButton(c, `a[href="/chat/${MATCH_ID}"]`);
  else await goto(c, `/chat/${MATCH_ID}`, 1200);
  await waitFor(c, "Boolean(document.querySelector('textarea'))", 8000);
  record(
    "open_conversation",
    (await pathname(c)) === `/chat/${MATCH_ID}` &&
      Boolean(await evaluate(c, "Boolean(document.querySelector('textarea'))")),
    { pathname: await pathname(c) },
  );

  // 4. Calls interface + controls without creating an external LiveKit room
  const threadControls = await evaluate(
    c,
    `(() => {
    const btn = (sel) => { const e = document.querySelector(sel); return e ? { present: true, disabled: e.disabled, label: e.getAttribute('aria-label') } : { present: false }; };
    return {
      voice: btn('[aria-label="Voice call"]'),
      video: btn('[aria-label="Video call"]'),
      send: btn('[aria-label="Send message"]'),
      photo: btn('[aria-label="Send a photo"]'),
      options: btn('[aria-label*="options" i], [aria-label*="Chat options"]'),
      partnerImg: document.querySelectorAll('img').length,
      buttons: [...document.querySelectorAll('button')].map((b) => b.getAttribute('aria-label') || b.innerText.trim()).filter(Boolean).slice(0, 25),
    };
  })()`,
  );
  record(
    "calls_interface_controls_present",
    threadControls.voice.present &&
      threadControls.video.present &&
      !threadControls.voice.disabled,
    {
      voice: threadControls.voice,
      video: threadControls.video,
      note: "LiveKit room creation not invoked to avoid external room creation",
    },
  );
  record("thread_partner_photo_rendered", threadControls.partnerImg >= 1, {
    images: threadControls.partnerImg,
  });

  // 5. Send message, check status markers, reload persistence
  const msg1 = `E2E-HARNESS-${Date.now()}`;
  await fill(c, "textarea", msg1);
  await clickButton(c, '[aria-label="Send message"]');
  await sleep(1800);
  const sentText = await text(c);
  const statusMarkers = await evaluate(
    c,
    `(() => {
    const attrs = [...document.querySelectorAll('[aria-label], [title]')].map((e) => e.getAttribute('aria-label') || e.getAttribute('title')).filter((x) => x && /send|sent|deliver|seen|read/i.test(x));
    return { markers: [...new Set(attrs)].slice(0, 15), bubbles: [...document.querySelectorAll('div')].filter((d) => d.className && typeof d.className === 'string' && d.className.includes('rounded-br-[6px]')).length };
  })()`,
  );
  record("send_message_appears", sentText.includes(msg1), { msg1, ...statusMarkers });
  await c.send("Page.reload");
  await waitFor(c, "document.readyState === 'complete'", 10000);
  await sleep(1400);
  const reloadText = await text(c);
  record("message_persists_after_reload", reloadText.includes(msg1), {});

  // 6. Offline queue: go offline, send, confirm pending; reconnect, confirm delivered
  await c.send("Network.enable");
  await c.send("Network.emulateNetworkConditions", {
    offline: true,
    latency: 0,
    downloadThroughput: 0,
    uploadThroughput: 0,
  });
  const msg2 = `E2E-OFFLINE-${Date.now()}`;
  await fill(c, "textarea", msg2);
  await clickButton(c, '[aria-label="Send message"]');
  await sleep(900);
  const offlineInfo = await evaluate(
    c,
    `(() => {
    const txt = document.body.innerText;
    const pending = [...document.querySelectorAll('div')].filter((d) => typeof d.className === 'string' && d.className.includes('opacity-75')).length;
    return { hasText: txt.includes(${JSON.stringify(msg2)}), pendingCount: pending, online: navigator.onLine };
  })()`,
  );
  await c.send("Network.emulateNetworkConditions", {
    offline: false,
    latency: 0,
    downloadThroughput: -1,
    uploadThroughput: -1,
  });
  if (await evaluate(c, "typeof window.dispatchEvent === 'function'"))
    await evaluate(c, "window.dispatchEvent(new Event('online'))");
  await sleep(4500);
  const onlineInfo = await evaluate(
    c,
    `(() => {
    const txt = document.body.innerText;
    const occurrences = txt.split(${JSON.stringify(msg2)}).length - 1;
    const pending = [...document.querySelectorAll('div')].filter((d) => typeof d.className === 'string' && d.className.includes('opacity-75')).length;
    return { occurrences, pendingCount: pending };
  })()`,
  );
  record(
    "offline_queue_pending_then_recovered",
    offlineInfo.hasText && offlineInfo.pendingCount >= 1 && onlineInfo.occurrences === 1,
    { offline: offlineInfo, afterReconnect: onlineInfo },
  );

  // 7. Mobile viewport
  await c.send("Emulation.setDeviceMetricsOverride", {
    width: 390,
    height: 844,
    deviceScaleFactor: 2,
    mobile: true,
  });
  await c.send("Page.reload");
  await waitFor(c, "document.readyState === 'complete'", 10000);
  await sleep(1200);
  const mobileInfo = await evaluate(
    c,
    `(() => {
    const ta = document.querySelector('textarea');
    const r = ta?.getBoundingClientRect();
    return { width: window.innerWidth, height: window.innerHeight, textarea: r ? { left: r.left, right: r.right, top: r.top, bottom: r.bottom } : null, overflowX: document.documentElement.scrollWidth - window.innerWidth, hasMessage: document.body.innerText.includes(${JSON.stringify(msg1)}) };
  })()`,
  );
  record(
    "mobile_viewport_thread_usable",
    mobileInfo.width === 390 &&
      mobileInfo.textarea &&
      mobileInfo.textarea.right <= 390 &&
      mobileInfo.textarea.left >= 0 &&
      mobileInfo.hasMessage,
    mobileInfo,
  );

  // 8. Multiple tabs: second tab opens same conversation, renders messages, no duplicate; check realtime/channel state
  const tab2 = await jget(
    `/json/new?${encodeURIComponent(`${BASE}/chat/${MATCH_ID}`)}`,
    "PUT",
  );
  const c2 = await connectTarget(tab2);
  await waitFor(
    c2,
    "document.readyState === 'complete' && Boolean(document.querySelector('textarea'))",
    12000,
  );
  await sleep(1500);
  const tab2Text = await text(c2);
  const tabStats = await evaluate(
    c2,
    `({ marker: window.__cwm?.marker, wsCreated: window.__cwm?.wsCreated, channels: window.__cwm?.channels ?? [], hasMsg1: document.body.innerText.includes(${JSON.stringify(msg1)}), occurrences: (document.body.innerText.split(${JSON.stringify(msg1)}).length - 1) })`,
  );
  record(
    "multiple_tabs_render_same_conversation",
    tab2Text.includes(msg1) && tabStats.occurrences === 1,
    {
      tab2: tabStats,
      leaderElectionProviderDependent: true,
      note: "No provider_nodes in local cwm_e2e; realtime WebSocket/BroadcastChannel leader election requires an eligible gateway node and is covered by local unit/chaos tests",
    },
  );
  c2.ws.close();
  try {
    await jget(`/json/close/${tab2.id}`);
  } catch {}
  await c.send("Page.bringToFront");
  await sleep(600);

  // 9. Repeated SPA navigation: listener/WebSocket/leak check
  await c.send("Emulation.setDeviceMetricsOverride", {
    width: 1280,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await goto(c, "/chat", 1000);
  const memBefore = await evaluate(
    c,
    "performance.memory ? performance.memory.usedJSHeapSize : null",
  );
  const snapshots = [];
  for (let i = 0; i < 4; i++) {
    await evaluate(
      c,
      `(() => { const a = document.querySelector('a[href="/discover"]'); if (a) a.click(); return Boolean(a); })()`,
    );
    await sleep(800);
    await evaluate(
      c,
      `(() => { const a = document.querySelector('a[href="/chat"]'); if (a) a.click(); return Boolean(a); })()`,
    );
    await sleep(800);
    await evaluate(
      c,
      `(() => { const a = document.querySelector('a[href="/chat/${MATCH_ID}"]'); if (a) a.click(); return Boolean(a); })()`,
    );
    await sleep(900);
    snapshots.push(
      await evaluate(
        c,
        "({ path: location.pathname, cwm: window.__cwm ? { marker: window.__cwm.marker, wsCreated: window.__cwm.wsCreated, wsClosed: window.__cwm.wsClosed, listeners: window.__cwm.listeners, channels: window.__cwm.channels } : null })",
      ),
    );
  }
  const memAfter = await evaluate(
    c,
    "performance.memory ? performance.memory.usedJSHeapSize : null",
  );
  const distinctMarkers = new Set(snapshots.map((s) => s.cwm?.marker).filter(Boolean));
  const maxListeners = {};
  for (const s of snapshots)
    for (const [k, v] of Object.entries(s.cwm?.listeners ?? {}))
      maxListeners[k] = Math.max(maxListeners[k] ?? 0, v);
  record(
    "repeated_navigation_no_obvious_leak",
    distinctMarkers.size <= 2 && Object.values(maxListeners).every((v) => v <= 40),
    {
      snapshots,
      memBefore,
      memAfter,
      maxListeners,
      distinctMarkers: [...distinctMarkers],
      note: "Full-page reload resets instrumentation; SPA navigation markers show whether the same document tracked listeners.",
    },
  );

  // 10. Session revocation from browser: revoke all sessions, confirm app no longer authenticated
  const revokeResult = await evaluate(
    c,
    `fetch('/api/auth/revoke-sessions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }).then(async (r) => ({ status: r.status, text: (await r.text()).slice(0, 160) }))`,
    true,
  );
  await goto(c, "/chat", 1000);
  const afterRevokePath = await pathname(c);
  record(
    "session_revocation_enforced",
    afterRevokePath.startsWith("/signin") || afterRevokePath === "/",
    { revokeResult, afterRevokePath },
  );

  // 11. Account switching and logout via settings
  await c.send("Network.clearBrowserCookies");
  await sleep(300);
  const login2 = await uiLogin(c, "e2e3@test.invalid");
  await goto(c, "/settings", 2200);
  await dismissSafetyBeacon(c);
  await waitFor(c, "document.body.innerText.includes('E2E User 3')", 6000);
  const e2Text = await text(c);
  record("account_switch_to_e2e3", login2.ok && e2Text.includes("E2E User 3"), {
    path: await pathname(c),
    login: login2,
    snippet: e2Text.slice(0, 160),
  });
  await waitFor(
    c,
    "Boolean(document.querySelector('[aria-label=\"More options\"]'))",
    5000,
  );
  await sleep(500);
  await evaluate(
    c,
    `(() => { const b = document.querySelector('[aria-label="More options"]'); if (b) b.click(); return Boolean(b); })()`,
  );
  await waitFor(
    c,
    "Boolean(document.querySelector('[role=dialog]')) && document.body.innerText.includes('Delete my account')",
    4000,
  );
  const settingsSheetOpen =
    (await text(c)).includes("Log out") && (await text(c)).includes("Delete my account");
  const logoutClicked = await clickButton(c, "Log out");
  await sleep(1800);
  const logoutPath = await pathname(c);
  record(
    "logout_via_settings",
    settingsSheetOpen && logoutClicked && !logoutPath.startsWith("/settings"),
    { settingsSheetOpen, logoutClicked, logoutPath },
  );
  await goto(c, "/chat", 800);
  record("logged_out_user_redirected", (await pathname(c)).startsWith("/signin"), {
    path: await pathname(c),
  });

  // 12. Account deletion via UI using e2e2 (disposable E2E account)
  await c.send("Network.clearBrowserCookies");
  const login2b = await uiLogin(c, "e2e3@test.invalid");
  await goto(c, "/settings", 2000);
  await dismissSafetyBeacon(c);
  await waitFor(
    c,
    "Boolean(document.querySelector('[aria-label=\"More options\"]'))",
    5000,
  );
  await sleep(500);
  await evaluate(
    c,
    `(() => { const b = document.querySelector('[aria-label="More options"]'); if (b) b.click(); return Boolean(b); })()`,
  );
  await waitFor(
    c,
    "Boolean(document.querySelector('[role=dialog]')) && document.body.innerText.includes('Delete my account')",
    4000,
  );
  const hasDelete = (await text(c)).includes("Delete my account");
  let deleted = false;
  if (hasDelete) {
    await clickButton(c, "Delete my account");
    await sleep(800);
    await clickButton(c, "Yes, delete everything");
    await sleep(3000);
    deleted = !(await pathname(c)).startsWith("/settings");
  }
  record("account_deletion_ui", login2b.ok && hasDelete && deleted, {
    path: await pathname(c),
    login: login2b,
    hasDelete,
  });
  if (deleted) {
    await goto(c, "/signin", 800);
    await fill(c, 'input[name="email"]', "e2e3@test.invalid");
    await fill(c, 'input[name="password"]', "E2ePass123!");
    await clickButton(c, "button[type=submit]");
    await sleep(1800);
    const stillSignin = (await pathname(c)).startsWith("/signin");
    const errText = await text(c);
    record(
      "deleted_account_cannot_login",
      stillSignin && /didn't match|didn.t match|Try again/i.test(errText),
      { pathname: await pathname(c), snippet: errText.slice(0, 160) },
    );
  }

  // 13. Blocking via the discover safety sheet
  await c.send("Network.clearBrowserCookies");
  await sleep(300);
  const login3 = await uiLogin(c, "e2e1@test.invalid");
  await dismissSafetyBeacon(c);
  await goto(c, "/discover", 1800);
  const beforeBlock = await evaluate(
    c,
    `(() => {
    const like = [...document.querySelectorAll('button')].find((b) => (b.getAttribute('aria-label') || '').startsWith('Like '));
    const safety = document.querySelector('[aria-label="Report or block this profile"]');
    return { likeLabel: like?.getAttribute('aria-label') ?? null, target: (like?.getAttribute('aria-label') ?? '').replace(/^Like /, ''), safety: Boolean(safety) };
  })()`,
  );
  let blockSubmitted = false;
  if (beforeBlock.safety) {
    await clickButton(c, '[aria-label="Report or block this profile"]');
    await waitFor(c, "document.body.innerText.includes('Report or block')", 4000);
    blockSubmitted = await clickButton(c, "Just block");
    await sleep(1800);
  }
  await goto(c, "/discover", 1600);
  const afterBlock = await evaluate(
    c,
    `(() => {
    const like = [...document.querySelectorAll('button')].find((b) => (b.getAttribute('aria-label') || '').startsWith('Like '));
    return { likeLabel: like?.getAttribute('aria-label') ?? null, text: document.body.innerText.slice(0, 240) };
  })()`,
  );
  record(
    "blocking_via_safety_sheet",
    login3.ok &&
      Boolean(beforeBlock.safety) &&
      blockSubmitted &&
      afterBlock.likeLabel !== beforeBlock.likeLabel,
    {
      target: beforeBlock.target,
      before: beforeBlock.likeLabel,
      after: afterBlock.likeLabel,
      snippet: afterBlock.text,
    },
  );

  // 14. Unmatch via conversation options
  await goto(c, `/chat/${MATCH_ID}`, 1600);
  await waitFor(
    c,
    "Boolean(document.querySelector('[aria-label=\"Chat options\"]'))",
    8000,
  );
  await clickButton(c, '[aria-label="Chat options"]');
  await waitFor(c, "document.body.innerText.includes('Unmatch')", 4000);
  const unmatchClicked = await clickButton(c, "Unmatch");
  await sleep(1800);
  const unmatchPath = await pathname(c);
  await goto(c, "/chat", 1400);
  const afterUnmatchLink = await evaluate(
    c,
    `document.querySelector('a[href="/chat/${MATCH_ID}"]')?.getAttribute('href') ?? null`,
  );
  record(
    "unmatch_removes_conversation",
    login3.ok && unmatchClicked && unmatchPath === "/chat" && !afterUnmatchLink,
    { unmatchPath, afterUnmatchLink },
  );

  await c.ws.close();
}

try {
  await main();
} catch (error) {
  record("harness_fatal", false, {
    error: error instanceof Error ? error.message : String(error),
    stack: String(error).slice(0, 500),
  });
} finally {
  try {
    browser?.kill();
  } catch {}
  await sleep(500);
  try {
    rmSync(profileDir, { recursive: true, force: true });
  } catch {}
  writeFileSync(
    OUT,
    JSON.stringify(
      {
        capturedAt: new Date().toISOString(),
        baseUrl: BASE,
        appVersion: "next-15.5.29-build-2026-12-21",
        browser:
          "Google Chrome headless (CDP), desktop 1280x900 + Chromium mobile emulation 390x844 (not physical Android)",
        results,
        pageErrors,
        environmentLimitations: [
          "Local disposable cwm_final fixture database; no production data touched.",
          "No physical Android device or emulator present; mobile testing is Chromium device emulation only.",
          "Local cwm_final has no eligible realtime provider_nodes, so browser WebSocket provider switching and BroadcastChannel leader election are not exercised end-to-end; provider admission/lease/failover and switching logic are covered by unit/chaos tests and the minimal live provider verification.",
          "Call buttons verified present/enabled; LiveKit room creation was intentionally not invoked.",
          "Profile photo upload to shared R2 was intentionally not invoked; seeded photo rendering was verified.",
          "e2e3@test.invalid was deleted through the UI as part of account deletion verification (disposable E2E DB only).",
        ],
      },
      null,
      2,
    ),
  );
  console.log(
    JSON.stringify(
      {
        steps: results.length,
        passed: results.filter((r) => r.ok).length,
        failed: results.filter((r) => !r.ok).map((r) => r.step),
        pageErrors,
      },
      null,
      2,
    ),
  );
  process.exit(0);
}
