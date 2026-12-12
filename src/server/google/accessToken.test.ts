/**
 * サービスアカウントのアクセストークン取得。鍵はその場で作る使い捨ての RSA 鍵だけを使う。
 */
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { importSPKI, jwtVerify, decodeProtectedHeader } from 'jose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const doubles = vi.hoisted(() => ({
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('@/lib/logger', () => ({ createLogger: () => doubles.logger }));

import {
    ACCESS_TOKEN_REFRESH_MARGIN_MS,
    GOOGLE_API_SCOPES,
    GOOGLE_TOKEN_URL,
    GoogleAccessTokenError,
    getGoogleAccessToken,
    invalidateGoogleAccessToken,
    resetGoogleAccessTokenCacheForTests,
} from './accessToken';
import { resetGoogleConfigCacheForTests } from './config';

const CLIENT_EMAIL = 'synthetic-sa@synthetic-project.iam.gserviceaccount.com';
const NOW_MS = 1_800_000_000_000;

let privateKeyPem = '';
let publicKeyPem = '';
let tempDir = '';
const env = { ...process.env };

const serviceAccountJson = (patch: Record<string, unknown> = {}): string => JSON.stringify({
    type: 'service_account',
    project_id: 'synthetic-project',
    private_key_id: 'synthetic-key-id',
    private_key: privateKeyPem,
    client_email: CLIENT_EMAIL,
    token_uri: 'https://oauth2.googleapis.com/token',
    ...patch,
});

interface TokenCall { url: string; form: URLSearchParams }
const calls: TokenCall[] = [];
let respond: (call: TokenCall, index: number) => Response | Promise<Response>;

const tokenResponse = (token: string, expiresIn = 3600): Response =>
    new Response(JSON.stringify({ access_token: token, expires_in: expiresIn, token_type: 'Bearer' }), {
        status: 200, headers: { 'content-type': 'application/json' },
    });

/** 秘密鍵の中身 (PEM の本体) が、渡された値のどこにも現れないことを確かめる */
const expectNoKeyMaterial = (value: unknown, secret: string): void => {
    const seen = new Set<unknown>();
    const texts: string[] = [];
    const visit = (item: unknown): void => {
        if (item === null || item === undefined || seen.has(item)) return;
        if (typeof item === 'string') { texts.push(item); return; }
        if (typeof item !== 'object') { texts.push(String(item)); return; }
        seen.add(item);
        if (item instanceof Error) {
            texts.push(item.name, item.message, item.stack ?? '');
            visit(item.cause);
        }
        for (const nested of Object.values(item as Record<string, unknown>)) visit(nested);
    };
    visit(value);
    for (const text of texts) expect(text).not.toContain(secret);
};

beforeAll(() => {
    const pair = generateKeyPairSync('rsa', {
        modulusLength: 2048,
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
        publicKeyEncoding: { type: 'spki', format: 'pem' },
    });
    privateKeyPem = pair.privateKey;
    publicKeyPem = pair.publicKey;
    tempDir = mkdtempSync(join(tmpdir(), 'vtd-access-token-test-'));
});

afterAll(() => {
    rmSync(tempDir, { recursive: true, force: true });
});

beforeEach(() => {
    vi.clearAllMocks();
    resetGoogleAccessTokenCacheForTests();
    resetGoogleConfigCacheForTests();
    calls.length = 0;
    respond = (_call, index) => tokenResponse(`token-${index + 1}`);
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const call = { url: String(input), form: new URLSearchParams(String(init?.body ?? '')) };
        calls.push(call);
        return respond(call, calls.length - 1);
    }));
    vi.spyOn(Date, 'now').mockReturnValue(NOW_MS);
    for (const name of [
        'FIREBASE_SERVICE_ACCOUNT_JSON', 'FIREBASE_CLIENT_EMAIL', 'FIREBASE_PRIVATE_KEY', 'FIREBASE_PROJECT_ID',
        'GOOGLE_APPLICATION_CREDENTIALS',
    ]) delete process.env[name];
    // この Mac の gcloud の既定の ADC ファイルを拾わないよう、HOME を空のフォルダへ向ける
    process.env.HOME = tempDir;
    process.env.APPDATA = tempDir;
});

afterEach(() => {
    process.env = { ...env };
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

describe('JWT の署名とトークン交換', () => {
    it('RS256 で署名した JWT を token エンドポイントへ送り、アクセストークンを返す', async () => {
        process.env.FIREBASE_SERVICE_ACCOUNT_JSON = serviceAccountJson();
        await expect(getGoogleAccessToken()).resolves.toBe('token-1');

        expect(calls).toHaveLength(1);
        expect(calls[0].url).toBe(GOOGLE_TOKEN_URL);
        expect(calls[0].form.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer');

        // 送った JWT を、対になる公開鍵で検証する (Google 側が行う検証の代わり)
        const assertion = calls[0].form.get('assertion') ?? '';
        const publicKey = await importSPKI(publicKeyPem, 'RS256');
        const { payload, protectedHeader } = await jwtVerify(assertion, publicKey, {
            issuer: CLIENT_EMAIL,
            audience: GOOGLE_TOKEN_URL,
            algorithms: ['RS256'],
            currentDate: new Date(NOW_MS),
        });
        expect(protectedHeader).toMatchObject({ alg: 'RS256', typ: 'JWT', kid: 'synthetic-key-id' });
        expect(payload.iat).toBe(Math.floor(NOW_MS / 1000));
        expect(payload.exp).toBe(Math.floor(NOW_MS / 1000) + 3600);
        expect(payload.scope).toBe(GOOGLE_API_SCOPES.join(' '));
        expect(GOOGLE_API_SCOPES).toEqual([
            'https://www.googleapis.com/auth/datastore',
            'https://www.googleapis.com/auth/devstorage.read_only',
        ]);
    });

    it('private_key_id が無ければ kid を付けない', async () => {
        process.env.FIREBASE_SERVICE_ACCOUNT_JSON = serviceAccountJson({ private_key_id: undefined });
        await getGoogleAccessToken();
        expect(decodeProtectedHeader(calls[0].form.get('assertion') ?? '').kid).toBeUndefined();
    });
});

describe('キャッシュ', () => {
    beforeEach(() => {
        process.env.FIREBASE_SERVICE_ACCOUNT_JSON = serviceAccountJson();
    });

    it('2 回目以降はキャッシュを返す (取得は 1 回)', async () => {
        await expect(getGoogleAccessToken()).resolves.toBe('token-1');
        await expect(getGoogleAccessToken()).resolves.toBe('token-1');
        await expect(getGoogleAccessToken()).resolves.toBe('token-1');
        expect(calls).toHaveLength(1);
    });

    it('同時に来た要求は 1 回の取得にまとめる', async () => {
        let release: (response: Response) => void = () => undefined;
        respond = () => new Promise<Response>(resolve => { release = resolve; });
        const pending = [getGoogleAccessToken(), getGoogleAccessToken(), getGoogleAccessToken()];
        await vi.waitFor(() => expect(calls).toHaveLength(1));
        release(tokenResponse('shared-token'));
        await expect(Promise.all(pending)).resolves.toEqual(['shared-token', 'shared-token', 'shared-token']);
        expect(calls).toHaveLength(1);
    });

    it('期限の 5 分前までは使い、5 分前を過ぎたら取り直す', async () => {
        await expect(getGoogleAccessToken()).resolves.toBe('token-1');
        const expiresAtMs = NOW_MS + 3600 * 1000;

        vi.mocked(Date.now).mockReturnValue(expiresAtMs - ACCESS_TOKEN_REFRESH_MARGIN_MS - 1);
        await expect(getGoogleAccessToken()).resolves.toBe('token-1');
        expect(calls).toHaveLength(1);

        vi.mocked(Date.now).mockReturnValue(expiresAtMs - ACCESS_TOKEN_REFRESH_MARGIN_MS);
        await expect(getGoogleAccessToken()).resolves.toBe('token-2');
        expect(calls).toHaveLength(2);
    });

    it('expires_in が短いトークンは、その期限に合わせて取り直す', async () => {
        respond = (_call, index) => tokenResponse(`short-${index + 1}`, 600);
        await expect(getGoogleAccessToken()).resolves.toBe('short-1');
        vi.mocked(Date.now).mockReturnValue(NOW_MS + 5 * 60 * 1000);
        await expect(getGoogleAccessToken()).resolves.toBe('short-2');
    });

    it('invalidate すると次の取得で作り直す (別のトークンを指定したときは捨てない)', async () => {
        await expect(getGoogleAccessToken()).resolves.toBe('token-1');
        invalidateGoogleAccessToken('some-other-token');
        await expect(getGoogleAccessToken()).resolves.toBe('token-1');
        invalidateGoogleAccessToken('token-1');
        await expect(getGoogleAccessToken()).resolves.toBe('token-2');
        expect(calls).toHaveLength(2);
    });

    it('取得に失敗したときはキャッシュせず、次の要求で取り直す', async () => {
        respond = (_call, index) => index === 0
            ? new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 })
            : tokenResponse('recovered');
        await expect(getGoogleAccessToken()).rejects.toBeInstanceOf(GoogleAccessTokenError);
        await expect(getGoogleAccessToken()).resolves.toBe('recovered');
    });
});

describe('環境変数の形式 (後方互換)', () => {
    const issuerOf = (): string => {
        const assertion = calls[0].form.get('assertion') ?? '';
        return JSON.parse(Buffer.from(assertion.split('.')[1], 'base64url').toString('utf8')).iss;
    };

    it('FIREBASE_SERVICE_ACCOUNT_JSON: JSON をそのまま 1 行', async () => {
        process.env.FIREBASE_SERVICE_ACCOUNT_JSON = serviceAccountJson();
        await expect(getGoogleAccessToken()).resolves.toBe('token-1');
        expect(issuerOf()).toBe(CLIENT_EMAIL);
    });

    it('FIREBASE_SERVICE_ACCOUNT_JSON: base64 (前後の空白・改行つき)', async () => {
        process.env.FIREBASE_SERVICE_ACCOUNT_JSON = `  ${Buffer.from(serviceAccountJson()).toString('base64')}\n`;
        await expect(getGoogleAccessToken()).resolves.toBe('token-1');
        expect(issuerOf()).toBe(CLIENT_EMAIL);
    });

    it('個別の環境変数: FIREBASE_CLIENT_EMAIL + FIREBASE_PRIVATE_KEY (改行が \\n の文字のまま・引用符つき)', async () => {
        process.env.FIREBASE_CLIENT_EMAIL = CLIENT_EMAIL;
        process.env.FIREBASE_PRIVATE_KEY = `"${privateKeyPem.replace(/\n/g, '\\n')}"`;
        await expect(getGoogleAccessToken()).resolves.toBe('token-1');
        expect(issuerOf()).toBe(CLIENT_EMAIL);
    });

    it('個別の環境変数は片方だけでは 503 not_configured', async () => {
        process.env.FIREBASE_CLIENT_EMAIL = CLIENT_EMAIL;
        await expect(getGoogleAccessToken()).rejects.toMatchObject({ code: 'not_configured', status: 503 });
        expect(calls).toHaveLength(0);
    });

    it('両方あるときは FIREBASE_SERVICE_ACCOUNT_JSON を優先する (本番の既存設定を変えない)', async () => {
        process.env.FIREBASE_SERVICE_ACCOUNT_JSON = serviceAccountJson();
        process.env.FIREBASE_CLIENT_EMAIL = 'other@synthetic-project.iam.gserviceaccount.com';
        process.env.FIREBASE_PRIVATE_KEY = privateKeyPem;
        await getGoogleAccessToken();
        expect(issuerOf()).toBe(CLIENT_EMAIL);
    });

    it('ADC: GOOGLE_APPLICATION_CREDENTIALS のサービスアカウント JSON ファイル', async () => {
        const file = join(tempDir, 'sa.json');
        writeFileSync(file, serviceAccountJson());
        process.env.GOOGLE_APPLICATION_CREDENTIALS = file;
        await expect(getGoogleAccessToken()).resolves.toBe('token-1');
        expect(issuerOf()).toBe(CLIENT_EMAIL);
    });

    it('ADC: gcloud の利用者資格情報 (authorized_user) は refresh_token で交換する', async () => {
        const file = join(tempDir, 'user.json');
        writeFileSync(file, JSON.stringify({
            type: 'authorized_user', client_id: 'synthetic-client', client_secret: 'synthetic-secret',
            refresh_token: 'synthetic-refresh',
        }));
        process.env.GOOGLE_APPLICATION_CREDENTIALS = file;
        await expect(getGoogleAccessToken()).resolves.toBe('token-1');
        expect(Object.fromEntries(calls[0].form)).toEqual({
            grant_type: 'refresh_token', client_id: 'synthetic-client', client_secret: 'synthetic-secret',
            refresh_token: 'synthetic-refresh',
        });
    });

    it('ADC: 指定したファイルが無ければ 503 not_configured', async () => {
        process.env.GOOGLE_APPLICATION_CREDENTIALS = join(tempDir, 'missing.json');
        await expect(getGoogleAccessToken()).rejects.toMatchObject({ code: 'not_configured', status: 503 });
    });

    it('資格情報がどこにも無ければ 503 not_configured (通信しない)', async () => {
        await expect(getGoogleAccessToken()).rejects.toMatchObject({ code: 'not_configured', status: 503 });
        expect(calls).toHaveLength(0);
    });

    it.each([
        ['JSON が壊れている', '{broken'],
        ['base64 でも JSON でもない', 'not base64 json'],
        ['client_email が無い', JSON.stringify({ project_id: 'p', private_key: 'k' })],
        ['private_key が無い', JSON.stringify({ project_id: 'p', client_email: 'e@p' })],
        ['project_id が無い', JSON.stringify({ client_email: 'e@p', private_key: 'k' })],
    ])('FIREBASE_SERVICE_ACCOUNT_JSON が不正 (%s) なら 503 not_configured (ADC へは落とさない)', async (_name, raw) => {
        const file = join(tempDir, 'sa-fallback.json');
        writeFileSync(file, serviceAccountJson());
        process.env.GOOGLE_APPLICATION_CREDENTIALS = file;
        process.env.FIREBASE_SERVICE_ACCOUNT_JSON = raw;
        await expect(getGoogleAccessToken()).rejects.toMatchObject({ code: 'not_configured', status: 503 });
        expect(calls).toHaveLength(0);
    });
});

describe('秘密を漏らさない', () => {
    /** PEM の本体の一部 (これがエラーやログに現れたら漏れている) */
    const keyBody = (): string => privateKeyPem.split('\n')[2];

    it('秘密鍵が壊れていても、エラー文・cause・ログに鍵の中身を出さない', async () => {
        // 正しい鍵の途中を壊す (PKCS#8 として読めない)
        const lines = privateKeyPem.split('\n');
        const marker = lines[2];
        const broken = [lines[0], '!!!!', marker, lines[lines.length - 2], lines[lines.length - 1]].join('\n');
        process.env.FIREBASE_SERVICE_ACCOUNT_JSON = serviceAccountJson({ private_key: broken });

        const error = await getGoogleAccessToken().catch(e => e);
        expect(error).toMatchObject({ code: 'not_configured', status: 503 });
        expectNoKeyMaterial(error, marker);
        expectNoKeyMaterial(doubles.logger.error.mock.calls, marker);
        expectNoKeyMaterial(doubles.logger.warn.mock.calls, marker);
        expectNoKeyMaterial(doubles.logger.info.mock.calls, marker);
        expect(calls).toHaveLength(0);
    });

    it('サービスアカウント JSON が途中で切れていても、エラー文・ログに鍵の中身を出さない', async () => {
        const truncated = serviceAccountJson().slice(0, -40);
        process.env.FIREBASE_SERVICE_ACCOUNT_JSON = truncated;
        const error = await getGoogleAccessToken().catch(e => e);
        expect(error).toMatchObject({ code: 'not_configured' });
        expectNoKeyMaterial(error, keyBody());
        expectNoKeyMaterial(doubles.logger.error.mock.calls, keyBody());
    });

    it('Google が拒否したとき、エラー文・ログに鍵・署名済み JWT を出さない (やり直しもしない)', async () => {
        process.env.FIREBASE_SERVICE_ACCOUNT_JSON = serviceAccountJson();
        respond = () => new Response(
            JSON.stringify({ error: 'invalid_grant', error_description: 'Invalid JWT Signature.' }), { status: 400 });

        const error = await getGoogleAccessToken().catch(e => e);
        expect(error).toBeInstanceOf(GoogleAccessTokenError);
        expect(error).toMatchObject({ httpStatus: 400, oauthError: 'invalid_grant' });
        expect(calls).toHaveLength(1);

        const assertion = calls[0].form.get('assertion') ?? 'missing';
        for (const secret of [keyBody(), assertion, assertion.split('.')[2]]) {
            expectNoKeyMaterial(error, secret);
            expectNoKeyMaterial(doubles.logger.error.mock.calls, secret);
        }
    });

    it('成功時のログにトークンと鍵を出さない', async () => {
        process.env.FIREBASE_SERVICE_ACCOUNT_JSON = serviceAccountJson();
        await getGoogleAccessToken();
        for (const logged of [doubles.logger.info.mock.calls, doubles.logger.warn.mock.calls]) {
            expectNoKeyMaterial(logged, keyBody());
            expectNoKeyMaterial(logged, 'token-1');
        }
    });
});

describe('一時的な失敗', () => {
    beforeEach(() => {
        process.env.FIREBASE_SERVICE_ACCOUNT_JSON = serviceAccountJson();
    });

    it('5xx は 1 回だけやり直す', async () => {
        respond = (_call, index) => index === 0 ? new Response('upstream', { status: 503 }) : tokenResponse('after-retry');
        await expect(getGoogleAccessToken()).resolves.toBe('after-retry');
        expect(calls).toHaveLength(2);
    });

    it('通信エラーが続けば GoogleAccessTokenError', async () => {
        respond = () => { throw new TypeError('fetch failed'); };
        const error = await getGoogleAccessToken().catch(e => e);
        expect(error).toBeInstanceOf(GoogleAccessTokenError);
        expect(calls).toHaveLength(2);
    });

    it('応答が想定の形でなければ GoogleAccessTokenError', async () => {
        respond = () => new Response(JSON.stringify({ token_type: 'Bearer' }), { status: 200 });
        await expect(getGoogleAccessToken()).rejects.toBeInstanceOf(GoogleAccessTokenError);
    });
});
