// Every failure the API can report on purpose. Anything else is a bug and becomes a generic 500.

export class LedgerError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.name = 'LedgerError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export const E = {
  validation: (message, details) => new LedgerError(400, 'validation_error', message, details),
  notFound: (what, id) => new LedgerError(404, 'not_found', `${what} '${id}' not found`),
  conflict: (code, message, details) => new LedgerError(409, code, message, details),
  unprocessable: (code, message, details) => new LedgerError(422, code, message, details),
};
