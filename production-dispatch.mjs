import { dispatchBody } from './cloud-dispatch.mjs';
import { parseScheduledTime } from './scheduled-time.mjs';
import { productionIO } from './production-storage.mjs';

const endpoint = 'https://api.github.com/repos/bingyi121696-ops/taoyuan-flight-monitor-offline/actions/workflows/cloud-collection.yml/dispatches';
const interval = 30 * 60_000;
const window = 10 * 60_000;
const cron = '*/30 * * * *';

export default {
  fetch: productionIO,
  async scheduled(controller, env) {
    controller.noRetry();
    if (env.DISPATCH_ENABLED !== '1') return;

    const start = parseScheduledTime(env.TRIAL_START);
    if (start % interval) throw new Error('Trial start must align to a half hour');
    const rawTime = controller.scheduledTime;
    if (controller.cron !== cron || !Number.isSafeInteger(rawTime) || rawTime <= 0) return;
    // Allow near-boundary delivery jitter while keeping the original half-hour slot.
    const eventTime = rawTime < 100_000_000_000 ? rawTime * 1000 : rawTime;
    const slot = Math.floor(eventTime / interval) * interval;
    const now = Date.now();
    if (eventTime >= slot + window || slot < start || slot >= start + 336 * interval ||
        now < slot || now >= slot + window) return;
    if (!env.DISPATCH_TOKEN) throw new Error('Dispatch credential required');

    const response = await fetch(endpoint, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        authorization: 'Bearer ' + env.DISPATCH_TOKEN,
        accept: 'application/vnd.github+json',
        'content-type': 'application/json',
        'user-agent': 'flight-monitor-production-dispatch',
      },
      body: JSON.stringify(dispatchBody(env.TRIAL_START, slot)),
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new Error('Dispatch failed: HTTP ' + response.status);
  },
};
