// Schema-only wrapper around the options used by the runtime Better Auth config.
import { authSchemaOptions } from '../src/config/authSchemaOptions.js'

export const getAuthSchemaOptions = (database) => ({
  ...authSchemaOptions,
  database,
  emailAndPassword: { enabled: true, requireEmailVerification: true },
})
