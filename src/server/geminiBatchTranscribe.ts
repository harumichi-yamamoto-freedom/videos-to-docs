/**
 * Google Gemini Transcribe 1 (`gemini-transcribe-1`) 非同期クライアント。
 *
 * 経路:
 *   1. `uploadMediaStreamToGeminiFiles(stream, ...)` — Firebase Storage のストリームを定数メモリ（8 MiB チャンク）で
 *      Gemini Files API の resumable upload へ転送し、`ACTIVE` を確認して `{ fileName, fileUri }` を得る。
 *   2. `submitGeminiTranscription(fileUri, mimeType, apiKey)` — Interactions API (`POST /v1beta/interactions`) に
 *      `background: true`（話者分離なし・単語タイムスタンプあり・`ja-JP`）で非同期ジョブを提出し `interactionId` を得る。
 *   3. `getGeminiInteraction(interactionId, apiKey)` — `GET /v1beta/interactions/{id}` で状態と結果を取得。
 *   4. `parseGeminiInteractionResult(raw, audioSec)` — `steps[]`（`user_input` は除外）から本文・単語時刻・トークン数を抽出。
 *   5. `cleanupGeminiResources({ interactionId, fileName }, apiKey)` — 確定・失敗後に Interaction と Files API ファイルを即削除。
 *
 * 🔴 認証は `GEMINI_API_KEY` 一本（ヘッダ `x-goog-api-key` のみ。URL クエリやログには絶対に出さない）。
 * 🔴 実顧客の音声・本文・署名 URL・アップロードセッション URL をログに残さない（件数・バイト数・秒・status のみ）。
 */
import {
    buildGeminiTranscribeRequest,
    isKnownInteractionStatus,
    normalizeTranscribeMimeType,
    TRANSCRIBE_API_KEY_HEADER,
    TRANSCRIBE_FILES_BASE_URL,
    TRANSCRIBE_FILES_UPLOAD_URL,
    TRANSCRIBE_INTERACTIONS_URL,
    TRANSCRIBE_MAX_AUDIO_BYTES,
    type BuildGeminiTranscribeRequestOptions,
    type GeminiInteractionStatus,
    type RawTranscriptAnnotation,
    type TranscriptAnnotation,
} from '@/lib/transcribeApiContract';
import { createLogger } from '@/lib/logger';
import { GenerateApiError } from './errors';

const logger = createLogger('server/geminiBatchTranscribe');

/**
 * Gemini Files API の resumable upload チャンクサイズ（8 MiB = 32 × 256 KiB）。
 * Google resumable upload は非終端チャンクに 256 KiB の倍数を要求する。
 * 500 MB ファイルでもサーバのピークメモリを ~16 MiB に抑える。
 */
export const RESUMABLE_UPLOAD_CHUNK_BYTES = 8 * 1024 * 1024;

/** 1 チャンク転送の制限時間 */
export const UPLOAD_CHUNK_TIMEOUT_MS = 60_000;
/** ストリーム全体の転送＋ACTIVE 待ちの予算（Vercel maxDuration=300 の内側） */
export const UPLOAD_TOTAL_TIMEOUT_MS = 240_000;
/** Files API の PROCESSING → ACTIVE 待ち */
export const FILE_ACTIVATION_POLL_MS = 2_000;
export const FILE_ACTIVATION_TIMEOUT_MS = 30_000;
/** Interactions API 提出・状態確認・結果取得の制限時間 */
export const INTERACTION_FETCH_TIMEOUT_MS = 30_000;
export const RESULT_FETCH_TIMEOUT_MS = 30_000;
/** クリーンアップ（DELETE）の制限時間 */
export const CLEANUP_TIMEOUT_MS = 10_000;

/** 話者分離なし時の段落分割しきい値（時刻リンクの密度と読みやすさの両立） */
export const PARAGRAPH_PAUSE_GAP_SEC = 2.0;
export const PARAGRAPH_SOFT_MAX_CHARS = 120;
export const PARAGRAPH_SOFT_MAX_SEC = 30;
export const PARAGRAPH_HARD_MAX_CHARS = 300;
export const PARAGRAPH_HARD_MAX_SEC = 60;

const asRecord = (v: unknown): Record<string, unknown> | null =>
    v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;

const num = (v: unknown): number | undefined =>
    typeof v === 'number' && Number.isFinite(v) ? v : undefined;

const str = (v: unknown): string | undefined =>
    typeof v === 'string' ? v : undefined;

/** `interactions/<id>` でも生 `<id>` でも二重接頭辞にならない URL を作る。 */
export function buildInteractionUrl(interactionId: string): string {
    const normalized = interactionId.trim().replace(/^\/+/, '').replace(/^interactions\//, '');
    return `${TRANSCRIBE_INTERACTIONS_URL}/${encodeURIComponent(normalized)}`;
}

/** `files/<id>` 形式を正規化して URL を作る。 */
export function buildGeminiFileUrl(fileName: string): string {
    const normalized = fileName.trim().replace(/^\/+/, '');
    const withPrefix = normalized.startsWith('files/') ? normalized : `files/${normalized}`;
    const idPart = withPrefix.slice('files/'.length);
    return `${TRANSCRIBE_FILES_BASE_URL}/files/${encodeURIComponent(idPart)}`;
}

const isTimeoutError = (error: unknown): boolean => {
    if (!(error instanceof Error)) return false;
    const name = error.name.toLowerCase();
    const msg = error.message.toLowerCase();
    return name === 'timeouterror' || name === 'aborterror'
        || msg.includes('timed out') || msg.includes('timeout') || msg.includes('aborted');
};

function classifyHttpError(status: number, body: unknown, fallbackMessage: string): GenerateApiError {
    const rec = asRecord(body);
    const errObj = asRecord(rec?.error);
    const rawMsg = str(errObj?.message) ?? str(rec?.message) ?? '';
    const statusText = str(errObj?.status) ?? '';
    const combined = `${statusText} ${rawMsg}`;

    if (combined.includes('API_KEY_INVALID') || combined.includes('API key not valid') || combined.includes('API key expired')) {
        return new GenerateApiError('not_configured',
            'サーバの設定が完了していません (Gemini API キーが無効)。管理者に連絡してください。');
    }
    if (status === 429 || combined.includes('RESOURCE_EXHAUSTED') || combined.toLowerCase().includes('quota')) {
        return new GenerateApiError('upstream_error',
            'Gemini API の利用枠が一時的に上限に達しています。数分待ってから再試行してください。');
    }
    if (status === 404 || combined.includes('NOT_FOUND')) {
        return new GenerateApiError('upstream_error',
            `${fallbackMessage} (${status})。対象のリソースが見つかりませんでした。`);
    }
    if (status === 408 || status === 504 || combined.includes('DEADLINE_EXCEEDED')) {
        return new GenerateApiError('upstream_timeout',
            '文字起こしサービスの応答が時間内に終わりませんでした。しばらくしてから再試行してください。');
    }
    return new GenerateApiError('upstream_error', `${fallbackMessage} (${status})。`);
}

async function parseJsonSafe(res: Response): Promise<unknown> {
    const text = await res.text();
    if (!text) return null;
    try {
        return JSON.parse(text);
    } catch {
        return { raw: text.slice(0, 400) };
    }
}

export interface UploadedGeminiFile {
    /** `files/<id>` */
    fileName: string;
    /** `https://generativelanguage.googleapis.com/v1beta/files/<id>` */
    fileUri: string;
    mimeType: string;
}

export interface StreamUploadInput {
    stream: NodeJS.ReadableStream;
    sizeBytes: number;
    mimeType: string;
    displayName: string;
    apiKey: string;
    maxBytes?: number;
    chunkBytes?: number;
    chunkTimeoutMs?: number;
    totalTimeoutMs?: number;
    activationTimeoutMs?: number;
    activationPollMs?: number;
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number): Promise<void> =>
    new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 蓄積中の Buffer 配列から先頭 `count` バイトを 1 つの Buffer に切り出し、残りを戻す。
 * コピーは切り出すチャンク分（最大 8 MiB）だけに抑える。
 */
function takeFromQueue(queue: Buffer[], count: number): Buffer {
    const out = Buffer.allocUnsafe(count);
    let copied = 0;
    while (copied < count && queue.length > 0) {
        const head = queue[0];
        const needed = count - copied;
        if (head.length <= needed) {
            head.copy(out, copied);
            copied += head.length;
            queue.shift();
        } else {
            head.copy(out, copied, 0, needed);
            queue[0] = head.subarray(needed);
            copied += needed;
        }
    }
    return out;
}

/**
 * Firebase Storage 等の読み取りストリームを、定数メモリ（8 MiB チャンク）で
 * Gemini Files API の resumable upload へ流し込み、`ACTIVE` 状態を確認して返す。
 */
export async function uploadMediaStreamToGeminiFiles(input: StreamUploadInput): Promise<UploadedGeminiFile> {
    const {
        stream,
        sizeBytes,
        displayName,
        apiKey,
        maxBytes = TRANSCRIBE_MAX_AUDIO_BYTES,
        chunkBytes = RESUMABLE_UPLOAD_CHUNK_BYTES,
        chunkTimeoutMs = UPLOAD_CHUNK_TIMEOUT_MS,
        totalTimeoutMs = UPLOAD_TOTAL_TIMEOUT_MS,
        activationTimeoutMs = FILE_ACTIVATION_TIMEOUT_MS,
        activationPollMs = FILE_ACTIVATION_POLL_MS,
        now = Date.now,
        sleep = defaultSleep,
    } = input;

    const mimeType = normalizeTranscribeMimeType(input.mimeType);
    if (!Number.isFinite(sizeBytes) || sizeBytes <= 0) {
        throw new GenerateApiError('invalid_request', '音声ファイルが空です。ファイルを確認してからもう一度お試しください。');
    }
    if (sizeBytes > maxBytes) {
        throw new GenerateApiError('media_too_large',
            `ファイルが大きすぎます（上限 ${Math.floor(maxBytes / 1024 / 1024)}MB）。`);
    }

    const deadline = now() + totalTimeoutMs;
    const remainingMs = (): number => {
        const left = deadline - now();
        if (left <= 0) {
            throw new GenerateApiError('upstream_timeout',
                '音声の転送が時間内に終わりませんでした。しばらくしてから再試行してください。');
        }
        return left;
    };

    // 1. Resumable upload セッションを開始
    let uploadUrl: string;
    try {
        const startRes = await fetch(TRANSCRIBE_FILES_UPLOAD_URL, {
            method: 'POST',
            headers: {
                [TRANSCRIBE_API_KEY_HEADER]: apiKey,
                'X-Goog-Upload-Protocol': 'resumable',
                'X-Goog-Upload-Command': 'start',
                'X-Goog-Upload-Header-Content-Length': String(sizeBytes),
                'X-Goog-Upload-Header-Content-Type': mimeType,
                'Content-Type': 'application/json',
            },
            body: JSON.stringify({ file: { display_name: displayName } }),
            signal: AbortSignal.timeout(Math.min(chunkTimeoutMs, remainingMs())),
        });
        if (!startRes.ok) {
            const errJson = await parseJsonSafe(startRes);
            logger.warn('Files API resumable 開始に失敗', { status: startRes.status, sizeBytes });
            throw classifyHttpError(startRes.status, errJson, '音声ファイルの転送準備に失敗しました');
        }
        const headerUrl = startRes.headers.get('x-goog-upload-url');
        if (!headerUrl) {
            throw new GenerateApiError('upstream_error', '音声ファイルの転送先 URL を取得できませんでした。');
        }
        uploadUrl = headerUrl;
    } catch (error) {
        if (error instanceof GenerateApiError) throw error;
        if (isTimeoutError(error)) {
            throw new GenerateApiError('upstream_timeout',
                '音声の転送準備が時間内に終わりませんでした。しばらくしてから再試行してください。', { cause: error });
        }
        throw new GenerateApiError('upstream_error',
            '音声ファイルの転送準備でエラーが発生しました。しばらくしてから再試行してください。', { cause: error });
    }

    // 2. ストリームからチャンク単位で流し込む（ピークメモリ ≈ 2 × chunkBytes）
    const sendChunk = async (chunk: Buffer, offset: number, finalize: boolean): Promise<Response> => {
        const timeout = Math.min(chunkTimeoutMs, remainingMs());
        try {
            const res = await fetch(uploadUrl, {
                method: 'POST',
                headers: {
                    'Content-Length': String(chunk.length),
                    'X-Goog-Upload-Offset': String(offset),
                    'X-Goog-Upload-Command': finalize ? 'upload, finalize' : 'upload',
                },
                body: new Uint8Array(chunk.buffer as ArrayBuffer, chunk.byteOffset, chunk.byteLength),
                signal: AbortSignal.timeout(timeout),
            });
            if (!res.ok) {
                const errJson = await parseJsonSafe(res);
                logger.warn('Files API チャンク転送に失敗', { status: res.status, offset, chunkLength: chunk.length, finalize });
                throw classifyHttpError(res.status, errJson, '音声ファイルの転送に失敗しました');
            }
            return res;
        } catch (error) {
            if (error instanceof GenerateApiError) throw error;
            if (isTimeoutError(error)) {
                throw new GenerateApiError('upstream_timeout',
                    '音声の転送が時間内に終わりませんでした。しばらくしてから再試行してください。', { cause: error });
            }
            throw new GenerateApiError('upstream_error',
                '音声ファイルの転送中にエラーが発生しました。しばらくしてから再試行してください。', { cause: error });
        }
    };

    const queue: Buffer[] = [];
    let bufferedBytes = 0;
    let offset = 0;
    let totalReadBytes = 0;

    try {
        for await (const rawPiece of stream) {
            const piece = Buffer.isBuffer(rawPiece)
                ? rawPiece
                : typeof rawPiece === 'string'
                    ? Buffer.from(rawPiece)
                    : Buffer.from(rawPiece as Uint8Array);
            if (piece.length === 0) continue;

            totalReadBytes += piece.length;
            if (totalReadBytes > maxBytes) {
                throw new GenerateApiError('media_too_large',
                    `ファイルが大きすぎます（上限 ${Math.floor(maxBytes / 1024 / 1024)}MB）。`);
            }
            queue.push(piece);
            bufferedBytes += piece.length;

            // 厳密に `>` とすることで、最終チャンクに最低 1 バイトを残して必ず finalize できる
            while (bufferedBytes > chunkBytes) {
                const chunk = takeFromQueue(queue, chunkBytes);
                bufferedBytes -= chunk.length;
                await sendChunk(chunk, offset, false);
                offset += chunk.length;
            }
        }
    } catch (error) {
        if (error instanceof GenerateApiError) throw error;
        throw new GenerateApiError('upstream_error',
            '音声データの読み取り中にエラーが発生しました。しばらくしてから再試行してください。', { cause: error });
    }

    if (totalReadBytes === 0 || bufferedBytes === 0) {
        throw new GenerateApiError('invalid_request', '音声ファイルが空です。ファイルを確認してからもう一度お試しください。');
    }

    const finalChunk = queue.length === 1 ? queue[0] : Buffer.concat(queue, bufferedBytes);
    const finalRes = await sendChunk(finalChunk, offset, true);
    const finalJson = await parseJsonSafe(finalRes);
    const fileRec = asRecord(asRecord(finalJson)?.file) ?? asRecord(finalJson);

    let fileName = str(fileRec?.name);
    let fileUri = str(fileRec?.uri);
    let fileMimeType = str(fileRec?.mimeType) ?? mimeType;
    let state = str(fileRec?.state);

    if (!fileName || !fileUri) {
        throw new GenerateApiError('upstream_error', '音声ファイルの転送結果を取得できませんでした。');
    }

    // 3. PROCESSING のままなら ACTIVE になるまで短時間待つ
    if (state === 'PROCESSING') {
        const activationDeadline = Math.min(deadline, now() + activationTimeoutMs);
        while (state === 'PROCESSING') {
            if (now() >= activationDeadline) {
                await deleteGeminiFile(fileName, apiKey);
                throw new GenerateApiError('upstream_timeout',
                    '音声ファイルの準備が時間内に終わりませんでした。しばらくしてから再試行してください。');
            }
            await sleep(activationPollMs);
            const pollRes = await fetch(buildGeminiFileUrl(fileName), {
                method: 'GET',
                headers: { [TRANSCRIBE_API_KEY_HEADER]: apiKey },
                signal: AbortSignal.timeout(Math.min(INTERACTION_FETCH_TIMEOUT_MS, remainingMs())),
            });
            if (!pollRes.ok) {
                const errJson = await parseJsonSafe(pollRes);
                await deleteGeminiFile(fileName, apiKey);
                throw classifyHttpError(pollRes.status, errJson, '音声ファイルの準備状態を確認できませんでした');
            }
            const pollJson = asRecord(await parseJsonSafe(pollRes));
            state = str(pollJson?.state);
            fileUri = str(pollJson?.uri) ?? fileUri;
            fileName = str(pollJson?.name) ?? fileName;
            fileMimeType = str(pollJson?.mimeType) ?? fileMimeType;
        }
    }

    if (state === 'FAILED') {
        await deleteGeminiFile(fileName, apiKey);
        throw new GenerateApiError('upstream_error',
            '音声ファイルの処理に失敗しました。対応形式のファイルか確認してください。');
    }

    logger.info('Gemini Files API へストリーム転送を完了', {
        fileName, totalBytes: totalReadBytes, state: state ?? 'ACTIVE',
    });

    return { fileName, fileUri, mimeType: fileMimeType };
}

export interface SubmitGeminiTranscriptionResult {
    interactionId: string;
    status: GeminiInteractionStatus;
}

/**
 * `gemini-transcribe-1` を Interactions API の `background: true` で非同期提出する。
 * 即座に `interactionId` が返るため Vercel の 300 秒上限に当たらない。
 */
export async function submitGeminiTranscription(
    fileUri: string,
    mimeType: string,
    apiKey: string,
    options: BuildGeminiTranscribeRequestOptions = {},
): Promise<SubmitGeminiTranscriptionResult> {
    const body = buildGeminiTranscribeRequest(fileUri, mimeType, options);
    let res: Response;
    try {
        res = await fetch(TRANSCRIBE_INTERACTIONS_URL, {
            method: 'POST',
            headers: {
                [TRANSCRIBE_API_KEY_HEADER]: apiKey,
                'content-type': 'application/json',
            },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(INTERACTION_FETCH_TIMEOUT_MS),
        });
    } catch (error) {
        if (isTimeoutError(error)) {
            throw new GenerateApiError('upstream_timeout',
                '文字起こしジョブの登録が時間内に終わりませんでした。しばらくしてから再試行してください。', { cause: error });
        }
        throw new GenerateApiError('upstream_error',
            '文字起こしサービスに接続できませんでした。しばらくしてから再試行してください。', { cause: error });
    }

    const json = await parseJsonSafe(res);
    if (!res.ok) {
        logger.warn('Interactions API の提出に失敗', { status: res.status });
        throw classifyHttpError(res.status, json, '文字起こしジョブの登録に失敗しました');
    }

    const rec = asRecord(json);
    const interactionId = str(rec?.id);
    if (!interactionId) {
        throw new GenerateApiError('upstream_error', '文字起こしジョブの識別子を取得できませんでした。');
    }
    const rawStatus = str(rec?.status);
    const status: GeminiInteractionStatus = isKnownInteractionStatus(rawStatus) ? rawStatus : 'in_progress';
    return { interactionId, status };
}

export interface GeminiInteractionSnapshot {
    status: string;
    /** 失敗・異常終了時の利用者向け日本語メッセージ */
    errorMessage?: string;
    /** 上流のエラーコード一覧（ログ用） */
    errorCodes: string[];
    /** 生の Interaction JSON（`completed` 時の解析に使用） */
    raw: Record<string, unknown>;
}

function summarizeInteractionErrors(raw: Record<string, unknown>): { message?: string; codes: string[] } {
    const rawErrors = Array.isArray(raw.errors) ? raw.errors : [];
    const codes: string[] = [];
    const messages: string[] = [];

    for (const item of rawErrors) {
        const rec = asRecord(item);
        const code = str(rec?.code);
        const msg = str(rec?.message);
        if (code) codes.push(code);
        if (msg) messages.push(msg);
    }

    const singleError = asRecord(raw.error);
    if (singleError) {
        const code = str(singleError.code) ?? str(singleError.status);
        const msg = str(singleError.message);
        if (code) codes.push(code);
        if (msg) messages.push(msg);
    }

    const joined = `${codes.join(' ')} ${messages.join(' ')}`.toUpperCase();
    if (joined.includes('RESOURCE_EXHAUSTED') || joined.includes('RATE_LIMIT') || joined.includes('QUOTA') || joined.includes('TOO_MANY_REQUESTS')) {
        return { codes, message: 'Gemini API の利用枠が一時的に上限に達しました。数分待ってから再試行してください。' };
    }
    if (joined.includes('DEADLINE_EXCEEDED') || joined.includes('TIMEOUT')) {
        return { codes, message: '文字起こし処理が時間内に完了しませんでした。時間をおいて再試行してください。' };
    }
    if (joined.includes('UNAVAILABLE') || joined.includes('INTERNAL')) {
        return { codes, message: '文字起こしサービスで一時的なエラーが発生しました。時間をおいて再試行してください。' };
    }
    if (joined.includes('INVALID_ARGUMENT')) {
        return { codes, message: '音声データの形式または内容が対応外のため処理できませんでした。' };
    }
    if (codes.length > 0) {
        return { codes, message: 'Gemini 側で文字起こし処理に失敗しました。時間をおいて再試行してください。' };
    }
    return { codes };
}

/**
 * Interactions API の現在状態（と完了時は本文・注釈）を取得する。
 */
export async function getGeminiInteraction(
    interactionId: string,
    apiKey: string,
): Promise<GeminiInteractionSnapshot> {
    let res: Response;
    try {
        res = await fetch(buildInteractionUrl(interactionId), {
            method: 'GET',
            headers: { [TRANSCRIBE_API_KEY_HEADER]: apiKey },
            signal: AbortSignal.timeout(RESULT_FETCH_TIMEOUT_MS),
        });
    } catch (error) {
        if (isTimeoutError(error)) {
            throw new GenerateApiError('upstream_timeout',
                '文字起こしの状態確認が時間内に終わりませんでした。しばらくしてから再試行してください。', { cause: error });
        }
        throw new GenerateApiError('upstream_error',
            '文字起こしサービスに接続できませんでした。しばらくしてから再試行してください。', { cause: error });
    }

    const json = await parseJsonSafe(res);
    if (!res.ok) {
        logger.warn('Interactions API の状態確認に失敗', { status: res.status });
        throw classifyHttpError(res.status, json, '文字起こしジョブの状態を取得できませんでした');
    }

    const raw = asRecord(json) ?? {};
    const status = str(raw.status) ?? 'unknown';
    const { codes, message } = summarizeInteractionErrors(raw);

    return {
        status,
        errorCodes: codes,
        ...(message !== undefined && { errorMessage: message }),
        raw,
    };
}

/** Interaction レコードを即座に削除する（Paid Tier の 55 日保持を待たずに掃除）。失敗は無視。 */
export async function deleteGeminiInteraction(interactionId: string, apiKey: string): Promise<void> {
    if (!interactionId.trim()) return;
    try {
        const res = await fetch(buildInteractionUrl(interactionId), {
            method: 'DELETE',
            headers: { [TRANSCRIBE_API_KEY_HEADER]: apiKey },
            signal: AbortSignal.timeout(CLEANUP_TIMEOUT_MS),
        });
        if (!res.ok && res.status !== 404) {
            logger.warn('Interaction の削除に失敗（保持期限の自動削除に任せる）', { status: res.status });
        }
    } catch (error) {
        logger.warn('Interaction の削除に失敗（保持期限の自動削除に任せる）', {
            reason: error instanceof Error ? error.message : String(error),
        });
    }
}

/** Files API の音声ファイルを即座に削除する（48 時間自動削除を待たずに掃除）。失敗は無視。 */
export async function deleteGeminiFile(fileName: string, apiKey: string): Promise<void> {
    if (!fileName.trim()) return;
    try {
        const res = await fetch(buildGeminiFileUrl(fileName), {
            method: 'DELETE',
            headers: { [TRANSCRIBE_API_KEY_HEADER]: apiKey },
            signal: AbortSignal.timeout(CLEANUP_TIMEOUT_MS),
        });
        if (!res.ok && res.status !== 404) {
            logger.warn('Files API ファイルの削除に失敗（48 時間自動削除に任せる）', { status: res.status });
        }
    } catch (error) {
        logger.warn('Files API ファイルの削除に失敗（48 時間自動削除に任せる）', {
            reason: error instanceof Error ? error.message : String(error),
        });
    }
}

/** 完了・失敗後に Gemini 側の Interaction とアップロード済み音声ファイルを漏れなく掃除する。 */
export async function cleanupGeminiResources(
    resources: { interactionId?: string; fileName?: string },
    apiKey: string,
): Promise<void> {
    const tasks: Promise<void>[] = [];
    if (resources.interactionId) tasks.push(deleteGeminiInteraction(resources.interactionId, apiKey));
    if (resources.fileName) tasks.push(deleteGeminiFile(resources.fileName, apiKey));
    await Promise.allSettled(tasks);
}

// ---------------------------------------------------------------------------
// 応答解析（Interactions API JSON → 品質ゲート入力・段落化注釈）
// ---------------------------------------------------------------------------

/** `"3.900s"` や数値を有限非負の秒へ変換。読めなければ undefined（0 埋めしない）。 */
export function parseOffsetSeconds(raw: unknown): number | undefined {
    if (typeof raw === 'number') {
        return Number.isFinite(raw) && raw >= 0 ? raw : undefined;
    }
    if (typeof raw !== 'string') return undefined;
    const match = /^\s*(\d+(?:\.\d+)?)s?\s*$/i.exec(raw);
    if (!match) return undefined;
    const value = Number(match[1]);
    return Number.isFinite(value) && value >= 0 ? value : undefined;
}

/**
 * `usage` からテキスト出力トークン数を抽出する。
 * `gemini-transcribe-1` の実物応答では `usage.total_output_tokens` が直接入る（実測確認済み）。
 * もし 0 / 欠落のときは旧スキーマの `model_invocation_token_counts[].candidates_tokens_details[]`
 * （`modality === 'text'`）へフォールバックする。取れなければ undefined（0 に丸めない）。
 */
export function extractOutputTokens(raw: Record<string, unknown>): number | undefined {
    const usage = asRecord(raw.usage);
    if (!usage) return undefined;

    const totalOutput = num(usage.total_output_tokens);
    if (totalOutput !== undefined && totalOutput > 0) return totalOutput;

    const invocations = Array.isArray(usage.model_invocation_token_counts)
        ? usage.model_invocation_token_counts
        : [];
    let detailedTotal = 0;
    let foundDetailed = false;
    for (const inv of invocations) {
        const invRec = asRecord(inv);
        const details = Array.isArray(invRec?.candidates_tokens_details)
            ? invRec.candidates_tokens_details
            : [];
        for (const detail of details) {
            const d = asRecord(detail);
            const modality = str(d?.modality)?.toLowerCase();
            const count = num(d?.tokenCount) ?? num(d?.token_count);
            if (modality === 'text' && count !== undefined && count > 0) {
                detailedTotal += count;
                foundDetailed = true;
            }
        }
    }
    if (foundDetailed && detailedTotal > 0) return detailedTotal;

    return undefined;
}

export interface ParsedGeminiTranscription {
    /** API が返した `status` (`completed` / `incomplete` 等) */
    status: string;
    /** `steps[]` のモデル出力テキストを連結した全文 */
    text: string;
    /** 時刻が読めた単語注釈（`speaker` は常に null） */
    wordAnnotations: TranscriptAnnotation[];
    /**
     * 全 `wordAnnotations` が `content.text` の UTF-8 バイトスライス由来か。
     * true のときは元テキストの空白・句読点がすでに正確に保持されているため、
     * 段落結合時に英数字境界へ余分な空白を挟まない（1 文字単位の日本語＋ASCII 混在で `"A P I"` を防ぐ）。
     */
    exactSpacing: boolean;
    /** 時刻が読めず落とした注釈の数 */
    droppedWords: number;
    /** 時刻が読めず落とした注釈 */
    droppedAnnotations: TranscriptAnnotation[];
    /** 音声長（秒）。呼び出し側指定（ジョブの audioSec）があればそれを優先、無ければ最終注釈の endSec */
    audioSec: number;
    /** 出力トークン数（取得できたときだけ） */
    outputTokens?: number;
    /** 暗黙キャッシュトークン数（観測用） */
    cachedTokens?: number;
}

interface IndexedRawWord {
    raw: RawTranscriptAnnotation;
    startIndex?: number;
    endIndex?: number;
}

/**
 * `content.text` の UTF-8 バイトオフセット (`start_index` / `end_index`) が有効で単調な場合、
 * 語（日本語では 1 文字単位）の間にある句読点・空白（`、` `。` 半角スペース等）を直前の語へ補完して失わないようにする。
 */
function attachPunctuationFromContentText(
    contentText: string,
    rawWords: readonly RawTranscriptAnnotation[],
): { texts: string[]; exactSpacing: boolean } {
    if (!contentText || rawWords.length === 0) {
        return { texts: rawWords.map((w) => str(w.text) ?? ''), exactSpacing: false };
    }
    const utf8 = Buffer.from(contentText, 'utf8');
    const indexed: IndexedRawWord[] = rawWords.map((raw) => ({
        raw,
        startIndex: num(raw.start_index),
        endIndex: num(raw.end_index),
    }));

    // 全要素に妥当な単調非減少のバイト範囲が揃っているときだけスライスを使う
    let prevEnd = 0;
    for (const item of indexed) {
        if (
            item.startIndex === undefined
            || item.endIndex === undefined
            || !Number.isInteger(item.startIndex)
            || !Number.isInteger(item.endIndex)
            || item.startIndex < prevEnd
            || item.endIndex < item.startIndex
            || item.endIndex > utf8.length
        ) {
            return { texts: rawWords.map((w) => str(w.text) ?? ''), exactSpacing: false };
        }
        prevEnd = item.endIndex;
    }

    const texts = indexed.map((item, i) => {
        const start = i === 0 ? 0 : (item.startIndex as number);
        const end = i === indexed.length - 1
            ? utf8.length
            : (indexed[i + 1].startIndex as number);
        return utf8.subarray(start, end).toString('utf8');
    });
    return { texts, exactSpacing: true };
}

/**
 * Interactions API の応答 JSON を解析し、モデル出力テキスト・単語タイムスタンプ注釈・使用トークンを取り出す。
 * 🔴 `interactions.get` の `steps[]` には `user_input` ステップも含まれるため、明示的に除外する。
 */
export function parseGeminiInteractionResult(
    rawInput: unknown,
    fallbackAudioSec = 0,
): ParsedGeminiTranscription {
    const raw = asRecord(rawInput) ?? {};
    const status = str(raw.status) ?? 'unknown';

    const textBlocks: string[] = [];
    const wordAnnotations: TranscriptAnnotation[] = [];
    const droppedAnnotations: TranscriptAnnotation[] = [];
    let droppedWords = 0;
    let exactSpacing = true;
    let sawWordItems = false;

    const extractContentItems = (contentList: unknown[]): void => {
        for (const item of contentList) {
            const contentRec = asRecord(item);
            if (!contentRec) continue;
            const contentType = str(contentRec.type);
            if (contentType && contentType !== 'text') continue;

            const contentText = str(contentRec.text) ?? '';
            if (contentText) textBlocks.push(contentText);

            const rawAnnotations = Array.isArray(contentRec.annotations) ? contentRec.annotations : [];
            const wordItems: RawTranscriptAnnotation[] = [];
            for (const entry of rawAnnotations) {
                const ann = asRecord(entry) as RawTranscriptAnnotation | null;
                if (!ann) continue;
                const annType = str(ann.type);
                if (annType && annType !== 'word_info') continue;
                if (!annType && ann.start_offset === undefined && ann.end_offset === undefined && ann.text === undefined) {
                    continue;
                }
                wordItems.push(ann);
            }

            if (wordItems.length > 0) sawWordItems = true;
            const sliced = attachPunctuationFromContentText(contentText, wordItems);
            if (wordItems.length > 0 && !sliced.exactSpacing) exactSpacing = false;
            const textsWithPunct = sliced.texts;

            for (let i = 0; i < wordItems.length; i += 1) {
                const ann = wordItems[i];
                const text = textsWithPunct[i] ?? str(ann.text) ?? '';
                const startSec = parseOffsetSeconds(ann.start_offset);
                const endSec = parseOffsetSeconds(ann.end_offset);
                const base: TranscriptAnnotation = {
                    text,
                    speaker: null,
                    type: 'word_info',
                    ...(num(ann.start_index) !== undefined && { startIndex: num(ann.start_index) }),
                    ...(num(ann.end_index) !== undefined && { endIndex: num(ann.end_index) }),
                };

                if (startSec === undefined || endSec === undefined || endSec < startSec) {
                    droppedWords += 1;
                    droppedAnnotations.push(base);
                    continue;
                }

                wordAnnotations.push({
                    ...base,
                    startSec,
                    endSec,
                });
            }
        }
    };

    const steps = Array.isArray(raw.steps) ? raw.steps : [];
    for (const step of steps) {
        const stepRec = asRecord(step);
        if (!stepRec) continue;
        const stepType = str(stepRec.type);
        if (stepType === 'user_input') continue;
        if (stepType && stepType !== 'model_output') continue;
        if (Array.isArray(stepRec.content)) {
            extractContentItems(stepRec.content);
        }
    }

    // `steps` が空で `outputs` だけがある応答形にもフォールバック対応
    if (textBlocks.length === 0 && wordAnnotations.length === 0 && Array.isArray(raw.outputs)) {
        extractContentItems(raw.outputs);
    }

    const maxWordEndSec = wordAnnotations.reduce((max, a) => Math.max(max, a.endSec ?? 0), 0);
    const audioSec = Number.isFinite(fallbackAudioSec) && fallbackAudioSec > 0
        ? fallbackAudioSec
        : maxWordEndSec;

    const text = textBlocks.join('\n') || wordAnnotations.map((a) => a.text ?? '').join('');
    const outputTokens = extractOutputTokens(raw);
    const usage = asRecord(raw.usage);
    const cachedTokens = num(usage?.total_cached_tokens);

    return {
        status,
        text,
        wordAnnotations,
        exactSpacing: sawWordItems && exactSpacing,
        droppedWords,
        droppedAnnotations,
        audioSec,
        ...(outputTokens !== undefined && { outputTokens }),
        ...(cachedTokens !== undefined && { cachedTokens }),
    };
}

// ---------------------------------------------------------------------------
// 単語注釈 → 読みやすい段落注釈（話者分離なし時の時刻リンク生成）
// ---------------------------------------------------------------------------

const ASCII_WORD_EDGE = /[0-9A-Za-z]/;
const SENTENCE_END_PATTERN = /[。！？!?]\s*$/;
const CLAUSE_BREAK_PATTERN = /[、,]\s*$/;

const joinWordText = (left: string, right: string, exactSpacing: boolean): string => {
    if (!left) return right;
    if (!right) return left;
    if (exactSpacing) return left + right;
    if (/\s$/.test(left) || /^\s/.test(right)) return left + right;
    const needsSpace = ASCII_WORD_EDGE.test(left.slice(-1)) && ASCII_WORD_EDGE.test(right.slice(0, 1));
    return needsSpace ? `${left} ${right}` : left + right;
};

export interface ParagraphGroupingOptions {
    pauseGapSec?: number;
    softMaxChars?: number;
    softMaxSec?: number;
    hardMaxChars?: number;
    hardMaxSec?: number;
    /** true のとき `content.text` 由来の正確な空白が既にあるため、英数字境界へ余分な空白を足さない */
    exactSpacing?: boolean;
}

/**
 * 話者分離 OFF の単語タイムスタンプ列を、読みやすい段落単位の注釈へ束ねる。
 *
 * 🔴 話者ラベルが無い状態で全語を 1 段落に畳むと、2 時間の商談が `[00:00](#t=0)` 1 行の壁になり、
 *    時刻リンクからのシーク再生も可読性も死ぬ。無音間隔（既定 2.0 秒）・文末句点＋長さ/時間・
 *    ハード上限（60 秒 / 300 文字）で自然に区切り、各段落に開始時刻リンクを付ける。
 */
export function groupWordAnnotationsIntoParagraphs(
    words: readonly TranscriptAnnotation[],
    options: ParagraphGroupingOptions = {},
): TranscriptAnnotation[] {
    const pauseGapSec = options.pauseGapSec ?? PARAGRAPH_PAUSE_GAP_SEC;
    const softMaxChars = options.softMaxChars ?? PARAGRAPH_SOFT_MAX_CHARS;
    const softMaxSec = options.softMaxSec ?? PARAGRAPH_SOFT_MAX_SEC;
    const hardMaxChars = options.hardMaxChars ?? PARAGRAPH_HARD_MAX_CHARS;
    const hardMaxSec = options.hardMaxSec ?? PARAGRAPH_HARD_MAX_SEC;
    const exactSpacing = options.exactSpacing ?? false;

    const paragraphs: TranscriptAnnotation[] = [];
    let currentText = '';
    let currentStartSec: number | undefined;
    let currentEndSec: number | undefined;
    let leadingTimelessText = '';

    const flush = (): void => {
        const trimmed = currentText.trim();
        if (trimmed && currentStartSec !== undefined && currentEndSec !== undefined) {
            paragraphs.push({
                text: trimmed,
                startSec: currentStartSec,
                endSec: Math.max(currentStartSec, currentEndSec),
                speaker: null,
                phraseIndex: paragraphs.length,
            });
        }
        currentText = '';
        currentStartSec = undefined;
        currentEndSec = undefined;
    };

    for (const word of words) {
        const wordText = word.text ?? '';
        if (!wordText.trim()) continue;
        const startSec = word.startSec;
        const endSec = word.endSec ?? startSec;

        // 範囲外で時刻だけ隔離された語は、時刻リンクを作らず本文だけ現在段落へ残す
        if (startSec === undefined || endSec === undefined) {
            if (currentStartSec !== undefined) {
                currentText = joinWordText(currentText, wordText, exactSpacing);
            } else {
                leadingTimelessText = leadingTimelessText
                    ? joinWordText(leadingTimelessText, wordText, exactSpacing)
                    : wordText.trimStart();
            }
            continue;
        }

        if (currentStartSec !== undefined && currentEndSec !== undefined) {
            const gapSec = startSec - currentEndSec;
            const durationSec = startSec - currentStartSec;
            const charCount = currentText.trim().length;
            const endsSentence = SENTENCE_END_PATTERN.test(currentText);
            const endsClause = CLAUSE_BREAK_PATTERN.test(currentText);

            const breakByPause = gapSec >= pauseGapSec;
            const breakAtSentence = endsSentence && (charCount >= softMaxChars || durationSec >= softMaxSec);
            const breakAtClause = endsClause && (charCount >= hardMaxChars * 0.8 || durationSec >= hardMaxSec * 0.8);
            const breakByHardCap = charCount >= hardMaxChars || durationSec >= hardMaxSec;

            if (breakByPause || breakAtSentence || breakAtClause || breakByHardCap) {
                flush();
            }
        }

        if (currentStartSec === undefined) {
            currentStartSec = startSec;
            currentEndSec = endSec;
            currentText = leadingTimelessText
                ? joinWordText(leadingTimelessText, wordText.trimStart(), exactSpacing)
                : wordText.trimStart();
            leadingTimelessText = '';
        } else {
            currentText = joinWordText(currentText, wordText, exactSpacing);
            currentEndSec = Math.max(currentEndSec ?? endSec, endSec);
        }
    }
    flush();

    return paragraphs;
}
