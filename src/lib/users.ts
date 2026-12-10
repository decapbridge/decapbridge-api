import type { ApiExtensionContext } from '@directus/extensions';

// Directus matches user emails case-insensitively.
export const usersByEmail = (database: ApiExtensionContext['database'], email: string) =>
  database('directus_users').whereRaw('LOWER(??) = ?', ['email', email.toLowerCase()]);
