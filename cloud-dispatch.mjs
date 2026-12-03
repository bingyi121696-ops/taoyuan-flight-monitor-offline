import { slotTime } from './scheduled-time.mjs';

const workflow = 'https://api.github.com/repos/bingyi121696-ops/taoyuan-flight-monitor-offline/actions/workflows/cloud-synthetic.yml/dispatches';

// Deployment is omitted. Even a configured Worker requires a source change.
const dispatchEnabled = false;

export function dispatchBody(trialStart, scheduledTime) {
  const scheduledSlot = new Date(scheduledTime).toISOString();
  slotTime(trialStart, scheduledSlot);
  return { ref: 'main', inputs: { trial_start: trialStart, scheduled_slot: scheduledSlot } };
}

export default {
  async scheduled(controller, env) {
    if (!dispatchEnabled) return;
    const body = dispatchBody(env.TRIAL_START, controller.scheduledTime);
    const response = await fetch(workflow, {
      method: 'POST',
      redirect: 'error',
      headers: {
        'authorization': 'Bearer ' + env.DISPATCH_TOKEN,
        'accept': 'application/vnd.github+json',
        'content-type': 'application/json',
        'user-agent': 'flight-monitor-synthetic-dispatch',
      },
      body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error('Dispatch failed: HTTP ' + response.status);
  },
};
