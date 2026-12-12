/**
 * Firebase ID トークンの検証 (firebase-admin/auth の `verifyIdToken` の置き換え)。
 *
 * `jose` (Web Crypto) で署名と基本のクレームを確かめる。Node (Vercel) と Cloudflare Workers の両方で動く。
 *
 * 検査 (https://firebase.google.com/docs/auth/admin/verify-id-tokens#verify_id_tokens_using_a_third-party_jwt_library):
 *   - 署名: Google の公開鍵 (securetoken の JWK。`kid` で選ぶ)・アルゴリズムは RS256 だけ
 *   - `iss` = `https://securetoken.google.com/<projectId>`、`aud` = `<projectId>`
 *   - `exp` が未来 (猶予なし。firebase-admin と同じ)
 *   - `sub` が空でない文字列 (128 文字以内)。これが uid
 *   - `iat` と `auth_time` が未来でない (時計のずれを 60 秒まで許す)
 * 失効の確認 (`checkRevoked`) は、従来どおり行わない。
 *
 * 🔴 エミュレータ: `FIREBASE_AUTH_EMULATOR_HOST` が明示されているときだけ、エミュレータが発行する
 *    署名なし (`alg=none`) のトークンを受ける (firebase-admin と同じ)。クレームの検査は同じ。
 *    本番のデプロイ (`VERCEL_ENV=production`) では、この変数が在っても `alg=none` を必ず拒否する。
 */
import {
    createRemoteJWKSet, decodeJwt, decodeProtectedHeader, jwtVerify, type JWTPayload,
} from 'jose';
import { createLogger } from '@/lib/logger';
import { getAuthEmulatorHost, isProductionDeployment } from './config';

const logger = createLogger('server/google/idToken');

export const FIREBASE_ID_TOKEN_JWKS_URL =
    'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';

/** 公開鍵をプロセス内に持つ時間。知らない `kid` が来たときは、これを待たずに取り直す (jose の動作) */
const JWKS_CACHE_MAX_AGE_MS = 60 * 60 * 1000;
/** 知らない `kid` での取り直しの最短間隔 (偽の `kid` を連打されても Google へ問い合わせ続けない) */
const JWKS_COOLDOWN_MS = 30 * 1000;
const JWKS_TIMEOUT_MS = 5000;

/** `iat` / `auth_time` が未来かどうかを見るときに許す時計のずれ */
export const CLOCK_SKEW_TOLERANCE_SEC = 60;
const MAX_UID_LENGTH = 128;

export type IdTokenErrorCode =
    | 'malformed'
    | 'expired'
    | 'invalid_signature'
    | 'invalid_claims'
    | 'unknown_key'
    | 'algorithm_not_allowed'
    | 'keys_unavailable';

/** 検証の失敗。`code` はログ用の分類で、利用者には出さない (どれも 401) */
export class IdTokenVerificationError extends Error {
    readonly code: IdTokenErrorCode;
    /** jose のエラーコード (`ERR_JWT_EXPIRED` など)。在るときだけ */
    readonly joseCode?: string;

    constructor(code: IdTokenErrorCode, message: string, options: { joseCode?: string; cause?: unknown } = {}) {
        super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
        this.name = 'IdTokenVerificationError';
        this.code = code;
        this.joseCode = options.joseCode;
    }
}

export interface VerifiedIdToken {
    /** Firebase の uid (`sub`) */
    uid: string;
    claims: JWTPayload;
}

let remoteKeys: ReturnType<typeof createRemoteJWKSet> | null = null;
let warnedEmulatorInProduction = false;

const getRemoteKeys = (): ReturnType<typeof createRemoteJWKSet> =>
    (remoteKeys ??= createRemoteJWKSet(new URL(FIREBASE_ID_TOKEN_JWKS_URL), {
        cacheMaxAge: JWKS_CACHE_MAX_AGE_MS,
        cooldownDuration: JWKS_COOLDOWN_MS,
        timeoutDuration: JWKS_TIMEOUT_MS,
    }));

/** エミュレータ用の署名なしトークンを受けてよいか (明示設定が在り、本番のデプロイでないときだけ) */
export function isAuthEmulatorMode(): boolean {
    if (!getAuthEmulatorHost()) return false;
    if (isProductionDeployment()) {
        if (!warnedEmulatorInProduction) {
            warnedEmulatorInProduction = true;
            logger.error('本番のデプロイに FIREBASE_AUTH_EMULATOR_HOST が設定されている。無視して署名を検証する');
        }
        return false;
    }
    return true;
}

const joseCodeOf = (error: unknown): string | undefined => {
    const code = (error as { code?: unknown } | null)?.code;
    return typeof code === 'string' ? code : undefined;
};

/** jose の例外を分類する */
function classifyJoseError(error: unknown): IdTokenVerificationError {
    const joseCode = joseCodeOf(error);
    const options = { ...(joseCode !== undefined && { joseCode }), cause: error };
    switch (joseCode) {
        case 'ERR_JWT_EXPIRED':
            return new IdTokenVerificationError('expired', 'ID トークンの期限が切れています', options);
        case 'ERR_JWT_CLAIM_VALIDATION_FAILED':
            return new IdTokenVerificationError('invalid_claims', 'ID トークンのクレームが不正です', options);
        case 'ERR_JWS_SIGNATURE_VERIFICATION_FAILED':
            return new IdTokenVerificationError('invalid_signature', 'ID トークンの署名が不正です', options);
        case 'ERR_JOSE_ALG_NOT_ALLOWED':
        case 'ERR_JOSE_NOT_SUPPORTED':
            return new IdTokenVerificationError('algorithm_not_allowed', 'ID トークンの署名方式が許可されていません', options);
        case 'ERR_JWKS_NO_MATCHING_KEY':
        case 'ERR_JWKS_MULTIPLE_MATCHING_KEYS':
            return new IdTokenVerificationError('unknown_key', 'ID トークンの署名鍵が見つかりません', options);
        case 'ERR_JWKS_TIMEOUT':
        case 'ERR_JWKS_INVALID':
            return new IdTokenVerificationError('keys_unavailable', 'Google の公開鍵を取得できません', options);
        case 'ERR_JWS_INVALID':
        case 'ERR_JWT_INVALID':
            return new IdTokenVerificationError('malformed', 'ID トークンの形式が不正です', options);
        default: {
            // jose の汎用エラー (公開鍵の取得口が 200 以外を返した等) と、jose 以外の例外 (通信エラー) は鍵の取得失敗
            const keysUnavailable = joseCode === undefined || joseCode === 'ERR_JOSE_GENERIC';
            return new IdTokenVerificationError(
                keysUnavailable ? 'keys_unavailable' : 'malformed',
                keysUnavailable ? 'ID トークンを検証できません (公開鍵の取得に失敗)' : 'ID トークンを検証できません',
                options,
            );
        }
    }
}

/** 署名の検証とは別に確かめるクレーム (`sub`・`iat`・`auth_time`)。uid を返す */
function assertFirebaseClaims(payload: JWTPayload, nowSec: number): string {
    const { sub, iat } = payload;
    if (typeof sub !== 'string' || sub.length === 0 || sub.length > MAX_UID_LENGTH) {
        throw new IdTokenVerificationError('invalid_claims', 'ID トークンの sub が不正です');
    }
    if (typeof iat !== 'number' || !Number.isFinite(iat) || iat > nowSec + CLOCK_SKEW_TOLERANCE_SEC) {
        throw new IdTokenVerificationError('invalid_claims', 'ID トークンの iat が不正です');
    }
    const authTime = payload.auth_time;
    if (typeof authTime !== 'number' || !Number.isFinite(authTime) || authTime > nowSec + CLOCK_SKEW_TOLERANCE_SEC) {
        throw new IdTokenVerificationError('invalid_claims', 'ID トークンの auth_time が不正です');
    }
    return sub;
}

/**
 * エミュレータの署名なしトークンを検査する。署名は無いので、形式とクレームだけを見る。
 * 🔴 呼んでよいのは `isAuthEmulatorMode()` が true のときだけ。
 */
function verifyEmulatorToken(token: string, projectId: string, nowSec: number): VerifiedIdToken {
    let header: ReturnType<typeof decodeProtectedHeader>;
    let payload: JWTPayload;
    try {
        header = decodeProtectedHeader(token);
        payload = decodeJwt(token);
    } catch (error) {
        throw new IdTokenVerificationError('malformed', 'ID トークンの形式が不正です', { cause: error });
    }
    // エミュレータ モードで受けるのは署名なしだけ (firebase-admin と同じ)。署名部分は空でなければならない
    if (header.alg !== 'none' || token.split('.')[2] !== '') {
        throw new IdTokenVerificationError(
            'algorithm_not_allowed', 'エミュレータ モードでは署名なしの ID トークンだけを受け付けます');
    }
    const audience = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (!audience.includes(projectId)) {
        throw new IdTokenVerificationError('invalid_claims', 'ID トークンの aud が不正です');
    }
    if (payload.iss !== `https://securetoken.google.com/${projectId}`) {
        throw new IdTokenVerificationError('invalid_claims', 'ID トークンの iss が不正です');
    }
    if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp)) {
        throw new IdTokenVerificationError('invalid_claims', 'ID トークンの exp が不正です');
    }
    if (payload.exp <= nowSec) {
        throw new IdTokenVerificationError('expired', 'ID トークンの期限が切れています');
    }
    return { uid: assertFirebaseClaims(payload, nowSec), claims: payload };
}

/**
 * Firebase ID トークンを検証して uid を返す。失敗は全て `IdTokenVerificationError`。
 */
export async function verifyFirebaseIdToken(token: string, projectId: string): Promise<VerifiedIdToken> {
    const nowSec = Math.floor(Date.now() / 1000);
    if (isAuthEmulatorMode()) {
        return verifyEmulatorToken(token, projectId, nowSec);
    }

    let payload: JWTPayload;
    try {
        ({ payload } = await jwtVerify(token, getRemoteKeys(), {
            issuer: `https://securetoken.google.com/${projectId}`,
            audience: projectId,
            // 🔴 RS256 だけ。`alg=none` や HS256 (公開鍵を共有鍵として使う偽造) はここで落ちる
            algorithms: ['RS256'],
            requiredClaims: ['exp', 'iat', 'sub', 'aud', 'iss'],
        }));
    } catch (error) {
        throw classifyJoseError(error);
    }
    return { uid: assertFirebaseClaims(payload, nowSec), claims: payload };
}

/** テスト専用: 公開鍵のキャッシュを捨てる */
export function resetIdTokenKeysForTests(): void {
    remoteKeys = null;
    warnedEmulatorInProduction = false;
}
