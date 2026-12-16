/**
 * TAFSD-771: pure helpers for the UBL API log (ubl_api_logs). They turn a
 * request and the reply TAFS sent into one row, with nothing credential-like
 * kept and every field capped so a malformed request can't bloat the table.
 */

/** Keys whose values are never stored, at any depth. */
const SECRET_KEY = /pass|secret|token|auth|pwd|pin|otp|key/i;

/** Largest JSON kept for one request or response; anything bigger is cut to a preview. */
export const UBL_LOG_MAX_JSON_CHARS = 8000;

export const UBL_LOG_ENDPOINTS = ['bill-inquiry', 'bill-payment'] as const;

/** Copy of `value` with every credential-like key replaced by "[removed]". */
export function redactSecrets(value: unknown, depth = 0): unknown {
    if (depth > 6) return '[nested]';
    if (Array.isArray(value)) return value.slice(0, 50).map((v) => redactSecrets(v, depth + 1));
    if (value && typeof value === 'object') {
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(value as Record<string, unknown>).slice(0, 60)) {
            out[k] = SECRET_KEY.test(k) ? '[removed]' : redactSecrets(v, depth + 1);
        }
        return out;
    }
    if (typeof value === 'string' && value.length > 500) return `${value.slice(0, 500)}…`;
    return value;
}

/** `value` as stored JSON: unchanged when small, else a truncated preview. */
export function capJson(value: unknown): unknown {
    if (value === undefined) return null;
    let text: string;
    try {
        text = JSON.stringify(value);
    } catch {
        return { unserializable: true };
    }
    if (text === undefined) return null;
    if (text.length <= UBL_LOG_MAX_JSON_CHARS) return value;
    return { truncated: true, length: text.length, preview: text.slice(0, UBL_LOG_MAX_JSON_CHARS) };
}

function str(value: unknown, max: number): string | null {
    if (value === null || value === undefined) return null;
    if (typeof value !== 'string' && typeof value !== 'number') return null;
    const s = String(value).trim();
    return s ? s.slice(0, max) : null;
}

/** Last path segment of a UBL route: /api/v1/ubl/bill-inquiry?x=1 → bill-inquiry. */
export function ublEndpointOf(url: string | undefined): string {
    const path = (url ?? '').split('?')[0].replace(/\/+$/, '');
    const last = path.slice(path.lastIndexOf('/') + 1);
    return (last || 'unknown').slice(0, 40);
}

export type UblLogInput = {
    method: string;
    url: string | undefined;
    clientIp: string | null;
    query: unknown;
    body: unknown;
    credentialsSent: boolean;
    httpStatus: number;
    response: unknown;
    durationMs: number;
};

export type UblLogRow = {
    method: string;
    endpoint: string;
    client_ip: string | null;
    consumer_number: string | null;
    transaction_id: string | null;
    http_status: number;
    response_code: string | null;
    response_desc: string | null;
    credentials_sent: boolean;
    duration_ms: number;
    request: unknown;
    response: unknown;
};

/** One ubl_api_logs row for a request and the reply TAFS sent. */
export function buildUblLogRow(input: UblLogInput): UblLogRow {
    const query = (input.query && typeof input.query === 'object' ? input.query : {}) as Record<string, unknown>;
    const body = (input.body && typeof input.body === 'object' && !Array.isArray(input.body) ? input.body : {}) as Record<string, unknown>;
    const reply = (input.response && typeof input.response === 'object' ? input.response : {}) as Record<string, unknown>;

    const request: Record<string, unknown> = {};
    if (Object.keys(query).length) request.query = redactSecrets(query);
    if (input.body !== undefined && input.body !== null && !(typeof input.body === 'object' && Object.keys(input.body as object).length === 0)) {
        request.body = redactSecrets(input.body);
    }

    const desc = reply.response_desc ?? (Array.isArray(reply.message) ? reply.message.join('; ') : reply.message);

    return {
        method: (input.method || 'GET').toUpperCase().slice(0, 10),
        endpoint: ublEndpointOf(input.url),
        client_ip: str(input.clientIp, 64),
        consumer_number: str(body.consumer_number ?? query.consumer_number, 40),
        transaction_id: str(body.transaction_id ?? query.transaction_id, 100),
        http_status: input.httpStatus,
        response_code: str(reply.response_code, 10),
        response_desc: str(desc, 300),
        credentials_sent: input.credentialsSent,
        duration_ms: Math.max(0, Math.round(input.durationMs)),
        request: capJson(request),
        response: capJson(input.response === undefined ? null : redactSecrets(input.response)),
    };
}
