#!/usr/bin/env node
/**
 * Interactive control of the already-running browser, for building/repairing
 * a provider adapter step by step:
 *
 *   node src/ctl.mjs shot /tmp/x.png
 *   node src/ctl.mjs eval "document.title"
 *   node src/ctl.mjs click 885 622
 *   node src/ctl.mjs type "一只柴犬"
 *   node src/ctl.mjs key Enter
 *
 * It attaches to whatever Chrome/Obscura is already listening on the CDP port;
 * it never starts or stops a browser.
 */

import fs from 'node:fs';
import { CDP, Page, sleep } from './cdp.js';

const PORT = Number(process.env.IMAGEGEN_CDP_PORT || 9333);
const base = `http://127.0.0.1:${PORT}`;
let argv = process.argv.slice(2);
let tabHint = process.env.TAB || '';
argv = argv.filter((a) => {
  if (a.startsWith('--tab=')) { tabHint = a.slice(6); return false; }
  return true;
});
const [cmd, ...args] = argv;

const ver = await fetch(`${base}/json/version`).then((r) => r.json()).catch(() => null);
if (!ver) {
  console.error(`No browser on ${base}. Start one first: node src/cli.js doctor`);
  process.exit(1);
}
const cdp = await CDP.connect(ver.webSocketDebuggerUrl);
const targets = await fetch(`${base}/json/list`).then((r) => r.json());
const pages = targets.filter((t) => t.type === 'page' && !t.url.startsWith('devtools:'));
const target = tabHint
  ? pages.find((t) => t.url.toLowerCase().includes(tabHint.toLowerCase()) || t.title.toLowerCase().includes(tabHint.toLowerCase()))
  : pages[0];
if (tabHint && !target) {
  console.error('No tab matching', tabHint);
  process.exit(1);
}
if (!target) throw new Error('no page target');
const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: target.id, flatten: true });
const page = new Page(cdp, { targetId: target.id, sessionId });
await page.enable();

switch (cmd) {
  case 'shot': {
    const file = args[0] || '/tmp/ctl.png';
    fs.writeFileSync(file, await page.screenshot());
    console.log('saved', file);
    break;
  }
  case 'eval': {
    const out = await page.eval(args.join(' '), { timeoutMs: 30000 }).catch((e) => `ERR ${e.message}`);
    console.log(typeof out === 'string' ? out : JSON.stringify(out, null, 1));
    break;
  }
  case 'click': {
    await page.mouseClick(Number(args[0]), Number(args[1]));
    await sleep(1200);
    console.log('clicked', args[0], args[1]);
    break;
  }
  case 'type': {
    await page.cdp.send('Input.insertText', { text: args.join(' ') }, { sessionId });
    await sleep(300);
    console.log('typed');
    break;
  }
  case 'keytext': {
    const text = args.join(' ');
    for (const ch of text) {
      await page.cdp.send('Input.dispatchKeyEvent', { type: 'char', text: ch, unmodifiedText: ch, key: ch }, { sessionId });
    }
    await sleep(300);
    console.log('typed', text.length, 'chars');
    break;
  }
  case 'key': {
    await page.pressKey(args[0] || 'Enter');
    await sleep(500);
    console.log('key', args[0]);
    break;
  }
  case 'cookies': {
    const list = await page.cookies();
    console.log(JSON.stringify(list.filter((c) => /session|sid|passport|uid/i.test(c.name)).map((c) => ({ name: c.name, domain: c.domain, exp: c.expires })), null, 1));
    break;
  }
  case 'newtab': {
    const created = await cdp.send('Target.createTarget', { url: args[0] || 'about:blank' });
    console.log('opened', created.targetId);
    break;
  }
  case 'tabs': {
    const list = await fetch(`${base}/json/list`).then((r) => r.json());
    for (const t of list.filter((x) => x.type === 'page')) console.log(t.id, '|', t.url.slice(0, 90), '|', t.title.slice(0, 30));
    break;
  }
  case 'goto': {
    await page.goto(args[0], { timeoutMs: 60000 });
    await sleep(2000);
    console.log('at', await page.url());
    break;
  }
  default:
    console.log('Usage: node src/ctl.mjs <shot|eval|click|type|key|goto> [args]');
}
cdp.close();
process.exit(0);
