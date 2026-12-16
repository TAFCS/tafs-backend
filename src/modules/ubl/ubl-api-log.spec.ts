import { buildUblLogRow, capJson, redactSecrets, ublEndpointOf, UBL_LOG_MAX_JSON_CHARS } from './ubl-api-log';
import { ublLogSearch } from './ubl-reconciliation.service';

const base = {
    method: 'GET',
    url: '/api/v1/ubl/bill-inquiry?consumer_number=06201',
    clientIp: '203.0.113.7',
    query: {},
    body: {},
    credentialsSent: true,
    httpStatus: 200,
    response: undefined as unknown,
    durationMs: 12.6,
};

describe('UBL API log rows (TAFSD-771)', () => {
    it('records an inquiry with the consumer number and the code TAFS answered', () => {
        const row = buildUblLogRow({
            ...base,
            query: { consumer_number: '06201' },
            response: { response_code: '02', response_desc: 'No voucher has been issued for this student' },
        });
        expect(row).toMatchObject({
            method: 'GET',
            endpoint: 'bill-inquiry',
            client_ip: '203.0.113.7',
            consumer_number: '06201',
            transaction_id: null,
            http_status: 200,
            response_code: '02',
            response_desc: 'No voucher has been issued for this student',
            credentials_sent: true,
            duration_ms: 13,
            request: { query: { consumer_number: '06201' } },
        });
    });

    it('records a payment with its transaction id and body', () => {
        const body = { consumer_number: '6201', transaction_id: 'TX-1', amount: 10, channel: 'APP', payment_method: 'WALLET' };
        const row = buildUblLogRow({ ...base, method: 'post', url: '/api/v1/ubl/bill-payment', body, response: { response_code: '00' } });
        expect(row.method).toBe('POST');
        expect(row.endpoint).toBe('bill-payment');
        expect(row.consumer_number).toBe('6201');
        expect(row.transaction_id).toBe('TX-1');
        expect(row.request).toEqual({ body });
        expect(row.response_desc).toBeNull();
    });

    it('never stores credential-like fields, however they are sent', () => {
        const row = buildUblLogRow({
            ...base,
            query: { consumer_number: '1', password: 'p1', api_key: 'k' },
            body: { nested: { Authorization: 'Bearer x', token: 't' }, pin: '1234' },
            response: { response_code: '00', secret: 's' },
        });
        const text = JSON.stringify(row);
        for (const leaked of ['p1', '"k"', 'Bearer x', '"t"', '1234', '"s"']) expect(text).not.toContain(leaked);
        expect(text).toContain('[removed]');
    });

    it('keeps a refusal without a body, and a 400 whose reply has no response_code', () => {
        const refused = buildUblLogRow({ ...base, httpStatus: 403, credentialsSent: false, response: { response_code: '10', response_desc: 'Requests from this address are not allowed' } });
        expect(refused).toMatchObject({ http_status: 403, response_code: '10', credentials_sent: false, request: {} });

        const invalid = buildUblLogRow({ ...base, httpStatus: 400, query: { consumer_number: 'abc' }, response: { statusCode: 400, message: ['consumer_number must be digits only'] } });
        expect(invalid.response_code).toBeNull();
        expect(invalid.response_desc).toBe('consumer_number must be digits only');
        expect(invalid.consumer_number).toBe('abc');
    });

    it('stores no response when none was captured', () => {
        expect(buildUblLogRow(base).response).toBeNull();
    });

    it('caps oversized values', () => {
        const big = { x: 'y'.repeat(UBL_LOG_MAX_JSON_CHARS + 10) };
        expect((redactSecrets(big) as { x: string }).x).toHaveLength(501);
        expect(capJson(big)).toMatchObject({ truncated: true });
        expect(capJson({ a: 1 })).toEqual({ a: 1 });
        const many = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`k${i}`, 'v'.repeat(400)]));
        const capped = capJson(redactSecrets(many)) as { truncated?: boolean; preview?: string };
        expect(capped.truncated).toBe(true);
        expect(capped.preview).toHaveLength(UBL_LOG_MAX_JSON_CHARS);
        const row = buildUblLogRow({ ...base, query: { consumer_number: '9'.repeat(80) } });
        expect(row.consumer_number).toHaveLength(40);
    });

    it('takes the endpoint from the path', () => {
        expect(ublEndpointOf('/api/v1/ubl/bill-payment/')).toBe('bill-payment');
        expect(ublEndpointOf(undefined)).toBe('unknown');
    });
});

describe('UBL API log search (TAFSD-771)', () => {
    it('finds a CC with or without leading zeros, and its 1Bill numbers', () => {
        expect(ublLogSearch('6201')).toEqual([
            { transaction_id: { contains: '6201', mode: 'insensitive' } },
            { consumer_number: { in: ['6201', '6201', '06201'] } },
            { consumer_number: { endsWith: '06201' } },
        ]);
    });

    it('matches anything else exactly on consumer number or in part on transaction id', () => {
        expect(ublLogSearch(' TX-9 ')).toEqual([
            { transaction_id: { contains: 'TX-9', mode: 'insensitive' } },
            { consumer_number: 'TX-9' },
        ]);
    });
});
