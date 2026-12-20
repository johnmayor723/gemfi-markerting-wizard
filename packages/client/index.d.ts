export class AgentApiError extends Error { status: number; body: any; }
export interface ClientOptions { apiKey: string; baseUrl: string; fetch?: typeof fetch; }
type Fn<A extends any[] = any[]> = (...args: A) => Promise<any>;
export interface AgentClient {
  request(method: string, path: string, options?: { query?: Record<string, any>; body?: any }): Promise<any>;
  workspace: Fn<[]>; usage: Fn<[]>; job: Fn<[string]>;
  profiles: { create: Fn; list: Fn<[]>; get: Fn<[string]>; search: Fn<[string, string]> };
  leads: { discover: Fn; list: Fn; get: Fn<[string]>; rate: Fn<[string, string]>; stats: Fn<[string]> };
  dnc: { list: Fn<[]>; add: Fn; remove: Fn<[string]> };
  drafts: { generate: Fn; list: Fn; get: Fn<[string]>; edit: Fn; approve: Fn<[string]>; reject: Fn; regenerate: Fn; stats: Fn<[string]> };
  sending: { domains: { create: Fn; list: Fn<[]>; verify: Fn<[string]>; pause: Fn<[string]>; resume: Fn<[string]> }; send: Fn; stats: Fn<[]>; messages: Fn; replies: Fn; updateReply: Fn };
  social: { addAccount: Fn; accounts: Fn<[]>; updateAccount: Fn; removeAccount: Fn<[string]>; fromProfile: Fn<[string]>; fromLeads: Fn; run: Fn; actions: Fn; editAction: Fn<[string, string]>; approve: Fn<[string]>; reject: Fn; markPosted: Fn<[string]>; comments: Fn<[]>; stats: Fn<[]> };
  chat: { createSite: Fn; sites: Fn<[]>; updateSite: Fn; rotateKey: Fn<[string]>; removeSite: Fn<[string]>; conversations: Fn; conversation: Fn<[string]>; deleteConversation: Fn<[string]>; leads: Fn; updateLead: Fn<[string, string]>; stats: Fn };
}
export function createClient(options: ClientOptions): AgentClient;
