/**
 * Structured error with code for programmatic handling.
 *
 * Every error must answer: What happened? Why? How do I fix it?
 */
export class PlsError extends Error {
  code: string;
  details?: Record<string, unknown>;

  constructor(message: string, code: string, details?: Record<string, unknown>) {
    super(message);
    this.code = code;
    this.details = details;
    this.name = 'PlsError';
  }
}
