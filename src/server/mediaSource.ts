/**
 * storagePath の形式検査・所有権判定・Storage からの取得。
 * 形式は `audio/{ownerId}/{name}` (storage.rules の match と同じ 2 段) で、それ以外は 400。
 */
import { Readable } from 'node:stream';
import { GENERATE_MAX_MEDIA_BYTES, GENERATE_SYNC_MAX_MEDIA_BYTES } from '@/lib/generateApiContract';
import { createLogger } from '@/lib/logger';
import { GUEST_OWNER_ID, type RequestSubject } from './auth';
import { GenerateApiError } from './errors';
import { getStorageBucketName } from './google/config';
import { downloadObject, getObjectMetadata, openObjectStream } from './google/gcsRest';

const logger = createLogger('server/mediaSource');

export interface ParsedStoragePath {
    ownerId: string;
    name: string;
}

/** 1 セグメントとして許す文字: 空・`.`・`..`・区切り (/ \)・制御文字・NUL を拒否 */
const SEGMENT_PATTERN = /^[^\x00-\x1f\x7f/\\]+$/;

const isSafeSegment = (segment: string): boolean =>
    SEGMENT_PATTERN.test(segment) && segment !== '.' && segment !== '..';

/** `audio/{ownerId}/{name}` を分解する。形式外 (段数違い・パストラバーサル・空セグメント) は null */
export function parseStoragePath(storagePath: string): ParsedStoragePath | null {
    if (typeof storagePath !== 'string' || storagePath.length === 0 || storagePath.length > 1024) {
        return null;
    }
    const segments = storagePath.split('/');
    if (segments.length !== 3 || segments[0] !== 'audio') {
        return null;
    }
    const [, ownerId, name] = segments;
    if (!isSafeSegment(ownerId) || !isSafeSegment(name)) {
        return null;
    }
    return { ownerId, name };
}

/** ログイン中は自分の uid のディレクトリだけ、未ログインは GUEST だけ (ログイン中の GUEST 参照も不可) */
export function isOwnedBySubject(ownerId: string, subject: RequestSubject): boolean {
    return subject.kind === 'user'
        ? ownerId === subject.uid
        : ownerId === GUEST_OWNER_ID;
}

export interface MediaObjectInfo {
    storagePath: string;
    sizeBytes: number;
    /** Storage 上の contentType (ブラウザは動画も audio/mpeg で上げるので Gemini へ渡す種別ではない) */
    contentType?: string;
}

export interface FetchedMedia extends MediaObjectInfo {
    bytes: Buffer;
}

const NOT_FOUND_MESSAGE =
    'ファイルが見つかりません。アップロードをやり直して、もう一度変換してください。';

/** 上限の表示用。既存の表記に合わせて 1MB = 1024*1024 バイトで切り捨てる */
const limitMb = (bytes: number): number => Math.floor(bytes / 1024 / 1024);

/**
 * 上限超のときに利用者へ見せる文。**経路ごとに「次に何ができるか」が違う**ので呼び出し側が決める。
 * (同期の文書生成を超えただけなら全文文字起こしは使えるが、バッチ経路の上限を超えたときは使えない)
 */
export type TooLargeMessage = (sizeBytes: number, maxBytes: number) => string;

const defaultTooLargeMessage: TooLargeMessage = (_sizeBytes, maxBytes) =>
    `ファイルが大きすぎます (上限 ${limitMb(maxBytes)}MB)。ビットレートを下げるか、ファイルを分割してから再試行してください。`;

/**
 * 同期の文書生成の上限 (GENERATE_SYNC_MAX_MEDIA_BYTES) を超えたときの文。
 * 🔴 「アップロードできない」と誤読させないこと: このサイズでも **全文文字起こしは動く**
 *    (非同期文字起こしは Firebase Storage からストリーミングで Gemini Files API へ転送し、
 *    サーバのメモリに全量を載せない)。止まるのは文書生成だけ。
 * サイズは切り上げる。切り捨てだと 200MB をわずかに超えたファイルが
 * 「約200MB で、上限 200MB を超えています」と矛盾して読める。
 */
export const syncGenerateTooLargeMessage: TooLargeMessage = (sizeBytes, maxBytes) =>
    `このファイルは 約${Math.ceil(sizeBytes / 1024 / 1024)}MB で、議事録などの文書生成に送れる上限 ${limitMb(maxBytes)}MB を超えています。`
    + '全文文字起こしはこのままご利用いただけます。'
    + '文書生成も必要な場合は、ビットレートを下げるか録音を分割してから、もう一度お試しください。';

/**
 * 存在とサイズだけ確認する (本文は取らない)。無ければ 404、上限超なら 413。
 * 🔴 `maxBytes` と文言を渡せる。**上限は経路ごとに違う**:
 *    - 同期の文書生成 (Gemini): 200MB (GENERATE_SYNC_MAX_MEDIA_BYTES)。本文を丸ごとメモリに載せるため。
 *    - 非同期の全文文字起こし (Gemini Transcribe 1): 500MB (TRANSCRIBE_MAX_AUDIO_BYTES)。
 *      ストリームのチャンク転送（定数メモリ）で Gemini Files API へ送るため 500MB まで安全に扱える。
 *    既定は Storage 側の上限 (GENERATE_MAX_MEDIA_BYTES = 500MB) ＝ storage.rules を超える物は無いという
 *    最後の網でしかない。経路の上限は呼び出し側が明示すること。
 */
export async function statMedia(
    storagePath: string,
    maxBytes: number = GENERATE_MAX_MEDIA_BYTES,
    tooLargeMessage: TooLargeMessage = defaultTooLargeMessage,
): Promise<MediaObjectInfo> {
    const metadata = await getObjectMetadata(getStorageBucketName(), storagePath);
    if (!metadata) {
        logger.warn('Storage にファイルが無い', { storagePath });
        throw new GenerateApiError('media_not_found', NOT_FOUND_MESSAGE);
    }
    const { sizeBytes, contentType } = metadata;
    if (sizeBytes > maxBytes) {
        logger.warn('Storage 上のファイルが上限超', { storagePath, sizeBytes, limit: maxBytes });
        throw new GenerateApiError('media_too_large', tooLargeMessage(sizeBytes, maxBytes));
    }
    return { storagePath, sizeBytes, contentType };
}

/**
 * Storage 上のファイルを読み取りストリームとして開く。
 * 🔴 最大 500MB の音声を Vercel サーバ経由で Gemini Files API へ resumable upload するときに、
 *    全量をメモリに載せず定数メモリ（チャンク単位）で流し切るために使う。
 */
export function openMediaReadStream(storagePath: string): NodeJS.ReadableStream {
    // bucket 名が未設定なら、ストリームを返す前に 503 にする (従来の getAdminBucket() と同じ順序)
    const bucket = getStorageBucketName();
    // Cloud Storage への要求は、読み始めたときに初めて投げる (従来の createReadStream() と同じ)。
    // 読み手が途中でやめたら (例外・早期 return)、finally で応答の本文を捨てて接続を手放す。
    return Readable.from((async function* readMedia(): AsyncGenerator<Buffer> {
        const { body } = await openObjectStream(bucket, storagePath);
        const reader = body.getReader();
        try {
            for (;;) {
                const { done, value } = await reader.read();
                if (done) return;
                // コピーせずに Buffer として渡す (読み手は Buffer ならそのまま使う)
                yield Buffer.from(value.buffer, value.byteOffset, value.byteLength);
            }
        } finally {
            await reader.cancel().catch(() => undefined);
        }
    })());
}

/**
 * 本文を Buffer で取る。ダウンロード後のサイズも再検査する (メタと実体がずれた時の保険)。
 * 🔴 ここは **メディア全体をサーバのメモリに載せる唯一の経路**。既定の上限は Storage 側の 500MB ではなく
 *    同期の文書生成用 (GENERATE_SYNC_MAX_MEDIA_BYTES)。ここに 500MB を持ち込むと OOM になる。
 */
export async function downloadMedia(
    info: MediaObjectInfo,
    maxBytes: number = GENERATE_SYNC_MAX_MEDIA_BYTES,
    tooLargeMessage: TooLargeMessage = syncGenerateTooLargeMessage,
): Promise<FetchedMedia> {
    const bytes = await downloadObject(getStorageBucketName(), info.storagePath);
    if (bytes.length > maxBytes) {
        logger.warn('ダウンロード後のサイズが上限超', {
            storagePath: info.storagePath, sizeBytes: bytes.length, limit: maxBytes,
        });
        throw new GenerateApiError('media_too_large', tooLargeMessage(bytes.length, maxBytes));
    }
    logger.info('Storage からメディアを取得', {
        storagePath: info.storagePath,
        sizeBytes: bytes.length,
        contentType: info.contentType,
    });
    return { ...info, sizeBytes: bytes.length, bytes };
}
