/**
 * 即梦 AI (jimeng.jianying.com) — image generation through the web app.
 *
 * Flow: logged-in session -> Seedream image workspace -> type into the
 * ProseMirror composer -> click 生成 -> collect the new <img> elements.
 */

import fs from 'node:fs';
import path from 'node:path';
import { IMAGE_DIR, downloadImage, sniffImageExt } from '../browser.js';
import { sleep } from '../cdp.js';

export const id = 'jimeng';
export const label = '即梦 AI';
export const origin = 'https://jimeng.jianying.com';
export const homeUrl = `${origin}/ai-tool/home`;
export const loginUrl = `${origin}/ai-tool/login`;
export const imageUrl = `${origin}/ai-tool/generate?entry=seedream55&type=image`;

/** Domains that only ever serve generated output (not the explore feed). */
const RESULT_HOSTS = ['dreamina-sign', 'dreamina', 'byteimg'];

export async function isLoggedIn(page) {
  // httpOnly session cookies are invisible to document.cookie but visible to
  // CDP — queried for this origin, since the active tab may be about:blank.
  const cookies = await page.cookies([origin]).catch(() => []);
  const names = new Set(cookies.map((c) => c.name));
  if (names.has('sessionid') || names.has('sessionid_ss') || names.has('sid_guard')) return true;

  return page
    .eval(
      `(() => {
        if (/退出登录|积分超市|开通会员/.test(document.body.innerText || '')) return true;
        return String(window.__isLogined) === 'true';
      })()`,
      { timeoutMs: 15000 },
    )
    .catch(() => false);
}

/** Close promo dialogs that cover the page (they stack up). */
async function dismissPromo(page) {
  let closed = 0;
  for (let i = 0; i < 4; i++) {
    const clicked = await page
      .eval(
        `(() => {
          const els = [...document.querySelectorAll('.lv-modal-close-icon,[class*="modal-close" i],[class*="close-icon" i]')]
            .filter((e) => { const r = e.getBoundingClientRect(); return e.offsetParent && r.width > 10 && r.height > 10; });
          if (!els.length) return false;
          els[0].click();
          return true;
        })()`,
        { timeoutMs: 15000 },
      )
      .catch(() => false);
    if (!clicked) break;
    closed++;
    await sleep(1500);
  }
  return closed;
}

/**
 * Log in with a human in the loop.
 *
 * 即梦 only offers phone+SMS or 抖音 OAuth on the login page. The 抖音 route
 * opens a QR on open.douyin.com; we screenshot whatever is on screen and let
 * the user scan, then poll the session cookie.
 */
export async function ensureLoggedIn(page, { timeoutMs = 300000, onQr } = {}) {
  await page.goto(loginUrl, { timeoutMs: 60000 });
  await sleep(2500);
  if (await isLoggedIn(page)) return { loggedIn: true, already: true };

  await dismissPromo(page);
  await page.clickText('登录', { exact: true }).catch(() => null);
  await sleep(2500);

  // The modal's own agreement box gates the OAuth icons.
  const agreed = await page
    .eval(
      `(() => {
        const boxes = [...document.querySelectorAll('input[type="checkbox"]')].filter((b) => b.offsetParent);
        if (!boxes.length) return 'no-box';
        if (boxes[boxes.length - 1].checked) return 'already';
        boxes[boxes.length - 1].click();
        return 'checked';
      })()`,
      { timeoutMs: 15000 },
    )
    .catch(() => 'err');

  // 抖音 icon is the first of the "其他登录方式" icons; it opens a popup tab.
  const before = new Set((await tabsSnapshot()) || []);
  await page
    .eval(
      `(() => {
        const label = [...document.querySelectorAll('*')].find((e) => (e.innerText || '').trim() === '其他登录方式');
        const scope = label ? label.parentElement : document.body;
        const icons = [...scope.querySelectorAll('div,span,button')].filter((e) => {
          const r = e.getBoundingClientRect();
          return e.offsetParent && r.width >= 28 && r.width <= 64 && r.height >= 28 && r.height <= 64;
        });
        if (!icons.length) return false;
        icons[0].click();
        return true;
      })()`,
      { timeoutMs: 15000 },
    )
    .catch(() => false);

  const shot = path.join(IMAGE_DIR, `login-${id}.png`);
  await sleep(3500);
  await page.screenshot().then((buf) => {
    fs.mkdirSync(path.dirname(shot), { recursive: true });
    fs.writeFileSync(shot, buf);
  });
  if (onQr) await onQr({ screenshot: shot, agreed });

  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    await sleep(3000);
    if (await isLoggedIn(page)) return { loggedIn: true, screenshot: shot, waitedMs: Date.now() - started };
  }
  return { loggedIn: false, screenshot: shot, reason: 'scan timeout' };
}

async function tabsSnapshot() {
  // Placeholder hook kept for signature compatibility; the login page opens the
  // QR in a popup tab, which the browser object tracks on its own.
  return [];
}

/** Read the model chip, e.g. "Seedream 5.5". */
async function readModel(page) {
  return page
    .eval(
      `(() => {
        const el = document.querySelector('[aria-label="模型"]');
        return el ? (el.innerText || '').trim() : '';
      })()`,
      { timeoutMs: 10000 },
    )
    .catch(() => '');
}

/** Read the current 生成数量 label, e.g. "4张". */
async function readCount(page) {
  return page
    .eval(
      `(() => {
        const el = [...document.querySelectorAll('[aria-label^="选择生成数量"]')].find((e) => e.offsetParent);
        return el ? (el.getAttribute('aria-label') || '') : '';
      })()`,
      { timeoutMs: 10000 },
    )
    .catch(() => '');
}

/**
 * Set 生成数量 before submitting. The site defaults to 4 images and charges
 * per image, so asking for one picture should not buy four.
 */
async function setCount(page, count) {
  const wanted = Math.max(1, Math.min(8, Number(count) || 1));
  const current = await page
    .eval(
      `(() => {
        const c = [...document.querySelectorAll('[aria-label^="选择生成数量"]')].find((e) => e.offsetParent);
        return c ? c.getAttribute('aria-label') : '';
      })()`,
      { timeoutMs: 10000 },
    )
    .catch(() => '');
  if (current.includes(String(wanted))) return { ok: true, count: wanted };

  await page
    .eval(
      `(() => {
        const c = [...document.querySelectorAll('[aria-label^="选择生成数量"]')].find((e) => e.offsetParent);
        if (c) c.click();
        return !!c;
      })()`,
      { timeoutMs: 10000 },
    )
    .catch(() => false);
  await sleep(700);

  await page
    .eval(
      `(() => {
        const input = document.querySelector('.lv-radio-group input[value="' + ${wanted} + '"]');
        if (!input) return false;
        (input.closest('label') || input).click();
        return true;
      })()`,
      { timeoutMs: 10000 },
    )
    .catch(() => false);
  await sleep(600);

  const after = await page
    .eval(
      `(() => {
        const c = [...document.querySelectorAll('[aria-label^="选择生成数量"]')].find((e) => e.offsetParent);
        return c ? c.getAttribute('aria-label') : '';
      })()`,
      { timeoutMs: 10000 },
    )
    .catch(() => '');
  return { ok: after.includes(String(wanted)), count: wanted };
}

/**
 * Attach reference images by dispatching a real paste event with a File in a
 * DataTransfer: 即梦's composer has no persistent file input, and the upload
 * button opens a native picker we cannot drive.
 */
async function attachImages(page, files) {
  const fs = await import('node:fs');
  for (const file of files.slice(0, 10)) {
    const b64 = fs.readFileSync(file).toString('base64');
    const mime = /\.jpe?g$/i.test(file) ? 'image/jpeg' : 'image/png';
    const ok = await page
      .eval(
        `(async () => {
          const bin = atob(${JSON.stringify(b64)});
          const bytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
          const file = new File([bytes], 'reference.${mime === 'image/jpeg' ? 'jpg' : 'png'}', { type: '${mime}' });
          const dt = new DataTransfer();
          dt.items.add(file);
          const ed = document.querySelector('[contenteditable="true"]');
          if (!ed) return false;
          ed.focus();
          ed.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
          return true;
        })()`,
        { timeoutMs: 120000 },
      )
      .catch(() => false);
    if (!ok) return { ok: false, error: 'composer not found' };
    await sleep(4000);
  }
  return { ok: true };
}

/** Switch the model chip when the caller asks for a specific one. */
async function setModel(page, wanted) {
  const current = await readModel(page);
  if (!wanted || current.toLowerCase().includes(wanted.toLowerCase())) return { ok: true, model: current };

  const opened = await page
    .eval(
      `(() => {
        const b = document.querySelector('[aria-label="模型"]');
        if (!b) return false;
        b.click();
        return true;
      })()`,
      { timeoutMs: 10000 },
    )
    .catch(() => false);
  if (!opened) return { ok: false, model: current };

  await sleep(1200);
  const picked = await page
    .eval(
      `(() => {
        const want = ${JSON.stringify(wanted)}.toLowerCase();
        const hit = [...document.querySelectorAll('div,li,span,[role="option"]')].find((e) => {
          const t = (e.innerText || '').trim();
          const r = e.getBoundingClientRect();
          return e.offsetParent && t.toLowerCase().includes(want) && t.length < 40 && r.height > 16;
        });
        if (!hit) { document.body.click(); return false; }
        hit.click();
        return true;
      })()`,
      { timeoutMs: 10000 },
    )
    .catch(() => false);
  await sleep(1500);
  const now = await readModel(page);
  return { ok: now.toLowerCase().includes(wanted.toLowerCase()), model: now, clicked: picked };
}

function isResultImage(src) {
  if (!src || src.startsWith('data:')) return false;
  return RESULT_HOSTS.some((h) => src.includes(h));
}

async function snapshotImages(page) {
  const imgs = await page
    .images({ minWidth: 600, minHeight: 200 })
    .catch(() => []);
  return new Map(imgs.map((i) => [i.src, i]));
}

export async function generate(page, options = {}) {
  const { prompt, count = 1, aspectRatio, timeoutMs = 300000, outDir = IMAGE_DIR } = options;
  const args = options;

  await page.goto(imageUrl, { timeoutMs: 60000 });
  await sleep(4000);

  if (!(await isLoggedIn(page))) {
    return { ok: false, error: 'NOT_LOGGED_IN', message: '即梦未登录，先调用 image_login 扫码。' };
  }

  await dismissPromo(page);

  const composerReady = await page
    .waitFor(
      `(() => [...document.querySelectorAll('[contenteditable="true"]')].some((e) => e.offsetParent && e.getBoundingClientRect().height > 20))()`,
      { timeoutMs: 15000, label: '图片工作区输入框' },
    )
    .catch(() => false);

  if (!composerReady) {
    // Fall back to opening the workspace from the sidebar.
    await page.click('[aria-label^="Seedream"]').catch(() => {});
    await sleep(4000);
  }

  const modelInfo = args.model ? await setModel(page, args.model) : { ok: true, model: await readModel(page) };
  const countInfo = await setCount(page, count);
  if (args.referenceImages && args.referenceImages.length) {
    const attached = await attachImages(page, args.referenceImages);
    if (!attached.ok) {
      return { ok: false, error: 'REFERENCE_UPLOAD_FAILED', message: `参考图上传失败：${attached.error}` };
    }
  }

  if (aspectRatio) {
    // The ratio chip opens a picker; only use it when the label is obvious.
    const ratio = await page.eval(
      `(() => {
        const chip = [...document.querySelectorAll('button,[role="button"]')].find((e) => /智能比例|比例/.test((e.innerText || '').trim()) && e.offsetParent);
        if (!chip) return null;
        const r = chip.getBoundingClientRect();
        return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
      })()`,
      { timeoutMs: 10000 },
    ).catch(() => null);
    if (ratio) {
      await page.mouseClick(ratio.x, ratio.y);
      await sleep(900);
      await page.clickText(aspectRatio, { exact: false }).catch(() => null);
      await sleep(600);
    }
  }

  const before = await snapshotImages(page);
  const typed = await page.setValue('[contenteditable="true"]', prompt);

  const enabled = await page
    .waitFor(
      `(() => { const bs = [...document.querySelectorAll('button[aria-label="生成"]')].filter((b) => b.offsetParent); return bs.some((b) => !b.disabled); })()`,
      { timeoutMs: 15000, label: '生成按钮可用' },
    )
    .catch(() => false);
  if (!enabled) {
    return {
      ok: false,
      error: 'COMPOSER_NOT_READY',
      message: '提示词已输入，但生成按钮不可用（可能是积分不足或页面结构变化）。',
      typed,
    };
  }

  // Remember what the result grid already shows: after navigation the previous
  // thread stays painted for a moment, and its tiles must not count as ours.
  const beforeTiles = new Set(
    await page
      .eval(
        `(() => [...document.querySelectorAll('img[class*="image-"]')].map((i) => i.currentSrc || i.src))()`,
        { timeoutMs: 10000 },
      )
      .catch(() => []),
  );

  if (args.model && !modelInfo.ok) {
    return {
      ok: false,
      error: 'MODEL_UNAVAILABLE',
      message: `想用 ${args.model}，但页面当前是「${modelInfo.model}」，切换失败。`,
    };
  }

  await page.click('button[aria-label="生成"]');
  const submittedAt = Date.now();
  await sleep(3000);

  const ready = await page
    .waitFor(
      `(() => {
        const seen = ${JSON.stringify([...beforeTiles])};
        return [...document.querySelectorAll('img[class*="image-"]')].some((i) => {
          const src = i.currentSrc || i.src;
          const r = i.getBoundingClientRect();
          return src && !seen.includes(src) && r.width > 100 && r.height > 100;
        });
      })()`,
      { timeoutMs, intervalMs: 1500, label: '出图' },
    )
    .catch(() => false);

  if (!ready) {
    const failed = await page
      .eval(`/生成失败|请求失败|请稍后再试|内容不合规|积分不足/.test(document.body.innerText)`)
      .catch(() => false);
    return {
      ok: false,
      error: failed ? 'GENERATION_FAILED' : 'NO_IMAGE',
      message: failed
        ? '页面提示生成失败或积分不足。'
        : `等了 ${Math.round(timeoutMs / 1000)}s 没等到结果。`,
      elapsedMs: Date.now() - submittedAt,
    };
  }

  // Open the first tile: the detail view is the only place that offers 下载
  // with the full-resolution file (thumbnails are signed 360px transforms).
  const tile = await page.eval(
    `(() => {
      const seen = ${JSON.stringify([...beforeTiles])};
      const t = [...document.querySelectorAll('img[class*="image-"]')].filter((i) => {
        const box = i.getBoundingClientRect();
        return box.width > 100 && box.height > 100 && !seen.includes(i.currentSrc || i.src);
      })[0];
      if (!t) return null;
      const r = t.getBoundingClientRect();
      return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
    })()`,
    { timeoutMs: 15000 },
  );
  if (!tile) {
    return { ok: false, error: 'NO_TILE', message: '结果区没有可点击的图片。', elapsedMs: Date.now() - submittedAt };
  }
  await page.mouseClick(tile.x, tile.y);
  await sleep(3000);

  const totalRaw = await page.eval(
    `(() => {
      const m = (document.body.innerText || '').match(/(\d+)\s*\/\s*(\d+)/);
      return m ? Number(m[2]) : 0;
    })()`,
    { timeoutMs: 10000 },
  ).catch(() => 0);
  const wanted = Math.min(Math.max(1, count), Math.max(1, totalRaw || count));

  const files = [];
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  for (let i = 0; i < wanted; i++) {
    const btn = await page.eval(
      `(() => {
        const el = [...document.querySelectorAll('button,div,span')].find((e) => {
          const t = (e.innerText || '').trim();
          const r = e.getBoundingClientRect();
          return t === '下载' && e.offsetParent && r.y < 170 && r.width > 30 && r.width < 220;
        });
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
      })()`,
      { timeoutMs: 10000 },
    ).catch(() => null);

    if (!btn) break;

    const waiting = page.browser.waitForDownload(180000);
    await page.mouseClick(btn.x, btn.y);
    let dl;
    try {
      dl = await waiting;
    } catch (err) {
      files.push({ error: String(err.message || err) });
      break;
    }
    if (dl.state === 'completed' && dl.filePath) {
      const ext = sniffImageExt(dl.filePath) || (dl.filePath.match(/\.(png|jpe?g|webp)$/i)?.[1] || 'png').toLowerCase();
      const dest = path.join(outDir, `${id}-${stamp}-${i + 1}.${ext}`);
      try {
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.copyFileSync(dl.filePath, dest);
        fs.unlinkSync(dl.filePath);
      } catch (err) {
        files.push({ error: String(err.message || err), source: dl.filePath });
        continue;
      }
      const size = fs.statSync(dest).size;
      files.push({ path: dest, bytes: size, via: 'download-button', source: 'jimeng' });
    } else {
      files.push({ error: `download ${dl.state}` });
    }

    if (i < wanted - 1) {
      const next = await page.eval(
        `(() => {
          const el = document.querySelector('[aria-label="下一个"]');
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
        })()`,
        { timeoutMs: 10000 },
      ).catch(() => null);
      if (!next) break;
      await page.mouseClick(next.x, next.y);
      await sleep(1800);
    }
  }

  if (!files.length) {
    return { ok: false, error: 'NO_DOWNLOAD', message: '打开了图片详情但没拿到下载。', elapsedMs: Date.now() - submittedAt };
  }
  if (files.every((f) => f.error)) {
    return {
      ok: false,
      error: 'DOWNLOAD_FAILED',
      message: `下载完成但保存失败：${files[0].error}`,
      files,
      elapsedMs: Date.now() - submittedAt,
    };
  }

  return {
    ok: files.some((f) => !f.error),
    provider: id,
    model: modelInfo.model || (await readModel(page)),
    count: countInfo.count,
    files,
    elapsedMs: Date.now() - submittedAt,
    pageUrl: await page.url().catch(() => ''),
  };
}

/** Diagnostics used by `image_recon`. */
export async function recon(page) {
  const url = await page.url();
  if (!/jianying\.com/.test(url)) await page.goto(homeUrl, { timeoutMs: 60000 });
  await sleep(2500);
  return page.eval(
    `(() => ({
      url: location.href,
      title: document.title,
      threadHint: document.body.innerText.slice(0, 160),
      composers: [...document.querySelectorAll('[contenteditable="true"]')].map((e) => ({ h: Math.round(e.getBoundingClientRect().height), visible: !!e.offsetParent })),
      buttons: [...document.querySelectorAll('button[aria-label]')].map((b) => b.getAttribute('aria-label')).slice(0, 24),
      resultImages: [...document.images].filter((i) => i.naturalWidth >= 600).map((i) => ({ w: i.naturalWidth, h: i.naturalHeight, src: i.src.slice(0, 90) })).slice(-6),
      credits: (document.body.innerText.match(/\\b(\\d{2,5})\\b(?!积分)/g) || []).slice(0, 3),
    }))()`,
    { timeoutMs: 20000 },
  );
}

export default { id, label, origin, homeUrl, loginUrl, imageUrl, isLoggedIn, ensureLoggedIn, generate, recon };
