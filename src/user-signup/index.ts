import type { HookConfig, HookExtensionContext } from '@directus/extensions';
import type { RolesService, UsersService, FilesService } from '@directus/api/services/index';
import type { User } from '@directus/types';
import { usersByEmail } from '../lib/users.js';

const SSO_AVATAR_TIMEOUT_MS = 3000;
const SELF_SIGNUP_FIELDS = ['email', 'password', 'first_name', 'last_name'];

type SsoFilterMeta = {
  provider?: string;
  identifier?: string;
  providerPayload?: { userInfo?: { picture?: string } };
};

const extractGooglePicture = (meta: unknown): { identifier: string; picture: string } | null => {
  const m = meta as SsoFilterMeta;
  if (m.provider !== 'google' || !m.identifier) return null;
  const picture = m.providerPayload?.userInfo?.picture;
  if (!picture) return null;
  return { identifier: m.identifier, picture };
};

// Google profile URLs end in `=s96-c`; bump to s256 for crisper rendering.
const upsizeGooglePictureUrl = (url: string): string => url.replace(/=s\d+-c$/, '=s256-c');

const importSsoAvatar = async (
  pictureUrl: string,
  identifier: string,
  uploadedBy: string | null,
  ctx: HookExtensionContext,
): Promise<string | null> => {
  let timer: NodeJS.Timeout | undefined;
  try {
    const schema = await ctx.getSchema();
    const filesService = new (ctx.services.FilesService as typeof FilesService)({ schema });
    const safeId = identifier.replace(/[^a-zA-Z0-9.@_-]+/g, '_');
    const body = {
      filename_download: `sso-avatar-${safeId}.jpg`,
      title: `SSO avatar (${identifier})`,
      ...(uploadedBy && { uploaded_by: uploadedBy }),
    };
    const fileId = await Promise.race([
      filesService.importOne(upsizeGooglePictureUrl(pictureUrl), body),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('SSO avatar import timeout')), SSO_AVATAR_TIMEOUT_MS);
      }),
    ]);
    return String(fileId);
  } catch (err) {
    ctx.logger.warn(`[user-signup] SSO avatar import failed: ${(err as Error).message}`);
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
};

const hook: HookConfig = async ({ filter, action }, ctx) => {
  const schema = await ctx.getSchema();
  const roles = new (ctx.services.RolesService as typeof RolesService)({ schema });
  const users = new (ctx.services.UsersService as typeof UsersService)({ schema });

  const [userRole] = await roles.readByQuery({
    filter: {
      name: {
        _eq: 'User',
      },
    },
    fields: ['id'],
  });
  const adminEmail = ctx.env['ADMIN_EMAIL'];
  const userRoleId = userRole?.['id'];
  if (userRoleId) {
    filter('users.create', (payload: any, _meta: any, context: any) => {
      // Non-admin API callers choose only these fields.
      const accountability = context?.accountability;
      const isUntrustedCaller = Boolean(accountability) && !accountability.admin;
      if (isUntrustedCaller) {
        payload = Object.fromEntries(
          Object.entries(payload).filter(([key]) => SELF_SIGNUP_FIELDS.includes(key)),
        );
      }
      // Bootstrap admin: created without a caller, keeps the role Directus assigns.
      if (payload.email === adminEmail && !isUntrustedCaller) {
        return payload;
      }
      return {
        ...payload,
        role: userRoleId,
        // Allow SSO for all users based on their email
        external_identifier: payload.email,
      };
    });
  }

  action('auth.login', async (meta) => {
    if (meta['status'] === 'success' && meta['user'] && meta['provider']) {
      await users.updateOne(meta['user'], {
        provider: meta['provider'],
      });
    }
  });

  filter<Pick<User, 'email' | 'first_name' | 'last_name' | 'provider' | 'avatar'> | undefined>(
    'auth.update',
    async (payload, meta) => {
      if (!payload?.email) {
        console.error('Missing email auth payload.');
        return;
      }

      const user = await usersByEmail(ctx.database, payload.email).first();
      if (!user) {
        console.error('User not found in "auth.update" filter.');
        return;
      }

      if (user['status'] === 'unverified') {
        // The provider vouches for the address; whoever registered it may not own it.
        Object.assign(payload, {
          status: 'active',
          password: null,
          first_name: payload.first_name ?? null,
          last_name: payload.last_name ?? null,
        });
      } else {
        // Only update these values if the user doesn't have anything already set.
        // If the user already hase these details, keep the existing ones.
        if (user['first_name']) {
          payload.first_name = user['first_name'];
        }
        if (user['last_name']) {
          payload.last_name = user['last_name'];
        }
      }

      const sso = extractGooglePicture(meta);
      if (sso && !user['avatar']) {
        const fileId = await importSsoAvatar(sso.picture, sso.identifier, user['id'] as string, ctx);
        if (fileId) {
          payload.avatar = fileId as unknown as User['avatar'];
        }
      }

      return payload;
    }
  );

  filter<Partial<User>>('auth.create', async (payload, meta) => {
    const sso = extractGooglePicture(meta);
    if (sso) {
      const fileId = await importSsoAvatar(sso.picture, sso.identifier, null, ctx);
      if (fileId) {
        payload.avatar = fileId as unknown as User['avatar'];
      }
    }
    return payload;
  });
};

export default hook;
