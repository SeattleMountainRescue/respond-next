import { createHmac } from 'node:crypto';
import { z } from 'zod';
import { HIDDEN_VIEW } from '@sync/core';
import type { Hub } from '@sync/server';
import type { MemberProviders } from './memberProviders';
import type { OrganizationStore } from './organizations';
import { integrationSession } from './integration';
import { viewerOn, type AccessCache } from './access';

const Target = z.object({
  organizationId: z.string().min(1),
  url: z.string().url().refine((input) => {
    const url = new URL(input);
    return url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash;
  }),
}).strict();

export function webhookTargets(raw?: string) {
  if (!raw) return new Map<string, z.infer<typeof Target>>();
  try {
    return new Map(Object.entries(z.record(z.string().regex(/^[a-z0-9-]{1,64}$/), Target).parse(JSON.parse(raw))));
  } catch {
    throw new Error('Invalid INTEGRATION_WEBHOOK_TARGETS configuration');
  }
}

export const webhookSignature = (secret: string, timestamp: string, body: string) =>
  createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');

export async function deliverIntegrationWebhooks(
  organizations: OrganizationStore, members: MemberProviders, hub: Hub, targets: ReturnType<typeof webhookTargets>,
  access: AccessCache, send: typeof fetch = fetch,
) {
  for (let claim = 0; claim < 10; claim++) {
    const jobs = await organizations.claimWebhookJobs();
    await Promise.all(jobs.map(async (job) => {
      try {
        const session = await integrationSession({ members }, access, job);
        if (session) {
          const target = targets.get(job.targetId);
          if (!target || target.organizationId !== job.organizationId) throw new Error('Webhook target is not configured for the organization');
          const current = await hub.read(job.activityId, viewerOn(session, job.activityId));
          // A commit whose acknowledgement was lost leaves this server a version behind until it reloads.
          if (current.version > 0 && current.version < Number(job.version)) throw new Error('The activity is behind the queued version');
          if (current.version > 0 && current.view !== HIDDEN_VIEW && await organizations.integrationKey(job.keyId, job.organizationId)) {
            const body = JSON.stringify({ activityId: job.activityId, version: current.version, changedAt: Number(job.changedAt) });
            const timestamp = String(Math.floor(Date.now() / 1000));
            const response = await send(target.url, {
              method: 'POST', body, redirect: 'error', signal: AbortSignal.timeout(5000),
              headers: {
                'Content-Type': 'application/json',
                'X-Respond-Timestamp': timestamp,
                'X-Respond-Signature': webhookSignature(organizations.openWebhookSecret(job.signingSecret), timestamp, body),
              },
            });
            await response.body?.cancel();
            if (!response.ok) throw new Error(`Webhook receiver returned HTTP ${response.status}`);
          }
        }
        await organizations.finishWebhookJob(job);
      } catch (err) {
        console.error('integration webhook: delivery failed', job.keyId, job.activityId, err instanceof Error ? err.name : 'Unknown error');
        await organizations.retryWebhookJob(job);
      }
    }));
    if (jobs.length < 16) break;
  }
}
