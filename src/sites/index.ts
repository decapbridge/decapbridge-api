import type { EndpointConfig } from '@directus/extensions';
import type {
  UsersService,
  AuthenticationService,
  ItemsService,
  MailService,
  SettingsService,
} from '@directus/api/services/index';
import { isDirectusError, ForbiddenError, InvalidPayloadError, InvalidTokenError, InvalidCredentialsError } from '@directus/errors';
import { DEFAULT_AUTH_PROVIDER } from '@directus/api/constants';
import type { Item, User } from '@directus/types';
import { getSecret } from '@directus/api/utils/get-secret';
import { getMilliseconds } from '@directus/api/utils/get-milliseconds';
import { verifyAccessJWT } from '@directus/api/utils/jwt';
import isDirectusJWT from '@directus/api/utils/is-directus-jwt';
import { getSimpleHash } from '@directus/utils';
import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import { parse, stringify } from 'qs';
import { usersByEmail } from '../lib/users.js';

const FREE_COLLABORATORS_LIMIT = 10;

// Stored invite_token:
// - `sha256:<hex>`: emailed, so its bearer controls the invited mailbox.
// - raw: no mail server, so the inviter shares the link by hand.
const INVITE_HASH_PREFIX = 'sha256:';
const SET_PASSWORD_TOKEN_TTL = '1h';

// The issuer keeps a CMS code from passing as a Directus access token.
const CMS_CODE_ISSUER = 'decapbridge-cms-code';

const sha256Hex = (value: string) => crypto.createHash('sha256').update(value).digest('hex');
const safeEqual = (a: string, b: string) => {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
};
const inviteTokenMatches = (stored: unknown, presented: string): boolean => {
  if (typeof stored !== 'string' || !stored) return false;
  if (stored.startsWith(INVITE_HASH_PREFIX)) return safeEqual(stored, INVITE_HASH_PREFIX + sha256Hex(presented));
  return safeEqual(stored, presented);
};

// gotrue posts the /token body as application/x-www-form-urlencoded, which Directus's global
// express.json() leaves unparsed. We must read the raw stream ourselves — but a synchronous
// req.read() returns null when the body isn't buffered yet, intermittently dropping the payload.
// Await the stream instead so the body is read reliably every time.
const readRawBody = (req: any): Promise<string> =>
  new Promise((resolve, reject) => {
    if (req.readableEnded) {
      resolve('');
      return;
    }
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });


// Build the redirect back to the CMS after SSO. Prefer the redirect_uri the CMS itself sent
// (Decap's own origin+pathname), but only when it matches the stored cms_url's origin, to
// avoid an open redirect. Use the URL API so query params land before any #fragment in
// cms_url (e.g. "https://site.com/admin/#/") -- Decap only reads location.search.
const buildCmsRedirect = (cmsUrl: string, requestedUri: unknown, params: Record<string, string>) => {
  try {
    let url = new URL(cmsUrl);
    if (typeof requestedUri === 'string' && requestedUri) {
      try {
        const requested = new URL(requestedUri);
        if (requested.origin === url.origin) {
          url = requested;
        }
      } catch {
        // ignore malformed redirect_uri
      }
    }
    for (const [key, value] of Object.entries(params)) {
      url.searchParams.set(key, value);
    }
    return url.href;
  } catch {
    // cms_url isn't a valid URL -- fall back to the legacy concatenation
    return `${cmsUrl}?${new URLSearchParams(params)}`;
  }
};

const testSitePermissions = async (public_url: string, siteId: string, token: string) => {
  const permissionsTestResponse = await fetch(`${public_url}/items/sites/${siteId}`, {
    headers: {
      Authorization: `Bearer ${token}`,
    },
  });
  const { data } = (await permissionsTestResponse.json()) as { data?: Item };
  if (!data?.['id']) {
    throw new InvalidPayloadError({ reason: "You don't have permission to access this site" });
  }
};

const endpoint: EndpointConfig = (router, ctx) => {
  const public_url = ctx.env['PUBLIC_URL'];

  // Shared error handling. Logs at debug so the failing `stage` surfaces under LOG_LEVEL=debug
  // without adding noise at the default level, then responds in the route's native format.
  type ErrorLog = { route: string; siteId?: string; stage?: string };

  const sendError = (res: any, error: unknown, log: ErrorLog) => {
    ctx.logger.debug({ ...log, err: error }, `${log.route} failed`);
    if (isDirectusError(error)) {
      return res.status(error.status).json({ error: error.code, error_description: error.message });
    }
    return res.status(500).json({ error: (error as Error).name, error_description: (error as Error).message });
  };

  // For the auth-redirect routes (pkce, sso-callback): log the failure, then bounce the
  // browser to a URL the caller computes (login page or CMS, with the error in the query string).
  const sendRedirectError = (res: any, error: unknown, redirectUrl: string, log: ErrorLog) => {
    ctx.logger.debug({ ...log, err: error }, `${log.route} failed`);
    return res.redirect(redirectUrl);
  };

  const isSiteMember = async (site: Item, userId: string) =>
    site['user_created'] === userId ||
    Boolean(
      await ctx.database('sites_directus_users').where({ sites_id: site['id'], directus_users_id: userId }).first(),
    );

  router.post('/:siteId/code', async (req, res) => {
    const schema = await ctx.getSchema();
    const sites = new (ctx.services.ItemsService as typeof ItemsService)('sites', { schema });
    const siteId = req.params['siteId'];

    try {
      const userId = (req as any).accountability?.user;
      if (!userId || !(await isSiteMember(await sites.readOne(siteId), userId))) {
        throw new ForbiddenError();
      }
      const code = jwt.sign({ site: siteId }, getSecret(), {
        subject: userId,
        expiresIn: '60s',
        issuer: CMS_CODE_ISSUER,
      });
      return res.json({ code });
    } catch (error) {
      return sendError(res, error, { route: 'code', siteId });
    }
  });

  router.post('/:siteId/token', async (req, res) => {
    const schema = await ctx.getSchema();
    const auth = new (ctx.services.AuthenticationService as typeof AuthenticationService)({ schema });
    const users = new (ctx.services.UsersService as typeof UsersService)({ schema });
    const sites = new (ctx.services.ItemsService as typeof ItemsService)('sites', { schema });
    const siteId = req.params['siteId'];

    // Tracks how far token issuance progressed, so failures can be pinpointed at LOG_LEVEL=debug.
    let stage = 'parse-body';

    try {
      // Prefer a body Directus already parsed (JSON); otherwise read the urlencoded gotrue payload.
      const body: any =
        req.body && Object.keys(req.body).length ? req.body : parse(await readRawBody(req));
      const grantType = body.code ? 'code' : body.username && body.password ? 'password' : 'unknown';
      ctx.logger.debug({ siteId, grantType, contentType: req.headers['content-type'] }, 'Token request received');

      stage = 'load-site';
      const site = await sites.readOne(siteId);
      if (!site) {
        throw new InvalidPayloadError({ reason: 'Site does not exist' });
      }

      let user: User;
      if (body.code) {
        stage = 'verify-code';
        let claims: jwt.JwtPayload;
        try {
          claims = jwt.verify(body.code, getSecret(), { issuer: CMS_CODE_ISSUER }) as jwt.JwtPayload;
        } catch {
          throw new InvalidCredentialsError();
        }
        if (claims['site'] !== site['id'] || !claims.sub) {
          throw new InvalidCredentialsError();
        }
        user = (await users.readOne(claims.sub)) as User;
        if (user.status !== 'active') {
          throw new InvalidCredentialsError();
        }
      } else if (body.username && body.password) {
        const [maybeUser] = (await users.readByQuery({
          filter: {
            email: {
              _eq: body.username,
            },
          },
        })) as User[];
        if (!maybeUser) {
          throw new InvalidPayloadError({ reason: 'User does not exist' });
        }
        user = maybeUser;
        stage = 'login';
        await auth.login(DEFAULT_AUTH_PROVIDER, { email: body.username, password: body.password });
      } else {
        throw new InvalidPayloadError({ reason: 'Missing "username", "password" or "code" field.' });
      }

      const full_name = user['first_name'] ? `${user['first_name']} ${user['last_name']}` : undefined;
      const avatar_url = user['avatar'] ? `${public_url}/assets/${user['avatar']}?key=system-medium-cover` : undefined;
      const userData = {
        email: user['email'],
        first_name: user['first_name'],
        last_name: user['last_name'],
        full_name: full_name,
        avatar_url: avatar_url,
      };

      stage = 'verify-site-access';
      if (!(await isSiteMember(site, user['id']))) {
        throw new InvalidPayloadError({ reason: "You don't have permission to access this site" });
      }

      // No session: request-guards limits app_metadata tokens to GET /sites/:siteId/user.
      const ttl = ctx.env['ACCESS_TOKEN_TTL'];
      const accessToken = jwt.sign(
        {
          ...userData,
          app_metadata: {
            git_provider: site['git_provider'],
            repo: site['repo'],
            access_token: site['access_token'],
            hide_commit_author: site['hide_commit_author'],
          },
          id: user['id'],
          role: user['role'],
          app_access: false,
          admin_access: false,
        },
        getSecret(),
        { expiresIn: ttl, issuer: 'directus' },
      );

      ctx.logger.debug({ siteId, userId: user['id'] }, 'Issued access token');
      return res.json({
        ...userData,
        token_type: 'bearer',
        access_token: accessToken,
        expires_in: getMilliseconds(ttl),
        refresh_token: '',
        user_metadata: userData,
      });
    } catch (error) {
      return sendError(res, error, { route: 'token', siteId, stage });
    }
  });

  router.get('/:siteId/pkce', async (req, res) => {
    const schema = await ctx.getSchema();
    const sites = new (ctx.services.ItemsService as typeof ItemsService)('sites', { schema });
    const settings = new (ctx.services.SettingsService as typeof SettingsService)({ schema });
    const { project_url } = await settings.readSingleton({});
    const siteId = req.params['siteId'];

    try {
      const site = await sites.readOne(siteId);
      if (!site) {
        throw new InvalidPayloadError({ reason: 'Site does not exist' });
      }

      const queryParams: any = {
        site_id: site['id'],
        site_name: site['name'] || site['repo'].split('/')[1],
        state: String(req.query['state']),
        redirect_uri: req.query['redirect_uri'],
      };
      if (site['logo']) {
        queryParams['site_logo'] = `${public_url}/assets/${site['logo']}`;
      }
      if (site['color']) {
        queryParams['site_color'] = site['color'];
      }

      const queryString = stringify(queryParams);
      return res.redirect(`${project_url}/auth/login?${queryString}`);
    } catch (error) {
      const redirectUrl = `${project_url}/auth/login?error=${encodeURIComponent((error as Error).message)}`;
      return sendRedirectError(res, error, redirectUrl, { route: 'pkce', siteId });
    }
  });

  router.get('/:siteId/sso-callback', async (req, res) => {
    const schema = await ctx.getSchema();
    const sites = new (ctx.services.ItemsService as typeof ItemsService)('sites', { schema });
    const settings = new (ctx.services.SettingsService as typeof SettingsService)({ schema });
    const { project_url } = await settings.readSingleton({});
    const siteId = req.params['siteId'];
    let stage = 'load-site';

    try {
      if (req.query['reason']) {
        // TODO there's missing params in the URL here...
        return res.redirect(`${project_url}/auth/login?error=${req.query['reason']}`);
      }

      const site = await sites.readOne(siteId);
      if (!site) {
        throw new InvalidPayloadError({ reason: 'Site does not exist' });
      }

      if (!req.query['state']) {
        throw new InvalidPayloadError({ reason: 'Missing "state" field in query parameters.' });
      }

      try {
        stage = 'verify-site-access';
        const token = req.cookies[ctx.env['SESSION_COOKIE_NAME'] as string];

        await testSitePermissions(public_url, site['id'], token);

        // Exchange cookie for jwt
        stage = 'verify-jwt';
        if (!isDirectusJWT(token)) {
          throw new InvalidTokenError();
        }
        const payload = verifyAccessJWT(token, getSecret());
        const refreshToken = payload.session;
        if (!refreshToken) {
          throw new InvalidTokenError();
        }

        // TODO: Remove the token from the session?

        // Route the handoff through the web app instead of straight to the CMS: the web
        // /auth/sso-callback page consumes the code and seeds a persistent dashboard session
        // (SSO otherwise leaves no client-side session behind, forcing a full SSO round-trip
        // on every CMS visit), then forwards to the PKCE login page, whose normal handoff
        // delivers a fresh code to the CMS.
        try {
          const requestedUri = req.query['redirect_uri'];
          if (typeof requestedUri === 'string' && requestedUri) {
            const loginUrl = new URL(`${project_url}/auth/login`);
            loginUrl.searchParams.set('site_id', String(site['id']));
            loginUrl.searchParams.set('state', String(req.query['state']));
            loginUrl.searchParams.set('redirect_uri', requestedUri);
            const webUrl = new URL(`${project_url}/auth/sso-callback`);
            webUrl.searchParams.set('code', refreshToken);
            webUrl.searchParams.set('redirect_uri', loginUrl.href);
            return res.clearCookie(ctx.env['SESSION_COOKIE_NAME']).redirect(webUrl.href);
          }
        } catch {
          // fall through to the error below
        }

        throw new InvalidPayloadError({ reason: 'Missing or invalid "redirect_uri" query parameter.' });
      } catch (error) {
        const [errMsg, errDesc] = (error as Error).message.split('.');
        const redirectUrl = buildCmsRedirect(site['cms_url'], req.query['redirect_uri'], {
          state: String(req.query['state']),
          error: errMsg ?? '',
          error_description: errDesc ?? '',
        });
        return sendRedirectError(res, error, redirectUrl, { route: 'sso-callback', siteId, stage });
      }
    } catch (error) {
      const redirectUrl = `${project_url}/auth/login?error=${(error as Error).message}`;
      return sendRedirectError(res, error, redirectUrl, { route: 'sso-callback', siteId, stage });
    }
  });

  router.get('/:siteId/user', async (req, res) => {
    const schema = await ctx.getSchema();
    const users = new (ctx.services.UsersService as typeof UsersService)({ schema });
    const maybeUserId = (req as any).accountability?.user;
    const siteId = req.params['siteId'];
    try {
      if (maybeUserId) {
        const user = await users.readOne(maybeUserId);
        const full_name = user['first_name'] ? `${user['first_name']} ${user['last_name']}` : undefined;
        const avatar_url = user['avatar']
          ? `${public_url}/assets/${user['avatar']}?key=system-medium-cover`
          : undefined;
        return res.json({
          ...user,
          user_metadata: {
            ...user,
            full_name,
            avatar_url,
          },
          app_metadata: {
            provider: 'email',
          },
        });
      } else {
        return res.status(403).send('Unauthorized');
      }
    } catch (error) {
      return sendError(res, error, { route: 'user', siteId });
    }
  });

  router.post('/:siteId/invite', async (req, res) => {
    const schema = await ctx.getSchema();
    const users = new (ctx.services.UsersService as typeof UsersService)({ schema });
    const sites = new (ctx.services.ItemsService as typeof ItemsService)('sites', {
      schema,
      accountability: (req as any).accountability,
    });
    const collaborators = new (ctx.services.ItemsService as typeof ItemsService)('sites_directus_users', { schema });
    const mail = new (ctx.services.MailService as typeof MailService)({ schema });
    const settings = new (ctx.services.SettingsService as typeof SettingsService)({ schema });
    const siteId = req.params['siteId'];
    let stage = 'validate-input';

    try {
      const { email, first_name, last_name } = req.body ?? {};
      const optionalString = (value: unknown) => value === undefined || value === null || typeof value === 'string';
      if (typeof email !== 'string' || !email) {
        throw new InvalidPayloadError({ reason: 'Missing "email" field in body' });
      }
      if (!optionalString(first_name) || !optionalString(last_name)) {
        throw new InvalidPayloadError({ reason: '"first_name" and "last_name" must be strings' });
      }

      // Before any write: the users service below runs without accountability.
      stage = 'authorize-caller';
      const maybeUserId = (req as any).accountability?.user;
      const site = await sites.readOne(siteId);
      if (!site) {
        throw new InvalidPayloadError({ reason: 'Site does not exist' });
      }

      const isOwner = site['user_created'] === maybeUserId;
      let isAdmin = false;
      if (!isOwner && maybeUserId) {
        const [adminRow] = await collaborators.readByQuery({
          filter: {
            sites_id: { _eq: site['id'] },
            directus_users_id: { _eq: maybeUserId },
            role: { _eq: 'admin' },
          },
          limit: 1,
        });
        isAdmin = Boolean(adminRow);
      }
      if (!isOwner && !isAdmin) {
        throw new InvalidPayloadError({ reason: 'Only the site owner or an admin can invite collaborators' });
      }

      stage = 'resolve-invited-user';
      let invitedUser = await usersByEmail(ctx.database, email).first();

      if (!invitedUser) {
        await users.createOne({
          email: email.toLowerCase(),
          first_name,
          last_name,
        });
      } else if (invitedUser.status === 'unverified') {
        // The invite goes to the mailbox; whoever registered the address may not own it.
        await users.updateOne(invitedUser.id, {
          status: 'active',
          password: null,
          first_name: first_name ?? null,
          last_name: last_name ?? null,
        });
      }

      invitedUser = await usersByEmail(ctx.database, email).first();
      if (!invitedUser) {
        throw new Error('Could not create user.');
      }

      if (invitedUser.id === maybeUserId) {
        throw new InvalidPayloadError({ reason: 'Cannot invite yourself' });
      }

      const [maybeAlreadyInvited] = await collaborators.readByQuery({
        filter: {
          sites_id: { _eq: site['id'] },
          directus_users_id: { _eq: invitedUser['id'] },
        },
      });

      if (maybeAlreadyInvited) {
        throw new InvalidPayloadError({ reason: 'User was already invited' });
      }

      // Enforce free account collaborator limit
      stage = 'enforce-limit';
      const siteOwner = await users.readOne(site['user_created'], { fields: ['stripe_subscription_status'] });
      if (siteOwner['stripe_subscription_status'] !== 'active') {
        const existingCollaborators = await collaborators.readByQuery({
          filter: { sites_id: { _eq: site['id'] } },
          aggregate: { count: ['id'] },
        });
        const totalUsers = Number(existingCollaborators[0]?.['count']?.['id'] ?? 0) + 1; // +1 for owner
        if (totalUsers >= FREE_COLLABORATORS_LIMIT) {
          throw new InvalidPayloadError({
            reason: `Free accounts are limited to ${FREE_COLLABORATORS_LIMIT} collaborators per site. Please upgrade your plan to invite more collaborators.`,
          });
        }
      }

      stage = 'create-collaborator';
      const token = crypto.randomBytes(32).toString('hex');
      const emailConfigured = Boolean(ctx.env['EMAIL_FROM']);

      await collaborators.createOne({
        sites_id: site['id'],
        directus_users_id: invitedUser['id'],
        invite_token: emailConfigured ? INVITE_HASH_PREFIX + sha256Hex(token) : token,
      });
      const queryParams = {
        user_id: invitedUser['id'],
        token,
      };
      const queryString = stringify(queryParams);
      const joinUrl = `${public_url}/sites/${site['id']}/join?${queryString}`;

      const { project_url } = await settings.readSingleton({});
      const forgotPassword = `${project_url}/auth/password/forgot?email=${encodeURIComponent(invitedUser['email']!)}`;
      const projectName = site['name'] || site['repo'].split('/')[1];

      const mailData: any = {
        projectName,
        url: joinUrl,
        forgotPassword,
      };
      if (site['logo']) {
        mailData['projectLogo'] = `${public_url}/assets/${site['logo']}`;
      }
      if (site['color']) {
        mailData['projectColor'] = site['color'];
      }

      let emailSent = false;
      if (emailConfigured) {
        try {
          await mail.send({
            to: invitedUser['email']!,
            subject: `You've been invited to ${projectName}`,
            template: {
              name: 'site-invitation',
              data: mailData,
            },
          });
          emailSent = true;
        } catch (err) {
          ctx.logger.warn(`Failed to send invitation email to ${invitedUser['email']}: ${(err as Error).message}`);
        }
      } else {
        ctx.logger.debug('Email not configured (EMAIL_FROM not set), skipping invitation email');
      }

      return res.json({
        success: true,
        emailSent,
      });
    } catch (error) {
      return sendError(res, error, { route: 'invite', siteId, stage });
    }
  });

  router.get('/:siteId/join', async (req, res) => {
    const schema = await ctx.getSchema();
    const sites = new (ctx.services.ItemsService as typeof ItemsService)('sites', { schema });
    const users = new (ctx.services.UsersService as typeof UsersService)({ schema });
    const collaborators = new (ctx.services.ItemsService as typeof ItemsService)('sites_directus_users', { schema });
    const settings = new (ctx.services.SettingsService as typeof SettingsService)({ schema });
    const { project_url } = await settings.readSingleton({});
    const siteId = req.params['siteId'];
    let stage = 'load-site';

    try {
      const site = await sites.readOne(siteId);
      if (!site) {
        throw new InvalidPayloadError({ reason: 'Site does not exist' });
      }
      const userId = req.query['user_id'];
      if (typeof userId !== 'string') {
        throw new InvalidPayloadError({ reason: 'userId query parameter is missing or invalid' });
      }
      const token = req.query['token'];
      if (typeof token !== 'string') {
        throw new InvalidPayloadError({ reason: 'token query parameter is missing or invalid' });
      }

      const user = (await users.readOne(userId)) as User | undefined;
      if (!user) {
        throw new InvalidPayloadError({ reason: 'User does not exist' });
      }

      // Validate and clear the invite token
      stage = 'validate-invite-token';
      const [collaboratorRecord] = await collaborators.readByQuery({
        filter: {
          sites_id: { _eq: site['id'] },
          directus_users_id: { _eq: userId },
        },
      });
      const storedInviteToken = collaboratorRecord?.['invite_token'];
      const needsToSetPassword = site['auth_type'] === 'classic' && !user.password;
      if (collaboratorRecord && !storedInviteToken && !needsToSetPassword) {
        // A used link still takes a collaborator who can log in to the CMS.
        return res.redirect(site['cms_url']);
      }
      if (!collaboratorRecord || !inviteTokenMatches(storedInviteToken, token)) {
        throw new InvalidPayloadError({ reason: 'Invalid or expired invite token' });
      }
      await collaborators.updateOne(collaboratorRecord['id'], { invite_token: null });

      let redirectUrl = site['cms_url'];

      const isFirstLogin = user.provider === 'default' && !user.password;

      if (isFirstLogin || needsToSetPassword) {
        // Set-password from an invite needs an emailed link or a never-used account;
        // everyone else gets the reset email.
        stage = 'authorize-set-password';
        const deliveredByEmail = String(storedInviteToken).startsWith(INVITE_HASH_PREFIX);
        let canSetPassword = deliveredByEmail;
        if (!canSetPassword && user.provider === 'default' && !user.last_access) {
          const [ownedSite] = await sites.readByQuery({ filter: { user_created: { _eq: userId } }, limit: 1 });
          const [otherMembership] = await collaborators.readByQuery({
            filter: { directus_users_id: { _eq: userId }, sites_id: { _neq: site['id'] } },
            limit: 1,
          });
          canSetPassword = !ownedSite && !otherMembership;
        }
        if (!canSetPassword) {
          return res.redirect(`${project_url}/auth/password/forgot?email=${encodeURIComponent(user.email!)}`);
        }

        const setPasswordToken = jwt.sign(
          { email: user.email, scope: 'password-reset', hash: getSimpleHash('' + user.password) },
          getSecret(),
          { expiresIn: SET_PASSWORD_TOKEN_TTL, issuer: 'directus' },
        );
        const queryParams: any = {
          token: setPasswordToken,
          site_id: site['id'],
          site_name: site['name'] || site['repo'].split('/')[1],
          redirect_uri: redirectUrl,
          email: user.email,
          first_name: user.first_name,
          last_name: user.last_name,
          avatar: user.avatar,
          auth_type: site['auth_type'],
        };
        if (site['logo']) {
          queryParams['site_logo'] = `${public_url}/assets/${site['logo']}`;
        }
        if (site['color']) {
          queryParams['site_color'] = site['color'];
        }
        const queryString = stringify(queryParams);
        redirectUrl = `${project_url}/auth/finalize?${queryString}`;
      }

      return res.redirect(redirectUrl);
    } catch (error) {
      const redirectUrl = `${project_url}/auth/login?error=${encodeURIComponent('This invite link is no longer valid.')}`;
      return sendRedirectError(res, error, redirectUrl, { route: 'join', siteId, stage });
    }
  });

  router.post('/:siteId/transfer-ownership', async (req, res) => {
    const schema = await ctx.getSchema();
    const users = new (ctx.services.UsersService as typeof UsersService)({ schema });
    const sites = new (ctx.services.ItemsService as typeof ItemsService)('sites', {
      schema,
      accountability: (req as any).accountability,
    });
    const collaborators = new (ctx.services.ItemsService as typeof ItemsService)('sites_directus_users', { schema });
    const mail = new (ctx.services.MailService as typeof MailService)({ schema });
    const settings = new (ctx.services.SettingsService as typeof SettingsService)({ schema });
    const siteId = req.params['siteId'];
    let stage = 'validate-input';

    try {
      const callerId = (req as any).accountability?.user;
      if (!callerId) {
        throw new InvalidPayloadError({ reason: 'Authentication required' });
      }

      const { email } = req.body ?? {};
      if (!email || typeof email !== 'string') {
        throw new InvalidPayloadError({ reason: 'Missing or invalid "email" field in body' });
      }

      stage = 'authorize-owner';
      const site = await sites.readOne(siteId);
      if (!site) {
        throw new InvalidPayloadError({ reason: 'Site does not exist' });
      }

      if (site['user_created'] !== callerId) {
        throw new InvalidPayloadError({ reason: 'Only the site owner can transfer ownership' });
      }

      const recipient = await usersByEmail(ctx.database, email).first();
      if (!recipient) {
        throw new InvalidPayloadError({ reason: 'No user found with that email' });
      }

      if (recipient.id === callerId) {
        throw new InvalidPayloadError({ reason: 'You are already the owner of this site' });
      }

      const [collaboratorRow] = await collaborators.readByQuery({
        filter: {
          sites_id: { _eq: site['id'] },
          directus_users_id: { _eq: recipient.id },
        },
        limit: 1,
      });

      if (!collaboratorRow) {
        throw new InvalidPayloadError({
          reason: 'User must be a collaborator on this site before becoming owner',
        });
      }

      stage = 'transfer';
      await ctx.database.transaction(async (trx) => {
        await trx('sites_directus_users')
          .where({ id: collaboratorRow['id'] })
          .update({ directus_users_id: callerId, invite_token: null });
        await trx('sites').where({ id: site['id'] }).update({ user_created: recipient.id });
      });

      const projectName = site['name'] || site['repo'].split('/')[1];
      const oldOwner = (await users.readOne(callerId, { fields: ['email', 'first_name'] })) as User;

      if (ctx.env['EMAIL_FROM']) {
        try {
          await mail.send({
            to: oldOwner['email']!,
            subject: `Ownership of ${projectName} was transferred`,
            text: `Hi${oldOwner['first_name'] ? ' ' + oldOwner['first_name'] : ''},\n\nOwnership of ${projectName} was transferred to ${recipient.email}. You remain a collaborator on the site. If this wasn't you, contact support immediately.\n`,
          });
        } catch (err) {
          ctx.logger.warn(`Failed to send transfer email to old owner: ${(err as Error).message}`);
        }

        try {
          const { project_url } = await settings.readSingleton({});
          await mail.send({
            to: recipient.email!,
            subject: `You are now the owner of ${projectName}`,
            text: `Hi${recipient.first_name ? ' ' + recipient.first_name : ''},\n\nYou are now the owner of ${projectName}. Manage it at: ${project_url}/dashboard/sites\n`,
          });
        } catch (err) {
          ctx.logger.warn(`Failed to send transfer email to new owner: ${(err as Error).message}`);
        }
      }

      return res.json({
        success: true,
        new_owner_id: recipient.id,
      });
    } catch (error) {
      return sendError(res, error, { route: 'transfer-ownership', siteId, stage });
    }
  });
};

export default endpoint;
