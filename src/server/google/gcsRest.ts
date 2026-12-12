/**
 * Cloud Storage の JSON API クライアント (firebase-admin/storage の置き換え・読み取り専用)。
 *
 *   - メタデータ: `GET /storage/v1/b/{bucket}/o/{object}` (無ければ null)
 *   - 本文:       `GET /storage/v1/b/{bucket}/o/{object}?alt=media` の `response.body` をそのまま流す
 *
 * `fetch` だけで動くので、Node (Vercel) と Cloudflare Workers の両方で使える。
 * `FIREBASE_STORAGE_EMULATOR_HOST` (または `STORAGE_EMULATOR_HOST`) が在るときはエミュレータへ
 * `Authorization: Bearer owner` で繋ぐ (Storage エミュレータは同じ JSON API のパスを受ける)。
 *
 * 🔴 object 名は `encodeURIComponent` で 1 セグメントに符号化する (`/` も `%2F` にする)。
 *    符号化しないと、利用者が指定したパスが別のオブジェクトや別の API を指しうる。
 */
import { getGoogleAccessToken, invalidateGoogleAccessToken } from './accessToken';
import { EMULATOR_BEARER_TOKEN, getStorageEmulatorOrigin } from './config';

const GCS_ORIGIN = 'https://storage.googleapis.com';
const METADATA_TIMEOUT_MS = 30_000;
/** 本文の取得: 応答ヘッダが返るまでの上限 (本文の転送時間には掛けない。500MB を流すため) */
const MEDIA_HEADER_TIMEOUT_MS = 60_000;
/** 一時失敗 (通信エラー・408・429・5xx) をやり直す回数 (初回を含む)。読み取りだけなので安全にやり直せる */
const ATTEMPTS = 3;
const RETRY_BASE_MS = 250;

export class GcsRestError extends Error {
    /** HTTP ステータス。通信そのものに失敗したときは 0 */
    readonly httpStatus: number;

    constructor(message: string, httpStatus: number, options: { cause?: unknown } = {}) {
        super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
        this.name = 'GcsRestError';
        this.httpStatus = httpStatus;
    }
}

export interface GcsObjectMetadata {
    bucket: string;
    name: string;
    /** バイト数 (JSON API は文字列で返す。数値にして返す。読めなければ 0) */
    sizeBytes: number;
    contentType?: string;
    /** 応答そのまま (generation・crc32c・md5Hash・updated など) */
    raw: Record<string, unknown>;
}

export interface GcsObjectStream {
    body: ReadableStream<Uint8Array>;
    /** `Content-Length` (無い・読めないときは undefined) */
    contentLength?: number;
    contentType?: string;
}

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

const isRetryableStatus = (status: number): boolean => status === 408 || status === 429 || status >= 500;

const objectUrl = (bucket: string, object: string, media: boolean): string => {
    const origin = getStorageEmulatorOrigin() ?? GCS_ORIGIN;
    return `${origin}/storage/v1/b/${encodeURIComponent(bucket)}/o/${encodeURIComponent(object)}${media ? '?alt=media' : ''}`;
};

async function authorization(): Promise<{ header: string; token: string | null }> {
    if (getStorageEmulatorOrigin()) return { header: `Bearer ${EMULATOR_BEARER_TOKEN}`, token: null };
    const token = await getGoogleAccessToken();
    return { header: `Bearer ${token}`, token };
}

/** Google のエラー本文 (`{ error: { message } }`) から短い説明を取る。取れなければ空文字 */
async function errorDetail(response: Response): Promise<string> {
    try {
        const body: unknown = await response.json();
        const error = body && typeof body === 'object' ? (body as { error?: { message?: unknown } }).error : undefined;
        return typeof error?.message === 'string' ? error.message.slice(0, 300) : '';
    } catch {
        return '';
    }
}

/**
 * GET を投げ、成功した応答 (本文は未読) か 404 の応答を返す。それ以外は `GcsRestError`。
 * `headerTimeoutMs` は応答ヘッダが返るまでの上限で、本文の読み取りには掛けない。
 */
async function getObject(
    bucket: string,
    object: string,
    media: boolean,
    headerTimeoutMs: number,
): Promise<Response> {
    const url = objectUrl(bucket, object, media);
    const what = media ? '本文' : 'メタデータ';
    let refreshedToken = false;
    let lastError: GcsRestError | null = null;

    for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
        if (attempt > 0) await sleep(RETRY_BASE_MS * 2 ** (attempt - 1));

        const auth = await authorization();
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), headerTimeoutMs);
        let response: Response;
        try {
            response = await fetch(url, {
                method: 'GET',
                headers: { authorization: auth.header },
                signal: controller.signal,
            });
        } catch (error) {
            lastError = new GcsRestError(`Cloud Storage への通信に失敗しました (${what})`, 0, { cause: error });
            continue;
        } finally {
            clearTimeout(timer);
        }

        if (response.ok || response.status === 404) return response;

        const detail = await errorDetail(response);
        lastError = new GcsRestError(
            `Cloud Storage の${what}取得に失敗しました (HTTP ${response.status}${detail ? `: ${detail}` : ''})`,
            response.status,
        );
        if (response.status === 401 && auth.token !== null && !refreshedToken) {
            refreshedToken = true;
            invalidateGoogleAccessToken(auth.token);
            attempt--; // トークンの作り直しは試行回数に数えない
            continue;
        }
        if (!isRetryableStatus(response.status)) throw lastError;
    }
    throw lastError ?? new GcsRestError(`Cloud Storage の${what}取得に失敗しました`, 0);
}

const toSizeBytes = (value: unknown): number => {
    const n = typeof value === 'string' ? Number(value) : typeof value === 'number' ? value : NaN;
    return Number.isFinite(n) && n >= 0 ? n : 0;
};

/** オブジェクトのメタデータ。無ければ null (`file.exists()` + `file.getMetadata()` の置き換え) */
export async function getObjectMetadata(bucket: string, object: string): Promise<GcsObjectMetadata | null> {
    const response = await getObject(bucket, object, false, METADATA_TIMEOUT_MS);
    if (response.status === 404) {
        await response.body?.cancel().catch(() => undefined);
        return null;
    }
    let raw: unknown;
    try {
        raw = await response.json();
    } catch (error) {
        throw new GcsRestError('Cloud Storage のメタデータ応答を解釈できません', response.status, { cause: error });
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new GcsRestError('Cloud Storage のメタデータ応答が想定の形ではありません', response.status);
    }
    const record = raw as Record<string, unknown>;
    return {
        bucket: typeof record.bucket === 'string' ? record.bucket : bucket,
        name: typeof record.name === 'string' ? record.name : object,
        sizeBytes: toSizeBytes(record.size),
        ...(typeof record.contentType === 'string' && { contentType: record.contentType }),
        raw: record,
    };
}

/**
 * オブジェクトの本文をストリームで開く (`file.createReadStream()` の置き換え)。
 * 返す `body` は `fetch` の `response.body` そのもの。全量をメモリに載せない。
 * 無ければ `GcsRestError` (httpStatus 404)。
 */
export async function openObjectStream(bucket: string, object: string): Promise<GcsObjectStream> {
    const response = await getObject(bucket, object, true, MEDIA_HEADER_TIMEOUT_MS);
    if (response.status === 404) {
        await response.body?.cancel().catch(() => undefined);
        throw new GcsRestError('Cloud Storage にオブジェクトがありません', 404);
    }
    if (!response.body) {
        throw new GcsRestError('Cloud Storage の本文が空の応答でした', response.status);
    }
    const length = Number(response.headers.get('content-length'));
    const contentType = response.headers.get('content-type');
    // 圧縮されて届いた応答は fetch が展開するので、Content-Length (圧縮後) と本文の長さが合わない。そのときは返さない
    const encoding = response.headers.get('content-encoding');
    const lengthUsable = response.headers.has('content-length') && Number.isFinite(length) && length >= 0
        && (!encoding || encoding.toLowerCase() === 'identity');
    return {
        body: response.body,
        ...(lengthUsable && { contentLength: length }),
        ...(contentType && { contentType }),
    };
}

/** オブジェクトの本文を全て読んで Buffer で返す (`file.download()` の置き換え)。大きいファイルには使わないこと */
export async function downloadObject(bucket: string, object: string): Promise<Buffer> {
    const { body, contentLength } = await openObjectStream(bucket, object);
    const chunks: Uint8Array[] = [];
    let total = 0;
    const reader = body.getReader();
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            chunks.push(value);
            total += value.byteLength;
        }
    } catch (error) {
        await reader.cancel().catch(() => undefined);
        throw new GcsRestError('Cloud Storage の本文の読み取り中に通信が切れました', 0, { cause: error });
    }
    // 途中で切れた応答を「短いファイル」として通さない
    if (contentLength !== undefined && total !== contentLength) {
        throw new GcsRestError(
            `Cloud Storage の本文が途中で切れました (受信 ${total} バイト / 期待 ${contentLength} バイト)`, 0);
    }
    return Buffer.concat(chunks, total);
}
