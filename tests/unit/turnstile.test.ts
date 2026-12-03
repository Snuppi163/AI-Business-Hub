import { afterEach, describe, expect, test, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { verifyTurnstile } from '../../apps/api/src/turnstile';

const challenge = {
  secret: 'fixture-secret&reserved=1',
  token: 'fixture-token+reserved/é',
  hostname: 'fixture.workers.dev',
  sourceId: '7c509b08-5a29-4981-9eb1-299952fc6926',
  requestKey: randomUUID(),
};
const success = { success: true, hostname: challenge.hostname, action: 'lead_submit', cdata: challenge.sourceId, 'error-codes': [] };

function reply(body: unknown, status = 200) {
  return verifyTurnstile(challenge, async () => Response.json(body, { status }));
}

afterEach(() => vi.restoreAllMocks());

describe('Turnstile Siteverify', () => {
  test('sends form-encoded values to the fixed URL and reuses the verification key only for the same token and submission', async () => {
    const send = vi.fn<typeof fetch>(async () => Response.json({ ...success, metadata: { ephemeral_id: 'unused' } }));
    expect(await verifyTurnstile(challenge, send)).toEqual({ outcome: 'valid' });
    expect(await verifyTurnstile(challenge, send)).toEqual({ outcome: 'valid' });
    expect(await verifyTurnstile({ ...challenge, token: 'new-widget-token' }, send)).toEqual({ outcome: 'valid' });
    const bodies = await Promise.all(send.mock.calls.map(async ([request]) => {
      if (!(request instanceof Request)) throw new Error('Expected a Siteverify request');
      expect(request.url).toBe('https://challenges.cloudflare.com/turnstile/v0/siteverify');
      expect(request.method).toBe('POST');
      expect(request.redirect).toBe('manual');
      expect(request.headers.get('Content-Type')).toBe('application/x-www-form-urlencoded');
      expect(request.headers.get('Accept')).toBe('application/json');
      return new URLSearchParams(await request.text());
    }));
    const [first, retry, next] = bodies;
    expect(Object.fromEntries(first!)).toEqual({
      secret: challenge.secret, response: challenge.token,
      idempotency_key: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/),
    });
    expect(retry!.get('idempotency_key')).toBe(first!.get('idempotency_key'));
    expect(next!.get('idempotency_key')).not.toBe(first!.get('idempotency_key'));
  });

  test('rejects a redirect without resending credentials or recording the Location', async () => {
    const send = vi.fn<typeof fetch>(async () => new Response(null, {
      status: 307, headers: { Location: 'https://untrusted.example/path?private=fixture' },
    }));
    expect(await verifyTurnstile(challenge, send)).toEqual({
      outcome: 'unavailable', diagnostic: { reason: 'siteverify_redirect', siteverifyStatus: 307 },
    });
    expect(send).toHaveBeenCalledTimes(1);
  });

  test.each(['invalid-input-response', 'timeout-or-duplicate'])('returns an invalid challenge for %s', async (code) => {
    expect(await reply({ success: false, 'error-codes': [code] })).toEqual({
      outcome: 'invalid', diagnostic: { reason: 'siteverify_rejected', siteverifyStatus: 200, errorCodes: [code] },
    });
  });

  test.each(['invalid-input-secret', 'missing-input-secret', 'missing-input-response', 'bad-request', 'internal-error'])(
    'separates the dependency failure %s from an invalid visitor token', async (code) => {
      expect(await reply({ success: false, 'error-codes': [code, 'timeout-or-duplicate'] })).toEqual({
        outcome: 'unavailable',
        diagnostic: { reason: 'siteverify_rejected', siteverifyStatus: 200, errorCodes: [code, 'timeout-or-duplicate'] },
      });
    },
  );

  test('preserves a documented error code on a non-2xx response and masks unrecognized codes', async () => {
    expect(await reply({
      success: false, 'error-codes': ['invalid-input-secret', challenge.secret, challenge.token],
      metadata: { raw: 'fixture@example.test' },
    }, 400)).toEqual({
      outcome: 'unavailable',
      diagnostic: { reason: 'siteverify_http_error', siteverifyStatus: 400, errorCodes: ['invalid-input-secret', 'unknown'] },
    });
    expect(await reply(success, 503)).toEqual({
      outcome: 'unavailable', diagnostic: { reason: 'siteverify_http_error', siteverifyStatus: 503, errorCodes: [] },
    });
  });

  test('rejects non-JSON without exposing the response body', async () => {
    const result = await verifyTurnstile(challenge, async () => new Response('Invalid fixture@example.test', { status: 502 }));
    expect(result).toEqual({ outcome: 'unavailable', diagnostic: { reason: 'siteverify_invalid_json', siteverifyStatus: 502 } });
  });

  test('only names invalid schema fields and rejects contradictory successful responses', async () => {
    expect(await reply({ success: 'true', 'error-codes': { unexpected: challenge.secret } })).toEqual({
      outcome: 'unavailable', diagnostic: { reason: 'siteverify_invalid_schema', siteverifyStatus: 200, fields: ['success', 'error-codes'] },
    });
    expect(await reply({ ...success, 'error-codes': ['invalid-input-response'] })).toEqual({
      outcome: 'unavailable', diagnostic: { reason: 'siteverify_invalid_schema', siteverifyStatus: 200, fields: ['success', 'error-codes'] },
    });
    expect(await reply([challenge.token])).toEqual({
      outcome: 'unavailable', diagnostic: { reason: 'siteverify_invalid_schema', siteverifyStatus: 200, fields: ['body'] },
    });
  });

  test('rejects a negative response without any documented visitor error', async () => {
    expect(await reply({ success: false })).toEqual({
      outcome: 'unavailable', diagnostic: { reason: 'siteverify_rejected', siteverifyStatus: 200, errorCodes: [] },
    });
    expect(await reply({ success: false, 'error-codes': [challenge.token] })).toEqual({
      outcome: 'unavailable', diagnostic: { reason: 'siteverify_rejected', siteverifyStatus: 200, errorCodes: ['unknown'] },
    });
  });

  test.each(['hostname', 'action', 'cdata'] as const)('rejects missing or mismatched %s without logging either value', async (field) => {
    const expected = {
      outcome: 'invalid', diagnostic: { reason: 'siteverify_identity_mismatch', siteverifyStatus: 200, fields: [field] },
    };
    expect(await reply({ ...success, [field]: 'unexpected@example.test' })).toEqual(expected);
    expect(await reply({ ...success, [field]: undefined })).toEqual(expected);
  });

  test('distinguishes request construction failure and transport failure without logging exception text', async () => {
    const send = vi.fn<typeof fetch>(async () => { throw new Error(challenge.secret); });
    expect(await verifyTurnstile(challenge, send)).toEqual({
      outcome: 'unavailable', diagnostic: { reason: 'siteverify_network_error' },
    });
    vi.spyOn(AbortSignal, 'timeout').mockImplementationOnce(() => { throw new TypeError(challenge.token); });
    expect(await verifyTurnstile(challenge, send)).toEqual({
      outcome: 'unavailable', diagnostic: { reason: 'siteverify_request_invalid' },
    });
    expect(send).toHaveBeenCalledTimes(1);
  });

  test('distinguishes a timeout before headers and a timeout while reading the body', async () => {
    const beforeHeaders = new AbortController();
    const afterHeaders = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(beforeHeaders.signal).mockReturnValueOnce(afterHeaders.signal);
    expect(await verifyTurnstile(challenge, async () => {
      beforeHeaders.abort();
      throw beforeHeaders.signal.reason;
    })).toEqual({ outcome: 'unavailable', diagnostic: { reason: 'siteverify_timeout' } });
    expect(await verifyTurnstile(challenge, async () => new Response(new ReadableStream({
      pull(controller) {
        afterHeaders.abort();
        controller.error(afterHeaders.signal.reason);
      },
    })))).toEqual({ outcome: 'unavailable', diagnostic: { reason: 'siteverify_timeout', siteverifyStatus: 200 } });
    expect(timeout.mock.calls).toEqual([[6500], [6500]]);
  });
});
