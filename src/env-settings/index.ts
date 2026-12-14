import type { HookConfig } from '@directus/extensions';
import type { SettingsService, FilesService } from '@directus/api/services/index';

const settings = ['project_url', 'project_name', 'project_color'];

const hook: HookConfig = async ({ init }, ctx) => {
  init('cli.after', async () => {
    const payload: Record<string, unknown> = {
      public_registration: true,
      public_registration_verify_email: ctx.env['PUBLIC_REGISTRATION_VERIFY_EMAIL'] === true,
      // Presets only: a free-form resize has no cap on its output size (GHSA-7vcx-mhxq-9j96).
      storage_asset_transform: 'none',
    };
    for (const key of settings) {
      const envKey = key.toUpperCase();
      if (ctx.env[envKey]) {
        payload[key] = ctx.env[envKey];
      }
    }

    const schema = await ctx.getSchema();
    const settingsService = new (ctx.services.SettingsService as typeof SettingsService)({ schema });

    if (ctx.env['PROJECT_LOGO']) {
      const current = await settingsService.readSingleton({});
      if (!current['project_logo']) {
        const filesService = new (ctx.services.FilesService as typeof FilesService)({ schema });
        try {
          const fileId = await filesService.importOne(ctx.env['PROJECT_LOGO'], { title: 'Project Logo' });
          payload['project_logo'] = String(fileId);
        } catch (err) {
          ctx.logger.warn(`Project logo not imported: ${(err as Error).message}`);
        }
      }
    }

    await settingsService.upsertSingleton(payload);
    ctx.logger.info(`Directus settings updated: ${Object.keys(payload).join(', ')}`);
  });
};

export default hook;
