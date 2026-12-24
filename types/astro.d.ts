// Type definitions for titli-video-sdk/astro (Node.js 20+, ESM, zero dependencies).
//   import { TitliAstro, TitliAstroError } from 'titli-video-sdk/astro';
// Server to server only: the client signs calls with your project key. Reference: https://videosdk.titliapp.com/docs/astro
import type { AstroRoutes } from './astro-routes';
export type { AstroRoutes } from './astro-routes';
export * from './astro-schemas';

export type AstroNames = 'en' | 'hi' | 'both' | 'none';
export type AstroRoute = keyof AstroRoutes;
export type AstroRequest<R extends AstroRoute> = AstroRoutes[R]['request'];
export type AstroResponse<R extends AstroRoute> = AstroRoutes[R]['response'];

export interface TitliAstroOptions {
  keyId: string;
  keySecret: string;
  /** Default https://api-videosdk.titliapp.com */
  baseUrl?: string;
  /** X-Astro-Names for every call (default 'both'). */
  names?: AstroNames;
  /** Per attempt, default 15000. */
  timeoutMs?: number;
  /** Retries of a 429, 502, 503 or 504 (all free), honouring Retry-After. Default 2. */
  maxRetries?: number;
  fetch?: typeof fetch;
}

export interface AstroCallOptions {
  names?: AstroNames;
  /** 8 to 64 of [A-Za-z0-9_-]. Default: a new random key per call, reused on the client's own retries. */
  idempotencyKey?: string;
  timeoutMs?: number;
  maxRetries?: number;
  signal?: AbortSignal;
}

/** The API's error object. Nothing that answers an error is charged. */
export interface TitliAstroApiError {
  code?: string;
  message?: string;
  error_code?: string;
  user_code?: string;
  user_message?: string;
  user_message_hi?: string;
  docs_url?: string;
  request_id?: string;
  field?: string;
  reason?: string;
  message_key?: string;
  candidates?: unknown[];
  recommended?: unknown;
  recommended_reason_key?: string;
  question_key?: string;
  [key: string]: unknown;
}

export declare class TitliAstroError extends Error {
  constructor(status: number, error?: TitliAstroApiError, retryAfter?: number | null);
  status: number;
  code: string;
  errorCode: string | null;
  userCode: string | null;
  userMessage: string | null;
  requestId: string | null;
  field: string | null;
  reason: string | null;
  candidates: unknown[] | null;
  recommended: unknown;
  /** Seconds, from Retry-After on a 429 or 503. */
  retryAfter: number | null;
  error: TitliAstroApiError;
}

export declare const ASTRO_BASE_URL: string;
export declare const ASTRO_NAMES: readonly AstroNames[];
export declare function newIdempotencyKey(): string;

export declare class TitliAstro {
  constructor(options: TitliAstroOptions);
  /** Any route by its path after /v1/astro/, typed when the route is known. */
  call<R extends AstroRoute>(route: R, body: AstroRequest<R>, opts?: AstroCallOptions): Promise<AstroResponse<R>>;
  call(route: string, body: Record<string, unknown>, opts?: AstroCallOptions): Promise<Record<string, unknown>>;
  chart(body: AstroRequest<'chart'>, opts?: AstroCallOptions): Promise<AstroResponse<'chart'>>;
  chartVargas(body: AstroRequest<'chart/vargas'>, opts?: AstroCallOptions): Promise<AstroResponse<'chart/vargas'>>;
  chartAshtakavarga(body: AstroRequest<'chart/ashtakavarga'>, opts?: AstroCallOptions): Promise<AstroResponse<'chart/ashtakavarga'>>;
  chartSensitivity(body: AstroRequest<'chart/sensitivity'>, opts?: AstroCallOptions): Promise<AstroResponse<'chart/sensitivity'>>;
  dashaVimshottari(body: AstroRequest<'dasha/vimshottari'>, opts?: AstroCallOptions): Promise<AstroResponse<'dasha/vimshottari'>>;
  dashaVimshottariChildren(body: AstroRequest<'dasha/vimshottari/children'>, opts?: AstroCallOptions): Promise<AstroResponse<'dasha/vimshottari/children'>>;
  doshasManglik(body: AstroRequest<'doshas/manglik'>, opts?: AstroCallOptions): Promise<AstroResponse<'doshas/manglik'>>;
  yogas(body: AstroRequest<'yogas'>, opts?: AstroCallOptions): Promise<AstroResponse<'yogas'>>;
  panchangMonth(body: AstroRequest<'panchang/month'>, opts?: AstroCallOptions): Promise<AstroResponse<'panchang/month'>>;
}
