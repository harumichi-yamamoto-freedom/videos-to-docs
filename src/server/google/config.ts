/**
 * Google / Firebase のサーバ側設定の読み取り (純粋な設定ヘルパーだけ。SDK は使わない)。
 *
 * 以前は `src/server/firebaseAdmin.ts` が firebase-admin を初期化していた。firebase-admin は
 * Cloudflare Workers (workerd) で読み込めない (protobufjs が文字列からコードを生成する) ので、
 * サーバ側は REST + jose に置き換えた。ここには「環境変数をどう読むか」だけを残す。
 *
 * 資格情報 (優先順。上から順に最初に見つかったものを使う):
 *   1. `FIREBASE_SERVICE_ACCOUNT_JSON` … サービスアカウント JSON (そのまま 1 行 or base64)。Vercel 本番はこれ。
 *   2. `FIREBASE_CLIENT_EMAIL` + `FIREBASE_PRIVATE_KEY` (+ 任意で `FIREBASE_PROJECT_ID`) … 個別の環境変数。
 *   3. Application Default Credentials のファイル (`accessToken.ts` が読む。ローカル開発用)。
 *
 * エミュレータ: `FIRESTORE_EMULATOR_HOST` / `FIREBASE_AUTH_EMULATOR_HOST` / `FIREBASE_STORAGE_EMULATOR_HOST`
 * が在れば、それぞれの REST 層がエミュレータを向く (資格情報は要らない)。
 */
import { createLogger } from '@/lib/logger';
import { GenerateApiError } from '../errors';

const logger = createLogger('server/google/config');

export const NOT_CONFIGURED_MESSAGE =
    'サーバの設定が完了していません (Firebase 管理資格情報)。管理者に連絡してください。';

/** サービスアカウントの鍵 (アクセストークンの署名に使う最小限の項目) */
export interface ServiceAccountCredentials {
    clientEmail: string;
    /** PKCS#8 の PEM (`-----BEGIN PRIVATE KEY-----`)。ログ・エラー文に出さないこと */
    privateKey: string;
    privateKeyId?: string;
    projectId?: string;
}

/** 判別は運用文書 (docs/api-generate.md) と同じ: 値が `{` で始まれば JSON 文字列、それ以外は base64 とみなして decode */
export function parseServiceAccountJson(raw: string): Record<string, unknown> {
    const trimmed = raw.trim();
    if (!trimmed) {
        throw new Error('FIREBASE_SERVICE_ACCOUNT_JSON が空です');
    }
    const text = trimmed.startsWith('{') ? trimmed : Buffer.from(trimmed, 'base64').toString('utf8');
    let value: unknown;
    try {
        value = JSON.parse(text);
    } catch {
        // 🔴 JSON.parse の例外文には入力の断片が入りうる (鍵の一部が漏れる)。cause に付けない
        throw new Error(
            trimmed.startsWith('{')
                ? 'FIREBASE_SERVICE_ACCOUNT_JSON を JSON として解釈できません'
                : 'FIREBASE_SERVICE_ACCOUNT_JSON を base64 → JSON として解釈できません',
        );
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error('FIREBASE_SERVICE_ACCOUNT_JSON がオブジェクトではありません');
    }
    return value as Record<string, unknown>;
}

const nonEmptyString = (value: unknown): string | undefined =>
    typeof value === 'string' && value.trim() ? value : undefined;

/**
 * 環境変数に貼った PEM の改行を戻す。Vercel 等の画面に 1 行で貼ると `\n` が文字のまま残る。
 * 前後の引用符 (貼り付け時に付きがち) も外す。
 */
export function normalizePrivateKey(raw: string): string {
    let key = raw.trim();
    if ((key.startsWith('"') && key.endsWith('"')) || (key.startsWith("'") && key.endsWith("'"))) {
        key = key.slice(1, -1);
    }
    return key.replace(/\\n/g, '\n');
}

/**
 * サービスアカウント JSON のオブジェクトから署名に要る項目を取り出す。
 * firebase-admin の `cert()` と同じく project_id / client_email / private_key が無ければ不正とする。
 */
export function serviceAccountFromJson(json: Record<string, unknown>): ServiceAccountCredentials {
    const projectId = nonEmptyString(json.project_id);
    const clientEmail = nonEmptyString(json.client_email);
    const privateKey = nonEmptyString(json.private_key);
    if (!projectId) throw new Error('サービスアカウント JSON に project_id がありません');
    if (!clientEmail) throw new Error('サービスアカウント JSON に client_email がありません');
    if (!privateKey) throw new Error('サービスアカウント JSON に private_key がありません');
    const privateKeyId = nonEmptyString(json.private_key_id);
    return {
        clientEmail,
        privateKey: normalizePrivateKey(privateKey),
        projectId,
        ...(privateKeyId !== undefined && { privateKeyId }),
    };
}

let cachedEnvKey: string | null = null;
let cachedEnvCredentials: ServiceAccountCredentials | null = null;

/**
 * 環境変数からサービスアカウントの鍵を読む (ファイルは読まない・同期)。
 * 設定が無ければ null。設定が在って壊れていれば 503 not_configured (ADC へは落とさない)。
 */
export function readServiceAccountFromEnv(): ServiceAccountCredentials | null {
    const rawJson = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
    const clientEmail = process.env.FIREBASE_CLIENT_EMAIL;
    const privateKey = process.env.FIREBASE_PRIVATE_KEY;
    const projectId = process.env.FIREBASE_PROJECT_ID;
    // 同じ値なら解釈し直さない (リクエストごとの JSON.parse と base64 decode を避ける)
    const cacheKey = [rawJson ?? '', clientEmail ?? '', privateKey ?? '', projectId ?? ''].join('\u0000');
    if (cacheKey === cachedEnvKey) return cachedEnvCredentials;

    let credentials: ServiceAccountCredentials | null = null;
    if (rawJson && rawJson.trim()) {
        try {
            credentials = serviceAccountFromJson(parseServiceAccountJson(rawJson));
        } catch (error) {
            // 🔴 元の値は出さない (メッセージは固定文だけ)
            const reason = error instanceof Error ? error.message : 'FIREBASE_SERVICE_ACCOUNT_JSON が不正です';
            logger.error('サービスアカウント JSON の読み取りに失敗', undefined, { reason });
            throw new GenerateApiError('not_configured', NOT_CONFIGURED_MESSAGE, { cause: new Error(reason) });
        }
        logger.info('サーバの資格情報: サービスアカウント JSON', {
            projectId: credentials.projectId, clientEmail: credentials.clientEmail,
        });
    } else if ((clientEmail && clientEmail.trim()) || (privateKey && privateKey.trim())) {
        if (!clientEmail?.trim() || !privateKey?.trim()) {
            logger.error('FIREBASE_CLIENT_EMAIL と FIREBASE_PRIVATE_KEY は両方とも必要');
            throw new GenerateApiError('not_configured', NOT_CONFIGURED_MESSAGE);
        }
        credentials = {
            clientEmail: clientEmail.trim(),
            privateKey: normalizePrivateKey(privateKey),
            ...(projectId?.trim() && { projectId: projectId.trim() }),
        };
        logger.info('サーバの資格情報: 個別の環境変数', {
            projectId: credentials.projectId, clientEmail: credentials.clientEmail,
        });
    }
    cachedEnvKey = cacheKey;
    cachedEnvCredentials = credentials;
    return credentials;
}

/**
 * Firebase / Google Cloud のプロジェクト ID。
 * `NEXT_PUBLIC_FIREBASE_PROJECT_ID` (従来どおり) → 資格情報の project_id → `GOOGLE_CLOUD_PROJECT` / `GCLOUD_PROJECT`。
 * どれも無ければ 503 not_configured。
 */
export function getGoogleProjectId(): string {
    const explicit = process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID?.trim();
    // 🔴 資格情報が壊れていれば、プロジェクト ID が在ってもここで 503 にする (従来の getAdminApp と同じ順序)
    const credentials = readServiceAccountFromEnv();
    const projectId = explicit
        || credentials?.projectId
        || process.env.GOOGLE_CLOUD_PROJECT?.trim()
        || process.env.GCLOUD_PROJECT?.trim();
    if (!projectId) {
        logger.error('プロジェクト ID が未設定 (NEXT_PUBLIC_FIREBASE_PROJECT_ID)');
        throw new GenerateApiError('not_configured', NOT_CONFIGURED_MESSAGE);
    }
    return projectId;
}

/** `NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET` の bucket 名。未設定なら 503 not_configured */
export function getStorageBucketName(): string {
    const bucketName = process.env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET?.trim();
    if (!bucketName) {
        logger.error('NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET が未設定');
        throw new GenerateApiError('not_configured', NOT_CONFIGURED_MESSAGE);
    }
    return bucketName;
}

const envHost = (name: string): string | null => {
    const value = process.env[name]?.trim();
    return value ? value : null;
};

/** `host:port` (スキーム無し)。未設定なら null */
export const getFirestoreEmulatorHost = (): string | null => envHost('FIRESTORE_EMULATOR_HOST');

/** `host:port` (スキーム無し)。未設定なら null */
export const getAuthEmulatorHost = (): string | null => envHost('FIREBASE_AUTH_EMULATOR_HOST');

/**
 * Storage エミュレータの origin (`http://host:port`)。未設定なら null。
 * firebase-admin は `FIREBASE_STORAGE_EMULATOR_HOST` (host:port) を `STORAGE_EMULATOR_HOST` (http://host:port) へ
 * 写していたので、両方を受ける。
 */
export function getStorageEmulatorOrigin(): string | null {
    const raw = envHost('FIREBASE_STORAGE_EMULATOR_HOST') ?? envHost('STORAGE_EMULATOR_HOST');
    if (!raw) return null;
    const origin = /^https?:\/\//i.test(raw) ? raw : `http://${raw}`;
    return origin.replace(/\/+$/, '');
}

/** エミュレータは認証を見ない。`owner` は管理者扱い (セキュリティルールを通さない) */
export const EMULATOR_BEARER_TOKEN = 'owner';

/** 本番のデプロイか (Vercel の production)。エミュレータ用の緩い経路を本番で必ず閉じるために使う */
export const isProductionDeployment = (): boolean => process.env.VERCEL_ENV === 'production';

/** テスト専用: 環境変数の解釈キャッシュを捨てる */
export function resetGoogleConfigCacheForTests(): void {
    cachedEnvKey = null;
    cachedEnvCredentials = null;
}
