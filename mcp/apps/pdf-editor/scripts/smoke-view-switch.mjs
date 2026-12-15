// Run after pnpm build: CHROME=/path/to/chrome node --import tsx scripts/smoke-view-switch.mjs
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import puppeteer from 'puppeteer-core';
import { createApp } from '../main.ts';
import { createServer } from '../server.ts';
import { docStore } from '../src/store.ts';

const fixture = await readFile('test/fixtures/sample-onepager.pdf');
const server = createServer();
const client = new Client({ name: 'switch-view', version: '1' });
const [a, b] = InMemoryTransport.createLinkedPair();
await server.connect(b);
await client.connect(a);
const app = createApp().listen(0, '127.0.0.1');
await once(app, 'listening');
const base = `http://127.0.0.1:${app.address().port}`;
let browser;
try {
  browser = await puppeteer.launch({ executablePath: process.env.CHROME, headless: true, dumpio: !!process.env.DEBUG_CHROME, args: ["--no-sandbox", "--disable-gpu"] });
  const [page] = await browser.pages();
  for (const stream of [true, false]) {
    page.on('pageerror', error => console.error(error.message));
    await page.setRequestInterception(true);
    page.on('request', req => {
      const url = req.url();
      // Exercise each mechanism independently. No external services are needed.
      const blocked = (url.startsWith('http') && new URL(url).origin !== base) || (stream ? url.endsWith('/version') : url.includes('/events?'));
      void (blocked ? req.abort() : req.continue());
    });
    const { id } = await docStore.createFromPdf(new Uint8Array(fixture), 'sample.pdf', 'agent');
    const ready = page.waitForResponse(r => r.url().includes(`/docs/${id}/${stream ? 'events?' : 'version'}`) && r.ok());
    const url = `${base}/editor?doc=${id}`;
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    await ready;
    assert.ok(docStore.hasActiveViewer(id));
    const result = await client.callTool({ name: 'open_asset_editor', arguments: { docId: id, convert: true } });
    assert.ok(!result.isError, JSON.stringify(result.content));
    const target = result.structuredContent.docId;
    await page.waitForFunction(() => document.querySelector('#app').hidden && !document.querySelector('#design-app').hidden &&
      document.querySelector('#design-status').textContent === 'Switched to editable layout view');
    assert.ok(await page.evaluate(id => performance.getEntriesByType('resource').some(r => new URL(r.name).pathname.endsWith(`/assets/${id}/background.pdf`)), target));
    console.log(`${stream ? 'SSE' : 'Poll'}: switched to linked layout`);
    await page.goto('about:blank');
    await page.setRequestInterception(false);
    page.removeAllListeners('request');
  }
} finally {
  await browser?.close();
  app.closeAllConnections();
  app.close();
  await client.close();
  await server.close();
}
