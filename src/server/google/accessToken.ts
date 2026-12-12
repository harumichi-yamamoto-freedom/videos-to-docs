/**
 * サービスアカウントの鍵で Google の OAuth2 アクセストークンを得る (firebase-admin の資格情報の置き換え)。
 *
 * `jose` (Web Crypto) で RS256 の JWT に署名し、`https://oauth2.googleapis.com/token` で交換する。
 * Node (Vercel) と Cloudflare Workers の両方で動く (fetch と Web Crypto だけを使う)。
 *
 *   - スコープは現行の権限に合わせて Firestore (`datastore`) と Storage の読み取り (`devstorage.read_only`)。
 *   - 有効期限 (通常 1 時間) の 5 分前までプロセス内に持つ。同時に来た要求は 1 回の取得にまとめる。
 *   - 🔴 秘密鍵・署名済み JWT・トークンは、ログにもエラー文にも出さない。
 *
 * 資格情報の読み方は `config.ts` を参照。環境変数に無ければ Application Default Credentials のファイル
 * (`GOOGLE_APPLICATION_CREDENTIALS` → gcloud の既定の場所) を読む (ローカル開発用。従来の ADC フォールバック相当)。
 */
import { importPKCS8, SignJWT } from 'jose';
import { createLogger } from '@/lib/logger';
import { GenerateApiError } from '../errors';
import {
    NOT_CONFIGURED_MESSAGE,
    readServiceAccountFromEnv,
    serviceAccountFromJson,
    type ServiceAccountCredentials,
} from './config';

const logger = createLogger('server/google/accessToken');

export const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';

/** 現行の権限に合わせた最小のスコープ (Firestore の読み書き + Cloud Storage の読み取り) */
export const GOOGLE_API_SCOPES = [
    'https://www.googleapis.com/auth/datastore',
    'https://www.googleapis.com/auth/devstorage.read_only',
] as const;

/** 期限のこの時間前になったら取り直す */
export const ACCESS_TOKEN_REFRESH_MARGIN_MS = 5 * 60 * 1000;

/** 署名する JWT の有効時間 (Google の上限は 1 時間) */
const ASSERTION_LIFETIME_SEC = 3600;
const TOKEN_REQUEST_TIMEOUT_MS = 15_000;
const TOKEN_REQUEST_ATTEMPTS = 2;

/** トークン取得の失敗 (設定は在るが Google 側が拒否した・通信に失敗した)。メッセージに秘密は入れない */
export class GoogleAccessTokenError extends Error {
    readonly httpStatus?: number;
    readonly oauthError?: string;

    constructor(message: string, options: { httpStatus?: number; oauthError?: string } = {}) {
        super(message);
        this.name = 'GoogleAccessTokenError';
        this.httpStatus = options.httpStatus;
        this.oauthError = options.oauthError;
    }
}

/** gcloud の利用者 ADC (`gcloud auth application-default login`) */
interface AuthorizedUserCredentials {
    clientId: string;
    clientSecret: string;
    refreshToken: string;
}

type CredentialSource =
    | { kind: 'service_account'; credentials: ServiceAccountCredentials; cacheKey: string }
    | { kind: 'authorized_user'; credentials: AuthorizedUserCredentials; cacheKey: string };

interface CachedToken {
    cacheKey: string;
    token: string;
    expiresAtMs: number;
}

let cachedToken: CachedToken | null = null;
let inflight: { cacheKey: string; promise: Promise<string> } | null = null;
let cachedSigningKey: { pem: string; key: CryptoKey } | null = null;
let cachedAdcFile: { path: string; source: CredentialSource } | null = null;

const notConfigured = (reason: string): GenerateApiError => {
    // 🔴 cause には固定文だけを持たせる (元の例外は鍵の断片を含みうる)
    logger.error('サーバの資格情報を使えない', undefined, { reason });
    return new GenerateApiError('not_configured', NOT_CONFIGURED_MESSAGE, { cause: new Error(reason) });
};

const str = (value: unknown): string | undefined =>
    typeof value === 'string' && value.trim() ? value : undefined;

/** ADC ファイルの場所: `GOOGLE_APPLICATION_CREDENTIALS` → gcloud の既定の場所 */
async function adcFilePath(): Promise<{ path: string; explicit: boolean } | null> {
    const explicit = process.env.GOOGLE_APPLICATION_CREDENTIALS?.trim();
    if (explicit) return { path: explicit, explicit: true };
    try {
        const [{ homedir }, { join }] = await Promise.all([import('node:os'), import('node:path')]);
        const base = process.platform === 'win32' && process.env.APPDATA
            ? join(process.env.APPDATA, 'gcloud')
            : join(homedir(), '.config', 'gcloud');
        return { path: join(base, 'application_default_credentials.json'), explicit: false };
    } catch {
        return null; // ファイルシステムの無い実行環境 (Workers)
    }
}

async function readAdcFile(): Promise<CredentialSource | null> {
    const location = await adcFilePath();
    if (!location) return null;
    if (cachedAdcFile && cachedAdcFile.path === location.path) return cachedAdcFile.source;

    let text: string;
    try {
        const { readFile } = await import('node:fs/promises');
        text = await readFile(location.path, 'utf8');
    } catch {
        if (location.explicit) throw notConfigured('GOOGLE_APPLICATION_CREDENTIALS のファイルを読めません');
        return null;
    }

    let json: Record<string, unknown>;
    try {
        const parsed: unknown = JSON.parse(text);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
        json = parsed as Record<string, unknown>;
    } catch {
        // 🔴 JSON.parse の例外文には入力の断片が入りうるので捨てる
        throw notConfigured('Application Default Credentials のファイルを JSON として解釈できません');
    }

    let source: CredentialSource;
    if (json.type === 'authorized_user') {
        const clientId = str(json.client_id);
        const clientSecret = str(json.client_secret);
        const refreshToken = str(json.refresh_token);
        if (!clientId || !clientSecret || !refreshToken) {
            throw notConfigured('Application Default Credentials (authorized_user) の項目が足りません');
        }
        source = {
            kind: 'authorized_user',
            credentials: { clientId, clientSecret, refreshToken },
            cacheKey: `user:${clientId}:${location.path}`,
        };
    } else if (json.type === 'service_account' || json.private_key !== undefined) {
        let credentials: ServiceAccountCredentials;
        try {
            credentials = serviceAccountFromJson(json);
        } catch (error) {
            throw notConfigured(error instanceof Error ? error.message : 'サービスアカウント JSON が不正です');
        }
        source = { kind: 'service_account', credentials, cacheKey: serviceAccountCacheKey(credentials) };
    } else {
        throw notConfigured(
            `Application Default Credentials の種類 (${String(json.type)}) には対応していません。`
            + 'サービスアカウント JSON を FIREBASE_SERVICE_ACCOUNT_JSON に設定するか、エミュレータを使ってください',
        );
    }
    logger.info('サーバの資格情報: Application Default Credentials のファイル', { kind: source.kind });
    cachedAdcFile = { path: location.path, source };
    return source;
}

const serviceAccountCacheKey = (credentials: ServiceAccountCredentials): string =>
    // 鍵そのものはキーに入れない。同じ SA で鍵を差し替えたときは長さと鍵 ID で区別する
    `sa:${credentials.clientEmail}:${credentials.privateKeyId ?? ''}:${credentials.privateKey.length}`;

async function resolveCredentialSource(): Promise<CredentialSource> {
    const fromEnv = readServiceAccountFromEnv();
    if (fromEnv) {
        return { kind: 'service_account', credentials: fromEnv, cacheKey: serviceAccountCacheKey(fromEnv) };
    }
    const fromFile = await readAdcFile();
    if (fromFile) return fromFile;
    throw notConfigured(
        '資格情報が設定されていません (FIREBASE_SERVICE_ACCOUNT_JSON / FIREBASE_CLIENT_EMAIL + FIREBASE_PRIVATE_KEY / '
        + 'GOOGLE_APPLICATION_CREDENTIALS のいずれか)',
    );
}

async function importSigningKey(pem: string): Promise<CryptoKey> {
    if (cachedSigningKey && cachedSigningKey.pem === pem) return cachedSigningKey.key;
    let key: CryptoKey;
    try {
        key = await importPKCS8(pem, 'RS256');
    } catch (error) {
        // 🔴 jose / Web Crypto の例外を cause に付けない (鍵の断片を持ちうる)。種類だけを残す
        throw notConfigured(
            `サービスアカウントの秘密鍵を読み込めません (PKCS#8 の PEM を想定。${error instanceof Error ? error.name : 'error'})`,
        );
    }
    cachedSigningKey = { pem, key };
    return key;
}

/** サービスアカウントの鍵で、トークン交換用の JWT (assertion) に署名する */
export async function signServiceAccountAssertion(
    credentials: ServiceAccountCredentials,
    nowMs: number = Date.now(),
): Promise<string> {
    const key = await importSigningKey(credentials.privateKey);
    const issuedAtSec = Math.floor(nowMs / 1000);
    return new SignJWT({ scope: GOOGLE_API_SCOPES.join(' ') })
        .setProtectedHeader({
            alg: 'RS256',
            typ: 'JWT',
            ...(credentials.privateKeyId !== undefined && { kid: credentials.privateKeyId }),
        })
        .setIssuer(credentials.clientEmail)
        .setAudience(GOOGLE_TOKEN_URL)
        .setIssuedAt(issuedAtSec)
        .setExpirationTime(issuedAtSec + ASSERTION_LIFETIME_SEC)
        .sign(key);
}

const isRetryableStatus = (status: number): boolean => status === 408 || status === 429 || status >= 500;

async function requestToken(form: Record<string, string>): Promise<{ token: string; expiresInSec: number }> {
    let lastError: GoogleAccessTokenError | null = null;
    for (let attempt = 0; attempt < TOKEN_REQUEST_ATTEMPTS; attempt++) {
        let response: Response;
        try {
            response = await fetch(GOOGLE_TOKEN_URL, {
                method: 'POST',
                headers: { 'content-type': 'application/x-www-form-urlencoded' },
                body: new URLSearchParams(form).toString(),
                signal: AbortSignal.timeout(TOKEN_REQUEST_TIMEOUT_MS),
            });
        } catch (error) {
            // 🔴 fetch の例外は URL しか持たないが、念のため種類だけを残す (本文=assertion を出さない)
            lastError = new GoogleAccessTokenError(
                `Google のアクセストークン取得で通信に失敗しました (${error instanceof Error ? error.name : 'error'})`,
            );
            continue;
        }

        let body: Record<string, unknown> = {};
        try {
            const parsed: unknown = await response.json();
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) body = parsed as Record<string, unknown>;
        } catch {
            // 本文が JSON でない (HTML のエラーページ等)。status だけで判断する
        }

        if (!response.ok) {
            const oauthError = str(body.error);
            lastError = new GoogleAccessTokenError(
                `Google のアクセストークン取得に失敗しました (HTTP ${response.status}${oauthError ? ` ${oauthError}` : ''})`,
                { httpStatus: response.status, ...(oauthError !== undefined && { oauthError }) },
            );
            if (isRetryableStatus(response.status)) continue;
            throw lastError;
        }

        const token = str(body.access_token);
        const expiresInSec = typeof body.expires_in === 'number' && Number.isFinite(body.expires_in)
            ? body.expires_in
            : NaN;
        if (!token || !(expiresInSec > 0)) {
            throw new GoogleAccessTokenError('Google のアクセストークン応答が想定の形ではありません', {
                httpStatus: response.status,
            });
        }
        return { token, expiresInSec };
    }
    throw lastError ?? new GoogleAccessTokenError('Google のアクセストークン取得に失敗しました');
}

async function fetchAccessToken(source: CredentialSource): Promise<{ token: string; expiresInSec: number }> {
    if (source.kind === 'service_account') {
        const assertion = await signServiceAccountAssertion(source.credentials);
        return requestToken({
            grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
            assertion,
        });
    }
    return requestToken({
        grant_type: 'refresh_token',
        client_id: source.credentials.clientId,
        client_secret: source.credentials.clientSecret,
        refresh_token: source.credentials.refreshToken,
    });
}

/**
 * Google API 用のアクセストークンを返す (期限の 5 分前までキャッシュ)。
 * 資格情報が無い・壊れているときは 503 not_configured、Google が拒否したときは `GoogleAccessTokenError`。
 */
export async function getGoogleAccessToken(): Promise<string> {
    const source = await resolveCredentialSource();
    const nowMs = Date.now();
    if (cachedToken && cachedToken.cacheKey === source.cacheKey
        && nowMs < cachedToken.expiresAtMs - ACCESS_TOKEN_REFRESH_MARGIN_MS) {
        return cachedToken.token;
    }
    if (inflight && inflight.cacheKey === source.cacheKey) return inflight.promise;

    const promise = fetchAccessToken(source)
        .then(({ token, expiresInSec }) => {
            cachedToken = { cacheKey: source.cacheKey, token, expiresAtMs: Date.now() + expiresInSec * 1000 };
            return token;
        })
        .catch((error: unknown) => {
            if (!(error instanceof GenerateApiError)) {
                logger.error('アクセストークンの取得に失敗', undefined, {
                    error: error instanceof Error ? error.message : 'unknown error',
                });
            }
            throw error;
        })
        .finally(() => {
            if (inflight?.promise === promise) inflight = null;
        });
    inflight = { cacheKey: source.cacheKey, promise };
    return promise;
}

/**
 * キャッシュ中のトークンを捨てる。API が 401 を返したとき (失効・時計のずれ) に呼び、次の取得で作り直す。
 * `token` を渡したときは、それがキャッシュと同じ場合だけ捨てる (並行する要求が取り直した新しい物を捨てない)。
 */
export function invalidateGoogleAccessToken(token?: string): void {
    if (token === undefined || cachedToken?.token === token) cachedToken = null;
}

/** テスト専用: キャッシュを全て捨てる */
export function resetGoogleAccessTokenCacheForTests(): void {
    cachedToken = null;
    inflight = null;
    cachedSigningKey = null;
    cachedAdcFile = null;
}
