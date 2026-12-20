export interface ChatWidgetOptions {
  /** The public site key from the dashboard (starts with pk_). */
  siteKey: string;
  /** Where your Marketing Agent API is served, for example https://agent.example.com */
  apiBase: string;
  /** Open the chat as soon as it loads. */
  open?: boolean;
}
export function loadChatWidget(options: ChatWidgetOptions): Promise<boolean>;
export function openChat(): void;
export function closeChat(): void;
