// SPDX-FileCopyrightText: 2026 SAP edge team
// SPDX-License-Identifier: Apache-2.0
// cspell:words unfurl websockify autoconnect

const prompts = {
  login: 'SAP login required. Sign in to OpenShift, then SAP.',
  relogin: 'SAP session expired. Sign in again to continue.',
  handover: 'Manual intervention required. Check the browser task log and finish this step in noVNC.',
  teardown: 'Teardown approval pending. Review approval-teardown in Tekton.',
  failed: 'SAP browser automation stopped. Review the browser task log in Tekton.',
};

// Use only the admitted noVNC route and validated run identifiers. Never send
// SAP URLs, credentials, exception text or browser content to Slack.
export function slackNotifier({ webhook, memberId, platform, clusterName, pipelineRun, deploymentPrefix,
  logError, post = fetch }) {
  if (!webhook) return async () => {};
  const mention = /^[UW][A-Z0-9]{8,}$/.test(memberId ?? '') ? `<@${memberId}> ` : '';
  const label = { hcp: 'HCP', 'hcp-mixed': 'HCP Mixed', rosa: 'ROSA', aro: 'ARO Classic', 'aro-hcp': 'ARO HCP', roks: 'ROKS' }[platform];
  const pr = deploymentPrefix?.match(/^pr-(\d+)$/)?.[1];
  return async (event, part, routeUrl) => {
    try {
      const endpoint = new URL(webhook.trim());
      if (endpoint.origin !== 'https://hooks.slack.com' || endpoint.username || endpoint.password
          || !endpoint.pathname.startsWith('/services/') || endpoint.search || endpoint.hash) {
        throw new Error();
      }
      const lines = [
        `${mention}*${prompts[event]}*`,
        `${label} · ${clusterName}${pr ? ` · PR #${pr}` : ''} · ${part}`,
        `PipelineRun ${pipelineRun}`,
      ];
      if (['login', 'relogin', 'handover'].includes(event)) {
        if (!/^https:\/\/[a-z0-9.-]+\/vnc\.html\?autoconnect=1&resize=remote&path=websockify$/i.test(routeUrl)) {
          throw new Error();
        }
        lines.push(`<${routeUrl.replaceAll('&', '&amp;')}|Open noVNC>`);
      }
      const response = await post(endpoint, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: lines.join('\n'), unfurl_links: false, unfurl_media: false }),
      });
      if (!response.ok) throw new Error();
    } catch {
      // A transport error may contain the entire webhook or a Slack response.
      logError(`Slack notification failed (${event}). Check the webhook and network access.`);
    }
  };
}
