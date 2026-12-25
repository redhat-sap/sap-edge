// SPDX-FileCopyrightText: 2026 SAP edge team
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { chromium } from 'playwright';
import { fillRegistration, reviewRegistration } from './registration.mjs';

let browser;
before(async () => {
  browser = await chromium.launch({ headless: true, channel: process.env.SAP_BROWSER_TEST_CHANNEL || undefined });
});
after(async () => { await browser?.close(); });

// Exercise the real browser against an isolated wizard. No SAP or cluster access.
// lostStep2Clicks / lostRestrictedClicks: clicks ignored first, like a click during a UI5 redraw.
async function fixture(existing = '', { lostStep2Clicks = 0, lostRestrictedClicks = 0 } = {}) {
  const page = await browser.newPage();
  page.setDefaultTimeout(3000);
  await page.setContent(`
    <label>Search by Edge Node name<input type="search"></label>
    <div role="grid" aria-label="All Edge Nodes">Name<span>${existing}</span></div>
    <button id="add">Add</button>
    <section id="details" hidden>
      <label>Edge Node Name<input id="node"></label>
      <label>Main Namespace<input id="namespace"></label>
      <label><input type="checkbox" id="restricted">Restricted Access to Kubernetes Cluster</label>
      <label><input type="checkbox" id="ha">High Availability Mode</label>
      <label><input type="checkbox" id="connector">External Cloud Connector</label>
      <button id="step2">Step 2</button>
    </section>
    <section id="registry" hidden>
      <label><input type="checkbox" id="replicate">Replicate Container Images</label>
      <label>Local Container Registry URL<input id="registry-url"></label>
      <label>Username<input id="registry-username"></label>
      <label>Password<input id="registry-password" type="password"></label>
      <label><input type="checkbox" id="non-trusted">Non-Trusted Certificate</label>
      <input id="ca-file" type="file" aria-label="Certificate with Public Key" role="button">
      <button id="step3">Step 3</button>
    </section>
    <section id="proxy" hidden>
      <label><input type="checkbox" id="proxy-enabled">Enable HTTP Proxy</label>
      <button id="review">Review</button>
    </section>
    <section id="summary" hidden><h2>Configuration Review</h2><button id="submit">Add Edge Node</button></section>
    <output id="submitted">false</output>
    <script>
      let lostRestrictedClicks = ${lostRestrictedClicks};
      document.getElementById('restricted').addEventListener('click', (event) => {
        if (lostRestrictedClicks > 0) { lostRestrictedClicks--; event.preventDefault(); }
      }, true);
      let lostStep2Clicks = ${lostStep2Clicks};
      document.getElementById('step2').addEventListener('click', (event) => {
        if (lostStep2Clicks > 0) { lostStep2Clicks--; event.stopImmediatePropagation(); }
      }, true);
      for (const [button, section] of [['add','details'],['step2','registry'],['step3','proxy'],['review','summary']]) {
        document.getElementById(button).addEventListener('click', () => setTimeout(() => {
          document.getElementById(section).hidden = false;
        }, 75));
      }
      document.getElementById('submit').onclick = () => document.getElementById('submitted').textContent = 'true';
    </script>`);
  return page;
}

test('fills a restricted registration through review without submitting', async () => {
  const page = await fixture();
  try {
    await reviewRegistration(page, { clusterName: 'hcp-demo', highAvailability: true });
    assert.equal(await page.locator('#node').inputValue(), 'hcp-demo');
    assert.equal(await page.locator('#namespace').inputValue(), 'edgelm');
    assert.equal(await page.locator('#restricted').isChecked(), true);
    assert.equal(await page.locator('#ha').isChecked(), true);
    assert.equal(await page.locator('#summary').isVisible(), true);
    assert.equal(await page.locator('#submitted').innerText(), 'false');
  } finally { await page.close(); }
});

test('stops when the requested node exists', async () => {
  const page = await fixture('hcp-demo');
  try {
    await assert.rejects(reviewRegistration(page, { clusterName: 'hcp-demo' }), /already exists/);
    assert.equal(await page.locator('#details').isVisible(), false);
    assert.equal(await page.locator('#submitted').innerText(), 'false');
  } finally { await page.close(); }
});

test('clicks a wizard step again when the first click got lost', async () => {
  const page = await fixture('', { lostStep2Clicks: 1 });
  try {
    await reviewRegistration(page, { clusterName: 'hcp-demo' });
    assert.equal(await page.locator('#registry').isVisible(), true);
    assert.equal(await page.locator('#summary').isVisible(), true);
    assert.equal(await page.locator('#submitted').innerText(), 'false');
  } finally { await page.close(); }
});

test('stops with a named step when the wizard never continues', async () => {
  const page = await fixture('', { lostStep2Clicks: 99 });
  try {
    await assert.rejects(reviewRegistration(page, { clusterName: 'hcp-demo' }), /did not continue after "Step 2"/);
    assert.equal(await page.locator('#submitted').innerText(), 'false');
  } finally { await page.close(); }
});

test('clicks a checkbox again when the first click did not toggle it', async () => {
  const page = await fixture('', { lostRestrictedClicks: 1 });
  try {
    await reviewRegistration(page, { clusterName: 'hcp-demo' });
    assert.equal(await page.locator('#restricted').isChecked(), true);
    assert.equal(await page.locator('#summary').isVisible(), true);
  } finally { await page.close(); }
});

test('stops with the checkbox name when it never toggles', async () => {
  const page = await fixture('', { lostRestrictedClicks: 99 });
  try {
    await assert.rejects(reviewRegistration(page, { clusterName: 'hcp-demo' }), /checkbox "Restricted Access to Kubernetes Cluster" did not change/);
    assert.equal(await page.locator('#registry').isVisible(), false);
  } finally { await page.close(); }
});

test('fillRegistration fills a custom Main Namespace when supplied', async () => {
  const page = await fixture();
  try {
    await fillRegistration(page, { clusterName: 'hcp-mixed-1', mainNamespace: 'edgelm-1' });
    assert.equal(await page.locator('#node').inputValue(), 'hcp-mixed-1');
    assert.equal(await page.locator('#namespace').inputValue(), 'edgelm-1');
    assert.equal(await page.locator('#summary').isVisible(), true);
  } finally { await page.close(); }
});

test('fillRegistration leaves Non-Trusted Certificate unchecked for trusted registry without CA file', async () => {
  const page = await fixture();
  try {
    await fillRegistration(page, {
      clusterName: 'roks-demo',
      registry: { server: 'de.icr.io', namespace: 'roks-demo', username: 'iamapikey', password: 'secret' },
    });
    assert.equal(await page.locator('#replicate').isChecked(), true);
    assert.equal(await page.locator('#registry-url').inputValue(), 'de.icr.io/roks-demo');
    assert.equal(await page.locator('#registry-username').inputValue(), 'iamapikey');
    assert.equal(await page.locator('#registry-password').inputValue(), 'secret');
    assert.equal(await page.locator('#non-trusted').isChecked(), false);
    assert.equal(await page.locator('#ca-file').evaluate((el) => el.files.length), 0);
  } finally { await page.close(); }
});

test('fillRegistration checks Non-Trusted Certificate and uploads CA file when provided', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sap-reg-test-'));
  const caFile = join(dir, 'registry-ca.crt');
  await writeFile(caFile, '-----BEGIN CERTIFICATE-----\ntest\n-----END CERTIFICATE-----\n');
  const page = await fixture();
  try {
    await fillRegistration(page, {
      clusterName: 'hcp-demo',
      registry: { url: 'quay.example.com/eic', username: 'robot', password: 'secret', caCertificateFile: caFile },
    });
    assert.equal(await page.locator('#replicate').isChecked(), true);
    assert.equal(await page.locator('#registry-url').inputValue(), 'quay.example.com/eic');
    assert.equal(await page.locator('#registry-username').inputValue(), 'robot');
    assert.equal(await page.locator('#registry-password').inputValue(), 'secret');
    assert.equal(await page.locator('#non-trusted').isChecked(), true);
    assert.equal(await page.locator('#ca-file').evaluate((el) => el.files[0]?.name), 'registry-ca.crt');
  } finally {
    await page.close();
    await rm(dir, { recursive: true, force: true });
  }
});
