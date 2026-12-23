// SPDX-FileCopyrightText: 2026 SAP edge team
// SPDX-License-Identifier: Apache-2.0
// cspell:ignore networkidle MSLI describedby

import { openDropdown, resolveComboTrigger, selectDropdownOption } from './elm-pages.mjs';
import { SetupError } from './inputs.mjs';
import { runMplDiagnostic } from './mpl-diagnostics.mjs';
import { setBoxState } from './registration.mjs';

export function runtimeName(deployment) {
  return `Edge Integration Cell - ${deployment}`;
}

export function runtimeLocationId(deployment) {
  return deployment.replace(/-/g, '');
}

const resolvedLocationIds = new WeakMap();

function rememberLocationId(page, deployment, locationId) {
  if (!page || !deployment || !locationId) return;
  let map = resolvedLocationIds.get(page);
  if (!map) {
    map = new Map();
    resolvedLocationIds.set(page, map);
  }
  map.set(deployment, locationId);
}

function getLocationId(page, deployment) {
  return resolvedLocationIds.get(page)?.get(deployment) || runtimeLocationId(deployment);
}

const NEWS_DIALOG_TEXT = /News and Announcements|What's New/i;
const NEWS_DIALOG_SELECTOR = 'ui5-dialog, .sapMDialog, [role="dialog"], dialog';

async function dismissShellDialogsInScope(page, scope) {
  const modal = scope.locator(NEWS_DIALOG_SELECTOR)
    .filter({ hasText: NEWS_DIALOG_TEXT })
    .filter({ visible: true })
    .first();
  const newsHeading = scope.getByText(NEWS_DIALOG_TEXT)
    .filter({ visible: true })
    .first();

  if (!(await modal.isVisible().catch(() => false)) && !(await newsHeading.isVisible().catch(() => false))) {
    return false;
  }

  const closeCandidates = [
    modal.locator('[id$="-closeBtn"], [id$="-closeBtn-inner"]').filter({ visible: true }).first(),
    modal.getByRole('button', { name: 'Close', exact: true }).filter({ visible: true }).first(),
    scope.locator('[id$="-closeBtn"], [id$="-closeBtn-inner"]').filter({ visible: true }).first(),
    // Filter by exact text so icon-only close buttons (e.g. Notifications popover "×") are skipped.
    scope.getByRole('button', { name: 'Close', exact: true }).filter({ hasText: /^Close$/ }).filter({ visible: true }).first(),
  ];

  const isClosed = async () => !(await modal.isVisible().catch(() => false))
    && !(await newsHeading.isVisible().catch(() => false));

  for (const closeBtn of closeCandidates) {
    if (await closeBtn.isVisible().catch(() => false)) {
      const clicked = await closeBtn.click({ timeout: 2000 }).then(() => true).catch(() => false);
      if (clicked) {
        await modal.or(newsHeading).first().waitFor({ state: 'hidden', timeout: 2000 }).catch(() => {});
        if (await isClosed()) {
          return true;
        }
      }
    }
  }

  await page.keyboard.press('Escape').catch(() => {});
  await modal.or(newsHeading).first().waitFor({ state: 'hidden', timeout: 3000 }).catch(() => {});
  return await isClosed();
}

async function dismissNotificationsPopover(page) {
  const notifDialog = page.getByRole('dialog', { name: /Notifications/i }).filter({ visible: true }).first();
  if (!(await notifDialog.isVisible().catch(() => false))) {
    return false;
  }
  const declineBtn = notifDialog.getByRole('button', { name: 'Decline', exact: true }).filter({ visible: true }).first();
  if (await declineBtn.isVisible().catch(() => false)) {
    const clicked = await declineBtn.click({ timeout: 2000 }).then(() => true).catch(() => false);
    if (clicked) {
      await notifDialog.waitFor({ state: 'hidden', timeout: 2000 }).catch(() => {});
      return true;
    }
  }
  return false;
}

async function dismissShellDialogs(page) {
  const scopes = [page];
  if (typeof page.frames === 'function') {
    const main = typeof page.mainFrame === 'function' ? page.mainFrame() : null;
    for (const frame of page.frames()) {
      if (frame !== main) {
        scopes.push(frame);
      }
    }
  }

  let closedAny = false;
  if (await dismissNotificationsPopover(page)) {
    closedAny = true;
  }
  for (const scope of scopes) {
    if (await dismissShellDialogsInScope(page, scope)) {
      closedAny = true;
    }
  }
  return closedAny;
}

async function clickDismissingDialogs(page, locator) {
  const maxAttempts = page.url().startsWith('about:') ? 3 : 6;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    await dismissShellDialogs(page);
    try {
      await locator.click({ timeout: 5000 });
      return;
    } catch (error) {
      await dismissShellDialogs(page);
      if (attempt === maxAttempts - 1) throw error;
    }
  }
}

async function clickNavTreeItem(page, name) {
  await clickDismissingDialogs(page, page.getByRole('treeitem', { name, exact: true }).first());
}

async function revealRuntimeLocationSelect(page) {
  const rootSelect = page.locator('[id$="--selRuntimeLocation"]').filter({ visible: true }).first();
  const arrowSelect = page.locator('[id$="--selRuntimeLocation-arrow"]').filter({ visible: true }).first();
  const initialWaitMs = page.url().startsWith('about:') ? 500 : 3000;

  await dismissShellDialogs(page);
  await rootSelect.or(arrowSelect).first().waitFor({ state: 'visible', timeout: initialWaitMs }).catch(() => {});
  if (await rootSelect.isVisible().catch(() => false)) {
    return rootSelect;
  }
  if (await arrowSelect.isVisible().catch(() => false)) {
    return arrowSelect;
  }

  // Only if the toolbar genuinely collapsed the select into an OverflowToolbar popover.
  const toolbarOverflow = page.locator('[id$="-overflowButton"]').filter({ visible: true }).first();
  if (await toolbarOverflow.isVisible().catch(() => false)) {
    await clickDismissingDialogs(page, toolbarOverflow);
  }

  await rootSelect.or(arrowSelect).first().waitFor({ state: 'visible', timeout: 5000 }).catch(() => {});
  if (await rootSelect.isVisible().catch(() => false)) {
    return rootSelect;
  }
  if (await arrowSelect.isVisible().catch(() => false)) {
    return arrowSelect;
  }
  return await resolveComboTrigger(page, '[id$="--selRuntimeLocation-arrow"]', /^Runtime:?$/i);
}

async function selectRuntimeLocationAll(page) {
  for (let attempt = 0; attempt < 3; attempt++) {
    await dismissShellDialogs(page);
    try {
      const trigger = await revealRuntimeLocationSelect(page);
      const dropdown = await openDropdown(page, trigger);
      // Use CSS DOM selector so option selection succeeds even when .sapMOTAPopover sets aria-modal="true".
      const ui5All = page
        .locator('#sap-ui-static li.sapMSelectListItem, li.sapMSelectListItem')
        .filter({ visible: true })
        .filter({ hasText: /^\s*All\s*$/ })
        .first();
      if (await ui5All.isVisible().catch(() => false)) {
        await ui5All.click();
        return;
      }
      if (dropdown.list) {
        await dropdown.list
          .getByText('All', { exact: true })
          .or(dropdown.list.getByRole('option', { name: 'All', exact: true }))
          .first()
          .click();
        return;
      }
      await page.getByRole('option', { name: 'All', exact: true }).first().click();
      return;
    } catch (error) {
      await dismissShellDialogs(page);
      if (attempt === 2) throw error;
    }
  }
}

async function readRuntimeOptions(activeList) {
  const optionRows = activeList.locator('li[role="option"], li.sapMLIB, [role="option"]');
  const items = await optionRows.evaluateAll((els) => {
    const ignoredIds = new Set(['id', 'runtime', 'cell', 'state', 'active', 'deactivated']);
    return els.map((el, index) => {
      const labelNode = el.querySelector('.sapMSLITitleOnly, .sapMSelectListItemText, .sapMSLITitle');
      const rawText = (el.innerText || '').trim();
      const text = ((labelNode?.innerText || '').trim()) || rawText.split(/\r?\n/)[0].trim();
      const describedText = (el.getAttribute('aria-describedby') || '')
        .split(/\s+/)
        .filter(Boolean)
        .map((id) => document.getElementById(id)?.innerText || document.getElementById(id)?.textContent || '')
        .join(' ');
      const metaText = [
        el.getAttribute('title') || '',
        el.getAttribute('aria-description') || '',
        describedText,
        rawText,
      ].join(' ');
      const locMatch = metaText.match(/\b([a-z][a-z0-9]+)\s*(?:\/|\||-|,)?\s*State\s*:\s*(Active|Deactivated)\b/i);
      const candidateId = locMatch?.[1]?.toLowerCase() || '';
      const locationId = candidateId && !ignoredIds.has(candidateId) ? candidateId : '';
      const checked = el.getAttribute('aria-selected') === 'true'
        || Boolean(el.querySelector('[role="checkbox"][aria-checked="true"], input[type="checkbox"]:checked, .sapMCbMarkChecked'));
      const nodes = [el, ...el.querySelectorAll('span, div, bdi, label, p, a')];
      const isDeactivated = /State\s*:\s*Deactivated\b/i.test(metaText);
      const isRed = isDeactivated || nodes.some((node) => {
        if (!(node.innerText || '').trim()) return false;
        if (/(?:^|\b)(?:error|negative|deleted)(?:\b|$)/i.test(node.className || '')) return true;
        const colorMatch = getComputedStyle(node).color.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/i);
        if (!colorMatch) return false;
        const r = Number(colorMatch[1]);
        const g = Number(colorMatch[2]);
        const b = Number(colorMatch[3]);
        return r >= 130 && g <= 100 && b <= 100 && (r - g) >= 60 && (r - b) >= 60;
      });
      return { index, text, checked, isRed, locationId };
    });
  });
  return { optionRows, items };
}

async function getVisibleRuntimesPopover(page, fallbackList) {
  const popoverList = page.locator('#sap-ui-static .sapMPopover, .sapMPopover')
    .filter({ visible: true })
    .locator('[role="listbox"], .sapMSelectList, .sapMListUl')
    .filter({ has: page.locator('li[role="option"], li.sapMLIB, [role="option"]') })
    .last();
  if (await popoverList.isVisible().catch(() => false)) {
    return popoverList;
  }
  if (fallbackList && await fallbackList.isVisible().catch(() => false)) {
    return fallbackList;
  }
  return null;
}

async function ensureRuntimesPopoverOpen(page, runtimesTrigger, fallbackList) {
  const current = await getVisibleRuntimesPopover(page, fallbackList);
  if (current) return current;
  const reopened = await openDropdown(page, runtimesTrigger);
  const after = await getVisibleRuntimesPopover(page, reopened.list ?? fallbackList);
  if (!after) {
    throw new SetupError('Could not open Runtimes dropdown in Edit Keystore.');
  }
  return after;
}

async function isOptionChecked(optionLocator) {
  return optionLocator.evaluate((el) => el.getAttribute('aria-selected') === 'true'
    || Boolean(el.querySelector('[role="checkbox"][aria-checked="true"], input[type="checkbox"]:checked, .sapMCbMarkChecked')))
    .catch(() => null);
}

async function boundedClick(page, locator, { timeout = 5000 } = {}) {
  try {
    await locator.click({ timeout });
    return true;
  } catch {
    await dismissShellDialogs(page);
    if (!(await locator.isVisible().catch(() => false))) {
      return false;
    }
    try {
      await locator.click({ timeout });
      return true;
    } catch {
      if (!(await locator.isVisible().catch(() => false))) {
        return false;
      }
      await locator.click({ force: true, timeout }).catch(() => {});
      return true;
    }
  }
}

async function toggleOptionToState(page, optionLocator, desiredChecked) {
  await optionLocator.scrollIntoViewIfNeeded().catch(() => {});
  const initial = await isOptionChecked(optionLocator);
  if (initial === desiredChecked) return true;

  const waitForState = async (timeoutMs = 1000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const state = await isOptionChecked(optionLocator);
      if (state === desiredChecked || (state === null && !desiredChecked)) {
        return true;
      }
      await page.waitForTimeout(80);
    }
    return false;
  };

  const cb = optionLocator.locator('.sapMCbBg, [role="checkbox"], input[type="checkbox"], .sapMCb').first();
  if (await cb.isVisible().catch(() => false)) {
    await boundedClick(page, cb);
    if (await waitForState(1000)) return true;
  }

  // Row may have disappeared from DOM after unchecking, or popover needed a row click.
  if (await optionLocator.isVisible().catch(() => false)) {
    await boundedClick(page, optionLocator);
    if (await waitForState(1000)) return true;
  } else if (!desiredChecked) {
    return true;
  }
  return false;
}

async function configureKeystoreRuntimes(page, runtimes, { log } = {}) {
  const runtimesTrigger = await resolveComboTrigger(page, null, 'Runtimes');
  let dropdown = await openDropdown(page, runtimesTrigger);

  if (dropdown.mode !== 'popover' || !dropdown.list) {
    for (let i = 0; i < runtimes.length; i++) {
      if (i > 0) {
        dropdown = await openDropdown(page, runtimesTrigger);
      }
      const want = runtimeName(runtimes[i]);
      const opt = dropdown.list
        ? dropdown.list.getByText(want, { exact: true }).first()
        : page.getByRole('option', { name: want, exact: true }).first();
      await opt.click();
    }
    return { deselectedCount: 0, selectedCount: runtimes.length };
  }

  const popoverList = page.locator('#sap-ui-static .sapMPopover, .sapMPopover')
    .filter({ visible: true })
    .locator('[role="listbox"], .sapMSelectList, .sapMListUl')
    .filter({ has: page.locator('li[role="option"], li.sapMLIB, [role="option"]') })
    .last();
  await popoverList.waitFor({ state: 'visible', timeout: 2000 }).catch(() => {});

  // Dynamically uncheck deleted runtimes highlighted in red (unchecking may mutate DOM indexes).
  let deselectedCount = 0;
  for (let iteration = 0; iteration < 25; iteration++) {
    const activeList = await ensureRuntimesPopoverOpen(page, runtimesTrigger, dropdown.list);
    const { optionRows, items } = await readRuntimeOptions(activeList);
    const redCheckedItems = items.filter((item) => item.isRed && item.checked);
    if (redCheckedItems.length === 0) break;

    const target = optionRows.nth(redCheckedItems[0].index);
    const beforeCount = redCheckedItems.length;
    await target.scrollIntoViewIfNeeded().catch(() => {});
    const cb = target.locator('.sapMCbBg, [role="checkbox"], input[type="checkbox"], .sapMCb').first();
    if (await cb.isVisible().catch(() => false)) {
      await boundedClick(page, cb);
    } else {
      await boundedClick(page, target);
    }

    let reduced = false;
    const deadline = Date.now() + 1200;
    while (Date.now() < deadline) {
      const current = await getVisibleRuntimesPopover(page, dropdown.list);
      if (!current) {
        reduced = true;
        break;
      }
      const after = await readRuntimeOptions(current);
      if (after.items.filter((item) => item.isRed && item.checked).length < beforeCount) {
        reduced = true;
        break;
      }
      await page.waitForTimeout(80);
    }

    if (!reduced && await target.isVisible().catch(() => false)) {
      await boundedClick(page, target);
      const retryDeadline = Date.now() + 1200;
      while (Date.now() < retryDeadline) {
        const current = await getVisibleRuntimesPopover(page, dropdown.list);
        if (!current) {
          reduced = true;
          break;
        }
        const after = await readRuntimeOptions(current);
        if (after.items.filter((item) => item.isRed && item.checked).length < beforeCount) {
          reduced = true;
          break;
        }
        await page.waitForTimeout(80);
      }
    }

    if (!reduced) {
      throw new SetupError('Could not deselect deleted runtime from Edit Keystore.');
    }
    deselectedCount += 1;
  }

  // Select and verify every target runtime from live DOM state.
  let selectedCount = 0;
  for (const runtime of runtimes) {
    const want = runtimeName(runtime);
    const activeList = await ensureRuntimesPopoverOpen(page, runtimesTrigger, dropdown.list);
    const { optionRows, items } = await readRuntimeOptions(activeList);
    const match = items.find((item) => !item.isRed && item.text === want);
    if (match) {
      if (match.locationId) {
        rememberLocationId(page, runtime, match.locationId);
        if (match.locationId !== runtimeLocationId(runtime)) {
          log?.(`Resolved runtime location ID for ${runtime}: ${match.locationId}.`);
        }
      }
      if (!match.checked) {
        const toggled = await toggleOptionToState(page, optionRows.nth(match.index), true);
        if (!toggled) {
          throw new SetupError(`Could not select runtime ${runtime} in Edit Keystore.`);
        }
      }
      selectedCount += 1;
    } else {
      const fallbackOpt = activeList.getByRole('option', { name: want, exact: true })
        .or(activeList.getByText(want, { exact: true }))
        .first();
      if (!(await fallbackOpt.isVisible().catch(() => false))) {
        throw new SetupError(`Runtime ${runtime} was not found in Edit Keystore.`);
      }
      const toggled = await toggleOptionToState(page, fallbackOpt, true);
      if (!toggled) {
        throw new SetupError(`Could not select runtime ${runtime} in Edit Keystore.`);
      }
      selectedCount += 1;
    }
  }

  const openPopover = page.locator('#sap-ui-static .sapMPopover, .sapMPopover')
    .filter({ visible: true })
    .filter({ has: page.locator('li[role="option"], li.sapMLIB, [role="option"]') })
    .last();
  if (await openPopover.isVisible().catch(() => false)) {
    await runtimesTrigger.click({ timeout: 2000 }).catch(() => {});
    await openPopover.waitFor({ state: 'hidden', timeout: 2000 }).catch(() => {});
  }
  if (await openPopover.isVisible().catch(() => false)) {
    const dialogTitle = page.getByText('Edit Keystore', { exact: true }).first();
    if (await dialogTitle.isVisible().catch(() => false)) {
      await dialogTitle.click({ timeout: 2000 }).catch(() => {});
      await openPopover.waitFor({ state: 'hidden', timeout: 2000 }).catch(() => {});
    }
  }
  if (await openPopover.isVisible().catch(() => false)) {
    const readonlyName = page.getByRole('textbox', { name: 'Name', exact: true }).first();
    if (await readonlyName.isVisible().catch(() => false)) {
      await readonlyName.click({ timeout: 2000 }).catch(() => {});
      await openPopover.waitFor({ state: 'hidden', timeout: 2000 }).catch(() => {});
    }
  }
  if (await openPopover.isVisible().catch(() => false)) {
    await page.keyboard.press('Escape').catch(() => {});
    await openPopover.waitFor({ state: 'hidden', timeout: 2000 }).catch(() => {});
  }
  log?.(`Keystore runtimes updated: deselected ${deselectedCount} deleted runtime(s), verified ${selectedCount}/${runtimes.length} target runtime(s).`);
  return { deselectedCount, selectedCount };
}

async function confirmKeystoreRemovalIfPrompted(page, { expected, log }) {
  const isMock = page.url().startsWith('about:');
  const confirmText = page.getByText('Confirm the removal of the existing keystore', { exact: true }).first();
  await confirmText.waitFor({
    state: 'visible',
    timeout: expected ? (isMock ? 3000 : 15000) : (isMock ? 100 : 2000),
  }).catch(() => {});

  if (!(await confirmText.isVisible().catch(() => false))) {
    return;
  }

  const byRole = page.getByRole('checkbox', { name: /Confirm the removal of the existing keystore/i }).first();
  if (await byRole.count() > 0) {
    await setBoxState(page, byRole, 'Confirm the removal of the existing keystore', true);
  } else {
    const precedingCb = confirmText.locator('xpath=preceding::*[@role="checkbox" or self::input[@type="checkbox"]][1]').first();
    if (await precedingCb.isVisible().catch(() => false)) {
      await setBoxState(page, precedingCb, 'Confirm the removal of the existing keystore', true);
    } else {
      await confirmText.click();
    }
  }

  const confirmBtn = page.getByRole('button', { name: 'Confirm', exact: true }).first();
  const enableDeadline = Date.now() + 5000;
  while (Date.now() < enableDeadline && !(await confirmBtn.isEnabled().catch(() => false))) {
    await page.waitForTimeout(100);
  }
  if (!(await confirmBtn.isEnabled().catch(() => false))) {
    await confirmText.click();
    const retryDeadline = Date.now() + 5000;
    while (Date.now() < retryDeadline && !(await confirmBtn.isEnabled().catch(() => false))) {
      await page.waitForTimeout(100);
    }
  }

  await confirmBtn.click();
  await confirmText.waitFor({ state: 'hidden', timeout: isMock ? 3000 : 15000 }).catch(() => {});
  if (await confirmText.isVisible().catch(() => false)) {
    throw new SetupError('Keystore removal confirmation dialog did not close after clicking Confirm.');
  }
  log?.('Confirmed keystore removal dialog.');
}

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function withNewsDialogHandler(page, fn) {
  const newsModal = page.locator(NEWS_DIALOG_SELECTOR)
    .filter({ hasText: NEWS_DIALOG_TEXT })
    .filter({ visible: true })
    .first();
  const notifDialog = page.getByRole('dialog', { name: /Notifications/i }).filter({ visible: true }).first();
  const hasLocatorHandler = typeof page.addLocatorHandler === 'function';
  if (hasLocatorHandler) {
    await page.addLocatorHandler(newsModal, async () => {
      await dismissShellDialogs(page);
    });
    await page.addLocatorHandler(notifDialog, async () => {
      await dismissNotificationsPopover(page);
    });
  }
  try {
    return await fn();
  } finally {
    if (hasLocatorHandler && typeof page.removeLocatorHandler === 'function') {
      await page.removeLocatorHandler(newsModal).catch(() => {});
      await page.removeLocatorHandler(notifDialog).catch(() => {});
    }
  }
}

const CONNECTIVITY_LABELS = new Set([
  'default virtual host status',
  'default virtual host',
  'external ip',
  'operated by',
  'api virtual host status',
  'runtime location id',
  'communication endpoints',
]);

async function readVisibleLines(page) {
  return page.evaluate(() => {
    const root = document.querySelector('[role="main"]') || document.body;
    if (!root) return [];
    const lines = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const text = (node.nodeValue || '').replace(/\s+/g, ' ').trim();
      if (!text || text === ':') continue;
      const el = node.parentElement;
      if (!el) continue;
      if (el.closest('.sapUiInvisibleText, .sapUiPseudoInvisibleText, [aria-hidden="true"], [hidden], style, script, noscript')) {
        continue;
      }
      const style = getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden') {
        continue;
      }
      lines.push(text);
    }
    return lines;
  });
}

function parseLabeledValue(lines, label) {
  const escaped = escapeRegex(label);
  const inlinePattern = new RegExp(`^${escaped}\\s*:\\s*(.+)$`, 'i');
  const exactPattern = new RegExp(`^${escaped}\\s*:?$`, 'i');
  for (let i = 0; i < lines.length; i++) {
    const inlineMatch = lines[i].match(inlinePattern);
    if (inlineMatch) {
      return inlineMatch[1].trim();
    }
    if (exactPattern.test(lines[i]) && i + 1 < lines.length) {
      return lines[i + 1].trim();
    }
  }
  return null;
}

function isConfiguredEndpointValue(value) {
  if (!value) return false;
  if (/^(?:n\/a|none|-+)$/i.test(value)) return false;
  if (CONNECTIVITY_LABELS.has(value.toLowerCase())) return false;
  return /^[a-z0-9.:-]+$/i.test(value) && (value.includes('.') || value.includes(':'));
}

export const isPages = {
  async runMplDiagnostic(page, options) {
    return withNewsDialogHandler(page, () => runMplDiagnostic(page, {
      ...options, locationId: getLocationId(page, options.deployment),
    }));
  },

  async deployKeystore(page, { runtimes, log }) {
    await withNewsDialogHandler(page, async () => {
      await dismissShellDialogs(page);

      const editBtn = page.getByRole('button', { name: 'Edit', exact: true }).first();

      if (!page.url().startsWith('about:')) {
        const allRuntimesUrl = new URL(
          `/shell/monitoring/Keystore/${encodeURIComponent(JSON.stringify({ edge: { runtimeLocationId: 'ACROSS_ALL_RUNTIMES' }, keystoreName: 'system' }))}`,
          page.url(),
        ).href;
        if (!page.url().includes('ACROSS_ALL_RUNTIMES')) {
          await page.goto(allRuntimesUrl, { waitUntil: 'domcontentloaded' });
        }

        for (let attempt = 0; attempt < 6; attempt++) {
          await dismissShellDialogs(page);
          if (await editBtn.isVisible().catch(() => false)) {
            break;
          }
          await editBtn.waitFor({ state: 'visible', timeout: 3000 }).catch(() => {});
        }

        // On <=1280px viewports, FlexibleColumnLayout collapses the left Keystores list behind the "system" detail column.
        if (!(await editBtn.isVisible().catch(() => false))) {
          const closeDetailBtn = page.locator('[role="main"] button[title="Decline"]').filter({ visible: true }).first();
          if (await closeDetailBtn.isVisible().catch(() => false)) {
            await clickDismissingDialogs(page, closeDetailBtn);
            for (let attempt = 0; attempt < 4; attempt++) {
              await dismissShellDialogs(page);
              if (await editBtn.isVisible().catch(() => false)) {
                break;
              }
              await editBtn.waitFor({ state: 'visible', timeout: 2500 }).catch(() => {});
            }
          }
        }

        if (!(await editBtn.isVisible().catch(() => false))) {
          await selectRuntimeLocationAll(page);
        }
      } else {
        // Navigate to Monitor -> Integrations and APIs
        const integrationsItem = page.getByRole('treeitem', { name: 'Integrations and APIs', exact: true }).first();
        if (!(await integrationsItem.isVisible().catch(() => false))) {
          await clickNavTreeItem(page, 'Monitor');
        }

        await clickNavTreeItem(page, 'Integrations and APIs');

        // SAP Integration Suite may open Overview (Keystore tile) or restore Manage Keystore directly.
        const keystoreTile = page.locator('div').filter({ hasText: /^Keystore\s*\d+\s*Entries$/ }).last();
        const manageKeystoreHeading = page.getByText('Manage Keystore', { exact: true }).first();
        const maxWaitAttempts = 3;
        for (let attempt = 0; attempt < maxWaitAttempts; attempt++) {
          await dismissShellDialogs(page);
          if (await keystoreTile.isVisible().catch(() => false)
            || await manageKeystoreHeading.isVisible().catch(() => false)
            || page.url().includes('/shell/monitoring/Keystore')) {
            break;
          }
          await keystoreTile.or(manageKeystoreHeading).first().waitFor({ state: 'visible', timeout: 5000 }).catch(() => {});
        }

        if (!(await manageKeystoreHeading.isVisible().catch(() => false)) && !page.url().includes('/shell/monitoring/Keystore')) {
          await clickDismissingDialogs(page, keystoreTile);
        }

        await dismissShellDialogs(page);

        // Select "All" from runtime location unless already set to "All" with Edit visible
        await manageKeystoreHeading.or(editBtn).first().waitFor({ state: 'visible', timeout: 5000 }).catch(() => {});
        const currentRuntimeText = (await page.locator('[id$="--selRuntimeLocation-labelText"]').first().innerText().catch(() => '')).trim();
        if (!(currentRuntimeText === 'All' && await editBtn.isVisible().catch(() => false))) {
          await selectRuntimeLocationAll(page);
        }
      }

      // Click Edit button and verify Edit Keystore dialog opens (UI5 popups can swallow the first click).
      const editDialogReady = page.getByRole('combobox', { name: 'Runtimes' }).first()
        .or(page.getByText('Edit Keystore', { exact: true }).first());
      const editWaitMs = page.url().startsWith('about:') ? 1000 : 3000;
      let dialogOpened = false;
      for (let attempt = 0; attempt < 4; attempt++) {
        await clickDismissingDialogs(page, editBtn);
        dialogOpened = await editDialogReady.first().waitFor({ state: 'visible', timeout: editWaitMs }).then(() => true, () => false);
        if (dialogOpened) {
          break;
        }
        await dismissShellDialogs(page);
      }

      if (!dialogOpened) {
        await dismissShellDialogs(page);
        if (!page.url().startsWith('about:')) {
          const closeDetailBtn = page.locator('[role="main"] button[title="Decline"]').filter({ visible: true }).first();
          if (await closeDetailBtn.isVisible().catch(() => false)) {
            await clickDismissingDialogs(page, closeDetailBtn);
          }
        }
        if (await editBtn.isVisible().catch(() => false)) {
          await clickDismissingDialogs(page, editBtn);
          dialogOpened = await editDialogReady.first().waitFor({ state: 'visible', timeout: editWaitMs }).then(() => true, () => false);
        }
      }

      if (!dialogOpened) {
        throw new SetupError('Could not open Edit Keystore dialog.');
      }

      log?.('Opened Edit Keystore dialog.');
      await dismissShellDialogs(page);

      // Deselect deleted red runtimes and select all target runtimes from Runtimes combobox
      const { deselectedCount } = await configureKeystoreRuntimes(page, runtimes, { log });

      const isMock = page.url().startsWith('about:');
      const editDialog = page.locator('.sapMDialog, [role="dialog"], dialog')
        .filter({ has: page.getByText('Edit Keystore', { exact: true }) })
        .filter({ visible: true })
        .first();
      const hadEditDialog = await editDialog.isVisible().catch(() => false);
      const deployBtn = hadEditDialog
        ? editDialog.getByRole('button', { name: 'Deploy', exact: true }).first()
        : page.getByRole('button', { name: 'Deploy', exact: true }).first();

      // Click Deploy (retry once after closing any lingering popover / shell dialog if intercepted).
      try {
        await deployBtn.click({ timeout: 10000 });
      } catch {
        const lingeringPopover = page.locator('#sap-ui-static .sapMPopover, .sapMPopover')
          .filter({ visible: true })
          .filter({ has: page.locator('li[role="option"], li.sapMLIB, [role="option"]') })
          .last();
        if (await lingeringPopover.isVisible().catch(() => false)) {
          await page.keyboard.press('Escape').catch(() => {});
          await lingeringPopover.waitFor({ state: 'hidden', timeout: 2000 }).catch(() => {});
        }
        await dismissShellDialogs(page);
        await deployBtn.click({ timeout: 10000 });
      }

      // Confirm removal when deselected runtimes trigger the Confirmation dialog
      await confirmKeystoreRemovalIfPrompted(page, { expected: deselectedCount > 0, log });

      if (hadEditDialog) {
        await editDialog.waitFor({ state: 'hidden', timeout: isMock ? 3000 : 30000 }).catch(() => {});
        if (await editDialog.isVisible().catch(() => false)) {
          throw new SetupError('Edit Keystore dialog did not close after Deploy; keystore deployment did not complete.');
        }
      }

      if (!isMock) {
        const busy = page.locator('.sapUiLocalBusyIndicator, .sapMBusyDialog').filter({ visible: true }).first();
        await busy.waitFor({ state: 'hidden', timeout: 15000 }).catch(() => {});
        await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
        await page.waitForTimeout(2000);
        log?.('Keystore deployment submitted.');
      }

      // Handle notifications dialog if it appears - wait briefly for it
      await page.waitForTimeout(100);
      await dismissNotificationsPopover(page);
      const declineButton = page.locator('dialog, [role="dialog"]')
        .filter({ visible: true })
        .getByRole('button', { name: 'Decline', exact: true })
        .first();
      if (await declineButton.isVisible().catch(() => false)) {
        await declineButton.click();
      }
    });
  },

  async runtimeReady(page, { deployment, log }) {
    return await withNewsDialogHandler(page, async () => {
      if (!page.url().startsWith('about:')) {
        let locId = getLocationId(page, deployment);
        let overviewPath = `/shell/admincockpit/${locId}`;
        let statusInfoPath = `/shell/admincockpit/StatusInfo/${locId}`;
        let overviewUrl = new URL(overviewPath, page.url()).href;
        let statusInfoUrl = new URL(statusInfoPath, page.url()).href;

        const currentUrl = page.url();
        if (!currentUrl.includes(overviewPath) || currentUrl.includes('/StatusInfo/')) {
          await page.goto(overviewUrl, { waitUntil: 'domcontentloaded' });
        }

        const refreshButton = page.getByRole('button', { name: 'Refresh', exact: true }).first();
        const serviceUnavailable = page.getByText(/Service unavailable/i).first();
        const eicCombo = page.getByRole('combobox', { name: /^Edge Integration Cell:?$/i }).first();
        for (let attempt = 0; attempt < 5; attempt++) {
          await dismissShellDialogs(page);
          if (
            await refreshButton.isVisible().catch(() => false)
            || await serviceUnavailable.isVisible().catch(() => false)
            || await eicCombo.isVisible().catch(() => false)
          ) {
            break;
          }
          await refreshButton.or(serviceUnavailable).or(eicCombo).first().waitFor({ state: 'visible', timeout: 3000 }).catch(() => {});
        }

        if (await eicCombo.isVisible().catch(() => false)) {
          const currentVal = (await eicCombo.inputValue().catch(() => eicCombo.innerText().catch(() => ''))).trim();
          const unavailableNow = await serviceUnavailable.isVisible().catch(() => false);
          if ((currentVal && currentVal.toLowerCase() !== deployment.toLowerCase()) || unavailableNow) {
            const eicTrigger = await resolveComboTrigger(page, null, /^Edge Integration Cell:?$/i);
            await selectDropdownOption(page, eicTrigger, deployment);
            const urlDeadline = Date.now() + 3000;
            while (Date.now() < urlDeadline) {
              const matched = page.url().match(/\/shell\/admincockpit\/(?:StatusInfo\/)?([^/?#]+)/)?.[1];
              if (matched && matched !== locId) {
                break;
              }
              await page.waitForTimeout(100);
            }
            const resolvedId = page.url().match(/\/shell\/admincockpit\/(?:StatusInfo\/)?([^/?#]+)/)?.[1];
            if (resolvedId) {
              locId = resolvedId;
              rememberLocationId(page, deployment, locId);
              overviewPath = `/shell/admincockpit/${locId}`;
              statusInfoPath = `/shell/admincockpit/StatusInfo/${locId}`;
              overviewUrl = new URL(overviewPath, page.url()).href;
              statusInfoUrl = new URL(statusInfoPath, page.url()).href;
              log?.(`Resolved runtime location ID for ${deployment} via Operate: ${locId}.`);
              await refreshButton.or(serviceUnavailable).first().waitFor({ state: 'visible', timeout: 3000 }).catch(() => {});
            }
          }
        }

        if (await serviceUnavailable.isVisible().catch(() => false)) {
          return false;
        }

        // Notifications popover overlays the top-right Refresh button on live Integration Suite.
        await dismissNotificationsPopover(page);

        if (await refreshButton.isVisible().catch(() => false)) {
          await clickDismissingDialogs(page, refreshButton);
          await page.getByRole('button', { name: 'Refresh Busy', exact: true }).waitFor({ state: 'hidden', timeout: 30000 }).catch(() => {});
        }

        const overviewStatusLabel = page.getByText(/Default Virtual Host Status/i).first();
        for (let attempt = 0; attempt < 2; attempt++) {
          await dismissShellDialogs(page);
          if (await overviewStatusLabel.isVisible().catch(() => false) || await serviceUnavailable.isVisible().catch(() => false)) {
            break;
          }
          await overviewStatusLabel.or(serviceUnavailable).first().waitFor({ state: 'visible', timeout: 2500 }).catch(() => {});
        }

        const overviewLines = await readVisibleLines(page);
        if (overviewLines.some((line) => /Service unavailable/i.test(line))) {
          return false;
        }
        const overviewStatus = parseLabeledValue(overviewLines, 'Default Virtual Host Status');
        if (!overviewStatus || !/^Available$/i.test(overviewStatus)) {
          return false;
        }

        await page.goto(statusInfoUrl, { waitUntil: 'domcontentloaded' });
        const connectivityVhostLabel = page.getByText(/^Default Virtual Host:?$/i).first();
        for (let attempt = 0; attempt < 4; attempt++) {
          await dismissShellDialogs(page);
          if (await connectivityVhostLabel.isVisible().catch(() => false) || await serviceUnavailable.isVisible().catch(() => false)) {
            break;
          }
          await connectivityVhostLabel.or(serviceUnavailable).first().waitFor({ state: 'visible', timeout: 2500 }).catch(() => {});
        }

        const connLines = await readVisibleLines(page);
        if (connLines.some((line) => /Service unavailable/i.test(line))) {
          return false;
        }
        const connStatus = parseLabeledValue(connLines, 'Default Virtual Host Status');
        const vhost = parseLabeledValue(connLines, 'Default Virtual Host');
        const externalIp = parseLabeledValue(connLines, 'External IP');
        return Boolean(
          connStatus
          && /^Available$/i.test(connStatus)
          && isConfiguredEndpointValue(vhost)
          && isConfiguredEndpointValue(externalIp),
        );
      }

      // Navigate to Operate
      await clickNavTreeItem(page, 'Operate');
      await dismissShellDialogs(page);

      // Wait for Edge Integration Cell combobox and open via arrow icon (clicking input only focuses it).
      const combobox = page.getByRole('combobox', { name: /^Edge Integration Cell:?$/i }).first();
      const operateWaitMs = 3000;
      let operateLoaded = await combobox.waitFor({ state: 'visible', timeout: operateWaitMs }).then(() => true, () => false);
      if (!operateLoaded) {
        await dismissShellDialogs(page);
        await clickNavTreeItem(page, 'Operate');
        await dismissShellDialogs(page);
        await combobox.waitFor({ state: 'visible', timeout: operateWaitMs }).catch(() => {});
      }
      const eicTrigger = await resolveComboTrigger(page, null, /^Edge Integration Cell:?$/i);
      await selectDropdownOption(page, eicTrigger, deployment);

      // Notifications popover overlays the top-right Refresh button on live Integration Suite.
      await dismissNotificationsPopover(page);

      // Click Refresh and wait for it to complete
      const refreshButton = page.getByRole('button', { name: 'Refresh', exact: true }).first();
      await refreshButton.click();

      // Wait for Refresh Busy to disappear and Refresh to reappear
      await page.getByRole('button', { name: 'Refresh Busy', exact: true }).waitFor({ state: 'hidden', timeout: 30000 });

      const lines = await readVisibleLines(page);
      if (lines.some((line) => /Service unavailable/i.test(line))) {
        return false;
      }
      const status = parseLabeledValue(lines, 'Default Virtual Host Status');
      if (status !== null && !/^Available$/i.test(status)) {
        return false;
      }

      return true;
    });
  },

  async deployArtifact(page, { pkg, artifact, deployment }) {
    await withNewsDialogHandler(page, async () => {
      // Navigate to the package page
      const packagePath = `/shell/design/contentpackage/${encodeURIComponent(pkg)}?section=ARTIFACTS`;
      const packageUrl = new URL(packagePath, page.url());
      await page.goto(packageUrl.toString());
      await dismissShellDialogs(page);

      const escapedArtifact = escapeRegex(artifact);
      const exactTitle = new RegExp(`^\\s*${escapedArtifact}\\s*$`);
      const ui5Row = page.locator('table[role="grid"] tbody tr')
        .filter({ has: page.locator('.sapMObjectIdentifierTitle', { hasText: exactTitle }) })
        .first();
      const legacyRow = page.locator('section')
        .filter({ has: page.locator('[aria-label*="Artifacts"]') })
        .locator('div')
        .filter({ hasText: new RegExp(`Item Selection ${escapedArtifact}\\b`) })
        .first();

      const waitMs = page.url().startsWith('about:') ? 500 : 15000;
      await ui5Row.or(legacyRow).first().waitFor({ state: 'visible', timeout: waitMs }).catch(() => {});

      const actionsDialog = page.getByRole('dialog', { name: 'Available Actions' })
        .or(page.locator('.sapMActionSheet').filter({ visible: true }))
        .first();
      const deployAction = actionsDialog.getByRole('button', { name: 'Deploy', exact: true })
        .or(page.getByRole('button', { name: 'Deploy', exact: true }))
        .first();

      if (await ui5Row.isVisible().catch(() => false)) {
        // Scope Actions to the row (toolbar Actions is disabled, and UI5 uses title="Actions").
        const rowActions = ui5Row.locator('button[title="Actions"]').or(ui5Row.getByRole('button', { name: 'Actions', exact: true })).first();
        for (let attempt = 0; attempt < 3; attempt++) {
          await clickDismissingDialogs(page, rowActions);
          const menuOpened = await actionsDialog.or(deployAction).first().waitFor({ state: 'visible', timeout: 3000 }).then(() => true, () => false);
          if (menuOpened) {
            break;
          }
          await dismissShellDialogs(page);
        }
      } else {
        await legacyRow.click();
        await page.getByLabel('Actions', { exact: true }).first().click();
      }

      // Click Deploy inside the Available Actions / .sapMActionSheet menu.
      if (await actionsDialog.isVisible().catch(() => false)) {
        await actionsDialog.getByRole('button', { name: 'Deploy', exact: true }).first().click();
      } else {
        await page.getByRole('button', { name: 'Deploy', exact: true }).first().click();
      }

      // Select runtime profile inside Deploy dialog (.sapMSlt opens #sap-ui-static outside aria-modal).
      const deployDialog = page.getByRole('dialog', { name: 'Deploy' })
        .or(page.locator('.sapMDialog[role="dialog"]').filter({ hasText: /Do you want to deploy/i }))
        .filter({ visible: true })
        .first();
      await deployDialog.waitFor({ state: 'visible', timeout: 3000 }).catch(() => {});

      const legacyArrow = page.locator('[id$="--runtimeProfile-arrow"]').filter({ visible: true }).first();
      const sltArrow = deployDialog.locator('.sapMSlt .sapMSltArrow').filter({ visible: true }).first();
      const sltBox = deployDialog.locator('.sapMSlt').filter({ visible: true }).first();
      let runtimeProfileTrigger = legacyArrow;
      if (!(await runtimeProfileTrigger.isVisible().catch(() => false))) {
        runtimeProfileTrigger = (await sltArrow.isVisible().catch(() => false)) ? sltArrow : sltBox;
      }

      const dropdown = await openDropdown(page, runtimeProfileTrigger);
      const targetRuntime = runtimeName(deployment);
      const domOption = page.locator('li.sapMSelectListItem, #sap-ui-static li[role="option"], .sapMPopover li')
        .filter({ hasText: new RegExp(`^\\s*${escapeRegex(targetRuntime)}\\s*$`) })
        .filter({ visible: true })
        .first();

      await domOption.waitFor({ state: 'visible', timeout: 1000 }).catch(() => {});
      if (await domOption.isVisible().catch(() => false)) {
        await domOption.click();
      } else if (dropdown.mode === 'inline' && dropdown.list) {
        await dropdown.list.getByText(targetRuntime, { exact: true }).first().click();
      } else {
        await page.getByRole('option', { name: targetRuntime, exact: true }).first().click();
      }

      // Click final Deploy button inside Deploy dialog and wait for it to close.
      if (await deployDialog.isVisible().catch(() => false)) {
        await deployDialog.getByRole('button', { name: 'Deploy', exact: true }).first().click();
        await deployDialog.waitFor({ state: 'hidden', timeout: 10000 }).catch(() => {});
      } else {
        await page.getByRole('button', { name: 'Deploy', exact: true }).first().click();
      }
    });
  },

  async artifactStates(page, { deployment, artifacts }) {
    return await withNewsDialogHandler(page, async () => {
      // Navigate to the monitoring overview page
      const runtimeLocId = getLocationId(page, deployment);
      const pathSegment = encodeURIComponent(`{"edge":{"runtimeLocationId":"${runtimeLocId}"}}`);
      const monitoringPath = `/shell/monitoring/Overview/${pathSegment}`;
      const monitoringUrl = new URL(monitoringPath, page.url());
      await page.goto(monitoringUrl.toString());
      await dismissShellDialogs(page);

      // Use CSS grid locator so late News and Announcements (aria-modal="true") cannot hide the table.
      const grid = page.locator('table[role="grid"], [role="grid"]').first();
      const gridWaitMs = page.url().startsWith('about:') ? 500 : 3000;
      let gridVisible = false;
      const overviewDeadline = Date.now() + gridWaitMs;
      while (Date.now() < overviewDeadline) {
        await dismissShellDialogs(page);
        if (await grid.isVisible().catch(() => false)) {
          gridVisible = true;
          break;
        }
        await grid.waitFor({ state: 'visible', timeout: Math.min(500, Math.max(50, overviewDeadline - Date.now())) }).then(() => { gridVisible = true; }, () => {});
        if (gridVisible) break;
      }

      if (!gridVisible) {
        // Real Overview page renders tiles; open Manage Integration Content directly via URL.
        const artifactsSegment = encodeURIComponent(
          JSON.stringify({ edge: { runtimeLocationId: runtimeLocId }, type: 'ALL', status: 'ALL' }),
        );
        const artifactsUrl = new URL(`/shell/monitoring/Artifacts/${artifactsSegment}`, page.url());
        await page.goto(artifactsUrl.toString(), { waitUntil: 'domcontentloaded' });
        const rowOrGrid = grid.locator('tbody tr.sapMListTblRow, tbody tr').first().or(grid);
        for (let attempt = 0; attempt < 5; attempt++) {
          await dismissShellDialogs(page);
          if (await rowOrGrid.first().isVisible().catch(() => false)) {
            break;
          }
          await rowOrGrid.first().waitFor({ state: 'visible', timeout: 3000 }).catch(() => {});
        }
      }

      await dismissShellDialogs(page);

      // Parse artifact states from UI5 table main rows (skipping popin sub-rows) or legacy div rows.
      let rows;
      if (await grid.locator('tbody tr.sapMListTblRow').count() > 0) {
        rows = await grid.locator('tbody tr.sapMListTblRow').allInnerTexts();
      } else if (await grid.locator('tbody tr').count() > 0) {
        rows = await grid.locator('tbody tr').allInnerTexts();
      } else {
        rows = await grid.locator('div').allInnerTexts();
      }

      const states = {};
      for (const row of rows) {
        // Match pattern: "<artifact> <state> ..." (tab/newline or space separated)
        const match = row.trim().match(/^(\S+)\s+(\w+)(?:\s|$)/);
        if (match) {
          const [, artifactName, state] = match;
          // Ignore unrelated artifacts in the tenant.
          if (artifacts.some(a => a.artifact === artifactName)) {
            states[artifactName] = state;
          }
        }
      }

      return states;
    });
  },
};
