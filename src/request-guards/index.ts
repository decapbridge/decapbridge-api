import { defineHook } from '@directus/extensions-sdk';

export default defineHook(({ init }) => {
  // routes.before: req.accountability is already set.
  init('routes.before', ({ app }: any) => {
    const adminOnly = (req: any, res: any, next: any) => {
      if (!req.accountability?.admin) {
        return res
          .status(403)
          .json({ errors: [{ message: "You don't have permission to access this.", extensions: { code: 'FORBIDDEN' } }] });
      }
      return next();
    };

    // Regular users never import by URL; SSO avatars call FilesService directly.
    app.post('/files/import', adminOnly);

    // GraphQL exposes the same URL import as a mutation; DecapBridge clients are REST-only.
    app.use('/graphql', adminOnly);
  });
});
