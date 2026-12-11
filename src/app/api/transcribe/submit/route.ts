/**
 * POST /api/transcribe/submit — 非同期文字起こしの**提出**（`gemini-transcribe-1` / Interactions API `background: true`）。
 *
 * Firebase Storage 上の音声をストリームのまま Gemini Files API へ resumable upload（8 MiB チャンク・定数メモリ）し、
 * Interactions API に `background: true`（話者分離なし・単語タイムスタンプあり）で 1 本のジョブを提出して即返す。
 * 完了は `/api/transcribe/status` のポーリングで拾う。推論自体は非同期なので Vercel 300 秒上限に当たらない。
 *
 * 検査順: 本文 → 主体(401) → 所有権(403) → Gemini キー(503) → 音声長(400) → Storage 存在/サイズ(404/413)
 *        → 音声長とサイズの整合(400) → 時間あたり上限(429) → Files API ストリーム転送 → Interactions 提出
 *        → 文書/ジョブ作成 → 200。
 * 🔴 転送後に提出または DB 登録が失敗した場合は、Gemini 側のファイル・Interaction を即座に掃除する。
 */
import { createLogger } from '@/lib/logger';
import {
    TRANSCRIBE_MAX_AUDIO_BYTES,
    TRANSCRIBE_MAX_AUDIO_SEC,
} from '@/lib/transcribeApiContract';
import type {
    TranscribeSubmitRequest,
    TranscribeSubmitResponse,
    TranscribeBatchErrorBody,
} from '@/lib/transcribeBatchContract';
import { resolveRequestSubject } from '@/server/auth';
import { GenerateApiError } from '@/server/errors';
import { getGeminiApiKey } from '@/server/geminiServer';
import { isOwnedBySubject, openMediaReadStream, parseStoragePath, statMedia } from '@/server/mediaSource';
import { clientIpFromHeaders, enforceRateLimit } from '@/server/rateLimit';
import {
    cleanupGeminiResources,
    submitGeminiTranscription,
    uploadMediaStreamToGeminiFiles,
} from '@/server/geminiBatchTranscribe';
import { attachJobToDocument, createProcessingDocument } from '@/server/transcriptionDocument';
import { createTranscriptionJob } from '@/server/transcriptionJob';

export const runtime = 'nodejs';
export const maxDuration = 300;
export const dynamic = 'force-dynamic';

const logger = createLogger('api/transcribe/submit');

/**
 * 申告された音声長（audioSec）の裏取りに使う、暗黙ビットレート（sizeBytes×8÷audioSec）の許容範囲。
 * 下限 8kbps / 上限 20Mbps。Storage 上の実サイズと極端に釣り合わない申告だけを弾く。
 */
const MIN_IMPLIED_BITRATE_BPS = 8_000;
const MAX_IMPLIED_BITRATE_BPS = 20_000_000;

const jsonResponse = (body: unknown, status: number, extraHeaders: Record<string, string> = {}): Response =>
    new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extraHeaders },
    });

const errorResponse = (error: GenerateApiError): Response => {
    const body: TranscribeBatchErrorBody = {
        error: error.code,
        message: error.message,
        ...(error.retryAfterSec !== undefined && { retryAfterSec: error.retryAfterSec }),
    };
    const headers: Record<string, string> = error.retryAfterSec !== undefined
        ? { 'retry-after': String(error.retryAfterSec) }
        : {};
    return jsonResponse(body, error.status, headers);
};

const invalid = (message: string): GenerateApiError => new GenerateApiError('invalid_request', message);

const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

export function validateSubmitBody(raw: unknown): TranscribeSubmitRequest {
    const reload = 'ページを再読み込みして、もう一度お試しください。';
    if (!isRecord(raw)) throw invalid(`リクエストの形式が不正です。${reload}`);
    const { storagePath, fileName, mimeType, audioSec, promptName, title, originalFileType } = raw;
    if (typeof storagePath !== 'string' || !storagePath) throw invalid(`アップロード先の情報がありません。${reload}`);
    if (typeof fileName !== 'string' || !fileName) throw invalid(`ファイル名がありません。${reload}`);
    if (typeof mimeType !== 'string' || !mimeType) throw invalid(`ファイル種別がありません。${reload}`);
    if (typeof audioSec !== 'number' || !Number.isFinite(audioSec) || audioSec <= 0) {
        throw invalid(`音声の長さが取得できませんでした。${reload}`);
    }
    if (typeof promptName !== 'string' || !promptName) throw invalid(`プロンプト名がありません。${reload}`);
    if (typeof originalFileType !== 'string' || !originalFileType) throw invalid(`ファイル種別がありません。${reload}`);
    return {
        storagePath,
        fileName,
        mimeType,
        audioSec,
        promptName,
        originalFileType,
        ...(typeof title === 'string' && title ? { title } : {}),
    };
}

export async function POST(request: Request): Promise<Response> {
    const startedAt = Date.now();
    let apiKey: string | undefined;
    let uploadedFileName: string | undefined;
    let submittedInteractionId: string | undefined;

    try {
        const body = validateSubmitBody(await request.json().catch(() => {
            throw invalid('リクエストの本文を読み取れませんでした。ページを再読み込みしてください。');
        }));

        const subject = await resolveRequestSubject(request.headers);

        const parsed = parseStoragePath(body.storagePath);
        if (!parsed) throw invalid('アップロード先の形式が不正です。ページを再読み込みしてください。');
        if (!isOwnedBySubject(parsed.ownerId, subject)) {
            throw new GenerateApiError('forbidden', 'このファイルを処理する権限がありません。');
        }

        // GEMINI_API_KEY の存在をレート消費・転送より前に確認する（503 not_configured）
        apiKey = getGeminiApiKey();

        // 音声長の上限（240 分・話者分離なしの gemini-transcribe-1 上限 8 時間の内側）
        if (body.audioSec > TRANSCRIBE_MAX_AUDIO_SEC) {
            throw invalid(`音声が長すぎます（上限 ${Math.floor(TRANSCRIBE_MAX_AUDIO_SEC / 60)} 分）。分割してお試しください。`);
        }

        // Storage 上のサイズ確認（500MB まで）
        const media = await statMedia(body.storagePath, TRANSCRIBE_MAX_AUDIO_BYTES);

        // 音声長の申告の裏取り
        const impliedBitrateBps = media.sizeBytes > 0 ? (media.sizeBytes * 8) / body.audioSec : null;
        if (impliedBitrateBps !== null
            && (impliedBitrateBps < MIN_IMPLIED_BITRATE_BPS || impliedBitrateBps > MAX_IMPLIED_BITRATE_BPS)) {
            logger.warn('音声長の申告がファイルサイズと釣り合わない', {
                sizeBytes: media.sizeBytes, audioSec: body.audioSec, impliedBitrateBps: Math.round(impliedBitrateBps),
            });
            throw invalid('音声の長さの情報がファイルと一致しません。ページを再読み込みして、もう一度お試しください。');
        }

        // 🔴 1 ジョブ 1 消費
        const rate = await enforceRateLimit(subject, clientIpFromHeaders(request.headers));

        // Firebase Storage → Gemini Files API へ定数メモリでストリーム転送（resumable upload）
        const stream = openMediaReadStream(body.storagePath);
        const uploaded = await uploadMediaStreamToGeminiFiles({
            stream,
            sizeBytes: media.sizeBytes,
            mimeType: body.mimeType,
            displayName: `vtd:${parsed.name}`,
            apiKey,
            maxBytes: TRANSCRIBE_MAX_AUDIO_BYTES,
        });
        uploadedFileName = uploaded.fileName;

        // Interactions API (background: true) で非同期提出
        const submitted = await submitGeminiTranscription(uploaded.fileUri, uploaded.mimeType, apiKey);
        submittedInteractionId = submitted.interactionId;

        // 文書を先に作り一覧へ即出す → ジョブ状態を残す（タブ非依存）
        const ownerType = subject.kind === 'user' ? 'user' : 'guest';
        const docId = await createProcessingDocument({
            ownerId: parsed.ownerId,
            ownerType,
            fileName: body.fileName,
            promptName: body.promptName,
            originalFileType: body.originalFileType,
            audioStoragePath: body.storagePath,
            ...(body.title ? { title: body.title } : {}),
        });
        const jobId = await createTranscriptionJob({
            ownerId: parsed.ownerId,
            ownerType,
            docId,
            geminiInteractionId: submitted.interactionId,
            geminiFileName: uploaded.fileName,
            audioSec: body.audioSec,
            storagePath: body.storagePath,
            promptName: body.promptName,
        });
        await attachJobToDocument(docId, jobId, parsed.ownerId);

        console.log(JSON.stringify({
            event: 'transcribe.submit',
            jobId, docId, audioSec: body.audioSec, sizeBytes: media.sizeBytes,
            subjectKind: subject.kind, rateCount: rate.count, rateLimit: rate.limit,
            elapsedMs: Date.now() - startedAt,
        }));

        const response: TranscribeSubmitResponse = { jobId, docId };
        return jsonResponse(response, 200);
    } catch (error) {
        // 転送・提出後に途中失敗したとき、Gemini 側のリソースが孤児にならないよう即座に掃除する
        if (apiKey && (uploadedFileName || submittedInteractionId)) {
            await cleanupGeminiResources({
                ...(submittedInteractionId && { interactionId: submittedInteractionId }),
                ...(uploadedFileName && { fileName: uploadedFileName }),
            }, apiKey);
        }
        if (error instanceof GenerateApiError) {
            logger.warn('submit を拒否/失敗', { code: error.code, status: error.status });
            return errorResponse(error);
        }
        logger.error('submit で想定外のエラー', error);
        return errorResponse(new GenerateApiError('upstream_error',
            '文字起こしの登録中にエラーが発生しました。しばらくしてから再試行してください。'));
    }
}

export function GET(): Response {
    return jsonResponse({ error: 'invalid_request', message: 'POST でのみ利用できます。' }, 405, { allow: 'POST' });
}
