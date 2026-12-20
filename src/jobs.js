import { withWorkspace } from './db.js';
import { queue } from './queue.js';

// Records the job for the client, then puts it on the queue.
export async function enqueueJob(workspaceId, type, payload) {
  const job = await withWorkspace(workspaceId, async (c) =>
    (await c.query('insert into jobs(workspace_id,type,payload) values ($1,$2,$3) returning id,type,status,created_at',
      [workspaceId, type, payload])).rows[0]);
  await queue.add(type, { workspaceId, type, payload }, { jobId: job.id, removeOnComplete: 1000, removeOnFail: 1000 });
  return job;
}
