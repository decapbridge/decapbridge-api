import { defineHook } from '@directus/extensions-sdk';
import jwt from 'jsonwebtoken';
import { usersByEmail } from '../lib/users.js';

export default defineHook(({ init }, { database }) => {
  // routes.before: the token is verified and req.accountability is set.
  init('routes.before', ({ app }: any) => {
    const forbidden = (res: any) =>
      res
        .status(403)
        .json({ errors: [{ message: "You don't have permission to access this.", extensions: { code: 'FORBIDDEN' } }] });

    const adminOnly = (req: any, res: any, next: any) => (req.accountability?.admin ? next() : forbidden(res));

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
