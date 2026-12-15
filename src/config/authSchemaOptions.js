import { generateId } from '../utils/id.js'

export const authSchemaOptions = {
  advanced: {
    generateId: () => generateId(),
    database: { generateId: () => generateId() },
  },
  user: {
    additionalFields: {
      role: { type: 'string', defaultValue: 'user', input: false },
      age: { type: 'number', defaultValue: 18, input: false },
      gender: { type: 'string', defaultValue: null, input: false },
      country: { type: 'string', defaultValue: null, input: false },
      isActive: { type: 'boolean', defaultValue: true, input: false },
      billing: { type: 'json', defaultValue: null, input: false },
    },
  },
}
