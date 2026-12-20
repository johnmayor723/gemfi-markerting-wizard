const env = process.env;

export const config = {
  port: Number(env.PORT || 3000),
  // Superuser-ish connection, used only for migrations.
  migrateUrl: env.MIGRATE_URL || 'postgres://postgres@/agent?host=/tmp&port=5433',
  // Restricted role the app runs as; row-level security applies to it.
  databaseUrl: env.DATABASE_URL || 'postgres://agent_app:agent_app@/agent?host=/tmp&port=5433',
  redisUrl: env.REDIS_URL || 'redis://127.0.0.1:6380',
  // Creates workspaces. Keep it out of client hands.
  adminKey: env.ADMIN_KEY || '',
  openrouterKey: env.OPENROUTER_API_KEY || '',
  anthropicKey: env.ANTHROPIC_API_KEY || '',
};

// Crawler settings. allowPrivateHosts exists only so tests can crawl a local fixture.
config.crawl = {
  userAgent: `MarketingAgentBot/0.1 (+contact: ${env.CRAWL_CONTACT || 'set CRAWL_CONTACT'})`,   // sites see this; give a real contact
  maxPages: Number(env.CRAWL_MAX_PAGES || 15),
  maxBytes: 1_500_000,
  timeoutMs: 10_000,
  delayMs: Number(env.CRAWL_DELAY_MS || 300),
  readSocial: env.SKIP_SOCIAL_READ !== '1',
  allowPrivateHosts: env.ALLOW_PRIVATE_HOSTS === '1',
};

config.braveKey = env.BRAVE_API_KEY || '';

config.mail = {
  secretKey: env.SECRET_KEY || 'dev-secret-change-me',          // encrypts DKIM keys and signs unsubscribe links
  smtpUrl: env.SMTP_URL || '',                                   // your mail service, e.g. smtps://user:pass@mail.example.com:465
  publicUrl: (env.PUBLIC_URL || 'http://localhost:3000').replace(/\/$/, ''),
  spfInclude: env.SPF_INCLUDE || '',                             // what your mail service tells you to include in SPF
  dmarcReportTo: env.DMARC_REPORT_TO || '',
  windowStart: Number(env.SEND_WINDOW_START || 8),
  windowEnd: Number(env.SEND_WINDOW_END || 17),
};

config.social = {
  graphBase: (env.GRAPH_API_BASE || 'https://graph.facebook.com/v21.0').replace(/\/$/, ''),   // Instagram and Facebook
  xBase: (env.X_API_BASE || 'https://api.x.com/2').replace(/\/$/, ''),
  xReadToken: env.X_BEARER_TOKEN || '',                          // reads other accounts' public posts
  postWindowStart: Number(env.SOCIAL_POST_START || 8),
  postWindowEnd: Number(env.SOCIAL_POST_END || 21),
  maxPostsPerPoll: 10,
  maxCommentsPerPost: 50,
};

config.apiRatePerMin = Number(env.API_RATE_PER_MIN || 600);   // per API key

// Refuses to start in production with development defaults. Returns the list of problems.
export function productionProblems(c = config, e = env) {
  const bad = [];
  const weak = (v, n) => !v || v.length < n || /change-?me|dev-secret|password|secret$/i.test(v);
  if (weak(c.adminKey, 24)) bad.push('ADMIN_KEY must be a random value of at least 24 characters');
  if (weak(c.mail.secretKey, 32)) bad.push('SECRET_KEY must be a random value of at least 32 characters');
  if (/agent_app:agent_app@/.test(c.databaseUrl)) bad.push('DATABASE_URL still uses the default agent_app password');
  if (!/^https:\/\//.test(c.mail.publicUrl)) bad.push('PUBLIC_URL must be an https address');
  if (!e.CRAWL_CONTACT) bad.push('CRAWL_CONTACT must be an email or web address that website owners can reach you on');
  if (c.crawl.allowPrivateHosts) bad.push('ALLOW_PRIVATE_HOSTS must not be set');
  return bad;
}
export function assertProduction() {
  if (env.NODE_ENV !== 'production') return;
  const bad = productionProblems();
  if (bad.length) { console.error('Refusing to start:\n - ' + bad.join('\n - ')); process.exit(1); }
}
