// Remembers every route as it is registered, so the API reference can be checked against the real server.
export const ROUTES = new Set();
export function track(router, prefix = '') {
  for (const m of ['get', 'post', 'patch', 'put', 'delete']) {
    const orig = router[m].bind(router);
    router[m] = (path, ...rest) => { if (typeof path === 'string') ROUTES.add(`${m.toUpperCase()} ${prefix}${path}`); return orig(path, ...rest); };
  }
  return router;
}
