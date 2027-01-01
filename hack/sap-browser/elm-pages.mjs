// SPDX-FileCopyrightText: 2026 SAP edge team
// SPDX-License-Identifier: Apache-2.0
// cspell:words requestfailed

import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';
import { SetupError } from './inputs.mjs';
import { fillRegistration, setBoxState } from './registration.mjs';

const execute = promisify(execFile);

// The page of one Edge Node; supports both standalone (#/clusters/<id>) and
// Fiori Launchpad (&/clusters/<id> or clusterId=<non-zero-id>) hash routes.
const NODE_PAGE_URL = /(?:[#&]\/clusters\/(\d+)(?:[/?#&]|$)|[?&]clusterId=([1-9]\d*)(?:[&#]|$))/;

export function extractElmNodeId(url) {
  const match = String(url ?? '').match(NODE_PAGE_URL);
  return match ? (match[1] || match[2]) : null;
}

function notMapped(method) {
  throw new SetupError(`ELM screen step not mapped yet: ${method}. Record it with sapBrowserMode inspect.`);
}

/**
 * Return true when `spec` requests automatic resolution (`"auto"` or `"<major>.<minor>"`).
 */
export function isAutoVersionSpec(spec) {
  return spec === 'auto' || /^\d+\.\d+$/.test(spec ?? '');
}

function sortReleaseVersionsDesc(rawTexts, spec) {
  const minorMatch = /^(?<major>\d+)\.(?<minor>\d+)$/.exec(spec ?? '');
  const seen = new Set();
  const parsed = [];
  for (const text of rawTexts) {
    for (const rawLine of String(text ?? '').split(/\r?\n/)) {
      const candidate = rawLine.trim();
      const match = /^(\d+)\.(\d+)\.(\d+)(?:\s|$)/.exec(candidate);
      if (!match) continue;
      if (minorMatch && (match[1] !== minorMatch.groups.major || match[2] !== minorMatch.groups.minor)) {
        continue;
      }
      const version = `${match[1]}.${match[2]}.${match[3]}`;
      if (seen.has(version)) continue;
      seen.add(version);
      parsed.push({
        version,
        parts: [Number(match[1]), Number(match[2]), Number(match[3])],
      });
    }
  }
  parsed.sort((a, b) => (b.parts[0] - a.parts[0]) || (b.parts[1] - a.parts[1]) || (b.parts[2] - a.parts[2]));
  return parsed.map((entry) => entry.version);
}

/**
 * Given offered version strings and an auto spec (`"auto"` or `"<major>.<minor>"`),
 * pick the second-highest release version for install and the highest for upgrade.
 */
export function resolveEicVersionPair(rawTexts, spec) {
  const sorted = sortReleaseVersionsDesc(rawTexts, spec);
  if (sorted.length === 0) {
    throw new SetupError(`No release EIC versions matching ${spec} are offered by ELM.`);
  }
  if (sorted.length === 1) {
    throw new SetupError(`Only one release EIC version (${sorted[0]}) matching ${spec} is offered by ELM; need at least two for automatic install and upgrade.`);
  }
  return { installVersion: sorted[1], upgradeVersion: sorted[0] };
}

/**
 * Pick the highest offered 3-part release version matching `spec` (`"auto"` or `"<major>.<minor>"`).
 */
export function resolveHighestEicVersion(rawTexts, spec) {
  const sorted = sortReleaseVersionsDesc(rawTexts, spec);
  if (sorted.length === 0) {
    throw new SetupError(`No release EIC versions matching ${spec} are offered by ELM.`);
  }
  return sorted[0];
}

/**
 * Compare two 3-part release versions (`X.Y.Z`). Returns positive if `a > b`,
 * negative if `a < b`, `0` if equal, or `null` when either string is not a
 * plain 3-part release version.
 */
export function compareReleaseVersions(a, b) {
  const ma = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(a ?? '').trim());
  const mb = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(b ?? '').trim());
  if (!ma || !mb) return null;
  const pa = [Number(ma[1]), Number(ma[2]), Number(ma[3])];
  const pb = [Number(mb[1]), Number(mb[2]), Number(mb[3])];
  return (pa[0] - pb[0]) || (pa[1] - pb[1]) || (pa[2] - pb[2]);
}

/**
 * Locate a checkbox by accessible name, falling back to the first UI5 checkbox
 * following a separate label/bdi element with matching text.
 */
async function resolveLabeledCheckbox(scope, labelText, { allowFallbackFirst = true } = {}) {
  const byRole = scope.getByRole('checkbox', { name: new RegExp(labelText, 'i') });
  if (await byRole.count() > 0) {
    return byRole.first();
  }
  // In SAP UI5 forms where a separate sap.m.Label sits next to an unnamed sap.m.CheckBox,
  // find the first role="checkbox" (or input[type="checkbox"]) following the label in DOM order.
  const label = scope.locator('bdi, label').filter({ hasText: new RegExp(labelText, 'i') }).first();
  if (await label.count() > 0) {
    const followingRole = label.locator('xpath=following::*[@role="checkbox"][1]');
    if (await followingRole.count() > 0) {
      return followingRole;
    }
    const followingInput = label.locator('xpath=following::input[@type="checkbox"][1]');
    if (await followingInput.count() > 0) {
      return followingInput;
    }
  }
  if (!allowFallbackFirst) {
    throw new SetupError(`Checkbox "${labelText}" was not found.`);
  }
  return scope.getByRole('checkbox').first();
}

// UI5 sometimes renders the label in a separate form cell without a "for"
// attribute. Match the complete label so the host cannot select the alias.
function virtualHostField(page, label) {
  const name = new RegExp(`^${label}[\\s:*]*$`, 'i');
  const adjacent = page.locator('.sapUiFormResGridLbl').filter({ hasText: name })
    .locator('xpath=following-sibling::*[1]').locator('input:not([type="hidden"])');
  return page.getByRole('textbox', { name }).or(adjacent).filter({ visible: true });
}

async function advanceSolutionProperties(page, eic, mainNsBox, log) {
  const fields = [
    ['Default Virtual Host', eic.virtualHost],
    ['Default Virtual Host Key Alias', eic.keyAlias],
  ];
  if (fields.some(([, value]) => !value?.trim())) {
    throw new SetupError('Missing Default Virtual Host or Default Virtual Host Key Alias.');
  }
  if (eic.cloudConnectorVirtualHost?.trim()) {
    fields.push(['Cloud Connector Virtual Host', eic.cloudConnectorVirtualHost.trim()]);
  }
  const retained = async (count = fields.length) => {
    for (const [label, value] of fields.slice(0, count)) {
      const current = await virtualHostField(page, label).inputValue();
      if (current !== value) {
        // Never log tenant hostnames, key aliases or raw validation messages.
        log?.(`ELM ${label} is ${current ? 'different from the expected value' : 'empty'} after entry.`);
        return false;
      }
    }
    return true;
  };

  for (let attempt = 1; attempt <= 3; attempt++) {
    if (attempt > 1) log?.(`Re-entering Solution Properties with keyboard input (attempt ${attempt}/3).`);
    let committed = true;
    for (const [index, [label, value]] of fields.entries()) {
      const box = virtualHostField(page, label);
      if (await box.inputValue() === value) continue;
      await box.click();
      if (attempt === 1) {
        await box.fill(value);
      } else {
        await box.press('ControlOrMeta+a');
        await box.pressSequentially(value, { delay: 25 });
      }
      await box.press('Tab');
      // UI5 commits on blur. Let that edit settle before touching the next
      // control, then resolve both inputs again in case the form was replaced.
      await page.waitForTimeout(600 * attempt);
      if (!await retained(index + 1)) {
        committed = false;
        break;
      }
    }
    if (!committed || !await retained()) continue;

    await page.getByRole('button', { name: 'Next Step', exact: true }).click();
    try {
      await mainNsBox.waitFor({ state: 'hidden', timeout: 5000 });
      return;
    } catch (error) {
      // Only retry a rejected step if the same form is still open and lost a
      // value. Never advance a second time on an unrelated validation failure.
      if (error.name !== 'TimeoutError') throw error;
      if (!await mainNsBox.isVisible()) return;
      if (await retained()) {
        await mainNsBox.waitFor({ state: 'hidden', timeout: 10000 });
        return;
      }
    }
  }
  throw new SetupError(`ELM did not retain ${fields.map(([label]) => label).join(', ')}. Check Solution Information.`);
}

export async function resolveComboTrigger(page, arrowSelector, labelName) {
  const combobox = page.getByRole('combobox', { name: labelName }).first();
  if (arrowSelector) {
    const arrow = page.locator(arrowSelector).first();
    await arrow.or(combobox).first().waitFor({ state: 'visible' }).catch(() => {});
    if (await arrow.count() > 0) {
      return arrow;
    }
  } else {
    await combobox.waitFor({ state: 'visible' }).catch(() => {});
  }
  // In SAP UI5 sap.m.ComboBox, clicking the <input role="combobox"> only focuses text;
  // clicking its sibling arrow icon inside the .sapMInputBase/.sapMSlt wrapper opens the popover.
  const siblingArrow = combobox
    .locator('xpath=ancestor::*[contains(@class,"sapMInputBase") or contains(@class,"sapMSlt")][1]')
    .locator('[id$="-arrow"], .sapMInputBaseIcon, .sapMSltArrow');
  if (await siblingArrow.count() > 0) {
    return siblingArrow.first();
  }
  return combobox;
}

/**
 * Select `desiredValue` in a labeled combobox if present and not already showing that value.
 */
async function selectComboIfNeeded(page, labelName, desiredValue) {
  if (!desiredValue) return;
  const combobox = page.getByRole('combobox', { name: labelName });
  if (await combobox.count() === 0) return;
  const first = combobox.first();
  const current = (await first.inputValue().catch(() => first.innerText().catch(() => ''))).trim();
  if (current.toLowerCase() === desiredValue.toLowerCase()) return;
  const trigger = await resolveComboTrigger(page, null, labelName);
  await selectDropdownOption(page, trigger, desiredValue);
}

/**
 * Upload a file to a UI5 FileUploader identified by its label, falling back
 * to the first/last file input for simple test fixtures.
 */
async function setLabeledFileInput(page, labelRegex, filePath, fallback = 'first') {
  const byRole = page.getByRole('button', { name: labelRegex });
  if (await byRole.count() > 0) {
    const isFileInput = await byRole.first().evaluate((el) => el.tagName === 'INPUT' && el.type === 'file').catch(() => false);
    if (isFileInput) {
      await byRole.first().setInputFiles(filePath);
      return;
    }
  }
  const label = page.locator('bdi, label').filter({ hasText: labelRegex }).first();
  if (await label.count() > 0) {
    const followingFile = label.locator('xpath=following::input[@type="file"][1]');
    if (await followingFile.count() > 0) {
      await followingFile.setInputFiles(filePath);
      return;
    }
  }
  const allFiles = page.locator('input[type="file"]');
  const target = fallback === 'last' ? allFiles.last() : allFiles.first();
  await target.setInputFiles(filePath);
}

export async function openDropdown(page, trigger) {
  await trigger.click();
  // SAP UI5 renders Select/ComboBox popups at document root (#sap-ui-static / .sapMPopover)
  // with role="listbox" and role="option", while unit-test fixtures nest a .list inside the trigger.
  const popoverList = page.locator(
    '#sap-ui-static [role="listbox"]:visible, .sapMPopover:visible [role="listbox"], .sapMPopover:visible .sapMSelectList, .sapMPopover:visible .sapMListUl, .sapMDialog:visible [role="listbox"], [role="listbox"]:visible'
  ).last();
  const inlineList = trigger.locator('.list:visible').first();
  await popoverList.or(inlineList).waitFor({ state: 'visible', timeout: 2000 }).catch(() => {});

  if (!(await popoverList.isVisible()) && !(await inlineList.isVisible())) {
    // Fallback for ComboBox inputs when clicking didn't open the popover
    await trigger.press('Alt+ArrowDown').catch(() => {});
    await popoverList.or(inlineList).waitFor({ state: 'visible', timeout: 8000 }).catch(() => {});
  }

  if (await popoverList.isVisible()) {
    return { list: popoverList, mode: 'popover' };
  }
  if (await inlineList.isVisible()) {
    return { list: inlineList, mode: 'inline' };
  }
  return { list: null, mode: 'fallback' };
}

async function readListOptionTexts(list) {
  if (!list) return [];
  for (const locator of [
    list.getByRole('option'),
    list.locator('li'),
    list.locator(':scope > div'),
  ]) {
    const texts = await locator.allInnerTexts().catch(() => []);
    if (texts.length > 0) return texts;
  }
  return [];
}

async function clickDropdownOption(page, { list, mode }, value, { notOfferedMessage, matchPrefixToken = false } = {}) {
  const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = matchPrefixToken ? new RegExp(`^\\s*${escapeRegExp(value)}(?:\\s|$)`) : null;
  let option;
  if (mode === 'popover') {
    option = list.getByRole('option', { name: value, exact: true })
      .or(list.getByText(value, { exact: true }));
    if (pattern) {
      option = option
        .or(list.locator('[role="option"], li').filter({ hasText: pattern }))
        .or(list.getByText(pattern));
    }
    option = option.first();
  } else if (mode === 'inline') {
    option = list.getByText(value, { exact: true });
    if (pattern) {
      option = option.or(list.getByText(pattern));
    }
    option = option.first();
  } else {
    option = page.getByRole('option', { name: value, exact: true });
    if (pattern) {
      option = option.or(page.getByRole('option', { name: pattern }));
    }
    option = option.first();
  }

  if (notOfferedMessage) {
    await option.waitFor({ state: 'visible', timeout: 1000 }).catch(() => {});
    if (await option.count() === 0) {
      throw new SetupError(notOfferedMessage);
    }
  }
  await option.click();
}

/**
 * Click a dropdown trigger and choose an exact option from either a SAP UI5
 * root-level popover listbox or an inline `.list` element.
 */
export async function selectDropdownOption(page, trigger, value, { notOfferedMessage } = {}) {
  const dropdown = await openDropdown(page, trigger);
  await clickDropdownOption(page, dropdown, value, { notOfferedMessage });
}

async function clickDeploymentOperation(page, deployment, menuItemText, { optional = false, log } = {}) {
  const table = page.getByRole('grid', { name: 'All Deployments', exact: true });
  const deploymentCell = table.getByText(deployment, { exact: true }).first();
  await deploymentCell.waitFor({ state: 'visible' });

  // Scope menu detection to visible popup/menu containers so non-menu elements
  // (such as FLP sidebar navigation [role="menuitem"]) cannot satisfy menuOpened,
  // and prefer .last() so newly appended #sap-ui-static menus win over stale ones.
  const openMenu = page.locator('[role="menu"], .sapUiMnu, .sapMPopover').filter({ visible: true });
  const menuItem = openMenu.getByRole('menuitem', { name: menuItemText, exact: true }).filter({ visible: true })
    .or(openMenu.getByText(menuItemText, { exact: true }).filter({ visible: true }))
    .or(page.getByText(menuItemText, { exact: true }).filter({ visible: true }))
    .last();
  const anyMenuItem = openMenu.locator('[role="menuitem"], .sapUiMnuItm').filter({ visible: true }).first();

  for (let attempt = 0; attempt < 3; attempt++) {
    const row = table.locator('tr, [role="row"]').filter({ has: page.getByText(deployment, { exact: true }) }).first();
    const pageOps = page.getByRole('button', { name: 'Operations', exact: true })
      .or(page.getByLabel('Operations', { exact: true }))
      .or(page.locator('button[title="Operations"]'))
      .first();
    if (await row.count() > 0) {
      const rowOps = row.getByRole('button', { name: 'Operations', exact: true })
        .or(row.getByLabel('Operations', { exact: true }))
        .or(row.locator('button[title="Operations"]'))
        .first();
      if (await rowOps.count() > 0) {
        await rowOps.click();
      } else {
        await deploymentCell.click();
        await pageOps.click();
      }
    } else {
      await deploymentCell.click();
      await pageOps.click();
    }

    if (!optional) {
      const appeared = await menuItem.waitFor({ state: 'visible', timeout: 5000 }).then(() => true).catch(() => false);
      if (appeared) {
        await menuItem.click();
        return true;
      }
      continue;
    }

    const menuOpened = await menuItem.or(anyMenuItem).first()
      .waitFor({ state: 'visible', timeout: 5000 })
      .then(() => true)
      .catch(() => false);
    if (!menuOpened) continue;

    let visibleCount = await menuItem.count();
    if (visibleCount === 0) {
      await page.waitForTimeout(200);
      visibleCount = await menuItem.count();
    }
    const enabled = visibleCount > 0 && await menuItem.evaluate((el) => {
      const item = el.closest('[role="menuitem"], .sapUiMnuItm') || el;
      return item.getAttribute('aria-disabled') !== 'true'
        && !item.hasAttribute('disabled')
        && !item.classList.contains('sapUiMnuItmDsbl')
        && !el.classList.contains('sapUiMnuItmDsbl');
    }).catch(() => false);
    if (enabled) {
      await menuItem.click();
      return true;
    }
    if (log) {
      const items = await openMenu.locator('[role="menuitem"], .sapUiMnuItm').filter({ visible: true }).allInnerTexts().catch(() => []);
      const labels = items.map((t) => t.replace(/\s+/g, ' ').trim()).filter(Boolean).slice(0, 8);
      log(`Operations menu for ${deployment} did not offer enabled "${menuItemText}" (visible items: ${labels.join(', ') || 'none'}).`);
    }
    await page.keyboard.press('Escape').catch(() => {});
    return false;
  }

  if (optional) {
    return false;
  }
  await menuItem.click();
  return true;
}

async function waitForEdgeNodesTableLoaded(
  page,
  table,
  clusterName,
  { timeoutMs = 30000, emptySettleMs = 5000, pollMs = 200 } = {},
) {
  const target = table.getByText(clusterName, { exact: true }).first();
  if (await target.isVisible().catch(() => false)) {
    return true;
  }

  // Compatibility fast path for synthetic non-table test fixtures (<div role="grid">).
  if ((await table.locator('tbody').count()) === 0) {
    return (await table.getByText(clusterName, { exact: true }).count()) > 0;
  }

  const search = page.getByRole('searchbox', { name: 'Search by Edge Node name', exact: true }).first();
  const hasSearch = await search.isVisible().catch(() => false);
  if (hasSearch) {
    const currentFilter = await search.inputValue().catch(() => '');
    if (currentFilter) {
      await search.fill('');
      await search.press('Enter');
    }
  }

  const noDataRow = table.locator('tbody tr.sapMListTblRowNoData, tbody tr:has-text("No available data")');
  const dataRows = table
    .locator('tbody tr:not(.sapMListTblRowNoData):has(td)')
    .filter({ hasNotText: /^\s*No available data\s*$/i });
  const listBusy = page
    .locator('.sapMList')
    .filter({ has: table })
    .locator('.sapUiLocalBusyIndicator')
    .or(page.getByRole('region', { name: 'List' }).locator('.sapUiLocalBusyIndicator'))
    .filter({ visible: true });

  const deadline = Date.now() + timeoutMs;
  let emptySince = null;

  while (Date.now() < deadline) {
    if (await target.isVisible().catch(() => false)) {
      return true;
    }

    if ((await listBusy.count()) > 0) {
      emptySince = null;
      await page.waitForTimeout(pollMs);
      continue;
    }

    if ((await dataRows.count()) > 0) {
      if (await target.isVisible().catch(() => false)) {
        return true;
      }
      if (hasSearch || (await search.isVisible().catch(() => false))) {
        await search.fill(clusterName);
        await search.press('Enter');
        const appeared = await target.waitFor({ state: 'visible', timeout: 2000 }).then(() => true, () => false);
        if (appeared) {
          return true;
        }
        await search.fill('');
        await search.press('Enter');
      }
      return (await table.getByText(clusterName, { exact: true }).count()) > 0;
    }

    if ((await noDataRow.count()) > 0) {
      emptySince ??= Date.now();
      if (Date.now() - emptySince >= emptySettleMs) {
        return false;
      }
    } else {
      emptySince = null;
    }

    await page.waitForTimeout(pollMs);
  }

  throw new SetupError('ELM "All Edge Nodes" table did not finish loading within timeout.');
}

async function deploymentsLoaded(table) {
  return await table.isVisible() && await table.getAttribute('aria-busy') !== 'true'
    && await table.getByText(/\d+\.\d+\.\d+/).first().isVisible();
}

// ELM can still be reconciling the node after the CLI has finished. Only
// return "absent" on a loaded node with an actionable Deploy Solution button.
async function waitForDeploymentAction(page, table, {
  deployment, legacyDeployment, nodeUrl, log, timeoutMs = 300000, refreshMs = 15000, pollMs = 1000,
}) {
  const target = nodeUrl || page.url();
  const id = extractElmNodeId(target);
  if (!id) throw new SetupError('Cannot verify the ELM node before deployment.');
  const tab = page.getByRole('tab', { name: 'Deployments', exact: true });
  const button = page.getByRole('button', { name: 'Deploy Solution', exact: true });
  const deadline = Date.now() + timeoutMs;
  let refreshAt = Date.now() + refreshMs;
  let reason = 'waiting for All Deployments';
  let sawDeployment = false;

  while (Date.now() < deadline) {
    if (await elmPages.isSessionExpired(page)) throw new SetupError('ELM session expired.');
    const current = extractElmNodeId(page.url());
    if (current && current !== id) throw new SetupError('ELM switched Edge Nodes before deployment.');
    if (current === id) {
      if (!await table.isVisible() && await tab.isVisible() && await tab.getAttribute('aria-selected') === 'false') {
        await tab.click({ timeout: 5000 });
      }
      if (await deploymentsLoaded(table)) {
        const status = await elmPages.readDeploymentRow(table, deployment, legacyDeployment);
        if (status) return status;
        // A refresh can briefly leave only the ELM row and an enabled Deploy button.
        if (status === undefined) sawDeployment = true;
        if (sawDeployment) {
          reason = 'existing EIC status is incomplete';
        } else if (await button.isVisible() && await button.isEnabled()) {
          return null;
        } else {
          reason = await button.isVisible() ? 'Deploy Solution is disabled' : 'Deploy Solution is missing';
        }
      } else {
        reason = 'waiting for All Deployments';
      }
    } else {
      reason = 'waiting for the original Edge Node';
    }
    if (Date.now() >= refreshAt) {
      log?.(`ELM ${reason}. Refreshing the Edge Node before deployment.`);
      if (current === id) await page.reload({ waitUntil: 'domcontentloaded' });
      else await page.goto(target, { waitUntil: 'domcontentloaded' });
      refreshAt = Date.now() + refreshMs;
    }
    await page.waitForTimeout(pollMs);
  }
  throw new SetupError(`ELM did not become ready for deployment (${reason}). Check the Edge Node and permissions before continuing.`);
}

export const elmPages = {
  async edgeNodeState(page, clusterName, opts = {}) {
    const initMarker = page.getByText('Initialize Edge Node', { exact: true })
      .or(page.getByRole('button', { name: 'Download Kubernetes Resources', exact: true }));
    const deployBtn = page.getByRole('button', { name: 'Deploy Solution', exact: true });
    const deploymentsTab = page.getByRole('tab', { name: 'Deployments', exact: true });
    const configMarker = page.getByText('Configuration', { exact: true });
    const statusLocator = page.locator('div').filter({ hasText: /^Status: / });

    // Check if we're on the list page
    const table = page.getByRole('grid', { name: 'All Edge Nodes', exact: true });
    let tableCount = await table.count();

    if (tableCount === 0 && !page.url().startsWith('about:')) {
      await table
        .or(initMarker.first())
        .or(deployBtn)
        .or(statusLocator.first())
        .waitFor({ state: 'visible', timeout: 10000 })
        .catch(() => {});
      tableCount = await table.count();
    }

    if (tableCount > 0) {
      // Wait for All Edge Nodes table rows to load before concluding the node is absent.
      const nodeExists = await waitForEdgeNodesTableLoaded(page, table, clusterName, opts);
      if (!nodeExists) {
        return 'absent';
      }
      // Node exists in list - open it to check its actual state
      await this.openEdgeNode(page, clusterName);
      if (!page.url().startsWith('about:')) {
        await page.waitForURL(NODE_PAGE_URL, { timeout: 30000 }).catch(() => {});
      }
      // Fall through to check the node page
    }

    // We're on a node page - wait specifically for node detail content before inspecting state
    await initMarker.first()
      .or(deployBtn)
      .or(configMarker.first())
      .or(statusLocator.first())
      .waitFor({ state: 'visible', timeout: 15000 })
      .catch(() => {});

    // Check status text first (e.g. "Status: Not Initialized" -> 'added', "Status: Initializing" -> 'Initializing')
    const statusElements = await statusLocator.all();
    if (statusElements.length > 0) {
      const statusText = await statusElements[0].textContent();
      const status = statusText.replace(/^Status: /, '').trim();
      if (status === 'Not Initialized') {
        return 'added';
      }
      return status;
    }

    // If "Initialize Edge Node" or "Download Kubernetes Resources" is visible (regardless
    // of ARIA role), the node is not initialized yet even if a sidebar "Deployments" tab exists.
    if (await initMarker.first().isVisible()) {
      return 'added';
    }

    if (await deployBtn.isVisible() || await deploymentsTab.isVisible()) {
      return 'initialized';
    }

    return 'added';
  },

  async edgeNodeElmId(page, { timeoutMs = 30000 } = {}) {
    // The node page can still be opening (hash navigation after a save)
    await page.waitForURL(NODE_PAGE_URL, { timeout: timeoutMs }).catch(() => {});
    const id = extractElmNodeId(page.url());
    if (!id) {
      throw new SetupError('Cannot extract ELM node ID from URL.');
    }
    return id;
  },

  edgeNodeId(page, clusterName) {
    notMapped('edgeNodeId');
  },

  async openEdgeNode(page, clusterName) {
    if (/#Shell-home(?:[/?&#]|$)/i.test(page.url())) {
      const tile = page.getByText('Edge Lifecycle Management', { exact: true }).first();
      if (await tile.waitFor({ state: 'visible', timeout: 15000 }).then(() => true, () => false)) {
        await tile.click();
        await page.waitForURL((url) => !/#Shell-home(?:[/?&#]|$)/i.test(url.href), { timeout: 15000 }).catch(() => {});
      }
    }
    const table = page.getByRole('grid', { name: 'All Edge Nodes', exact: true });
    if (!page.url().startsWith('about:')) {
      await table.waitFor({ state: 'visible', timeout: 30000 });
    }
    await waitForEdgeNodesTableLoaded(page, table, clusterName);
    await table.getByText(clusterName, { exact: true }).first().click();
  },

  async addEdgeNode(page, {
    clusterName,
    mainNamespace = 'edgelm',
    restrictedAccess = true,
    monitoringAndLogging = false,
    registry,
    highAvailability = false,
    nodePageTimeoutMs = 120000,
  }) {
    await fillRegistration(page, {
      clusterName,
      mainNamespace,
      restrictedAccess,
      monitoringAndLogging,
      highAvailability,
      registry,
    });
    await page.getByRole('button', { name: 'Add Edge Node', exact: true }).click();
    // ELM saves the node first and only then opens its page (#/clusters/<id>); the flow reads
    // the id from that URL
    try {
      await page.waitForURL(NODE_PAGE_URL, { timeout: nodePageTimeoutMs });
    } catch {
      throw new SetupError('ELM did not open the new Edge Node page after "Add Edge Node"; check in ELM whether the node was added.');
    }
  },

  async downloadElmZip(page, { clusterName, dir }) {
    const confirmBox = page.getByRole('checkbox', { name: 'I confirm that I have' });
    // Check the confirmation box before downloading: clicking Download in the dialog
    // automatically advances ELM to "Set Up Embedded Cloud Connector".
    await setBoxState(
      page,
      confirmBox,
      'I confirm that I have downloaded and applied resources.',
      true,
    );
    await page.getByRole('button', { name: 'Download Kubernetes Resources', exact: true }).click();
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.getByRole('button', { name: 'Download', description: 'Default Action' }).click(),
    ]);
    const filename = download.suggestedFilename();
    const path = join(dir, basename(filename));
    await download.saveAs(path);
    // ELM normally jumps straight to "Set Up Embedded Cloud Connector" after Download;
    // only click Next Step if still on Prerequisites.
    const cloudConnector = page.getByRole('textbox', { name: 'Context Password', exact: true });
    const advanced = await cloudConnector.waitFor({ state: 'visible', timeout: 3000 }).then(() => true, () => false);
    if (!advanced && await confirmBox.isVisible()) {
      await page.getByRole('button', { name: 'Next Step', exact: true }).click();
    }
    return path;
  },

  async setUpCloudConnector(page, { clusterName, kubeconfigFile, password, dir }) {
    const confirmBox = page.getByRole('checkbox', { name: 'I confirm that I have' });
    const passwordBox = page.getByRole('textbox', { name: 'Context Password', exact: true });
    await confirmBox.or(passwordBox).waitFor({ state: 'visible' });
    if (await confirmBox.isVisible()) {
      await setBoxState(
        page,
        confirmBox,
        'I confirm that I have downloaded and applied resources.',
        true,
      );
      await page.getByRole('button', { name: 'Next Step', exact: true }).click();
    }
    await passwordBox.waitFor({ state: 'visible' });
    await page.locator('input[type="file"]').first().waitFor({ state: 'attached' });
    await setLabeledFileInput(page, /^Kubeconfig File/i, kubeconfigFile, 'first');
    await passwordBox.fill(password);
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.getByRole('button', { name: 'Download Bootstrapping File', exact: true }).click(),
    ]);
    const filename = download.suggestedFilename();
    const path = join(dir, basename(filename));
    await download.saveAs(path);
    return path;
  },

  async downloadElmCli(page, { dir, timeoutMs = 300000, log = console.log }) {
    // Click Linux tab to show the download link
    await page.getByText('Linux', { exact: true }).click();

    // Use context-level waitForEvent to handle popups (SAP Download Center)
    try {
      const downloadPromise = page.context().waitForEvent('download', { timeout: timeoutMs });

      const downloadLink = page.getByRole('link', { name: 'Download', exact: true })
        .or(page.locator('a[download^="ELMB00_"]'))
        .first();
      await downloadLink.click();
      log('Complete the Linux x86_64 ELM CLI download in the SAP Software Center popup; it will be cached to tools/elm/ for future runs.');

      const download = await downloadPromise;
      const filename = download.suggestedFilename();
      const path = join(dir, basename(filename));
      await download.saveAs(path);
      return path;
    } catch (error) {
      if (error.message?.includes('Timeout')) {
        throw new SetupError('ELM CLI download timed out. Upload the Linux x86_64 elm binary to tools/elm/ in the bucket.');
      }
      throw error;
    }
  },

  async deployEic(page, { clusterName, cell, log }) {
    const deployBtn = page.getByRole('button', { name: 'Deploy Solution', exact: true });
    await deployBtn.click();

    const nextBtn = page.getByRole('button', { name: 'Next Step', exact: true });
    const propsError = page.getByText('The solution properties cannot be displayed', { exact: false }).first();

    // Handle solution: if provided and not empty, check if it's offered
    if (cell.eic.solution) {
      for (let attempt = 1; attempt <= 2; attempt++) {
        const solutionCombo = await resolveComboTrigger(page, '[id$="--solutionsList-arrow"]', 'Solution');
        await selectDropdownOption(page, solutionCombo, cell.eic.solution, {
          notOfferedMessage: `Solution ${cell.eic.solution} is not offered by ELM.`,
        });
        // Selecting a solution loads versions and Solution Properties asynchronously.
        // If the preselected version is incompatible with the node's Kubernetes version,
        // ELM hides Next Step and renders an error banner instead — wait for either so
        // version selection can still switch to a compatible version below.
        try {
          await nextBtn.or(propsError).first().waitFor({ state: 'visible', timeout: attempt === 1 ? 25000 : 45000 });
          break;
        } catch (error) {
          if (attempt === 2 || error.name !== 'TimeoutError') throw error;
          log?.(`Next Step not visible after selecting solution ${cell.eic.solution}; retrying selection.`);
        }
      }
    }
    // If solution is empty, keep the preselected solution

    // Handle version: if provided and not empty, check if it's offered (or resolve auto/major.minor pair)
    let resolvedVersions = { installVersion: cell.eic.version || '', upgradeVersion: '' };
    if (cell.eic.version) {
      const versionCombo = await resolveComboTrigger(page, '[id$="--versionCombo-arrow"]', 'Version');
      const dropdown = await openDropdown(page, versionCombo);
      if (isAutoVersionSpec(cell.eic.version)) {
        const offered = await readListOptionTexts(dropdown.list);
        resolvedVersions = resolveEicVersionPair(offered, cell.eic.version);
        log?.(`Resolved EIC versions for "${cell.eic.version}": install ${resolvedVersions.installVersion}, upgrade ${resolvedVersions.upgradeVersion}`);
        await clickDropdownOption(page, dropdown, resolvedVersions.installVersion, { matchPrefixToken: true });
      } else {
        await clickDropdownOption(page, dropdown, cell.eic.version, {
          notOfferedMessage: `EIC version ${cell.eic.version} is not offered by ELM.`,
          matchPrefixToken: true,
        });
      }
    }
    // If version is empty, keep the preselected version

    if (cell.eic.solution || cell.eic.version) {
      try {
        await nextBtn.waitFor({ state: 'visible', timeout: await propsError.isVisible() ? 30000 : 60000 });
      } catch (error) {
        if (error.name === 'TimeoutError' && await propsError.isVisible()) {
          throw new SetupError(
            `ELM cannot display Solution Properties for EIC version ${resolvedVersions.installVersion || 'preselected'}. Check Kubernetes version compatibility.`,
          );
        }
        throw error;
      }
    }

    // Commit the deployment name before UI5 redraws the inline namespace form.
    const deploymentName = page.getByRole('textbox', { name: 'Deployment Name', exact: true });
    await deploymentName.fill(cell.deployment);
    await deploymentName.press('Tab');

    // A missing namespace field can mean the inline properties are still
    // loading. Only advance early for a separate, hidden namespace step.
    const name = /^Edge Integration Cell \(main namespace\)[\s:*]*$/i;
    const mainNsBox = page.getByRole('textbox', { name });
    if (await page.getByRole('textbox', { name, includeHidden: true }).count() &&
        !await mainNsBox.isVisible() && !await page.getByText('Solution Properties', { exact: true }).first().isVisible()) {
      await page.getByRole('button', { name: 'Next Step', exact: true }).click();
    }

    await mainNsBox.fill(cell.eic.namespaces.main);
    await page.getByRole('textbox', { name: 'Edge Security Artifact Secrets', exact: true }).fill(cell.eic.namespaces.secrets);
    await page.getByRole('textbox', { name: 'Edge Local Authorization', exact: true }).fill(cell.eic.namespaces.ela);

    // Set shared file system BEFORE filling Virtual Host / Key Alias: toggling the checkbox
    // re-renders Solution Properties in UI5 and clears previously entered text fields.
    const sharedFsCheckbox = await resolveLabeledCheckbox(page, 'Enable Shared File System');
    const shared = Boolean(cell.eic.sharedFsStorageClass);
    await setBoxState(page, sharedFsCheckbox, 'Enable Shared File System', shared);
    if (shared) {
      await page.getByRole('textbox', { name: /Shared File System Storage/i }).first().fill(cell.eic.sharedFsStorageClass);
    }

    await advanceSolutionProperties(page, cell.eic, mainNsBox, log);

    // Step 2: Dependencies -> Step 3: Services
    await page.getByRole('button', { name: 'Next Step', exact: true }).click();

    const servicesNsBox = page.getByRole('textbox', { name: 'Edge Integration Cell Services (main namespace)', exact: true })
      .or(page.getByRole('textbox', { name: 'Edge Integration Cell', exact: true }))
      .first();
    await servicesNsBox.waitFor({ state: 'visible', timeout: 30000 });
    await page.getByRole('textbox', { name: 'Deployment Name', exact: true }).fill(cell.eic.servicesDeployment);
    await servicesNsBox.fill(cell.eic.namespaces.services);

    const datastoreType = cell.services.datastore.type;
    if (datastoreType === 'internal') {
      // Keep both optional storage classes at the cluster default.
      for (const label of ['Database Type', 'Datastore Type']) {
        await page.getByRole('combobox', { name: label }).first().waitFor({ state: 'visible' });
        await selectComboIfNeeded(page, label, 'Internal');
      }
    } else {
      const isRedis = datastoreType === 'redis';
      const prefix = isRedis ? 'Redis' : 'Valkey';

      // Select Database Type and Datastore Type first so PostgreSQL and Valkey/Redis fields render.
      await selectComboIfNeeded(page, 'Database Type', 'PostgreSQL');
      await selectComboIfNeeded(page, 'Datastore Type', prefix);

      // PostgreSQL fields
      await page.getByRole('textbox', { name: 'PostgreSQL Hostname', exact: true }).fill(cell.services.postgres.host);
      await page.getByRole('textbox', { name: 'PostgreSQL Port', exact: true }).fill(cell.services.postgres.port);
      await page.getByRole('textbox', { name: 'PostgreSQL DB Name', exact: true }).fill(cell.services.postgres.database);
      await page.getByRole('textbox', { name: 'PostgreSQL Username', exact: true }).fill(cell.services.postgres.username);
      await page.getByRole('textbox', { name: 'PostgreSQL Password', exact: true }).fill(cell.services.postgres.password);
      await setLabeledFileInput(page, /PostgreSQL TLS Root Certificate/i, cell.files.postgresCA, 'first');

      // Redis/Valkey fields
      await page.getByRole('textbox', { name: new RegExp(`^${prefix} Address(?:es)?$`) }).first().fill(cell.services.datastore.address);
      if (cell.services.datastore.mode) {
        await selectComboIfNeeded(page, `${prefix} Mode`, cell.services.datastore.mode);
      }
      if (cell.services.datastore.username) {
        await page.getByRole('textbox', { name: `${prefix} Username`, exact: true }).fill(cell.services.datastore.username);
      }
      await page.getByRole('textbox', { name: `${prefix} Password`, exact: true }).fill(cell.services.datastore.password);
      await setLabeledFileInput(page, new RegExp(`${prefix} TLS Certificate`, 'i'), cell.files.redisCA, 'last');
      await page.getByRole('textbox', { name: `${prefix} Server Name`, exact: true }).fill(cell.services.datastore.serverName);
    }

    // Step 4: Gateways
    await page.getByRole('button', { name: 'Next Step', exact: true }).click();
    await servicesNsBox.waitFor({ state: 'hidden', timeout: 15000 });

    const gatewaysNsBox = page.getByRole('textbox', { name: 'IstioGateways (main namespace)', exact: true });
    await gatewaysNsBox.waitFor({ state: 'visible', timeout: 30000 });
    await page.getByRole('textbox', { name: 'Deployment Name', exact: true }).fill(cell.eic.gatewaysDeployment);
    await gatewaysNsBox.fill(cell.eic.namespaces.gateways);

    await selectComboIfNeeded(page, 'Ingress Service Type', 'LoadBalancer');

    // Check Client IP Preservation before selecting Load Balancer Provider in case toggling re-renders Properties.
    const clientIpPreservation = cell.eic.clientIpPreservation ?? true;
    const clientIpLabel = page.locator('bdi, label').filter({ hasText: /Client IP Preservation/i }).first();
    const clientIpRole = page.getByRole('checkbox', { name: /Client IP Preservation/i }).first();
    if (await clientIpRole.isVisible().catch(() => false) || await clientIpLabel.isVisible().catch(() => false)) {
      const clientIpCheckbox = await resolveLabeledCheckbox(page, 'Client IP Preservation');
      await setBoxState(page, clientIpCheckbox, 'Client IP Preservation', clientIpPreservation);
    }

    await selectComboIfNeeded(page, 'Load Balancer Provider', cell.eic.loadBalancerProvider || 'Other');

    // Final step: Review -> Deploy
    await page.getByRole('button', { name: 'Next Step', exact: true }).click();
    await gatewaysNsBox.waitFor({ state: 'hidden', timeout: 15000 });
    await page.getByRole('button', { name: 'Deploy', description: 'Default Action' })
      .or(page.getByRole('button', { name: 'Deploy', exact: true }))
      .first()
      .click();
    return resolvedVersions;
  },

  async downloadEicZip(page, { clusterName, deployment, dir }) {
    await clickDeploymentOperation(page, deployment, 'Download Kubernetes Resources');

    // Click Download button and wait for download
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.getByRole('button', { name: 'Download', description: 'Default Action' })
        .or(page.getByRole('button', { name: 'Download', exact: true }))
        .first()
        .click(),
    ]);

    const filename = download.suggestedFilename();
    const path = join(dir, basename(filename));
    await download.saveAs(path);
    return path;
  },

  async resumeEicDeployment(page, { clusterName, deployment }) {
    await clickDeploymentOperation(page, deployment, 'Resume Operation');

    // Click Resume button
    await page.getByRole('button', { name: 'Resume', exact: true }).click();
  },

  async eicDeploymentStatus(page, options) {
    const { deployment, legacyDeployment, beforeDeploy } = options;
    const table = page.getByRole('grid', { name: 'All Deployments', exact: true });
    if (beforeDeploy) return waitForDeploymentAction(page, table, options);
    if (!page.url().startsWith('about:')) {
      await table.waitFor({ state: 'visible', timeout: 15000 }).catch(() => {});
      await table.getByText(/\d+\.\d+\.\d+/).first().waitFor({ state: 'visible', timeout: 10000 }).catch(() => {});
    }
    // UI5 can render the operation separately from the version on every reload,
    // including the checks before bundle reuse, Resume, upgrade and removal.
    const deadline = Date.now() + (options.timeoutMs ?? 15000);
    for (;;) {
      // Teardown uses null as proof that the deployment has been removed.
      if (!legacyDeployment || await deploymentsLoaded(table)) {
        const status = await elmPages.readDeploymentRow(table, deployment, legacyDeployment);
        if (status !== undefined) return status;
      }
      if (Date.now() >= deadline) {
        throw new SetupError(`ELM did not show Last Operation Status for ${deployment}. Check the deployment before continuing.`);
      }
      await page.waitForTimeout(options.pollMs ?? 250);
    }
  },

  async readDeploymentRow(table, deployment, legacyDeployment) {
    const trLocator = table.locator('tr');
    const allRows = (await trLocator.count()) > 0
      ? await trLocator.evaluateAll((rows) => {
          const groups = [];
          for (const tr of rows) {
            const text = (tr.innerText || '').trim();
            if (!text) continue;
            const isPopin = (tr.classList.contains('sapMListTblSubRow') || /Last\s+Operation\s+Status/i.test(text))
              && !/\d+\.\d+\.\d+/.test(text);
            if (isPopin && groups.length > 0) {
              groups[groups.length - 1] += `\n${text}`;
            } else {
              groups.push(text);
            }
          }
          return groups;
        })
      : await table.locator('div').allInnerTexts();

    // Both names use the same namespaces. Never create a second deployment,
    // operate on the old shared runtime, or remove its Edge Node on a rerun.
    if (legacyDeployment && allRows.some(row => row.split(/\s+/).some(name =>
      name === legacyDeployment || name === `${legacyDeployment}-services` || name === `${legacyDeployment}-gateways`))) {
      throw new SetupError(`Found legacy EIC ${legacyDeployment} on this Edge Node. Resolve it in ELM before using ${deployment}.`);
    }

    for (const rowText of allRows) {
      // Match deployment name exactly - use hyphen-aware boundaries to prevent pr-1-eic-1 matching pr-1-eic-1-services or pr-1-eic-10
      const escapedDeployment = deployment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const deploymentPattern = new RegExp(`(?<![\\w-])${escapedDeployment}(?![\\w-])`);
      if (deploymentPattern.test(rowText)) {
        // Parse the row text to extract status, operation, and version
        // Format: "Running Object Status Entry successfully validated pr-1-eic-1 8.48.16 ... Last Operation Status : Successful"
        // or: "Initial Object Status pr-1-eic-1 8.48.16 ..."
        // or UI5 sap.m.Table + .sapMListTblSubRow popin: "pr-176-eic\t8.49.18\nLast Operation Status\nPrepared"
        const versionMatch = rowText.match(/(\d+\.\d+\.\d+)/);
        if (!versionMatch) return undefined;
        const runtime = rowText.match(/^(\w+)\s+Object Status/)?.[1];
        // Object Status describes the runtime. In particular a Running EIC
        // can have a failed operation. Prefer the popin label, then the
        // operation column after the version, never a word in the name/icon.
        const labeled = rowText.match(/Last\s+Operation\s+Status\s*:?\s*([^\t\r\n]*)/i);
        let operation = labeled?.[1].trim();
        if (!labeled) {
          const columns = rowText.slice(versionMatch.index + versionMatch[0].length);
          operation = columns.match(/\b(Initial|Prepared|Pending|Successful|In Progress|Running|Failed)\b/i)?.[1];
          // Older ELM layouts expose only the initial preparation state.
          if (!operation && (runtime === 'Initial' || runtime === 'Prepared')) operation = runtime;
        }
        // A matching row with no operation yet must never trigger a second deployment.
        if (!operation) return undefined;
        return { operation, status: runtime ?? operation, version: versionMatch[1] };
      }
    }

    return null;
  },

  async upgradeEic(page, { clusterName, deployment, legacyDeployment, version, log }) {
    const currentStatus = await elmPages.eicDeploymentStatus(page, { clusterName, deployment, legacyDeployment });
    if (!isAutoVersionSpec(version) && currentStatus?.operation === 'Successful' && currentStatus?.version) {
      const cmp = compareReleaseVersions(currentStatus.version, version);
      if (cmp !== null && cmp >= 0) {
        log?.(`EIC deployment ${deployment} is already at version ${currentStatus.version} (>= target ${version}); skipping upgrade.`);
        return null;
      }
    }

    const opened = await clickDeploymentOperation(page, deployment, 'Upgrade', { optional: true, log });
    if (!opened) {
      log?.(`ELM offers no enabled Upgrade action for EIC deployment ${deployment}; skipping upgrade.`);
      return null;
    }

    const isMockPage = page.url().startsWith('about:');
    const waitTimeout = isMockPage ? 3000 : 30000;
    const legacyVersionList = page.locator('[id$="--versionsListUpgrade-list"]').first();
    const versionCombo = page.getByRole('combobox', { name: 'Version', exact: true }).first();
    await legacyVersionList.or(versionCombo).waitFor({ state: 'visible', timeout: waitTimeout }).catch(() => {});

    const closeUpgradeDialog = async (dropdownOpen) => {
      if (dropdownOpen) {
        await page.keyboard.press('Escape').catch(() => {});
      }
      const cancelBtn = page.getByRole('button', { name: 'Cancel', exact: true }).first();
      if (await cancelBtn.isVisible().catch(() => false)) {
        await cancelBtn.click().catch(() => {});
      }
    };

    let targetVersion = version;
    const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (await legacyVersionList.isVisible().catch(() => false)) {
      if (isAutoVersionSpec(version)) {
        const offered = await readListOptionTexts(legacyVersionList);
        const sorted = sortReleaseVersionsDesc(offered, version);
        if (sorted.length === 0) {
          await closeUpgradeDialog(false);
          log?.(`No release EIC versions matching "${version}" are offered by ELM for ${deployment}; skipping upgrade.`);
          return null;
        }
        targetVersion = sorted[0];
        if (currentStatus?.version) {
          const cmp = compareReleaseVersions(currentStatus.version, targetVersion);
          if (cmp !== null && cmp >= 0) {
            await closeUpgradeDialog(false);
            log?.(`EIC deployment ${deployment} is already at version ${currentStatus.version} (>= highest offered ${targetVersion} for "${version}"); skipping upgrade.`);
            return null;
          }
        }
        log?.(`Resolved EIC upgrade version for "${version}": ${targetVersion}`);
      }
      const versionPattern = new RegExp(`^\\s*${escapeRegExp(targetVersion)}(?:\\s|$)`);
      const versionOption = legacyVersionList.getByRole('option', { name: versionPattern })
        .or(legacyVersionList.getByText(versionPattern))
        .first();
      if (await versionOption.count() === 0) {
        throw new SetupError(`EIC version ${targetVersion} is not offered by ELM.`);
      }
      await versionOption.click();
    } else {
      const versionTrigger = await resolveComboTrigger(
        page,
        '[id$="--versionsListUpgrade"] .sapMComboBoxBase [id$="-arrow"]',
        'Version',
      );
      const dropdown = await openDropdown(page, versionTrigger);
      if (isAutoVersionSpec(version)) {
        const offered = await readListOptionTexts(dropdown.list);
        const sorted = sortReleaseVersionsDesc(offered, version);
        if (sorted.length === 0) {
          await closeUpgradeDialog(true);
          log?.(`No release EIC versions matching "${version}" are offered by ELM for ${deployment}; skipping upgrade.`);
          return null;
        }
        targetVersion = sorted[0];
        if (currentStatus?.version) {
          const cmp = compareReleaseVersions(currentStatus.version, targetVersion);
          if (cmp !== null && cmp >= 0) {
            await closeUpgradeDialog(true);
            log?.(`EIC deployment ${deployment} is already at version ${currentStatus.version} (>= highest offered ${targetVersion} for "${version}"); skipping upgrade.`);
            return null;
          }
        }
        log?.(`Resolved EIC upgrade version for "${version}": ${targetVersion}`);
      }
      const versionPattern = new RegExp(`^\\s*${escapeRegExp(targetVersion)}(?:\\s|$)`);
      const versionOption = dropdown.list.locator('[role="option"], li')
        .filter({ hasText: versionPattern })
        .or(dropdown.list.getByText(versionPattern))
        .first();
      if (await versionOption.count() === 0) {
        await page.keyboard.press('Escape').catch(() => {});
        throw new SetupError(`EIC version ${targetVersion} is not offered by ELM.`);
      }
      await versionOption.click();
    }

    const nextBtn = page.getByRole('button', { name: 'Next Step', exact: true }).first();
    const upgradeBtn = page.getByRole('button', { name: 'Upgrade', description: 'Default Action' })
      .or(page.getByRole('button', { name: 'Upgrade', exact: true }))
      .first();

    // Selecting a target version in live UI5 reveals/enables Next Step across the 5 tabs.
    await nextBtn.or(upgradeBtn).waitFor({ state: 'visible', timeout: waitTimeout }).catch(() => {});

    for (let step = 0; step < 6; step += 1) {
      const nextReady = (await nextBtn.isVisible().catch(() => false))
        && (await nextBtn.isEnabled().catch(() => false));
      if (nextReady) {
        await nextBtn.click();
        if (!isMockPage) {
          await page.waitForTimeout(250);
        }
        continue;
      }
      const upgradeReady = (await upgradeBtn.isVisible().catch(() => false))
        && (await upgradeBtn.isEnabled().catch(() => false));
      if (upgradeReady) {
        break;
      }
      if (isMockPage) {
        break;
      }
      await page.waitForTimeout(300);
    }

    await upgradeBtn.waitFor({ state: 'visible', timeout: waitTimeout });
    if (!(await upgradeBtn.isEnabled().catch(() => false))) {
      throw new SetupError(`Upgrade button remained disabled for EIC version ${targetVersion}.`);
    }
    await upgradeBtn.click();
    if (!isMockPage) {
      await upgradeBtn.waitFor({ state: 'hidden', timeout: 15000 }).catch(() => {});
    }
    return targetVersion;
  },

  async deleteEicDeployment(page, { clusterName, deployment }) {
    await clickDeploymentOperation(page, deployment, 'Delete');

    // Confirm deletion with the Delete button
    await page.getByRole('button', { name: 'Delete', exact: true }).click();
  },

  async removeEdgeNode(page, { clusterName, listUrl, pollMs = 5000, timeoutMs = 15 * 60 * 1000 }) {
    await page.getByRole('button', { name: 'Remove', exact: true }).first().click();
    const nameFallback = page.getByRole('textbox', { name: /^Edge Node Name[\s:*]*$/i })
      .or(page.getByPlaceholder(/Enter Edge Node name/i));
    const dialog = page.locator('dialog, [role="dialog"], [role="alertdialog"], .sapMDialog')
      .filter({ has: nameFallback })
      .filter({ visible: true })
      .first();
    await dialog.waitFor({ state: 'visible', timeout: 15000 });
    const name = dialog.getByRole('textbox', { name: /^Edge Node Name[\s:*]*$/i })
      .or(dialog.getByPlaceholder(/Enter Edge Node name/i))
      .first();
    await name.click();
    await name.fill(clusterName);
    const confirmBtn = dialog.getByRole('button', { name: 'Remove', exact: true }).first();
    if (!(await confirmBtn.isEnabled().catch(() => false))) {
      await name.press('Tab').catch(() => {});
    }
    if (!(await confirmBtn.isEnabled().catch(() => false))) {
      await name.click();
      await name.fill('');
      await name.pressSequentially(clusterName, { delay: 20 });
      await name.press('Tab').catch(() => {});
    }
    await confirmBtn.click();
    await dialog.waitFor({ state: 'hidden', timeout: 30000 });

    const table = page.getByRole('grid', { name: 'All Edge Nodes', exact: true });
    const deadline = Date.now() + Math.min(timeoutMs, 15 * 60 * 1000);
    const isMockPage = page.url().startsWith('about:');
    do {
      if (listUrl && page.url() !== listUrl) {
        if (isMockPage) {
          await page.goto(listUrl);
        } else {
          await page.goto(listUrl, { waitUntil: 'domcontentloaded' });
          const visible = await table.waitFor({ state: 'visible', timeout: Math.min(5000, Math.max(1, deadline - Date.now())) }).then(() => true, () => false);
          if (!visible) {
            await page.reload({ waitUntil: 'domcontentloaded' });
          }
        }
      }
      await table.waitFor({ state: 'visible', timeout: Math.max(1, deadline - Date.now()) });
      // A table shell without a body can appear before ELM has loaded its rows.
      await table.locator('tbody').first().waitFor({ state: 'attached', timeout: Math.max(1, deadline - Date.now()) });
      if (!await waitForEdgeNodesTableLoaded(page, table, clusterName, { timeoutMs: deadline - Date.now() })) return;
      if (Date.now() + pollMs >= deadline) break;
      await page.waitForTimeout(pollMs);
      await page.reload();
    } while (Date.now() < deadline);
    throw new SetupError('Edge Node is still listed after Remove. Cluster teardown is blocked.');
  },

  async waitForEdgeNodeAvailable(page, { clusterName, pollMs = 20000, timeoutMs = 15 * 60 * 1000, log }) {
    const deadline = Date.now() + timeoutMs;
    const isMockPage = page.url().startsWith('about:');
    let lastStatusKey = null;
    for (;;) {
      const table = page.getByRole('grid', { name: 'All Deployments', exact: true });
      if (!isMockPage) {
        await table.waitFor({ state: 'visible', timeout: Math.min(20000, Math.max(1000, deadline - Date.now())) }).catch(() => {});
        await table.getByText(/\d+\.\d+\.\d+/).first().waitFor({ state: 'visible', timeout: Math.min(10000, Math.max(1000, deadline - Date.now())) }).catch(() => {});
      }
      const available = await page.getByText(/Status:\s*Available/i).first().isVisible().catch(() => false)
        || (await page.locator('div, section, td').filter({ hasText: /^Status\b/i }).filter({ hasText: /\bAvailable\b/i }).first().isVisible().catch(() => false))
        || (await page.getByText('Available', { exact: true }).first().isVisible().catch(() => false));
      const elmStatus = (await table.isVisible().catch(() => false))
        ? await elmPages.readDeploymentRow(table, 'Edge Lifecycle Management').catch(() => undefined)
        : undefined;
      if (available && elmStatus?.operation === 'Successful') {
        log?.(`Edge Node ${clusterName} is Available (Edge Lifecycle Management ${elmStatus.version}).`);
        return elmStatus;
      }
      const statusKey = `available=${available}, elm=${elmStatus?.operation ?? 'pending'}`;
      if (statusKey !== lastStatusKey) {
        log?.(`Waiting for Edge Node ${clusterName} to become Available (${statusKey}).`);
        lastStatusKey = statusKey;
      }
      if (Date.now() >= deadline) {
        throw new SetupError(`Edge Node ${clusterName} did not reach Available with a Successful Edge Lifecycle Management deployment within timeout.`);
      }
      await page.waitForTimeout(isMockPage ? Math.min(pollMs, 100) : pollMs);
      if (!isMockPage && typeof page.reload === 'function') {
        await page.reload({ waitUntil: 'domcontentloaded' });
      }
    }
  },

  async deploySimpleSolution(page, { solution, version = 'auto', deploymentName, tagTitle = 'Smoke Test', log }) {
    await page.getByRole('button', { name: 'Deploy Solution', exact: true }).click();
    const isMockPage = page.url().startsWith('about:');
    const waitTimeout = isMockPage ? 3000 : 30000;
    const nameBox = page.getByRole('textbox', { name: /^(Deployment Name|Title)[\s:*]*$/i }).first();
    const tagTitlePattern = /^Tag Title[\s:*]*$/i;
    const tagTitleBox = page.getByRole('textbox', { name: tagTitlePattern })
      .or(page.locator('.sapUiFormResGridLbl, label, bdi').filter({ hasText: tagTitlePattern })
        .locator('xpath=following::input[not(@type="hidden")][1]'))
      .filter({ visible: true })
      .first();

    const initialName = (await nameBox.isVisible().catch(() => false))
      ? await nameBox.inputValue().catch(() => '')
      : '';

    if (solution) {
      const solutionCombo = await resolveComboTrigger(page, '[id$="--solutionsList-arrow"]', 'Solution');
      await selectDropdownOption(page, solutionCombo, solution, {
        notOfferedMessage: `Solution ${solution} is not offered by ELM.`,
      });
      if (!isMockPage) {
        const settleDeadline = Date.now() + 10000;
        const fallbackUntil = Date.now() + 1500;
        while (Date.now() < settleDeadline) {
          if (await tagTitleBox.isVisible().catch(() => false)) break;
          const currentName = (await nameBox.isVisible().catch(() => false))
            ? await nameBox.inputValue().catch(() => '')
            : '';
          if (currentName && currentName !== initialName) break;
          if (Date.now() >= fallbackUntil) break;
          await page.waitForTimeout(150);
        }
        await page.waitForTimeout(300);
      }
    }

    let resolvedVersions = { installVersion: version || '', upgradeVersion: '' };
    if (version) {
      const versionCombo = await resolveComboTrigger(page, '[id$="--versionCombo-arrow"]', 'Version');
      const dropdown = await openDropdown(page, versionCombo);
      if (isAutoVersionSpec(version)) {
        const offered = await readListOptionTexts(dropdown.list);
        const sorted = sortReleaseVersionsDesc(offered, version);
        if (sorted.length === 0) {
          await page.keyboard.press('Escape').catch(() => {});
          throw new SetupError(`No release versions matching ${version} are offered for ${solution || 'selected solution'}.`);
        }
        if (sorted.length >= 2) {
          resolvedVersions = { installVersion: sorted[1], upgradeVersion: sorted[0] };
          log?.(`Resolved ${solution || 'solution'} versions: install ${sorted[1]}, upgrade ${sorted[0]}.`);
        } else {
          resolvedVersions = { installVersion: sorted[0], upgradeVersion: '' };
          log?.(`Only one release version (${sorted[0]}) offered for ${solution || 'solution'}; upgrade will be skipped.`);
        }
        await clickDropdownOption(page, dropdown, resolvedVersions.installVersion, { matchPrefixToken: true });
      } else {
        await clickDropdownOption(page, dropdown, version, {
          notOfferedMessage: `Version ${version} is not offered for ${solution || 'selected solution'}.`,
          matchPrefixToken: true,
        });
      }
      if (!isMockPage) await page.waitForTimeout(300);
    }

    if (deploymentName && await nameBox.isVisible().catch(() => false)) {
      await nameBox.fill(deploymentName);
      await nameBox.press('Tab').catch(() => {});
    }

    if (tagTitle && await tagTitleBox.isVisible().catch(() => false)) {
      await tagTitleBox.click();
      await tagTitleBox.fill(tagTitle);
      await tagTitleBox.press('Tab').catch(() => {});
    }

    const nextBtn = page.getByRole('button', { name: 'Next Step', exact: true }).first();
    const deployBtn = page.getByRole('button', { name: 'Deploy', description: 'Default Action' })
      .or(page.getByRole('button', { name: 'Deploy', exact: true }))
      .first();

    for (let step = 0; step < 5; step += 1) {
      const deployReady = (await deployBtn.isVisible().catch(() => false))
        && (await deployBtn.isEnabled().catch(() => false));
      if (deployReady) break;
      const nextReady = (await nextBtn.isVisible().catch(() => false))
        && (await nextBtn.isEnabled().catch(() => false));
      if (nextReady) {
        await nextBtn.click();
        if (!isMockPage) await page.waitForTimeout(250);
        continue;
      }
      if (isMockPage) break;
      await page.waitForTimeout(300);
    }

    await deployBtn.waitFor({ state: 'visible', timeout: waitTimeout });
    await deployBtn.click();
    if (!isMockPage) {
      await deployBtn.waitFor({ state: 'hidden', timeout: 15000 }).catch(() => {});
    }
    return resolvedVersions;
  },

  async upgradeSimpleSolution(page, { deployment, version = 'auto', log }) {
    const resolved = await elmPages.upgradeEic(page, { deployment, version, log });
    if (resolved === null) return null;

    // ELM shows a Warning confirmation dialog ("will be shut down automatically ... Yes / No").
    const isMockPage = page.url().startsWith('about:');
    const yesBtn = page.locator('dialog:visible, [role="dialog"]:visible, [role="alertdialog"]:visible, .sapMDialog:visible')
      .getByRole('button', { name: 'Yes', exact: true })
      .or(page.getByRole('button', { name: 'Yes', exact: true }))
      .first();
    const shown = await yesBtn.waitFor({ state: 'visible', timeout: isMockPage ? 1500 : 8000 }).then(() => true, () => false);
    if (shown) {
      await yesBtn.click();
    }
    return resolved;
  },

  async checkMonitoringQuickLinks(page, { expectAvailable, checkDashboards = false, log }) {
    const isMockPage = page.url().startsWith('about:');
    if (!isMockPage) {
      const headerReady = await page.getByText(/Quick Links:/i).first()
        .waitFor({ state: 'visible', timeout: 20000 })
        .then(() => true, () => false);
      if (!headerReady) {
        throw new SetupError('Quick Links section is not visible yet.');
      }
    }
    const monitoringLink = page.getByRole('link', { name: 'Monitoring', exact: true }).first();
    const loggingLink = page.getByRole('link', { name: 'Logging', exact: true }).first();
    const notAvailable = page.getByText('Not Available', { exact: true }).first();

    const hasMonitoring = await monitoringLink.isVisible().catch(() => false);
    const hasLogging = await loggingLink.isVisible().catch(() => false);

    if (!expectAvailable) {
      if (hasMonitoring || hasLogging) {
        throw new SetupError('Expected Monitoring and Logging quick links to be hidden when disabled.');
      }
      const hiddenText = await notAvailable.isVisible().catch(() => false);
      if (!hiddenText) {
        log?.('Monitoring/Logging quick links are absent (Quick Links: Not Available text not explicitly shown).');
      }
      return { available: false };
    }

    if (!hasMonitoring || !hasLogging) {
      throw new SetupError(`Expected Monitoring and Logging quick links to be visible (Monitoring=${hasMonitoring}, Logging=${hasLogging}).`);
    }

    if (checkDashboards) {
      const results = [];
      for (const [label, link] of [['Monitoring', monitoringLink], ['Logging', loggingLink]]) {
        const context = page.context();
        const popupPromise = context.waitForEvent('page', { timeout: 10000 }).catch(() => null);
        await link.click();
        const popup = await popupPromise;
        if (!popup) {
          log?.(`Clicked ${label} quick link; no popup tab was opened.`);
          results.push({ label, opened: false });
          continue;
        }
        try {
          await popup.waitForLoadState('domcontentloaded', { timeout: 20000 }).catch(() => {});
          const url = popup.url();
          const bodyText = await popup.locator('body').innerText().catch(() => '');
          if (/^chrome-error:\/\//i.test(url) || /\b(502 Bad Gateway|503 Service Unavailable|504 Gateway Time-out)\b/i.test(bodyText)) {
            throw new SetupError(`${label} dashboard link failed to load (${url}).`);
          }
          log?.(`${label} quick link opened cleanly.`);
          results.push({ label, opened: true });
        } finally {
          await popup.close().catch(() => {});
          await page.bringToFront?.().catch(() => {});
        }
      }
      return { available: true, dashboards: results };
    }

    return { available: true };
  },

  async modifyElmMonitoringAndLogging(page, { enabled, storageClass, log }) {
    const targetEnabled = Boolean(enabled);
    const isMockPage = page.url().startsWith('about:');
    const trackMeta = !isMockPage && typeof page.on === 'function' && typeof page.off === 'function';
    const metaUrlPattern = /\/api\/v1\/instances\/\d+(?:\/requestUpdate\/[^?#]+)?(?:[?#]|$)/i;
    const requestUpdatePattern = /\/requestUpdate\//i;
    let sawInstanceMeta = false;
    let sawRequestUpdate = false;
    let requestUpdateDone = false;
    let requestUpdateStatus = null;
    let inFlightMeta = 0;
    const isTrackedMetaGet = (req) => req?.method?.() === 'GET'
      && (metaUrlPattern.test(req.url()) || requestUpdatePattern.test(req.url()));
    const onMetaRequest = (req) => {
      if (!isTrackedMetaGet(req)) return;
      sawInstanceMeta = true;
      if (requestUpdatePattern.test(req.url())) sawRequestUpdate = true;
      inFlightMeta += 1;
    };
    const onMetaResponse = (res) => {
      const req = res?.request?.();
      if (!isTrackedMetaGet(req)) return;
      inFlightMeta = Math.max(0, inFlightMeta - 1);
      if (requestUpdatePattern.test(res.url())) {
        requestUpdateStatus = res.status();
        if (requestUpdateStatus >= 200 && requestUpdateStatus < 400) {
          requestUpdateDone = true;
        }
      }
    };
    const onMetaFailed = (req) => {
      if (!isTrackedMetaGet(req)) return;
      inFlightMeta = Math.max(0, inFlightMeta - 1);
    };
    if (trackMeta) {
      page.on('request', onMetaRequest);
      page.on('response', onMetaResponse);
      page.on('requestfailed', onMetaFailed);
    }

    let scope;
    let checkbox;
    let hasUi5Wrapper = false;
    try {
      const opened = (await clickDeploymentOperation(page, 'Edge Lifecycle Management', 'Modify Configuration', { optional: true, log }))
        || (await clickDeploymentOperation(page, 'Edge Lifecycle Management', 'Modify', { optional: true, log }));
      if (!opened) {
        await clickDeploymentOperation(page, 'Edge Lifecycle Management', 'Edit', { log });
      }

      const waitTimeout = isMockPage ? 3000 : 30000;
      const dialog = page.locator('dialog:visible, [role="dialog"]:visible, .sapMDialog:visible').last();
      const monByRole = page.getByRole('checkbox', { name: /Monitoring/i }).first();
      const monByLabel = page.locator('bdi, label').filter({ hasText: /Monitoring/i }).first();
      await dialog.or(monByRole).or(monByLabel).first().waitFor({ state: 'visible', timeout: waitTimeout });
      scope = (await dialog.count()) > 0 ? dialog : page;
      await scope.getByRole('checkbox', { name: /Monitoring/i })
        .or(scope.locator('bdi, label').filter({ hasText: /Monitoring/i }))
        .first()
        .waitFor({ state: 'visible', timeout: waitTimeout });
      const rawCheckbox = await resolveLabeledCheckbox(scope, 'Monitoring', { allowFallbackFirst: false });
      // Prefer the outer SAP UI5 .sapMCb control so clicking fires its tap handler and updates the
      // UI5 model, rather than flipping only the nested <input type="checkbox">.
      const ui5Checkbox = rawCheckbox
        .locator('xpath=ancestor-or-self::*[contains(concat(" ", normalize-space(@class), " "), " sapMCb ")][1]');
      hasUi5Wrapper = (await ui5Checkbox.count()) > 0;
      checkbox = hasUi5Wrapper ? ui5Checkbox : rawCheckbox;
      await checkbox.waitFor({ state: 'visible', timeout: waitTimeout });

      // On live UI5, Modify Configuration renders Version and the checkbox immediately
      // while asynchronously fetching /instances/<id> and /requestUpdate/... metadata.
      if (!isMockPage) {
        const formInputs = scope.locator('input[type="text"], input:not([type])');
        const loadDeadline = Date.now() + 10000;
        while (Date.now() < loadDeadline) {
          const hasPopulated = await formInputs
            .evaluateAll((els) => els.some((el) => (el.value || '').trim().length > 0))
            .catch(() => false);
          if (hasPopulated) break;
          await page.waitForTimeout(150);
        }
        const busyIndicators = scope.locator('.sapUiLocalBusyIndicator')
          .or(page.locator('#sap-ui-static .sapUiLocalBusyIndicator'))
          .filter({ visible: true });
        const busyDeadline = Date.now() + 15000;
        while (Date.now() < busyDeadline) {
          if ((await busyIndicators.count().catch(() => 0)) === 0) break;
          await page.waitForTimeout(150);
        }
        if (trackMeta) {
          if (!sawInstanceMeta) {
            const detectDeadline = Date.now() + 1000;
            while (!sawInstanceMeta && Date.now() < detectDeadline) {
              await page.waitForTimeout(100);
            }
          }
          if (sawInstanceMeta) {
            const metaDeadline = Date.now() + 20000;
            while (!(requestUpdateDone && inFlightMeta === 0) && Date.now() < metaDeadline) {
              await page.waitForTimeout(150);
            }
            if (requestUpdateDone) {
              log?.(`Modify Configuration metadata loaded (requestUpdate HTTP ${requestUpdateStatus}).`);
            } else {
              log?.(`Modify Configuration metadata wait timed out (sawRequestUpdate=${sawRequestUpdate}, status=${requestUpdateStatus ?? 'none'}, inFlight=${inFlightMeta}).`);
            }
          }
        }
        await scope.getByText(/No available solution properties|Solution Properties/i).first()
          .waitFor({ state: 'visible', timeout: 5000 })
          .catch(() => {});
        const postMetaBusyDeadline = Date.now() + 5000;
        while (Date.now() < postMetaBusyDeadline) {
          if ((await busyIndicators.count().catch(() => 0)) === 0) break;
          await page.waitForTimeout(150);
        }
        const settleDeadline = Date.now() + 5000;
        while (Date.now() < settleDeadline) {
          if ((await checkbox.isChecked().catch(() => targetEnabled)) !== targetEnabled) break;
          await page.waitForTimeout(150);
        }
        await page.waitForTimeout(400);
      }
    } finally {
      if (trackMeta) {
        page.off('request', onMetaRequest);
        page.off('response', onMetaResponse);
        page.off('requestfailed', onMetaFailed);
      }
    }

    const beforeChecked = await checkbox.isChecked();
    log?.(`Monitoring and Logging checkbox before toggle: ${beforeChecked} (target: ${targetEnabled}).`);
    await setBoxState(page, checkbox, 'Monitoring and Logging', targetEnabled);

    if (!isMockPage) {
      await page.waitForTimeout(400);
      const innerInput = hasUi5Wrapper ? checkbox.locator('input[type="checkbox"]').first() : null;
      const matchesTarget = async () => {
        if ((await checkbox.isChecked()) !== targetEnabled) return false;
        if (innerInput && (await innerInput.count()) > 0) {
          return (await innerInput.isChecked()) === targetEnabled;
        }
        return true;
      };
      if (!(await matchesTarget())) {
        await setBoxState(page, checkbox, 'Monitoring and Logging', targetEnabled);
        if (!(await matchesTarget())) {
          throw new SetupError(`Monitoring and Logging checkbox reverted from ${targetEnabled}.`);
        }
      }
    }
    log?.(`Monitoring and Logging checkbox ready for Modify: ${await checkbox.isChecked()}.`);

    const nextBtn = scope.getByRole('button', { name: 'Next Step', exact: true }).first();
    const saveBtn = scope.getByRole('button', { name: /^(Modify|Save)$/i }).first();

    // Re-enabling Monitoring & Logging reveals a required Storage Class dropdown
    // and POSIX compliance Check button that must pass before Modify becomes enabled.
    if (targetEnabled) {
      const storageClassPattern = /^Storage Class[\s:*]*$/i;
      const scCombo = scope.getByRole('combobox', { name: storageClassPattern })
        .or(scope.locator('.sapUiFormResGridLbl, label, bdi').filter({ hasText: storageClassPattern })
          .locator('xpath=following::*[@role="combobox" or self::input[not(@type="hidden")]][1]'))
        .filter({ visible: true })
        .first();
      const checkBtn = scope.getByRole('button', { name: 'Check', exact: true }).first();
      const hasSc = await scCombo.waitFor({ state: 'visible', timeout: isMockPage ? 300 : 3000 })
        .then(() => true, () => false);
      if (hasSc) {
        const currentSc = (await scCombo.inputValue().catch(() => scCombo.innerText().catch(() => ''))).trim();
        const needsSelect = !currentSc || (storageClass && !currentSc.startsWith(storageClass));
        if (needsSelect) {
          const siblingArrow = scCombo
            .locator('xpath=ancestor::*[contains(@class,"sapMInputBase") or contains(@class,"sapMSlt")][1]')
            .locator('[id$="-arrow"], .sapMInputBaseIcon, .sapMSltArrow')
            .first();
          const trigger = (await siblingArrow.count()) > 0 ? siblingArrow : scCombo;
          const dropdown = await openDropdown(page, trigger);
          if (storageClass) {
            await clickDropdownOption(page, dropdown, storageClass, {
              notOfferedMessage: `Storage Class ${storageClass} is not offered by ELM.`,
              matchPrefixToken: true,
            });
          } else {
            const listRoot = dropdown.list ?? page;
            const defaultOpt = listRoot.locator('[role="option"], li')
              .filter({ hasText: /Default Storage Class/i })
              .first();
            if (await defaultOpt.count() > 0) {
              await defaultOpt.click();
            } else {
              await listRoot.locator('[role="option"], li').first().click();
            }
          }
          await page.waitForTimeout(isMockPage ? 100 : 500);
        }

        if ((await checkBtn.isVisible().catch(() => false)) && !(await saveBtn.isEnabled().catch(() => false))) {
          const enableDeadline = Date.now() + (isMockPage ? 2000 : 15000);
          while (Date.now() < enableDeadline) {
            if (await checkBtn.isEnabled().catch(() => false)) break;
            await page.waitForTimeout(150);
          }
          await checkBtn.click();
          log?.('Checking POSIX compliance of selected Monitoring & Logging storage class.');

          const checkDeadline = Date.now() + (isMockPage ? 5000 : 5 * 60 * 1000);
          const checkPollMs = isMockPage ? 100 : 2000;
          for (;;) {
            if (await saveBtn.isEnabled().catch(() => false)) break;
            const failedVisible = await scope.getByText(/Not\s+Compliant|Non-?Compliant|Failed/i)
              .first().isVisible().catch(() => false);
            if (failedVisible && (await checkBtn.isEnabled().catch(() => false))) {
              throw new SetupError('Selected Monitoring & Logging storage class failed POSIX compliance check.');
            }
            if (Date.now() >= checkDeadline) {
              throw new SetupError('Modify button remained disabled after Storage Class compliance check.');
            }
            await page.waitForTimeout(checkPollMs);
          }
          log?.('Storage class POSIX compliance check passed.');
        }
      }
    }

    for (let step = 0; step < 5; step += 1) {
      const saveReady = (await saveBtn.isVisible().catch(() => false))
        && (await saveBtn.isEnabled().catch(() => false));
      if (saveReady) break;
      const nextReady = (await nextBtn.isVisible().catch(() => false))
        && (await nextBtn.isEnabled().catch(() => false));
      if (nextReady) {
        await nextBtn.click();
        if (!isMockPage) await page.waitForTimeout(250);
        continue;
      }
      if (isMockPage) break;
      await page.waitForTimeout(250);
    }

    const putResponsePromise = !isMockPage && typeof page.waitForResponse === 'function'
      ? page.waitForResponse(
          (res) => ['PUT', 'PATCH', 'POST'].includes(res.request().method()) && /\/instances\b/i.test(res.url()),
          { timeout: 20000 },
        ).catch(() => null)
      : Promise.resolve(null);

    const visibleDialogs = page.locator('dialog:visible, [role="dialog"]:visible, [role="alertdialog"]:visible, .sapMDialog:visible');
    const beforeDialogCount = await visibleDialogs.count();
    await saveBtn.click();

    // Live ELM opens a second confirmation MessageBox whose primary button is also labeled "Modify".
    const alertDialog = page.locator('[role="alertdialog"]:visible, .sapMMessageBox:visible').last();
    const confirmDeadline = Date.now() + (isMockPage ? 1000 : 5000);
    for (;;) {
      const hasAlert = (await alertDialog.count()) > 0;
      const currentCount = await visibleDialogs.count();
      const confirmScope = hasAlert
        ? alertDialog
        : (currentCount > beforeDialogCount ? visibleDialogs.last() : null);
      if (confirmScope) {
        const confirmBtn = confirmScope.getByRole('button', { name: /^(Modify|Yes|OK|Confirm)$/i }).first();
        if (await confirmBtn.isVisible().catch(() => false)) {
          await confirmBtn.click();
          log?.('Confirmed Modify Configuration dialog.');
          break;
        }
      } else if (isMockPage) {
        break;
      }
      if (Date.now() >= confirmDeadline) break;
      await page.waitForTimeout(100);
    }

    let putResponse = null;
    if (!isMockPage) {
      const dialogClosedGrace = saveBtn.waitFor({ state: 'hidden', timeout: 15000 })
        .then(() => page.waitForTimeout(1500))
        .then(() => null)
        .catch(() => null);
      putResponse = await Promise.race([putResponsePromise, dialogClosedGrace]);
    } else {
      putResponse = await putResponsePromise;
    }
    if (putResponse) {
      const status = putResponse.status();
      let payloadSummary = '';
      try {
        const parsed = JSON.parse(putResponse.request().postData() || '{}');
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const reqKeys = Object.keys(parsed).slice(0, 12).join(',');
          const parts = [];
          if (reqKeys) parts.push(`keys: ${reqKeys}`);
          if (Array.isArray(parsed.components)) parts.push(`components: ${parsed.components.length}`);
          payloadSummary = parts.join(', ');
        }
      } catch {
        // Ignore non-JSON request bodies.
      }
      log?.(`Modify Configuration API response: HTTP ${status}${payloadSummary ? ` (${payloadSummary})` : ''}.`);
      if (status >= 400) {
        const rawToast = await page.locator('.sapMMessageToast:visible, [role="alert"]:visible, .sapMMessageBox:visible')
          .first()
          .innerText({ timeout: 1000 })
          .catch(() => '');
        const sanitizedToast = rawToast
          .replace(/https?:\/\/\S+/gi, '[url]')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 160);
        throw new SetupError(`Modify Configuration request failed (HTTP ${status})${sanitizedToast ? `: ${sanitizedToast}` : '.'}`);
      }
    }

    if (!isMockPage) {
      const closed = await saveBtn.waitFor({ state: 'hidden', timeout: 15000 }).then(() => true, () => false);
      if (!closed) {
        throw new SetupError('Modify Configuration dialog did not close after clicking Modify.');
      }
      const toastText = await page.locator('.sapMMessageToast:visible').first().innerText({ timeout: 1000 }).catch(() => '');
      const cleanToast = toastText.replace(/https?:\/\/\S+/gi, '[url]').replace(/\s+/g, ' ').trim().slice(0, 160);
      if (cleanToast) {
        log?.(`Modify Configuration toast: ${cleanToast}`);
      }
      await page.waitForTimeout(500);
    }
    log?.(`Submitted Modify Edge Lifecycle Management (Monitoring & Logging: ${enabled ? 'enabled' : 'disabled'}).`);
  },

  async setConfigurationLabelsAndAnnotations(page, { labelKey, labelValue, annotationKey, annotationValue, log }) {
    const isMockPage = page.url().startsWith('about:');
    const configTab = page.getByRole('tab', { name: 'Configuration', exact: true }).first();
    if (await configTab.isVisible().catch(() => false)) {
      await configTab.click();
    }
    const editBtn = page.getByRole('button', { name: 'Edit', exact: true }).first();
    await editBtn.waitFor({ state: 'visible', timeout: 30000 });
    await editBtn.click();

    const saveBtn = page.getByRole('button', { name: 'Save', exact: true }).first();
    await saveBtn.waitFor({ state: 'visible', timeout: isMockPage ? 3000 : 15000 });

    const fillPair = async (sectionLabel, key, value) => {
      const section = page.locator('section, fieldset, [role="region"], .sapUiForm, div[data-section]')
        .filter({ hasText: new RegExp(sectionLabel, 'i') })
        .filter({ visible: true })
        .last();
      const scope = (await section.count()) > 0 ? section : page;
      const addBtn = scope.getByRole('button', { name: new RegExp(`^(Add|\\+|Add ${sectionLabel})$`, 'i') }).first();
      let keyInputs = scope.locator('input[aria-label*="Key" i], input[placeholder*="Key" i]').filter({ visible: true });
      let valueInputs = scope.locator('input[aria-label*="Value" i], input[placeholder*="Value" i]').filter({ visible: true });
      if ((await keyInputs.count()) === 0 && (await addBtn.isVisible().catch(() => false))) {
        await addBtn.click();
        keyInputs = scope.locator('input[aria-label*="Key" i], input[placeholder*="Key" i]').filter({ visible: true });
        valueInputs = scope.locator('input[aria-label*="Value" i], input[placeholder*="Value" i]').filter({ visible: true });
      }
      const keyInput = keyInputs.last();
      const valueInput = valueInputs.last();
      if ((await keyInput.inputValue().catch(() => '')).trim() && (await addBtn.isVisible().catch(() => false))) {
        await addBtn.click();
        await keyInputs.last().fill(key);
        await valueInputs.last().fill(value);
      } else {
        await keyInput.fill(key);
        await valueInput.fill(value);
      }
    };

    const addKeyValuePair = async (pluralSection, singularSection, key, value) => {
      const modalAddTrigger = page.getByRole('button', { name: new RegExp(`^${pluralSection}\\s+Add$`, 'i') }).first();
      if (await modalAddTrigger.isVisible().catch(() => false)) {
        await modalAddTrigger.click();
        const dialog = page.locator('dialog:visible, [role="dialog"]:visible, [role="alertdialog"]:visible, .sapMDialog:visible').last();
        await dialog.waitFor({ state: 'visible', timeout: isMockPage ? 3000 : 15000 });
        const keyInput = dialog.getByRole('textbox', { name: /^Key[\s:*]*$/i })
          .or(dialog.locator('input:not([type="hidden"])'))
          .first();
        const valueInput = dialog.getByRole('textbox', { name: /^Value[\s:*]*$/i })
          .or(dialog.locator('textarea'))
          .first();
        await keyInput.waitFor({ state: 'visible', timeout: isMockPage ? 3000 : 15000 });
        await keyInput.fill(key);
        await keyInput.press('Tab').catch(() => {});
        await valueInput.waitFor({ state: 'visible', timeout: isMockPage ? 3000 : 15000 });
        await valueInput.fill(value);
        await valueInput.press('Tab').catch(() => {});
        await dialog.getByRole('button', { name: 'Add', exact: true }).first().click();
        await dialog.waitFor({ state: 'hidden', timeout: isMockPage ? 3000 : 15000 });
        return;
      }
      await fillPair(singularSection, key, value);
    };

    await addKeyValuePair('Labels', 'Label', labelKey, labelValue);
    await addKeyValuePair('Annotations', 'Annotation', annotationKey, annotationValue);

    await saveBtn.click();
    const yesBtn = page.locator('dialog:visible, [role="dialog"]:visible, [role="alertdialog"]:visible, .sapMDialog:visible')
      .getByRole('button', { name: 'Yes', exact: true }).first();
    if (await yesBtn.waitFor({ state: 'visible', timeout: 1500 }).then(() => true, () => false)) {
      await yesBtn.click();
    }
    await editBtn.waitFor({ state: 'visible', timeout: 30000 });
    log?.(`Saved Configuration label (${labelKey}) and annotation (${annotationKey}).`);
  },

  async reconcileEdgeNode(page, { pollMs = 10000, timeoutMs = 10 * 60 * 1000, log }) {
    const isMockPage = page.url().startsWith('about:');
    await page.getByRole('button', { name: 'Reconcile', exact: true }).first().click();
    const confirmBtn = page.locator('dialog:visible, [role="dialog"]:visible, [role="alertdialog"]:visible, .sapMDialog:visible')
      .getByRole('button', { name: /^(Reconcile|Yes)$/i }).first();
    if (await confirmBtn.waitFor({ state: 'visible', timeout: isMockPage ? 1000 : 3000 }).then(() => true, () => false)) {
      await confirmBtn.click();
    }

    const startTime = Date.now();
    const deadline = startTime + timeoutMs;
    let sawInProgress = false;
    let lastStatus = null;
    for (;;) {
      if (!isMockPage) {
        await page.getByText(/Reconcile\s+Status/i).first()
          .waitFor({ state: 'visible', timeout: Math.min(20000, Math.max(1000, deadline - Date.now())) })
          .catch(() => {});
      }
      const text = await page.locator('body').innerText().catch(() => '');
      const statusMatch = text.match(/Reconcile\s+Status\s*:?[ \t]*\r?\n?[ \t]*([^\r\n]+)/i);
      const status = (statusMatch?.[1] ?? '').trim();
      if (status !== lastStatus) {
        log?.(`Edge Node reconcile status: ${status || 'pending'}.`);
        lastStatus = status;
      }
      if (/In\s+Progress|Running|Pending/i.test(status)) {
        sawInProgress = true;
      } else if (/Failed|Error/i.test(status)) {
        throw new SetupError(`Edge Node reconcile failed (status: ${status}).`);
      } else if (/Successful/i.test(status) && (sawInProgress || isMockPage || Date.now() - startTime >= Math.min(pollMs, 5000))) {
        log?.('Edge Node reconcile completed (Successful).');
        return 'Successful';
      }
      if (Date.now() >= deadline) {
        throw new SetupError('Edge Node reconcile did not complete within timeout.');
      }
      await page.waitForTimeout(isMockPage ? Math.min(pollMs, 100) : pollMs);
      if (!isMockPage && typeof page.reload === 'function') {
        await page.reload({ waitUntil: 'domcontentloaded' });
      }
    }
  },

  async collectDiagnosticData(page, { dir, timeoutMs = 10 * 60 * 1000, pollMs = 10000, log }) {
    const isMockPage = page.url().startsWith('about:');
    const diagTab = page.getByRole('tab', { name: /^Diagnostic Data/i }).first();
    if (await diagTab.isVisible().catch(() => false)) {
      await diagTab.click();
    }

    const collectBtn = page.getByRole('button', { name: /Collect Diagnostics? Data/i }).first();
    await collectBtn.waitFor({ state: 'visible', timeout: isMockPage ? 3000 : 30000 });

    const immediateDownloadPromise = page.waitForEvent('download', { timeout: isMockPage ? 1500 : 15000 }).catch(() => null);
    await collectBtn.click();
    let download = await immediateDownloadPromise;

    if (!download) {
      const downloadBtn = page.getByRole('button', { name: /^Download/i })
        .or(page.getByRole('link', { name: /^Download/i }))
        .first();
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const ready = (await downloadBtn.isVisible().catch(() => false))
          && (await downloadBtn.isEnabled().catch(() => false));
        if (ready) break;
        if (Date.now() >= deadline) {
          throw new SetupError('Diagnostic data collection did not produce a downloadable archive within timeout.');
        }
        await page.waitForTimeout(isMockPage ? Math.min(pollMs, 100) : pollMs);
      }
      [download] = await Promise.all([
        page.waitForEvent('download', { timeout: isMockPage ? 5000 : 60000 }),
        downloadBtn.click(),
      ]);
    }

    const filename = basename(download.suggestedFilename() || 'diagnostics.zip');
    const path = join(dir, filename);
    await download.saveAs(path);
    const info = await stat(path);
    if (info.size <= 0) {
      throw new SetupError(`Downloaded diagnostic archive ${filename} is empty.`);
    }
    try {
      await execute('unzip', ['-t', path]);
    } catch {
      throw new SetupError(`Downloaded diagnostic archive ${filename} is not a valid zip file.`);
    }
    log?.(`Verified diagnostic archive download: ${filename} (${info.size} bytes).`);
    return { path, size: info.size };
  },

  async isSessionExpired(page) {
    const url = page.url();
    if (!url.includes('#/errorPage')) {
      return false;
    }
    return page.getByRole('button', { name: 'Sign in again', exact: true }).isVisible();
  },
};

export function contextPassword() {
  return randomBytes(24).toString('base64url');
}
