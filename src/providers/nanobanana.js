/**
 * Gemini (gemini.google.com) — image generation with Nano Banana 3.
 *
 * The composer is a Quill editor inside <rich-textarea>; CDP text input does
 * not reach Quill's model, so we type through execCommand. Results arrive as
 * blob: URLs in the transcript (2048px+ PNG/JPEG, including native RGBA
 * transparent PNGs when requested). Full-size exports carry no watermark.
 */

import fs from 'node:fs';
import path from 'node:path';
import { IMAGE_DIR, downloadImage, hasAlphaChannel, sniffImageExt } from '../browser.js';
import { sleep } from '../cdp.js';

export const id = 'nanobanana';
export const label = 'Gemini (Nano Banana 3)';
export const origin = 'https://gemini.google.com';
export const homeUrl = `${origin}/app`;
export const loginUrl = `${origin}/app`;

// Gemini's full-size download button exports clean images without the preview sparkle watermark.
export const hasWatermark = false;

const COMPOSER = '.ql-editor';

export async function isLoggedIn(page) {
  const cookies = await page.cookies([origin]).catch(() => []);
  const names = new Set(cookies.map((c) => c.name));
  const googleSession = names.has('SID') || names.has('__Secure-1PSID') || names.has('SAPISID');

  const host = await page.eval('location.host').catch(() => '');
  if (!/gemini\.google\.com$/.test(host)) return googleSession;

  const dom = await page
    .eval(
      `(() => {
        const text = document.body.innerText || '';
        if (/^\\s*登录\\s*$/m.test(text) && /Gemini/.test(text) && text.length < 400) return false;
        return !!document.querySelector('.ql-editor') && !/登录即可保存活动记录/.test(text);
      })()`,
      { timeoutMs: 15000 },
    )
    .catch(() => false);
  return googleSession && dom;
}

export async function ensureLoggedIn(page, { timeoutMs = 300000, onQr } = {}) {
  await page.goto(loginUrl, { timeoutMs: 60000 });
  await sleep(5000);
  if (await isLoggedIn(page)) return { loggedIn: true, already: true };

  const shot = path.join(IMAGE_DIR, `login-${id}.png`);
  await page.screenshot().then((buf) => {
    fs.mkdirSync(path.dirname(shot), { recursive: true });
    fs.writeFileSync(shot, buf);
  });
  if (onQr) await onQr({ screenshot: shot });

  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    await sleep(3000);
    if (await isLoggedIn(page)) return { loggedIn: true, screenshot: shot, waitedMs: Date.now() - started };
  }
  return { loggedIn: false, screenshot: shot, reason: 'login timeout' };
}

async function clickSend(page) {
  const box = await page
    .eval(
      `(() => {
        const b = [...document.querySelectorAll('button')].find((x) => {
          const a = x.getAttribute('aria-label') || '';
          return x.offsetParent && !x.disabled && /^发送$|^Send$/.test(a);
        });
        if (!b) return null;
        const r = b.getBoundingClientRect();
        return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
      })()`,
      { timeoutMs: 10000 },
    )
    .catch(() => null);
  if (!box) return false;
  await page.mouseClick(box.x, box.y);
  return true;
}

/**
 * Activate Gemini's "制作图片" / "Create images" tool chip so prompts always
 * route into the Nano Banana 3 image generation pipeline.
 */
async function ensureImageToolSelected(page) {
  const already = await page
    .eval(
      `!![...document.querySelectorAll('button')].find((x) =>
        x.offsetParent && /取消选择“图片”|Deselect.*image/i.test(x.getAttribute('aria-label') || ''),
      )`,
      { timeoutMs: 5000 },
    )
    .catch(() => false);
  if (already) return true;

  const plusBox = await page
    .eval(
      `(() => {
        const b = [...document.querySelectorAll('button')].find((x) =>
          x.offsetParent && /上传和工具|Upload|Add files/i.test(x.getAttribute('aria-label') || ''),
        );
        if (!b) return null;
        const r = b.getBoundingClientRect();
        return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
      })()`,
      { timeoutMs: 8000 },
    )
    .catch(() => null);
  if (!plusBox) return false;

  await page.mouseClick(plusBox.x, plusBox.y);
  await sleep(600);

  // Check if "制作图片" / "Create images" is directly visible, otherwise hover/click "更多工具"
  let createBox = await page
    .eval(
      `(() => {
        const b = [...document.querySelectorAll('button,[role=menuitem],gem-menu-item')].find((x) =>
          x.offsetParent && /^(制作图片|生成图片|Create images?)$/i.test((x.innerText || '').trim()),
        );
        if (!b) return null;
        const r = b.getBoundingClientRect();
        return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
      })()`,
      { timeoutMs: 5000 },
    )
    .catch(() => null);

  if (!createBox) {
    const moreBox = await page
      .eval(
        `(() => {
          const b = [...document.querySelectorAll('button,[role=menuitem],gem-menu-item')].find((x) =>
            x.offsetParent && /^(更多工具|More tools)$/i.test((x.innerText || '').trim()),
          );
          if (!b) return null;
          const r = b.getBoundingClientRect();
          return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
        })()`,
        { timeoutMs: 5000 },
      )
      .catch(() => null);
    if (moreBox) {
      await page.mouseClick(moreBox.x, moreBox.y);
      await sleep(500);
      createBox = await page
        .eval(
          `(() => {
            const b = [...document.querySelectorAll('button,[role=menuitem],gem-menu-item')].find((x) =>
              x.offsetParent && /^(制作图片|生成图片|Create images?)$/i.test((x.innerText || '').trim()),
            );
            if (!b) return null;
            const r = b.getBoundingClientRect();
            return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
          })()`,
          { timeoutMs: 5000 },
        )
        .catch(() => null);
    }
  }

  if (!createBox) {
    // Close menu cleanly so it doesn't intercept composer clicks
    await page.pressKey('Escape').catch(() => {});
    await sleep(300);
    return false;
  }

  await page.mouseClick(createBox.x, createBox.y);
  await sleep(600);
  return true;
}

/**
 * Attach reference images: Gemini only exposes hidden <input type=file> nodes
 * after the upload menu is opened, and they are not addressable by accept
 * value, so we tag the image one and drive it through the DOM domain.
 */
async function attachImages(page, files) {
  const list = files.slice(0, 10);
  for (const file of list) {
    if (!fs.existsSync(file)) return { ok: false, error: `reference file not found: ${file}` };
  }

  await page
    .eval(
      `(() => {
        const b = [...document.querySelectorAll('button')].find((x) =>
          /上传和工具|Upload|Add files/i.test(x.getAttribute('aria-label') || ''),
        );
        if (b) b.click();
        return true;
      })()`,
      { timeoutMs: 10000 },
    )
    .catch(() => {});
  await sleep(900);

  const tagged = await page
    .eval(
      `(() => {
        const img = [...document.querySelectorAll('input[type=file]')].find((i) => (i.accept || '').includes('image'));
        if (!img) return false;
        img.setAttribute('data-imagegen', 'attach');
        return true;
      })()`,
      { timeoutMs: 10000 },
    )
    .catch(() => false);
  if (!tagged) return { ok: false, error: 'image input not found' };

  const prevBlobs = await page
    .eval(
      `[...document.images].filter((i) => (i.src || '').startsWith('blob:') || (i.src || '').startsWith('data:image/')).length`,
      { timeoutMs: 5000 },
    )
    .catch(() => 0);

  await page.setFileInput('[data-imagegen="attach"]', list);
  await sleep(1200);
  await page
    .waitFor(
      `(() => {
        const txt = document.body.innerText || '';
        const uploading = /正在上传|uploading/i.test(txt);
        if (uploading) return false;
        const blobs = [...document.images].filter(
          (i) => ((i.src || '').startsWith('blob:') || (i.src || '').startsWith('data:image/')) && i.naturalWidth > 0,
        ).length;
        return blobs >= ${prevBlobs + list.length} || /图片已上传|image uploaded|已上传/i.test(txt);
      })()`,
      {
        timeoutMs: 120000,
        intervalMs: 800,
        label: '图片上传完成',
      },
    )
    .catch(() => {});
  await sleep(1000);
  return { ok: true };
}

function buildEffectivePrompt(prompt, { aspectRatio, transparent } = {}) {
  let out = String(prompt || '').trim();
  if (transparent && !/transparent\s*background|透明背景|alpha\s*channel/i.test(out)) {
    out += ', isolated subject on a pure transparent background, clean alpha channel, no background, no drop shadow backdrop, no checkerboard pattern';
  }
  if (aspectRatio && !new RegExp(aspectRatio.replace(':', '[:：]'), 'i').test(out)) {
    out += `, aspect ratio ${aspectRatio}`;
  }
  return out;
}

/**
 * Fallback export directly from the rendered <img> via an in-page <canvas>.
 * Unlike fetch(blob:), canvas.toDataURL('image/png') is allowed under Gemini's
 * CSP and preserves full RGBA alpha transparency.
 */
async function exportViaCanvas(page, imgSrc, destPath) {
  const b64 = await page.eval(
    `(() => {
      const img = [...document.images].find((i) => i.src === ${JSON.stringify(imgSrc)})
        || [...document.images].filter((i) => i.naturalWidth >= 400).pop();
      if (!img || !img.naturalWidth) return null;
      const c = document.createElement('canvas');
      c.width = img.naturalWidth;
      c.height = img.naturalHeight;
      const ctx = c.getContext('2d');
      ctx.drawImage(img, 0, 0);
      const dataUrl = c.toDataURL('image/png');
      const idx = dataUrl.indexOf(',');
      return idx > 0 ? { b64: dataUrl.slice(idx + 1), w: c.width, h: c.height } : null;
    })()`,
    { timeoutMs: 60000 },
  );
  if (!b64?.b64) throw new Error('canvas export returned empty');
  const buf = Buffer.from(b64.b64, 'base64');
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  fs.writeFileSync(destPath, buf);
  return { path: destPath, bytes: buf.length, via: 'canvas-png', width: b64.w, height: b64.h };
}

export async function generate(page, options = {}) {
  const {
    prompt,
    count = 1,
    aspectRatio,
    transparent = false,
    timeoutMs = 300000,
    outDir = IMAGE_DIR,
    referenceImages = [],
  } = options;

  await page.goto(homeUrl, { timeoutMs: 60000 });
  await sleep(4500);

  if (!(await isLoggedIn(page))) {
    return { ok: false, error: 'NOT_LOGGED_IN', message: 'Gemini 未登录，先调用 image_login。' };
  }

  await ensureImageToolSelected(page).catch(() => false);

  if (referenceImages.length) {
    const attached = await attachImages(page, referenceImages);
    if (!attached.ok) {
      return { ok: false, error: 'REFERENCE_UPLOAD_FAILED', message: `参考图上传失败：${attached.error}` };
    }
  }

  const before = new Set(
    (await page.images({ minWidth: 200 }).catch(() => []))
      .map((i) => i.src),
  );

  const effectivePrompt = buildEffectivePrompt(prompt, { aspectRatio, transparent });
  await page.setValueExec(COMPOSER, effectivePrompt);
  await sleep(800);

  if (!(await clickSend(page))) {
    return { ok: false, error: 'COMPOSER_NOT_READY', message: '没找到 Gemini 的发送按钮。' };
  }
  const submittedAt = Date.now();

  let found = [];
  const started = Date.now();
  let tail = '';
  while (Date.now() - started < timeoutMs) {
    await sleep(3000);
    const status = await page
      .eval(
        `(() => {
          const text = document.body.innerText || '';
          const generating = /正在使用.*生成图片|Generating image|Creating image/i.test(text);
          const imgs = [...document.images].filter((i) => i.naturalWidth >= 200).map((i) => ({
            src: i.src,
            w: i.naturalWidth,
            h: i.naturalHeight,
            dw: Math.round(i.getBoundingClientRect().width),
            alt: i.alt || '',
          }));
          return { generating, imgs, tail: text.slice(-220) };
        })()`,
        { timeoutMs: 15000 },
      )
      .catch(() => ({ generating: false, imgs: [], tail: '' }));

    tail = status.tail || '';
    const fresh = (status.imgs || []).filter(
      (i) =>
        !before.has(i.src) &&
        i.w >= 400 &&
        (i.dw || 0) >= 280 &&
        !/所上传图片的预览图|uploaded image/i.test(i.alt || ''),
    );
    if (fresh.length && !status.generating) {
      found = fresh;
      break;
    }
    if (/无法生成|无法创建|出了点问题|try again later/i.test(tail)) break;
  }

  if (!found.length) {
    return {
      ok: false,
      error: 'NO_IMAGE',
      message: `等了 ${Math.round(timeoutMs / 1000)}s 没等到图片。`,
      tail: tail.slice(-160),
      elapsedMs: Date.now() - submittedAt,
    };
  }

  // Wait briefly for Gemini's floating toolbar & download handler to finish binding.
  await sleep(1500);

  const files = [];
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');

  // Scroll the generated image into view and hover it so the toolbar is active.
  await page
    .eval(
      `(() => {
        const img = [...document.images].find((i) => i.src === ${JSON.stringify(found[0].src)});
        if (img) img.scrollIntoView({ block: 'center' });
      })()`,
      { timeoutMs: 5000 },
    )
    .catch(() => {});
  await sleep(500);

  const dlBtn = await page
    .waitFor(
      `(() => {
        const b = [...document.querySelectorAll('button[aria-label]')].find((x) => {
          const a = x.getAttribute('aria-label') || '';
          return x.offsetParent && /下载完整尺寸|Download full/i.test(a);
        });
        if (!b) return null;
        const r = b.getBoundingClientRect();
        return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
      })()`,
      { timeoutMs: 10000, intervalMs: 500, label: '下载完整尺寸按钮' },
    )
    .catch(() => null);

  if (dlBtn && page.browser) {
    const waiting = page.browser.waitForDownload(35000);
    await page.mouseClick(dlBtn.x, dlBtn.y);
    try {
      const dl = await waiting;
      if (dl.state === 'completed' && dl.filePath) {
        const real = sniffImageExt(dl.filePath) || 'png';
        const dest = path.join(outDir, `${id}-${stamp}-1.${real}`);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.copyFileSync(dl.filePath, dest);
        try { fs.unlinkSync(dl.filePath); } catch {}
        files.push({
          path: dest,
          bytes: fs.statSync(dest).size,
          via: 'download-button',
          width: found[0].w,
          height: found[0].h,
          alpha: real === 'png' ? hasAlphaChannel(dest) : false,
        });
      }
    } catch {
      // Fall through to canvas / blob fallback below
    }
  }

  // Fallback 1: in-page canvas PNG export (works under CSP and preserves RGBA alpha).
  if (!files.some((f) => f.path)) {
    for (let i = 0; i < Math.min(found.length, Math.max(count, 1)); i++) {
      const img = found[i];
      const dest = path.join(outDir, `${id}-${stamp}-${i + 1}.png`);
      try {
        const saved = await exportViaCanvas(page, img.src, dest);
        saved.alpha = hasAlphaChannel(saved.path);
        files.push(saved);
      } catch (canvasErr) {
        try {
          const saved = await downloadImage(img.src, dest, { page, referer: homeUrl });
          const real = sniffImageExt(saved.path);
          if (real && real !== 'png') {
            const fixed = saved.path.replace(/\.[a-z0-9]+$/i, `.${real}`);
            fs.renameSync(saved.path, fixed);
            saved.path = fixed;
          }
          saved.alpha = real === 'png' ? hasAlphaChannel(saved.path) : false;
          files.push({ ...saved, width: img.w, height: img.h, source: img.src.slice(0, 60) });
        } catch (err) {
          files.push({ error: String(err.message || canvasErr.message || err), source: img.src.slice(0, 60) });
        }
      }
    }
  }

  const ok = files.some((f) => f.path && !f.error);
  return {
    ok,
    ...(!ok
      ? {
          error: 'DOWNLOAD_FAILED',
          message: files.map((f) => f.error).filter(Boolean).join('; ') || '图片下载失败',
        }
      : {}),
    provider: id,
    model: 'Nano Banana 3',
    hasWatermark,
    files,
    elapsedMs: Date.now() - submittedAt,
    pageUrl: await page.url().catch(() => ''),
  };
}

export async function recon(page) {
  if (!/gemini\.google\.com/.test(await page.url())) await page.goto(homeUrl, { timeoutMs: 60000 });
  await sleep(3000);
  return page.eval(
    `(() => ({
      url: location.href,
      title: document.title,
      editors: [...document.querySelectorAll(${JSON.stringify(COMPOSER)})].map((e) => ({ visible: !!e.offsetParent, h: Math.round(e.getBoundingClientRect().height) })),
      buttons: [...document.querySelectorAll('button[aria-label]')].map((b) => b.getAttribute('aria-label')).slice(0, 14),
      images: [...document.images].filter((i) => i.naturalWidth >= 200).map((i) => ({ w: i.naturalWidth, h: i.naturalHeight, src: i.src.slice(0, 40) })).slice(-3),
    }))()`,
    { timeoutMs: 20000 },
  );
}

export default { id, label, origin, homeUrl, loginUrl, hasWatermark, isLoggedIn, ensureLoggedIn, generate, recon };
