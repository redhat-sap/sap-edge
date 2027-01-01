// SPDX-FileCopyrightText: 2026 SAP edge team
// SPDX-License-Identifier: Apache-2.0
// cspell:ignore DBBQAAAAIAA (part of the base64 zip fixture in elm_cli_download_saved)

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { promisify } from 'node:util';
import { chromium } from 'playwright';
import { compareReleaseVersions, elmPages, extractElmNodeId, isAutoVersionSpec, resolveEicVersionPair, resolveHighestEicVersion } from './elm-pages.mjs';

const execFilePromise = promisify(execFile);

let browser;
before(async () => {
  browser = await chromium.launch({ headless: true, channel: process.env.SAP_BROWSER_TEST_CHANNEL || undefined });
});
after(async () => { await browser?.close(); });

async function nodeListFixture(page, nodes = []) {
  await page.setContent(`
    <label>Search by Edge Node name<input type="search"></label>
    <div role="grid" aria-label="All Edge Nodes">
      ${nodes.map((n) => `<div>${n}</div>`).join('')}
    </div>
  `);
}

async function nodePageFixture(page, { status = 'Not Initialized', hasDeploymentsTab = false, url = '#/clusters/4711' }) {
  await page.goto(`about:blank${url}`);
  await page.setContent(`
    <div>Status: ${status}</div>
    ${hasDeploymentsTab ? '<div role="tab">Deployments</div>' : '<div role="tab">Initialize Edge Node</div>'}
  `);
}

async function errorPageFixture(page) {
  await page.goto('about:blank#/errorPage');
  await page.setContent('<button>Sign in again</button>');
}

test('state_absent_when_not_listed', async () => {
  const page = await browser.newPage();
  page.setDefaultTimeout(3000);
  try {
    await nodeListFixture(page, ['other-node']);
    const state = await elmPages.edgeNodeState(page, 'hcp-x');
    assert.equal(state, 'absent');
  } finally { await page.close(); }
});

test('state_added_when_not_initialized', async () => {
  const page = await browser.newPage();
  page.setDefaultTimeout(3000);
  try {
    // Start on list page with the node listed, clicking it opens node page with Not Initialized
    await page.setContent(`
      <label>Search by Edge Node name<input type="search"></label>
      <div role="grid" aria-label="All Edge Nodes">
        <div id="node-row">hcp-x</div>
      </div>
      <script>
        document.getElementById('node-row').onclick = () => {
          // Simulate navigation to node page
          document.body.innerHTML = \`
            <div>Status: Not Initialized</div>
            <div role="tab">Initialize Edge Node</div>
          \`;
        };
      </script>
    `);
    const state = await elmPages.edgeNodeState(page, 'hcp-x');
    assert.equal(state, 'added');
  } finally { await page.close(); }
});

test('state_initialized_on_deployments_tab', async () => {
  const page = await browser.newPage();
  page.setDefaultTimeout(3000);
  try {
    // Start on list page with the node listed, clicking it opens node page with Deployments tab
    await page.setContent(`
      <label>Search by Edge Node name<input type="search"></label>
      <div role="grid" aria-label="All Edge Nodes">
        <div id="node-row">hcp-x</div>
      </div>
      <script>
        document.getElementById('node-row').onclick = () => {
          // Simulate navigation to initialized node page
          document.body.innerHTML = \`
            <div role="tab">Deployments</div>
            <div role="tab">Configuration</div>
          \`;
        };
      </script>
    `);
    const state = await elmPages.edgeNodeState(page, 'hcp-x');
    assert.equal(state, 'initialized');
  } finally { await page.close(); }
});

test('state_added_when_initialize_tab_visible_alongside_hidden_deployments', async () => {
  const page = await browser.newPage();
  page.setDefaultTimeout(3000);
  try {
    await page.setContent(`
      <div role="tab">Initialize Edge Node</div>
      <div role="tab" style="display: none">Deployments</div>
    `);
    const state = await elmPages.edgeNodeState(page, 'hcp-x');
    assert.equal(state, 'added');
  } finally { await page.close(); }
});

test('state_added_when_initialize_is_button_and_sidebar_has_deployments_tab', async () => {
  const page = await browser.newPage();
  page.setDefaultTimeout(3000);
  try {
    await page.setContent(`
      <nav><div role="tab">Deployments</div></nav>
      <div role="grid" aria-label="All Edge Nodes">
        <div id="node-row">hcp-x</div>
      </div>
      <div id="detail"></div>
      <script>
        document.getElementById('node-row').onclick = () => {
          setTimeout(() => {
            document.getElementById('detail').innerHTML = \`
              <button>Initialize Edge Node</button>
              <button>Configuration</button>
              <button>Download Kubernetes Resources</button>
            \`;
          }, 200);
        };
      </script>
    `);
    const state = await elmPages.edgeNodeState(page, 'hcp-x');
    assert.equal(state, 'added');
  } finally { await page.close(); }
});

test('state_returns_unknown_status_text', async () => {
  const page = await browser.newPage();
  page.setDefaultTimeout(3000);
  try {
    // Already on node page (no list table)
    await page.setContent(`
      <div>Status: Initializing</div>
      <div role="tab">Initialize Edge Node</div>
    `);
    const state = await elmPages.edgeNodeState(page, 'hcp-x');
    assert.equal(state, 'Initializing');
  } finally { await page.close(); }
});

test('state_waits_for_async_ui5_edge_nodes_table_before_returning_absent', async () => {
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  try {
    await page.setContent(`
      <div role="region" aria-label="List" class="sapMList">
        <h3 id="edge-nodes-hdr">All Edge Nodes</h3>
        <input type="search" placeholder="Search by Edge Node name" aria-label="Search by Edge Node name" />
        <table role="grid" aria-labelledby="edge-nodes-hdr">
          <tbody id="nodes-body">
            <tr class="sapMListTblRow sapMListTblRowNoData sapMLIB" role="row">
              <td role="gridcell">No available data</td>
            </tr>
          </tbody>
        </table>
      </div>
      <div id="detail"></div>
      <script>
        setTimeout(() => {
          const tbody = document.getElementById('nodes-body');
          tbody.innerHTML = \`
            <tr id="node-row" class="sapMListTblRow sapMLIB sapMLIBTypeNavigation" role="row">
              <td role="gridcell"><span>hcp-x</span></td>
              <td role="gridcell"><button aria-label="Navigation"></button></td>
            </tr>
          \`;
          document.getElementById('node-row').onclick = () => {
            document.getElementById('detail').innerHTML = '<div role="tab">Deployments</div><div role="tab">Configuration</div>';
          };
        }, 400);
      </script>
    `);
    const state = await elmPages.edgeNodeState(page, 'hcp-x', { emptySettleMs: 1200, pollMs: 50 });
    assert.equal(state, 'initialized');
  } finally { await page.close(); }
});

test('state_waits_for_busy_ui5_table_then_returns_absent_when_other_nodes_load', async () => {
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  try {
    await page.setContent(`
      <div role="region" aria-label="List" class="sapMList">
        <div id="busy" class="sapUiLocalBusyIndicator" style="width:20px;height:20px">Loading</div>
        <h3 id="edge-nodes-hdr">All Edge Nodes</h3>
        <input type="search" placeholder="Search by Edge Node name" aria-label="Search by Edge Node name" />
        <table role="grid" aria-labelledby="edge-nodes-hdr">
          <tbody id="nodes-body"></tbody>
        </table>
      </div>
      <script>
        setTimeout(() => {
          document.getElementById('busy').remove();
          document.getElementById('nodes-body').innerHTML = \`
            <tr class="sapMListTblRow sapMLIB sapMLIBTypeNavigation" role="row">
              <td role="gridcell"><span>other-node</span></td>
            </tr>
          \`;
        }, 300);
      </script>
    `);
    const state = await elmPages.edgeNodeState(page, 'hcp-x', { emptySettleMs: 300, pollMs: 50 });
    assert.equal(state, 'absent');
  } finally { await page.close(); }
});

test('state_returns_absent_when_ui5_table_stays_empty_after_settle', async () => {
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  try {
    await page.setContent(`
      <div role="region" aria-label="List" class="sapMList">
        <h3 id="edge-nodes-hdr">All Edge Nodes</h3>
        <input type="search" placeholder="Search by Edge Node name" aria-label="Search by Edge Node name" />
        <table role="grid" aria-labelledby="edge-nodes-hdr">
          <tbody>
            <tr class="sapMListTblRow sapMListTblRowNoData sapMLIB" role="row">
              <td role="gridcell">No available data</td>
            </tr>
          </tbody>
        </table>
      </div>
    `);
    const state = await elmPages.edgeNodeState(page, 'hcp-x', { emptySettleMs: 300, pollMs: 50 });
    assert.equal(state, 'absent');
  } finally { await page.close(); }
});

test('state_finds_node_via_searchbox_when_hidden_from_initial_ui5_rows', async () => {
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  try {
    await page.setContent(`
      <div role="region" aria-label="List" class="sapMList">
        <h3 id="edge-nodes-hdr">All Edge Nodes</h3>
        <input id="node-search" type="search" placeholder="Search by Edge Node name" aria-label="Search by Edge Node name" />
        <table role="grid" aria-labelledby="edge-nodes-hdr">
          <tbody id="nodes-body">
            <tr class="sapMListTblRow sapMLIB sapMLIBTypeNavigation" role="row">
              <td role="gridcell"><span>other-node</span></td>
            </tr>
          </tbody>
        </table>
      </div>
      <div id="detail"></div>
      <script>
        const search = document.getElementById('node-search');
        const render = (val) => {
          const tbody = document.getElementById('nodes-body');
          if (val === 'hcp-x') {
            tbody.innerHTML = \`
              <tr id="node-row" class="sapMListTblRow sapMLIB sapMLIBTypeNavigation" role="row">
                <td role="gridcell"><span>hcp-x</span></td>
              </tr>
            \`;
            document.getElementById('node-row').onclick = () => {
              document.getElementById('detail').innerHTML = '<div role="tab">Deployments</div><div role="tab">Configuration</div>';
            };
          } else {
            tbody.innerHTML = \`
              <tr class="sapMListTblRow sapMLIB sapMLIBTypeNavigation" role="row">
                <td role="gridcell"><span>other-node</span></td>
              </tr>
            \`;
          }
        };
        search.addEventListener('input', (e) => render(e.target.value));
      </script>
    `);
    const state = await elmPages.edgeNodeState(page, 'hcp-x', { emptySettleMs: 300, pollMs: 50 });
    assert.equal(state, 'initialized');
  } finally { await page.close(); }
});

test('elm_id_from_node_url', async () => {
  const page = await browser.newPage();
  page.setDefaultTimeout(3000);
  try {
    await page.goto('about:blank#/clusters/4711');
    await page.setContent('<div>node page</div>');
    const id = await elmPages.edgeNodeElmId(page);
    assert.equal(id, '4711');
  } finally { await page.close(); }
});

test('add_submits_registration', async () => {
  const page = await browser.newPage();
  page.setDefaultTimeout(3000);
  try {
    await page.setContent(`
      <button id="add">Add</button>
      <section id="details" hidden>
        <div aria-label="Step1 Edge Node Details">
          <label>Edge Node Name<input id="node"></label>
          <label>Main Namespace<input id="namespace"></label>
          <label><input type="checkbox" id="restricted">Restricted Access to Kubernetes Cluster</label>
          <label><input type="checkbox" id="ha">High Availability Mode</label>
          <label><input type="checkbox" id="connector">External Cloud Connector</label>
        </div>
        <button id="step2">Step 2</button>
      </section>
      <section id="registry" hidden>
        <label><input type="checkbox" id="replicate">Replicate Container Images</label>
        <button id="step3">Step 3</button>
      </section>
      <section id="proxy" hidden>
        <label><input type="checkbox" id="proxy-cb">Enable HTTP Proxy</label>
        <button id="review">Review</button>
      </section>
      <section id="summary" hidden>
        <h2>Configuration Review</h2>
        <button id="submit">Add Edge Node</button>
      </section>
      <output id="submitted">false</output>
      <script>
        document.getElementById('add').onclick = () => setTimeout(() => document.getElementById('details').hidden = false, 50);
        document.getElementById('step2').onclick = () => setTimeout(() => document.getElementById('registry').hidden = false, 50);
        document.getElementById('step3').onclick = () => setTimeout(() => document.getElementById('proxy').hidden = false, 50);
        document.getElementById('review').onclick = () => setTimeout(() => document.getElementById('summary').hidden = false, 50);
        // Like ELM: the node page opens only after the save
        document.getElementById('submit').onclick = () => {
          document.getElementById('submitted').textContent = 'true';
          setTimeout(() => { location.hash = '#/clusters/1121'; }, 300);
        };
      </script>
    `);
    await elmPages.addEdgeNode(page, { clusterName: 'hcp-x', highAvailability: false });
    assert.equal(await elmPages.edgeNodeElmId(page, { timeoutMs: 0 }), '1121');
    assert.equal(await page.locator('#node').inputValue(), 'hcp-x');
    assert.equal(await page.locator('#namespace').inputValue(), 'edgelm');
    assert.equal(await page.locator('#restricted').isChecked(), true);
    assert.equal(await page.locator('#ha').isChecked(), false);
    assert.equal(await page.locator('#replicate').isChecked(), false);
    assert.equal(await page.locator('#submitted').innerText(), 'true');
  } finally { await page.close(); }
});

test('add_stops_when_the_node_page_does_not_open', async () => {
  const page = await browser.newPage();
  page.setDefaultTimeout(3000);
  try {
    await page.setContent(`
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
        <button id="step3">Step 3</button>
      </section>
      <section id="proxy" hidden>
        <label><input type="checkbox" id="proxy-cb">Enable HTTP Proxy</label>
        <button id="review">Review</button>
      </section>
      <section id="summary" hidden>
        <h2>Configuration Review</h2>
        <button id="submit">Add Edge Node</button>
      </section>
      <script>
        for (const [button, section] of [['add','details'],['step2','registry'],['step3','proxy'],['review','summary']]) {
          document.getElementById(button).onclick = () => setTimeout(() => document.getElementById(section).hidden = false, 50);
        }
      </script>
    `);
    await assert.rejects(
      elmPages.addEdgeNode(page, { clusterName: 'hcp-x', nodePageTimeoutMs: 500 }),
      /did not open the new Edge Node page/,
    );
  } finally { await page.close(); }
});

test('elm_id_waits_for_the_node_page', async () => {
  const page = await browser.newPage();
  try {
    await page.setContent('<div>saving</div><script>setTimeout(() => { location.hash = "#/clusters/77"; }, 300);</script>');
    assert.equal(await elmPages.edgeNodeElmId(page, { timeoutMs: 3000 }), '77');
    await page.setContent('<div>list</div>');
    await page.goto('about:blank#/list');
    await assert.rejects(elmPages.edgeNodeElmId(page, { timeoutMs: 200 }), /Cannot extract ELM node ID/);
  } finally { await page.close(); }
});

test('add_with_registry_fills_replication', async () => {
  const page = await browser.newPage();
  page.setDefaultTimeout(3000);
  const testCert = join(tmpdir(), `test-cert-${Date.now()}.pem`);
  await writeFile(testCert, 'fake-ca-cert\n');
  try {
    await page.setContent(`
      <button id="add">Add</button>
      <section id="details" hidden>
        <div aria-label="Step1 Edge Node Details">
          <label>Edge Node Name<input id="node"></label>
          <label>Main Namespace<input id="namespace"></label>
          <label><input type="checkbox" id="restricted">Restricted Access to Kubernetes Cluster</label>
          <label><input type="checkbox" id="ha">High Availability Mode</label>
          <label><input type="checkbox" id="connector">External Cloud Connector</label>
        </div>
        <button id="step2">Step 2</button>
      </section>
      <section id="registry" hidden>
        <label><input type="checkbox" id="replicate">Replicate Container Images</label>
        <label>Local Container Registry URL<input id="url"></label>
        <label>Username<input id="user"></label>
        <label>Password<input id="pass" type="password"></label>
        <label><input type="checkbox" id="untrusted">Non-Trusted Certificate</label>
        <input type="file" id="cert-upload" role="button" aria-label="Certificate with Public Key">
        <button id="step3">Step 3</button>
      </section>
      <section id="proxy" hidden>
        <label><input type="checkbox" id="proxy-cb">Enable HTTP Proxy</label>
        <button id="review">Review</button>
      </section>
      <section id="summary" hidden>
        <h2>Configuration Review</h2>
        <a href="#">Edit</a>
        <button id="submit">Add Edge Node</button>
      </section>
      <output id="submitted">false</output>
      <output id="cert-name"></output>
      <script>
        // Like ELM: a used step button disappears, and Configuration Review replaces the wizard
        // (Edit links only, no step buttons).
        const show = (id) => document.getElementById(id).hidden = false;
        const hide = (...ids) => ids.forEach((id) => document.getElementById(id).hidden = true);
        document.getElementById('add').onclick = () => setTimeout(() => show('details'), 50);
        document.getElementById('step2').onclick = () => setTimeout(() => { hide('step2'); show('registry'); }, 50);
        document.getElementById('step3').onclick = () => setTimeout(() => { hide('step3'); show('proxy'); }, 50);
        document.getElementById('review').onclick = () => setTimeout(() => { hide('details', 'registry', 'proxy'); show('summary'); }, 50);
        // Like ELM: the node page opens only after the save
        document.getElementById('submit').onclick = () => {
          document.getElementById('submitted').textContent = 'true';
          setTimeout(() => { location.hash = '#/clusters/1121'; }, 300);
        };
        document.getElementById('cert-upload').addEventListener('input', (e) => {
          if (e.target.files?.[0]) document.getElementById('cert-name').textContent = e.target.files[0].name;
        });
      </script>
    `);
    await elmPages.addEdgeNode(page, {
      clusterName: 'hcp-x',
      highAvailability: true,
      registry: {
        url: 'quay.example.com/repo',
        username: 'test-user',
        password: 'test-pass',
        caCertificateFile: testCert,
      },
    });
    assert.equal(await page.locator('#replicate').isChecked(), true);
    assert.equal(await page.locator('#url').inputValue(), 'quay.example.com/repo');
    assert.equal(await page.locator('#user').inputValue(), 'test-user');
    assert.equal(await page.locator('#pass').inputValue(), 'test-pass');
    assert.equal(await page.locator('#untrusted').isChecked(), true);
    assert.match(await page.locator('#cert-name').innerText(), /test-cert.*\.pem/);
    assert.equal(await page.locator('#submitted').innerText(), 'true');
  } finally { await page.close(); }
});

test('elm_zip_downloaded_and_confirmed', async () => {
  const page = await browser.newPage();
  page.setDefaultTimeout(3000);
  const dir = await mkdtemp(join(tmpdir(), 'elm-zip-test-'));
  const expectedContent = 'fake-elm-zip-content-12345';
  try {
    await page.setContent(`
      <label><input type="checkbox" id="confirm">I confirm that I have downloaded and applied resources.</label>
      <button id="download-btn">Download Kubernetes Resources</button>
      <dialog id="dialog" hidden>
        <button id="download-action" title="Default Action">Download</button>
      </dialog>
      <button id="next">Next Step</button>
      <output id="next-clicked">false</output>
      <script>
        document.getElementById('download-btn').onclick = () => {
          const dialog = document.getElementById('dialog');
          dialog.hidden = false;
          dialog.style.display = 'block';
        };
        document.getElementById('download-action').onclick = () => {
          // Trigger a real download using data URI
          const content = 'fake-elm-zip-content-12345';
          const base64 = btoa(content);
          const a = document.createElement('a');
          a.href = 'data:application/zip;base64,' + base64;
          a.download = 'restricted-resources-Edge_Lifecycle_Management-1.65.0.zip';
          document.body.appendChild(a);
          a.click();
          document.body.removeChild(a);
        };
        document.getElementById('next').onclick = () => document.getElementById('next-clicked').textContent = 'true';
      </script>
    `);

    const zipPath = await elmPages.downloadElmZip(page, { clusterName: 'hcp-x', dir });

    assert.match(zipPath, /restricted-resources-Edge_Lifecycle_Management-.*\.zip$/);
    const fileContent = await readFile(zipPath, 'utf8');
    assert.equal(fileContent, expectedContent);
    assert.equal(await page.locator('#confirm').isChecked(), true);
    assert.equal(await page.locator('#next-clicked').innerText(), 'true');
  } finally {
    await page.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('elm_zip_confirm_matches_ui5_pseudo_element_label', async () => {
  const page = await browser.newPage();
  page.setDefaultTimeout(3000);
  const dir = await mkdtemp(join(tmpdir(), 'elm-zip-ui5-test-'));
  try {
    await page.setContent(`
      <style>.sapMLabelColonAndRequired::after { content: "*"; }</style>
      <div id="confirm" role="checkbox" aria-checked="false" aria-labelledby="confirm-label" tabindex="0" style="display: inline-block;">
        <label id="confirm-label"><bdi>I confirm that I have downloaded and applied resources.</bdi><span class="sapMLabelColonAndRequired"></span></label>
      </div>
      <button id="download-btn">Download Kubernetes Resources</button>
      <dialog id="dialog" hidden>
        <button id="download-action" title="Default Action">Download</button>
      </dialog>
      <button id="next">Next Step</button>
      <output id="next-clicked">false</output>
      <script>
        const confirmBox = document.getElementById('confirm');
        confirmBox.onclick = () => {
          confirmBox.setAttribute('aria-checked', confirmBox.getAttribute('aria-checked') === 'true' ? 'false' : 'true');
        };
        document.getElementById('download-btn').onclick = () => {
          const dialog = document.getElementById('dialog');
          dialog.hidden = false;
          dialog.style.display = 'block';
        };
        document.getElementById('download-action').onclick = () => {
          const a = document.createElement('a');
          a.href = 'data:application/zip;base64,' + btoa('fake-elm-zip');
          a.download = 'restricted-resources-Edge_Lifecycle_Management-1.65.0.zip';
          document.body.appendChild(a);
          a.click();
          document.body.removeChild(a);
        };
        document.getElementById('next').onclick = () => { document.getElementById('next-clicked').textContent = 'true'; };
      </script>
    `);

    const zipPath = await elmPages.downloadElmZip(page, { clusterName: 'hcp-x', dir });
    assert.match(zipPath, /restricted-resources-Edge_Lifecycle_Management-.*\.zip$/);
    assert.equal(await page.locator('#confirm').getAttribute('aria-checked'), 'true');
    assert.equal(await page.locator('#next-clicked').innerText(), 'true');
  } finally {
    await page.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('elm_zip_checks_confirm_before_download_and_handles_auto_advance', async () => {
  const page = await browser.newPage();
  page.setDefaultTimeout(3000);
  const dir = await mkdtemp(join(tmpdir(), 'elm-zip-advance-test-'));
  try {
    await page.setContent(`
      <section id="prerequisites">
        <div id="confirm" role="checkbox" aria-checked="false" aria-labelledby="confirm-label" tabindex="0" style="display: inline-block;">
          <label id="confirm-label"><bdi>I confirm that I have downloaded and applied resources.</bdi></label>
        </div>
        <button id="download-btn">Download Kubernetes Resources</button>
        <button id="next" disabled>Next Step</button>
      </section>
      <section id="cloud-connector" hidden>
        <label>Context Password<input id="password" type="password"></label>
      </section>
      <dialog id="dialog" hidden>
        <button id="download-action" title="Default Action">Download</button>
      </dialog>
      <output id="events"></output>
      <script>
        const events = [];
        const record = (name) => {
          events.push(name);
          document.getElementById('events').textContent = JSON.stringify(events);
        };
        const confirmBox = document.getElementById('confirm');
        confirmBox.onclick = () => {
          confirmBox.setAttribute('aria-checked', 'true');
          record('confirm');
        };
        document.getElementById('download-btn').onclick = () => {
          record('download-btn');
          const dialog = document.getElementById('dialog');
          dialog.hidden = false;
          dialog.style.display = 'block';
        };
        document.getElementById('download-action').onclick = () => {
          record('download');
          const a = document.createElement('a');
          a.href = 'data:application/zip;base64,' + btoa('fake-elm-zip');
          a.download = 'restricted-resources-Edge_Lifecycle_Management-1.65.0.zip';
          document.body.appendChild(a);
          a.click();
          document.body.removeChild(a);
          document.getElementById('dialog').hidden = true;
          document.getElementById('dialog').style.display = 'none';
          document.getElementById('prerequisites').hidden = true;
          document.getElementById('cloud-connector').hidden = false;
        };
        document.getElementById('next').onclick = () => record('next');
      </script>
    `);

    const zipPath = await elmPages.downloadElmZip(page, { clusterName: 'hcp-x', dir });
    assert.match(zipPath, /restricted-resources-Edge_Lifecycle_Management-.*\.zip$/);
    const events = JSON.parse(await page.locator('#events').innerText());
    assert.deepEqual(events, ['confirm', 'download-btn', 'download']);
  } finally {
    await page.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('cloud_connector_returns_context_cfg', async () => {
  const page = await browser.newPage();
  page.setDefaultTimeout(3000);
  const dir = await mkdtemp(join(tmpdir(), 'cloud-connector-test-'));
  const kubeconfigFile = join(dir, `test-kubeconfig-${Date.now()}.yaml`);
  const expectedContent = 'fake-context-cfg-content-67890';
  await writeFile(kubeconfigFile, 'fake-kubeconfig\n');
  try {
    await page.setContent(`
      <div aria-label="Browse or drop a file">
        <div title="Browse or drop a file">
          <input type="file" id="kubeconfig-upload" role="button" aria-label="Kubeconfig File">
        </div>
      </div>
      <label>Context Password<input id="password" type="password"></label>
      <button id="download-btn">Download Bootstrapping File</button>
      <output id="kube-name"></output>
      <script>
        document.getElementById('kubeconfig-upload').addEventListener('input', (e) => {
          if (e.target.files?.[0]) document.getElementById('kube-name').textContent = e.target.files[0].name;
        });
        document.getElementById('download-btn').onclick = () => {
          // Trigger a real download using data URI
          const content = 'fake-context-cfg-content-67890';
          const base64 = btoa(content);
          const a = document.createElement('a');
          a.href = 'data:application/octet-stream;base64,' + base64;
          a.download = 'context.cfg';
          document.body.appendChild(a);
          a.click();
          document.body.removeChild(a);
        };
      </script>
    `);

    const contextPath = await elmPages.setUpCloudConnector(page, {
      clusterName: 'hcp-x',
      kubeconfigFile,
      password: 'test-password',
      dir,
    });

    assert.match(contextPath, /context\.cfg$/);
    const fileContent = await readFile(contextPath, 'utf8');
    assert.equal(fileContent, expectedContent);
    assert.match(await page.locator('#kube-name').innerText(), /test-kubeconfig.*\.yaml/);
    assert.equal(await page.locator('#password').inputValue(), 'test-password');
  } finally {
    await page.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('cloud_connector_advances_from_prerequisites_after_reload', async () => {
  const page = await browser.newPage();
  page.setDefaultTimeout(3000);
  const dir = await mkdtemp(join(tmpdir(), 'cloud-connector-reload-test-'));
  const kubeconfigFile = join(dir, `test-kubeconfig-${Date.now()}.yaml`);
  await writeFile(kubeconfigFile, 'fake-kubeconfig\n');
  try {
    await page.setContent(`
      <section id="prerequisites">
        <div id="confirm" role="checkbox" aria-checked="false" aria-labelledby="confirm-label" tabindex="0" style="display: inline-block;">
          <label id="confirm-label"><bdi>I confirm that I have downloaded and applied resources.</bdi></label>
        </div>
        <button id="next">Next Step</button>
      </section>
      <section id="cloud-connector" hidden>
        <div aria-label="Browse or drop a file">
          <div title="Browse or drop a file">
            <input type="file" id="kubeconfig-upload" role="button" aria-label="Kubeconfig File">
          </div>
        </div>
        <label>Context Password<input id="password" type="password"></label>
        <button id="download-btn">Download Bootstrapping File</button>
        <output id="kube-name"></output>
      </section>
      <script>
        const confirmBox = document.getElementById('confirm');
        confirmBox.onclick = () => confirmBox.setAttribute('aria-checked', 'true');
        document.getElementById('next').onclick = () => {
          document.getElementById('prerequisites').hidden = true;
          document.getElementById('cloud-connector').hidden = false;
        };
        document.getElementById('kubeconfig-upload').addEventListener('input', (e) => {
          if (e.target.files?.[0]) document.getElementById('kube-name').textContent = e.target.files[0].name;
        });
        document.getElementById('download-btn').onclick = () => {
          const a = document.createElement('a');
          a.href = 'data:application/octet-stream;base64,' + btoa('context-cfg-after-reload');
          a.download = 'context.cfg';
          document.body.appendChild(a);
          a.click();
          document.body.removeChild(a);
        };
      </script>
    `);

    const contextPath = await elmPages.setUpCloudConnector(page, {
      clusterName: 'hcp-x',
      kubeconfigFile,
      password: 'reload-password',
      dir,
    });
    assert.match(contextPath, /context\.cfg$/);
    assert.equal(await readFile(contextPath, 'utf8'), 'context-cfg-after-reload');
    assert.match(await page.locator('#kube-name').innerText(), /test-kubeconfig.*\.yaml/);
  } finally {
    await page.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('session_expired_detected', async () => {
  const page = await browser.newPage();
  page.setDefaultTimeout(3000);
  try {
    await errorPageFixture(page);
    assert.equal(await elmPages.isSessionExpired(page), true);

    await nodePageFixture(page, {});
    assert.equal(await elmPages.isSessionExpired(page), false);
  } finally { await page.close(); }
});

test('deploy_fills_all_steps', async () => {
  const page = await browser.newPage();
  page.setDefaultTimeout(3000);
  const dir = await mkdtemp(join(tmpdir(), 'deploy-test-'));
  const postgresCA = join(dir, 'postgres-ca.crt');
  const redisCA = join(dir, 'redis-ca.pem');
  await writeFile(postgresCA, 'fake-postgres-ca\n');
  await writeFile(redisCA, 'fake-redis-ca\n');
  try {
    await page.setContent(`
      <button id="deploy-solution">Deploy Solution</button>
      <section id="solution-step" style="display: none">
        <div id="deploy--solutionsList-arrow" role="combobox" aria-label="Solution">
          <span class="selected">Edge Integration Cell (dev)</span>
          <div class="list" hidden><div>Edge Integration Cell (dev)</div></div>
        </div>
        <label>Deployment Name<input id="deployment-name"></label>
        <div id="deploy--versionCombo-arrow" role="combobox" aria-label="Version">
          <span class="selected">8.48.16</span>
          <div class="list" hidden><div>8.48.16</div></div>
        </div>
        <button id="step1">Next Step</button>
      </section>
      <section id="namespace-step" style="display: none">
        <div id="deploy--namespacesForm--Form--Grid">
          <label>Edge Integration Cell (main namespace)<input id="main-ns"></label>
          <label>Edge Security Artifact Secrets<input id="secrets-ns"></label>
          <label>Edge Local Authorization<input id="ela-ns"></label>
          <label>Default Virtual Host<input id="vhost"></label>
          <label>Default Virtual Host Key Alias<input id="key-alias"></label>
          <label><input type="checkbox" id="shared-fs">Enable shared file system</label>
          <label>Shared File System Storage<input id="storage-class"></label>
        </div>
        <button id="step2a">Next Step</button>
      </section>
      <section id="step2" style="display: none">
        <button id="step2-next">Next Step</button>
      </section>
      <section id="services-step" style="display: none">
        <label>Deployment Name<input id="services-deployment"></label>
        <label>Edge Integration Cell<input id="services-ns"></label>
        <div role="combobox" aria-label="Database Type"><span>PostgreSQL</span></div>
        <div role="combobox" aria-label="Datastore Type"><span>Redis</span></div>
        <label>PostgreSQL Hostname<input id="pg-host"></label>
        <label>PostgreSQL Port<input id="pg-port"></label>
        <label>PostgreSQL DB Name<input id="pg-db"></label>
        <label>PostgreSQL Username<input id="pg-user"></label>
        <label>PostgreSQL Password<input id="pg-pass" type="password"></label>
        <input type="file" id="pg-ca" role="button" title="Activate to Select a File" aria-label="Browse or drop a file">
        <label>Redis Addresses<input id="redis-addr"></label>
        <div role="combobox" aria-label="Redis Mode"><span>standalone</span></div>
        <label>Redis Password<input id="redis-pass" type="password"></label>
        <input type="file" id="redis-ca" role="button" title="Activate to Select a File" aria-label="Browse or drop a file">
        <label>Redis Server Name<input id="redis-server"></label>
        <button id="step3">Next Step</button>
      </section>
      <section id="gateways-step" style="display: none">
        <label>Deployment Name<input id="gateways-deployment"></label>
        <label>IstioGateways (main namespace)<input id="gateways-ns"></label>
        <div role="combobox" aria-label="Load Balancer Provider"><span>Other</span></div>
        <button id="step4">Next Step</button>
      </section>
      <section id="review-step" style="display: none">
        <button id="deploy" title="Default Action">Deploy</button>
      </section>
      <output id="deployed">false</output>
      <script>
        const sections = ['solution-step', 'namespace-step', 'step2', 'services-step', 'gateways-step', 'review-step'];
        function showOnly(id) {
          sections.forEach(s => document.getElementById(s).style.display = 'none');
          document.getElementById(id).style.display = 'block';
        }
        document.getElementById('deploy-solution').onclick = () => showOnly('solution-step');
        document.getElementById('deploy--solutionsList-arrow').onclick = () => {
          const list = document.getElementById('deploy--solutionsList-arrow').querySelector('.list');
          list.hidden = !list.hidden;
        };
        document.getElementById('deploy--versionCombo-arrow').onclick = () => {
          const list = document.getElementById('deploy--versionCombo-arrow').querySelector('.list');
          list.hidden = !list.hidden;
        };
        document.getElementById('step1').onclick = () => showOnly('namespace-step');
        document.getElementById('step2a').onclick = () => showOnly('step2');
        document.getElementById('step2-next').onclick = () => showOnly('services-step');
        document.getElementById('step3').onclick = () => showOnly('gateways-step');
        document.getElementById('step4').onclick = () => showOnly('review-step');
        document.getElementById('deploy').onclick = () => document.getElementById('deployed').textContent = 'true';
      </script>
    `);

    const cell = {
      deployment: 'pr-1-eic-1',
      eic: {
        solution: 'Edge Integration Cell (dev)',
        version: '8.48.16',
        namespaces: {
          main: 'edge-icell-1',
          secrets: 'edge-icell-secrets-1',
          ela: 'edge-icell-ela-1',
          services: 'edge-icell-services-1',
          gateways: 'istio-gateways-1',
        },
        virtualHost: 'eic-1.apps.x',
        keyAlias: 'slv-ic',
        sharedFsStorageClass: 'nfs-rwx',
        servicesDeployment: 'pr-1-eic-1-services',
        gatewaysDeployment: 'pr-1-eic-1-gateways',
      },
      services: {
        postgres: {
          host: 'edgedb-primary.sap-eic-external-postgres.svc',
          port: '5432',
          database: 'edgedb',
          username: 'edgedb',
          password: 'test-pg-pass',
        },
        datastore: {
          type: 'redis',
          address: 'redb-headless.sap-eic-external-redis-eic-1.svc:6379',
          mode: 'standalone',
          password: 'test-redis-pass',
          serverName: 'rec.sap-eic-external-redis-eic-1.svc.cluster.local',
          username: '',
        },
      },
      files: {
        postgresCA,
        redisCA,
      },
    };

    await elmPages.deployEic(page, { clusterName: 'hcp-x', cell });

    assert.equal(await page.locator('#deployment-name').inputValue(), 'pr-1-eic-1');
    assert.equal(await page.locator('#main-ns').inputValue(), 'edge-icell-1');
    assert.equal(await page.locator('#secrets-ns').inputValue(), 'edge-icell-secrets-1');
    assert.equal(await page.locator('#ela-ns').inputValue(), 'edge-icell-ela-1');
    assert.equal(await page.locator('#vhost').inputValue(), 'eic-1.apps.x');
    assert.equal(await page.locator('#key-alias').inputValue(), 'slv-ic');
    assert.equal(await page.locator('#shared-fs').isChecked(), true);
    assert.equal(await page.locator('#storage-class').inputValue(), 'nfs-rwx');
    assert.equal(await page.locator('#services-deployment').inputValue(), 'pr-1-eic-1-services');
    assert.equal(await page.locator('#services-ns').inputValue(), 'edge-icell-services-1');
    assert.equal(await page.locator('#pg-host').inputValue(), 'edgedb-primary.sap-eic-external-postgres.svc');
    assert.equal(await page.locator('#pg-port').inputValue(), '5432');
    assert.equal(await page.locator('#pg-db').inputValue(), 'edgedb');
    assert.equal(await page.locator('#pg-user').inputValue(), 'edgedb');
    assert.equal(await page.locator('#pg-pass').inputValue(), 'test-pg-pass');
    assert.equal(await page.locator('#redis-addr').inputValue(), 'redb-headless.sap-eic-external-redis-eic-1.svc:6379');
    assert.equal(await page.locator('#redis-pass').inputValue(), 'test-redis-pass');
    assert.equal(await page.locator('#redis-server').inputValue(), 'rec.sap-eic-external-redis-eic-1.svc.cluster.local');
    assert.equal(await page.locator('#gateways-deployment').inputValue(), 'pr-1-eic-1-gateways');
    assert.equal(await page.locator('#gateways-ns').inputValue(), 'istio-gateways-1');
    assert.equal(await page.locator('#deployed').innerText(), 'true');
  } finally {
    await page.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('deploy_version_not_offered_hands_over', async () => {
  const page = await browser.newPage();
  page.setDefaultTimeout(3000);
  try {
    await page.setContent(`
      <button id="deploy-solution">Deploy Solution</button>
      <section id="solution-step" style="display: none">
        <div id="deploy--solutionsList-arrow" role="combobox" aria-label="Solution">
          <span class="selected">Edge Integration Cell (dev)</span>
          <div class="list" hidden><div>Edge Integration Cell (dev)</div></div>
        </div>
        <label>Deployment Name<input id="deployment-name"></label>
        <div id="deploy--versionCombo-arrow" role="combobox" aria-label="Version">
          <span class="selected">8.48.16</span>
          <div class="list" hidden><div>8.48.16</div></div>
        </div>
        <button id="step1">Next Step</button>
      </section>
      <output id="deployed">false</output>
      <script>
        document.getElementById('deploy-solution').onclick = () => {
          document.getElementById('solution-step').style.display = 'block';
        };
        document.getElementById('deploy--solutionsList-arrow').onclick = () => {
          const list = document.getElementById('deploy--solutionsList-arrow').querySelector('.list');
          list.hidden = !list.hidden;
        };
        document.getElementById('deploy--versionCombo-arrow').onclick = () => {
          const list = document.getElementById('deploy--versionCombo-arrow').querySelector('.list');
          list.hidden = !list.hidden;
        };
      </script>
    `);

    const cell = {
      deployment: 'pr-1-eic-1',
      eic: { solution: '', version: '8.48.99', namespaces: {}, servicesDeployment: 'x', gatewaysDeployment: 'y' },
      services: { postgres: {}, datastore: {} },
      files: {},
    };

    await assert.rejects(
      async () => await elmPages.deployEic(page, { clusterName: 'hcp-x', cell }),
      /EIC version 8\.48\.99 is not offered by ELM/
    );
    assert.equal(await page.locator('#deployed').innerText(), 'false');
  } finally { await page.close(); }
});

test('deploy_selects_solution', async () => {
  const page = await browser.newPage();
  page.setDefaultTimeout(3000);
  const dir = await mkdtemp(join(tmpdir(), 'deploy-solution-test-'));
  const postgresCA = join(dir, 'postgres-ca.crt');
  const redisCA = join(dir, 'redis-ca.pem');
  await writeFile(postgresCA, 'fake-ca\n');
  await writeFile(redisCA, 'fake-ca\n');
  try {
    await page.setContent(`
      <button id="deploy-solution">Deploy Solution</button>
      <section id="solution-step" style="display: none">
        <div id="deploy--solutionsList-arrow" role="combobox" aria-label="Solution">
          <span class="selected">Edge Integration Cell (prod)</span>
          <div class="list" hidden><div>Edge Integration Cell (dev)</div><div>Edge Integration Cell (prod)</div></div>
        </div>
        <label>Deployment Name<input id="deployment-name"></label>
        <div id="deploy--versionCombo-arrow" role="combobox" aria-label="Version">
          <span class="selected">8.48.16</span>
        </div>
        <button id="step1">Next Step</button>
      </section>
      <section id="namespace-step" style="display: none">
        <div id="deploy--namespacesForm--Form--Grid">
          <label>Edge Integration Cell (main namespace)<input id="main-ns"></label>
          <label>Edge Security Artifact Secrets<input id="secrets-ns"></label>
          <label>Edge Local Authorization<input id="ela-ns"></label>
          <label>Default Virtual Host<input id="vhost"></label>
          <label>Default Virtual Host Key Alias<input id="key-alias"></label>
          <label><input type="checkbox" id="shared-fs">Enable shared file system</label>
          <label>Shared File System Storage<input id="storage-class"></label>
        </div>
        <button id="step2a">Next Step</button>
      </section>
      <section id="step2" style="display: none">
        <button id="step2-next">Next Step</button>
      </section>
      <section id="services-step" style="display: none">
        <label>Deployment Name<input id="services-deployment"></label>
        <label>Edge Integration Cell<input id="services-ns"></label>
        <div role="combobox" aria-label="Database Type"><span>PostgreSQL</span></div>
        <div role="combobox" aria-label="Datastore Type"><span>Redis</span></div>
        <label>PostgreSQL Hostname<input id="pg-host"></label>
        <label>PostgreSQL Port<input id="pg-port"></label>
        <label>PostgreSQL DB Name<input id="pg-db"></label>
        <label>PostgreSQL Username<input id="pg-user"></label>
        <label>PostgreSQL Password<input id="pg-pass" type="password"></label>
        <input type="file" id="pg-ca" role="button" title="Activate to Select a File" aria-label="Browse or drop a file">
        <label>Redis Addresses<input id="redis-addr"></label>
        <div role="combobox" aria-label="Redis Mode"><span>standalone</span></div>
        <label>Redis Password<input id="redis-pass" type="password"></label>
        <input type="file" id="redis-ca" role="button" title="Activate to Select a File" aria-label="Browse or drop a file">
        <label>Redis Server Name<input id="redis-server"></label>
        <button id="step3">Next Step</button>
      </section>
      <section id="gateways-step" style="display: none">
        <label>Deployment Name<input id="gateways-deployment"></label>
        <label>IstioGateways (main namespace)<input id="gateways-ns"></label>
        <div role="combobox" aria-label="Load Balancer Provider"><span>Other</span></div>
        <button id="step4">Next Step</button>
      </section>
      <section id="review-step" style="display: none">
        <button id="deploy" title="Default Action">Deploy</button>
      </section>
      <output id="deployed">false</output>
      <output id="solution-clicked">none</output>
      <script>
        const sections = ['solution-step', 'namespace-step', 'step2', 'services-step', 'gateways-step', 'review-step'];
        function showOnly(id) {
          sections.forEach(s => document.getElementById(s).style.display = 'none');
          document.getElementById(id).style.display = 'block';
        }
        document.getElementById('deploy-solution').onclick = () => showOnly('solution-step');
        document.getElementById('deploy--solutionsList-arrow').onclick = () => {
          const list = document.getElementById('deploy--solutionsList-arrow').querySelector('.list');
          list.hidden = !list.hidden;
        };
        document.querySelectorAll('#deploy--solutionsList-arrow .list div').forEach(div => {
          div.onclick = () => {
            document.getElementById('solution-clicked').textContent = div.textContent;
            document.querySelector('#deploy--solutionsList-arrow .selected').textContent = div.textContent;
            document.getElementById('deploy--solutionsList-arrow').querySelector('.list').hidden = true;
          };
        });
        document.getElementById('step1').onclick = () => showOnly('namespace-step');
        document.getElementById('step2a').onclick = () => showOnly('step2');
        document.getElementById('step2-next').onclick = () => showOnly('services-step');
        document.getElementById('step3').onclick = () => showOnly('gateways-step');
        document.getElementById('step4').onclick = () => showOnly('review-step');
        document.getElementById('deploy').onclick = () => document.getElementById('deployed').textContent = 'true';
      </script>
    `);

    const cell = {
      deployment: 'pr-1-eic-1',
      eic: {
        solution: 'Edge Integration Cell (dev)',
        version: '',
        namespaces: { main: 'edge-icell-1', secrets: 'edge-icell-secrets-1', ela: 'edge-icell-ela-1', services: 'edge-icell-services-1', gateways: 'istio-gateways-1' },
        virtualHost: 'eic-1.apps.x',
        keyAlias: 'slv-ic',
        sharedFsStorageClass: 'nfs-rwx',
        servicesDeployment: 'pr-1-eic-1-services',
        gatewaysDeployment: 'pr-1-eic-1-gateways',
      },
      services: {
        postgres: { host: 'h', port: 'p', database: 'd', username: 'u', password: 'pw' },
        datastore: { type: 'redis', address: 'a', mode: 'standalone', password: 'pw', serverName: 's', username: '' },
      },
      files: { postgresCA, redisCA },
    };

    await elmPages.deployEic(page, { clusterName: 'hcp-x', cell });
    assert.equal(await page.locator('#solution-clicked').innerText(), 'Edge Integration Cell (dev)');
    assert.equal(await page.locator('#deployed').innerText(), 'true');
  } finally {
    await page.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('deploy_solution_not_offered_hands_over', async () => {
  const page = await browser.newPage();
  page.setDefaultTimeout(3000);
  try {
    await page.setContent(`
      <button id="deploy-solution">Deploy Solution</button>
      <section id="solution-step" style="display: none">
        <div id="deploy--solutionsList-arrow" role="combobox" aria-label="Solution">
          <span class="selected">Edge Integration Cell (dev)</span>
          <div class="list" hidden><div>Edge Integration Cell (dev)</div></div>
        </div>
        <label>Deployment Name<input id="deployment-name"></label>
        <div id="deploy--versionCombo-arrow" role="combobox" aria-label="Version">
          <span class="selected">8.48.16</span>
        </div>
      </section>
      <output id="deployed">false</output>
      <script>
        document.getElementById('deploy-solution').onclick = () => {
          document.getElementById('solution-step').style.display = 'block';
        };
        document.getElementById('deploy--solutionsList-arrow').onclick = () => {
          const list = document.getElementById('deploy--solutionsList-arrow').querySelector('.list');
          list.hidden = !list.hidden;
        };
      </script>
    `);

    const cell = {
      deployment: 'pr-1-eic-1',
      eic: { solution: 'Edge Integration Cell (prod)', version: '', namespaces: {}, servicesDeployment: 'x', gatewaysDeployment: 'y' },
      services: { postgres: {}, datastore: {} },
      files: {},
    };

    await assert.rejects(
      async () => await elmPages.deployEic(page, { clusterName: 'hcp-x', cell }),
      /Solution Edge Integration Cell \(prod\) is not offered by ELM/
    );
    assert.equal(await page.locator('#deployed').innerText(), 'false');
  } finally { await page.close(); }
});

test('deploy_empty_version_keeps_preselected', async () => {
  const page = await browser.newPage();
  page.setDefaultTimeout(3000);
  const dir = await mkdtemp(join(tmpdir(), 'deploy-version-test-'));
  const postgresCA = join(dir, 'postgres-ca.crt');
  const redisCA = join(dir, 'redis-ca.pem');
  await writeFile(postgresCA, 'fake-ca\n');
  await writeFile(redisCA, 'fake-ca\n');
  try {
    await page.setContent(`
      <button id="deploy-solution">Deploy Solution</button>
      <section id="solution-step" style="display: none">
        <div id="deploy--solutionsList-arrow" role="combobox" aria-label="Solution">
          <span class="selected">Edge Integration Cell (dev)</span>
          <div class="list" hidden><div>Edge Integration Cell (dev)</div></div>
        </div>
        <label>Deployment Name<input id="deployment-name"></label>
        <div id="deploy--versionCombo-arrow" role="combobox" aria-label="Version">
          <span class="selected">8.48.16</span>
        </div>
        <button id="step1">Next Step</button>
      </section>
      <section id="namespace-step" style="display: none">
        <div id="deploy--namespacesForm--Form--Grid">
          <label>Edge Integration Cell (main namespace)<input id="main-ns"></label>
          <label>Edge Security Artifact Secrets<input id="secrets-ns"></label>
          <label>Edge Local Authorization<input id="ela-ns"></label>
          <label>Default Virtual Host<input id="vhost"></label>
          <label>Default Virtual Host Key Alias<input id="key-alias"></label>
          <label><input type="checkbox" id="shared-fs">Enable shared file system</label>
          <label>Shared File System Storage<input id="storage-class"></label>
        </div>
        <button id="step2a">Next Step</button>
      </section>
      <section id="step2" style="display: none">
        <button id="step2-next">Next Step</button>
      </section>
      <section id="services-step" style="display: none">
        <label>Deployment Name<input id="services-deployment"></label>
        <label>Edge Integration Cell<input id="services-ns"></label>
        <div role="combobox" aria-label="Database Type"><span>PostgreSQL</span></div>
        <div role="combobox" aria-label="Datastore Type"><span>Redis</span></div>
        <label>PostgreSQL Hostname<input id="pg-host"></label>
        <label>PostgreSQL Port<input id="pg-port"></label>
        <label>PostgreSQL DB Name<input id="pg-db"></label>
        <label>PostgreSQL Username<input id="pg-user"></label>
        <label>PostgreSQL Password<input id="pg-pass" type="password"></label>
        <input type="file" id="pg-ca" role="button" title="Activate to Select a File" aria-label="Browse or drop a file">
        <label>Redis Addresses<input id="redis-addr"></label>
        <div role="combobox" aria-label="Redis Mode"><span>standalone</span></div>
        <label>Redis Password<input id="redis-pass" type="password"></label>
        <input type="file" id="redis-ca" role="button" title="Activate to Select a File" aria-label="Browse or drop a file">
        <label>Redis Server Name<input id="redis-server"></label>
        <button id="step3">Next Step</button>
      </section>
      <section id="gateways-step" style="display: none">
        <label>Deployment Name<input id="gateways-deployment"></label>
        <label>IstioGateways (main namespace)<input id="gateways-ns"></label>
        <div role="combobox" aria-label="Load Balancer Provider"><span>Other</span></div>
        <button id="step4">Next Step</button>
      </section>
      <section id="review-step" style="display: none">
        <button id="deploy" title="Default Action">Deploy</button>
      </section>
      <output id="deployed">false</output>
      <script>
        const sections = ['solution-step', 'namespace-step', 'step2', 'services-step', 'gateways-step', 'review-step'];
        function showOnly(id) {
          sections.forEach(s => document.getElementById(s).style.display = 'none');
          document.getElementById(id).style.display = 'block';
        }
        document.getElementById('deploy-solution').onclick = () => showOnly('solution-step');
        document.getElementById('deploy--solutionsList-arrow').onclick = () => {
          const list = document.getElementById('deploy--solutionsList-arrow').querySelector('.list');
          list.hidden = !list.hidden;
        };
        document.getElementById('step1').onclick = () => showOnly('namespace-step');
        document.getElementById('step2a').onclick = () => showOnly('step2');
        document.getElementById('step2-next').onclick = () => showOnly('services-step');
        document.getElementById('step3').onclick = () => showOnly('gateways-step');
        document.getElementById('step4').onclick = () => showOnly('review-step');
        document.getElementById('deploy').onclick = () => document.getElementById('deployed').textContent = 'true';
      </script>
    `);

    const cell = {
      deployment: 'pr-1-eic-1',
      eic: {
        solution: '',
        version: '',
        namespaces: { main: 'edge-icell-1', secrets: 'edge-icell-secrets-1', ela: 'edge-icell-ela-1', services: 'edge-icell-services-1', gateways: 'istio-gateways-1' },
        virtualHost: 'eic-1.apps.x',
        keyAlias: 'slv-ic',
        sharedFsStorageClass: 'nfs-rwx',
        servicesDeployment: 'pr-1-eic-1-services',
        gatewaysDeployment: 'pr-1-eic-1-gateways',
      },
      services: {
        postgres: { host: 'h', port: 'p', database: 'd', username: 'u', password: 'pw' },
        datastore: { type: 'redis', address: 'a', mode: 'standalone', password: 'pw', serverName: 's', username: '' },
      },
      files: { postgresCA, redisCA },
    };

    await elmPages.deployEic(page, { clusterName: 'hcp-x', cell });
    assert.equal(await page.locator('#deployed').innerText(), 'true');
  } finally {
    await page.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('eic_zip_downloaded', async () => {
  const page = await browser.newPage();
  page.setDefaultTimeout(3000);
  const dir = await mkdtemp(join(tmpdir(), 'eic-zip-test-'));
  const expectedContent = 'fake-eic-zip-content-12345';
  try {
    await page.setContent(`
      <div role="grid" aria-label="All Deployments">
        <div id="row"><span>pr-1-eic-1</span> <span>8.48.16</span></div>
      </div>
      <button id="operations-label" aria-label="Operations" style="display: none">Operations</button>
      <dialog id="operations-menu" style="display: none">
        <div id="download-option">Download Kubernetes Resources</div>
      </dialog>
      <dialog id="download-dialog" style="display: none">
        <button id="download-action" title="Default Action">Download</button>
      </dialog>
      <script>
        document.getElementById('row').onclick = () => {
          document.getElementById('operations-label').style.display = 'block';
        };
        document.getElementById('operations-label').onclick = () => {
          document.getElementById('operations-menu').style.display = 'block';
        };
        document.getElementById('download-option').onclick = () => {
          document.getElementById('operations-menu').style.display = 'none';
          document.getElementById('download-dialog').style.display = 'block';
        };
        document.getElementById('download-action').onclick = () => {
          const content = 'fake-eic-zip-content-12345';
          const base64 = btoa(content);
          const a = document.createElement('a');
          a.href = 'data:application/zip;base64,' + base64;
          a.download = 'restricted-resources-pr-1-eic-1-8.48.16.zip';
          document.body.appendChild(a);
          a.click();
          document.body.removeChild(a);
        };
      </script>
    `);

    const zipPath = await elmPages.downloadEicZip(page, { clusterName: 'hcp-x', deployment: 'pr-1-eic-1', dir });

    assert.match(zipPath, /restricted-resources-pr-1-eic-1-.*\.zip$/);
    const fileContent = await readFile(zipPath, 'utf8');
    assert.equal(fileContent, expectedContent);
  } finally {
    await page.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('resume_clicks_resume_operation', async () => {
  const page = await browser.newPage();
  page.setDefaultTimeout(3000);
  try {
    await page.setContent(`
      <div role="grid" aria-label="All Deployments">
        <div id="row">Initial Object Status <span>pr-1-eic-1</span> <span>8.48.16</span></div>
      </div>
      <button id="operations-label" aria-label="Operations" style="display: none">Operations</button>
      <dialog id="operations-menu" style="display: none">
        <div id="resume-option">Resume Operation</div>
      </dialog>
      <dialog id="resume-dialog" style="display: none">
        <button id="resume-btn">Resume</button>
      </dialog>
      <output id="resumed">false</output>
      <script>
        document.getElementById('row').onclick = () => {
          document.getElementById('operations-label').style.display = 'block';
        };
        document.getElementById('operations-label').onclick = () => {
          document.getElementById('operations-menu').style.display = 'block';
        };
        document.getElementById('resume-option').onclick = () => {
          document.getElementById('operations-menu').style.display = 'none';
          document.getElementById('resume-dialog').style.display = 'block';
        };
        document.getElementById('resume-btn').onclick = () => document.getElementById('resumed').textContent = 'true';
      </script>
    `);

    await elmPages.resumeEicDeployment(page, { clusterName: 'hcp-x', deployment: 'pr-1-eic-1' });
    assert.equal(await page.locator('#resumed').innerText(), 'true');
  } finally { await page.close(); }
});

test('status_parses_row', async () => {
  const page = await browser.newPage();
  page.setDefaultTimeout(3000);
  try {
    await page.setContent(`
      <div role="grid" aria-label="All Deployments">
        <div>Edge Lifecycle Management 1.65.0</div>
        <div>Running Object Status Entry successfully validated pr-1-eic-1 8.48.16 Object Status Operations Navigation Last Operation Status : Successful</div>
      </div>
    `);

    const status = await elmPages.eicDeploymentStatus(page, { clusterName: 'hcp-x', deployment: 'pr-1-eic-1' });
    assert.deepEqual(status, { operation: 'Successful', status: 'Running', version: '8.48.16' });
  } finally { await page.close(); }
});

test('status_null_when_absent', async () => {
  const page = await browser.newPage();
  page.setDefaultTimeout(3000);
  try {
    await page.setContent(`
      <div role="grid" aria-label="All Deployments">
        <div>Edge Lifecycle Management 1.65.0</div>
      </div>
    `);

    const status = await elmPages.eicDeploymentStatus(page, { clusterName: 'hcp-x', deployment: 'pr-1-eic-1' });
    assert.equal(status, null);
  } finally { await page.close(); }
});

test('upgrade_selects_exact_version', async () => {
  const page = await browser.newPage();
  page.setDefaultTimeout(3000);
  try {
    await page.setContent(`
      <div role="grid" aria-label="All Deployments">
        <div id="row"><span>pr-1-eic-1</span> <span>8.48.16</span> Successful</div>
      </div>
      <button id="operations-label" aria-label="Operations" style="display: none">Operations</button>
      <dialog id="operations-menu" style="display: none">
        <div id="upgrade-option">Upgrade</div>
      </dialog>
      <section id="upgrade-wizard" style="display: none">
        <div id="upgrade--versionsListUpgrade-list">
          <div>8.49.11</div>
          <div>8.49.10</div>
        </div>
        <button id="step1">Next Step</button>
        <button id="step2" style="display: none">Next Step</button>
        <button id="step3" style="display: none">Next Step</button>
        <button id="step4" style="display: none">Next Step</button>
        <button id="upgrade-btn" style="display: none">Upgrade</button>
      </section>
      <output id="upgraded">false</output>
      <output id="version-clicked"></output>
      <script>
        document.getElementById('row').onclick = () => {
          document.getElementById('operations-label').style.display = 'block';
        };
        document.getElementById('operations-label').onclick = () => {
          document.getElementById('operations-menu').style.display = 'block';
        };
        document.getElementById('upgrade-option').onclick = () => {
          document.getElementById('operations-menu').style.display = 'none';
          document.getElementById('upgrade-wizard').style.display = 'block';
        };
        document.querySelectorAll('#upgrade--versionsListUpgrade-list div').forEach(div => {
          div.onclick = () => {
            document.getElementById('version-clicked').textContent = div.textContent;
          };
        });
        document.getElementById('step1').onclick = () => {
          document.getElementById('step1').style.display = 'none';
          document.getElementById('step2').style.display = 'block';
        };
        document.getElementById('step2').onclick = () => {
          document.getElementById('step2').style.display = 'none';
          document.getElementById('step3').style.display = 'block';
        };
        document.getElementById('step3').onclick = () => {
          document.getElementById('step3').style.display = 'none';
          document.getElementById('step4').style.display = 'block';
        };
        document.getElementById('step4').onclick = () => {
          document.getElementById('step4').style.display = 'none';
          document.getElementById('upgrade-btn').style.display = 'block';
        };
        document.getElementById('upgrade-btn').onclick = () => document.getElementById('upgraded').textContent = 'true';
      </script>
    `);

    await elmPages.upgradeEic(page, { clusterName: 'hcp-x', deployment: 'pr-1-eic-1', version: '8.49.11' });
    assert.equal(await page.locator('#version-clicked').innerText(), '8.49.11');
    assert.equal(await page.locator('#upgraded').innerText(), 'true');
  } finally { await page.close(); }
});

test('upgrade_version_not_offered_hands_over', async () => {
  const page = await browser.newPage();
  page.setDefaultTimeout(3000);
  try {
    await page.setContent(`
      <div role="grid" aria-label="All Deployments">
        <div id="row"><span>pr-1-eic-1</span> <span>8.48.16</span> Successful</div>
      </div>
      <button id="operations-label" aria-label="Operations" style="display: none">Operations</button>
      <dialog id="operations-menu" style="display: none">
        <div id="upgrade-option">Upgrade</div>
      </dialog>
      <section id="upgrade-wizard" style="display: none">
        <div id="upgrade--versionsListUpgrade-list">
          <div>8.49.11</div>
          <div>8.49.10</div>
        </div>
      </section>
      <output id="upgraded">false</output>
      <script>
        document.getElementById('row').onclick = () => {
          document.getElementById('operations-label').style.display = 'block';
        };
        document.getElementById('operations-label').onclick = () => {
          document.getElementById('operations-menu').style.display = 'block';
        };
        document.getElementById('upgrade-option').onclick = () => {
          document.getElementById('operations-menu').style.display = 'none';
          document.getElementById('upgrade-wizard').style.display = 'block';
        };
      </script>
    `);

    await assert.rejects(
      async () => await elmPages.upgradeEic(page, { clusterName: 'hcp-x', deployment: 'pr-1-eic-1', version: '8.49.99' }),
      /EIC version 8\.49\.99 is not offered by ELM/
    );
    assert.equal(await page.locator('#upgraded').innerText(), 'false');
  } finally { await page.close(); }
});

test('delete_confirms_with_delete_not_cancel', async () => {
  const page = await browser.newPage();
  page.setDefaultTimeout(3000);
  try {
    await page.setContent(`
      <div role="grid" aria-label="All Deployments">
        <div id="row"><span>pr-1-eic-1</span> <span>8.49.11</span></div>
      </div>
      <button id="operations-label" aria-label="Operations" style="display: none">Operations</button>
      <dialog id="operations-menu" style="display: none">
        <div id="delete-option">Delete</div>
      </dialog>
      <dialog id="confirm-dialog" style="display: none">
        <button id="delete-btn">Delete</button>
        <button id="cancel-btn">Cancel</button>
      </dialog>
      <output id="deleted">false</output>
      <output id="cancelled">false</output>
      <script>
        document.getElementById('row').onclick = () => {
          document.getElementById('operations-label').style.display = 'block';
        };
        document.getElementById('operations-label').onclick = () => {
          document.getElementById('operations-menu').style.display = 'block';
        };
        document.getElementById('delete-option').onclick = () => {
          document.getElementById('operations-menu').style.display = 'none';
          document.getElementById('confirm-dialog').style.display = 'block';
        };
        document.getElementById('delete-btn').onclick = () => document.getElementById('deleted').textContent = 'true';
        document.getElementById('cancel-btn').onclick = () => document.getElementById('cancelled').textContent = 'true';
      </script>
    `);

    await elmPages.deleteEicDeployment(page, { clusterName: 'hcp-x', deployment: 'pr-1-eic-1' });
    assert.equal(await page.locator('#deleted').innerText(), 'true');
    assert.equal(await page.locator('#cancelled').innerText(), 'false');
  } finally { await page.close(); }
});

test('remove_types_node_name', async () => {
  const page = await browser.newPage();
  page.setDefaultTimeout(3000);
  try {
    await page.setContent(`
      <button id="remove-header">Remove</button>
      <dialog id="confirm-dialog" style="display: none">
        <div>To confirm the removal of the Edge Node</div>
        <label>Edge Node Name<input id="node-name"></label>
        <button id="remove-btn" title="Default Action">Remove</button>
      </dialog>
      <table id="nodes" role="grid" aria-label="All Edge Nodes" hidden><tbody><tr><td>other-node</td></tr></tbody></table>
      <output id="removed">false</output>
      <script>
        document.getElementById('remove-header').onclick = () => {
          document.getElementById('confirm-dialog').style.display = 'block';
        };
        document.getElementById('remove-btn').onclick = () => {
          document.getElementById('removed').textContent = 'true';
          document.getElementById('confirm-dialog').style.display = 'none';
          document.getElementById('nodes').hidden = false;
        };
      </script>
    `);

    await elmPages.removeEdgeNode(page, { clusterName: 'hcp-x' });
    assert.equal(await page.locator('#node-name').inputValue(), 'hcp-x');
    assert.equal(await page.locator('#removed').innerText(), 'true');
    await page.locator('#nodes td').evaluate(cell => { cell.textContent = 'hcp-x'; });
    await assert.rejects(elmPages.removeEdgeNode(page, { clusterName: 'hcp-x', timeoutMs: 100 }), /still listed/);
  } finally { await page.close(); }
});

test('remove_edge_node_handles_placeholder_and_initially_disabled_button', async () => {
  const page = await browser.newPage();
  page.setDefaultTimeout(3000);
  try {
    await page.setContent(`
      <button id="remove-header">Remove</button>
      <div id="confirm-dialog" class="sapMDialog" role="dialog" style="display: none">
        <h2>Remove Edge Node</h2>
        <p>Edge Node <strong>hcp-eli-mixed-node-pr178-2</strong> will be removed from the Edge Lifecycle Management user interface.</p>
        <div>
          <label><input type="radio" name="mode" checked> Complete Removal (Default)</label>
          <label><input type="radio" name="mode"> Cloud Only Removal</label>
        </div>
        <div>
          <span>Edge Node Name: *</span>
          <input id="node-name" placeholder="Enter Edge Node name">
        </div>
        <button id="remove-btn" disabled>Remove</button>
        <button id="cancel-btn">Cancel</button>
      </div>
      <table id="nodes" role="grid" aria-label="All Edge Nodes" hidden><tbody><tr><td>other-node</td></tr></tbody></table>
      <output id="removed">false</output>
      <script>
        const input = document.getElementById('node-name');
        const btn = document.getElementById('remove-btn');
        document.getElementById('remove-header').onclick = () => {
          document.getElementById('confirm-dialog').style.display = 'block';
        };
        input.onblur = () => {
          btn.disabled = input.value !== 'hcp-eli-mixed-node-pr178-2';
        };
        btn.onclick = () => {
          document.getElementById('removed').textContent = 'true';
          document.getElementById('confirm-dialog').style.display = 'none';
          document.getElementById('nodes').hidden = false;
        };
      </script>
    `);

    await elmPages.removeEdgeNode(page, { clusterName: 'hcp-eli-mixed-node-pr178-2' });
    assert.equal(await page.locator('#node-name').inputValue(), 'hcp-eli-mixed-node-pr178-2');
    assert.equal(await page.locator('#removed').innerText(), 'true');
  } finally { await page.close(); }
});

test('elm_cli_download_saved', async () => {
  const page = await browser.newPage();
  page.setDefaultTimeout(3000);
  const dir = await mkdtemp(join(tmpdir(), 'elm-cli-test-'));
  try {
    await page.goto('about:blank');
    await page.setContent(`
      <div role="tab">Initialize Edge Node</div>
      <button role="button">Linux</button>
      <a id="download-link" download="ELMB00_1.0.62-70005758.ZIP" href="data:application/zip;base64,UEsDBBQAAAAIAA==">Download ELMB00_1.0.62-70005758.ZIP</a>
    `);

    const elmPath = await elmPages.downloadElmCli(page, { dir, timeoutMs: 5000 });
    assert.ok(elmPath.startsWith(dir));
    assert.ok(elmPath.includes('ELMB00'));
  } finally {
    await page.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('elm_cli_download_clicks_linux_tab_and_download_link', async () => {
  const page = await browser.newPage();
  page.setDefaultTimeout(3000);
  const dir = await mkdtemp(join(tmpdir(), 'elm-cli-tab-test-'));
  const logs = [];
  try {
    await page.goto('about:blank');
    await page.setContent(`
      <div id="linux-tab" role="tab">Linux</div>
      <div id="linux-panel" hidden>
        <a id="download-link" href="#">Download</a>
      </div>
      <script>
        document.getElementById('linux-tab').onclick = () => {
          document.getElementById('linux-panel').hidden = false;
        };
        document.getElementById('download-link').onclick = (e) => {
          e.preventDefault();
          const a = document.createElement('a');
          a.href = 'data:application/zip;base64,' + btoa('fake-elm-cli-zip');
          a.download = 'ELMB00_62-70005758.ZIP';
          document.body.appendChild(a);
          a.click();
          document.body.removeChild(a);
        };
      </script>
    `);

    const elmPath = await elmPages.downloadElmCli(page, {
      dir,
      timeoutMs: 5000,
      log: (msg) => logs.push(msg),
    });
    assert.equal(elmPath, join(dir, 'ELMB00_62-70005758.ZIP'));
    assert.equal(await readFile(elmPath, 'utf8'), 'fake-elm-cli-zip');
    assert.ok(logs.some((line) => line.includes('SAP Software Center') && line.includes('tools/elm/')));
  } finally {
    await page.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('elm_cli_download_times_out', async () => {
  const page = await browser.newPage();
  page.setDefaultTimeout(3000);
  const dir = await mkdtemp(join(tmpdir(), 'elm-cli-test-'));
  try {
    await page.goto('about:blank');
    await page.setContent(`
      <div role="tab">Initialize Edge Node</div>
      <button id="linux-tab">Linux</button>
      <a id="download-link" href="#" download="ELMB00_1.0.62-70005758.ZIP">Download ELMB00_1.0.62-70005758.ZIP</a>
      <script>
        // Never trigger the download
        document.getElementById('download-link').onclick = (e) => {
          e.preventDefault();
        };
      </script>
    `);

    await assert.rejects(
      elmPages.downloadElmCli(page, { dir, timeoutMs: 500 }),
      (err) => {
        assert.equal(err.name, 'SetupError');
        assert.ok(err.message.includes('tools/elm/'));
        return true;
      }
    );
  } finally {
    await page.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('status_matches_deployment_exactly', async () => {
  const page = await browser.newPage();
  page.setDefaultTimeout(3000);
  try {
    await page.setContent(`
      <div role="grid" aria-label="All Deployments">
        <div>Edge Lifecycle Management 1.65.0</div>
        <div>Prepared Object Status Entry successfully validated pr-1-eic-1-services 8.48.17 Object Status Operations Navigation Last Operation Status : Prepared</div>
        <div>Initial Object Status pr-1-eic-10 8.48.18 Object Status Operations Navigation</div>
        <div>Running Object Status Entry successfully validated pr-1-eic-1 8.48.16 Object Status Operations Navigation Last Operation Status : Successful</div>
      </div>
    `);

    // Rows ordered: pr-1-eic-1-services, pr-1-eic-10, pr-1-eic-1 (exact row last)
    // Should match pr-1-eic-1 exactly (from last row), not pr-1-eic-10 or pr-1-eic-1-services
    const status1 = await elmPages.eicDeploymentStatus(page, { clusterName: 'hcp-x', deployment: 'pr-1-eic-1' });
    assert.deepEqual(status1, { operation: 'Successful', status: 'Running', version: '8.48.16' });

    const status2 = await elmPages.eicDeploymentStatus(page, { clusterName: 'hcp-x', deployment: 'pr-1-eic-1-services' });
    assert.deepEqual(status2, { operation: 'Prepared', status: 'Prepared', version: '8.48.17' });

    const status3 = await elmPages.eicDeploymentStatus(page, { clusterName: 'hcp-x', deployment: 'pr-1-eic-10' });
    assert.deepEqual(status3, { operation: 'Initial', status: 'Initial', version: '8.48.18' });
  } finally { await page.close(); }
});

test('deploy_selects_solution_and_version_from_ui5_static_popover', async () => {
  const page = await browser.newPage();
  page.setDefaultTimeout(3000);
  const dir = await mkdtemp(join(tmpdir(), 'deploy-ui5-popover-test-'));
  const postgresCA = join(dir, 'postgres-ca.crt');
  const redisCA = join(dir, 'redis-ca.pem');
  await writeFile(postgresCA, 'fake-ca\n');
  await writeFile(redisCA, 'fake-ca\n');
  try {
    await page.setContent(`
      <style>
        .arrow-icon { display: inline-block; min-width: 24px; min-height: 20px; padding: 4px; }
        .sapMSelectList { list-style: none; padding: 4px; margin: 0; }
        .sapMSelectList li { min-height: 20px; padding: 4px; }
      </style>
      <button id="deploy-solution">Deploy Solution</button>
      <section id="solution-step" style="display: none">
        <div role="combobox" aria-label="Solution">
          <span class="selected">AlexTest (internal)</span>
          <span id="view--solutionsList-arrow" class="arrow-icon"></span>
        </div>
        <label>Deployment Name<input id="deployment-name" value="AlexTest"></label>
        <div role="combobox" aria-label="Version">
          <span class="selected"></span>
          <span id="view--versionCombo-arrow" class="arrow-icon"></span>
        </div>
        <button id="step1" style="display: none">Next Step</button>
      </section>
      <section id="namespace-step" style="display: none">
        <div id="deploy--namespacesForm--Form--Grid">
          <label>Edge Integration Cell (main namespace)<input id="main-ns"></label>
          <label>Edge Security Artifact Secrets<input id="secrets-ns"></label>
          <label>Edge Local Authorization<input id="ela-ns"></label>
          <label>Default Virtual Host<input id="vhost"></label>
          <label>Default Virtual Host Key Alias<input id="key-alias"></label>
          <label><input type="checkbox" id="shared-fs">Enable shared file system</label>
          <label>Shared File System Storage<input id="storage-class"></label>
        </div>
        <button id="step2a">Next Step</button>
      </section>
      <section id="step2" style="display: none">
        <button id="step2-next">Next Step</button>
      </section>
      <section id="services-step" style="display: none">
        <label>Deployment Name<input id="services-deployment"></label>
        <label>Edge Integration Cell<input id="services-ns"></label>
        <label>PostgreSQL Hostname<input id="pg-host"></label>
        <label>PostgreSQL Port<input id="pg-port"></label>
        <label>PostgreSQL DB Name<input id="pg-db"></label>
        <label>PostgreSQL Username<input id="pg-user"></label>
        <label>PostgreSQL Password<input id="pg-pass" type="password"></label>
        <input type="file" id="pg-ca" role="button" title="Activate to Select a File" aria-label="Browse or drop a file">
        <label>Redis Addresses<input id="redis-addr"></label>
        <label>Redis Password<input id="redis-pass" type="password"></label>
        <input type="file" id="redis-ca" role="button" title="Activate to Select a File" aria-label="Browse or drop a file">
        <label>Redis Server Name<input id="redis-server"></label>
        <button id="step3">Next Step</button>
      </section>
      <section id="gateways-step" style="display: none">
        <label>Deployment Name<input id="gateways-deployment"></label>
        <label>IstioGateways (main namespace)<input id="gateways-ns"></label>
        <button id="step4">Next Step</button>
      </section>
      <section id="review-step" style="display: none">
        <button id="deploy" title="Default Action">Deploy</button>
      </section>
      <div id="sap-ui-static">
        <div id="solutions-popover" class="sapMPopover" hidden>
          <ul role="listbox" class="sapMSelectList">
            <li role="option">AlexTest (internal)</li>
            <li role="option">Edge Integration Cell (dev)</li>
          </ul>
        </div>
        <div id="versions-popover" class="sapMPopover" hidden>
          <ul role="listbox" class="sapMSelectList">
            <li role="option">8.48.16</li>
          </ul>
        </div>
      </div>
      <output id="deployed">false</output>
      <output id="solution-clicked">none</output>
      <output id="version-clicked">none</output>
      <script>
        const sections = ['solution-step', 'namespace-step', 'step2', 'services-step', 'gateways-step', 'review-step'];
        function showOnly(id) {
          sections.forEach(s => document.getElementById(s).style.display = 'none');
          document.getElementById(id).style.display = 'block';
        }
        document.getElementById('deploy-solution').onclick = () => showOnly('solution-step');
        document.getElementById('view--solutionsList-arrow').onclick = () => {
          document.getElementById('versions-popover').hidden = true;
          const pop = document.getElementById('solutions-popover');
          pop.hidden = !pop.hidden;
        };
        document.querySelectorAll('#solutions-popover li').forEach(li => {
          li.onclick = () => {
            document.getElementById('solution-clicked').textContent = li.textContent;
            document.getElementById('solutions-popover').hidden = true;
            setTimeout(() => {
              document.getElementById('deployment-name').value = 'Edge Integration Cell';
              document.getElementById('step1').style.display = 'inline-block';
            }, 50);
          };
        });
        document.getElementById('view--versionCombo-arrow').onclick = () => {
          document.getElementById('solutions-popover').hidden = true;
          const pop = document.getElementById('versions-popover');
          pop.hidden = !pop.hidden;
        };
        document.querySelectorAll('#versions-popover li').forEach(li => {
          li.onclick = () => {
            document.getElementById('version-clicked').textContent = li.textContent;
            document.getElementById('versions-popover').hidden = true;
          };
        });
        document.getElementById('step1').onclick = () => showOnly('namespace-step');
        document.getElementById('step2a').onclick = () => showOnly('step2');
        document.getElementById('step2-next').onclick = () => showOnly('services-step');
        document.getElementById('step3').onclick = () => showOnly('gateways-step');
        document.getElementById('step4').onclick = () => showOnly('review-step');
        document.getElementById('deploy').onclick = () => document.getElementById('deployed').textContent = 'true';
      </script>
    `);

    const cell = {
      deployment: 'pr-1-eic-1',
      eic: {
        solution: 'Edge Integration Cell (dev)',
        version: '8.48.16',
        namespaces: { main: 'edge-icell-1', secrets: 'edge-icell-secrets-1', ela: 'edge-icell-ela-1', services: 'edge-icell-services-1', gateways: 'istio-gateways-1' },
        virtualHost: 'eic-1.apps.x',
        keyAlias: 'slv-ic',
        sharedFsStorageClass: 'nfs-rwx',
        servicesDeployment: 'pr-1-eic-1-services',
        gatewaysDeployment: 'pr-1-eic-1-gateways',
      },
      services: {
        postgres: { host: 'h', port: 'p', database: 'd', username: 'u', password: 'pw' },
        datastore: { type: 'redis', address: 'a', mode: 'standalone', password: 'pw', serverName: 's', username: '' },
      },
      files: { postgresCA, redisCA },
    };

    await elmPages.deployEic(page, { clusterName: 'hcp-x', cell });
    assert.equal(await page.locator('#solution-clicked').innerText(), 'Edge Integration Cell (dev)');
    assert.equal(await page.locator('#version-clicked').innerText(), '8.48.16');
    assert.equal(await page.locator('#deployment-name').inputValue(), 'pr-1-eic-1');
    assert.equal(await page.locator('#deployed').innerText(), 'true');
  } finally {
    await page.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('deploy_ui5_popover_solution_not_offered_hands_over', async () => {
  const page = await browser.newPage();
  page.setDefaultTimeout(3000);
  try {
    await page.setContent(`
      <style>
        .arrow-icon { display: inline-block; min-width: 24px; min-height: 20px; padding: 4px; }
        .sapMSelectList { list-style: none; padding: 4px; margin: 0; }
        .sapMSelectList li { min-height: 20px; padding: 4px; }
      </style>
      <button id="deploy-solution">Deploy Solution</button>
      <section id="solution-step" style="display: none">
        <div role="combobox" aria-label="Solution">
          <span class="selected">AlexTest (internal)</span>
          <span id="view--solutionsList-arrow" class="arrow-icon"></span>
        </div>
        <label>Deployment Name<input id="deployment-name" value="AlexTest"></label>
      </section>
      <div id="sap-ui-static">
        <div id="solutions-popover" class="sapMPopover" hidden>
          <ul role="listbox" class="sapMSelectList">
            <li role="option">AlexTest (internal)</li>
            <li role="option">Edge Integration Cell (dev)</li>
          </ul>
        </div>
      </div>
      <output id="deployed">false</output>
      <script>
        document.getElementById('deploy-solution').onclick = () => {
          document.getElementById('solution-step').style.display = 'block';
        };
        document.getElementById('view--solutionsList-arrow').onclick = () => {
          const pop = document.getElementById('solutions-popover');
          pop.hidden = !pop.hidden;
        };
      </script>
    `);

    const cell = {
      deployment: 'pr-1-eic-1',
      eic: { solution: 'Edge Integration Cell (prod)', version: '', namespaces: {}, servicesDeployment: 'x', gatewaysDeployment: 'y' },
      services: { postgres: {}, datastore: {} },
      files: {},
    };

    await assert.rejects(
      async () => await elmPages.deployEic(page, { clusterName: 'hcp-x', cell }),
      /Solution Edge Integration Cell \(prod\) is not offered by ELM/
    );
    assert.equal(await page.locator('#deployed').innerText(), 'false');
  } finally { await page.close(); }
});

test('version_pair_resolution_rules', async () => {
  assert.equal(isAutoVersionSpec('8.49'), true);
  assert.equal(isAutoVersionSpec('auto'), true);
  assert.equal(isAutoVersionSpec('8.49.18'), false);
  assert.equal(isAutoVersionSpec(''), false);

  assert.deepEqual(
    resolveEicVersionPair(['8.49.9', '8.49.10', '8.49.11'], '8.49'),
    { installVersion: '8.49.10', upgradeVersion: '8.49.11' }
  );
  assert.deepEqual(
    resolveEicVersionPair(['8.50.0', '8.49.19', '8.49.16'], '8.49'),
    { installVersion: '8.49.16', upgradeVersion: '8.49.19' }
  );
  assert.deepEqual(
    resolveEicVersionPair(['8.49.20-latest-20260211123225', 'Not Available', '8.49.19', '8.49.18'], '8.49'),
    { installVersion: '8.49.18', upgradeVersion: '8.49.19' }
  );
  assert.deepEqual(
    resolveEicVersionPair(['8.50.0', '8.49.19', '8.49.18'], 'auto'),
    { installVersion: '8.49.19', upgradeVersion: '8.50.0' }
  );
  assert.equal(resolveHighestEicVersion(['8.50.0', '8.49.19', '8.49.18'], '8.49'), '8.49.19');
  assert.equal(resolveHighestEicVersion(['8.50.0', '8.49.19', '8.49.18'], 'auto'), '8.50.0');

  assert.throws(
    () => resolveEicVersionPair(['8.50.0', '8.49.19'], '8.49'),
    /Only one release EIC version \(8\.49\.19\) matching 8\.49/
  );
  assert.throws(
    () => resolveEicVersionPair(['8.50.0', '8.49.20-latest'], '8.49'),
    /No release EIC versions matching 8\.49/
  );
  assert.throws(
    () => resolveHighestEicVersion(['8.50.0'], '8.49'),
    /No release EIC versions matching 8\.49/
  );
});

test('deploy_auto_minor_selects_second_highest_and_returns_highest', async () => {
  const page = await browser.newPage();
  page.setDefaultTimeout(3000);
  const dir = await mkdtemp(join(tmpdir(), 'deploy-auto-ver-test-'));
  const postgresCA = join(dir, 'postgres-ca.crt');
  const redisCA = join(dir, 'redis-ca.pem');
  await writeFile(postgresCA, 'fake-ca\n');
  await writeFile(redisCA, 'fake-ca\n');
  const logs = [];
  try {
    await page.setContent(`
      <style>
        .arrow-icon { display: inline-block; min-width: 24px; min-height: 20px; padding: 4px; }
        .sapMSelectList { list-style: none; padding: 4px; margin: 0; }
        .sapMSelectList li { min-height: 20px; padding: 4px; }
      </style>
      <button id="deploy-solution">Deploy Solution</button>
      <section id="solution-step" style="display: none">
        <div role="combobox" aria-label="Solution">
          <span class="selected">Edge Integration Cell (dev)</span>
          <span id="view--solutionsList-arrow" class="arrow-icon"></span>
        </div>
        <label>Deployment Name<input id="deployment-name"></label>
        <div role="combobox" aria-label="Version">
          <span class="selected"></span>
          <span id="view--versionCombo-arrow" class="arrow-icon"></span>
        </div>
        <button id="step1">Next Step</button>
      </section>
      <section id="namespace-step" style="display: none">
        <div id="deploy--namespacesForm--Form--Grid">
          <label>Edge Integration Cell (main namespace)<input id="main-ns"></label>
          <label>Edge Security Artifact Secrets<input id="secrets-ns"></label>
          <label>Edge Local Authorization<input id="ela-ns"></label>
          <label>Default Virtual Host<input id="vhost"></label>
          <label>Default Virtual Host Key Alias<input id="key-alias"></label>
          <label><input type="checkbox" id="shared-fs">Enable shared file system</label>
          <label>Shared File System Storage<input id="storage-class"></label>
        </div>
        <button id="step2a">Next Step</button>
      </section>
      <section id="step2" style="display: none">
        <button id="step2-next">Next Step</button>
      </section>
      <section id="services-step" style="display: none">
        <label>Deployment Name<input id="services-deployment"></label>
        <label>Edge Integration Cell<input id="services-ns"></label>
        <label>PostgreSQL Hostname<input id="pg-host"></label>
        <label>PostgreSQL Port<input id="pg-port"></label>
        <label>PostgreSQL DB Name<input id="pg-db"></label>
        <label>PostgreSQL Username<input id="pg-user"></label>
        <label>PostgreSQL Password<input id="pg-pass" type="password"></label>
        <input type="file" id="pg-ca" role="button" title="Activate to Select a File" aria-label="Browse or drop a file">
        <label>Redis Addresses<input id="redis-addr"></label>
        <label>Redis Password<input id="redis-pass" type="password"></label>
        <input type="file" id="redis-ca" role="button" title="Activate to Select a File" aria-label="Browse or drop a file">
        <label>Redis Server Name<input id="redis-server"></label>
        <button id="step3">Next Step</button>
      </section>
      <section id="gateways-step" style="display: none">
        <label>Deployment Name<input id="gateways-deployment"></label>
        <label>IstioGateways (main namespace)<input id="gateways-ns"></label>
        <button id="step4">Next Step</button>
      </section>
      <section id="review-step" style="display: none">
        <button id="deploy" title="Default Action">Deploy</button>
      </section>
      <div id="sap-ui-static">
        <div id="solutions-popover" class="sapMPopover" hidden>
          <ul role="listbox" class="sapMSelectList">
            <li role="option">Edge Integration Cell (dev)</li>
          </ul>
        </div>
        <div id="versions-popover" class="sapMPopover" hidden>
          <ul role="listbox" class="sapMSelectList">
            <li role="option">8.50.0</li>
            <li role="option">8.49.19</li>
            <li role="option">8.49.16</li>
            <li role="option">8.49.20-latest-20260211</li>
          </ul>
        </div>
      </div>
      <output id="deployed">false</output>
      <output id="version-clicked">none</output>
      <script>
        const sections = ['solution-step', 'namespace-step', 'step2', 'services-step', 'gateways-step', 'review-step'];
        function showOnly(id) {
          sections.forEach(s => document.getElementById(s).style.display = 'none');
          document.getElementById(id).style.display = 'block';
        }
        document.getElementById('deploy-solution').onclick = () => showOnly('solution-step');
        document.getElementById('view--solutionsList-arrow').onclick = () => {
          document.getElementById('versions-popover').hidden = true;
          const pop = document.getElementById('solutions-popover');
          pop.hidden = !pop.hidden;
        };
        document.querySelectorAll('#solutions-popover li').forEach(li => {
          li.onclick = () => { document.getElementById('solutions-popover').hidden = true; };
        });
        document.getElementById('view--versionCombo-arrow').onclick = () => {
          document.getElementById('solutions-popover').hidden = true;
          const pop = document.getElementById('versions-popover');
          pop.hidden = !pop.hidden;
        };
        document.querySelectorAll('#versions-popover li').forEach(li => {
          li.onclick = () => {
            document.getElementById('version-clicked').textContent = li.textContent;
            document.getElementById('versions-popover').hidden = true;
          };
        });
        document.getElementById('step1').onclick = () => showOnly('namespace-step');
        document.getElementById('step2a').onclick = () => showOnly('step2');
        document.getElementById('step2-next').onclick = () => showOnly('services-step');
        document.getElementById('step3').onclick = () => showOnly('gateways-step');
        document.getElementById('step4').onclick = () => showOnly('review-step');
        document.getElementById('deploy').onclick = () => document.getElementById('deployed').textContent = 'true';
      </script>
    `);

    const cell = {
      deployment: 'pr-1-eic-1',
      eic: {
        solution: 'Edge Integration Cell (dev)',
        version: '8.49',
        namespaces: { main: 'edge-icell-1', secrets: 'edge-icell-secrets-1', ela: 'edge-icell-ela-1', services: 'edge-icell-services-1', gateways: 'istio-gateways-1' },
        virtualHost: 'eic-1.apps.x',
        keyAlias: 'slv-ic',
        sharedFsStorageClass: 'nfs-rwx',
        servicesDeployment: 'pr-1-eic-1-services',
        gatewaysDeployment: 'pr-1-eic-1-gateways',
      },
      services: {
        postgres: { host: 'h', port: 'p', database: 'd', username: 'u', password: 'pw' },
        datastore: { type: 'redis', address: 'a', mode: 'standalone', password: 'pw', serverName: 's', username: '' },
      },
      files: { postgresCA, redisCA },
    };

    const resolved = await elmPages.deployEic(page, { clusterName: 'hcp-x', cell, log: (m) => logs.push(m) });
    assert.deepEqual(resolved, { installVersion: '8.49.16', upgradeVersion: '8.49.19' });
    assert.equal(await page.locator('#version-clicked').innerText(), '8.49.16');
    assert.equal(await page.locator('#deployed').innerText(), 'true');
    assert.ok(logs.some((m) => m.includes('8.49.16') && m.includes('8.49.19')));
  } finally {
    await page.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('upgrade_auto_minor_selects_highest_and_returns_resolved_version', async () => {
  const page = await browser.newPage();
  page.setDefaultTimeout(3000);
  const logs = [];
  try {
    await page.setContent(`
      <style>
        div, button { min-height: 20px; padding: 4px; }
      </style>
      <div role="grid" aria-label="All Deployments">
        <div id="row"><span>pr-1-eic-1</span> <span>8.49.18</span> Successful</div>
      </div>
      <button id="operations-label" aria-label="Operations" style="display: none">Operations</button>
      <dialog id="operations-menu" style="display: none">
        <div id="upgrade-option">Upgrade</div>
      </dialog>
      <section id="upgrade-wizard" style="display: none">
        <div id="upgrade--versionsListUpgrade-list">
          <div>8.50.0</div>
          <div>8.49.19</div>
          <div>8.49.18</div>
        </div>
        <button id="step1">Next Step</button>
        <button id="step2" style="display: none">Next Step</button>
        <button id="step3" style="display: none">Next Step</button>
        <button id="step4" style="display: none">Next Step</button>
        <button id="upgrade-btn" style="display: none">Upgrade</button>
      </section>
      <output id="upgraded">false</output>
      <output id="version-clicked">none</output>
      <script>
        document.getElementById('row').onclick = () => {
          document.getElementById('operations-label').style.display = 'block';
        };
        document.getElementById('operations-label').onclick = () => {
          document.getElementById('operations-menu').style.display = 'block';
        };
        document.getElementById('upgrade-option').onclick = () => {
          document.getElementById('operations-menu').style.display = 'none';
          document.getElementById('upgrade-wizard').style.display = 'block';
        };
        document.querySelectorAll('#upgrade--versionsListUpgrade-list div').forEach(div => {
          div.onclick = () => {
            document.getElementById('version-clicked').textContent = div.textContent;
          };
        });
        document.getElementById('step1').onclick = () => {
          document.getElementById('step1').style.display = 'none';
          document.getElementById('step2').style.display = 'block';
        };
        document.getElementById('step2').onclick = () => {
          document.getElementById('step2').style.display = 'none';
          document.getElementById('step3').style.display = 'block';
        };
        document.getElementById('step3').onclick = () => {
          document.getElementById('step3').style.display = 'none';
          document.getElementById('step4').style.display = 'block';
        };
        document.getElementById('step4').onclick = () => {
          document.getElementById('step4').style.display = 'none';
          document.getElementById('upgrade-btn').style.display = 'block';
        };
        document.getElementById('upgrade-btn').onclick = () => {
          document.getElementById('upgraded').textContent = 'true';
        };
      </script>
    `);

    const resolved = await elmPages.upgradeEic(page, {
      clusterName: 'hcp-x',
      deployment: 'pr-1-eic-1',
      version: '8.49',
      log: (m) => logs.push(m),
    });
    assert.equal(resolved, '8.49.19');
    assert.equal(await page.locator('#version-clicked').innerText(), '8.49.19');
    assert.equal(await page.locator('#upgraded').innerText(), 'true');
    assert.ok(logs.some((m) => m.includes('8.49.19')));
  } finally { await page.close(); }
});

test('upgrade_live_ui5_combobox_with_dates_and_five_step_tabs', async () => {
  const page = await browser.newPage();
  try {
    await page.setContent(`
      <table role="grid" aria-label="All Deployments">
        <tr>
          <td>pr-176-eic</td><td>8.49.18</td><td>Successful</td>
          <td><button aria-label="Operations">...</button></td>
        </tr>
      </table>
      <div id="op-menu" style="display:none">
        <div role="menuitem" onclick="openUpgrade()">Upgrade</div>
      </div>
      <div id="upgrade-dialog" role="dialog" aria-label="Upgrade: pr-176-eic" style="display:none">
        <div role="tablist">
          <div role="tab" aria-selected="true" id="tab-0">Solution Information</div>
          <div role="tab" aria-selected="false" id="tab-1">Dependencies</div>
          <div role="tab" aria-selected="false" id="tab-2">Edge Integration Cell Services</div>
          <div role="tab" aria-selected="false" id="tab-3">IstioGateways</div>
          <div role="tab" aria-selected="false" id="tab-4">Review</div>
        </div>
        <div id="xmlview--versionsListUpgrade">
          <div class="sapMComboBoxBase">
            <label for="xmlview--ver-inner">Version:</label>
            <input id="xmlview--ver-inner" role="combobox" aria-label="Version" value="8.50.1" />
            <span id="xmlview--ver-arrow" role="button" aria-label="Select Options" onclick="toggleCombo()">v</span>
          </div>
        </div>
        <div id="footer">
          <button id="next-btn" style="display:none" onclick="nextTab()">Next Step</button>
          <button id="upgrade-btn" disabled onclick="submitUpgrade()">Upgrade</button>
        </div>
      </div>
      <div class="sapMComboBoxBasePicker" role="dialog" aria-label="Available Values" style="display:none">
        <div id="xmlview--ver-popup-list">
          <ul role="listbox">
            <li role="option" onclick="pick('8.50.1')">8.50.1 2026-12-10 Object Status</li>
            <li role="option" onclick="pick('8.50.0')">8.50.0 2026-11-13 Object Status</li>
            <li role="option" onclick="pick('8.49.20-rc.1')">8.49.20-rc.1 2026-12-05 Object Status</li>
            <li role="option" onclick="pick('8.49.19')">8.49.19 2026-12-02 Object Status</li>
            <li role="option" onclick="pick('8.49.18')">8.49.18 2026-11-20 Object Status</li>
          </ul>
        </div>
      </div>
      <div id="result-version"></div>
      <div id="result-steps">0</div>
      <div id="result-upgraded">false</div>
      <script>
        let tab = 0;
        let steps = 0;
        document.querySelector('[aria-label="Operations"]').onclick = () => {
          document.getElementById('op-menu').style.display = 'block';
        };
        function openUpgrade() {
          document.getElementById('op-menu').style.display = 'none';
          document.getElementById('upgrade-dialog').style.display = 'block';
        }
        function toggleCombo() {
          const picker = document.querySelector('.sapMComboBoxBasePicker');
          picker.style.display = picker.style.display === 'none' ? 'block' : 'none';
        }
        function pick(v) {
          document.getElementById('xmlview--ver-inner').value = v;
          document.getElementById('result-version').innerText = v;
          document.querySelector('.sapMComboBoxBasePicker').style.display = 'none';
          document.getElementById('next-btn').style.display = 'inline-block';
          document.getElementById('upgrade-btn').style.display = 'none';
        }
        function nextTab() {
          steps += 1;
          document.getElementById('result-steps').innerText = String(steps);
          document.getElementById('tab-' + tab).setAttribute('aria-selected', 'false');
          tab += 1;
          document.getElementById('tab-' + tab).setAttribute('aria-selected', 'true');
          if (tab === 4) {
            document.getElementById('next-btn').style.display = 'none';
            const up = document.getElementById('upgrade-btn');
            up.style.display = 'inline-block';
            up.disabled = false;
          }
        }
        function submitUpgrade() {
          document.getElementById('result-upgraded').innerText = 'true';
        }
      </script>
    `);
    const logs = [];
    const resolved = await elmPages.upgradeEic(page, {
      clusterName: 'c1',
      deployment: 'pr-176-eic',
      version: '8.49',
      log: (msg) => logs.push(msg),
    });
    assert.equal(resolved, '8.49.19');
    assert.equal(await page.locator('#result-version').innerText(), '8.49.19');
    assert.equal(await page.locator('#result-steps').innerText(), '4');
    assert.equal(await page.locator('#result-upgraded').innerText(), 'true');
    assert.ok(logs.some((m) => m.includes('8.49.19')));
  } finally { await page.close(); }
});

test('compare_release_versions', () => {
  assert.equal(compareReleaseVersions('8.49.19', '8.49.18') > 0, true);
  assert.equal(compareReleaseVersions('8.49.19', '8.49.19'), 0);
  assert.equal(compareReleaseVersions('8.49.18', '8.49.19') < 0, true);
  assert.equal(compareReleaseVersions('8.50.0', '8.49.99') > 0, true);
  assert.equal(compareReleaseVersions('8.49.20-rc.1', '8.49.19'), null);
  assert.equal(compareReleaseVersions('8.49', '8.49.19'), null);
});

test('upgrade_skips_when_already_at_or_above_explicit_version', async () => {
  const page = await browser.newPage();
  page.setDefaultTimeout(3000);
  try {
    await page.setContent(`
      <table role="grid" aria-label="All Deployments">
        <tr>
          <td>pr-176-eic</td>
          <td>8.49.19</td>
          <td><button aria-label="Operations" onclick="document.getElementById('ops-clicked').innerText = 'true'">...</button></td>
        </tr>
        <tr class="sapMListTblSubRow">
          <td>Last Operation Status</td>
          <td>Successful</td>
        </tr>
      </table>
      <div id="ops-clicked">false</div>
    `);
    for (const target of ['8.49.19', '8.49.18']) {
      const logs = [];
      const resolved = await elmPages.upgradeEic(page, {
        clusterName: 'c1',
        deployment: 'pr-176-eic',
        version: target,
        log: (m) => logs.push(m),
      });
      assert.equal(resolved, null);
      assert.equal(await page.locator('#ops-clicked').innerText(), 'false');
      assert.ok(logs.some((m) => m.includes('skipping upgrade')));
    }
  } finally { await page.close(); }
});

test('upgrade_skips_when_upgrade_menu_item_absent_or_disabled', async () => {
  const page = await browser.newPage();
  page.setDefaultTimeout(3000);
  try {
    // Case 1: Upgrade item disabled in UI5 menu
    await page.setContent(`
      <table role="grid" aria-label="All Deployments">
        <tr>
          <td>pr-176-eic</td><td>8.49.18</td><td>Successful</td>
          <td><button aria-label="Operations" onclick="document.getElementById('op-menu').style.display='block'">...</button></td>
        </tr>
      </table>
      <div id="op-menu" style="display:none">
        <div role="menuitem" class="sapUiMnuItm">Download Kubernetes Resources</div>
        <div role="menuitem" aria-disabled="true" class="sapUiMnuItm sapUiMnuItmDsbl">Upgrade</div>
      </div>
    `);
    const logsDisabled = [];
    assert.equal(
      await elmPages.upgradeEic(page, { clusterName: 'c1', deployment: 'pr-176-eic', version: '8.49', log: (m) => logsDisabled.push(m) }),
      null,
    );
    assert.ok(logsDisabled.some((m) => m.includes('no enabled Upgrade action')));

    // Case 2: Upgrade item absent
    await page.setContent(`
      <table role="grid" aria-label="All Deployments">
        <tr>
          <td>pr-176-eic</td><td>8.49.18</td><td>Successful</td>
          <td><button aria-label="Operations" onclick="document.getElementById('op-menu').style.display='block'">...</button></td>
        </tr>
      </table>
      <div id="op-menu" style="display:none">
        <div role="menuitem">Download Kubernetes Resources</div>
      </div>
    `);
    const logsAbsent = [];
    assert.equal(
      await elmPages.upgradeEic(page, { clusterName: 'c1', deployment: 'pr-176-eic', version: '8.49', log: (m) => logsAbsent.push(m) }),
      null,
    );
    assert.ok(logsAbsent.some((m) => m.includes('no enabled Upgrade action')));
  } finally { await page.close(); }
});

test('upgrade_skips_when_auto_spec_has_no_matching_or_higher_version', async () => {
  const page = await browser.newPage();
  page.setDefaultTimeout(3000);
  try {
    const setupDialog = async (currentVersion, optionTexts) => {
      await page.setContent(`
        <table role="grid" aria-label="All Deployments">
          <tr>
            <td>pr-176-eic</td>
            <td>${currentVersion}</td>
            <td><button aria-label="Operations" onclick="document.getElementById('op-menu').style.display='block'">...</button></td>
          </tr>
          <tr class="sapMListTblSubRow">
            <td>Last Operation Status</td>
            <td>Successful</td>
          </tr>
        </table>
        <div id="op-menu" style="display:none">
          <div role="menuitem" onclick="openUpgrade()">Upgrade</div>
        </div>
        <div id="upgrade-dialog" role="dialog" style="display:none">
          <div id="xmlview--versionsListUpgrade">
            <div class="sapMComboBoxBase">
              <input role="combobox" aria-label="Version" value="${currentVersion}" />
              <span id="xmlview--ver-arrow" role="button" onclick="toggleCombo()">v</span>
            </div>
          </div>
          <button id="cancel-btn" onclick="cancelDialog()">Cancel</button>
        </div>
        <div class="sapMComboBoxBasePicker" role="dialog" style="display:none">
          <div id="xmlview--ver-popup-list">
            <ul role="listbox">
              ${optionTexts.map((t) => `<li role="option">${t}</li>`).join('')}
            </ul>
          </div>
        </div>
        <div id="cancelled">false</div>
        <script>
          function openUpgrade() {
            document.getElementById('op-menu').style.display = 'none';
            document.getElementById('upgrade-dialog').style.display = 'block';
          }
          function toggleCombo() {
            const p = document.querySelector('.sapMComboBoxBasePicker');
            p.style.display = p.style.display === 'none' ? 'block' : 'none';
          }
          function cancelDialog() {
            document.getElementById('upgrade-dialog').style.display = 'none';
            document.getElementById('cancelled').innerText = 'true';
          }
        </script>
      `);
    };

    // No 8.49.x release offered (only 8.50.0 and 8.49.20-rc.1)
    await setupDialog('8.49.18', ['8.50.0 2026-11-13 Object Status', '8.49.20-rc.1 2026-12-05 Object Status']);
    const logsNoMatch = [];
    assert.equal(
      await elmPages.upgradeEic(page, { clusterName: 'c1', deployment: 'pr-176-eic', version: '8.49', log: (m) => logsNoMatch.push(m) }),
      null,
    );
    assert.equal(await page.locator('#cancelled').innerText(), 'true');
    assert.ok(logsNoMatch.some((m) => m.includes('skipping upgrade')));

    // Already on highest offered 8.49.19
    await setupDialog('8.49.19', ['8.50.0 2026-11-13 Object Status', '8.49.19 2026-12-02 Object Status']);
    const logsAlreadyHighest = [];
    assert.equal(
      await elmPages.upgradeEic(page, { clusterName: 'c1', deployment: 'pr-176-eic', version: '8.49', log: (m) => logsAlreadyHighest.push(m) }),
      null,
    );
    assert.equal(await page.locator('#cancelled').innerText(), 'true');
    assert.ok(logsAlreadyHighest.some((m) => m.includes('already at version 8.49.19')));
  } finally { await page.close(); }
});

test('deploy_ui5_combobox_and_inline_step1_properties', () => deployUi5('Other', 'nfs-rwx'));
test('deploy_ui5_sets_cloud_connector_virtual_host_when_configured', () => deployUi5('Other', 'nfs-rwx', undefined, 'integration-cell-api-1:8080'));
test('deploy_ui5_switches_away_from_incompatible_preselected_version', () => deployUi5('Other', 'nfs-rwx', 'incompatible-version'));
test('deploy_rosa_internal_without_shared_storage', () => deployUi5('AWS', ''));
test('deploy_aro_internal_with_shared_storage', () => deployUi5('Azure', 'azurefile-csi'));

test('ROSA waits for inline properties and restores cleared host fields after UI5 redraw', () => deployUi5('AWS', '', 'redraw'));
test('ROSA waits for the host commit before entering the alias', () => deployUi5('AWS', '', 'commit'));
test('ROSA retries with keyboard input when UI5 drops bulk input', () => deployUi5('AWS', '', 'keyboard'));
test('ROSA refills lost values when Next Step leaves Solution Information open', () => deployUi5('AWS', '', 'reject'));
test('ROSA stops before advancing if UI5 repeatedly clears the key alias', () => deployUi5('AWS', '', 'clear'));

async function deployUi5(provider, storageClass, resetMode, cloudConnectorVirtualHost = '') {
  const internal = provider !== 'Other';
  const page = await browser.newPage();
  page.setDefaultTimeout(3000);
  const dir = await mkdtemp(join(tmpdir(), 'deploy-ui5-inline-test-'));
  const postgresCA = join(dir, 'postgres-ca.crt');
  const redisCA = join(dir, 'redis-ca.pem');
  await writeFile(postgresCA, 'fake-ca\n');
  await writeFile(redisCA, 'fake-ca\n');
  try {
    await page.setContent(`
      <style>
        .sapMInputBaseIcon, .sapMSltArrow { display: inline-block; min-width: 24px; min-height: 20px; padding: 4px; }
        .sapMCb { display: inline-block; width: 20px; height: 20px; }
        .sapMListUl { list-style: none; padding: 4px; margin: 0; }
        .sapMListUl li { min-height: 20px; padding: 4px; }
      </style>
      <button id="deploy-solution">Deploy Solution</button>
      <section id="step1-section" style="display: none">
        <div role="combobox" aria-label="Solution" class="sapMSlt">
          <span class="selected">Edge Integration Cell (dev)</span>
          <span id="view--solutionsList-arrow" class="sapMSltArrow"></span>
        </div>
        <label>Deployment Name<input id="deployment-name" value="Edge Integration Cell"></label>
        <div class="sapMInputBase">
          <input id="view--ver-inner" role="combobox" aria-label="Version" value="8.50.1">
          <span id="view--ver-arrow" class="sapMInputBaseIcon"></span>
        </div>
        <div id="namespaces-section">
          <label>Edge Integration Cell (main namespace)<input id="main-ns"></label>
          <label>Edge Security Artifact Secrets<input id="secrets-ns"></label>
          <label>Edge Local Authorization<input id="ela-ns"></label>
        </div>
        <div id="solution-properties-section">
          <div class="sapUiFormResGridLbl"><label><bdi>Enable Shared File System</bdi></label></div>
          <div class="sapUiFormResGridEl"><div id="shared-fs" role="checkbox" aria-checked="false" class="sapMCb"></div></div>
          <label id="storage-class-wrap" style="display: none">Shared File System Storage<input id="storage-class"></label>
          <label>Default Virtual Host<input id="vhost"></label>
          <label>Default Virtual Host Key Alias<input id="key-alias"></label>
          <div class="sapUiFormResGridLbl"><label><bdi>Enable Default Virtual Host HTTP</bdi></label></div>
          <div class="sapUiFormResGridEl"><div id="http-enable" role="checkbox" aria-checked="false" class="sapMCb"></div></div>
          <div class="sapUiFormResGridLbl"><label><bdi>Cloud Connector Virtual Host:</bdi></label></div>
          <div class="sapUiFormResGridEl"><input id="cloud-connector-vhost"></div>
        </div>
        <button id="step1-next">Next Step</button>
      </section>
      <section id="dependencies-step" style="display: none">
        <button id="step2-next">Next Step</button>
      </section>
      <section id="services-step" style="display: none">
        <label>Deployment Name<input id="services-deployment" value="Edge Integration Cell Services"></label>
        <label>Edge Integration Cell Services (main namespace)<input id="services-ns" value="edge-icell-services"></label>
        <div class="sapMInputBase">
          <input id="db-type-inner" role="combobox" aria-label="Database Type" value="Internal">
          <span id="db-type-arrow" class="sapMInputBaseIcon"></span>
        </div>
        <label>PostgreSQL Storage Class<input id="pg-class"></label>
        <label>Redis Storage Class<input id="redis-class"></label>
        <div id="postgres-fields" style="display: none">
          <label>PostgreSQL Hostname<input id="pg-host"></label>
          <label>PostgreSQL Port<input id="pg-port"></label>
          <label>PostgreSQL DB Name<input id="pg-db"></label>
          <label>PostgreSQL Username<input id="pg-user"></label>
          <label>PostgreSQL Password<input id="pg-pass" type="password"></label>
          <div class="sapUiFormResGridLbl"><label><bdi>PostgreSQL TLS Root Certificate</bdi></label></div>
          <div class="sapUiFormResGridEl"><input type="file" id="pg-ca" style="opacity: 0"></div>
        </div>
        <div class="sapMInputBase">
          <input id="ds-type-inner" role="combobox" aria-label="Datastore Type" value="Internal">
          <span id="ds-type-arrow" class="sapMInputBaseIcon"></span>
        </div>
        <div id="valkey-fields" style="display: none">
          <label>Valkey Address<input id="valkey-addr"></label>
          <div class="sapMInputBase">
            <input id="valkey-mode-inner" role="combobox" aria-label="Valkey Mode" value="standalone">
            <span id="valkey-mode-arrow" class="sapMInputBaseIcon"></span>
          </div>
          <label>Valkey Username<input id="valkey-user"></label>
          <label>Valkey Password<input id="valkey-pass" type="password"></label>
          <div class="sapUiFormResGridLbl"><label><bdi>Valkey TLS Certificate</bdi></label></div>
          <div class="sapUiFormResGridEl"><input type="file" id="valkey-ca" style="opacity: 0"></div>
          <label>Valkey Server Name<input id="valkey-server"></label>
        </div>
        <button id="step3-next">Next Step</button>
      </section>
      <section id="gateways-step" style="display: none">
        <label>Deployment Name<input id="gateways-deployment" value="IstioGateways"></label>
        <label>IstioGateways (main namespace)<input id="gateways-ns" value="istio-gateways"></label>
        <div class="sapMInputBase">
          <input id="ingress-type-inner" role="combobox" aria-label="Ingress Service Type" value="LoadBalancer">
          <span id="ingress-type-arrow" class="sapMInputBaseIcon"></span>
        </div>
        <div class="sapUiFormResGridLbl"><label><bdi>Client IP Preservation</bdi></label></div>
        <div class="sapUiFormResGridEl"><div id="client-ip-cb" role="checkbox" aria-checked="false" class="sapMCb"></div></div>
        <div class="sapMInputBase">
          <input id="lb-provider-inner" role="combobox" aria-label="Load Balancer Provider" value="">
          <span id="lb-provider-arrow" class="sapMInputBaseIcon"></span>
        </div>
        <button id="step4-next">Next Step</button>
      </section>
      <section id="review-step" style="display: none">
        <button id="deploy" title="Default Action">Deploy</button>
      </section>
      <div id="sap-ui-static">
        <div id="solutions-popover" class="sapMPopover" hidden>
          <ul role="listbox" class="sapMSelectList">
            <li role="option">Edge Integration Cell (dev)</li>
          </ul>
        </div>
        <div id="versions-popover" class="sapMPopover" hidden>
          <ul role="listbox" class="sapMListUl">
            <li role="option">8.50.1</li>
            <li role="option">8.49.19</li>
            <li role="option">8.49.18</li>
          </ul>
        </div>
        <div id="db-type-popover" class="sapMPopover" hidden>
          <ul role="listbox" class="sapMListUl">
            <li role="option">Internal</li>
            <li role="option">PostgreSQL</li>
          </ul>
        </div>
        <div id="ds-type-popover" class="sapMPopover" hidden>
          <ul role="listbox" class="sapMListUl">
            <li role="option">Internal</li>
            <li role="option">Redis</li>
            <li role="option">Valkey</li>
          </ul>
        </div>
        <div id="valkey-mode-popover" class="sapMPopover" hidden>
          <ul role="listbox" class="sapMListUl">
            <li role="option">standalone</li>
            <li role="option">cluster</li>
          </ul>
        </div>
        <div id="lb-provider-popover" class="sapMPopover" hidden>
          <ul role="listbox" class="sapMListUl">
            <li role="option">AWS</li>
            <li role="option">Azure</li>
            <li role="option">GCP</li>
            <li role="option">Other</li>
          </ul>
        </div>
      </div>
      <output id="deployed">false</output>
      <output id="version-clicked">none</output>
      <script>
        const sections = ['step1-section', 'dependencies-step', 'services-step', 'gateways-step', 'review-step'];
        function showOnly(id) {
          sections.forEach(s => document.getElementById(s).style.display = 'none');
          document.getElementById(id).style.display = 'block';
        }
        function hideAllPopovers(exceptId) {
          document.querySelectorAll('#sap-ui-static .sapMPopover').forEach(p => {
            if (p.id !== exceptId) p.hidden = true;
          });
        }
        document.getElementById('deploy-solution').onclick = () => showOnly('step1-section');
        document.getElementById('view--solutionsList-arrow').onclick = () => {
          hideAllPopovers('solutions-popover');
          const pop = document.getElementById('solutions-popover');
          pop.hidden = !pop.hidden;
        };
        document.querySelectorAll('#solutions-popover li').forEach(li => {
          li.onclick = () => { document.getElementById('solutions-popover').hidden = true; };
        });
        document.getElementById('view--ver-inner').onclick = (e) => e.target.select();
        document.getElementById('view--ver-arrow').onclick = () => {
          hideAllPopovers('versions-popover');
          const pop = document.getElementById('versions-popover');
          pop.hidden = !pop.hidden;
        };
        document.querySelectorAll('#versions-popover li').forEach(li => {
          li.onclick = () => {
            document.getElementById('version-clicked').textContent = li.textContent;
            document.getElementById('view--ver-inner').value = li.textContent;
            document.getElementById('versions-popover').hidden = true;
          };
        });
        document.getElementById('db-type-arrow').onclick = () => {
          hideAllPopovers('db-type-popover');
          const pop = document.getElementById('db-type-popover');
          pop.hidden = !pop.hidden;
        };
        document.querySelectorAll('#db-type-popover li').forEach(li => {
          li.onclick = () => {
            document.getElementById('db-type-inner').value = li.textContent;
            document.getElementById('postgres-fields').style.display = li.textContent === 'PostgreSQL' ? 'block' : 'none';
            document.getElementById('db-type-popover').hidden = true;
          };
        });
        document.getElementById('ds-type-arrow').onclick = () => {
          hideAllPopovers('ds-type-popover');
          const pop = document.getElementById('ds-type-popover');
          pop.hidden = !pop.hidden;
        };
        document.querySelectorAll('#ds-type-popover li').forEach(li => {
          li.onclick = () => {
            document.getElementById('ds-type-inner').value = li.textContent;
            document.getElementById('valkey-fields').style.display = li.textContent === 'Valkey' ? 'block' : 'none';
            document.getElementById('ds-type-popover').hidden = true;
          };
        });
        document.getElementById('valkey-mode-arrow').onclick = () => {
          hideAllPopovers('valkey-mode-popover');
          const pop = document.getElementById('valkey-mode-popover');
          pop.hidden = !pop.hidden;
        };
        document.querySelectorAll('#valkey-mode-popover li').forEach(li => {
          li.onclick = () => {
            document.getElementById('valkey-mode-inner').value = li.textContent;
            document.getElementById('valkey-mode-popover').hidden = true;
          };
        });
        document.getElementById('lb-provider-arrow').onclick = () => {
          hideAllPopovers('lb-provider-popover');
          const pop = document.getElementById('lb-provider-popover');
          pop.hidden = !pop.hidden;
        };
        document.querySelectorAll('#lb-provider-popover li').forEach(li => {
          li.onclick = () => {
            document.getElementById('lb-provider-inner').value = li.textContent;
            document.getElementById('lb-provider-popover').hidden = true;
          };
        });
        document.getElementById('client-ip-cb').onclick = () => {
          const el = document.getElementById('client-ip-cb');
          const next = el.getAttribute('aria-checked') !== 'true';
          el.setAttribute('aria-checked', String(next));
          document.getElementById('lb-provider-inner').value = '';
        };
        document.getElementById('shared-fs').onclick = () => {
          const el = document.getElementById('shared-fs');
          const next = el.getAttribute('aria-checked') !== 'true';
          el.setAttribute('aria-checked', String(next));
          document.getElementById('storage-class-wrap').style.display = next ? 'inline-block' : 'none';
          // Simulate UI5 re-rendering Solution Properties and wiping previously typed values.
          document.getElementById('vhost').value = '';
          document.getElementById('key-alias').value = '';
        };
        document.getElementById('http-enable').onclick = () => {
          const el = document.getElementById('http-enable');
          el.setAttribute('aria-checked', String(el.getAttribute('aria-checked') !== 'true'));
        };
        document.getElementById('step1-next').onclick = () => {
          if (!document.getElementById('vhost').value || !document.getElementById('key-alias').value) return;
          showOnly('dependencies-step');
        };
        document.getElementById('step2-next').onclick = () => showOnly('services-step');
        document.getElementById('step3-next').onclick = () => showOnly('gateways-step');
        document.getElementById('step4-next').onclick = () => {
          if (!document.getElementById('lb-provider-inner').value) return;
          showOnly('review-step');
        };
        document.getElementById('deploy').onclick = () => document.getElementById('deployed').textContent = 'true';
      </script>
    `);

    if (internal) {
      // Exercise the switch back from external settings and an already checked box.
      await page.evaluate(() => {
        document.querySelector('#db-type-inner').value = 'PostgreSQL';
        document.querySelector('#ds-type-inner').value = 'Valkey';
        document.querySelector('#shared-fs').click();
      });
    }
    if (resetMode === 'incompatible-version') {
      await page.evaluate(() => {
        const next = document.querySelector('#step1-next');
        const props = document.querySelector('#solution-properties-section');
        next.style.display = 'none';
        const banner = document.createElement('div');
        banner.id = 'props-error';
        banner.textContent = 'The solution properties cannot be displayed. For more information, please see the error message below.';
        props.after(banner);
        const dates = { '8.50.1': '2026-12-10', '8.49.19': '2026-12-02', '8.49.18': '2026-11-11' };
        document.querySelectorAll('#versions-popover li').forEach(li => {
          const ver = li.textContent.trim();
          if (dates[ver]) li.textContent = `${ver} ${dates[ver]}`;
          li.addEventListener('click', () => {
            if (!li.textContent.trim().startsWith('8.50.1')) {
              banner.remove();
              next.style.display = '';
            }
          });
        });
      });
    } else if (resetMode) {
      await page.evaluate(mode => {
        const namespaces = document.querySelector('#namespaces-section');
        const properties = document.querySelector('#solution-properties-section');
        const next = document.querySelector('#step1-next');
        const host = document.querySelector('#vhost');
        const alias = document.querySelector('#key-alias');
        // UI5 can render the label and the corresponding input in sibling cells.
        host.parentElement.outerHTML = '<div class="sapUiFormResGridLbl"><label><bdi>Default Virtual Host:</bdi></label></div>' +
          '<div class="sapUiFormResGridEl"><input id="vhost"></div>';
        alias.setAttribute('aria-label', 'Default Virtual Host Key Alias: *');
        namespaces.remove();
        document.querySelector('#deployment-name').onblur = () => {
          setTimeout(() => properties.before(namespaces), 100);
        };
        next.dataset.clicks = '0';
        next.addEventListener('click', () => {
          next.dataset.clicks = String(Number(next.dataset.clicks) + 1);
        });
        if (mode === 'commit') {
          // A pending host change redraws both fields if another edit races it.
          const input = document.querySelector('#vhost');
          let pending;
          input.onblur = () => {
            pending = setTimeout(() => { pending = null; }, 400);
          };
          alias.oninput = () => {
            if (pending) input.value = alias.value = '';
          };
          return;
        }
        if (mode === 'keyboard') {
          for (const input of [document.querySelector('#vhost'), alias]) {
            let typed = false;
            input.onkeydown = event => { if (event.key.length === 1 && !event.ctrlKey && !event.metaKey) typed = true; };
            input.onblur = () => { if (!typed) input.value = ''; };
          }
          return;
        }
        if (mode === 'reject') {
          next.addEventListener('click', () => {
            document.querySelector('#vhost').value = '';
            alias.value = '';
          }, { capture: true, once: true });
          return;
        }
        alias.onblur = () => {
          if (mode === 'redraw') alias.onblur = null;
          setTimeout(() => {
            document.querySelector('#vhost').value = '';
            alias.value = '';
          }, 50);
        };
      }, resetMode);
    }

    const cell = {
      deployment: 'pr-176-eic',
      eic: {
        solution: 'Edge Integration Cell (dev)',
        version: '8.49',
        namespaces: { main: 'edge-icell', secrets: 'edge-icell-secrets', ela: 'edge-icell-ela', services: 'edge-icell-services', gateways: 'istio-gateways' },
        virtualHost: 'eic.apps.rosa.example-pr123.fake.p3.openshiftapps.com',
        keyAlias: 'slv-ic',
        ...(cloudConnectorVirtualHost && { cloudConnectorVirtualHost }),
        sharedFsStorageClass: storageClass,
        loadBalancerProvider: provider,
        servicesDeployment: 'pr-176-eic-services',
        gatewaysDeployment: 'pr-176-eic-gateways',
      },
      services: internal ? { datastore: { type: 'internal' } } : {
        postgres: { host: 'pg.svc', port: '5432', database: 'edgedb', username: 'u', password: 'pw' },
        datastore: { type: 'valkey-cluster', address: 'valkey.svc:6379', mode: 'cluster', password: 'pw', serverName: 'rec.svc', username: '' },
      },
      files: internal ? {} : { postgresCA, redisCA },
    };

    const logs = [];
    const deploy = () => elmPages.deployEic(page, { clusterName: 'hcp-x', cell, log: line => logs.push(line) });
    if (resetMode === 'clear') {
      await assert.rejects(deploy(), /did not retain Default Virtual Host/);
      assert.equal(await page.locator('#step1-next').getAttribute('data-clicks'), '0');
      return;
    }
    const resolved = await deploy();
    if (resetMode && resetMode !== 'incompatible-version') {
      assert.equal(logs.filter(line => line.includes('Re-entering')).length, resetMode === 'commit' ? 0 : 1);
      assert.equal(await page.locator('#step1-next').getAttribute('data-clicks'), resetMode === 'reject' ? '2' : '1');
      assert.ok(logs.every(line => !line.includes(cell.eic.virtualHost) && !line.includes(cell.eic.keyAlias) && (!cloudConnectorVirtualHost || !line.includes(cloudConnectorVirtualHost))));
    }
    assert.deepEqual(resolved, { installVersion: '8.49.18', upgradeVersion: '8.49.19' });
    assert.equal(await page.locator('#version-clicked').innerText(), resetMode === 'incompatible-version' ? '8.49.18 2026-11-11' : '8.49.18');
    assert.equal(await page.locator('#deployment-name').inputValue(), 'pr-176-eic');
    assert.equal(await page.locator('#main-ns').inputValue(), 'edge-icell');
    assert.equal(await page.locator('#vhost').inputValue(), cell.eic.virtualHost);
    assert.equal(await page.locator('#key-alias').inputValue(), 'slv-ic');
    assert.equal(await page.locator('#cloud-connector-vhost').inputValue(), cloudConnectorVirtualHost);
    assert.equal(await page.locator('#shared-fs').getAttribute('aria-checked'), String(Boolean(storageClass)));
    assert.equal(await page.locator('#http-enable').getAttribute('aria-checked'), 'false');
    assert.equal(await page.locator('#storage-class').inputValue(), storageClass);
    assert.equal(await page.locator('#services-deployment').inputValue(), 'pr-176-eic-services');
    if (internal) {
      for (const id of ['db-type-inner', 'ds-type-inner']) {
        assert.equal(await page.locator(`#${id}`).inputValue(), 'Internal');
      }
      for (const id of ['pg-class', 'redis-class', 'pg-host', 'valkey-addr', 'pg-ca', 'valkey-ca']) {
        assert.equal(await page.locator(`#${id}`).inputValue(), '');
      }
    } else {
      assert.equal(await page.locator('#pg-host').inputValue(), 'pg.svc');
      assert.equal(await page.locator('#valkey-addr').inputValue(), 'valkey.svc:6379');
      assert.equal(await page.locator('#valkey-mode-inner').inputValue(), 'cluster');
      assert.equal(await page.locator('#pg-ca').evaluate((el) => el.files?.[0]?.name), 'postgres-ca.crt');
      assert.equal(await page.locator('#valkey-ca').evaluate((el) => el.files?.[0]?.name), 'redis-ca.pem');
    }
    assert.equal(await page.locator('#client-ip-cb').getAttribute('aria-checked'), 'true');
    assert.equal(await page.locator('#lb-provider-inner').inputValue(), provider);
    assert.equal(await page.locator('#deployed').innerText(), 'true');
  } finally {
    await page.close();
    await rm(dir, { recursive: true, force: true });
  }
}

function buildUi5AllDeploymentsHtml() {
  return `
    <table role="grid" aria-label="All Deployments">
      <thead>
        <tr><th>Name</th><th>Version</th><th></th></tr>
      </thead>
      <tbody>
        <tr>
          <td><span>Edge Lifecycle Management</span></td>
          <td>1.66.0-rc.2</td>
          <td><button aria-label="Operations" data-deployment="Edge Lifecycle Management">...</button></td>
        </tr>
        <tr class="sapMListTblSubRow">
          <td colspan="3"><div>Last Operation Status:</div><div>Successful</div></td>
        </tr>
        <tr>
          <td><span>pr-176-eic</span></td>
          <td>8.49.18</td>
          <td><button aria-label="Operations" data-deployment="pr-176-eic">...</button></td>
        </tr>
        <tr class="sapMListTblSubRow">
          <td colspan="3"><div>Last Operation Status:</div><div>Prepared</div></td>
        </tr>
        <tr>
          <td><span>pr-176-eic-gateways</span></td>
          <td>1.15.0</td>
          <td><button aria-label="Operations" data-deployment="pr-176-eic-gateways">...</button></td>
        </tr>
        <tr class="sapMListTblSubRow">
          <td colspan="3"><div>Last Operation Status:</div><div>Prepared</div></td>
        </tr>
        <tr>
          <td><span>pr-176-eic-services</span></td>
          <td>1.44.1</td>
          <td><button aria-label="Operations" data-deployment="pr-176-eic-services">...</button></td>
        </tr>
        <tr class="sapMListTblSubRow">
          <td colspan="3"><div>Last Operation Status:</div><div>Prepared</div></td>
        </tr>
      </tbody>
    </table>
    <div id="ops-menu" style="display: none">
      <div id="selected-ops-deployment"></div>
      <div id="download-k8s">Download Kubernetes Resources</div>
      <div id="resume-op">Resume Operation</div>
    </div>
    <div id="download-dialog" style="display: none">
      <button id="confirm-download" title="Default Action">Download</button>
    </div>
    <div id="resume-dialog" style="display: none">
      <button id="confirm-resume">Resume</button>
    </div>
    <div id="resumed"></div>
    <script>
      let activeDeployment = '';
      document.querySelectorAll('button[aria-label="Operations"]').forEach(btn => {
        btn.onclick = () => {
          activeDeployment = btn.dataset.deployment;
          document.getElementById('selected-ops-deployment').textContent = activeDeployment;
          document.getElementById('ops-menu').style.display = 'block';
        };
      });
      document.getElementById('download-k8s').onclick = () => {
        document.getElementById('download-dialog').style.display = 'block';
      };
      document.getElementById('confirm-download').onclick = () => {
        const a = document.createElement('a');
        a.href = 'data:application/zip,fake-eic-zip';
        a.download = 'restricted-resources-' + activeDeployment + '.zip';
        document.body.appendChild(a);
        a.click();
      };
      document.getElementById('resume-op').onclick = () => {
        document.getElementById('resume-dialog').style.display = 'block';
      };
      document.getElementById('confirm-resume').onclick = () => {
        document.getElementById('resumed').textContent = activeDeployment;
      };
    </script>
  `;
}

test('eicDeploymentStatus parses UI5 table rows with sapMListTblSubRow popin status', async () => {
  const page = await browser.newPage();
  page.setDefaultTimeout(3000);
  try {
    await page.setContent(buildUi5AllDeploymentsHtml());

    const eicStatus = await elmPages.eicDeploymentStatus(page, { clusterName: 'hcp-eli-single-pr176', deployment: 'pr-176-eic' });
    assert.deepEqual(eicStatus, { operation: 'Prepared', status: 'Prepared', version: '8.49.18' });

    const gatewaysStatus = await elmPages.eicDeploymentStatus(page, { clusterName: 'hcp-eli-single-pr176', deployment: 'pr-176-eic-gateways' });
    assert.deepEqual(gatewaysStatus, { operation: 'Prepared', status: 'Prepared', version: '1.15.0' });

    const missingStatus = await elmPages.eicDeploymentStatus(page, { clusterName: 'hcp-eli-single-pr176', deployment: 'pr-176-eic-missing' });
    assert.equal(missingStatus, null);
  } finally {
    await page.close();
  }
});

test('downloadEicZip scopes Operations button to target deployment row in multi-row UI5 table', async () => {
  const page = await browser.newPage();
  page.setDefaultTimeout(3000);
  const dir = await mkdtemp(join(tmpdir(), 'download-eic-ui5-'));
  try {
    await page.setContent(buildUi5AllDeploymentsHtml());

    const zipPath = await elmPages.downloadEicZip(page, {
      clusterName: 'hcp-eli-single-pr176',
      deployment: 'pr-176-eic',
      dir,
    });
    assert.equal(await page.locator('#selected-ops-deployment').innerText(), 'pr-176-eic');
    assert.equal(zipPath, join(dir, 'restricted-resources-pr-176-eic.zip'));
  } finally {
    await page.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('resumeEicDeployment scopes Operations button to target deployment row in multi-row UI5 table', async () => {
  const page = await browser.newPage();
  page.setDefaultTimeout(3000);
  try {
    await page.setContent(buildUi5AllDeploymentsHtml());

    await elmPages.resumeEicDeployment(page, {
      clusterName: 'hcp-eli-single-pr176',
      deployment: 'pr-176-eic',
    });
    assert.equal(await page.locator('#selected-ops-deployment').innerText(), 'pr-176-eic');
    assert.equal(await page.locator('#resumed').innerText(), 'pr-176-eic');
  } finally {
    await page.close();
  }
});

test('eicDeploymentStatus parses UI5 popin row when colon is CSS-only (sapMLabelColonAndRequired)', async () => {
  const page = await browser.newPage();
  page.setDefaultTimeout(3000);
  try {
    await page.setContent(`
      <table role="grid" aria-label="All Deployments">
        <tbody>
          <tr>
            <td><span>pr-176-eic</span></td>
            <td>8.49.18</td>
            <td><button aria-label="Operations">...</button></td>
          </tr>
          <tr class="sapMListTblSubRow">
            <td colspan="3">
              <div class="sapMLabelInner"><span><bdi>Last Operation Status</bdi></span><span data-colon=":" class="sapMLabelColonAndRequired"></span></div>
              <div><a class="sapMLnk">Prepared</a></div>
            </td>
          </tr>
        </tbody>
      </table>
    `);

    const status = await elmPages.eicDeploymentStatus(page, { clusterName: 'hcp-eli-single-pr176', deployment: 'pr-176-eic' });
    assert.deepEqual(status, { operation: 'Prepared', status: 'Prepared', version: '8.49.18' });
  } finally {
    await page.close();
  }
});

test('eicDeploymentStatus parses UI5 wide-viewport column row without popin', async () => {
  const page = await browser.newPage();
  page.setDefaultTimeout(3000);
  try {
    await page.setContent(`
      <table role="grid" aria-label="All Deployments">
        <tbody>
          <tr>
            <td>pr-176-eic</td>
            <td>8.49.18</td>
            <td>Prepared</td>
          </tr>
        </tbody>
      </table>
    `);

    const status = await elmPages.eicDeploymentStatus(page, { clusterName: 'hcp-eli-single-pr176', deployment: 'pr-176-eic' });
    assert.deepEqual(status, { operation: 'Prepared', status: 'Prepared', version: '8.49.18' });
  } finally {
    await page.close();
  }
});

test('resumeEicDeployment retries swallowed Operations click and ignores stale hidden popover', async () => {
  const page = await browser.newPage();
  page.setDefaultTimeout(3000);
  try {
    await page.setContent(`
      <table role="grid" aria-label="All Deployments">
        <tbody>
          <tr>
            <td><span>Edge Lifecycle Management</span></td>
            <td>1.66.0-rc.2</td>
            <td><button aria-label="Operations" data-deployment="Edge Lifecycle Management">...</button></td>
          </tr>
          <tr>
            <td><span>pr-176-eic</span></td>
            <td>8.49.18</td>
            <td><button id="eic-ops" aria-label="Operations" data-deployment="pr-176-eic">...</button></td>
          </tr>
        </tbody>
      </table>
      <div id="sap-ui-static">
        <div id="stale-popover" style="display: none">
          <div>Resume Operation</div>
        </div>
        <div id="live-popover" style="display: none">
          <div id="live-resume-op">Resume Operation</div>
        </div>
      </div>
      <div id="resume-dialog" style="display: none">
        <button id="confirm-resume">Resume</button>
      </div>
      <div id="resumed"></div>
      <script>
        let clicks = 0;
        document.getElementById('eic-ops').onclick = () => {
          clicks += 1;
          if (clicks === 1) return; // Simulate first click swallowed by UI5 re-render/focus
          document.getElementById('live-popover').style.display = 'block';
        };
        document.getElementById('live-resume-op').onclick = () => {
          document.getElementById('resume-dialog').style.display = 'block';
        };
        document.getElementById('confirm-resume').onclick = () => {
          document.getElementById('resumed').textContent = 'resumed:' + clicks;
        };
      </script>
    `);

    await elmPages.resumeEicDeployment(page, {
      clusterName: 'hcp-eli-single-pr176',
      deployment: 'pr-176-eic',
    });
    assert.equal(await page.locator('#resumed').innerText(), 'resumed:2');
  } finally {
    await page.close();
  }
});

const beforeDeploy = {
  deployment: 'sample-eic', beforeDeploy: true, nodeUrl: 'https://elm.example.test/#/clusters/42',
  refreshMs: 200, pollMs: 20, timeoutMs: 5000,
};

function deploymentGrid(row = '') {
  return `<div role="grid" aria-label="All Deployments">
    <div>Edge Lifecycle Management 1.66.0</div>${row}
  </div>`;
}

test('Running is the object status, even with an inline last operation column', async () => {
  const page = await browser.newPage();
  try {
    for (const operation of ['Successful', 'Failed', 'In Progress', 'Prepared']) {
      await page.setContent(`
        <table role="grid" aria-label="All Deployments">
          <tr><td>Running Object Status Entry successfully validated</td>
              <td>sample-eic</td><td>8.49.18</td><td>${operation}</td></tr>
          <tr><td>sample-eic-services</td><td>1.44.1</td><td>Successful</td></tr>
        </table>`);
      assert.deepEqual(await elmPages.eicDeploymentStatus(page, { deployment: 'sample-eic' }),
        { operation, status: 'Running', version: '8.49.18' });
    }
  } finally { await page.close(); }
});

test('Running is accepted when it is the explicit Last Operation Status or inline column', async () => {
  const page = await browser.newPage();
  try {
    await page.setContent(`
      <table role="grid" aria-label="All Deployments"><tbody>
        <tr><td>pr-178-eic-1</td><td>8.49.19</td></tr>
        <tr class="sapMListTblSubRow"><td><div>Last Operation Status:</div><div>Running</div></td></tr>
      </tbody></table>`);
    assert.deepEqual(await elmPages.eicDeploymentStatus(page, { deployment: 'pr-178-eic-1' }),
      { operation: 'Running', status: 'Running', version: '8.49.19' });

    await page.setContent(`
      <table role="grid" aria-label="All Deployments"><tbody>
        <tr><td>pr-178-eic-1</td><td>8.49.19</td><td>Running</td></tr>
      </tbody></table>`);
    assert.deepEqual(await elmPages.eicDeploymentStatus(page, { deployment: 'pr-178-eic-1' }),
      { operation: 'Running', status: 'Running', version: '8.49.19' });
  } finally { await page.close(); }
});

test('before deploy waits for a delayed UI5 operation row on an existing Running EIC', async () => {
  const page = await browser.newPage();
  try {
    await page.goto('about:blank#/clusters/42');
    await page.setContent(`
      <button>Deploy Solution</button>
      <table role="grid" aria-label="All Deployments"><tbody>
        <tr><td>Edge Lifecycle Management</td><td>1.66.0</td></tr>
        <tr class="sapMListTblSubRow"><td>Last Operation Status: Successful</td></tr>
        <tr id="cell"><td>Running Object Status</td><td>sample-eic</td><td>8.49.18</td></tr>
        <tr><td>sample-eic-gateways</td><td>1.15.0</td></tr>
        <tr class="sapMListTblSubRow"><td>Last Operation Status: Failed</td></tr>
      </tbody></table>`);
    const table = page.getByRole('grid');
    assert.equal(await elmPages.readDeploymentRow(table, 'sample-eic'), undefined);
    await page.evaluate(() => {
      setTimeout(() => document.getElementById('cell').insertAdjacentHTML('afterend',
        '<tr class="sapMListTblSubRow"><td><div>Last Operation Status:</div><a>Successful</a></td></tr>'), 150);
    });
    assert.deepEqual(await elmPages.eicDeploymentStatus(page, { ...beforeDeploy, refreshMs: 3000 }),
      { operation: 'Successful', status: 'Running', version: '8.49.18' });
  } finally { await page.close(); }
});

test('a Running row cannot become a new deployment when the table refreshes', async () => {
  const page = await browser.newPage();
  try {
    let loads = 0;
    await page.route('https://elm.example.test/**', route => {
      const row = ++loads === 1 ? '<div>Running Object Status sample-eic 8.49.18</div>' :
        loads === 2 ? '' : '<div>Running Object Status sample-eic 8.49.18 Last Operation Status: Failed</div>';
      return route.fulfill({ contentType: 'text/html', body: deploymentGrid(row) + '<button>Deploy Solution</button>' });
    });
    await page.goto(beforeDeploy.nodeUrl);
    const status = await elmPages.eicDeploymentStatus(page, beforeDeploy);
    assert.equal(status.operation, 'Failed');
    assert.ok(loads >= 3);
  } finally { await page.close(); }
});

test('later status checks never treat Running alone as successful or absent', async () => {
  const page = await browser.newPage();
  try {
    await page.setContent(deploymentGrid('<div>Running Object Status sample-eic 8.49.18</div>'));
    await assert.rejects(elmPages.eicDeploymentStatus(page, {
      deployment: 'sample-eic', timeoutMs: 200, pollMs: 20,
    }), /Last Operation Status/);
  } finally { await page.close(); }
});

test('cloud EIC cleanup cannot infer absence from a missing or busy deployments grid', async () => {
  const page = await browser.newPage();
  const options = { deployment: 'rosa-pr7-eic', legacyDeployment: 'pr-7-eic', timeoutMs: 0 };
  try {
    await assert.rejects(elmPages.eicDeploymentStatus(page, options), /Last Operation Status/);
    await page.setContent(deploymentGrid().replace('role="grid"', 'role="grid" aria-busy="true"'));
    await assert.rejects(elmPages.eicDeploymentStatus(page, options), /Last Operation Status/);
    await page.setContent(deploymentGrid());
    assert.equal(await elmPages.eicDeploymentStatus(page, options), null);
  } finally { await page.close(); }
});

test('cloud EIC refuses the legacy PR deployment and its remaining dependencies', async () => {
  const page = await browser.newPage();
  const options = { deployment: 'aro-pr7-eic', legacyDeployment: 'pr-7-eic' };
  try {
    await page.goto('about:blank#/clusters/42');
    for (const suffix of ['', '-services', '-gateways']) {
      await page.setContent(deploymentGrid(`<div>pr-7-eic${suffix} 8.49.18 Successful</div>`) +
        '<button>Deploy Solution</button>');
      await assert.rejects(elmPages.eicDeploymentStatus(page, { ...beforeDeploy, ...options }), /legacy EIC pr-7-eic/);
      await assert.rejects(elmPages.upgradeEic(page, { ...options, version: '8.49.19' }), /legacy EIC pr-7-eic/);
      await assert.rejects(elmPages.eicDeploymentStatus(page, options), /legacy EIC pr-7-eic/);
    }
    await page.setContent(deploymentGrid('<div>aro-pr7-eic 8.49.18 Successful</div>'));
    assert.equal((await elmPages.eicDeploymentStatus(page, { ...beforeDeploy, ...options })).operation, 'Successful');
  } finally { await page.close(); }
});

test('before deploy waits for ELM after init even when the init marker is gone', async () => {
  const page = await browser.newPage();
  try {
    let loads = 0;
    await page.route('https://elm.example.test/**', route => route.fulfill({
      contentType: 'text/html',
      body: deploymentGrid() + (++loads === 1 ? '' :
        '<button disabled>Deploy Solution</button><script>setTimeout(() => document.querySelector("button").disabled = false, 50)</script>'),
    }));
    await page.goto(beforeDeploy.nodeUrl);
    assert.equal(await elmPages.eicDeploymentStatus(page, beforeDeploy), null);
    assert.ok(loads >= 2);
    assert.equal(await page.getByRole('button').isEnabled(), true);
  } finally { await page.close(); }
});

test('before deploy rechecks the existing EIC after reopening the original node', async () => {
  const page = await browser.newPage();
  try {
    await page.route('https://elm.example.test/**', route => route.fulfill({
      contentType: 'text/html', body: deploymentGrid('<div>sample-eic 8.49.19 Prepared</div>'),
    }));
    const status = await elmPages.eicDeploymentStatus(page, beforeDeploy);
    assert.equal(status.operation, 'Prepared');
    assert.equal(page.url(), beforeDeploy.nodeUrl);
  } finally { await page.close(); }
});

test('before deploy refuses a different node and an incomplete EIC row', async () => {
  const page = await browser.newPage();
  try {
    await page.goto('about:blank#/clusters/43');
    await assert.rejects(elmPages.eicDeploymentStatus(page, beforeDeploy), /switched Edge Nodes/);
    await page.goto('about:blank#/clusters/42');
    await page.setContent(deploymentGrid('<div>sample-eic</div>') + '<button>Deploy Solution</button>');
    await assert.rejects(elmPages.eicDeploymentStatus(page, {
      ...beforeDeploy, timeoutMs: 300, refreshMs: 1000,
    }), /existing EIC status is incomplete/);
  } finally { await page.close(); }
});

test('before deploy waits for Deploy Solution to be enabled and never clicks it on timeout', async () => {
  const page = await browser.newPage();
  try {
    await page.goto('about:blank#/clusters/42');
    await page.setContent(deploymentGrid() + '<button disabled>Deploy Solution</button>');
    await assert.rejects(elmPages.eicDeploymentStatus(page, {
      ...beforeDeploy, timeoutMs: 400, refreshMs: 1000,
    }), /Deploy Solution is disabled/);
  } finally { await page.close(); }
});

test('deploySimpleSolution resolves n-1 install and upgrade versions and submits deploy', async () => {
  const page = await browser.newPage();
  try {
    await page.setContent(`
      <button id="open" onclick="document.getElementById('dlg').style.display='block'">Deploy Solution</button>
      <div id="dlg" style="display:none">
        <label for="sol">Solution</label>
        <input id="sol" role="combobox" aria-label="Solution" readonly onclick="document.getElementById('sol-list').style.display='block'" />
        <div id="sol-list" role="listbox" style="display:none">
          <div role="option" onclick="sol.value='EdgeLM Ref App Base (dev)';this.parentElement.style.display='none'">EdgeLM Ref App Base (dev)</div>
        </div>
        <label for="ver">Version</label>
        <input id="ver" role="combobox" aria-label="Version" readonly onclick="document.getElementById('ver-list').style.display='block'" />
        <div id="ver-list" role="listbox" style="display:none">
          <div role="option" onclick="ver.value='4.4.0';this.parentElement.style.display='none'">4.4.0</div>
          <div role="option" onclick="ver.value='4.3.0';this.parentElement.style.display='none'">4.3.0</div>
          <div role="option" onclick="ver.value='3.6.0';this.parentElement.style.display='none'">3.6.0</div>
        </div>
        <input aria-label="Deployment Name" id="name" />
        <button id="next" onclick="this.style.display='none';document.getElementById('deploy').style.display='inline'">Next Step</button>
        <button id="deploy" style="display:none" onclick="document.getElementById('done').textContent=sol.value+'@'+ver.value+':'+document.getElementById('name').value">Deploy</button>
      </div>
      <div id="done"></div>
    `);
    const resolved = await elmPages.deploySimpleSolution(page, {
      solution: 'EdgeLM Ref App Base (dev)',
      version: 'auto',
      deploymentName: 'edgelm-smoketest',
    });
    assert.deepEqual(resolved, { installVersion: '4.3.0', upgradeVersion: '4.4.0' });
    assert.equal(await page.locator('#done').innerText(), 'EdgeLM Ref App Base (dev)@4.3.0:edgelm-smoketest');
  } finally { await page.close(); }
});

test('upgradeSimpleSolution confirms Warning dialog with Yes', async () => {
  const page = await browser.newPage();
  try {
    await page.setContent(`
      <table role="grid" aria-label="All Deployments">
        <tbody>
          <tr>
            <td>edgelm-smoketest</td>
            <td>4.3.0</td>
            <td>Last Operation Status: Successful</td>
            <td><button aria-label="Operations" onclick="document.getElementById('menu').style.display='block'">...</button></td>
          </tr>
        </tbody>
      </table>
      <div id="menu" style="display:none" role="menu">
        <div role="menuitem" onclick="document.getElementById('dlg').style.display='block';this.parentElement.style.display='none'">Upgrade</div>
      </div>
      <div id="dlg" style="display:none">
        <div id="xmlview--versionsListUpgrade-list" role="listbox">
          <div role="option" onclick="this.setAttribute('aria-selected','true')">4.4.0</div>
        </div>
        <button onclick="document.getElementById('warn').style.display='block'">Upgrade</button>
      </div>
      <div id="warn" role="alertdialog" style="display:none">
        <button onclick="document.getElementById('confirmed').textContent='yes'">Yes</button>
      </div>
      <div id="confirmed"></div>
    `);
    const target = await elmPages.upgradeSimpleSolution(page, { deployment: 'edgelm-smoketest', version: 'auto' });
    assert.equal(target, '4.4.0');
    assert.equal(await page.locator('#confirmed').innerText(), 'yes');
  } finally { await page.close(); }
});

test('checkMonitoringQuickLinks validates both hidden and visible states', async () => {
  const page = await browser.newPage();
  try {
    await page.setContent('<div>Quick Links: <span>Not Available</span></div>');
    assert.deepEqual(await elmPages.checkMonitoringQuickLinks(page, { expectAvailable: false }), { available: false });
    await assert.rejects(() => elmPages.checkMonitoringQuickLinks(page, { expectAvailable: true }), /Expected Monitoring and Logging/);

    await page.setContent('<div>Quick Links: <a href="#m">Monitoring</a>, <a href="#l">Logging</a></div>');
    assert.deepEqual(await elmPages.checkMonitoringQuickLinks(page, { expectAvailable: true }), { available: true });
    await assert.rejects(() => elmPages.checkMonitoringQuickLinks(page, { expectAvailable: false }), /hidden when disabled/);
  } finally { await page.close(); }
});

test('modifyElmMonitoringAndLogging, setConfigurationLabelsAndAnnotations, and reconcileEdgeNode work on UI5 fixtures', async () => {
  const page = await browser.newPage();
  try {
    await page.setContent(`
      <button onclick="document.getElementById('reconciled').textContent='Successful'">Reconcile</button>
      <div>Reconcile Status: <span id="reconciled">Pending</span></div>
      <div role="tablist">
        <button role="tab" onclick="document.getElementById('cfg').style.display='block'">Configuration</button>
      </div>
      <table role="grid" aria-label="All Deployments">
        <tbody>
          <tr>
            <td>Edge Lifecycle Management</td><td>1.66.0</td>
            <td><button aria-label="Operations" onclick="document.getElementById('menu').style.display='block'">...</button></td>
          </tr>
        </tbody>
      </table>
      <div id="menu" style="display:none"><div role="menuitem" onclick="document.getElementById('mod').style.display='block';this.parentElement.style.display='none'">Modify</div></div>
      <div id="mod" style="display:none">
        <label><input type="checkbox" id="mon" checked />Monitoring and Logging</label>
        <button onclick="document.getElementById('mod-state').textContent=String(document.getElementById('mon').checked)">Modify</button>
      </div>
      <div id="mod-state"></div>
      <div id="cfg" style="display:none">
        <button id="edit-btn" onclick="this.style.display='none';document.getElementById('edit-form').style.display='block'">Edit</button>
        <div id="edit-form" style="display:none">
          <section data-section="labels"><h3>Labels</h3><input aria-label="Label Key" id="lk" /><input aria-label="Label Value" id="lv" /></section>
          <section data-section="annotations"><h3>Annotations</h3><input aria-label="Annotation Key" id="ak" /><input aria-label="Annotation Value" id="av" /></section>
          <button onclick="document.getElementById('edit-form').style.display='none';document.getElementById('edit-btn').style.display='inline';document.getElementById('saved').textContent=lk.value+'='+lv.value+';'+ak.value+'='+av.value">Save</button>
        </div>
      </div>
      <div id="saved"></div>
    `);
    await elmPages.modifyElmMonitoringAndLogging(page, { enabled: false });
    assert.equal(await page.locator('#mod-state').innerText(), 'false');

    await elmPages.setConfigurationLabelsAndAnnotations(page, {
      labelKey: 'labels.example', labelValue: 'true',
      annotationKey: 'annotation.kubernetes.io/example', annotationValue: 'true',
    });
    assert.equal(await page.locator('#saved').innerText(), 'labels.example=true;annotation.kubernetes.io/example=true');

    assert.equal(await elmPages.reconcileEdgeNode(page, { pollMs: 20, timeoutMs: 2000 }), 'Successful');
  } finally { await page.close(); }
});

test('collectDiagnosticData verifies downloaded archive is a valid non-empty zip', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'diag-test-'));
  const srcDir = await mkdtemp(join(tmpdir(), 'diag-src-'));
  const page = await browser.newPage();
  try {
    const sample = join(srcDir, 'elm.log');
    await writeFile(sample, 'ok\n');
    const zipFile = join(srcDir, 'diagnostics.zip');
    await execFilePromise('zip', ['-j', zipFile, sample]);
    const dataUrl = `data:application/zip;base64,${(await readFile(zipFile)).toString('base64')}`;

    await page.setContent(`
      <button role="tab">Diagnostic Data</button>
      <button onclick="setTimeout(() => document.getElementById('dl-btn').disabled=false, 50)">Collect Diagnostic Data</button>
      <button disabled id="dl-btn" onclick="document.getElementById('dl').click()">Download</button>
      <a id="dl" href="${dataUrl}" download="diagnostics.zip" style="display:none">Archive</a>
    `);
    const result = await elmPages.collectDiagnosticData(page, { dir, pollMs: 25, timeoutMs: 2000 });
    assert.ok(result.size > 0);
    assert.equal(result.path, join(dir, 'diagnostics.zip'));
  } finally {
    await page.close();
    await rm(dir, { recursive: true, force: true });
    await rm(srcDir, { recursive: true, force: true });
  }
});

test('extractElmNodeId and edgeNodeElmId support standalone and Fiori Launchpad URLs', async () => {
  assert.equal(extractElmNodeId('https://elm.example.test/#/clusters/42'), '42');
  assert.equal(extractElmNodeId('https://elm.example.test/cp.portal/site#welcome-display?sap-ui-app-id-hint=com.sap.clm.edgelm&/clusters/42'), '42');
  assert.equal(extractElmNodeId('https://elm.example.test/cp.portal/site#welcome-display?sap-ui-app-id-hint=com.sap.clm.edgelm&/clusters?clusterId=42'), '42');
  assert.equal(extractElmNodeId('https://elm.example.test/cp.portal/site#welcome-display?sap-ui-app-id-hint=com.sap.clm.edgelm&/clusters?clusterId=0'), null);

  const page = await browser.newPage();
  try {
    await page.goto('about:blank#welcome-display?sap-ui-app-id-hint=com.sap.clm.edgelm&/clusters?clusterId=77');
    assert.equal(await elmPages.edgeNodeElmId(page, { timeoutMs: 500 }), '77');
  } finally {
    await page.close();
  }
});

test('setUpCloudConnector uploads kubeconfig on standard UI5 Upload layout without dropzone wrapper', async () => {
  const page = await browser.newPage();
  page.setDefaultTimeout(3000);
  const dir = await mkdtemp(join(tmpdir(), 'cloud-connector-upload-layout-'));
  const kubeconfigFile = join(dir, 'target-kubeconfig.yaml');
  await writeFile(kubeconfigFile, 'fake-kubeconfig\n');
  try {
    await page.setContent(`
      <div>
        <label><bdi>Kubeconfig File</bdi></label>
        <input type="file" id="kube-file" />
        <button type="button">Upload</button>
      </div>
      <label>Context Password<input id="password" type="password"></label>
      <button id="download-btn">Download Bootstrapping File</button>
      <output id="kube-name"></output>
      <script>
        document.getElementById('kube-file').addEventListener('change', (e) => {
          if (e.target.files?.[0]) document.getElementById('kube-name').textContent = e.target.files[0].name;
        });
        document.getElementById('download-btn').onclick = () => {
          const a = document.createElement('a');
          a.href = 'data:application/octet-stream;base64,' + btoa('context-cfg-upload-layout');
          a.download = 'context.cfg';
          document.body.appendChild(a);
          a.click();
          document.body.removeChild(a);
        };
      </script>
    `);

    const contextPath = await elmPages.setUpCloudConnector(page, {
      clusterName: 'demo-elm',
      kubeconfigFile,
      password: 'layout-password',
      dir,
    });
    assert.match(contextPath, /context\.cfg$/);
    assert.equal(await readFile(contextPath, 'utf8'), 'context-cfg-upload-layout');
    assert.equal(await page.locator('#kube-name').innerText(), 'target-kubeconfig.yaml');
    assert.equal(await page.locator('#password').inputValue(), 'layout-password');
  } finally {
    await page.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('waitForEdgeNodeAvailable waits for delayed UI5 render after reload and logs status', async () => {
  const page = await browser.newPage();
  const logs = [];
  let loads = 0;
  try {
    await page.route('https://elm.example.test/**', (route) => {
      loads += 1;
      return route.fulfill({
        contentType: 'text/html',
        body: `
          <div id="root"></div>
          <script>
            setTimeout(() => {
              document.getElementById('root').innerHTML =
                '<div>Status:</div><div>Available</div>' +
                '<table role="grid" aria-label="All Deployments"><tbody>' +
                '<tr><td>Edge Lifecycle Management</td><td>1.66.0-rc.3</td></tr>' +
                '<tr class="sapMListTblSubRow"><td>Last Operation Status</td><td>Successful</td></tr>' +
                '</tbody></table>';
            }, 250);
          </script>
        `,
      });
    });
    await page.goto('https://elm.example.test/#/clusters/42', { waitUntil: 'domcontentloaded' });
    const status = await elmPages.waitForEdgeNodeAvailable(page, {
      clusterName: 'demo-cluster',
      pollMs: 200,
      timeoutMs: 5000,
      log: (msg) => logs.push(msg),
    });
    assert.deepEqual(status, { operation: 'Successful', status: 'Successful', version: '1.66.0' });
    assert.equal(loads, 1);
    assert.ok(logs.some((line) => line.includes('Available') && line.includes('1.66.0')));
  } finally {
    await page.close();
  }
});

test('deploySimpleSolution waits for solution switch, reads dated versions, fills Tag Title, and deploys', async () => {
  const page = await browser.newPage();
  try {
    await page.route('https://elm.example.test/**', (route) => route.fulfill({
      contentType: 'text/html',
      body: `
        <button onclick="document.getElementById('dlg').style.display='block'">Deploy Solution</button>
        <div id="dlg" style="display:none">
          <label for="sol">Solution</label>
          <input id="sol" role="combobox" aria-label="Solution" readonly value="Default Solution"
            onclick="document.getElementById('sol-list').style.display='block'" />
          <div id="sol-list" role="listbox" style="display:none">
            <div role="option" onclick="selectRefApp()">EdgeLM Ref App Base (dev)</div>
          </div>
          <label for="ver">Version</label>
          <input id="ver" role="combobox" aria-label="Version" readonly value="9.9.9"
            onclick="document.getElementById('ver-list').style.display='block'" />
          <div id="ver-list" role="listbox" style="display:none">
            <div role="option">9.9.9\n2025-01-01</div>
          </div>
          <label for="name">Deployment Name</label>
          <input id="name" value="default-app" />
          <div id="topology" style="display:none">
            <span class="sapUiFormResGridLbl">Tag Title: *</span>
            <input id="tag-title" oninput="updateDeployBtn()" />
          </div>
          <button id="deploy" disabled onclick="submitDeploy()">Deploy</button>
        </div>
        <div id="result"></div>
        <script>
          function updateDeployBtn() {
            const ready = document.getElementById('sol').value === 'EdgeLM Ref App Base (dev)'
              && document.getElementById('tag-title').value.trim().length > 0;
            document.getElementById('deploy').disabled = !ready;
          }
          function selectRefApp() {
            document.getElementById('sol').value = 'EdgeLM Ref App Base (dev)';
            document.getElementById('sol-list').style.display = 'none';
            setTimeout(() => {
              document.getElementById('name').value = 'EdgeLM Ref App Base';
              const list = document.getElementById('ver-list');
              list.innerHTML =
                '<div role="option" data-ver="4.4.0" onclick="pickVer(this)">4.4.0 2022-06-24</div>' +
                '<div role="option" data-ver="4.3.0" onclick="pickVer(this)">4.3.0 2022-07-28</div>';
              document.getElementById('ver').value = '4.4.0';
              document.getElementById('topology').style.display = 'block';
              updateDeployBtn();
            }, 250);
          }
          function pickVer(el) {
            document.getElementById('ver').value = el.dataset.ver;
            document.getElementById('ver-list').style.display = 'none';
          }
          function submitDeploy() {
            document.getElementById('result').textContent =
              document.getElementById('sol').value + '@' +
              document.getElementById('ver').value + ':' +
              document.getElementById('name').value + ':' +
              document.getElementById('tag-title').value;
            document.getElementById('dlg').style.display = 'none';
          }
        </script>
      `,
    }));
    await page.goto('https://elm.example.test/#/clusters/42', { waitUntil: 'domcontentloaded' });
    const resolved = await elmPages.deploySimpleSolution(page, {
      solution: 'EdgeLM Ref App Base (dev)',
      version: 'auto',
      deploymentName: 'edgelm-smoketest',
    });
    assert.deepEqual(resolved, { installVersion: '4.3.0', upgradeVersion: '4.4.0' });
    assert.equal(
      await page.locator('#result').innerText(),
      'EdgeLM Ref App Base (dev)@4.3.0:edgelm-smoketest:Smoke Test',
    );
  } finally {
    await page.close();
  }
});

test('modifyElmMonitoringAndLogging uses live Modify Configuration menu item', async () => {
  const page = await browser.newPage();
  try {
    await page.setContent(`
      <table role="grid" aria-label="All Deployments">
        <tbody>
          <tr>
            <td>Edge Lifecycle Management</td><td>1.66.0-rc.3</td>
            <td><button aria-label="Operations" onclick="document.getElementById('menu').style.display='block'">...</button></td>
          </tr>
        </tbody>
      </table>
      <div id="menu" role="menu" style="display:none">
        <div role="menuitem" onclick="document.getElementById('mod').style.display='block';this.parentElement.style.display='none'">Modify Configuration</div>
        <div role="menuitem">Delete</div>
      </div>
      <div id="mod" style="display:none">
        <label><input type="checkbox" id="mon" checked />Monitoring and Logging</label>
        <button onclick="document.getElementById('state').textContent=String(document.getElementById('mon').checked);document.getElementById('mod').style.display='none'">Modify</button>
      </div>
      <div id="state"></div>
    `);
    await elmPages.modifyElmMonitoringAndLogging(page, { enabled: false });
    assert.equal(await page.locator('#state').innerText(), 'false');
  } finally {
    await page.close();
  }
});

test('setConfigurationLabelsAndAnnotations uses live Add Label and Add Annotation dialogs', async () => {
  const page = await browser.newPage();
  try {
    await page.setContent(`
      <div role="tablist">
        <button role="tab" onclick="document.getElementById('cfg').style.display='block'">Configuration</button>
      </div>
      <div id="cfg" style="display:none">
        <button id="edit-btn" onclick="this.style.display='none';document.getElementById('edit-bar').style.display='block';document.getElementById('tables').style.display='block'">Edit</button>
        <div id="edit-bar" style="display:none">
          <button onclick="saveAll()">Save</button>
          <button>Cancel</button>
        </div>
        <div id="tables" style="display:none">
          <h3>Labels</h3>
          <button aria-label="Labels Add" onclick="openDlg('label')">Add</button>
          <div id="labels-list"></div>
          <h3>Annotations</h3>
          <button aria-label="Annotations Add" onclick="openDlg('annotation')">Add</button>
          <div id="annotations-list"></div>
        </div>
      </div>
      <div id="add-dlg" role="dialog" style="display:none">
        <h4 id="dlg-title"></h4>
        <label for="dlg-key">Key: *</label>
        <input id="dlg-key" />
        <label for="dlg-val">Value:</label>
        <textarea id="dlg-val"></textarea>
        <button onclick="commitDlg()">Add</button>
        <button onclick="document.getElementById('add-dlg').style.display='none'">Cancel</button>
      </div>
      <div id="saved"></div>
      <script>
        let kind = '';
        const items = { label: [], annotation: [] };
        function openDlg(nextKind) {
          kind = nextKind;
          document.getElementById('dlg-title').textContent = nextKind === 'label' ? 'Add Label' : 'Add Annotation';
          document.getElementById('dlg-key').value = '';
          document.getElementById('dlg-val').value = '';
          document.getElementById('add-dlg').style.display = 'block';
        }
        function commitDlg() {
          const k = document.getElementById('dlg-key').value;
          const v = document.getElementById('dlg-val').value;
          items[kind].push(k + '=' + v);
          document.getElementById('add-dlg').style.display = 'none';
        }
        function saveAll() {
          document.getElementById('edit-bar').style.display = 'none';
          document.getElementById('tables').style.display = 'none';
          document.getElementById('edit-btn').style.display = 'inline';
          document.getElementById('saved').textContent = items.label.join(',') + ';' + items.annotation.join(',');
        }
      </script>
    `);
    await elmPages.setConfigurationLabelsAndAnnotations(page, {
      labelKey: 'labels.example', labelValue: 'true',
      annotationKey: 'annotation.kubernetes.io/example', annotationValue: 'true',
    });
    assert.equal(await page.locator('#saved').innerText(), 'labels.example=true;annotation.kubernetes.io/example=true');
  } finally {
    await page.close();
  }
});

test('reconcileEdgeNode waits for delayed UI5 render and parses multiline Reconcile Status', async () => {
  const page = await browser.newPage();
  const logs = [];
  let loads = 0;
  try {
    await page.route('https://elm.example.test/**', (route) => {
      loads += 1;
      const status = loads === 1 ? 'Not Available' : loads === 2 ? 'In Progress' : 'Successful';
      return route.fulfill({
        contentType: 'text/html',
        body: `
          <button>Reconcile</button>
          <div id="status-box"></div>
          <script>
            setTimeout(() => {
              document.getElementById('status-box').innerHTML =
                '<div>Reconcile Status:</div><div>${status}</div><div>Last Modified On:</div><div>Not Available</div>';
            }, 150);
          </script>
        `,
      });
    });
    await page.goto('https://elm.example.test/#/clusters/42', { waitUntil: 'domcontentloaded' });
    const result = await elmPages.reconcileEdgeNode(page, {
      pollMs: 100,
      timeoutMs: 5000,
      log: (msg) => logs.push(msg),
    });
    assert.equal(result, 'Successful');
    assert.ok(loads >= 3);
    assert.ok(logs.some((line) => line.includes('Not Available')));
    assert.ok(logs.some((line) => line.includes('In Progress')));
    assert.ok(logs.some((line) => line.includes('Successful')));
  } finally {
    await page.close();
  }
});

test('openEdgeNode clicks Edge Lifecycle Management tile if called from #Shell-home', async () => {
  const page = await browser.newPage();
  try {
    await page.route('https://elm.example.test/**', (route) => route.fulfill({
      contentType: 'text/html',
      body: `
        <div id="home">
          <div id="tile" onclick="openElm()">Edge Lifecycle Management</div>
        </div>
        <div id="elm" style="display:none">
          <table role="grid" aria-label="All Edge Nodes">
            <tbody>
              <tr><td onclick="openNode()">demo-elm</td></tr>
            </tbody>
          </table>
        </div>
        <div id="opened"></div>
        <script>
          function openElm() {
            location.hash = 'welcome-display?sap-ui-app-id-hint=com.sap.clm.edgelm&/clusters';
            document.getElementById('home').style.display = 'none';
            document.getElementById('elm').style.display = 'block';
          }
          function openNode() {
            location.hash = 'welcome-display?sap-ui-app-id-hint=com.sap.clm.edgelm&/clusters/42';
            document.getElementById('opened').textContent = 'demo-elm';
          }
        </script>
      `,
    }));
    await page.goto('https://elm.example.test/cp.portal/site#Shell-home', { waitUntil: 'domcontentloaded' });
    await elmPages.openEdgeNode(page, 'demo-elm');
    assert.equal(await page.locator('#opened').innerText(), 'demo-elm');
    assert.match(page.url(), /#welcome-display\?sap-ui-app-id-hint=com\.sap\.clm\.edgelm&\/clusters\/42$/);
  } finally {
    await page.close();
  }
});

test('modifyElmMonitoringAndLogging handles title-only Operations button, stray sidebar menuitem, swallowed click, and stale menu', async () => {
  const page = await browser.newPage();
  const logs = [];
  try {
    await page.setContent(`
      <nav aria-label="Primary Navigation">
        <div role="menuitem">Stray Nav Item</div>
      </nav>
      <table role="grid" aria-label="All Deployments">
        <tbody>
          <tr>
            <td>Edge Lifecycle Management</td><td>1.66.0</td>
            <td><button id="ops-btn" title="Operations" aria-haspopup="menu">...</button></td>
          </tr>
        </tbody>
      </table>
      <div id="sap-ui-static">
        <div id="stale-menu" class="sapUiMnu" role="menu" style="display:none">
          <div role="menuitem" class="sapUiMnuItm" aria-disabled="true">Modify Configuration</div>
        </div>
      </div>
      <div id="mod" style="display:none">
        <label><input type="checkbox" id="mon" checked />Monitoring and Logging</label>
        <button onclick="document.getElementById('state').textContent=String(document.getElementById('mon').checked);document.getElementById('mod').style.display='none'">Modify</button>
      </div>
      <div id="state"></div>
      <script>
        let clicks = 0;
        document.getElementById('ops-btn').onclick = () => {
          clicks += 1;
          if (clicks === 1) return; // Simulate first click swallowed after tab focus return
          const m = document.createElement('div');
          m.className = 'sapUiMnu';
          m.setAttribute('role', 'menu');
          m.innerHTML = '<div role="menuitem" class="sapUiMnuItm" id="live-mod">Modify Configuration</div>';
          document.getElementById('sap-ui-static').appendChild(m);
          document.getElementById('live-mod').onclick = () => {
            document.getElementById('mod').style.display = 'block';
            m.remove();
          };
        };
      </script>
    `);
    await elmPages.modifyElmMonitoringAndLogging(page, { enabled: false, log: (m) => logs.push(m) });
    assert.equal(await page.locator('#state').innerText(), 'false');
    assert.equal(logs.some((m) => m.includes('did not offer enabled')), false);

    // Also verify diagnostic logging when an optional menu item is disabled.
    await page.setContent(`
      <table role="grid" aria-label="All Deployments">
        <tbody>
          <tr>
            <td>demo-app</td><td>4.3.0</td><td>Last Operation Status: Successful</td>
            <td><button title="Operations" onclick="document.getElementById('m').style.display='block'">...</button></td>
          </tr>
        </tbody>
      </table>
      <div id="m" class="sapUiMnu" role="menu" style="display:none">
        <div role="menuitem" class="sapUiMnuItm">Modify Configuration</div>
        <div role="menuitem" class="sapUiMnuItm sapUiMnuItmDsbl" aria-disabled="true">Upgrade</div>
        <div role="menuitem" class="sapUiMnuItm">Delete</div>
      </div>
    `);
    const result = await elmPages.upgradeEic(page, {
      clusterName: 'demo-elm',
      deployment: 'demo-app',
      version: 'auto',
      log: (m) => logs.push(m),
    });
    assert.equal(result, null);
    assert.ok(logs.some((m) => m.includes('did not offer enabled "Upgrade"') && m.includes('Modify Configuration')));
  } finally {
    await page.close();
  }
});

test('modifyElmMonitoringAndLogging waits for async dialog and ignores background checkboxes', async () => {
  const page = await browser.newPage();
  try {
    await page.setContent(`
      <label><input type="checkbox" id="bg-proxy" />Enable HTTP Proxy</label>
      <table role="grid" aria-label="All Deployments">
        <tbody>
          <tr>
            <td>Edge Lifecycle Management</td><td>1.66.0</td>
            <td><button title="Operations" onclick="openMenu()">...</button></td>
          </tr>
        </tbody>
      </table>
      <div id="menu" class="sapUiMnu" role="menu" style="display:none">
        <div role="menuitem" class="sapUiMnuItm" onclick="openDialog()">Modify Configuration</div>
      </div>
      <div id="dlg" role="dialog" style="display:none">
        <div id="dlg-body">Loading...</div>
      </div>
      <div id="result"></div>
      <script>
        function openMenu() {
          document.getElementById('menu').style.display = 'block';
        }
        function openDialog() {
          document.getElementById('menu').style.display = 'none';
          document.getElementById('dlg').style.display = 'block';
          setTimeout(() => {
            document.getElementById('dlg-body').innerHTML =
              '<label><input type="checkbox" id="mon-cb" checked />Monitoring and Logging</label>' +
              '<button onclick="submitMod()">Modify</button>';
          }, 250);
        }
        function submitMod() {
          document.getElementById('result').textContent =
            'proxy=' + document.getElementById('bg-proxy').checked +
            ',mon=' + document.getElementById('mon-cb').checked;
          document.getElementById('dlg').style.display = 'none';
        }
      </script>
    `);
    await elmPages.modifyElmMonitoringAndLogging(page, { enabled: false });
    assert.equal(await page.locator('#result').innerText(), 'proxy=false,mon=false');
  } finally {
    await page.close();
  }
});

test('modifyElmMonitoringAndLogging confirms second Modify Configuration MessageBox', async () => {
  const page = await browser.newPage();
  const logs = [];
  try {
    await page.setContent(`
      <table role="grid" aria-label="All Deployments">
        <tbody>
          <tr>
            <td>Edge Lifecycle Management</td><td>1.66.0</td>
            <td><button title="Operations" onclick="document.getElementById('menu').style.display='block'">...</button></td>
          </tr>
        </tbody>
      </table>
      <div id="menu" class="sapUiMnu" role="menu" style="display:none">
        <div role="menuitem" class="sapUiMnuItm" onclick="document.getElementById('menu').style.display='none';document.getElementById('dlg1').style.display='block'">Modify Configuration</div>
      </div>
      <div id="dlg1" role="dialog" style="display:none">
        <label><input type="checkbox" id="mon-cb" checked />Monitoring and Logging</label>
        <button onclick="document.getElementById('dlg2').style.display='block'">Modify</button>
        <button onclick="document.getElementById('dlg1').style.display='none'">Cancel</button>
      </div>
      <div id="dlg2" role="alertdialog" class="sapMMessageBox" style="display:none">
        <p>Modify configuration for solution deployment Edge Lifecycle Management?</p>
        <button onclick="confirmMod()">Modify</button>
        <button onclick="document.getElementById('dlg2').style.display='none'">Cancel</button>
      </div>
      <div id="submitted"></div>
      <script>
        function confirmMod() {
          document.getElementById('submitted').textContent = 'confirmed:' + document.getElementById('mon-cb').checked;
          document.getElementById('dlg2').style.display = 'none';
          document.getElementById('dlg1').style.display = 'none';
        }
      </script>
    `);
    await elmPages.modifyElmMonitoringAndLogging(page, { enabled: false, log: (m) => logs.push(m) });
    assert.equal(await page.locator('#submitted').innerText(), 'confirmed:false');
    assert.ok(logs.some((m) => m.includes('Confirmed Modify Configuration dialog.')));
  } finally {
    await page.close();
  }
});

test('checkMonitoringQuickLinks waits for Quick Links section after reload before asserting hidden', async () => {
  const page = await browser.newPage();
  try {
    await page.route('https://elm.example.test/**', (route) => route.fulfill({
      contentType: 'text/html',
      body: `
        <div id="root"></div>
        <script>
          setTimeout(() => {
            document.getElementById('root').innerHTML =
              '<div>Quick Links: <a href="#m">Monitoring</a>, <a href="#l">Logging</a></div>';
          }, 250);
        </script>
      `,
    }));
    await page.goto('https://elm.example.test/#/clusters/42', { waitUntil: 'domcontentloaded' });
    await assert.rejects(
      () => elmPages.checkMonitoringQuickLinks(page, { expectAvailable: false }),
      /Expected Monitoring and Logging quick links to be hidden/,
    );

    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await page.route('https://elm.example.test/**', (route) => route.fulfill({
      contentType: 'text/html',
      body: `
        <div id="root"></div>
        <script>
          setTimeout(() => {
            document.getElementById('root').innerHTML = '<div>Quick Links: <span>Not Available</span></div>';
          }, 250);
        </script>
      `,
    }));
    await page.reload({ waitUntil: 'domcontentloaded' });
    assert.deepEqual(await elmPages.checkMonitoringQuickLinks(page, { expectAvailable: false }), { available: false });
  } finally {
    await page.close();
  }
});

test('modifyElmMonitoringAndLogging waits for async form load before unchecking', async () => {
  const page = await browser.newPage();
  const logs = [];
  try {
    await page.route('https://elm.example.test/**', (route) => route.fulfill({
      contentType: 'text/html',
      body: `
        <table role="grid" aria-label="All Deployments">
          <tbody>
            <tr>
              <td>Edge Lifecycle Management</td><td>1.66.0</td>
              <td><button title="Operations" onclick="document.getElementById('menu').style.display='block'">...</button></td>
            </tr>
          </tbody>
        </table>
        <div id="menu" class="sapUiMnu" role="menu" style="display:none">
          <div role="menuitem" class="sapUiMnuItm" onclick="openDlg()">Modify Configuration</div>
        </div>
        <div id="dlg1" role="dialog" style="display:none">
          <input type="text" id="ver" value="" />
          <label><input type="checkbox" id="mon-cb" />Monitoring and Logging</label>
          <button onclick="document.getElementById('dlg2').style.display='block'">Modify</button>
        </div>
        <div id="dlg2" role="alertdialog" class="sapMMessageBox" style="display:none">
          <button onclick="confirmMod()">Modify</button>
          <button onclick="document.getElementById('dlg2').style.display='none'">Cancel</button>
        </div>
        <div id="submitted"></div>
        <script>
          function openDlg() {
            document.getElementById('menu').style.display = 'none';
            document.getElementById('dlg1').style.display = 'block';
            setTimeout(() => {
              document.getElementById('ver').value = '1.66.0-rc.3';
              document.getElementById('mon-cb').checked = true;
            }, 300);
          }
          function confirmMod() {
            document.getElementById('submitted').textContent = 'confirmed:' + document.getElementById('mon-cb').checked;
            document.getElementById('dlg2').style.display = 'none';
            document.getElementById('dlg1').style.display = 'none';
          }
        </script>
      `,
    }));
    await page.goto('https://elm.example.test/#/clusters/42', { waitUntil: 'domcontentloaded' });
    await elmPages.modifyElmMonitoringAndLogging(page, { enabled: false, log: (m) => logs.push(m) });
    assert.equal(await page.locator('#submitted').innerText(), 'confirmed:false');
    assert.ok(logs.some((m) => m.includes('before toggle: true')));
    assert.ok(logs.some((m) => m.includes('ready for Modify: false')));
  } finally {
    await page.close();
  }
});

test('modifyElmMonitoringAndLogging selects Default Storage Class and runs Check when re-enabling', async () => {
  const page = await browser.newPage();
  const logs = [];
  try {
    await page.setContent(`
      <table role="grid" aria-label="All Deployments">
        <tbody>
          <tr>
            <td>Edge Lifecycle Management</td><td>1.66.0</td>
            <td><button title="Operations" onclick="document.getElementById('menu').style.display='block'">...</button></td>
          </tr>
        </tbody>
      </table>
      <div id="menu" class="sapUiMnu" role="menu" style="display:none">
        <div role="menuitem" class="sapUiMnuItm" onclick="document.getElementById('menu').style.display='none';document.getElementById('dlg1').style.display='block'">Modify Configuration</div>
      </div>
      <div id="dlg1" role="dialog" style="display:none">
        <input type="text" id="ver" value="1.66.0-rc.3" />
        <label><input type="checkbox" id="mon-cb" onchange="toggleSc()" />Monitoring and Logging</label>
        <div id="sc-section" style="display:none">
          <label for="sc-combo">Storage Class:</label>
          <input id="sc-combo" role="combobox" aria-label="Storage Class" readonly
            onclick="document.getElementById('sc-list').style.display='block'" />
          <div id="sc-list" role="listbox" style="display:none">
            <div role="option" onclick="pickSc('sc-default')">sc-default Default Storage Class</div>
            <div role="option" onclick="pickSc('sc-other')">sc-other</div>
          </div>
          <div id="comp-status">Unknown</div>
          <button id="check-btn" disabled onclick="runCheck()">Check</button>
        </div>
        <button id="modify-btn" onclick="document.getElementById('dlg2').style.display='block'">Modify</button>
      </div>
      <div id="dlg2" role="alertdialog" class="sapMMessageBox" style="display:none">
        <button onclick="confirmMod()">Modify</button>
      </div>
      <div id="submitted"></div>
      <script>
        function toggleSc() {
          const on = document.getElementById('mon-cb').checked;
          document.getElementById('sc-section').style.display = on ? 'block' : 'none';
          document.getElementById('modify-btn').disabled = on;
        }
        function pickSc(val) {
          document.getElementById('sc-combo').value = val;
          document.getElementById('sc-list').style.display = 'none';
          document.getElementById('check-btn').disabled = false;
        }
        function runCheck() {
          document.getElementById('check-btn').disabled = true;
          setTimeout(() => {
            document.getElementById('comp-status').textContent = 'POSIX-Compliant';
            document.getElementById('check-btn').disabled = false;
            document.getElementById('modify-btn').disabled = false;
          }, 150);
        }
        function confirmMod() {
          document.getElementById('submitted').textContent =
            'confirmed:' + document.getElementById('mon-cb').checked + ':' + document.getElementById('sc-combo').value;
          document.getElementById('dlg2').style.display = 'none';
          document.getElementById('dlg1').style.display = 'none';
        }
      </script>
    `);
    await elmPages.modifyElmMonitoringAndLogging(page, { enabled: true, log: (m) => logs.push(m) });
    assert.equal(await page.locator('#submitted').innerText(), 'confirmed:true:sc-default');
    assert.ok(logs.some((m) => m.includes('POSIX compliance check passed.')));
  } finally {
    await page.close();
  }
});

test('modifyElmMonitoringAndLogging clicks outer sapMCb wrapper so UI5 model updates and verifies PUT response', async () => {
  const page = await browser.newPage();
  const logs = [];
  let forceBadRequest = false;
  try {
    await page.route('https://elm.example.test/**', async (route) => {
      const req = route.request();
      if (req.method() === 'PUT' && req.url().includes('/api/v1/instances/42')) {
        const payload = JSON.parse(req.postData() || '{}');
        if (forceBadRequest || payload.monitoring !== false) {
          return route.fulfill({
            status: 400,
            contentType: 'application/json',
            body: JSON.stringify({ message: 'Invalid configuration' }),
          });
        }
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ status: 'started' }),
        });
      }
      return route.fulfill({
        contentType: 'text/html',
        body: `
          <table role="grid" aria-label="All Deployments">
            <tbody>
              <tr>
                <td>Edge Lifecycle Management</td><td>1.66.0</td>
                <td><button title="Operations" onclick="document.getElementById('menu').style.display='block'">...</button></td>
              </tr>
            </tbody>
          </table>
          <div id="menu" class="sapUiMnu" role="menu" style="display:none">
            <div role="menuitem" class="sapUiMnuItm" onclick="document.getElementById('menu').style.display='none';document.getElementById('dlg1').style.display='block'">Modify Configuration</div>
          </div>
          <div id="dlg1" role="dialog" style="display:none">
            <input type="text" id="ver" value="1.66.0-rc.3" />
            <div id="cb-wrap" class="sapMCb" role="checkbox" aria-checked="true" onclick="toggleModel(event)" style="position:relative;display:inline-block;padding:8px;width:24px;height:24px;cursor:pointer">
              <div class="sapMCbBg">
                <input id="mon-cb" type="checkbox" checked onclick="event.stopPropagation()" style="position:absolute;top:0;left:0;width:1px;height:1px" />
              </div>
            </div>
            <label for="mon-cb">Monitoring and Logging</label>
            <button id="modify-btn" onclick="document.getElementById('dlg2').style.display='block'">Modify</button>
          </div>
          <div id="dlg2" role="alertdialog" class="sapMMessageBox" style="display:none">
            <button onclick="confirmMod()">Modify</button>
          </div>
          <div id="toast" class="sapMMessageToast" style="display:none"></div>
          <script>
            const model = { monitoring: true };
            function toggleModel() {
              model.monitoring = !model.monitoring;
              document.getElementById('cb-wrap').setAttribute('aria-checked', String(model.monitoring));
              document.getElementById('mon-cb').checked = model.monitoring;
            }
            async function confirmMod() {
              document.getElementById('dlg2').style.display = 'none';
              const res = await fetch('/api/v1/instances/42', {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(model),
              });
              const toast = document.getElementById('toast');
              if (res.ok) {
                toast.textContent = 'Modification of configuration started';
                toast.style.display = 'block';
                document.getElementById('dlg1').style.display = 'none';
              } else {
                toast.textContent = 'Modification rejected';
                toast.style.display = 'block';
              }
            }
          </script>
        `,
      });
    });

    await page.goto('https://elm.example.test/#/clusters/42', { waitUntil: 'domcontentloaded' });
    await elmPages.modifyElmMonitoringAndLogging(page, { enabled: false, log: (m) => logs.push(m) });
    assert.ok(logs.some((m) => m.includes('Modify Configuration API response: HTTP 200')));
    assert.ok(logs.some((m) => m.includes('Modification of configuration started')));

    forceBadRequest = true;
    await page.reload({ waitUntil: 'domcontentloaded' });
    await assert.rejects(
      () => elmPages.modifyElmMonitoringAndLogging(page, { enabled: false, log: () => {} }),
      /HTTP 400/,
    );
  } finally {
    await page.close();
  }
});

test('modifyElmMonitoringAndLogging waits for Solution Properties and busy indicator before toggling', async () => {
  const page = await browser.newPage();
  const logs = [];
  try {
    await page.route('https://elm.example.test/**', async (route) => {
      const req = route.request();
      if (req.method() === 'PUT' && req.url().includes('/api/v1/instances/42')) {
        const payload = JSON.parse(req.postData() || '{}');
        if (!Array.isArray(payload.components)) {
          return route.fulfill({
            status: 400,
            contentType: 'application/json',
            body: JSON.stringify({ message: "Neither 'parameters' nor 'components' provided" }),
          });
        }
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ status: 'started' }),
        });
      }
      return route.fulfill({
        contentType: 'text/html',
        body: `
          <table role="grid" aria-label="All Deployments">
            <tbody>
              <tr>
                <td>Edge Lifecycle Management</td><td>1.66.0</td>
                <td><button title="Operations" onclick="document.getElementById('menu').style.display='block'">...</button></td>
              </tr>
            </tbody>
          </table>
          <div id="menu" class="sapUiMnu" role="menu" style="display:none">
            <div role="menuitem" class="sapUiMnuItm" onclick="openDlg()">Modify Configuration</div>
          </div>
          <div id="dlg1" role="dialog" style="display:none">
            <div id="busy" class="sapUiLocalBusyIndicator">Loading...</div>
            <input type="text" id="ver" value="1.66.0-rc.3" />
            <label><input type="checkbox" id="mon-cb" checked />Monitoring and Logging</label>
            <div id="props" style="display:none">Solution Properties</div>
            <button id="modify-btn" onclick="document.getElementById('dlg2').style.display='block'">Modify</button>
          </div>
          <div id="dlg2" role="alertdialog" class="sapMMessageBox" style="display:none">
            <button onclick="confirmMod()">Modify</button>
          </div>
          <div id="toast" class="sapMMessageToast" style="display:none"></div>
          <script>
            let componentsLoaded = false;
            function openDlg() {
              document.getElementById('menu').style.display = 'none';
              document.getElementById('dlg1').style.display = 'block';
              setTimeout(() => {
                document.getElementById('busy').remove();
                document.getElementById('props').style.display = 'block';
                componentsLoaded = true;
              }, 350);
            }
            async function confirmMod() {
              document.getElementById('dlg2').style.display = 'none';
              const body = componentsLoaded
                ? { components: [{ name: 'monitoring', enabled: document.getElementById('mon-cb').checked }] }
                : {};
              const res = await fetch('/api/v1/instances/42', {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
              });
              if (res.ok) {
                const toast = document.getElementById('toast');
                toast.textContent = 'Modification of configuration started';
                toast.style.display = 'block';
                document.getElementById('dlg1').style.display = 'none';
              }
            }
          </script>
        `,
      });
    });

    await page.goto('https://elm.example.test/#/clusters/42', { waitUntil: 'domcontentloaded' });
    await elmPages.modifyElmMonitoringAndLogging(page, { enabled: false, log: (m) => logs.push(m) });
    assert.ok(logs.some((m) => m.includes('Modify Configuration API response: HTTP 200 (keys: components, components: 1).')));
    assert.ok(logs.some((m) => m.includes('Modification of configuration started')));
  } finally {
    await page.close();
  }
});

test('modifyElmMonitoringAndLogging waits for requestUpdate metadata response before toggling', async () => {
  const page = await browser.newPage();
  const logs = [];
  try {
    await page.route('https://elm.example.test/**', async (route) => {
      const req = route.request();
      const url = req.url();
      if (req.method() === 'GET' && /\/api\/v1\/instances\/42(?:\?|$)/.test(url)) {
        await new Promise((r) => setTimeout(r, 50));
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ id: 42, name: 'Edge Lifecycle Management', solutionId: 200001, solutionVersionId: 10797 }),
        });
      }
      if (req.method() === 'GET' && /\/api\/v1\/instances\/42\/requestUpdate\/200001\/version\/10797/.test(url)) {
        await new Promise((r) => setTimeout(r, 400));
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            solutionVersion: {
              components: [{ name: 'Edge Connector Service' }, { name: 'Image Replication Service' }, { name: 'Generic Helm Operator' }],
            },
          }),
        });
      }
      if (req.method() === 'PUT' && url.includes('/api/v1/instances/42')) {
        const payload = JSON.parse(req.postData() || '{}');
        if (!Array.isArray(payload.components) || payload.components.length === 0) {
          return route.fulfill({
            status: 400,
            contentType: 'application/json',
            body: JSON.stringify({ message: "Neither 'parameters' nor 'components' provided" }),
          });
        }
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ status: 'started' }),
        });
      }
      return route.fulfill({
        contentType: 'text/html',
        body: `
          <table role="grid" aria-label="All Deployments">
            <tbody>
              <tr>
                <td>Edge Lifecycle Management</td><td>1.66.0</td>
                <td><button title="Operations" onclick="document.getElementById('menu').style.display='block'">...</button></td>
              </tr>
            </tbody>
          </table>
          <div id="menu" class="sapUiMnu" role="menu" style="display:none">
            <div role="menuitem" class="sapUiMnuItm" onclick="openDlg()">Modify Configuration</div>
          </div>
          <div id="dlg1" role="dialog" style="display:none">
            <input type="text" id="ver" value="1.66.0-rc.3" />
            <label><input type="checkbox" id="mon-cb" checked onchange="onToggle()" />Monitoring and Logging</label>
            <div id="props">Solution Properties</div>
            <button id="modify-btn" onclick="document.getElementById('dlg2').style.display='block'">Modify</button>
          </div>
          <div id="dlg2" role="alertdialog" class="sapMMessageBox" style="display:none">
            <button onclick="confirmMod()">Modify</button>
          </div>
          <div id="toast" class="sapMMessageToast" style="display:none"></div>
          <script>
            let loadedComponents = [];
            function onToggle() {
              if (loadedComponents.length === 0) {
                window.__toggledEarly = true;
              }
            }
            async function openDlg() {
              document.getElementById('menu').style.display = 'none';
              document.getElementById('dlg1').style.display = 'block';
              await fetch('/api/v1/instances/42');
              const res = await fetch('/api/v1/instances/42/requestUpdate/200001/version/10797');
              const data = await res.json();
              loadedComponents = data.solutionVersion.components;
            }
            async function confirmMod() {
              document.getElementById('dlg2').style.display = 'none';
              const body = {
                name: 'Edge Lifecycle Management',
                components: window.__toggledEarly ? [] : loadedComponents,
              };
              const res = await fetch('/api/v1/instances/42', {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
              });
              if (res.ok) {
                const toast = document.getElementById('toast');
                toast.textContent = 'Modification of configuration started';
                toast.style.display = 'block';
                document.getElementById('dlg1').style.display = 'none';
              }
            }
          </script>
        `,
      });
    });

    await page.goto('https://elm.example.test/#/clusters/42', { waitUntil: 'domcontentloaded' });
    await elmPages.modifyElmMonitoringAndLogging(page, { enabled: false, log: (m) => logs.push(m) });
    assert.ok(logs.some((m) => m.includes('Modify Configuration metadata loaded (requestUpdate HTTP 200).')));
    assert.ok(logs.some((m) => m.includes('Modify Configuration API response: HTTP 200 (keys: name,components, components: 3).')));
    assert.ok(logs.some((m) => m.includes('Modification of configuration started')));
  } finally {
    await page.close();
  }
});
