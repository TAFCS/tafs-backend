/**
 * TAFSD-623: the webapp fetches the school font from GET /documents/school-font
 * to draw the admission order and student profile. Signed-in staff get the TTF;
 * nobody else does, because it is a licensed font.
 */
import type { INestApplication } from '@nestjs/common';
import type { JwtService } from '@nestjs/jwt';
import request from 'supertest';
import type { PrismaService } from '../../prisma/prisma.service';
import { bootApp, client, tokenFor } from './helpers/app';
import { USERS, seedSchool } from './helpers/fixtures';

let app: INestApplication;
let prisma: PrismaService;
let jwt: JwtService;

beforeAll(async () => {
    ({ app, prisma, jwt } = await bootApp());
    await seedSchool(prisma);
});

afterAll(async () => {
    await app?.close();
});

describe('GET /documents/school-font', () => {
    it('gives signed-in staff the TrueType file', async () => {
        const res = await client(app, tokenFor(jwt, USERS.viewer)).get('/documents/school-font');
        expect(res.status).toBe(200);
        expect(res.body.data.family).toBe('Template Caps SSi');
        const bytes = Buffer.from(res.body.data.base64, 'base64');
        // TrueType files start 00 01 00 00.
        expect(bytes.subarray(0, 4).toString('hex')).toBe('00010000');
        expect(bytes.length).toBeGreaterThan(50_000);
    });

    it('refuses a request with no token', async () => {
        const res = await request(app.getHttpServer()).get('/api/v1/documents/school-font');
        expect(res.status).toBe(401);
    });
});
