// SPDX-FileCopyrightText: 2026 SAP edge team
// SPDX-License-Identifier: Apache-2.0

import { randomUUID } from 'node:crypto';
import { errors } from 'playwright';
import { SetupError } from './inputs.mjs';
import { setBoxState } from './registration.mjs';

const scopes = [
  'Create and collect Message Processing Log',
  'Access Message Processing Log',
  'Database Logging',
];
const taskType = 'Message Processing Log (MPL)';
const stopLabel = /^Stop(?: (?:Diagnostic )?Task)?$/i;
const running = /^(Running|In Progress|Started|Active|Processing)$/i;
const failed = /\b(error[s]?|fail(?:ed|ure)?|aborted|cancelled|canceled|terminated)\b/i;
const dialogs = 'dialog, [role="dialog"], [role="alertdialog"], .sapMDialog';
const menu = '[role="menu"], [role="menuitem"], .sapMPopover, .sapUiMnu';

async function checkCell(page, deployment) {
  const combo = page.getByRole('combobox', { name: /^Edge Integration Cell[\s:*]*$/i }).filter({ visible: true }).last();
  await combo.waitFor({ state: 'visible' });
  const deadline = Date.now() + 1200;
  let selected = '';
  while (true) {
    selected = (await combo.evaluate(el => el.value || el.querySelector('input')?.value || el.innerText)).trim();
    if (selected === deployment) return;
    if (Date.now() >= deadline) break;
    await page.waitForTimeout(100);
  }
  throw new SetupError('Unexpected Edge Integration Cell in Operate or Diagnostics.');
}

async function createTask(page, name) {
  await page.getByRole('button', { name: /^Create Diagnostic Task/i }).filter({ visible: true }).first().click();
  await page.getByRole('menuitem', { name: /^Message Processing Log(?:\s*\(MPL\))?$/i })
    .or(page.locator(menu).getByText(/^Message Processing Log(?:\s*\(MPL\))?$/i))
    .filter({ visible: true })
    .first()
    .click();
  const dialog = page.locator(dialogs)
    .filter({ hasText: 'Create Message Processing Log Diagnostic Task' })
    .filter({ visible: true })
    .first();
  const field = dialog.getByRole('textbox', { name: /^Name[\s:*]*$/i })
    .or(dialog.locator('input[type="text"], input:not([type])'))
    .first();
  await field.fill(name);
  for (const label of scopes) {
    // UI5 exposes each box as "Item Selection", with the scope text in the same list item.
    const item = dialog.locator('li, [role="listitem"], tr').filter({ has: page.getByText(label, { exact: true }) }).first();
    const box = item.getByRole('checkbox').or(dialog.getByRole('checkbox', { name: label, exact: true })).first();
    await setBoxState(page, box, label, true);
  }
  if (await field.inputValue() !== name) throw new SetupError('MPL task name changed before creation.');
  await dialog.getByRole('button', { name: 'Create and Run', exact: true }).first().click();
  await dialog.waitFor({ state: 'hidden' });
}

async function stopTask(page, row) {
  const stop = row.getByRole('button', { name: stopLabel }).filter({ visible: true }).first();
  if (await stop.isVisible()) {
    await stop.click();
  } else {
    await row.getByRole('button', { name: /^Actions/ }).filter({ visible: true }).first().click();
    await page.getByRole('menuitem', { name: stopLabel })
      .or(page.locator(menu).getByText(stopLabel))
      .filter({ visible: true })
      .first()
      .click();
  }
  const confirm = page.locator(dialogs).filter({ hasText: /\bstop\b/i }).filter({ visible: true }).first();
  if (await confirm.waitFor({ state: 'visible', timeout: 2000 }).then(() => true, () => false)) {
    await confirm.getByRole('button', { name: /^(Stop(?: (?:Diagnostic )?Task)?|OK|Yes|Confirm)$/i }).first().click();
    await confirm.waitFor({ state: 'hidden' });
  }
}

export async function runMplDiagnostic(page, {
  deployment, locationId, diagnosticSeconds = 5, log = console.log, pollMs = 5000, transitionMs = 120000,
}) {
  const name = `mpl-${randomUUID().slice(0, 13)}`;
  const operate = new URL(`/shell/admincockpit/${locationId}`, page.url());
  await page.goto(operate.href, { waitUntil: 'domcontentloaded' });
  const link = page.getByText('Diagnostics', { exact: true }).filter({ visible: true }).first();
  await link.waitFor({ state: 'visible' });
  await checkCell(page, deployment);
  await link.click();
  const diagnosticsBase = `/shell/admincockpit/Diagnostics/${locationId}`;
  await page.waitForURL(url => url.origin === operate.origin
    && (url.pathname === diagnosticsBase
      || url.pathname.startsWith(`${diagnosticsBase},`)
      || url.pathname.startsWith(`${diagnosticsBase}/`)));
  await checkCell(page, deployment);

  const row = page.locator('tr, [role="row"]').filter({ has: page.getByText(name, { exact: true }) })
    .filter({ has: page.getByText(taskType, { exact: true }) }).filter({ visible: true }).first();
  // Name and Status are adjacent columns in the diagnostic tasks table.
  const statusCell = row.locator('td, [role="gridcell"]').filter({ hasText: name }).locator('xpath=following-sibling::*[1]').first();
  const refresh = page.getByRole('button', { name: /^Refresh$/i }).filter({ visible: true }).last();
  const error = page.locator(`${dialogs}, [role="alert"], .sapMMessageToast`).filter({ hasText: failed }).filter({ visible: true });
  const taskStatus = async () => (await statusCell.innerText()).replace(/Object Status/gi, '').trim();
  const readStatus = async () => {
    await checkCell(page, deployment);
    if (await error.count()) throw new SetupError('SAP reported a diagnostic error.');
    if (await row.count() === 0) return '';
    return taskStatus();
  };

  log(`Starting MPL diagnostic ${name} for ${deployment}.`);
  let stopAt;
  let stopping = false;
  try {
    await createTask(page, name);
    let deadline = Date.now() + transitionMs;
    while (Date.now() < deadline) {
      const status = await readStatus();
      if (failed.test(status)) throw new SetupError(`MPL diagnostic ${name} failed.`);
      if (stopping) {
        if (/^(Completed|Stopped)$/i.test(status)) {
          log(`MPL diagnostic ${name} stopped successfully (${status}).`);
          return;
        }
        if (!running.test(status) && !/^(Stopping|Completing|Stop Requested)$/i.test(status)) {
          throw new SetupError('Unexpected MPL task state after Stop.');
        }
      } else if (running.test(status)) {
        if (!stopAt) {
          log(`MPL diagnostic ${name} running. Monitoring for ${diagnosticSeconds} seconds.`);
          stopAt = Date.now() + diagnosticSeconds * 1000;
          deadline = stopAt + transitionMs;
        }
        if (Date.now() >= stopAt) {
          stopping = true;
          await stopTask(page, row);
          deadline = Date.now() + transitionMs;
          continue;
        }
      } else if (stopAt || !/^(Pending|Created|Queued|Starting|Scheduled|Initializing)?$/i.test(status)) {
        throw new SetupError('MPL task stopped early, disappeared or returned an unexpected status.');
      }
      // Watch for transient SAP error messages between table refreshes.
      const nextCheck = stopping ? deadline : stopAt ?? deadline;
      const timeout = Math.min(pollMs, Math.max(1, nextCheck - Date.now()));
      try {
        await error.first().waitFor({ state: 'visible', timeout });
        throw new SetupError('SAP reported a diagnostic error.');
      } catch (cause) {
        if (!(cause instanceof errors.TimeoutError)) throw cause;
      }
      await refresh.click();
      await page.locator('.sapUiLocalBusyIndicator:visible, [aria-busy="true"]:visible').first().waitFor({ state: 'hidden' });
    }
    throw new SetupError(`Timed out waiting for MPL diagnostic ${name} to ${stopping ? 'stop' : 'run'}.`);
  } catch (cause) {
    // A monitoring failure must still fail validation, even if the task can be stopped safely.
    if (!stopping) {
      try {
        await checkCell(page, deployment);
        if (await row.count() === 1 && running.test(await taskStatus())) await stopTask(page, row);
      } catch {
        log(`Check MPL diagnostic ${name} manually. Stop could not be confirmed.`);
      }
    }
    log(`Verify MPL diagnostic ${name} in SAP before manual cleanup.`);
    throw cause;
  }
}
