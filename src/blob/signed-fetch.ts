import type { CredentialsProvider } from "./credentials.ts";
import { signV4 } from "./sigv4.ts";

export interface SignedFetchOptions {
  region: string;
  /** SigV4 service name: "s3" or "sqs". */
  service: string;
  credentials: CredentialsProvider;
  /** Injected for tests. */
  fetch?: typeof fetch;
}

export interface SignedRequest {
  method: string;
  url: URL;
  /** Extra headers to sign (lower-case names). */
  headers?: Record<string, string>;
  /** Sent as the body, and signed as the payload. */
  body?: string;
  signal?: AbortSignal;
}

/** `fetch` with an AWS Signature V4 added: what S3 and SQS calls share (no AWS SDK). */
export function signedFetch(options: SignedFetchOptions): (request: SignedRequest) => Promise<Response> {
  const fetchImpl = options.fetch ?? fetch;
  return async ({ method, url, headers = {}, body, signal }) => {
    const signed = signV4({ method, url, headers, payload: body ?? "", region: options.region, credentials: await options.credentials(), date: new Date(), service: options.service });
    return fetchImpl(url, { method, headers: signed, ...(body === undefined ? {} : { body }), ...(signal ? { signal } : {}) });
  };
}
