/**
 * Browser + Android WebView compatibility harness.
 *
 * Serves scripts/chatmesh/browser-compat.html on loopback, runs the probes in
 * headless Chrome twice: once with its desktop user agent and once with an
 * Android WebView user agent (feature-set emulation, NOT a real device run).
 *
 *   node scripts/chatmesh/compat-run.mjs [--out docs/chatmesh/compat-results.json]
 */
import http from "node:http";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { WebSocketServer } from "ws";

const HTML_PATH = path.join(process.cwd(), "scripts/chatmesh/browser-compat.html");
const ANDROID_WEBVIEW_UA =
  "Mozilla/5.0 (Linux; Android 14; Pixel 7 Build/AP2A.240605.024; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/126.0.6478.122 Mobile Safari/537.36";

function arg(name, fallback = null) {
  const prefix = `--${name}=`;
  const hit = process.argv.find((value) => value.startsWith(prefix));
  if (hit) return hit.slice(prefix.length);
  const index = process.argv.indexOf(`--${name}`);
  if (index >= 0 && process.argv[index + 1] && !process.argv[index + 1].startsWith("--")) {
    return process.argv[index + 1];
  }
  return fallback;
}

function chromePath() {
  const candidates = [
    process.env.CHROME_PATH,
    "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function startServer() {
  return new Promise((resolve) => {
    let onReport = null;
    const server = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/health") {
        if (url.searchParams.get("slow") === "1") {
          // Never answer quickly; used by the abort probe.
          req.on("close", () => {});
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (url.pathname === "/" || url.pathname === "/index.html") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
        res.end(readFileSync(HTML_PATH));
        return;
      }
      if (url.pathname === "/report" && req.method === "POST") {
        let body = "";
        req.on("data", (chunk) => {
          body += chunk;
        });
        req.on("end", () => {
          res.writeHead(204);
          res.end();
          if (onReport) {
            try {
              onReport(JSON.parse(body));
            } catch (error) {
              onReport({ error: String(error) });
            }
          }
        });
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });
    const wss = new WebSocketServer({ noServer: true });
    server.on("upgrade", (request, socket, head) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (url.pathname !== "/ws") {
        socket.destroy();
        return;
      }
      wss.handleUpgrade(request, socket, head, (ws) => {
        ws.on("message", (raw) => {
          try {
            const msg = JSON.parse(String(raw));
            if (msg && msg.type === "ping") ws.send(JSON.stringify({ type: "pong", n: msg.n }));
          } catch {
            // ignore
          }
        });
      });
    });
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolve({
        server,
        wss,
        port: address.port,
        setOnReport(handler) {
          onReport = handler;
        },
      });
    });
  });
}

function runChrome(chrome, url, userAgent, profileDir, timeoutMs) {
  return new Promise((resolve, reject) => {
    const args = [
      "--headless=new",
      "--disable-gpu",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-extensions",
      "--disable-background-networking",
      "--disable-sync",
      "--mute-audio",
      `--user-data-dir=${profileDir}`,
      "--window-size=390,844",
      `--user-agent=${userAgent}`,
      url,
    ];
    const child = spawn(chrome, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // ignore
      }
      reject(new Error(`chrome timed out; stderr: ${stderr.slice(0, 400)}`));
    }, timeoutMs);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("exit", () => {
      clearTimeout(timer);
    });
    resolve({
      stop() {
        clearTimeout(timer);
        try {
          child.kill();
        } catch {
          // ignore
        }
      },
    });
  });
}

async function runProfile(server, chrome, label, userAgent) {
  const profileDir = mkdtempSync(path.join(os.tmpdir(), `chatmesh-compat-${label}-`));
  try {
    const reportPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${label}: no report received`)), 25_000);
      server.setOnReport((report) => {
        clearTimeout(timer);
        resolve(report);
      });
    });
    const proc = await runChrome(
      chrome,
      `http://127.0.0.1:${server.port}/`,
      userAgent,
      profileDir,
      30_000,
    );
    try {
      const report = await reportPromise;
      return { label, ...report };
    } finally {
      proc.stop();
    }
  } finally {
    setTimeout(() => {
      try {
        rmSync(profileDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }, 500);
  }
}

async function main() {
  const chrome = chromePath();
  if (!chrome) throw new Error("Chrome not found; set CHROME_PATH");
  const server = await startServer();
  try {
    const desktopUA =
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";
    const desktop = await runProfile(server, chrome, "desktop-chrome", desktopUA);
    const android = await runProfile(server, chrome, "android-webview-ua-emulation", ANDROID_WEBVIEW_UA);
    const output = {
      note: "Android WebView results come from headless Chrome with an Android WebView user agent and 390x844 viewport, not from a physical Android device.",
      generatedAt: new Date().toISOString(),
      profiles: [desktop, android],
    };
    const outPath = arg("out");
    if (outPath) writeFileSync(outPath, `${JSON.stringify(output, null, 2)}\n`);
    for (const profile of output.profiles) {
      const failed = profile.results.filter((item) => !item.ok);
      console.log(`\n[${profile.label}] passed=${profile.passed} failed=${profile.failed}`);
      console.log(`UA: ${profile.userAgent}`);
      for (const item of failed) console.log(`  FAIL ${item.name}: ${item.detail}`);
    }
    console.log(`\nwrote ${outPath ?? "(no --out)"}`);
  } finally {
    server.wss.close();
    server.server.close();
  }
}

main().catch((error) => {
  console.error("compat-run failed:", error instanceof Error ? error.message : error);
  process.exit(1);
});
