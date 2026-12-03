/**
 * Minimal Resend `emails.send` over HTTP, for processes that do not ship
 * the Resend SDK (the workers send Metrc escalation emails through the
 * shared dispatcher). Same request and response contract as the SDK's
 * `resend.emails.send`: POST https://api.resend.com/emails with a Bearer
 * key, `{ id }` on success, `{ name, message, statusCode }` on error.
 *
 * Transport errors are thrown; `ResendEmailProvider` turns them into a
 * retryable failure.
 */
import type { ResendEmailsApi, ResendSendPayload, ResendSendResponse } from './resend.provider.js';

export interface ResendHttpConfig {
  readonly apiKey: string;
  readonly baseUrl?: string;
  /** Injected for tests; defaults to the global fetch. */
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
}

const DEFAULT_BASE_URL = 'https://api.resend.com';
const DEFAULT_TIMEOUT_MS = 10_000;

export function createResendHttpEmailsApi(config: ResendHttpConfig): ResendEmailsApi {
  const doFetch = config.fetch ?? fetch;
  const baseUrl = (config.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/u, '');
  return {
    async send(payload: ResendSendPayload): Promise<ResendSendResponse> {
      const res = await doFetch(`${baseUrl}/emails`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${config.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(config.timeoutMs ?? DEFAULT_TIMEOUT_MS),
      });
      const body = await readJson(res);
      if (res.ok) {
        const id = typeof body['id'] === 'string' ? body['id'] : '';
        if (id.length === 0) {
          return {
            data: null,
            error: { message: 'resend response had no id', statusCode: res.status },
          };
        }
        return { data: { id }, error: null };
      }
      const message = typeof body['message'] === 'string' ? body['message'] : res.statusText;
      return {
        data: null,
        error: {
          message,
          statusCode: res.status,
          ...(typeof body['name'] === 'string' ? { name: body['name'] } : {}),
        },
      };
    },
  };
}

async function readJson(res: Response): Promise<Record<string, unknown>> {
  const text = await res.text();
  if (text.length === 0) return {};
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {};
  } catch (err) {
    // A non-JSON body (an HTML error page from a proxy) still carries a
    // usable status; surface it as an error body rather than throwing.
    /* c8 ignore next -- JSON.parse on a string only throws SyntaxError, which is an Error */
    return { message: `non-JSON response (${err instanceof Error ? err.name : 'parse error'})` };
  }
}
