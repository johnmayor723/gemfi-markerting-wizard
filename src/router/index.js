import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { withWorkspace } from '../db.js';
import { config } from '../config.js';
import { providers, embedProviders } from './providers.js';

const table = JSON.parse(
  fs.readFileSync(fileURLToPath(new URL('../../config/models.json', import.meta.url)), 'utf8'),
).tasks;

export const tasks = () => Object.keys(table);

// A task with no API key for its provider falls back to the mock provider, so
// development and tests never spend money or fail on a missing key.
function pick(task) {
  const t = table[task];
  if (!t) throw new Error(`unknown task: ${task}`);
  const hasKey =
    (t.provider === 'openrouter' && config.openrouterKey) ||
    (t.provider === 'anthropic' && config.anthropicKey);
  return hasKey ? t : { ...t, provider: 'mock' };
}

export const costUsd = (t, inTok, outTok) => (inTok * t.inPerM + outTok * t.outPerM) / 1_000_000;

// The only way agent code talks to a model. Swapping a model for a task is a
// one-line change in config/models.json; every call is logged with its cost.
export async function complete({ task, messages, workspaceId, jobId = null, maxTokens = 512 }) {
  const t = pick(task);
  const started = Date.now();
  let out;
  let ok = true;
  try {
    out = await providers[t.provider]({ model: t.model, messages, maxTokens });
  } catch (err) {
    ok = false;
    await log({ workspaceId, jobId, task, t, inTok: 0, outTok: 0, cost: 0, ms: Date.now() - started, ok });
    throw err;
  }
  const cost = t.provider === 'mock' ? 0 : costUsd(t, out.inputTokens, out.outputTokens);
  await log({ workspaceId, jobId, task, t, inTok: out.inputTokens, outTok: out.outputTokens, cost, ms: Date.now() - started, ok });
  return { text: out.text, model: t.model, provider: t.provider, costUsd: cost };
}

function log({ workspaceId, jobId, task, t, inTok, outTok, cost, ms, ok }) {
  return withWorkspace(workspaceId, (c) =>
    c.query(
      `insert into model_calls(workspace_id, job_id, task, provider, model, input_tokens, output_tokens, cost_usd, latency_ms, ok)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [workspaceId, jobId, task, t.provider, t.model, inTok, outTok, cost, ms, ok],
    ),
  );
}

// Embeddings go through the same router so their cost is logged like any call.
export async function embed({ inputs, workspaceId, jobId = null }) {
  const t = pick('embed');
  const started = Date.now();
  const vectors = [];
  let inTok = 0;
  try {
    for (let i = 0; i < inputs.length; i += 32) {
      const out = await embedProviders[t.provider]({ model: t.model, inputs: inputs.slice(i, i + 32) });
      vectors.push(...out.vectors);
      inTok += out.inputTokens;
    }
  } catch (err) {
    await log({ workspaceId, jobId, task: 'embed', t, inTok: 0, outTok: 0, cost: 0, ms: Date.now() - started, ok: false });
    throw err;
  }
  const cost = t.provider === 'mock' ? 0 : costUsd(t, inTok, 0);
  await log({ workspaceId, jobId, task: 'embed', t, inTok, outTok: 0, cost, ms: Date.now() - started, ok: true });
  return vectors;
}
