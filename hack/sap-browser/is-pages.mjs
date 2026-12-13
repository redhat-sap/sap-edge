// SPDX-FileCopyrightText: 2026 SAP edge team
// SPDX-License-Identifier: Apache-2.0

import { selectDropdownOption } from './elm-pages.mjs';

export const ARTIFACTS = [
  { pkg: 'APIMUsecases', artifact: 'ipfilterAPI' },
  { pkg: 'APIMUsecases', artifact: 'testAPI' },
  { pkg: 'Arpith_Test', artifact: 'Arp_https' },
  { pkg: 'SLV_TEST_FLOW_ELSTER', artifact: 'SLV_FLOW_ELSTER' },
];

export function runtimeName(deployment) {
  return `Edge Integration Cell - ${deployment}`;
}

export function runtimeLocationId(deployment) {
  return deployment.replace(/-/g, '');
}

async function dismissShellDialogs(page) {
  const newsHeading = page.getByText(/News and Announcements|What's New/i).first();
  if (!(await newsHeading.isVisible().catch(() => false))) {
    return false;
  }

  const modal = page.locator('ui5-dialog, .sapMDialog, [role="dialog"], dialog')
    .filter({ hasText: /News and Announcements|What's New/i })
    .first();
  const modalCloseBtn = modal.getByRole('button', { name: 'Close', exact: true }).first();
  if (await modalCloseBtn.isVisible().catch(() => false)) {
    await modalCloseBtn.click();
    await newsHeading.waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {});
    if (!(await newsHeading.isVisible().catch(() => false))) {
      return true;
    }
  }

  // Fallback for shadow-DOM dialogs where slotted Close buttons sit outside inner role=dialog.
  // Filter by exact text so icon-only close buttons (e.g. Notifications popover "×") are skipped.
  const textCloseBtn = page.getByRole('button', { name: 'Close', exact: true })
    .filter({ hasText: /^Close$/ })
    .first();
  if (await textCloseBtn.isVisible().catch(() => false)) {
    await textCloseBtn.click();
    await newsHeading.waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {});
    if (!(await newsHeading.isVisible().catch(() => false))) {
      return true;
    }
  }

  await page.keyboard.press('Escape').catch(() => {});
  await newsHeading.waitFor({ state: 'hidden', timeout: 3000 }).catch(() => {});
  return !(await newsHeading.isVisible().catch(() => false));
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

export const isPages = {
  async deployKeystore(page, { runtimes }) {
    await dismissShellDialogs(page);

    // Navigate to Monitor -> Integrations and APIs
    const integrationsItem = page.getByRole('treeitem', { name: 'Integrations and APIs', exact: true }).first();
    if (!(await integrationsItem.isVisible().catch(() => false))) {
      await clickNavTreeItem(page, 'Monitor');
    }

    await clickNavTreeItem(page, 'Integrations and APIs');

    // Click the Keystore tile
    await clickDismissingDialogs(page, page.locator('div').filter({ hasText: /^Keystore\s*\d+\s*Entries$/ }).last());

    // Select "All" from runtime location
    const runtimeLocationSelect = page.locator('[id$="--selRuntimeLocation-arrow"]');
    await selectDropdownOption(page, runtimeLocationSelect, 'All');

    // Click Edit button
    await page.getByRole('button', { name: 'Edit', exact: true }).click();

    // Select all runtimes from the Runtimes combobox
    const runtimesCombobox = page.getByRole('combobox', { name: 'Runtimes', exact: true });
    for (const runtime of runtimes) {
      await selectDropdownOption(page, runtimesCombobox, runtimeName(runtime));
    }

    // Click Deploy
    await page.getByRole('button', { name: 'Deploy', exact: true }).click();

    // Handle notifications dialog if it appears - wait briefly for it
    await page.waitForTimeout(100);
    const declineButton = page.getByRole('button', { name: 'Decline', exact: true });
    if (await declineButton.count() > 0) {
      await declineButton.click();
    }
  },

  async runtimeReady(page, { deployment }) {
    // Navigate to Operate
    await clickNavTreeItem(page, 'Operate');

    // Select the deployment from the Edge Integration Cell combobox
    const eicCombobox = page.getByRole('combobox', { name: 'Edge Integration Cell:', exact: true });
    await selectDropdownOption(page, eicCombobox, deployment);

    // Click Refresh and wait for it to complete
    const refreshButton = page.getByRole('button', { name: 'Refresh', exact: true });
    await refreshButton.click();

    // Wait for Refresh Busy to disappear and Refresh to reappear
    await page.getByRole('button', { name: 'Refresh Busy', exact: true }).waitFor({ state: 'hidden', timeout: 30000 });

    return true;
  },

  async deployArtifact(page, { pkg, artifact, deployment }) {
    // Navigate to the package page
    const packagePath = `/shell/design/contentpackage/${pkg}?section=ARTIFACTS`;
    const packageUrl = new URL(packagePath, page.url());
    await page.goto(packageUrl.toString());

    // Find the artifact row in the Artifacts region
    const artifactsRegion = page.locator('section').filter({ has: page.locator('[aria-label*="Artifacts"]') });
    const artifactRow = artifactsRegion.locator('div').filter({ hasText: new RegExp(`Item Selection ${artifact}\\b`) });
    await artifactRow.click();

    // Click Actions
    await page.getByLabel('Actions', { exact: true }).click();

    // Click Deploy in the actions menu
    await page.getByRole('button', { name: 'Deploy', exact: true }).click();

    // Select runtime profile
    const runtimeProfileSelect = page.locator('[id$="--runtimeProfile-arrow"]');
    await selectDropdownOption(page, runtimeProfileSelect, runtimeName(deployment));

    // Click Deploy
    await page.getByRole('button', { name: 'Deploy', exact: true }).click();
  },

  async artifactStates(page, { deployment }) {
    // Navigate to the monitoring overview page
    const runtimeLocId = runtimeLocationId(deployment);
    const pathSegment = encodeURIComponent(`{"edge":{"runtimeLocationId":"${runtimeLocId}"}}`);
    const monitoringPath = `/shell/monitoring/Overview/${pathSegment}`;
    const monitoringUrl = new URL(monitoringPath, page.url());
    await page.goto(monitoringUrl.toString());

    // Parse the artifact states from the grid rows
    const grid = page.getByRole('grid');
    const rows = await grid.locator('div').allInnerTexts();

    const states = {};
    for (const row of rows) {
      // Match pattern: "<artifact> <state> ..."
      const match = row.match(/^(\S+)\s+(\w+)\s+/);
      if (match) {
        const [, artifactName, state] = match;
        // Only include artifacts from our ARTIFACTS list
        if (ARTIFACTS.some(a => a.artifact === artifactName)) {
          states[artifactName] = state;
        }
      }
    }

    return states;
  },
};
