// SPDX-FileCopyrightText: 2026 SAP edge team
// SPDX-License-Identifier: Apache-2.0
// cspell:ignore MSLI describedby

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { chromium } from 'playwright';
import { runtimeLocationId, runtimeName, isPages } from './is-pages.mjs';

const artifacts = [
  { pkg: 'ExampleApis', artifact: 'filterApi' },
  { pkg: 'ExampleApis', artifact: 'sampleApi' },
  { pkg: 'ExampleFlows', artifact: 'sampleFlow' },
  { pkg: 'ExampleData', artifact: 'dataFlow' },
];

let browser;
before(async () => {
  browser = await chromium.launch({ headless: true, channel: process.env.SAP_BROWSER_TEST_CHANNEL || undefined });
});
after(async () => { await browser?.close(); });

test('runtime_names', async () => {
  assert.equal(runtimeName('pr-1-eic-2'), 'Edge Integration Cell - pr-1-eic-2');
  assert.equal(runtimeLocationId('pr-1-eic-2'), 'pr1eic2');
  assert.equal(runtimeLocationId('hcp-dedicated-eli-pr167-eic-2'), 'hcpdedicatedelipr167eic2');
});

test('keystore_deployed_to_all_runtimes', async () => {
  const page = await browser.newPage();
  page.setDefaultTimeout(3000);
  try {
    await page.setContent(`
      <style>
        div, button { min-height: 20px; padding: 5px; display: block; }
      </style>
      <!-- All elements visible for testing -->
      <div role="treeitem">Monitor</div>
      <div role="treeitem">Integrations and APIs</div>
      <div>Keystore5Entries</div>
      <div id="keystore--selRuntimeLocation-arrow" role="combobox">
        <div class="list" hidden><div>All</div></div>
      </div>
      <button id="edit-btn">Edit</button>
      <div role="combobox" aria-label="Runtimes">
        <div class="list" hidden>
          <div>Edge Integration Cell - pr-1-eic-1</div>
          <div>Edge Integration Cell - pr-1-eic-2</div>
        </div>
      </div>
      <button id="deploy-btn">Deploy</button>
      <output id="deployed-runtimes"></output>
      <script>
        document.getElementById('keystore--selRuntimeLocation-arrow').onclick = () => {
          const list = document.querySelector('#keystore--selRuntimeLocation-arrow .list');
          list.hidden = !list.hidden;
        };

        document.querySelectorAll('#keystore--selRuntimeLocation-arrow .list div').forEach(div => {
          div.onclick = () => {
            document.getElementById('edit-btn').disabled = false;
            document.querySelector('#keystore--selRuntimeLocation-arrow .list').hidden = true;
          };
        });

        const runtimesCombobox = document.querySelector('[aria-label="Runtimes"]');
        runtimesCombobox.onclick = () => {
          const list = runtimesCombobox.querySelector('.list');
          list.hidden = !list.hidden;
        };

        document.querySelectorAll('[aria-label="Runtimes"] .list div').forEach(div => {
          div.onclick = () => {
            const current = document.getElementById('deployed-runtimes').textContent;
            document.getElementById('deployed-runtimes').textContent = current ? current + ',' + div.textContent : div.textContent;
            document.querySelector('[aria-label="Runtimes"] .list').hidden = true;
          };
        });

        document.getElementById('deploy-btn').onclick = () => {
          document.getElementById('deployed-runtimes').textContent += '|deployed';
        };
      </script>
    `);

    await isPages.deployKeystore(page, { runtimes: ['pr-1-eic-1', 'pr-1-eic-2'] });

    const deployed = await page.locator('#deployed-runtimes').innerText();
    assert.match(deployed, /Edge Integration Cell - pr-1-eic-1/);
    assert.match(deployed, /Edge Integration Cell - pr-1-eic-2/);
    assert.match(deployed, /deployed/);
  } finally { await page.close(); }
});

test('notifications_dialog_declined', async () => {
  const page = await browser.newPage();
  page.setDefaultTimeout(3000);
  try {
    await page.setContent(`
      <style>
        div, button { min-height: 20px; padding: 5px; display: block; }
      </style>
      <div role="treeitem">Monitor</div>
      <div role="treeitem">Integrations and APIs</div>
      <div>Keystore5Entries</div>
      <div id="keystore--selRuntimeLocation-arrow" role="combobox">
        <div class="list" hidden><div>All</div></div>
      </div>
      <button id="edit-btn">Edit</button>
      <div role="combobox" aria-label="Runtimes">
        <div class="list" hidden><div>Edge Integration Cell - pr-1-eic-1</div></div>
      </div>
      <button id="deploy-btn">Deploy</button>
      <dialog id="notifications">
        <button id="decline-btn">Decline</button>
      </dialog>
      <output id="declined">false</output>
      <script>
        document.getElementById('notifications').style.display = 'none';

        document.getElementById('keystore--selRuntimeLocation-arrow').onclick = () => {
          const list = document.querySelector('#keystore--selRuntimeLocation-arrow .list');
          list.hidden = !list.hidden;
        };

        document.querySelectorAll('#keystore--selRuntimeLocation-arrow .list div').forEach(div => {
          div.onclick = () => {
            document.getElementById('edit-btn').disabled = false;
            document.querySelector('#keystore--selRuntimeLocation-arrow .list').hidden = true;
          };
        });

        const runtimesCombobox = document.querySelector('[aria-label="Runtimes"]');
        runtimesCombobox.onclick = () => {
          const list = runtimesCombobox.querySelector('.list');
          list.hidden = !list.hidden;
        };

        document.querySelectorAll('[aria-label="Runtimes"] .list div').forEach(div => {
          div.onclick = () => {
            document.querySelector('[aria-label="Runtimes"] .list').hidden = true;
          };
        });

        document.getElementById('deploy-btn').onclick = () => {
          setTimeout(() => {
            document.getElementById('notifications').style.display = 'block';
          }, 50);
        };

        document.getElementById('decline-btn').onclick = () => {
          document.getElementById('declined').textContent = 'true';
          document.getElementById('notifications').style.display = 'none';
        };
      </script>
    `);

    await isPages.deployKeystore(page, { runtimes: ['pr-1-eic-1'] });
    assert.equal(await page.locator('#declined').innerText(), 'true');
  } finally { await page.close(); }
});

test('artifact_deployed_to_runtime_profile', async () => {
  const page = await browser.newPage();
  page.setDefaultTimeout(3000);
  const requestedUrls = [];
  try {
    // Serve fixture HTML for the package page
    await page.route('https://tenant.test/**', (route) => {
      const url = route.request().url();
      requestedUrls.push(url);
      const fixtureHtml = `
        <style>
          div, button, section { min-height: 20px; padding: 5px; display: block; }
        </style>
        <section>
          <h2 aria-label="Artifacts (2)">Artifacts (2)</h2>
          <div id="artifact-row">Item Selection filterApi Flow ...</div>
        </section>
        <button aria-label="Actions">Actions</button>
        <button id="deploy-option">Deploy</button>
        <div id="deploy--runtimeProfile-arrow" role="combobox" style="display: none">
          <div class="list" hidden>
            <div>Edge Integration Cell - pr-1-eic-1</div>
            <div>Edge Integration Cell - pr-1-eic-2</div>
          </div>
        </div>
        <button id="deploy-btn" style="display: none">Deploy</button>
        <output id="deployed-to"></output>
        <script>
          document.getElementById('deploy-option').onclick = () => {
            document.getElementById('deploy-option').style.display = 'none';
            document.getElementById('deploy--runtimeProfile-arrow').style.display = 'block';
            document.getElementById('deploy-btn').style.display = 'block';
          };

          document.getElementById('deploy--runtimeProfile-arrow').onclick = () => {
            const list = document.querySelector('#deploy--runtimeProfile-arrow .list');
            list.hidden = !list.hidden;
          };

          document.querySelectorAll('#deploy--runtimeProfile-arrow .list div').forEach(div => {
            div.onclick = () => {
              document.getElementById('deployed-to').textContent = div.textContent;
              document.querySelector('#deploy--runtimeProfile-arrow .list').hidden = true;
            };
          });

          document.getElementById('deploy-btn').onclick = () => {
            document.getElementById('deployed-to').textContent += '|deployed';
          };
        </script>
      `;
      route.fulfill({ contentType: 'text/html', body: fixtureHtml });
    });

    // Start on a real origin
    await page.goto('https://tenant.test/shell/home');

    await isPages.deployArtifact(page, { pkg: 'ExampleApis', artifact: 'filterApi', deployment: 'pr-1-eic-2' });

    // Assert the package URL was requested
    assert.ok(requestedUrls.some(url => url.includes('/shell/design/contentpackage/ExampleApis?section=ARTIFACTS')),
      'Expected package URL to be requested');

    const deployed = await page.locator('#deployed-to').innerText();
    assert.match(deployed, /Edge Integration Cell - pr-1-eic-2/);
    assert.match(deployed, /deployed/);
  } finally { await page.close(); }
});

test('artifact_states_parsed', async () => {
  const page = await browser.newPage();
  page.setDefaultTimeout(3000);
  const requestedUrls = [];
  try {
    // Serve fixture HTML for the monitoring page
    await page.route('https://tenant.test/**', (route) => {
      const url = route.request().url();
      requestedUrls.push(url);
      const fixtureHtml = `
        <div id="tile">All4Started</div>
        <div role="grid">
          <div>filterApi Started API Last Modified: 2026-11-03</div>
          <div>sampleApi Started API Last Modified: 2026-11-03</div>
          <div>sampleFlow Started Integration Flow Last Modified: 2026-11-03</div>
          <div>dataFlow Started Integration Flow Last Modified: 2026-11-03</div>
        </div>
        <button>Reload content</button>
      `;
      route.fulfill({ contentType: 'text/html', body: fixtureHtml });
    });

    // Start on a real origin
    await page.goto('https://tenant.test/shell/home');

    const states = await isPages.artifactStates(page, { artifacts, deployment: 'pr-1-eic-2' });

    // Assert the monitoring URL was requested with the runtime location id
    const expectedPath = '/shell/monitoring/Overview/' + encodeURIComponent('{"edge":{"runtimeLocationId":"pr1eic2"}}');
    assert.ok(requestedUrls.some(url => url.includes(expectedPath)),
      `Expected monitoring URL with runtime location id to be requested: ${expectedPath}`);

    assert.deepEqual(states, {
      filterApi: 'Started',
      sampleApi: 'Started',
      sampleFlow: 'Started',
      dataFlow: 'Started',
    });
  } finally { await page.close(); }
});

test('runtime_ready_after_refresh', async () => {
  const page = await browser.newPage();
  page.setDefaultTimeout(3000);
  try {
    await page.setContent(`
      <style>
        div, button { min-height: 20px; padding: 5px; display: block; }
      </style>
      <div role="treeitem">Operate</div>
      <div role="combobox" aria-label="Edge Integration Cell:">
        <div class="list" hidden>
          <div>pr-1-eic-1</div>
          <div>pr-1-eic-2</div>
        </div>
      </div>
      <button id="refresh-btn">Refresh</button>
      <button id="refresh-busy-btn" style="display: none">Refresh Busy</button>
      <output id="ready">false</output>
      <script>
        document.getElementById('refresh-btn').style.display = 'none';

        const combobox = document.querySelector('[aria-label="Edge Integration Cell:"]');
        combobox.onclick = () => {
          const list = combobox.querySelector('.list');
          list.hidden = !list.hidden;
        };

        combobox.querySelectorAll('.list div').forEach(div => {
          div.onclick = () => {
            document.getElementById('refresh-btn').style.display = 'block';
            combobox.querySelector('.list').hidden = true;
          };
        });

        document.getElementById('refresh-btn').onclick = () => {
          document.getElementById('refresh-btn').style.display = 'none';
          document.getElementById('refresh-busy-btn').style.display = 'block';
          setTimeout(() => {
            document.getElementById('refresh-busy-btn').style.display = 'none';
            document.getElementById('refresh-btn').style.display = 'block';
            document.getElementById('ready').textContent = 'true';
          }, 100);
        };
      </script>
    `);

    const ready = await isPages.runtimeReady(page, { deployment: 'pr-1-eic-2' });
    assert.equal(ready, true);
    assert.equal(await page.locator('#ready').innerText(), 'true');
  } finally { await page.close(); }
});

test('deploy_keystore_dismisses_news_and_announcements_modal', async () => {
  const page = await browser.newPage();
  page.setDefaultTimeout(3000);
  try {
    await page.setContent(`
      <style>
        div, button { min-height: 20px; padding: 5px; display: block; }
        .backdrop { position: fixed; inset: 0; background: rgba(0,0,0,0.4); z-index: 100; }
        .sapMDialog { background: white; margin: 40px; padding: 20px; }
      </style>
      <div role="treeitem" id="monitor-item">Monitor</div>
      <div role="treeitem" id="integrations-item" style="display: none">Integrations and APIs</div>
      <div>Keystore 5 Entries</div>
      <div id="keystore--selRuntimeLocation-arrow" role="combobox">
        <div class="list" hidden><div>All</div></div>
      </div>
      <button id="edit-btn">Edit</button>
      <div role="combobox" aria-label="Runtimes">
        <div class="list" hidden><div>Edge Integration Cell - pr-176-eic</div></div>
      </div>
      <button id="deploy-btn">Deploy</button>
      <div id="news-backdrop" class="backdrop" style="display: none">
        <div role="dialog" class="sapMDialog">
          <h2>News and Announcements</h2>
          <p>What's New?</p>
          <button id="close-news">Close</button>
        </div>
      </div>
      <output id="deployed-runtimes"></output>
      <script>
        document.getElementById('monitor-item').onclick = () => {
          document.getElementById('integrations-item').style.display = 'block';
          setTimeout(() => {
            document.getElementById('news-backdrop').style.display = 'block';
          }, 50);
        };
        document.getElementById('close-news').onclick = () => {
          document.getElementById('news-backdrop').style.display = 'none';
        };
        document.getElementById('keystore--selRuntimeLocation-arrow').onclick = () => {
          const list = document.querySelector('#keystore--selRuntimeLocation-arrow .list');
          list.hidden = !list.hidden;
        };
        document.querySelectorAll('#keystore--selRuntimeLocation-arrow .list div').forEach(div => {
          div.onclick = () => {
            document.querySelector('#keystore--selRuntimeLocation-arrow .list').hidden = true;
          };
        });
        const runtimesCombobox = document.querySelector('[aria-label="Runtimes"]');
        runtimesCombobox.onclick = () => {
          const list = runtimesCombobox.querySelector('.list');
          list.hidden = !list.hidden;
        };
        document.querySelectorAll('[aria-label="Runtimes"] .list div').forEach(div => {
          div.onclick = () => {
            document.getElementById('deployed-runtimes').textContent = div.textContent;
            document.querySelector('[aria-label="Runtimes"] .list').hidden = true;
          };
        });
        document.getElementById('deploy-btn').onclick = () => {
          document.getElementById('deployed-runtimes').textContent += '|deployed';
        };
      </script>
    `);

    await isPages.deployKeystore(page, { runtimes: ['pr-176-eic'] });
    const deployed = await page.locator('#deployed-runtimes').innerText();
    assert.equal(deployed, 'Edge Integration Cell - pr-176-eic|deployed');
  } finally { await page.close(); }
});

test('deploy_keystore_dismisses_native_showModal_news_dialog', async () => {
  const page = await browser.newPage();
  page.setDefaultTimeout(3000);
  try {
    await page.setContent(`
      <style>
        div, button { min-height: 20px; padding: 5px; display: block; }
      </style>
      <div id="notifications-popover">
        <span>Notifications (1)</span>
        <button id="notif-close" aria-label="Close">×</button>
      </div>
      <div role="treeitem" id="monitor-item">Monitor</div>
      <div role="treeitem" id="integrations-item" style="display: none">Integrations and APIs</div>
      <div>Keystore 5 Entries</div>
      <div id="keystore--selRuntimeLocation-arrow" role="combobox">
        <div class="list" hidden><div>All</div></div>
      </div>
      <button id="edit-btn">Edit</button>
      <div role="combobox" aria-label="Runtimes">
        <div class="list" hidden><div>Edge Integration Cell - pr-176-eic</div></div>
      </div>
      <button id="deploy-btn">Deploy</button>
      <dialog id="news-dialog">
        <h2>News and Announcements</h2>
        <p>What's New?</p>
        <button id="close-news">Close</button>
      </dialog>
      <output id="notif-closed">false</output>
      <output id="deployed-runtimes"></output>
      <script>
        setTimeout(() => {
          document.getElementById('news-dialog').showModal();
        }, 100);
        document.getElementById('notif-close').onclick = () => {
          document.getElementById('notif-closed').textContent = 'true';
        };
        document.getElementById('close-news').onclick = () => {
          document.getElementById('news-dialog').close();
        };
        document.getElementById('monitor-item').onclick = () => {
          document.getElementById('integrations-item').style.display = 'block';
        };
        document.getElementById('keystore--selRuntimeLocation-arrow').onclick = () => {
          const list = document.querySelector('#keystore--selRuntimeLocation-arrow .list');
          list.hidden = !list.hidden;
        };
        document.querySelectorAll('#keystore--selRuntimeLocation-arrow .list div').forEach(div => {
          div.onclick = () => {
            document.querySelector('#keystore--selRuntimeLocation-arrow .list').hidden = true;
          };
        });
        const runtimesCombobox = document.querySelector('[aria-label="Runtimes"]');
        runtimesCombobox.onclick = () => {
          const list = runtimesCombobox.querySelector('.list');
          list.hidden = !list.hidden;
        };
        document.querySelectorAll('[aria-label="Runtimes"] .list div').forEach(div => {
          div.onclick = () => {
            document.getElementById('deployed-runtimes').textContent = div.textContent;
            document.querySelector('[aria-label="Runtimes"] .list').hidden = true;
          };
        });
        document.getElementById('deploy-btn').onclick = () => {
          document.getElementById('deployed-runtimes').textContent += '|deployed';
        };
      </script>
    `);

    await isPages.deployKeystore(page, { runtimes: ['pr-176-eic'] });
    assert.equal(await page.locator('#notif-closed').innerText(), 'false');
    assert.equal(await page.locator('#deployed-runtimes').innerText(), 'Edge Integration Cell - pr-176-eic|deployed');
  } finally { await page.close(); }
});

test('deploy_keystore_handles_overflow_runtime_and_multicombobox_red_items', async () => {
  const page = await browser.newPage();
  page.setDefaultTimeout(3000);
  try {
    await page.setContent(`
      <style>
        div, button, li { min-height: 20px; padding: 4px; }
        #edit-keystore-dialog { position: fixed; left: 0; right: 0; top: 0; height: 180px; background: white; z-index: 150; }
        .sapMPopover { position: fixed; left: 0; right: 0; top: 120px; bottom: 0; background: white; z-index: 200; }
        .sapMCb { display: inline-block; width: 16px; height: 16px; border: 1px solid #333; cursor: pointer; }
        .sapMCbMarkChecked { background: blue; }
        .red-text { color: rgb(187, 0, 0); }
        #deploy-btn { position: fixed; left: 20px; top: 135px; z-index: 160; }
      </style>
      <div role="treeitem">Monitor</div>
      <div role="treeitem">Integrations and APIs</div>
      <div>Keystore 25 Entries</div>

      <div id="manage-keystore">
        <span>Runtime:</span>
        <button id="toolbar-overflowButton" aria-label="More">...</button>
        <div id="runtime-popover" style="display: none">
          <span id="keystore--selRuntimeLocation-arrow" class="sapMSltArrow">v</span>
        </div>
        <button id="edit-btn" style="display: none">Edit</button>
      </div>

      <div id="edit-keystore-dialog" class="sapMDialog" style="display: none">
        <h2>Edit Keystore</h2>
        <div class="sapMInputBase">
          <div role="listbox" class="sapMTokenizer"><span>Edge Integration Cell</span></div>
          <input role="combobox" aria-label="Runtimes" readonly>
          <span id="runtimes-arrow" class="sapMInputBaseIcon">v</span>
        </div>
        <button id="deploy-btn">Deploy</button>
      </div>

      <div id="sap-ui-static">
        <div id="runtime-select-popover" class="sapMPopover" hidden>
          <ul role="listbox">
            <li role="option">Cloud Integration</li>
            <li role="option">All</li>
          </ul>
        </div>
        <div id="runtimes-multicombobox-popover" class="sapMPopover" hidden>
          <ul role="listbox">
            <li role="option" data-id="ci" aria-selected="true"><span class="sapMCb sapMCbMarkChecked" role="checkbox" aria-checked="true"></span><span>Cloud Integration</span></li>
            <li role="option" data-id="eic-good" aria-selected="true"><span class="sapMCb sapMCbMarkChecked" role="checkbox" aria-checked="true"></span><span>Edge Integration Cell - Edge Integration Cell</span></li>
            <li role="option" data-id="pr176" aria-selected="false"><span class="sapMCb" role="checkbox" aria-checked="false"></span><span>Edge Integration Cell - pr-176-eic</span></li>
            <li role="option" data-id="rhsno" aria-selected="false"><span class="sapMCb" role="checkbox" aria-checked="false"></span><span>Edge Integration Cell - rh-sno</span></li>
            <li role="option" data-id="eic-red-1" aria-selected="true"><span class="sapMCb sapMCbMarkChecked" role="checkbox" aria-checked="true"></span><span class="red-text">Edge Integration Cell - Edge Integration Cell</span></li>
            <li role="option" data-id="eic-red-2" aria-selected="true"><span class="sapMCb sapMCbMarkChecked" role="checkbox" aria-checked="true"></span><span class="red-text">Edge Integration Cell - Edge Integration Cell</span></li>
            <li role="option" data-id="pr167-red" aria-selected="false"><span class="sapMCb" role="checkbox" aria-checked="false"></span><span class="red-text">Edge Integration Cell - pr167-eic2</span></li>
          </ul>
        </div>
      </div>

      <div id="removal-confirm-dialog" class="sapMDialog" style="display: none">
        <h2>Confirmation</h2>
        <p>The keystore will be removed from the following runtime(s).</p>
        <label><input type="checkbox" id="confirm-removal-cb">Confirm the removal of the existing keystore</label>
        <button id="confirm-removal-btn" disabled>Confirm</button>
        <button id="cancel-removal-btn">Cancel</button>
      </div>

      <output id="deploy-count">0</output>
      <output id="confirmed-removals">0</output>
      <script>
        document.getElementById('toolbar-overflowButton').onclick = () => {
          document.getElementById('runtime-popover').style.display = 'inline-block';
        };
        document.getElementById('keystore--selRuntimeLocation-arrow').onclick = () => {
          const pop = document.getElementById('runtime-select-popover');
          pop.hidden = !pop.hidden;
        };
        document.querySelectorAll('#runtime-select-popover li').forEach(li => {
          li.onclick = () => {
            if (li.textContent === 'All') {
              document.getElementById('edit-btn').style.display = 'inline-block';
            }
            document.getElementById('runtime-select-popover').hidden = true;
          };
        });
        document.addEventListener('keydown', (e) => {
          if (e.key === 'Escape') {
            document.getElementById('edit-keystore-dialog').style.display = 'none';
          }
        });
        document.getElementById('edit-btn').onclick = () => {
          document.getElementById('edit-keystore-dialog').style.display = 'block';
        };
        document.getElementById('runtimes-arrow').onclick = () => {
          const pop = document.getElementById('runtimes-multicombobox-popover');
          pop.hidden = !pop.hidden;
        };
        let removedAnyInEdit = false;
        document.querySelectorAll('#runtimes-multicombobox-popover li [role="checkbox"]').forEach(cb => {
          cb.onclick = () => {
            const li = cb.closest('li');
            const next = cb.getAttribute('aria-checked') !== 'true';
            cb.setAttribute('aria-checked', String(next));
            cb.classList.toggle('sapMCbMarkChecked', next);
            li.setAttribute('aria-selected', String(next));
            if (!next) removedAnyInEdit = true;
          };
        });
        document.getElementById('confirm-removal-cb').onchange = (e) => {
          document.getElementById('confirm-removal-btn').disabled = !e.target.checked;
        };
        document.getElementById('confirm-removal-btn').onclick = () => {
          const count = Number(document.getElementById('confirmed-removals').textContent) + 1;
          document.getElementById('confirmed-removals').textContent = String(count);
          document.getElementById('removal-confirm-dialog').style.display = 'none';
          document.getElementById('confirm-removal-cb').checked = false;
          document.getElementById('confirm-removal-btn').disabled = true;
        };
        document.getElementById('deploy-btn').onclick = () => {
          const popHidden = document.getElementById('runtimes-multicombobox-popover').hidden;
          if (!popHidden) throw new Error('Popover must be closed before clicking Deploy');
          document.getElementById('edit-keystore-dialog').style.display = 'none';
          const count = Number(document.getElementById('deploy-count').textContent) + 1;
          document.getElementById('deploy-count').textContent = String(count);
          if (removedAnyInEdit) {
            removedAnyInEdit = false;
            document.getElementById('removal-confirm-dialog').style.display = 'block';
          }
        };
      </script>
    `);

    const stateMap = () => page.locator('#runtimes-multicombobox-popover li').evaluateAll((els) =>
      Object.fromEntries(els.map((el) => [el.dataset.id, el.getAttribute('aria-selected')])),
    );

    await isPages.deployKeystore(page, { runtimes: ['pr-176-eic'] });
    assert.deepEqual(await stateMap(), {
      ci: 'true',
      'eic-good': 'true',
      pr176: 'true',
      rhsno: 'false',
      'eic-red-1': 'false',
      'eic-red-2': 'false',
      'pr167-red': 'false',
    });
    assert.equal(await page.locator('#deploy-count').innerText(), '1');
    assert.equal(await page.locator('#confirmed-removals').innerText(), '1');

    // Second run removes nothing: Confirmation dialog does not appear, and pr-176-eic stays checked.
    await isPages.deployKeystore(page, { runtimes: ['pr-176-eic'] });
    assert.deepEqual(await stateMap(), {
      ci: 'true',
      'eic-good': 'true',
      pr176: 'true',
      rhsno: 'false',
      'eic-red-1': 'false',
      'eic-red-2': 'false',
      'pr167-red': 'false',
    });
    assert.equal(await page.locator('#deploy-count').innerText(), '2');
    assert.equal(await page.locator('#confirmed-removals').innerText(), '1');
  } finally { await page.close(); }
});

test('deploy_keystore_handles_hidden_whats_new_and_direct_manage_keystore', async () => {
  const page = await browser.newPage();
  page.setDefaultTimeout(3000);
  try {
    await page.setContent(`
      <style>
        div, button, li { min-height: 20px; padding: 4px; }
        .backdrop { position: fixed; inset: 0; background: rgba(0,0,0,0.4); z-index: 300; }
        #__dialog0 { background: white; margin: 40px; padding: 20px; }
        #edit-keystore-dialog { position: fixed; left: 0; right: 0; top: 0; height: 180px; background: white; z-index: 150; }
        .sapMPopover { position: fixed; left: 0; right: 0; top: 120px; bottom: 0; background: white; z-index: 200; }
        .sapMCb { display: inline-block; width: 16px; height: 16px; border: 1px solid #333; cursor: pointer; }
        .sapMCbMarkChecked { background: blue; }
        #deploy-btn { position: fixed; left: 20px; top: 135px; z-index: 160; }
      </style>
      <!-- Hidden What's New element earlier in DOM must not short-circuit dismissShellDialogs -->
      <span style="display: none">What's New</span>

      <div role="treeitem" id="monitor-item">Monitor</div>
      <div role="treeitem" id="integrations-item">Integrations and APIs</div>

      <div id="manage-keystore-view" style="display: none">
        <div>Manage Keystore</div>
        <span>Runtime:</span>
        <span id="__component0---com.sap.it.op.web.ui.pages.keystore.view.KeystoreManagement--selRuntimeLocation-labelText">All</span>
        <button id="edit-btn">Edit</button>
      </div>

      <div id="news-backdrop" class="backdrop" style="display: none">
        <div id="__dialog0" role="dialog" class="sapMDialog">
          <h2>News and Announcements</h2>
          <p>What's New?</p>
          <button id="__dialog0-closeBtn"><span id="__dialog0-closeBtn-inner" class="sapMBtnInner"><span id="__dialog0-closeBtn-content"><bdi id="__dialog0-closeBtn-BDI-content">Close</bdi></span></span></button>
        </div>
      </div>

      <div id="edit-keystore-dialog" class="sapMDialog" style="display: none">
        <h2>Edit Keystore</h2>
        <div class="sapMInputBase">
          <div role="listbox" class="sapMTokenizer"><span>Edge Integration Cell</span></div>
          <input role="combobox" aria-label="Runtimes" readonly>
          <span id="runtimes-arrow" class="sapMInputBaseIcon">v</span>
        </div>
        <button id="deploy-btn">Deploy</button>
      </div>

      <div id="sap-ui-static">
        <div id="runtimes-multicombobox-popover" class="sapMPopover" hidden>
          <ul role="listbox">
            <li role="option" data-id="ci" aria-selected="true"><span class="sapMCb sapMCbMarkChecked" role="checkbox" aria-checked="true"></span><span>Cloud Integration</span></li>
            <li role="option" data-id="pr176" aria-selected="false"><span class="sapMCb" role="checkbox" aria-checked="false"></span><span>Edge Integration Cell - pr-176-eic</span></li>
          </ul>
        </div>
      </div>

      <output id="deployed">false</output>
      <script>
        document.getElementById('integrations-item').onclick = () => {
          document.getElementById('manage-keystore-view').style.display = 'block';
          document.getElementById('news-backdrop').style.display = 'block';
        };
        document.getElementById('__dialog0-closeBtn').onclick = () => {
          document.getElementById('news-backdrop').style.display = 'none';
        };
        document.addEventListener('keydown', (e) => {
          if (e.key === 'Escape') {
            document.getElementById('edit-keystore-dialog').style.display = 'none';
          }
        });
        document.getElementById('edit-btn').onclick = () => {
          document.getElementById('edit-keystore-dialog').style.display = 'block';
        };
        document.getElementById('runtimes-arrow').onclick = () => {
          const pop = document.getElementById('runtimes-multicombobox-popover');
          pop.hidden = !pop.hidden;
        };
        document.querySelectorAll('#runtimes-multicombobox-popover li [role="checkbox"]').forEach(cb => {
          cb.onclick = () => {
            const li = cb.closest('li');
            const next = cb.getAttribute('aria-checked') !== 'true';
            cb.setAttribute('aria-checked', String(next));
            cb.classList.toggle('sapMCbMarkChecked', next);
            li.setAttribute('aria-selected', String(next));
          };
        });
        document.getElementById('deploy-btn').onclick = () => {
          document.getElementById('edit-keystore-dialog').style.display = 'none';
          document.getElementById('deployed').textContent = 'true';
        };
      </script>
    `);

    await isPages.deployKeystore(page, { runtimes: ['pr-176-eic'] });
    assert.equal(await page.locator('#news-backdrop').isVisible(), false);
    assert.equal(await page.locator('#runtimes-multicombobox-popover li[data-id="pr176"]').getAttribute('aria-selected'), 'true');
    assert.equal(await page.locator('#deployed').innerText(), 'true');
  } finally { await page.close(); }
});

test('deploy_keystore_clicks_root_selRuntimeLocation_when_arrow_hidden_and_news_pops_late', async () => {
  const page = await browser.newPage();
  page.setDefaultTimeout(3000);
  try {
    await page.setContent(`
      <style>
        div, button, li { min-height: 20px; padding: 4px; }
        .backdrop { position: fixed; inset: 0; background: rgba(0,0,0,0.4); z-index: 300; }
        #__dialog0 { background: white; margin: 40px; padding: 20px; }
        #edit-keystore-dialog { position: fixed; left: 0; right: 0; top: 0; height: 180px; background: white; z-index: 150; }
        .sapMPopover { position: fixed; left: 0; right: 0; top: 120px; bottom: 0; background: white; z-index: 200; }
        .sapMCb { display: inline-block; width: 16px; height: 16px; border: 1px solid #333; cursor: pointer; }
        .sapMCbMarkChecked { background: blue; }
        #deploy-btn { position: fixed; left: 20px; top: 135px; z-index: 160; }
      </style>
      <div role="treeitem" id="monitor-item">Monitor</div>
      <div role="treeitem" id="integrations-item">Integrations and APIs</div>

      <div id="manage-keystore-view" style="display: none">
        <div>Manage Keystore</div>
        <span>Runtime:</span>
        <div id="__component0---com.sap.it.op.web.ui.pages.keystore.view.KeystoreManagement--selRuntimeLocation" role="combobox">
          <span id="__component0---com.sap.it.op.web.ui.pages.keystore.view.KeystoreManagement--selRuntimeLocation-label">
            <span id="__component0---com.sap.it.op.web.ui.pages.keystore.view.KeystoreManagement--selRuntimeLocation-labelText">Cloud Integration</span>
          </span>
          <span id="__component0---com.sap.it.op.web.ui.pages.keystore.view.KeystoreManagement--selRuntimeLocation-arrow" style="display: none"></span>
        </div>
        <button id="edit-btn" style="display: none">Edit</button>
      </div>

      <div id="news-backdrop" class="backdrop" style="display: none">
        <div id="__dialog0" role="dialog" class="sapMDialog">
          <h2>News and Announcements</h2>
          <p>What's New?</p>
          <button id="__dialog0-closeBtn"><span id="__dialog0-closeBtn-inner" class="sapMBtnInner"><span id="__dialog0-closeBtn-content"><bdi id="__dialog0-closeBtn-BDI-content">Close</bdi></span></span></button>
        </div>
      </div>

      <div id="edit-keystore-dialog" class="sapMDialog" style="display: none">
        <h2>Edit Keystore</h2>
        <div class="sapMInputBase">
          <div role="listbox" class="sapMTokenizer"><span>Edge Integration Cell</span></div>
          <input role="combobox" aria-label="Runtimes" readonly>
          <span id="runtimes-arrow" class="sapMInputBaseIcon">v</span>
        </div>
        <button id="deploy-btn">Deploy</button>
      </div>

      <div id="sap-ui-static">
        <div id="runtime-select-popover" class="sapMPopover" hidden>
          <ul role="listbox">
            <li role="option">Cloud Integration</li>
            <li role="option">All</li>
          </ul>
        </div>
        <div id="runtimes-multicombobox-popover" class="sapMPopover" hidden>
          <ul role="listbox">
            <li role="option" data-id="ci" aria-selected="true"><span class="sapMCb sapMCbMarkChecked" role="checkbox" aria-checked="true"></span><span>Cloud Integration</span></li>
            <li role="option" data-id="pr176" aria-selected="false"><span class="sapMCb" role="checkbox" aria-checked="false"></span><span>Edge Integration Cell - pr-176-eic</span></li>
          </ul>
        </div>
      </div>

      <output id="deployed">false</output>
      <script>
        document.getElementById('integrations-item').onclick = () => {
          document.getElementById('manage-keystore-view').style.display = 'block';
          // Simulate News and Announcements popping up asynchronously after Manage Keystore opens.
          setTimeout(() => {
            document.getElementById('news-backdrop').style.display = 'block';
          }, 150);
        };
        document.getElementById('__dialog0-closeBtn').onclick = () => {
          document.getElementById('news-backdrop').style.display = 'none';
        };
        document.getElementById('__component0---com.sap.it.op.web.ui.pages.keystore.view.KeystoreManagement--selRuntimeLocation').onclick = () => {
          const pop = document.getElementById('runtime-select-popover');
          pop.hidden = !pop.hidden;
        };
        document.querySelectorAll('#runtime-select-popover li').forEach(li => {
          li.onclick = () => {
            document.getElementById('__component0---com.sap.it.op.web.ui.pages.keystore.view.KeystoreManagement--selRuntimeLocation-labelText').textContent = li.textContent;
            if (li.textContent === 'All') {
              document.getElementById('edit-btn').style.display = 'inline-block';
            }
            document.getElementById('runtime-select-popover').hidden = true;
          };
        });
        document.addEventListener('keydown', (e) => {
          if (e.key === 'Escape') {
            document.getElementById('edit-keystore-dialog').style.display = 'none';
          }
        });
        document.getElementById('edit-btn').onclick = () => {
          document.getElementById('edit-keystore-dialog').style.display = 'block';
        };
        document.getElementById('runtimes-arrow').onclick = () => {
          const pop = document.getElementById('runtimes-multicombobox-popover');
          pop.hidden = !pop.hidden;
        };
        document.querySelectorAll('#runtimes-multicombobox-popover li [role="checkbox"]').forEach(cb => {
          cb.onclick = () => {
            const li = cb.closest('li');
            const next = cb.getAttribute('aria-checked') !== 'true';
            cb.setAttribute('aria-checked', String(next));
            cb.classList.toggle('sapMCbMarkChecked', next);
            li.setAttribute('aria-selected', String(next));
          };
        });
        document.getElementById('deploy-btn').onclick = () => {
          document.getElementById('edit-keystore-dialog').style.display = 'none';
          document.getElementById('deployed').textContent = 'true';
        };
      </script>
    `);

    await isPages.deployKeystore(page, { runtimes: ['pr-176-eic'] });
    assert.equal(await page.locator('#news-backdrop').isVisible(), false);
    assert.equal(await page.locator('#runtimes-multicombobox-popover li[data-id="pr176"]').getAttribute('aria-selected'), 'true');
    assert.equal(await page.locator('#deployed').innerText(), 'true');
  } finally { await page.close(); }
});

test('runtime_ready_opens_sapMComboBox_arrow_and_dismisses_notifications', async () => {
  const page = await browser.newPage();
  page.setDefaultTimeout(3000);
  try {
    await page.setContent(`
      <style>
        div, button { min-height: 20px; padding: 4px; }
        .sapMComboBoxBase { display: inline-flex; align-items: center; }
        .sapMInputBaseIcon { display: inline-block; width: 20px; height: 20px; background: #eee; cursor: pointer; }
        #refresh-btn { position: fixed; right: 20px; top: 20px; z-index: 10; }
        #notifications-dialog { position: fixed; right: 0; top: 0; width: 220px; height: 120px; background: white; border: 1px solid #ccc; z-index: 100; }
        .sapMPopover { position: fixed; left: 20px; top: 100px; background: white; border: 1px solid #333; z-index: 200; }
      </style>
      <div role="treeitem">Operate</div>
      <label for="eic-input">Edge Integration Cell:</label>
      <div class="sapMComboBoxBase sapMInputBase">
        <input id="eic-input" role="combobox" aria-label="Edge Integration Cell:" value="Edge Integration Cell">
        <span id="eic-combo-arrow" class="sapMInputBaseIcon" aria-hidden="true">v</span>
      </div>
      <div role="dialog" id="notifications-dialog" aria-label="Notifications (1)">
        <span>Notifications (1)</span>
        <button id="notif-decline" aria-label="Decline">x</button>
      </div>
      <button id="refresh-btn">Refresh</button>
      <button id="refresh-busy-btn" style="display: none">Refresh Busy</button>
      <div id="sap-ui-static">
        <div role="dialog" aria-label="Available Values" class="sapMPopover" hidden>
          <ul role="listbox">
            <li role="option">Edge Integration Cell</li>
            <li role="option">pr-176-eic</li>
            <li role="option">rh-sno</li>
          </ul>
        </div>
      </div>
      <output id="selected-cell"></output>
      <output id="refreshed">false</output>
      <script>
        document.getElementById('eic-input').onclick = () => {
          // Clicking input only focuses; does NOT open Available Values popup.
        };
        document.getElementById('eic-combo-arrow').onclick = () => {
          const dlg = document.querySelector('#sap-ui-static [aria-label="Available Values"]');
          dlg.hidden = !dlg.hidden;
        };
        document.querySelectorAll('#sap-ui-static [role="option"]').forEach(opt => {
          opt.onclick = () => {
            document.getElementById('eic-input').value = opt.textContent;
            document.getElementById('selected-cell').textContent = opt.textContent;
            document.querySelector('#sap-ui-static [aria-label="Available Values"]').hidden = true;
          };
        });
        document.getElementById('notif-decline').onclick = () => {
          document.getElementById('notifications-dialog').style.display = 'none';
        };
        document.getElementById('refresh-btn').onclick = () => {
          if (document.getElementById('notifications-dialog').style.display !== 'none') {
            throw new Error('Notifications dialog still obscuring Refresh');
          }
          document.getElementById('refresh-btn').style.display = 'none';
          document.getElementById('refresh-busy-btn').style.display = 'block';
          setTimeout(() => {
            document.getElementById('refresh-busy-btn').style.display = 'none';
            document.getElementById('refresh-btn').style.display = 'block';
            document.getElementById('refreshed').textContent = 'true';
          }, 50);
        };
      </script>
    `);

    const ready = await isPages.runtimeReady(page, { deployment: 'pr-176-eic' });
    assert.equal(ready, true);
    assert.equal(await page.locator('#selected-cell').innerText(), 'pr-176-eic');
    assert.equal(await page.locator('#refreshed').innerText(), 'true');
  } finally { await page.close(); }
});

test('deploy_artifact_live_ui5_table_action_sheet_and_aria_modal_select', async () => {
  const page = await browser.newPage();
  page.setDefaultTimeout(3000);
  const requestedUrls = [];
  try {
    await page.route('https://tenant.test/**', (route) => {
      requestedUrls.push(route.request().url());
      route.fulfill({
        contentType: 'text/html',
        body: `
          <style>
            div, button, li { min-height: 20px; padding: 4px; }
            #sap-ui-static .sapMPopover { position: fixed; left: 20px; top: 80px; background: white; border: 1px solid #333; z-index: 300; }
            .sapMSlt { display: inline-flex; border: 1px solid #999; padding: 4px; cursor: pointer; }
            .sapMSltArrow { display: inline-block; width: 20px; }
          </style>
          <section>
            <h2 aria-label="Artifacts (3)">Artifacts (3)</h2>
            <button title="Actions" disabled>Actions</button>
            <table role="grid" aria-multiselectable="true">
              <tbody>
                <tr data-artifact="sampleApi_copy">
                  <td><div class="sapMObjectIdentifierTitle">sampleApi_copy</div><div>This is sampleApi API</div></td>
                  <td><button title="Actions" data-row="sampleApi_copy"><span aria-hidden="true">•••</span></button></td>
                </tr>
                <tr data-artifact="sampleApi">
                  <td><div class="sapMObjectIdentifierTitle">sampleApi</div><div>Primary test API</div></td>
                  <td><button title="Actions" data-row="sampleApi"><span aria-hidden="true">•••</span></button></td>
                </tr>
                <tr data-artifact="filterApi">
                  <td><div class="sapMObjectIdentifierTitle">filterApi</div></td>
                  <td><button title="Actions" data-row="filterApi"><span aria-hidden="true">•••</span></button></td>
                </tr>
              </tbody>
            </table>
          </section>

          <div role="dialog" aria-label="Available Actions" class="sapMActionSheet" style="display: none">
            <button>Copy</button>
            <button>Download</button>
            <button>Configure</button>
            <button id="action-deploy">Deploy</button>
          </div>

          <div id="deploy-dialog" role="dialog" aria-modal="true" aria-label="Deploy" style="display: none">
            <h2>Deploy</h2>
            <p id="deploy-prompt"></p>
            <label>Runtime Profile:</label>
            <div id="runtime-profile-slt" class="sapMSlt">
              <div role="combobox" aria-roledescription="Listbox" aria-haspopup="listbox">Edge Integration Cell - Edge Integration Cell</div>
              <span class="sapMSltArrow">v</span>
            </div>
            <button id="dialog-deploy">Deploy</button>
            <button id="dialog-cancel">Cancel</button>
          </div>

          <div id="sap-ui-static">
            <div id="runtime-profile-popover" class="sapMPopover" hidden>
              <ul role="listbox">
                <li class="sapMSelectListItem" role="option">Edge Integration Cell - Edge Integration Cell</li>
                <li class="sapMSelectListItem" role="option">Edge Integration Cell - pr-176-eic</li>
                <li class="sapMSelectListItem" role="option">Edge Integration Cell - rh-sno</li>
              </ul>
            </div>
          </div>

          <output id="result"></output>
          <script>
            let activeArtifact = '';
            let selectedProfile = 'Edge Integration Cell - Edge Integration Cell';
            document.querySelectorAll('tr button[title="Actions"]').forEach(btn => {
              btn.onclick = () => {
                activeArtifact = btn.dataset.row;
                document.querySelector('[aria-label="Available Actions"]').style.display = 'block';
              };
            });
            document.getElementById('action-deploy').onclick = () => {
              document.querySelector('[aria-label="Available Actions"]').style.display = 'none';
              document.getElementById('deploy-prompt').textContent = "Do you want to deploy '" + activeArtifact + "' on the selected runtime profile?";
              document.getElementById('deploy-dialog').style.display = 'block';
            };
            // Simulate UI5 inner combobox non-clickable; clicking .sapMSlt / .sapMSltArrow opens popover.
            document.querySelector('#runtime-profile-slt [role="combobox"]').onclick = (e) => {
              e.stopPropagation();
            };
            document.querySelector('#runtime-profile-slt .sapMSltArrow').onclick = (e) => {
              e.stopPropagation();
              const pop = document.getElementById('runtime-profile-popover');
              pop.hidden = !pop.hidden;
            };
            document.getElementById('runtime-profile-slt').onclick = () => {
              const pop = document.getElementById('runtime-profile-popover');
              pop.hidden = !pop.hidden;
            };
            document.querySelectorAll('#runtime-profile-popover li').forEach(li => {
              li.onclick = () => {
                selectedProfile = li.textContent;
                document.querySelector('#runtime-profile-slt [role="combobox"]').textContent = selectedProfile;
                document.getElementById('runtime-profile-popover').hidden = true;
              };
            });
            document.getElementById('dialog-deploy').onclick = () => {
              document.getElementById('deploy-dialog').style.display = 'none';
              document.getElementById('result').textContent = activeArtifact + '|' + selectedProfile;
            };
          </script>
        `,
      });
    });

    await page.goto('https://tenant.test/shell/home');
    await isPages.deployArtifact(page, { pkg: 'ExampleApis', artifact: 'sampleApi', deployment: 'pr-176-eic' });

    assert.ok(requestedUrls.some(u => u.includes('/shell/design/contentpackage/ExampleApis?section=ARTIFACTS')));
    assert.equal(await page.locator('#result').innerText(), 'sampleApi|Edge Integration Cell - pr-176-eic');
  } finally { await page.close(); }
});

test('artifact_states_navigates_from_overview_tiles_to_artifacts_table', async () => {
  const page = await browser.newPage();
  page.setDefaultTimeout(3000);
  const requestedUrls = [];
  try {
    await page.route('https://tenant.test/**', (route) => {
      const url = route.request().url();
      requestedUrls.push(url);
      if (url.includes('/shell/monitoring/Artifacts/')) {
        route.fulfill({
          contentType: 'text/html',
          body: `
            <h2>Manage Integration Content</h2>
            <table role="grid">
              <thead><tr><th>Name</th><th>Status</th><th>Row Popin</th></tr></thead>
              <tbody>
                <tr class="sapMListTblRow"><td>filterApi</td><td>Started</td></tr>
                <tr class="sapMListTblSubRow"><td colspan="2">API</td></tr>
                <tr class="sapMListTblRow"><td>sampleApi</td><td>Started</td></tr>
                <tr class="sapMListTblSubRow"><td colspan="2">API</td></tr>
                <tr class="sapMListTblRow"><td>sampleFlow</td><td>Started</td></tr>
                <tr class="sapMListTblSubRow"><td colspan="2">Integration Flow</td></tr>
                <tr class="sapMListTblRow"><td>dataFlow</td><td>Started</td></tr>
                <tr class="sapMListTblSubRow"><td colspan="2">Integration Flow</td></tr>
              </tbody>
            </table>
          `,
        });
        return;
      }
      // Overview page renders tiles with no role="grid".
      route.fulfill({
        contentType: 'text/html',
        body: `
          <h5>Manage Integration Content</h5>
          <div class="sapMGT">All 4 Started</div>
          <div class="sapMGT">All 0 Error</div>
        `,
      });
    });

    await page.goto('https://tenant.test/shell/home');
    const states = await isPages.artifactStates(page, { artifacts, deployment: 'pr-176-eic' });

    assert.ok(requestedUrls.some(u => u.includes('/shell/monitoring/Overview/')));
    assert.ok(requestedUrls.some(u => u.includes('/shell/monitoring/Artifacts/')));
    assert.deepEqual(states, {
      filterApi: 'Started',
      sampleApi: 'Started',
      sampleFlow: 'Started',
      dataFlow: 'Started',
    });
  } finally { await page.close(); }
});

test('deploy_keystore_direct_url_across_all_runtimes_and_dismisses_notifications', async () => {
  const page = await browser.newPage();
  page.setDefaultTimeout(3000);
  const requestedUrls = [];
  try {
    await page.route('https://tenant.test/**', (route) => {
      const url = route.request().url();
      requestedUrls.push(url);
      if (url.includes('ACROSS_ALL_RUNTIMES')) {
        route.fulfill({
          contentType: 'text/html',
          body: `
            <style>
              div, button, li { min-height: 20px; padding: 4px; }
              .sapMCb { display: inline-block; width: 16px; height: 16px; border: 1px solid #333; cursor: pointer; }
              .sapMCbMarkChecked { background: blue; }
            </style>
            <div role="main">
              <div>Manage Keystore</div>
              <button id="overflow-btn" title="Additional Options">Additional Options</button>
              <button id="edit-btn" title="Edit" aria-label="Edit">Edit</button>
              <button id="close-col" title="Decline" aria-label="Decline">Decline</button>
            </div>
            <div id="notif-popover" role="dialog" aria-label="Notifications (1)" aria-modal="true">
              <button id="notif-decline" title="Decline" aria-label="Decline">Decline</button>
            </div>
            <div id="edit-keystore-dialog" class="sapMDialog" style="display: none">
              <h2>Edit Keystore</h2>
              <div class="sapMInputBase">
                <input role="combobox" aria-label="Runtimes" readonly>
                <span id="runtimes-arrow" class="sapMInputBaseIcon">v</span>
              </div>
              <button id="deploy-btn">Deploy</button>
            </div>
            <div id="sap-ui-static">
              <div id="runtimes-popover" class="sapMPopover" hidden>
                <ul role="listbox">
                  <li role="option" data-id="pr176" aria-selected="false"><span class="sapMCb" role="checkbox" aria-checked="false"></span><span>Edge Integration Cell - pr-176-eic</span></li>
                </ul>
              </div>
            </div>
            <output id="result"></output>
            <script>
              document.getElementById('notif-decline').onclick = () => {
                document.getElementById('notif-popover').style.display = 'none';
              };
              document.getElementById('edit-btn').onclick = () => {
                document.getElementById('edit-keystore-dialog').style.display = 'block';
              };
              document.getElementById('runtimes-arrow').onclick = () => {
                const pop = document.getElementById('runtimes-popover');
                pop.hidden = !pop.hidden;
              };
              document.querySelectorAll('#runtimes-popover li [role="checkbox"]').forEach(cb => {
                cb.onclick = () => {
                  const li = cb.closest('li');
                  const next = cb.getAttribute('aria-checked') !== 'true';
                  cb.setAttribute('aria-checked', String(next));
                  cb.classList.toggle('sapMCbMarkChecked', next);
                  li.setAttribute('aria-selected', String(next));
                  document.getElementById('result').textContent = li.innerText.trim();
                };
              });
              document.getElementById('deploy-btn').onclick = () => {
                document.getElementById('result').textContent += '|deployed';
                document.getElementById('edit-keystore-dialog').style.display = 'none';
              };
            </script>
          `,
        });
        return;
      }
      route.fulfill({ contentType: 'text/html', body: '<div>Integration Suite Home</div>' });
    });

    await page.goto('https://tenant.test/shell/home');
    await isPages.deployKeystore(page, { runtimes: ['pr-176-eic'] });

    assert.ok(requestedUrls.some(u => u.includes('/shell/monitoring/Keystore/') && u.includes('ACROSS_ALL_RUNTIMES')));
    assert.equal(await page.locator('#notif-popover').isVisible(), false);
    assert.equal(await page.locator('#result').innerText(), 'Edge Integration Cell - pr-176-eic|deployed');
  } finally { await page.close(); }
});

test('deploy_keystore_reopens_overflow_popover_after_notifications_closes_it', async () => {
  const page = await browser.newPage();
  page.setDefaultTimeout(3000);
  try {
    await page.setContent(`
      <style>
        div, button, li { min-height: 20px; padding: 4px; }
        .sapMCb { display: inline-block; width: 16px; height: 16px; border: 1px solid #333; cursor: pointer; }
        .sapMCbMarkChecked { background: blue; }
        #sap-ui-static { position: relative; }
      </style>
      <div role="treeitem">Monitor</div>
      <div role="treeitem" id="integrations-item">Integrations and APIs</div>
      <div>Manage Keystore</div>
      <span>Runtime:</span>
      <button id="tb-overflowButton" title="Additional Options">Additional Options</button>
      <div id="overflow-popover" class="sapMOTAPopover" role="dialog" aria-modal="true" style="display: none"></div>
      <div id="notif-popover" role="dialog" aria-label="Notifications (1)" aria-modal="true" style="display: none">
        <button id="notif-decline" title="Decline" aria-label="Decline">Decline</button>
      </div>
      <button id="edit-btn" style="display: none">Edit</button>
      <div id="edit-keystore-dialog" class="sapMDialog" style="display: none">
        <h2>Edit Keystore</h2>
        <div class="sapMInputBase">
          <input role="combobox" aria-label="Runtimes" readonly>
          <span id="runtimes-arrow" class="sapMInputBaseIcon">v</span>
        </div>
        <button id="deploy-btn">Deploy</button>
      </div>
      <div id="sap-ui-static">
        <div id="runtime-list-popover" class="sapMPopover" hidden>
          <ul role="listbox" class="sapMSelectList">
            <li class="sapMSelectListItem">All</li>
            <li class="sapMSelectListItem">Cloud Integration</li>
          </ul>
        </div>
        <div id="runtimes-popover" class="sapMPopover" hidden>
          <ul role="listbox">
            <li role="option" data-id="pr176" aria-selected="false"><span class="sapMCb" role="checkbox" aria-checked="false"></span><span>Edge Integration Cell - pr-176-eic</span></li>
          </ul>
        </div>
      </div>
      <output id="deployed">false</output>
      <script>
        let openCount = 0;
        document.getElementById('notif-decline').onclick = () => {
          document.getElementById('notif-popover').style.display = 'none';
        };
        document.getElementById('tb-overflowButton').onclick = () => {
          openCount += 1;
          const pop = document.getElementById('overflow-popover');
          pop.innerHTML = '<div id="ks--selRuntimeLocation" class="sapMSlt" role="combobox"></div>';
          pop.style.display = 'block';
          document.getElementById('ks--selRuntimeLocation').onclick = () => {
            if (openCount === 1) {
              // Simulate Notifications popover closing the overflow popover on first attempt.
              pop.innerHTML = '';
              pop.style.display = 'none';
              document.getElementById('notif-popover').style.display = 'block';
              return;
            }
            document.getElementById('runtime-list-popover').hidden = false;
          };
        };
        document.querySelectorAll('#runtime-list-popover li.sapMSelectListItem').forEach(li => {
          li.onclick = () => {
            if (li.textContent.trim() === 'All') {
              document.getElementById('edit-btn').style.display = 'block';
            }
            document.getElementById('runtime-list-popover').hidden = true;
            document.getElementById('overflow-popover').style.display = 'none';
          };
        });
        document.getElementById('edit-btn').onclick = () => {
          document.getElementById('edit-keystore-dialog').style.display = 'block';
        };
        document.getElementById('runtimes-arrow').onclick = () => {
          const pop = document.getElementById('runtimes-popover');
          pop.hidden = !pop.hidden;
        };
        document.querySelectorAll('#runtimes-popover li [role="checkbox"]').forEach(cb => {
          cb.onclick = () => {
            const li = cb.closest('li');
            cb.setAttribute('aria-checked', 'true');
            cb.classList.add('sapMCbMarkChecked');
            li.setAttribute('aria-selected', 'true');
          };
        });
        document.getElementById('deploy-btn').onclick = () => {
          document.getElementById('deployed').textContent = 'true';
          document.getElementById('edit-keystore-dialog').style.display = 'none';
        };
      </script>
    `);

    await isPages.deployKeystore(page, { runtimes: ['pr-176-eic'] });
    assert.equal(await page.locator('#deployed').innerText(), 'true');
  } finally { await page.close(); }
});

test('deploy_keystore_retries_edit_click_when_first_click_swallowed_by_notifications', async () => {
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  try {
    await page.route('https://tenant.test/**', (route) => {
      const url = route.request().url();
      if (url.includes('ACROSS_ALL_RUNTIMES')) {
        route.fulfill({
          contentType: 'text/html',
          body: `
            <style>
              div, button, li { min-height: 20px; padding: 4px; }
              .sapMCb { display: inline-block; width: 16px; height: 16px; border: 1px solid #333; cursor: pointer; }
              .sapMCbMarkChecked { background: blue; }
            </style>
            <div role="main">
              <div>Manage Keystore</div>
              <button id="edit-btn" title="Edit" aria-label="Edit">Edit</button>
            </div>
            <div id="notif-popover" role="dialog" aria-label="Notifications (1)" aria-modal="true" style="display: none">
              <button id="notif-decline" title="Decline" aria-label="Decline">Decline</button>
            </div>
            <div id="edit-keystore-dialog" class="sapMDialog" style="display: none">
              <h2>Edit Keystore</h2>
              <div class="sapMInputBase">
                <input role="combobox" aria-label="Runtimes" readonly>
                <span id="runtimes-arrow" class="sapMInputBaseIcon">v</span>
              </div>
              <button id="deploy-btn">Deploy</button>
            </div>
            <div id="sap-ui-static">
              <div id="runtimes-popover" class="sapMPopover" hidden>
                <ul role="listbox">
                  <li role="option" data-id="pr176" aria-selected="false"><span class="sapMCb" role="checkbox" aria-checked="false"></span><span>Edge Integration Cell - pr-176-eic</span></li>
                </ul>
              </div>
            </div>
            <output id="result"></output>
            <script>
              let editClicks = 0;
              document.getElementById('notif-decline').onclick = () => {
                document.getElementById('notif-popover').style.display = 'none';
              };
              document.getElementById('edit-btn').onclick = () => {
                editClicks += 1;
                if (editClicks === 1) {
                  // First click swallowed by Notifications popover auto-close without opening Edit Keystore.
                  document.getElementById('notif-popover').style.display = 'block';
                  return;
                }
                document.getElementById('edit-keystore-dialog').style.display = 'block';
              };
              document.getElementById('runtimes-arrow').onclick = () => {
                const pop = document.getElementById('runtimes-popover');
                pop.hidden = !pop.hidden;
              };
              document.querySelectorAll('#runtimes-popover li [role="checkbox"]').forEach(cb => {
                cb.onclick = () => {
                  const li = cb.closest('li');
                  cb.setAttribute('aria-checked', 'true');
                  cb.classList.add('sapMCbMarkChecked');
                  li.setAttribute('aria-selected', 'true');
                  document.getElementById('result').textContent = li.innerText.trim();
                };
              });
              document.getElementById('deploy-btn').onclick = () => {
                document.getElementById('result').textContent += '|deployed';
                document.getElementById('edit-keystore-dialog').style.display = 'none';
              };
            </script>
          `,
        });
        return;
      }
      route.fulfill({ contentType: 'text/html', body: '<div>Integration Suite Home</div>' });
    });

    await page.goto('https://tenant.test/shell/home');
    await isPages.deployKeystore(page, { runtimes: ['pr-176-eic'] });
    assert.equal(await page.locator('#result').innerText(), 'Edge Integration Cell - pr-176-eic|deployed');
  } finally { await page.close(); }
});

test('runtime_ready_returns_false_when_default_virtual_host_unavailable', async () => {
  const page = await browser.newPage();
  page.setDefaultTimeout(3000);
  const requestedUrls = [];
  try {
    await page.route('https://tenant.test/**', (route) => {
      const url = route.request().url();
      requestedUrls.push(url);
      if (url.includes('/shell/admincockpit/rhsno')) {
        route.fulfill({
          contentType: 'text/html',
          body: `
            <div role="main">
              <h2>Operate Edge Integration Cell</h2>
              <button id="refresh-btn">Refresh</button>
              <button id="refresh-busy-btn" style="display: none">Refresh Busy</button>
              <section>
                <h3>Status Information</h3>
                <div><span>Edge Integration Cell Version</span><span>8.49.19</span></div>
                <div>
                  <span>Default Virtual Host Status</span>
                  <span class="sapUiInvisibleText">Invalid entry</span>
                  <span>Unavailable</span>
                </div>
                <div><span>API Virtual Host Status</span><span>Not Configured</span></div>
              </section>
              <section>
                <h3>Components</h3>
                <div><span>Message Service</span><span>OK</span></div>
                <div><span>Policy Engine</span><span>OK</span></div>
                <div><span>Worker</span><span>OK</span></div>
              </section>
            </div>
            <script>
              document.getElementById('refresh-btn').onclick = () => {
                document.getElementById('refresh-busy-btn').style.display = 'inline-block';
                setTimeout(() => { document.getElementById('refresh-busy-btn').style.display = 'none'; }, 30);
              };
            </script>
          `,
        });
        return;
      }
      route.fulfill({ contentType: 'text/html', body: '<div>Integration Suite Home</div>' });
    });

    await page.goto('https://tenant.test/shell/home');
    const ready = await isPages.runtimeReady(page, { deployment: 'rh-sno' });
    assert.equal(ready, false);
    assert.ok(requestedUrls.some((u) => u.includes('/shell/admincockpit/rhsno')));
    assert.equal(requestedUrls.some((u) => u.includes('/StatusInfo/')), false);
  } finally { await page.close(); }
});

test('runtime_ready_returns_false_when_connectivity_host_or_ip_is_na', async () => {
  const page = await browser.newPage();
  page.setDefaultTimeout(3000);
  try {
    await page.route('https://tenant.test/**', (route) => {
      const url = route.request().url();
      if (url.includes('/shell/admincockpit/StatusInfo/pr176eic')) {
        route.fulfill({
          contentType: 'text/html',
          body: `
            <div role="main">
              <h3>Connectivity</h3>
              <div><span>Default Virtual Host Status</span><span>Available</span></div>
              <div><span>Default Virtual Host</span><span>N/A</span></div>
              <div><span>External IP</span><span>N/A</span></div>
            </div>
          `,
        });
        return;
      }
      if (url.includes('/shell/admincockpit/pr176eic')) {
        route.fulfill({
          contentType: 'text/html',
          body: `
            <div role="main">
              <button id="refresh-btn">Refresh</button>
              <button id="refresh-busy-btn" style="display: none">Refresh Busy</button>
              <div><span>Default Virtual Host Status</span><span>Available</span></div>
            </div>
          `,
        });
        return;
      }
      route.fulfill({ contentType: 'text/html', body: '<div>Integration Suite Home</div>' });
    });

    await page.goto('https://tenant.test/shell/home');
    const ready = await isPages.runtimeReady(page, { deployment: 'pr-176-eic' });
    assert.equal(ready, false);
  } finally { await page.close(); }
});

test('runtime_ready_returns_true_when_connectivity_vhost_and_ip_are_available', async () => {
  const page = await browser.newPage();
  page.setDefaultTimeout(3000);
  const requestedUrls = [];
  try {
    await page.route('https://tenant.test/**', (route) => {
      const url = route.request().url();
      requestedUrls.push(url);
      if (url.includes('/shell/admincockpit/StatusInfo/pr176eic')) {
        route.fulfill({
          contentType: 'text/html',
          body: `
            <div role="main">
              <h3>Connectivity</h3>
              <div>
                <span>Default Virtual Host Status</span>
                <span class="sapUiInvisibleText">Entry successfully validated</span>
                <span>Available</span>
              </div>
              <div><span>Default Virtual Host</span><span>eic.apps.cluster.example.com</span></div>
              <div><span>External IP</span><span>10.60.0.123</span></div>
              <div><span>Runtime Location Id</span><span>pr176eic</span></div>
            </div>
          `,
        });
        return;
      }
      if (url.includes('/shell/admincockpit/pr176eic')) {
        route.fulfill({
          contentType: 'text/html',
          body: `
            <div role="main">
              <button id="refresh-btn">Refresh</button>
              <button id="refresh-busy-btn" style="display: none">Refresh Busy</button>
              <div><span>Default Virtual Host Status</span><span>Available</span></div>
            </div>
          `,
        });
        return;
      }
      route.fulfill({ contentType: 'text/html', body: '<div>Integration Suite Home</div>' });
    });

    await page.goto('https://tenant.test/shell/home');
    const ready = await isPages.runtimeReady(page, { deployment: 'pr-176-eic' });
    assert.equal(ready, true);
    assert.ok(requestedUrls.some((u) => u.endsWith('/shell/admincockpit/pr176eic')));
    assert.ok(requestedUrls.some((u) => u.endsWith('/shell/admincockpit/StatusInfo/pr176eic')));
  } finally { await page.close(); }
});

test('artifact_states_dismisses_late_news_dialog_and_reads_table', async () => {
  const page = await browser.newPage();
  page.setDefaultTimeout(4000);
  try {
    await page.route('https://tenant.test/**', (route) => {
      const url = route.request().url();
      if (url.includes('/shell/monitoring/Artifacts/')) {
        route.fulfill({
          contentType: 'text/html',
          body: `
            <h2>Manage Integration Content</h2>
            <div id="news-modal" role="dialog" class="sapMDialog" aria-modal="true" style="display: none">
              <h2>News and Announcements</h2>
              <button id="__dialog0-closeBtn">Close</button>
            </div>
            <table role="grid">
              <thead><tr><th></th><th>Name</th><th>Status</th><th></th></tr></thead>
              <tbody>
                <tr class="sapMListTblRow"><td></td><td>dataFlow</td><td>Started</td><td></td></tr>
                <tr class="sapMListTblSubRow"><td colspan="4">Integration Flow</td></tr>
                <tr class="sapMListTblRow"><td></td><td>sampleFlow</td><td>Started</td><td></td></tr>
                <tr class="sapMListTblSubRow"><td colspan="4">Integration Flow</td></tr>
                <tr class="sapMListTblRow"><td></td><td>sampleApi</td><td>Starting</td><td></td></tr>
                <tr class="sapMListTblSubRow"><td colspan="4">API</td></tr>
                <tr class="sapMListTblRow"><td></td><td>filterApi</td><td>Error</td><td></td></tr>
                <tr class="sapMListTblSubRow"><td colspan="4">API</td></tr>
              </tbody>
            </table>
            <script>
              document.getElementById('__dialog0-closeBtn').onclick = () => {
                document.getElementById('news-modal').style.display = 'none';
              };
              setTimeout(() => {
                document.getElementById('news-modal').style.display = 'block';
              }, 100);
            </script>
          `,
        });
        return;
      }
      route.fulfill({
        contentType: 'text/html',
        body: '<div class="sapMGT">All 4 Started</div>',
      });
    });

    await page.goto('https://tenant.test/shell/home');
    const states = await isPages.artifactStates(page, { artifacts, deployment: 'pr-176-eic' });
    assert.deepEqual(states, {
      dataFlow: 'Started',
      sampleFlow: 'Started',
      sampleApi: 'Starting',
      filterApi: 'Error',
    });
  } finally { await page.close(); }
});

test('deploy_keystore_handles_dom_mutating_red_removals_and_multi_cell_targets', async () => {
  const page = await browser.newPage();
  page.setDefaultTimeout(3000);
  const logs = [];
  try {
    await page.setContent(`
      <style>
        div, button, li { min-height: 20px; padding: 4px; }
        .sapMDialog { position: fixed; left: 0; right: 0; top: 0; height: 220px; background: white; z-index: 150; }
        .sapMPopover { position: fixed; left: 0; right: 0; top: 120px; bottom: 0; background: white; z-index: 200; }
        .sapMCb { display: inline-block; width: 16px; height: 16px; border: 1px solid #333; cursor: pointer; }
        .sapMCbMarkChecked { background: blue; }
        .red-text { color: rgb(180, 30, 30); }
        #deploy-btn { position: fixed; left: 20px; top: 160px; z-index: 160; }
      </style>
      <div role="treeitem">Monitor</div>
      <div role="treeitem">Integrations and APIs</div>
      <div>Keystore 25 Entries</div>
      <span id="keystore--selRuntimeLocation-labelText">All</span>
      <button id="edit-btn">Edit</button>
      <div id="edit-keystore-dialog" class="sapMDialog" style="display: none">
        <h2>Edit Keystore</h2>
        <input role="textbox" aria-label="Name" value="system" readonly>
        <div class="sapMInputBase">
          <input role="combobox" aria-label="Runtimes" readonly>
          <span id="runtimes-arrow" class="sapMInputBaseIcon">v</span>
        </div>
        <button id="deploy-btn">Deploy</button>
      </div>
      <div id="sap-ui-static">
        <div id="runtimes-popover" class="sapMPopover" hidden>
          <ul role="listbox">
            <li role="option" data-id="ci" aria-selected="true"><span class="sapMCb sapMCbMarkChecked" role="checkbox" aria-checked="true"></span><span>Cloud Integration</span></li>
            <li role="option" data-id="pr178-1" aria-selected="false"><span class="sapMCb" role="checkbox" aria-checked="false"></span><span>Edge Integration Cell - pr-178-eic-1</span></li>
            <li role="option" data-id="pr178-2" aria-selected="false"><span class="sapMCb" role="checkbox" aria-checked="false"></span><span>Edge Integration Cell - pr-178-eic-2</span></li>
            <li role="option" data-id="pr178-3" aria-selected="false"><span class="sapMCb" role="checkbox" aria-checked="false"></span><span>Edge Integration Cell - pr-178-eic-3</span></li>
            <li role="option" data-id="red-1" aria-selected="true"><span class="sapMCb sapMCbMarkChecked" role="checkbox" aria-checked="true"></span><span class="red-text">Edge Integration Cell - pr-177-eic</span></li>
            <li role="option" data-id="red-2" aria-selected="true"><span class="sapMCb sapMCbMarkChecked" role="checkbox" aria-checked="true"></span><span class="red-text">Edge Integration Cell - pr-177-eic</span></li>
          </ul>
        </div>
      </div>
      <div id="removal-confirm-dialog" class="sapMDialog" style="display: none; z-index: 250;">
        <h2>Confirmation</h2>
        <label><input type="checkbox" id="confirm-removal-cb">Confirm the removal of the existing keystore</label>
        <button id="confirm-removal-btn" disabled>Confirm</button>
      </div>
      <output id="confirmed">false</output>
      <script>
        let removedAny = false;
        document.getElementById('edit-btn').onclick = () => {
          document.getElementById('edit-keystore-dialog').style.display = 'block';
        };
        document.getElementById('runtimes-arrow').onclick = () => {
          const pop = document.getElementById('runtimes-popover');
          pop.hidden = !pop.hidden;
        };
        document.querySelectorAll('#runtimes-popover li [role="checkbox"]').forEach(cb => {
          cb.onclick = () => {
            const li = cb.closest('li');
            const isRed = li.dataset.id.startsWith('red-');
            const next = cb.getAttribute('aria-checked') !== 'true';
            if (isRed && !next) {
              removedAny = true;
              // Simulate UI5 deleting the row from the DOM and shifting later indexes.
              li.remove();
              return;
            }
            cb.setAttribute('aria-checked', String(next));
            cb.classList.toggle('sapMCbMarkChecked', next);
            li.setAttribute('aria-selected', String(next));
          };
        });
        document.getElementById('confirm-removal-cb').onchange = (e) => {
          document.getElementById('confirm-removal-btn').disabled = !e.target.checked;
        };
        document.getElementById('confirm-removal-btn').onclick = () => {
          document.getElementById('confirmed').textContent = 'true';
          document.getElementById('removal-confirm-dialog').style.display = 'none';
          setTimeout(() => {
            document.getElementById('edit-keystore-dialog').style.display = 'none';
          }, 80);
        };
        document.getElementById('deploy-btn').onclick = () => {
          if (!document.getElementById('runtimes-popover').hidden) {
            throw new Error('Popover must be closed before clicking Deploy');
          }
          if (removedAny) {
            setTimeout(() => {
              document.getElementById('removal-confirm-dialog').style.display = 'block';
            }, 80);
          } else {
            document.getElementById('edit-keystore-dialog').style.display = 'none';
          }
        };
      </script>
    `);

    await isPages.deployKeystore(page, {
      runtimes: ['pr-178-eic-1', 'pr-178-eic-2', 'pr-178-eic-3'],
      log: (msg) => logs.push(msg),
    });

    const state = await page.locator('#runtimes-popover li').evaluateAll((els) =>
      Object.fromEntries(els.map((el) => [el.dataset.id, el.getAttribute('aria-selected')])),
    );
    assert.deepEqual(state, {
      ci: 'true',
      'pr178-1': 'true',
      'pr178-2': 'true',
      'pr178-3': 'true',
    });
    assert.equal(await page.locator('#confirmed').innerText(), 'true');
    assert.equal(await page.locator('#edit-keystore-dialog').isVisible(), false);
    assert.ok(logs.some((line) => line.includes('deselected 2 deleted runtime(s)') && line.includes('3/3')));
  } finally { await page.close(); }
});

test('deploy_keystore_fails_when_edit_dialog_stays_open_after_deploy', async () => {
  const page = await browser.newPage();
  page.setDefaultTimeout(3000);
  try {
    await page.setContent(`
      <style>
        div, button, li { min-height: 20px; padding: 4px; }
        .sapMDialog { position: fixed; left: 0; right: 0; top: 0; height: 200px; background: white; z-index: 150; }
        .sapMPopover { position: fixed; left: 0; right: 0; top: 120px; bottom: 0; background: white; z-index: 200; }
        .sapMCb { display: inline-block; width: 16px; height: 16px; border: 1px solid #333; }
        #deploy-btn { position: fixed; left: 20px; top: 150px; z-index: 160; }
      </style>
      <div role="treeitem">Monitor</div>
      <div role="treeitem">Integrations and APIs</div>
      <div>Keystore 25 Entries</div>
      <span id="keystore--selRuntimeLocation-labelText">All</span>
      <button id="edit-btn">Edit</button>
      <div id="edit-keystore-dialog" class="sapMDialog" style="display: none">
        <h2>Edit Keystore</h2>
        <div class="sapMInputBase">
          <input role="combobox" aria-label="Runtimes" readonly>
          <span id="runtimes-arrow" class="sapMInputBaseIcon">v</span>
        </div>
        <button id="deploy-btn">Deploy</button>
      </div>
      <div id="sap-ui-static">
        <div id="runtimes-popover" class="sapMPopover" hidden>
          <ul role="listbox">
            <li role="option" aria-selected="false"><span class="sapMCb" role="checkbox" aria-checked="false"></span><span>Edge Integration Cell - pr-178-eic-1</span></li>
          </ul>
        </div>
      </div>
      <script>
        document.getElementById('edit-btn').onclick = () => {
          document.getElementById('edit-keystore-dialog').style.display = 'block';
        };
        document.getElementById('runtimes-arrow').onclick = () => {
          const pop = document.getElementById('runtimes-popover');
          pop.hidden = !pop.hidden;
        };
        document.querySelectorAll('#runtimes-popover li [role="checkbox"]').forEach(cb => {
          cb.onclick = () => {
            cb.setAttribute('aria-checked', 'true');
            cb.closest('li').setAttribute('aria-selected', 'true');
          };
        });
        // Intentionally leave #edit-keystore-dialog open to simulate a rejected/stalled Deploy.
      </script>
    `);

    await assert.rejects(
      isPages.deployKeystore(page, { runtimes: ['pr-178-eic-1'] }),
      /Edit Keystore dialog did not close after Deploy/,
    );
  } finally { await page.close(); }
});

test('deploy_keystore_captures_runtime_location_ids_and_reuses_them', async () => {
  const page = await browser.newPage();
  page.setDefaultTimeout(3000);
  const requestedUrls = [];
  const logs = [];
  try {
    await page.route('https://tenant.test/**', (route) => {
      const url = route.request().url();
      requestedUrls.push(url);
      if (url.includes('/shell/monitoring/Keystore/')) {
        route.fulfill({
          contentType: 'text/html',
          body: `
            <style>
              div, button, li { min-height: 20px; padding: 4px; }
              #edit-keystore-dialog { position: fixed; left: 0; right: 0; top: 0; height: 180px; background: white; z-index: 150; }
              .sapMPopover { position: fixed; left: 0; right: 0; top: 120px; bottom: 0; background: white; z-index: 200; }
              .sapMCb { display: inline-block; width: 16px; height: 16px; border: 1px solid #333; }
              .sapMCbMarkChecked { background: blue; }
              #deploy-btn { position: fixed; left: 20px; top: 150px; z-index: 160; }
            </style>
            <button id="edit-btn">Edit</button>
            <div id="edit-keystore-dialog" class="sapMDialog" style="display: none">
              <h2>Edit Keystore</h2>
              <div class="sapMInputBase">
                <input role="combobox" aria-label="Runtimes" readonly>
                <span id="runtimes-arrow" class="sapMInputBaseIcon">v</span>
              </div>
              <button id="deploy-btn">Deploy</button>
            </div>
            <div id="sap-ui-static">
              <div id="runtimes-popover" class="sapMPopover" hidden>
                <ul role="listbox">
                  <li role="option" data-id="pr178-1" aria-selected="false" aria-describedby="desc-pr178-1">
                    <span class="sapMCb" role="checkbox" aria-checked="false"></span>
                    <span class="sapMSLITitleOnly">Edge Integration Cell - pr-178-eic-1</span>
                  </li>
                  <li role="option" data-id="pr167" aria-selected="true" aria-describedby="desc-pr167">
                    <span class="sapMCb sapMCbMarkChecked" role="checkbox" aria-checked="true"></span>
                    <span class="sapMSLITitleOnly">Edge Integration Cell - pr-167-eic2</span>
                  </li>
                </ul>
                <span id="desc-pr178-1" hidden>pr178eic6 / State: Active</span>
                <span id="desc-pr167" hidden>pr167eic2 / State: Deactivated</span>
              </div>
            </div>
            <script>
              document.getElementById('edit-btn').onclick = () => {
                document.getElementById('edit-keystore-dialog').style.display = 'block';
              };
              document.getElementById('runtimes-arrow').onclick = () => {
                const pop = document.getElementById('runtimes-popover');
                pop.hidden = !pop.hidden;
              };
              document.querySelectorAll('#runtimes-popover li [role="checkbox"]').forEach(cb => {
                cb.onclick = () => {
                  const li = cb.closest('li');
                  const next = cb.getAttribute('aria-checked') !== 'true';
                  cb.setAttribute('aria-checked', String(next));
                  cb.classList.toggle('sapMCbMarkChecked', next);
                  li.setAttribute('aria-selected', String(next));
                };
              });
              document.getElementById('deploy-btn').onclick = () => {
                document.getElementById('edit-keystore-dialog').style.display = 'none';
              };
            </script>
          `,
        });
        return;
      }
      if (url.includes('/shell/admincockpit/StatusInfo/pr178eic6')) {
        route.fulfill({
          contentType: 'text/html',
          body: `
            <div role="main">
              <div><span>Default Virtual Host Status</span><span>Available</span></div>
              <div><span>Default Virtual Host</span><span>eic-1.apps.cluster.example.com</span></div>
              <div><span>External IP</span><span>10.60.0.123</span></div>
            </div>
          `,
        });
        return;
      }
      if (url.includes('/shell/admincockpit/pr178eic6')) {
        route.fulfill({
          contentType: 'text/html',
          body: `
            <div role="main">
              <button id="refresh-btn">Refresh</button>
              <div><span>Default Virtual Host Status</span><span>Available</span></div>
            </div>
          `,
        });
        return;
      }
      if (url.includes('/shell/monitoring/Artifacts/')) {
        route.fulfill({
          contentType: 'text/html',
          body: '<table role="grid"><tbody><tr class="sapMListTblRow"><td>ipfilterAPI</td><td>Started</td></tr></tbody></table>',
        });
        return;
      }
      route.fulfill({ contentType: 'text/html', body: '<div>Home</div>' });
    });

    await page.goto('https://tenant.test/shell/home');
    await isPages.deployKeystore(page, { runtimes: ['pr-178-eic-1'], log: (m) => logs.push(m) });
    assert.ok(logs.some((m) => m.includes('deselected 1 deleted runtime(s)')));
    assert.ok(logs.some((m) => m.includes('Resolved runtime location ID for pr-178-eic-1: pr178eic6')));

    const ready = await isPages.runtimeReady(page, { deployment: 'pr-178-eic-1', log: (m) => logs.push(m) });
    assert.equal(ready, true);

    const states = await isPages.artifactStates(page, {
      deployment: 'pr-178-eic-1',
      artifacts: [{ pkg: 'ExampleApis', artifact: 'ipfilterAPI' }],
    });
    assert.deepEqual(states, { ipfilterAPI: 'Started' });
    assert.ok(requestedUrls.some((u) => u.endsWith('/shell/admincockpit/pr178eic6')));
    assert.ok(requestedUrls.some((u) => u.endsWith('/shell/admincockpit/StatusInfo/pr178eic6')));
    assert.ok(requestedUrls.some((u) => u.includes('/shell/monitoring/Artifacts/') && u.includes('pr178eic6')));
    assert.equal(requestedUrls.some((u) => u.includes('pr178eic1')), false);
  } finally { await page.close(); }
});

test('runtime_ready_resolves_recreated_location_id_via_operate_combobox', async () => {
  const page = await browser.newPage();
  page.setDefaultTimeout(3000);
  const requestedUrls = [];
  const logs = [];
  try {
    await page.route('https://tenant.test/**', (route) => {
      const url = route.request().url();
      requestedUrls.push(url);
      if (url.includes('/shell/admincockpit/pr178eic1')) {
        route.fulfill({
          contentType: 'text/html',
          body: `
            <div role="main">
              <div class="sapMInputBase">
                <input role="combobox" aria-label="Edge Integration Cell" value="old-runtime" readonly>
                <span id="eic-arrow" class="sapMInputBaseIcon">v</span>
              </div>
              <div>Service unavailable</div>
            </div>
            <div id="sap-ui-static">
              <div id="eic-popover" class="sapMPopover" hidden>
                <ul role="listbox">
                  <li role="option">pr-178-eic-1</li>
                </ul>
              </div>
            </div>
            <script>
              document.getElementById('eic-arrow').onclick = () => {
                document.getElementById('eic-popover').hidden = false;
              };
              document.querySelector('#eic-popover li').onclick = () => {
                window.location.href = '/shell/admincockpit/pr178eic6';
              };
            </script>
          `,
        });
        return;
      }
      if (url.includes('/shell/admincockpit/StatusInfo/pr178eic6')) {
        route.fulfill({
          contentType: 'text/html',
          body: `
            <div role="main">
              <div><span>Default Virtual Host Status</span><span>Available</span></div>
              <div><span>Default Virtual Host</span><span>eic-1.apps.cluster.example.com</span></div>
              <div><span>External IP</span><span>10.60.0.123</span></div>
            </div>
          `,
        });
        return;
      }
      if (url.includes('/shell/admincockpit/pr178eic6')) {
        route.fulfill({
          contentType: 'text/html',
          body: `
            <div role="main">
              <button id="refresh-btn">Refresh</button>
              <div><span>Default Virtual Host Status</span><span>Available</span></div>
            </div>
          `,
        });
        return;
      }
      if (url.includes('/shell/monitoring/Artifacts/')) {
        route.fulfill({
          contentType: 'text/html',
          body: '<table role="grid"><tbody><tr class="sapMListTblRow"><td>ipfilterAPI</td><td>Started</td></tr></tbody></table>',
        });
        return;
      }
      route.fulfill({ contentType: 'text/html', body: '<div>Home</div>' });
    });

    await page.goto('https://tenant.test/shell/home');
    const ready = await isPages.runtimeReady(page, { deployment: 'pr-178-eic-1', log: (m) => logs.push(m) });
    assert.equal(ready, true);
    assert.ok(logs.some((m) => m.includes('Resolved runtime location ID for pr-178-eic-1 via Operate: pr178eic6')));

    const states = await isPages.artifactStates(page, {
      deployment: 'pr-178-eic-1',
      artifacts: [{ pkg: 'ExampleApis', artifact: 'ipfilterAPI' }],
    });
    assert.deepEqual(states, { ipfilterAPI: 'Started' });
    assert.ok(requestedUrls.some((u) => u.includes('/shell/monitoring/Artifacts/') && u.includes('pr178eic6')));
  } finally { await page.close(); }
});

test('deploy_keystore_fails_fast_when_edit_dialog_does_not_open', async () => {
  const page = await browser.newPage();
  page.setDefaultTimeout(3000);
  try {
    await page.setContent(`
      <div role="treeitem">Monitor</div>
      <div role="treeitem">Integrations and APIs</div>
      <div>Keystore 25 Entries</div>
      <span id="keystore--selRuntimeLocation-labelText">All</span>
      <button id="edit-btn">Edit</button>
    `);

    await assert.rejects(
      isPages.deployKeystore(page, { runtimes: ['pr-178-eic-1'] }),
      /Could not open Edit Keystore dialog/,
    );
  } finally { await page.close(); }
});
