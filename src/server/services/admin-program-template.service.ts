import type { LegacyProgramTemplateInput } from '@/src/server/api/validators/template.validator'
import { AppError } from '@/src/server/lib/errors'
export class AdminProgramTemplateService {
  static async get(_programId: string) {
    return { template: null, versionedTemplatesRequired: true }
  }
  static async save(_programId: string, _input: LegacyProgramTemplateInput) {
    throw new AppError('VERSIONED_TEMPLATE_REQUIRED', 'Create a private immutable template version with dimensions, fonts, qualification mapping and QR configuration.', 409)
  }
}
