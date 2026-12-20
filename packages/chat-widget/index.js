// Adds the chat widget to the page. Safe to call more than once and safe on the server
// (nothing happens without a browser), so it works in Next.js and other server-rendered apps.
const loading = new Map();

export function loadChatWidget({ siteKey, apiBase, open = false } = {}) {
  if (typeof window === 'undefined' || typeof document === 'undefined') return Promise.resolve(false);
  if (!siteKey || !apiBase) return Promise.reject(new Error('loadChatWidget needs siteKey and apiBase'));
  const base = String(apiBase).replace(/\/$/, '');
  const id = `${base}|${siteKey}`;
  if (loading.has(id)) return loading.get(id);
  const p = new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = `${base}/chat/widget.js`;
    s.async = true;
    s.setAttribute('data-site-key', siteKey);
    if (open) s.setAttribute('data-open', 'true');
    s.onload = () => resolve(true);
    s.onerror = () => { loading.delete(id); s.remove(); reject(new Error('could not load the chat widget')); };
    document.head.appendChild(s);
  });
  loading.set(id, p);
  return p;
}

export const openChat = () => { if (typeof window !== 'undefined') window.AgentChat?.open?.(); };
export const closeChat = () => { if (typeof window !== 'undefined') window.AgentChat?.close?.(); };
