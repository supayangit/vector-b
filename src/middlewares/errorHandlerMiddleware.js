// Error Handler Middleware
// - Catch and handle all errors with consistent response format
import { mapDatabaseError } from '../db/errors.js'

export const errorHandlerMiddleware = (err, req, res, next) => {
  const error = mapDatabaseError(err)
  res.status(error.statusCode || error.status || 500).json({
    success: false,
    message: error.message || 'Internal Server Error'
  });
};

export default errorHandlerMiddleware
