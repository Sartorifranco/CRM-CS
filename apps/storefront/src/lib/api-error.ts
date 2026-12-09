import type { ApiErrorBody } from './types';

export class ApiError extends Error {
  status: number;
  body: ApiErrorBody;

  constructor(status: number, body: ApiErrorBody) {
    super(body.message || body.error || `Error ${status}`);
    this.name = 'ApiError';
    this.status = status;
    this.body = body;
  }
}
