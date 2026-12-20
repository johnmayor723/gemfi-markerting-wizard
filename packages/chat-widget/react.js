'use client';
import { useEffect } from 'react';
import { loadChatWidget } from './index.js';

// Put <ChatWidget siteKey="pk_..." apiBase="https://..." /> once, near the root of your app.
export function ChatWidget({ siteKey, apiBase, open }) {
  useEffect(() => {
    loadChatWidget({ siteKey, apiBase, open }).catch(() => { /* the app works without the chat */ });
  }, [siteKey, apiBase, open]);
  return null;
}
export default ChatWidget;
