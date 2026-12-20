import { config } from '../config.js';

const approxTokens = (s) => Math.ceil(String(s).length / 4);

// Each provider returns { text, inputTokens, outputTokens }.
export const providers = {
  async mock({ messages }) {
    const last = messages[messages.length - 1]?.content ?? '';
    const text = `[mock] ${String(last).slice(0, 80)}`;
    return {
      text,
      inputTokens: messages.reduce((n, m) => n + approxTokens(m.content), 0),
      outputTokens: approxTokens(text),
    };
  },

  async openrouter({ model, messages, maxTokens }) {
    const r = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: `Bearer ${config.openrouterKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model, messages, max_tokens: maxTokens }),
    });
    if (!r.ok) throw new Error(`openrouter ${r.status}: ${(await r.text()).slice(0, 200)}`);
    const j = await r.json();
    return {
      text: j.choices?.[0]?.message?.content ?? '',
      inputTokens: j.usage?.prompt_tokens ?? 0,
      outputTokens: j.usage?.completion_tokens ?? 0,
    };
  },

  async anthropic({ model, messages, maxTokens }) {
    const system = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n') || undefined;
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': config.anthropicKey,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model,
        max_tokens: maxTokens,
        system,
        messages: messages.filter((m) => m.role !== 'system'),
      }),
    });
    if (!r.ok) throw new Error(`anthropic ${r.status}: ${(await r.text()).slice(0, 200)}`);
    const j = await r.json();
    return {
      text: (j.content || []).filter((b) => b.type === 'text').map((b) => b.text).join(''),
      inputTokens: j.usage?.input_tokens ?? 0,
      outputTokens: j.usage?.output_tokens ?? 0,
    };
  },
};

// Embeddings. The mock hashes words into a fixed-size vector so similar texts
// score higher than unrelated ones, which is enough to test search offline.
export const embedProviders = {
  async mock({ inputs }) {
    const DIM = 256;
    const vectors = inputs.map((text) => {
      const v = new Array(DIM).fill(0);
      for (const w of String(text).toLowerCase().match(/[a-z0-9]{3,}/g) || []) {
        let h = 2166136261;
        for (const ch of w) h = Math.imul(h ^ ch.charCodeAt(0), 16777619) >>> 0;
        v[h % DIM] += 1;
      }
      const norm = Math.sqrt(v.reduce((a, x) => a + x * x, 0)) || 1;
      return v.map((x) => x / norm);
    });
    return { vectors, inputTokens: inputs.reduce((n, t) => n + approxTokens(t), 0) };
  },

  async openrouter({ model, inputs }) {
    const r = await fetch('https://openrouter.ai/api/v1/embeddings', {
      method: 'POST',
      headers: { authorization: `Bearer ${config.openrouterKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model, input: inputs }),
    });
    if (!r.ok) throw new Error(`openrouter embeddings ${r.status}: ${(await r.text()).slice(0, 200)}`);
    const j = await r.json();
    return { vectors: j.data.map((d) => d.embedding), inputTokens: j.usage?.prompt_tokens ?? 0 };
  },
};
