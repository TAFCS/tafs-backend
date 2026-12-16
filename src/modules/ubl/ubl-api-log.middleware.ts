import { Injectable, Logger, NestMiddleware } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import type { BlockList } from 'net';
import { PrismaService } from '../../../prisma/prisma.service';
import { CLOUDFLARE_RANGES, clientIpOf, parseIpList } from './ubl-access';
import { buildUblLogRow } from './ubl-api-log';

/**
 * TAFSD-771: records every request to UBL's bill inquiry / payment routes in
 * ubl_api_logs, with the reply TAFS sent. Registered before
 * UblAccessMiddleware so requests it refuses (IP, rate limit) are logged too,
 * as are credential and validation failures.
 *
 * The row is written after the response has finished, without awaiting, and
 * any failure only reaches the server log: logging can never change or delay
 * what UBL gets.
 */
@Injectable()
export class UblApiLogMiddleware implements NestMiddleware {
    private readonly logger = new Logger('UblApiLog');
    private readonly trustedProxies: BlockList;

    constructor(private readonly prisma: PrismaService) {
        let trusted = parseIpList(CLOUDFLARE_RANGES.join(','))!;
        try {
            trusted = parseIpList(process.env.UBL_TRUSTED_PROXY_RANGES) ?? trusted;
        } catch {
            // UblAccessMiddleware reports the bad setting; the log falls back to Cloudflare's ranges.
        }
        this.trustedProxies = trusted;
    }

    use(req: Request, res: Response, next: NextFunction) {
        const started = process.hrtime.bigint();
        let replyBody: unknown;

        const json = res.json.bind(res);
        res.json = ((body: unknown) => {
            replyBody = body;
            return json(body);
        }) as Response['json'];

        res.once('finish', () => {
            let row;
            try {
                row = buildUblLogRow({
                    method: req.method,
                    url: req.originalUrl ?? req.url,
                    clientIp: clientIpOf(req.headers, req.socket?.remoteAddress, this.trustedProxies),
                    query: req.query,
                    body: req.body,
                    credentialsSent: Boolean(req.headers['x-ubl-user'] || req.headers['x-ubl-password']),
                    httpStatus: res.statusCode,
                    response: replyBody,
                    durationMs: Number(process.hrtime.bigint() - started) / 1e6,
                });
            } catch (err) {
                this.logger.warn(`UBL request not logged: ${(err as Error)?.message ?? err}`);
                return;
            }
            this.prisma.ubl_api_logs
                .create({ data: row as any })
                .catch((err) => this.logger.warn(`UBL request not logged: ${err?.message ?? err}`));
        });

        next();
    }
}
