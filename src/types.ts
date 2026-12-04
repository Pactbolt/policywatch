import { z } from 'zod';

const StringListSchema = z.array(z.string());

/**
 * The `permissions` block of a Claude Code settings file. Keys policywatch
 * doesn't inspect are kept, so a saved baseline can restore the block exactly.
 */
export const PermissionsSchema = z.looseObject({
  allow: StringListSchema.optional(),
  deny: StringListSchema.optional(),
  ask: StringListSchema.optional(),
  defaultMode: z.string().optional(),
  disableBypassPermissionsMode: z.string().optional(),
  additionalDirectories: StringListSchema.optional(),
});

/**
 * A Claude Code settings file such as `.claude/settings.local.json`.
 * Every other key (hooks, env, model, …) is kept as it is.
 */
export const SettingsSchema = z.looseObject({
  permissions: PermissionsSchema.optional(),
});

export type Permissions = z.infer<typeof PermissionsSchema>;
export type Settings = z.infer<typeof SettingsSchema>;
