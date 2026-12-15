const mappings = {
  '23505': [409, 'Conflict'],
  '23503': [400, 'ValidationError'],
  '23001': [400, 'ValidationError'],
  '23514': [400, 'ValidationError'],
  '22P02': [400, 'CastError'],
  '22007': [400, 'CastError'],
  '22008': [400, 'CastError'],
  '40001': [409, 'SerializationFailure'],
  '40P01': [409, 'DeadlockDetected'],
}

export const mapDatabaseError = (error) => {
  if (!error || typeof error !== 'object' || error.statusCode) return error
  const mapping = mappings[error.code]
  if (!mapping) return error
  const [statusCode, name] = mapping
  const mapped = new Error(error.code === '23505' ? 'A record with these values already exists' : 'The supplied data is invalid', { cause: error })
  mapped.statusCode = statusCode
  mapped.status = statusCode
  mapped.name = name
  mapped.code = error.code === '23505' ? 11000 : error.code
  return mapped
}

export const withDatabaseErrorMapping = async (operation) => {
  try { return await operation() } catch (error) { throw mapDatabaseError(error) }
}
