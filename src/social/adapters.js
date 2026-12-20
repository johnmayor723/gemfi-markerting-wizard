import * as cheerio from 'cheerio';
import { config } from '../config.js';
import { getHtml } from '../crawl/fetch.js';

// One adapter per platform. Each knows how to read posts, read comments on the
// client's own posts, and post a reply. Platform rules are encoded here:
//  - Instagram and Facebook: replies only on the client's own content.
//  - X: replies need X's written approval for automated replies, so they are
//    only posted when the client has said they have it (allow_ai_replies).
//  - Other people's posts are read-only everywhere; comments there are posted by hand.
let doFetch = (...a) => fetch(...a);
export const setFetch = (f) => { doFetch = f; };

async function json(url, opts = {}) {
  const res = await doFetch(url, { signal: AbortSignal.timeout(15_000), ...opts });
  const text = await res.text();
  let body; try { body = JSON.parse(text); } catch { body = null; }
  if (!res.ok) {
    const msg = body?.error?.message || body?.detail || body?.title || text.slice(0, 200);
    const err = new Error(`${res.status}: ${msg}`);
    err.status = res.status;
    throw err;
  }
  return body;
}
const qs = (o) => new URLSearchParams(o).toString();
const iso = (v) => { const d = v ? new Date(v) : null; return d && !isNaN(d) ? d.toISOString() : null; };

const graph = {
  async readPosts(a, { token, ownToken }) {
    const g = config.social.graphBase;
    if (a.role === 'watch') {
      if (a.platform !== 'instagram') throw new Error('reading other Facebook pages needs Meta app review; not supported yet');
      if (!ownToken) throw new Error('watching an Instagram account needs one of your own Instagram accounts connected first');
      const f = `business_discovery.username(${a.handle}){media.limit(${config.social.maxPostsPerPoll}){id,caption,permalink,timestamp}}`;
      const r = await json(`${g}/${ownToken.userId}?${qs({ fields: f, access_token: ownToken.token })}`);
      return (r.business_discovery?.media?.data || []).map((m) => ({ externalId: m.id, url: m.permalink, author: a.handle, text: m.caption || '', postedAt: iso(m.timestamp) }));
    }
    if (a.platform === 'instagram') {
      const r = await json(`${g}/${a.platform_user_id}/media?${qs({ fields: 'id,caption,permalink,timestamp,username', limit: config.social.maxPostsPerPoll, access_token: token })}`);
      return (r.data || []).map((m) => ({ externalId: m.id, url: m.permalink, author: m.username || a.handle, text: m.caption || '', postedAt: iso(m.timestamp) }));
    }
    const r = await json(`${g}/${a.platform_user_id}/posts?${qs({ fields: 'id,message,permalink_url,created_time', limit: config.social.maxPostsPerPoll, access_token: token })}`);
    return (r.data || []).map((m) => ({ externalId: m.id, url: m.permalink_url, author: a.handle, text: m.message || '', postedAt: iso(m.created_time) }));
  },
  async readComments(a, post, { token }) {
    const g = config.social.graphBase;
    if (a.platform === 'instagram') {
      const r = await json(`${g}/${post.external_id}/comments?${qs({ fields: 'id,text,username,timestamp', limit: config.social.maxCommentsPerPost, access_token: token })}`);
      return (r.data || []).map((c) => ({ externalId: c.id, author: c.username, text: c.text || '', postedAt: iso(c.timestamp) }));
    }
    const r = await json(`${g}/${post.external_id}/comments?${qs({ fields: 'id,message,from{name,id},created_time', limit: config.social.maxCommentsPerPost, access_token: token })}`);
    return (r.data || [])
      .filter((c) => c.from?.id !== a.platform_user_id) // our own replies are not comments to answer
      .map((c) => ({ externalId: c.id, author: c.from?.name, text: c.message || '', postedAt: iso(c.created_time) }));
  },
  async postReply(a, comment, _post, text, { token }) {
    const g = config.social.graphBase;
    const path = a.platform === 'instagram' ? 'replies' : 'comments';
    const r = await json(`${g}/${comment.external_id}/${path}`, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: qs({ message: text, access_token: token }),
    });
    return { externalId: r.id };
  },
  canAutoPost: () => true,
};

const x = {
  headers: (t) => ({ authorization: `Bearer ${t}` }),
  async readPosts(a, { token }) {
    const t = a.role === 'own' ? token : config.social.xReadToken;
    if (!t) throw new Error(a.role === 'own' ? 'connect the X account first' : 'set X_BEARER_TOKEN to read other X accounts');
    const b = config.social.xBase;
    const r = await json(`${b}/users/${a.platform_user_id}/tweets?${qs({ 'tweet.fields': 'created_at,conversation_id', max_results: Math.max(5, config.social.maxPostsPerPoll), exclude: 'retweets,replies' })}`, { headers: x.headers(t) });
    return (r.data || []).map((m) => ({ externalId: m.id, url: `https://x.com/${a.handle}/status/${m.id}`, author: a.handle, text: m.text, postedAt: iso(m.created_at) }));
  },
  async readComments(a, post, { token }) {
    const b = config.social.xBase;
    const r = await json(`${b}/tweets/search/recent?${qs({ query: `conversation_id:${post.external_id} -from:${a.handle}`, 'tweet.fields': 'created_at,author_id', expansions: 'author_id', max_results: 50 })}`, { headers: x.headers(token) });
    const names = Object.fromEntries((r.includes?.users || []).map((u) => [u.id, u.username]));
    return (r.data || []).map((c) => ({ externalId: c.id, author: names[c.author_id] || c.author_id, text: c.text, postedAt: iso(c.created_at) }));
  },
  async postReply(_a, comment, _post, text, { token }) {
    const r = await json(`${config.social.xBase}/tweets`, {
      method: 'POST', headers: { ...x.headers(token), 'content-type': 'application/json' },
      body: JSON.stringify({ text, reply: { in_reply_to_tweet_id: comment.external_id } }),
    });
    return { externalId: r.data?.id };
  },
  canAutoPost: (a) => a.allow_ai_replies === true,
};

// Reads a company's blog or news feed (RSS or Atom). No API or sign-in needed,
// so this is the one way to watch any company, whatever social networks it uses.
const web = {
  async readPosts(a) {
    const feedText = async (u) => {
      try {
        const { assertSafeUrl } = await import('../crawl/fetch.js');
        await assertSafeUrl(u);
        const res = await doFetch(u, { signal: AbortSignal.timeout(10_000), headers: { 'user-agent': config.crawl.userAgent, accept: 'application/rss+xml,application/atom+xml,text/xml,*/*' } });
        return res.ok ? (await res.text()).slice(0, config.crawl.maxBytes) : null;
      } catch { return null; }
    };
    let xml = await feedText(a.handle);
    if (!xml || !/<(rss|feed|rdf:RDF)\b/i.test(xml)) {
      const page = await getHtml(a.handle); // a normal web page: look for its feed link
      const $ = cheerio.load(page?.html || '');
      const href = $('link[rel="alternate"][type*="rss"],link[rel="alternate"][type*="atom"]').first().attr('href');
      xml = href ? await feedText(new URL(href, a.handle).href) : null;
    }
    if (!xml) throw new Error('no RSS or Atom feed found at this address');
    const $ = cheerio.load(xml, { xmlMode: true });
    const items = $('item, entry').slice(0, config.social.maxPostsPerPoll).toArray().map((el) => {
      const e = $(el);
      const link = e.find('link').first().attr('href') || e.find('link').first().text().trim();
      const id = e.find('guid, id').first().text().trim() || link;
      const body = cheerio.load(`<div>${e.find('description, summary, content').first().text()}</div>`)('div').text().replace(/\s+/g, ' ').trim();
      return { externalId: id, url: link, author: a.handle, text: `${e.find('title').first().text().trim()}. ${body}`.slice(0, 1200), postedAt: iso(e.find('pubDate, updated, published').first().text()) };
    });
    return items.filter((i) => i.externalId);
  },
  readComments: async () => [],
  postReply: async () => { throw new Error('web feeds are read-only'); },
  canAutoPost: () => false,
};

export const adapters = { instagram: graph, facebook: graph, x, web };
export const adapterFor = (account) => adapters[account.platform];
