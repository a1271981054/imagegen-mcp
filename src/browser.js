/**
 * Owns the browser process and the tab we drive.
 *
 * Two engines share one CDP client:
 *   chrome  (default) - a real Chrome, so React apps and login flows behave
 *   obscura           - Obscura's own engine, lighter but incomplete DOM
 *
 * Login state lives in the engine's user-data-dir, so it survives restarts.
 */

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { CDP, Page, sleep } from './cdp.js';

export const HOME_DIR = path.join(os.homedir(), '.imagegen-mcp');
export const IMAGE_DIR = path.join(HOME_DIR, 'images');
export const LOG_DIR = path.join(HOME_DIR, 'logs');
export const STATE_DIR = path.join(HOME_DIR, 'state');
export const DOWNLOAD_DIR = path.join(HOME_DIR, 'downloads');

const PORT = Number(process.env.IMAGEGEN_CDP_PORT || 9333);
const ENGINE = (process.env.IMAGEGEN_ENGINE || 'chrome').toLowerCase();

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
].filter(Boolean);

export function findChrome() {
  for (const p of CHROME_CANDIDATES) {
    try {
      if (fs.existsSync(p)) return p;
    } catch {}
  }
  return null;
}

export function ensureDirs() {
  for (const dir of [HOME_DIR, IMAGE_DIR, LOG_DIR, STATE_DIR, DOWNLOAD_DIR]) fs.mkdirSync(dir, { recursive: true });
}

const PROFILE_DIR =
  ENGINE === 'obscura' ? path.join(HOME_DIR, 'obscura-profile') : path.join(HOME_DIR, 'chrome-profile');

async function httpJson(url, { method = 'GET', timeoutMs = 3000 } = {}) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { method, signal: ctl.signal });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export class Browser {
  constructor({ engine = ENGINE } = {}) {
    this.engine = engine;
    this.port = PORT;
    this.proc = null;
    this.owned = false;
    this.pageInstance = null;
    this.targetId = null;
    this.cdp = null;
    this.lock = Promise.resolve();
    this.serverInfo = null;
    this.userDataDir = PROFILE_DIR;
    this.dlWaiters = [];
    this.dlFinished = false;
  }

  get base() {
    return `http://127.0.0.1:${this.port}`;
  }

  command() {
    if (this.engine === 'obscura') {
      return {
        bin: process.env.OBSCURA_BIN || 'obscura',
        args: [
          '--stealth',
          '--allow-private-network',
          '--storage-dir',
          this.userDataDir,
          'serve',
          '--port',
          String(this.port),
          '--font-dir',
          '/System/Library/Fonts',
          '--font-dir',
          '/Library/Fonts',
        ],
      };
    }
    const bin = findChrome();
    if (!bin) {
      throw new Error(
        'Chrome not found. Install Google Chrome, or set CHROME_PATH, or run with IMAGEGEN_ENGINE=obscura.',
      );
    }
    return {
      bin,
      args: [
        '--headless=new',
        `--remote-debugging-port=${this.port}`,
        `--user-data-dir=${this.userDataDir}`,
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-blink-features=AutomationControlled',
        '--disable-features=Translate,OptimizationHints',
        '--window-size=1280,900',
        '--lang=zh-CN',
        'about:blank',
      ],
    };
  }

  async ensureServer() {
    ensureDirs();
    let info = await httpJson(`${this.base}/json/version`);
    if (info) {
      this.serverInfo = info;
      return info;
    }

    const { bin, args } = this.command();
    const logFile = path.join(LOG_DIR, `${this.engine}.log`);
    const out = fs.openSync(logFile, 'a');
    this.proc = spawn(bin, args, { stdio: ['ignore', out, out], detached: false });
    this.proc.on('error', () => {});
    this.owned = true;

    const started = Date.now();
    while (Date.now() - started < 25000) {
      await sleep(250);
      info = await httpJson(`${this.base}/json/version`);
      if (info) {
        this.serverInfo = info;
        return info;
      }
      if (this.proc.exitCode !== null) {
        // Another MCP client may have won a cold-start race on the shared profile.
        info = await httpJson(`${this.base}/json/version`);
        if (info) {
          this.owned = false;
          this.serverInfo = info;
          return info;
        }
        throw new Error(`${this.engine} exited with code ${this.proc.exitCode}. See ${logFile}.`);
      }
    }
    throw new Error(`${this.engine} did not become ready on port ${this.port} (log: ${logFile})`);
  }

  async ensureBrowserCdp() {
    await this.ensureServer();
    if (this.cdp) {
      // A long idle period can drop the WebSocket while Chrome stays alive.
      try {
        await this.cdp.send('Target.getTargets', {}, { timeoutMs: 3000 });
        return this.cdp;
      } catch {
        try { this.cdp.close(); } catch {}
        this.cdp = null;
        this.pageInstance = null;
      }
    }
    const wsUrl = this.serverInfo?.webSocketDebuggerUrl || `ws://127.0.0.1:${this.port}/devtools/browser`;
    const cdp = await CDP.connect(wsUrl);
    this.cdp = cdp;

    // Generated files are only available through the site's own 下载 button;
    // capture them with the browser's download plumbing instead of scraping
    // the signed thumbnail URLs (whose resize transform is signed and capped).
    await cdp
      .send('Browser.setDownloadBehavior', {
        behavior: 'allow',
        downloadPath: DOWNLOAD_DIR,
        eventsEnabled: true,
      })
      .catch(() => {});
    cdp.on('Browser.downloadWillBegin', (p) => {
      this.lastDownload = { guid: p.guid, name: p.suggestedFilename };
    });
    cdp.on('Browser.downloadProgress', (p) => {
      if (p.state !== 'completed' && p.state !== 'canceled') return;
      const waiter = this.dlWaiters.shift();
      if (waiter) waiter({ state: p.state, filePath: p.filePath, guid: p.guid });
    });
    this.dlFinished = true;
    return cdp;
  }

  async ensurePage() {
    if (this.pageInstance) {
      try {
        await this.pageInstance.eval('1', { timeoutMs: 5000 });
        return this.pageInstance;
      } catch {
        await this.dropPage();
      }
    }
    const cdp = await this.ensureBrowserCdp();
    if (!this.targetId) {
      const created = await cdp.send('Target.createTarget', { url: 'about:blank' });
      this.targetId = created.targetId;
    }
    let sessionId;
    try {
      ({ sessionId } = await cdp.send('Target.attachToTarget', { targetId: this.targetId, flatten: true }));
    } catch {
      // The tab is gone after a restart or crash: make a fresh one.
      const created = await cdp.send('Target.createTarget', { url: 'about:blank' });
      this.targetId = created.targetId;
      ({ sessionId } = await cdp.send('Target.attachToTarget', { targetId: this.targetId, flatten: true }));
    }
    const page = new Page(cdp, { targetId: this.targetId, sessionId });
    await page.enable();
    await page.setViewport(1280, 900).catch(() => {});
    if (this.engine === 'chrome') {
      // HeadlessChrome in the UA is enough for some sites to serve a degraded page.
      await page
        .cdp
        .send(
          'Emulation.setUserAgentOverride',
          {
            userAgent:
              'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36',
            acceptLanguage: 'zh-CN,zh;q=0.9,en;q=0.8',
            platform: 'MacIntel',
          },
          { sessionId },
        )
        .catch(() => {});
    }
    page.browser = this;
    this.pageInstance = page;
    return page;
  }

  async dropPage() {
    this.pageInstance = null;
    if (!this.targetId) return;
    try {
      await this.cdp?.send('Target.closeTarget', { targetId: this.targetId });
    } catch {}
    this.targetId = null;
  }

  /** Resolve when the next download finishes (or rejects on timeout). */
  waitForDownload(timeoutMs = 120000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const i = this.dlWaiters.indexOf(wrapped);
        if (i >= 0) this.dlWaiters.splice(i, 1);
        reject(new Error(`download did not finish within ${Math.round(timeoutMs / 1000)}s`));
      }, timeoutMs);
      const wrapped = (info) => {
        clearTimeout(timer);
        resolve(info);
      };
      this.dlWaiters.push(wrapped);
    });
  }

  /** One unit of page work at a time. */
  run(fn) {
    const next = this.lock.then(fn, fn);
    this.lock = next.catch(() => {});
    return next;
  }

  async credentials() {
    const page = await this.ensurePage();
    const cookies = await page.cookies().catch(() => []);
    return cookies;
  }

  async screenshotTo(file, opts) {
    const page = await this.ensurePage();
    const buf = await page.screenshot(opts);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, buf);
    return file;
  }

  /** Open a scratch tab (used for canvas work such as cropping). */
  async newTab(url = 'about:blank') {
    const cdp = await this.ensureBrowserCdp();
    const { targetId } = await cdp.send('Target.createTarget', { url });
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    const page = new Page(cdp, { targetId, sessionId });
    await page.enable();
    return page;
  }

  async closeTab(targetId) {
    try {
      await this.cdp?.send('Target.closeTarget', { targetId });
    } catch {}
  }

  async close() {
    // Ask Chrome to shut down cleanly: killing it while the cookie DB is open
    // can leave a half-written file, and Chrome then rebuilds it empty.
    if (this.proc && this.owned) {
      try { await this.cdp?.send('Browser.close', {}, { timeoutMs: 5000 }); } catch {}
      const deadline = Date.now() + 5000;
      while (this.proc.exitCode === null && Date.now() < deadline) {
        await sleep(200);
      }
    }
    try { this.cdp?.close(); } catch {}
    this.cdp = null;
    this.pageInstance = null;
    if (this.proc && this.owned) {
      if (this.proc.exitCode === null) {
        try { this.proc.kill('SIGTERM'); } catch {}
        await sleep(500);
        try { if (this.proc.exitCode === null) this.proc.kill('SIGKILL'); } catch {}
      }
      this.proc = null;
      this.owned = false;
    }
  }
}

/**
 * Post-process a generated image with Pillow: optional crop, then optional
 * solid-colour padding. Everything is deterministic — no model involved.
 *
 *   crop: { bottom: 0.07 }            ratios of the current size
 *   crop: { bottomPx: 120 }           pixels
 *   pad:  { bottom: 0.10, color: '#000000' }
 */
const POST_SCRIPT = `
import json, sys
from PIL import Image

src, dest, spec = sys.argv[1], sys.argv[2], json.loads(sys.argv[3])
raw = Image.open(src)
has_alpha = raw.mode in ("RGBA", "LA") or (raw.mode == "P" and "transparency" in raw.info)
pad = spec.get("pad") or {}
pad_col = str(pad.get("color") or "").strip().lower()
wants_alpha = has_alpha or pad_col in ("transparent", "none")
im = raw.convert("RGBA" if wants_alpha else "RGB")
w, h = im.size
base = (w, h)

def px(ratio, total, fixed):
    return max(0, int(round(fixed if fixed is not None else total * (ratio or 0))))

def parse_color(value, rgba=False):
    v = (value or "#000000").strip()
    if rgba and v.lower() in ("transparent", "none"):
        return (0, 0, 0, 0)
    named = {"black": (0, 0, 0), "white": (255, 255, 255)}
    if v.lower() in named:
        rgb = named[v.lower()]
        return rgb + (255,) if rgba else rgb
    v = v.lstrip("#")
    if len(v) == 3:
        v = "".join(c * 2 for c in v)
    if len(v) == 8:
        t = (int(v[0:2], 16), int(v[2:4], 16), int(v[4:6], 16), int(v[6:8], 16))
        return t if rgba else t[:3]
    rgb = (int(v[0:2], 16), int(v[2:4], 16), int(v[4:6], 16))
    return rgb + (255,) if rgba else rgb

crop = spec.get("crop") or {}
if crop:
    left = px(crop.get("left"), w, crop.get("leftPx"))
    right = px(crop.get("right"), w, crop.get("rightPx"))
    top = px(crop.get("top"), h, crop.get("topPx"))
    bottom = px(crop.get("bottom"), h, crop.get("bottomPx"))
    box = (left, top, w - right, h - bottom)
    if box[2] - box[0] < 32 or box[3] - box[1] < 32:
        print(json.dumps({"error": "crop leaves nothing", "box": box}))
        sys.exit(3)
    im = im.crop(box)
    w, h = im.size

if pad:
    left = px(pad.get("left"), w, pad.get("leftPx"))
    right = px(pad.get("right"), w, pad.get("rightPx"))
    top = px(pad.get("top"), h, pad.get("topPx"))
    bottom = px(pad.get("bottom"), h, pad.get("bottomPx"))
    if left or right or top or bottom:
        mode = "RGBA" if wants_alpha else "RGB"
        canvas = Image.new(mode, (w + left + right, h + top + bottom), parse_color(pad.get("color"), rgba=wants_alpha))
        if wants_alpha:
            canvas.paste(im, (left, top), im)
        else:
            canvas.paste(im, (left, top))
        im = canvas
        w, h = im.size

im.save(dest, "PNG")
print(json.dumps({"width": w, "height": h, "original": base, "mode": im.mode}))
`;

export function postProcess(srcPath, destPath, { crop, pad } = {}) {
  const py = process.env.IMAGEGEN_PYTHON || 'python3';
  const res = spawnSync(
    py,
    ['-c', POST_SCRIPT, srcPath, destPath, JSON.stringify({ crop, pad })],
    { encoding: 'utf8', timeout: 120000 },
  );
  if (res.error) {
    throw new Error(
      `post-processing needs python3 with Pillow (${res.error.message}). Set IMAGEGEN_PYTHON to a python that has it.`,
    );
  }
  const out = (res.stdout || '').trim().split('\n').pop();
  let parsed = {};
  try {
    parsed = JSON.parse(out || '{}');
  } catch {}
  if (res.status !== 0 || parsed.error) {
    throw new Error(`post-processing failed: ${parsed.error || (res.stderr || '').trim().slice(0, 300)}`);
  }
  return { path: destPath, ...parsed };
}

/** Default watermark band per provider, measured from real downloads. */
const DEFAULT_WATERMARK_CROP = {
  jimeng: { bottom: 0.07 },
  minimax: { bottom: 0.07 },
};

/**
 * Decide what crop to apply. An explicit spec always wins; otherwise the
 * provider's watermark band is cropped unless the caller asks to keep it.
 * Kept so both call styles (explicit crop / keepWatermark) keep working.
 */
export function resolveCropSpec({ providerId, crop, keepWatermark } = {}) {
  if (crop && Object.keys(crop).length) return crop;
  if (keepWatermark) return null;
  return DEFAULT_WATERMARK_CROP[providerId] || null;
}

/** Apply a crop spec to a list of saved files, returning the new file list. */
export function cropSavedFiles(files, spec) {
  if (!spec) return files;
  return files.map((f) => {
    const dest = f.path.replace(/(\.[a-z0-9]+)$/i, '-crop$1');
    const info = postProcess(f.path, dest, { crop: spec });
    return { ...f, path: dest, original: f.path, width: info.width, height: info.height };
  });
}

/** Detect the real image type: sites name downloads .png but serve JPEG. */
export function sniffImageExt(filePath) {
  try {
    const fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(12);
    fs.readSync(fd, buf, 0, 12, 0);
    fs.closeSync(fd);
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'png';
    if (buf[0] === 0xff && buf[1] === 0xd8) return 'jpg';
    if (buf.slice(0, 4).toString() === 'RIFF' && buf.slice(8, 12).toString() === 'WEBP') return 'webp';
    if (buf.slice(0, 3).toString() === 'GIF') return 'gif';
  } catch {}
  return null;
}

/** Check PNG IHDR color type (4 = Gray+Alpha, 6 = RGBA) or tRNS chunk. */
export function hasAlphaChannel(filePath) {
  try {
    const fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(32);
    const n = fs.readSync(fd, buf, 0, 32, 0);
    fs.closeSync(fd);
    if (n >= 26 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
      const colorType = buf[25];
      if (colorType === 4 || colorType === 6) return true;
      if (colorType === 3) {
        const head = fs.readFileSync(filePath).subarray(0, 4096);
        return head.includes(Buffer.from('tRNS'));
      }
    }
  } catch {}
  return false;
}

/** Download an image with the session's cookies and a plausible referer. */
export async function downloadImage(url, destPath, { page, referer } = {}) {
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  let cookieHeader = '';
  if (page) {
    try {
      const cookies = await page.cookies([url]);
      cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join('; ');
    } catch {}
  }
  const headers = {
    'user-agent':
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36',
    accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
  };
  if (referer) headers.referer = referer;
  if (cookieHeader) headers.cookie = cookieHeader;

  try {
    const res = await fetch(url, { headers, redirect: 'follow' });
    if (res.ok) {
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > 1024) {
        fs.writeFileSync(destPath, buf);
        return { path: destPath, bytes: buf.length, via: 'node' };
      }
    }
  } catch {}

  if (page) {
    const b64 = await page
      .eval(
        `(async () => {
          try {
            const res = await fetch(${JSON.stringify(url)}, { credentials: 'include' });
            if (!res.ok) return null;
            const blob = await res.blob();
            if (blob.size < 1024) return null;
            const bytes = new Uint8Array(await blob.arrayBuffer());
            let bin = '';
            for (let i = 0; i < bytes.length; i += 8192) {
              bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192));
            }
            return btoa(bin);
          } catch (e) { return null; }
        })()`,
        { timeoutMs: 180000 },
      )
      .catch(() => null);
    if (b64) {
      const buf = Buffer.from(b64, 'base64');
      fs.writeFileSync(destPath, buf);
      return { path: destPath, bytes: buf.length, via: 'page' };
    }
  }
  throw new Error(`Could not download image: ${url.slice(0, 120)}`);
}
