/**
 * 呼び出し主体の解決と、Firebase ID トークンの検証 (`jose`)。
 * 鍵はその場で作る使い捨ての RSA 鍵だけ。Google の公開鍵の取得口は `fetch` の差し替えで代用する。
 */
import { createHmac, generateKeyPairSync, type KeyObject } from 'node:crypto';
import { exportJWK, SignJWT, type JWK } from 'jose';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const doubles = vi.hoisted(() => ({
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('@/lib/logger', () => ({ createLogger: () => doubles.logger }));

import { extractBearerToken, resolveRequestSubject } from './auth';
import { resetGoogleConfigCacheForTests } from './google/config';
import {
    CLOCK_SKEW_TOLERANCE_SEC,
    FIREBASE_ID_TOKEN_JWKS_URL,
    IdTokenVerificationError,
    resetIdTokenKeysForTests,
    verifyFirebaseIdToken,
} from './google/idToken';

const PROJECT_ID = 'synthetic-project';
const ISSUER = `https://securetoken.google.com/${PROJECT_ID}`;
const KID = 'synthetic-kid-1';
const UID = 'synthetic-uid-1';

let signingKey: KeyObject;
let otherKey: KeyObject;
let publicJwk: JWK;
let jwksFetches = 0;
let jwksResponse: () => Response;
const env = { ...process.env };

const nowSec = (): number => Math.floor(Date.now() / 1000);

interface TokenOptions {
    key?: KeyObject;
    kid?: string | null;
    claims?: Record<string, unknown>;
    /** 取り除くクレーム */
    omit?: string[];
}

/** Firebase の ID トークンと同じ形のトークンを作る (既定は正しいトークン) */
async function signIdToken(options: TokenOptions = {}): Promise<string> {
    const now = nowSec();
    const claims: Record<string, unknown> = {
        iss: ISSUER,
        aud: PROJECT_ID,
        sub: UID,
        user_id: UID,
        iat: now - 10,
        exp: now + 3600,
        auth_time: now - 60,
        firebase: { identities: {}, sign_in_provider: 'password' },
        ...options.claims,
    };
    for (const name of options.omit ?? []) delete claims[name];
    const kid = options.kid === undefined ? KID : options.kid;
    return new SignJWT(claims)
        .setProtectedHeader({ alg: 'RS256', typ: 'JWT', ...(kid !== null && { kid }) })
        .sign(options.key ?? signingKey);
}

const base64url = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url');

/** 署名なし (`alg=none`) のトークン。Auth エミュレータが発行する形 */
function unsignedIdToken(claims: Record<string, unknown> = {}, omit: string[] = []): string {
    const now = nowSec();
    const payload: Record<string, unknown> = {
        iss: ISSUER, aud: PROJECT_ID, sub: UID, user_id: UID,
        iat: now - 10, exp: now + 3600, auth_time: now - 60,
        ...claims,
    };
    for (const name of omit) delete payload[name];
    return `${base64url({ alg: 'none', typ: 'JWT' })}.${base64url(payload)}.`;
}

const bearer = (token: string): Headers => new Headers({ authorization: `Bearer ${token}` });

const expectUnauthorized = async (token: string): Promise<void> => {
    await expect(resolveRequestSubject(bearer(token))).rejects.toMatchObject({ code: 'unauthorized', status: 401 });
};

beforeAll(async () => {
    const generate = (): KeyObject => generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
    signingKey = generate();
    otherKey = generate();
    const { n, e, kty } = await exportJWK(signingKey);
    publicJwk = { kty, n, e, kid: KID, alg: 'RS256', use: 'sig' };
});

beforeEach(() => {
    vi.clearAllMocks();
    resetIdTokenKeysForTests();
    resetGoogleConfigCacheForTests();
    jwksFetches = 0;
    jwksResponse = () => new Response(JSON.stringify({ keys: [publicJwk] }), {
        status: 200, headers: { 'content-type': 'application/json' },
    });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' || input instanceof URL ? String(input) : input.url;
        if (url !== FIREBASE_ID_TOKEN_JWKS_URL) throw new TypeError(`想定外の fetch: ${url}`);
        jwksFetches += 1;
        return jwksResponse();
    }));
    process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID = PROJECT_ID;
    for (const name of [
        'FIREBASE_AUTH_EMULATOR_HOST', 'FIREBASE_SERVICE_ACCOUNT_JSON', 'FIREBASE_CLIENT_EMAIL',
        'FIREBASE_PRIVATE_KEY', 'VERCEL_ENV',
    ]) delete process.env[name];
});

afterEach(() => {
    process.env = { ...env };
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

describe('extractBearerToken', () => {
    it('ヘッダ無しは null、Bearer はトークン、形式外は空文字', () => {
        expect(extractBearerToken(null)).toBeNull();
        expect(extractBearerToken('Bearer abc.def')).toBe('abc.def');
        expect(extractBearerToken('bearer abc')).toBe('abc');
        expect(extractBearerToken('Basic abc')).toBe('');
        expect(extractBearerToken('Bearer')).toBe('');
        expect(extractBearerToken('')).toBe('');
    });
});

describe('resolveRequestSubject', () => {
    it('Authorization 無しは guest (公開鍵を取りに行かない)', async () => {
        await expect(resolveRequestSubject(new Headers())).resolves.toEqual({ kind: 'guest' });
        expect(jwksFetches).toBe(0);
    });

    it('有効なトークンは uid (sub)', async () => {
        await expect(resolveRequestSubject(bearer(await signIdToken()))).resolves.toEqual({ kind: 'user', uid: UID });
    });

    it('Bearer 形式でないヘッダは 401 (公開鍵を取りに行かない)', async () => {
        await expect(resolveRequestSubject(new Headers({ authorization: 'Basic xyz' })))
            .rejects.toMatchObject({ code: 'unauthorized', status: 401 });
        expect(jwksFetches).toBe(0);
    });

    it('無効なトークンは 401 unauthorized (guest に落とさない)', async () => {
        await expectUnauthorized('not-a-jwt');
        await expectUnauthorized('a.b.c');
    });

    it('プロジェクト ID が未設定なら 503 not_configured', async () => {
        delete process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID;
        delete process.env.GOOGLE_CLOUD_PROJECT;
        delete process.env.GCLOUD_PROJECT;
        await expect(resolveRequestSubject(bearer(await signIdToken())))
            .rejects.toMatchObject({ code: 'not_configured', status: 503 });
    });

    it('管理資格情報が壊れていれば 503 not_configured (従来と同じ)', async () => {
        process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '{broken';
        await expect(resolveRequestSubject(bearer(await signIdToken())))
            .rejects.toMatchObject({ code: 'not_configured', status: 503 });
    });

    it('公開鍵を取得できなければ 401 (従来と同じく guest に落とさない)', async () => {
        jwksResponse = () => new Response('unavailable', { status: 503 });
        await expectUnauthorized(await signIdToken());
    });
});

describe('ID トークンの検証 (jose)', () => {
    const rejectsWith = async (token: string, code: string, joseCode?: string): Promise<void> => {
        const error = await verifyFirebaseIdToken(token, PROJECT_ID).catch(e => e);
        expect(error).toBeInstanceOf(IdTokenVerificationError);
        expect(error.code).toBe(code);
        if (joseCode !== undefined) expect(error.joseCode).toBe(joseCode);
        // ルートとしては必ず 401
        await expectUnauthorized(token);
    };

    it('正しいトークン: uid とクレームを返す', async () => {
        const verified = await verifyFirebaseIdToken(await signIdToken(), PROJECT_ID);
        expect(verified.uid).toBe(UID);
        expect(verified.claims).toMatchObject({ iss: ISSUER, aud: PROJECT_ID, sub: UID });
    });

    it('期限切れ (猶予なし)', async () => {
        await rejectsWith(await signIdToken({ claims: { exp: nowSec() - 1 } }), 'expired', 'ERR_JWT_EXPIRED');
    });

    it('宛先 (aud) が別プロジェクト', async () => {
        await rejectsWith(
            await signIdToken({ claims: { aud: 'other-project' } }), 'invalid_claims', 'ERR_JWT_CLAIM_VALIDATION_FAILED');
    });

    it('発行者 (iss) が別プロジェクト', async () => {
        await rejectsWith(
            await signIdToken({ claims: { iss: 'https://securetoken.google.com/other-project' } }),
            'invalid_claims', 'ERR_JWT_CLAIM_VALIDATION_FAILED');
    });

    it('別の鍵で署名した偽造 (kid は正しい)', async () => {
        await rejectsWith(
            await signIdToken({ key: otherKey }), 'invalid_signature', 'ERR_JWS_SIGNATURE_VERIFICATION_FAILED');
    });

    it('alg=none (署名なし) は本番の経路では必ず拒否', async () => {
        const token = unsignedIdToken();
        const error = await verifyFirebaseIdToken(token, PROJECT_ID).catch(e => e);
        expect(error).toBeInstanceOf(IdTokenVerificationError);
        expect(['algorithm_not_allowed', 'malformed']).toContain(error.code);
        await expectUnauthorized(token);
    });

    it('HS256 (公開鍵を共有鍵として署名する偽造) は拒否', async () => {
        const header = base64url({ alg: 'HS256', typ: 'JWT', kid: KID });
        const payload = base64url({
            iss: ISSUER, aud: PROJECT_ID, sub: UID, iat: nowSec() - 10, exp: nowSec() + 3600, auth_time: nowSec() - 60,
        });
        const secret = JSON.stringify(publicJwk);
        const signature = createHmac('sha256', secret).update(`${header}.${payload}`).digest('base64url');
        const token = `${header}.${payload}.${signature}`;
        const error = await verifyFirebaseIdToken(token, PROJECT_ID).catch(e => e);
        expect(error).toBeInstanceOf(IdTokenVerificationError);
        expect(error.code).toBe('algorithm_not_allowed');
        await expectUnauthorized(token);
    });

    it('sub なし', async () => {
        await rejectsWith(await signIdToken({ omit: ['sub'] }), 'invalid_claims');
    });

    it.each([
        ['空文字', ''],
        ['129 文字', 'u'.repeat(129)],
        ['文字列でない', 12345],
    ])('sub が不正 (%s)', async (_name, sub) => {
        await rejectsWith(await signIdToken({ claims: { sub } }), 'invalid_claims');
    });

    it('知らない鍵 ID (kid)', async () => {
        await rejectsWith(await signIdToken({ kid: 'unknown-kid' }), 'unknown_key', 'ERR_JWKS_NO_MATCHING_KEY');
    });

    it('未来の auth_time', async () => {
        await rejectsWith(
            await signIdToken({ claims: { auth_time: nowSec() + CLOCK_SKEW_TOLERANCE_SEC + 60 } }), 'invalid_claims');
    });

    it('auth_time なし・数値でない', async () => {
        await rejectsWith(await signIdToken({ omit: ['auth_time'] }), 'invalid_claims');
        await rejectsWith(await signIdToken({ claims: { auth_time: 'yesterday' } }), 'invalid_claims');
    });

    it('未来の iat・iat なし', async () => {
        await rejectsWith(
            await signIdToken({ claims: { iat: nowSec() + CLOCK_SKEW_TOLERANCE_SEC + 60 } }), 'invalid_claims');
        await rejectsWith(await signIdToken({ omit: ['iat'] }), 'invalid_claims');
    });

    it('exp なし', async () => {
        await rejectsWith(await signIdToken({ omit: ['exp'] }), 'invalid_claims');
    });

    it('時計のずれの範囲 (60 秒以内) の iat / auth_time は通す', async () => {
        const token = await signIdToken({ claims: { iat: nowSec() + 30, auth_time: nowSec() + 30 } });
        await expect(verifyFirebaseIdToken(token, PROJECT_ID)).resolves.toMatchObject({ uid: UID });
    });

    it('公開鍵はキャッシュする (検証を繰り返しても取得は 1 回。知らない kid の連打でも取り直さない)', async () => {
        for (let i = 0; i < 5; i += 1) {
            await expect(verifyFirebaseIdToken(await signIdToken(), PROJECT_ID)).resolves.toMatchObject({ uid: UID });
        }
        for (let i = 0; i < 4; i += 1) {
            await expect(verifyFirebaseIdToken(await signIdToken({ kid: `unknown-${i}` }), PROJECT_ID))
                .rejects.toBeInstanceOf(IdTokenVerificationError);
        }
        expect(jwksFetches).toBe(1);
    });
});

describe('Auth エミュレータ (FIREBASE_AUTH_EMULATOR_HOST)', () => {
    beforeEach(() => {
        process.env.FIREBASE_AUTH_EMULATOR_HOST = '127.0.0.1:9099';
    });

    it('エミュレータが発行する署名なしトークンを受ける (公開鍵は取りに行かない)', async () => {
        await expect(resolveRequestSubject(bearer(unsignedIdToken()))).resolves.toEqual({ kind: 'user', uid: UID });
        expect(jwksFetches).toBe(0);
    });

    it('署名なしでもクレームは検査する (期限切れ・別プロジェクト・sub なし・未来の auth_time)', async () => {
        await expectUnauthorized(unsignedIdToken({ exp: nowSec() - 1 }));
        await expectUnauthorized(unsignedIdToken({ aud: 'other-project' }));
        await expectUnauthorized(unsignedIdToken({ iss: 'https://securetoken.google.com/other-project' }));
        await expectUnauthorized(unsignedIdToken({}, ['sub']));
        await expectUnauthorized(unsignedIdToken({}, ['exp']));
        await expectUnauthorized(unsignedIdToken({ auth_time: nowSec() + 3600 }));
    });

    it('署名部分が空でないトークンは受けない (firebase-admin のエミュレータ モードと同じ)', async () => {
        await expectUnauthorized(`${unsignedIdToken()}forged-signature`);
        await expectUnauthorized(await signIdToken());
    });

    it('🔴 本番のデプロイでは、変数が在っても alg=none を拒否し、署名つきは通常どおり検証する', async () => {
        process.env.VERCEL_ENV = 'production';
        await expectUnauthorized(unsignedIdToken());
        await expect(resolveRequestSubject(bearer(await signIdToken()))).resolves.toEqual({ kind: 'user', uid: UID });
        expect(doubles.logger.error).toHaveBeenCalledTimes(1);
    });

    it('変数が空文字なら通常の検証 (alg=none を拒否)', async () => {
        process.env.FIREBASE_AUTH_EMULATOR_HOST = '  ';
        await expectUnauthorized(unsignedIdToken());
    });
});
