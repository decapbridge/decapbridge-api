import { defineHook } from '@directus/extensions-sdk';
import jwt from 'jsonwebtoken';
import { usersByEmail } from '../lib/users.js';

const hasInheritedKey = (value: unknown): boolean =>
  typeof value === 'object' &&
  value !== null &&
  Object.entries(value).some(([key, child]) => key in Object.prototype || hasInheritedKey(child));

export default defineHook(({ init }, { database }) => {
  const forbidden = (res: any) =>
    res
      .status(403)
      .json({ errors: [{ message: "You don't have permission to access this.", extensions: { code: 'FORBIDDEN' } }] });

  const adminOnly = (req: any, res: any, next: any) => (req.accountability?.admin ? next() : forbidden(res));

  // middlewares.before: Directus has not parsed the query or authenticated the caller yet.
  init('middlewares.before', ({ app }: any) => {
    // A `deep` sent as JSON keeps the keys named after Object.prototype members, which the bracketed
    // form drops and Directus then walks into (GHSA-gwvv-rr68-cmv6).
    app.use((req: any, res: any, next: any) => {
      const { deep } = req.query;
      if (typeof deep !== 'string') return next();
      try {
        return hasInheritedKey(JSON.parse(deep)) ? forbidden(res) : next();
      } catch {
        return next();
      }
    });

    // Deployments are unused, and their webhook route sits before authentication.
    app.use('/deployments', (_req: any, res: any) => forbidden(res));
  });

  // routes.before: the token is verified and req.accountability is set.
  init('routes.before', ({ app }: any) => {
    // Tokens issued to a CMS carry app_metadata; dashboard tokens never do.
    app.use((req: any, res: any, next: any) => {
      const claims = req.token ? jwt.decode(req.token) : null;
      const isCmsToken = Boolean(claims && typeof claims === 'object' && claims['app_metadata']);
      const isOwnUserRoute = req.method === 'GET' && /^\/sites\/[^/]+\/user\/?$/.test(req.path);
      return isCmsToken && !isOwnUserRoute ? forbidden(res) : next();
    });

    // Update and delete by query evaluate the filter without read permissions (GHSA-2xcm-7h22-3m66).
    app.use((req: any, res: any, next: any) => {
      const isQueryWrite = ['PATCH', 'DELETE'].includes(req.method) && req.body?.query !== undefined;
      return isQueryWrite && !req.accountability?.admin ? forbidden(res) : next();
    });

    // No DecapBridge client uses these, and on Directus 11 each one costs the server heavy work or acts
    // before its permission check: a query in a SEARCH body, the hash and import utilities, the owner
    // report under /settings, schema uploads, zip downloads, the API specs.
    app.search('*', adminOnly);
    app.use('/utils', adminOnly);
    app.use('/settings', adminOnly);
    app.use('/schema', adminOnly);
    app.use('/server/specs', adminOnly);
    app.post('/assets/*', adminOnly);

    // Directus checks an absolute SSO redirect against the allow list; a relative one slips through (GHSA-mx4v-3x73-73jq).
    app.get('/auth/login/:provider', (req: any, res: any, next: any) => {
      const { redirect } = req.query;
      const isAbsolute = typeof redirect === 'string' && URL.canParse(redirect);
      return redirect === undefined || isAbsolute ? next() : forbidden(res);
    });

    app.use('/files', (req: any, res: any, next: any) => (req.accountability?.user ? next() : forbidden(res)));

    // Regular users never import by URL; SSO avatars call FilesService directly.
    app.post('/files/import', adminOnly);

    // GraphQL exposes the same URL import as a mutation; DecapBridge clients are REST-only.
    app.use('/graphql', adminOnly);

    // MCP tools include update and delete by query.
    app.use('/mcp', adminOnly);

    // Directus keeps the first password when an unverified address registers again.
    app.post('/users/register', (req: any, _res: any, next: any) => {
      const email = req.body?.email;
      if (typeof email !== 'string') return next();
      return usersByEmail(database, email)
        .where({ status: 'unverified' })
        .delete()
        .then(() => next(), next);
    });
  });
});
