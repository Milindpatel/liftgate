export class AppError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

export const notFound = (what: string) => new AppError(404, 'not_found', `${what} not found`);
export const conflict = (code: string, message: string) => new AppError(409, code, message);

export function isPgError(error: unknown, code: string): error is Error & { constraint?: string } {
  return error instanceof Error && (error as { code?: unknown }).code === code;
}
