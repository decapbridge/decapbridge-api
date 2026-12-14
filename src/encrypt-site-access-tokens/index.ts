import type { HookConfig } from '@directus/extensions';
import { InvalidPayloadError } from '@directus/errors';
import crypto from 'crypto';



const hook: HookConfig = async ({ filter }, ctx) => {

  // The gateway decrypts with the same key and layout: SECRET padded to 32 bytes;
  // base64 of iv (12 bytes) + ciphertext + auth tag (16 bytes).
  const keyStr = ctx.env['SECRET'].padEnd(32, '\0');
  const key = Buffer.from(keyStr, 'utf8');

  function encrypt(text: string) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);

    let encrypted = cipher.update(text, 'utf8', 'base64');
    encrypted += cipher.final('base64');

    const authTag = cipher.getAuthTag();

    encrypted = Buffer.concat([iv, Buffer.from(encrypted, 'base64'), authTag]).toString('base64');

    return `encrypted_${encrypted}`
  }

  const encryptAccessToken = (payload: any) => {
    if (payload.access_token) {
      return {
        ...payload,
        access_token: encrypt(payload.access_token),
      };
    }
    return payload;
  }

  // A stored token must not be re-aimed at another repository; internal and admin writes are exempt.
  const requireTokenWithRepo = (payload: any, _meta: any, { accountability }: any) => {
    const changesRepo = 'repo' in payload || 'git_provider' in payload;
    if (accountability && !accountability.admin && changesRepo && !payload.access_token) {
      throw new InvalidPayloadError({
        reason: 'Changing the repository or git provider requires entering the access token again',
      });
    }
    return payload;
  };

  filter('sites.items.update', requireTokenWithRepo);
  filter('sites.items.create', encryptAccessToken);
  filter('sites.items.update', encryptAccessToken);
};

export default hook;
