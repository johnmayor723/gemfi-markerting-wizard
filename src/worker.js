import { Worker } from 'bullmq';
import { fileURLToPath } from 'node:url';
import { connection, QUEUE_NAME } from './queue.js';
import { withWorkspace, pool } from './db.js';
import { complete } from './router/index.js';
import { buildProfile } from './profile.js';
import { discoverLeads } from './leads/discover.js';
import { generateDrafts } from './drafts/generate.js';
import { sendTick } from './mail/send.js';
import { pollMailboxes } from './mail/poller.js';
import { queue } from './queue.js';
import { assertProduction } from './config.js';
import { pollAccount, socialTick } from './social/daily.js';

// One handler per job type. Later phases add crawl, score, draft and so on.
export const handlers = {
  echo: async ({ payload }) => ({ echoed: payload }),
  'profile.build': async ({ payload, workspaceId, jobId }) =>
    buildProfile({ workspaceId, profileId: payload.profileId, url: payload.url, jobId }),
  'leads.discover': async ({ payload, workspaceId, jobId }) => discoverLeads({ workspaceId, jobId, ...payload }),
  'drafts.generate': async ({ payload, workspaceId, jobId }) => generateDrafts({ workspaceId, jobId, ...payload }),
  'social.run': async ({ payload, workspaceId, jobId }) => {
    const out = [];
    for (const accountId of payload.accountIds) out.push(await pollAccount({ workspaceId, accountId, jobId }));
    return { accounts: out };
  },
  'model.test': async ({ payload, workspaceId, jobId }) => {
    const r = await complete({
      task: payload.task || 'classify',
      messages: [{ role: 'user', content: payload.prompt || 'ping' }],
      workspaceId,
      jobId,
      maxTokens: 64,
    });
    return { text: r.text, model: r.model, provider: r.provider, costUsd: r.costUsd };
  },
};

const setStatus = (workspaceId, jobId, sql, params) =>
  withWorkspace(workspaceId, (c) => c.query(sql, [jobId, ...params]));

export function startWorker() {
  return new Worker(
    QUEUE_NAME,
    async (job) => {
      const { workspaceId, type, payload } = job.data;
      if (type === 'system.send_tick') return sendTick();
      if (type === 'system.mail_poll') return pollMailboxes();
      if (type === 'system.social_tick') return socialTick();
      if (type === 'system.chat_purge') return (await pool.query('select chat_purge() n')).rows[0];
      const jobId = job.id;
      await setStatus(workspaceId, jobId, "update jobs set status='running', started_at=now() where id=$1", []);
      try {
        const handler = handlers[type];
        if (!handler) throw new Error(`no handler for ${type}`);
        const result = await handler({ payload, workspaceId, jobId });
        await setStatus(workspaceId, jobId,
          "update jobs set status='done', result=$2, finished_at=now() where id=$1", [JSON.stringify(result)]);
        return result;
      } catch (err) {
        await setStatus(workspaceId, jobId,
          "update jobs set status='failed', error=$2, finished_at=now() where id=$1", [String(err.message)]);
        throw err;
      }
    },
    { connection, concurrency: 4 },
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  assertProduction();
  startWorker();
  if (process.env.ENABLE_SENDER === '1') await startSchedulers();
  console.log('worker running');
}

// Recurring system jobs. Switched on with ENABLE_SENDER=1 so development never sends by accident.
export async function startSchedulers() {
  await queue.upsertJobScheduler('send-tick', { every: 60_000 }, { name: 'system.send_tick', data: { type: 'system.send_tick' } });
  await queue.upsertJobScheduler('social-tick', { every: 3_600_000 }, { name: 'system.social_tick', data: { type: 'system.social_tick' } });
  await queue.upsertJobScheduler('chat-purge', { every: 86_400_000 }, { name: 'system.chat_purge', data: { type: 'system.chat_purge' } });
  await queue.upsertJobScheduler('mail-poll', { every: 120_000 }, { name: 'system.mail_poll', data: { type: 'system.mail_poll' } });
}
