// SPDX-FileCopyrightText: 2026 SAP edge team
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { chromium } from 'playwright';
import { isPages } from './is-pages.mjs';

let browser;
before(async () => {
  browser = await chromium.launch({ headless: true, channel: process.env.SAP_BROWSER_TEST_CHANNEL || undefined });
});
after(async () => { await browser?.close(); });

async function diagnosticPage(t, { selected = 'pr-1-eic', next = 'Running', stopped = 'Completed', direct = false, alert = false, diagnosticsPath = '/shell/admincockpit/Diagnostics/pr1eic' } = {}) {
  const page = await browser.newPage();
  t.after(() => page.close());
  page.setDefaultTimeout(2500);
  const combo = `<input role="combobox" aria-label="Edge Integration Cell:" value="${selected}">`;
  await page.route('https://example.com/**', route => {
    const diagnostic = route.request().url().includes('/Diagnostics/');
    return route.fulfill({ contentType: 'text/html', body: combo + (diagnostic ? `
      <button onclick="createMenu.hidden=false">Create Diagnostic Task</button>
      <div role="menu" id="createMenu" hidden><button onclick="createMenu.hidden=true;creation.showModal()">Message Processing Log (MPL)</button></div>
      <dialog id="creation">
        <h1>Create Message Processing Log Diagnostic Task</h1>
        <label>Name:<input id="taskName" value="Message Processing Log Diagnostic Task"></label>
        <ul>
          <li><input type="checkbox" checked><span>Create and collect Message Processing Log</span></li>
          <li><input type="checkbox"><span>Access Message Processing Log</span></li>
          <li><input type="checkbox"><span>Database Logging</span></li>
        </ul>
        <button onclick="start()">Create and Run</button>
      </dialog>
      <button onclick="refresh()">Refresh</button>
      <table aria-label="Diagnostic Tasks"><tbody>
        <tr><td>Message Processing Log (MPL)</td><td>other</td><td>Running</td><td><button onclick="wrong=true">Stop</button></td></tr>
        <tr id="task" hidden>
          <td>Message Processing Log (MPL)</td><td id="taskId"></td><td id="state">Pending</td>
          <td>${direct ? '<button onclick="stopDialog.showModal()">Stop</button>' : '<button onclick="actions.hidden=false">Actions</button>'}</td>
        </tr>
      </tbody></table>
      <div role="menu" id="actions" hidden><span role="menuitem" onclick="actions.hidden=true;stopDialog.showModal()">Stop</span></div>
      <dialog id="stopDialog">Stop task?<button onclick="endTask()">Yes</button></dialog>
      <script>
        var wrong = false, started = 0, stops = 0, polls = 0;
        function start() {
          if (document.querySelectorAll('input:checked').length !== 3) return;
          started++;
          taskId.textContent = taskName.value;
          creation.close();
          task.hidden = false;
        }
        function refresh() {
          polls++;
          if (polls === 1 && ${alert}) {
            setTimeout(() => {
              const toast = document.createElement('div');
              toast.setAttribute('role', 'alert');
              toast.textContent = 'Diagnostic error';
              document.body.append(toast);
              setTimeout(() => toast.remove(), 600);
            }, 250);
          }
          state.textContent = stops ? '${stopped}' : polls === 1 ? 'Running' : '${next}';
        }
        function endTask() {
          stops++;
          stopDialog.close();
          state.textContent = 'Stopping';
        }
      </script>
    ` : `<a href="${diagnosticsPath}">Diagnostics</a>`) });
  });
  await page.goto('https://example.com/elm');
  return page;
}

const run = page => isPages.runMplDiagnostic(page, {
  deployment: 'pr-1-eic', diagnosticSeconds: 0.3, pollMs: 10, transitionMs: 3000, log() {},
});

for (const direct of [true, false]) {
  test(`MPL monitors its own task and confirms ${direct ? 'Stop' : 'Actions > Stop'}`, async t => {
    const page = await diagnosticPage(t, { direct });
    await run(page);
    const result = await page.evaluate(() => ({ wrong, started, stops, polls, name: taskId.textContent }));
    assert.equal(result.wrong, false);
    assert.equal(result.started, 1);
    assert.equal(result.stops, 1);
    assert.ok(result.polls >= 3);
    assert.match(result.name, /^mpl-/);
  });
}

test('MPL rejects a different selected EIC before creating any task', async t => {
  const page = await diagnosticPage(t, { selected: 'pr-2-eic' });
  await assert.rejects(run(page), /Unexpected Edge Integration Cell/);
  assert.ok(!page.url().includes('/Diagnostics/'));
});

for (const next of ['Failed', 'Completed', 'Unknown']) {
  test(`MPL rejects ${next} during monitoring`, async t => {
    const page = await diagnosticPage(t, { next });
    await assert.rejects(run(page), /failed|stopped early/);
    assert.equal(await page.evaluate(() => stops), 0);
  });
}

test('MPL rejects completion with errors after Stop', async t => {
  const page = await diagnosticPage(t, { stopped: 'Completed with Errors' });
  await assert.rejects(run(page), /failed/);
  assert.equal(await page.evaluate(() => stops), 1);
});

test('a transient SAP alert between refreshes fails validation and stops the running task', async t => {
  const page = await diagnosticPage(t, { alert: true });
  await assert.rejects(isPages.runMplDiagnostic(page, {
    deployment: 'pr-1-eic', diagnosticSeconds: 2, pollMs: 1200, transitionMs: 5000, log() {},
  }), /SAP reported a diagnostic error/);
  assert.equal(await page.evaluate(() => stops), 1);
});

test('MPL accepts trailing comma in Diagnostics URL', async t => {
  const page = await diagnosticPage(t, { direct: true, diagnosticsPath: '/shell/admincockpit/Diagnostics/pr1eic,' });
  await run(page);
  const result = await page.evaluate(() => ({ started, stops }));
  assert.equal(result.started, 1);
  assert.equal(result.stops, 1);
});

test('MPL handles live UI5 NavContainer duplicates, nested menus, and Item Selection checkboxes', async t => {
  const page = await browser.newPage();
  t.after(() => page.close());
  page.setDefaultTimeout(3000);
  await page.route('https://example.com/**', route => {
    const isDiag = route.request().url().includes('/Diagnostics/');
    return route.fulfill({
      contentType: 'text/html',
      body: isDiag ? `
        <div id="operate-stale">
          <input role="combobox" aria-label="Edge Integration Cell:" value="stale-cell">
          <button>Refresh</button>
        </div>
        <div id="diag-active">
          <input role="combobox" aria-label="Edge Integration Cell:" value="pr-1-eic">
          <button onclick="document.getElementById('createPopover').hidden=false">Create Diagnostic Task \ue1ef</button>
          <div id="createPopover" class="sapMPopover" role="dialog" hidden>
            <div role="menu">
              <div role="menuitem" onclick="document.getElementById('createPopover').hidden=true;document.getElementById('creation').showModal()">Message Processing Log (MPL)</div>
              <div role="menuitem">Thread Dump</div>
            </div>
          </div>
          <dialog id="creation">
            <h1>Create Message Processing Log Diagnostic Task</h1>
            <label>Name<input id="taskName" value="Message Processing Log Diagnostic Task"></label>
            <ul role="list" aria-label="Scope">
              <li role="listitem"><input type="checkbox" aria-label="Item Selection"><span>Create and collect Message Processing Log</span></li>
              <li role="listitem"><input type="checkbox" aria-label="Item Selection"><span>Access Message Processing Log</span></li>
              <li role="listitem"><input type="checkbox" aria-label="Item Selection"><span>Database Logging</span></li>
            </ul>
            <button onclick="start()">Create and Run</button>
          </dialog>
          <button onclick="refresh()">Refresh</button>
          <table role="grid"><tbody>
            <tr id="task" hidden>
              <td>Message Processing Log (MPL)</td><td id="taskId"></td><td id="state">Pending</td>
              <td><button onclick="document.getElementById('actionsPopover').hidden=false">Actions</button></td>
            </tr>
          </tbody></table>
          <div id="actionsPopover" class="sapMPopover" hidden>
            <div role="menu">
              <div role="menuitem" onclick="document.getElementById('actionsPopover').hidden=true;document.getElementById('stopDialog').showModal()">Stop</div>
            </div>
          </div>
          <dialog id="stopDialog">Stop task?<button onclick="endTask()">Yes</button></dialog>
        </div>
        <script>
          var started = 0, stops = 0, polls = 0, checkedCount = 0;
          function start() {
            checkedCount = document.querySelectorAll('#creation input[type="checkbox"]:checked').length;
            if (checkedCount !== 3) return;
            started++;
            taskId.textContent = taskName.value;
            creation.close();
            task.hidden = false;
          }
          function refresh() {
            polls++;
            state.textContent = stops ? 'Completed' : 'Running';
          }
          function endTask() {
            stops++;
            stopDialog.close();
            state.textContent = 'Stopping';
          }
        </script>
      ` : `
        <input role="combobox" aria-label="Edge Integration Cell:" value="pr-1-eic">
        <a href="/shell/admincockpit/Diagnostics/pr1eic,">Diagnostics</a>
      `,
    });
  });
  await page.goto('https://example.com/elm');
  await run(page);
  const result = await page.evaluate(() => ({ started, stops, checkedCount }));
  assert.deepEqual(result, { started: 1, stops: 1, checkedCount: 3 });
});
