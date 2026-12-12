/**
 * POST /api/transcribe/status — 非同期文字起こしの**状態確認・品質検査・確定**（`gemini-transcribe-1`）。
 *
 * クライアントが定期的に叩く。Interactions API が完了していれば、この短命関数が**その場で確定処理**する
 * （結果解析 → 品質ゲート G1〜G5・G8 検査 → 範囲外時刻の隔離 → 段落化＆Markdown 化 → 文書とジョブを原子的に更新
 *   → Gemini の Interaction と Files API ファイルを削除）。
 * 🔴 `status: "completed"` でも反復崩壊・空出力・時刻欠落が起き得る（2026-09 教訓）。
 *    品質ゲートを通らない結果は決して completed にしない。
 *
 * 連打への最小限の防御（監査 M-10）: 主体ごとの流量の上限（429 + Retry-After）と、直近に Gemini を
 * 確認したばかりの実行中ジョブは保存済みの観測を返す仕組み。どちらも server/statusThrottle.ts。
 */
import { createLogger } from '@/lib/logger';
import {
    isKnownInteractionStatus,
    isTerminalInteractionStatus,
    TRANSCRIBE_OUTPUT_TOKEN_LIMIT,
    type GeminiInteractionStatus,
    type TranscriptAnnotation,
} from '@/lib/transcribeApiContract';
import type {
    TranscribeStatusRequest,
    TranscribeStatusResponse,
    TranscribeBatchErrorBody,
    TranscribeProgressStage,
} from '@/lib/transcribeBatchContract';
import {
    evaluateChunkQuality,
    MAX_COVERAGE_RATIO,
    type QualityGateId,
    type TranscriptQualityReport,
} from '@/lib/transcriptQuality';
import { resolveRequestSubject } from '@/server/auth';
import { GenerateApiError } from '@/server/errors';
import { getGeminiApiKey } from '@/server/geminiServer';
import { isOwnedBySubject } from '@/server/mediaSource';
import { getFirestoreRest } from '@/server/google/firestoreRest';
import { clientIpFromHeaders } from '@/server/rateLimit';
import {
    consumeStatusThrottle,
    isFreshInProgressObservation,
    statusThrottleKey,
} from '@/server/statusThrottle';
import { TRANSCRIPTIONS_COLLECTION, writeProcessingProgress } from '@/server/transcriptionDocument';
import {
    cleanupGeminiResources,
    getGeminiInteraction,
    groupWordAnnotationsIntoParagraphs,
    parseGeminiInteractionResult,
    type ParsedGeminiTranscription,
} from '@/server/geminiBatchTranscribe';
import {
    buildQualityFailureDiagnostics,
    buildTranscriptMarkdownFromBatch,
    describeBatchModel,
    type ParsedBatch,
} from '@/server/finalizeTranscription';
import {
    claimJobForFinalize,
    commitTerminalOutcome,
    FINALIZE_LEASE_MS,
    getTranscriptionJob,
    getTranscriptionJobByDocId,
    recordUpstreamObservation,
    updateTranscriptionJob,
    type TranscriptionJob,
} from '@/server/transcriptionJob';

export const runtime = 'nodejs';
export const maxDuration = 120;
export const dynamic = 'force-dynamic';

const logger = createLogger('api/transcribe/status');

/**
 * Gemini が completed になった後の**結果取り込み**（解析・整形）で想定外エラーが起きたときに何回まで再試行するか。
 */
export const MAX_IMPORT_FAILURES = 5;

const IMPORT_EXHAUSTED_REASON =
    `文字起こし結果の取り込みに ${MAX_IMPORT_FAILURES} 回失敗しました。時間をおいて再提出してください。`;

const NO_SPEECH_REASON = '音声から文字を認識できませんでした。無音や対応外の形式でないか確認してください。';
const REPETITION_COLLAPSE_REASON = '文字起こし結果に同じ語句の異常な繰り返しが検出されました。時間をおいてもう一度お試しください。';
const INCOMPLETE_OUTPUT_REASON = '文字起こしが途中で打ち切られました。音声を分割するか、時間をおいてもう一度お試しください。';
const MISSING_TIMESTAMPS_REASON = '文字起こし結果に時刻情報が含まれていませんでした。時間をおいてもう一度お試しください。';
const RUNAWAY_TIMESTAMPS_REASON = '文字起こし結果の時刻情報に異常が見つかりました。時間をおいてもう一度お試しください。';
const LEGACY_AZURE_JOB_REASON = '旧方式の文字起こしジョブのため状態を確認できません。お手数ですが、もう一度お試しください。';

const jsonResponse = (body: unknown, status: number, extraHeaders: Record<string, string> = {}): Response =>
    new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extraHeaders },
    });

const isPositiveFinite = (value: unknown): value is number =>
    typeof value === 'number' && Number.isFinite(value) && value > 0;

/** finalizing は確定権であり、表示段階は最後の有効な上流観測からのみ導出する。 */
const observedStage = (job: TranscriptionJob): Exclude<TranscribeProgressStage, 'completed' | 'failed'> => {
    switch (job.upstreamStatus) {
        case 'in_progress': return 'transcribing';
        case 'completed': return 'importing';
        default: return 'checking';
    }
};

const progressMetadata = (job: TranscriptionJob) => ({
    ...(isPositiveFinite(job.statusCheckedAtMs) && {
        statusCheckedAtMs: job.statusCheckedAtMs,
        azureStatusCheckedAtMs: job.statusCheckedAtMs,
    }),
    ...(isPositiveFinite(job.createdAtMs) && { createdAtMs: job.createdAtMs }),
    ...(isPositiveFinite(job.audioSec) && { audioSec: job.audioSec }),
});

const statusResponse = (job: TranscriptionJob, stage = observedStage(job)): Response => {
    const response: TranscribeStatusResponse = {
        status: job.status === 'finalizing' ? 'running' : job.status,
        docId: job.docId,
        ...(job.error ? { error: job.error } : {}),
        stage: job.status === 'succeeded' ? 'completed' : job.status === 'failed' ? 'failed' : stage,
        ...progressMetadata(job),
        serverNowMs: Date.now(),
    };
    return jsonResponse(response, 200);
};

/** 確認失敗でも HTTP エラーを維持し、最後の有効観測の時刻を進めず返す。 */
const errorResponse = (error: GenerateApiError, job?: TranscriptionJob): Response =>
    jsonResponse({
        error: error.code,
        message: error.message,
        // 429: クライアントはこの秒数（無ければ Retry-After ヘッダ）を待ってから確認を再開する
        ...(error.retryAfterSec !== undefined && { retryAfterSec: error.retryAfterSec }),
        ...(job && { docId: job.docId, stage: 'checking', ...progressMetadata(job) }),
        serverNowMs: Date.now(),
    } satisfies TranscribeBatchErrorBody & Partial<TranscribeStatusResponse>, error.status,
    error.retryAfterSec !== undefined ? { 'retry-after': String(error.retryAfterSec) } : {});

const statusCheckError = (error: unknown): GenerateApiError => error instanceof GenerateApiError
    ? error
    : new GenerateApiError('upstream_error',
        '文字起こしの状態確認でエラーが発生しました。しばらくしてから再試行してください。');

const invalid = (message: string): GenerateApiError => new GenerateApiError('invalid_request', message);

const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

export function validateStatusBody(raw: unknown): TranscribeStatusRequest {
    if (!isRecord(raw) || (raw.jobId === undefined) === (raw.docId === undefined)) {
        throw invalid('ジョブ ID または文書 ID のどちらかを指定してください。');
    }
    if (raw.jobId !== undefined) {
        if (typeof raw.jobId !== 'string' || !raw.jobId.trim()) throw invalid('ジョブ ID が不正です。');
        return { jobId: raw.jobId };
    }
    if (typeof raw.docId !== 'string' || !raw.docId.trim()) throw invalid('文書 ID が不正です。');
    return { docId: raw.docId };
}

function tryGetGeminiApiKey(): string | null {
    try {
        return getGeminiApiKey();
    } catch {
        return null;
    }
}

function reasonForNonCompletedStatus(status: Exclude<GeminiInteractionStatus, 'in_progress' | 'completed'>, errorMessage?: string): string {
    switch (status) {
        case 'incomplete':
        case 'requires_continuation':
            return INCOMPLETE_OUTPUT_REASON;
        case 'cancelled':
            return '文字起こし処理がキャンセルされました。お手数ですが、もう一度お試しください。';
        default:
            return errorMessage ?? 'Gemini 側で文字起こし処理に失敗しました。時間をおいてもう一度お試しください。';
    }
}

/** 品質ゲート不合格時の利用者向け理由（最も明確な原因を優先） */
function describeQualityGateFailure(
    report: TranscriptQualityReport,
    parsed: ParsedGeminiTranscription,
): string {
    const failed = new Set<QualityGateId>(report.failedGates);
    if (failed.has('G2')) return NO_SPEECH_REASON;
    if (failed.has('G3') || failed.has('G4') || failed.has('G5')) return REPETITION_COLLAPSE_REASON;
    if (failed.has('G1')) return INCOMPLETE_OUTPUT_REASON;
    if (failed.has('G8')) {
        return parsed.wordAnnotations.length === 0 ? MISSING_TIMESTAMPS_REASON : RUNAWAY_TIMESTAMPS_REASON;
    }
    return '文字起こし結果の品質検査で異常が検出されました。時間をおいてもう一度お試しください。';
}

/**
 * G8 警告（全体の 1% 以下）の範囲外時刻を持つ語について、本文のテキストだけを残して暴走時刻を剥がす。
 * 時刻リンクの暴走（例: 19.6 時間）を防ぎつつ、正常な発話テキストを捨てない。
 */
function stripOutOfRangeTimestamps(
    words: readonly TranscriptAnnotation[],
    audioSec: number,
): { sanitized: TranscriptAnnotation[]; strippedCount: number } {
    if (!(audioSec > 0)) return { sanitized: [...words], strippedCount: 0 };
    const ceiling = audioSec * MAX_COVERAGE_RATIO;
    let strippedCount = 0;
    const sanitized = words.map((word) => {
        if (word.endSec !== undefined && word.endSec > ceiling) {
            strippedCount += 1;
            const copy: TranscriptAnnotation = { ...word };
            delete copy.startSec;
            delete copy.endSec;
            return copy;
        }
        return word;
    });
    return { sanitized, strippedCount };
}

/**
 * Interactions API が終端に達していれば確定処理（呼び出し側が CAS で確定権を取得済み）。
 */
async function finalizeIfTerminal(job: TranscriptionJob): Promise<Response> {
    if (job.provider === 'legacy_azure' || !job.geminiInteractionId) {
        const committed = await commitTerminalOutcome({
            jobId: job.id,
            docId: job.docId,
            expectedOwnerId: job.ownerId,
            outcome: { kind: 'failed', reason: LEGACY_AZURE_JOB_REASON },
        });
        if (committed === 'not_owner') return getCurrentPublicStatus(job.id);
        return statusResponse({ ...job, status: 'failed', error: LEGACY_AZURE_JOB_REASON });
    }

    const apiKey = tryGetGeminiApiKey();
    if (!apiKey) {
        // 設定が一時的に読めない場合。設定を直せば次の poll で進むよう確定権を解放する。
        await updateTranscriptionJob(job.id, { status: 'running' });
        return statusResponse({ ...job, status: 'running' }, 'checking');
    }

    let snapshot: Awaited<ReturnType<typeof getGeminiInteraction>>;
    try {
        snapshot = await getGeminiInteraction(job.geminiInteractionId, apiKey);
        if (!isKnownInteractionStatus(snapshot.status)) {
            throw new GenerateApiError('upstream_error',
                '文字起こしの状態を確認できませんでした。しばらくしてから再試行してください。');
        }
    } catch (error) {
        await updateTranscriptionJob(job.id, { status: 'running' });
        const failure = statusCheckError(error);
        logger.warn('Gemini Interactions API の状態確認に失敗', { jobId: job.id, code: failure.code });
        return errorResponse(failure, job);
    }

    const interactionStatus = snapshot.status as GeminiInteractionStatus;
    const observedJob = await recordUpstreamObservation(job.id, interactionStatus);
    if (!observedJob) throw new GenerateApiError('media_not_found', '文字起こしジョブが見つかりません。');
    job = observedJob;

    if (job.status === 'succeeded' || job.status === 'failed') return statusResponse(job);
    if (job.upstreamStatus !== interactionStatus) {
        await updateTranscriptionJob(job.id, { status: 'running' });
        return errorResponse(new GenerateApiError('upstream_error',
            '文字起こしの状態を確認できませんでした。しばらくしてから再試行してください。'), job);
    }

    await writeProcessingProgress(job.docId, job.ownerId, {
        jobId: job.id,
        stage: observedStage(job),
        ...(isPositiveFinite(job.createdAtMs) && { jobCreatedAtMs: job.createdAtMs }),
        ...(isPositiveFinite(job.audioSec) && { audioSec: job.audioSec }),
    });

    if (!isTerminalInteractionStatus(interactionStatus)) {
        await updateTranscriptionJob(job.id, { status: 'running' });
        return statusResponse({ ...job, status: 'running' });
    }

    const geminiResources = {
        interactionId: job.geminiInteractionId,
        ...(job.geminiFileName && { fileName: job.geminiFileName }),
    };

    if (interactionStatus !== 'completed') {
        const reason = reasonForNonCompletedStatus(interactionStatus, snapshot.errorMessage);
        logger.warn('Gemini 文字起こしが異常終端', {
            jobId: job.id, interactionStatus, errorCodes: snapshot.errorCodes,
        });
        const committed = await commitTerminalOutcome({
            jobId: job.id,
            docId: job.docId,
            expectedOwnerId: job.ownerId,
            outcome: { kind: 'failed', reason },
        });
        if (committed === 'not_owner') return getCurrentPublicStatus(job.id);
        await cleanupGeminiResources(geminiResources, apiKey);
        return statusResponse({ ...job, status: 'failed', error: reason });
    }

    // completed: 結果解析 → 品質ゲート検査 → 段落化＆Markdown 整形
    let parsed: ParsedGeminiTranscription;
    let qualityReport: TranscriptQualityReport;
    let markdown: string;
    let generatedByModel: string;
    let quarantinedTimestamps = 0;

    try {
        parsed = parseGeminiInteractionResult(snapshot.raw, job.audioSec);
        qualityReport = evaluateChunkQuality({
            status: parsed.status,
            text: parsed.text,
            annotations: parsed.wordAnnotations.map((a) => ({
                text: a.text ?? '',
                startOffsetSec: a.startSec ?? 0,
                endOffsetSec: a.endSec ?? a.startSec ?? 0,
                speaker: null,
            })),
            audioSec: parsed.audioSec,
            speechSec: 0,
            ...(parsed.outputTokens !== undefined && { outputTokens: parsed.outputTokens }),
            outputTokenLimit: TRANSCRIBE_OUTPUT_TOKEN_LIMIT,
        }, {
            diarizationEnabled: false,
            timestampsEnabled: true,
            outputTokenLimit: TRANSCRIBE_OUTPUT_TOKEN_LIMIT,
        });

        if (qualityReport.passed) {
            const { sanitized, strippedCount } = stripOutOfRangeTimestamps(parsed.wordAnnotations, parsed.audioSec);
            quarantinedTimestamps = strippedCount;
            if (strippedCount > 0) {
                logger.warn('範囲外の時刻注釈を隔離して本文のみ保持', {
                    jobId: job.id,
                    quarantinedCount: strippedCount,
                    totalWords: parsed.wordAnnotations.length,
                    audioSec: parsed.audioSec,
                });
            }
            const paragraphs = groupWordAnnotationsIntoParagraphs(sanitized, {
                exactSpacing: parsed.exactSpacing,
            });
            const batchForFormat: ParsedBatch = {
                status: 'completed',
                text: parsed.text,
                annotations: paragraphs,
                audioSec: parsed.audioSec,
                speakers: 0,
                droppedPhrases: parsed.droppedWords,
                droppedAnnotations: parsed.droppedAnnotations,
                preGroupedParagraphs: true,
            };
            markdown = buildTranscriptMarkdownFromBatch(batchForFormat);
            generatedByModel = describeBatchModel();
        } else {
            markdown = '';
            generatedByModel = describeBatchModel();
        }
    } catch {
        const failures = (job.importFailureCount ?? 0) + 1;
        logger.warn('文字起こし結果の取り込みに失敗', { jobId: job.id, failures });
        if (failures < MAX_IMPORT_FAILURES) {
            await updateTranscriptionJob(job.id, { status: 'running', importFailureCount: failures });
            return statusResponse({ ...job, status: 'running' }, 'importing');
        }
        const committed = await commitTerminalOutcome({
            jobId: job.id,
            docId: job.docId,
            expectedOwnerId: job.ownerId,
            outcome: { kind: 'failed', reason: IMPORT_EXHAUSTED_REASON },
        });
        if (committed === 'not_owner') return getCurrentPublicStatus(job.id);
        await cleanupGeminiResources(geminiResources, apiKey);
        return statusResponse({ ...job, status: 'failed', error: IMPORT_EXHAUSTED_REASON });
    }

    // 🔴 品質ゲート不合格（反復崩壊・空出力・時刻欠落・時刻暴走）は completed にせず failed にする
    if (!qualityReport.passed) {
        const reason = describeQualityGateFailure(qualityReport, parsed);
        const qualityFailure = buildQualityFailureDiagnostics(qualityReport, {
            wordCount: parsed.wordAnnotations.length,
            droppedWords: parsed.droppedWords,
            audioSec: parsed.audioSec,
        });
        logger.warn('文字起こし品質ゲート不合格のため failed にする', {
            jobId: job.id,
            ...qualityFailure,
        });
        const committed = await commitTerminalOutcome({
            jobId: job.id,
            docId: job.docId,
            expectedOwnerId: job.ownerId,
            outcome: { kind: 'failed', reason, qualityFailure },
        });
        if (committed === 'not_owner') return getCurrentPublicStatus(job.id);
        await cleanupGeminiResources(geminiResources, apiKey);
        return statusResponse({ ...job, status: 'failed', error: reason });
    }

    if (!markdown.trim()) {
        logger.warn('整形後本文が空のため failed にする', {
            jobId: job.id, audioSec: parsed.audioSec, droppedWords: parsed.droppedWords,
        });
        const committed = await commitTerminalOutcome({
            jobId: job.id,
            docId: job.docId,
            expectedOwnerId: job.ownerId,
            outcome: { kind: 'failed', reason: NO_SPEECH_REASON },
        });
        if (committed === 'not_owner') return getCurrentPublicStatus(job.id);
        await cleanupGeminiResources(geminiResources, apiKey);
        return statusResponse({ ...job, status: 'failed', error: NO_SPEECH_REASON });
    }

    // 🔴 gemini-transcribe-1 は句ごとの信頼度を持たないため transcriptReview を書かない
    //    （0 件合格と誤認させない。UI 側ではパネルを非表示にし、使用モデルメタで対象外を示す）。
    const committed = await commitTerminalOutcome({
        jobId: job.id,
        docId: job.docId,
        expectedOwnerId: job.ownerId,
        outcome: {
            kind: 'succeeded',
            transcription: markdown,
            generatedByModel,
            speakers: 0,
        },
    });
    if (committed === 'not_owner') return getCurrentPublicStatus(job.id);

    await cleanupGeminiResources(geminiResources, apiKey);
    logger.info('文字起こしを確定', {
        jobId: job.id,
        model: generatedByModel,
        chars: markdown.length,
        wordCount: parsed.wordAnnotations.length,
        droppedWords: parsed.droppedWords,
        quarantinedTimestamps,
        warnedGates: qualityReport.warnedGates,
    });
    return statusResponse({ ...job, status: 'succeeded' });
}

async function getCurrentPublicStatus(jobId: string): Promise<Response> {
    const current = await getTranscriptionJob(jobId);
    if (!current) throw new GenerateApiError('media_not_found', '文字起こしジョブが見つかりません。');
    return statusResponse(current);
}

export async function POST(request: Request): Promise<Response> {
    try {
        const body = validateStatusBody(await request.json().catch(() => {
            throw invalid('リクエストの本文を読み取れませんでした。');
        }));
        const subject = await resolveRequestSubject(request.headers);

        // 極端な連打を Firestore に触る前に打ち切る（監査 M-10。上限は正規の確認が届かない値）
        const throttle = consumeStatusThrottle(statusThrottleKey(subject, clientIpFromHeaders(request.headers)));
        if (!throttle.allowed) {
            throw new GenerateApiError('rate_limited',
                '状態確認の回数が多すぎます。しばらく待ってから再度お試しください。',
                { retryAfterSec: throttle.retryAfterSec });
        }

        let job: TranscriptionJob | null;
        if (body.docId !== undefined) {
            const snap = await getFirestoreRest().collection(TRANSCRIPTIONS_COLLECTION).doc(body.docId).get();
            if (!snap.exists) throw new GenerateApiError('media_not_found', '文書が見つかりません。');
            const document = snap.data();
            if (!isOwnedBySubject(String(document?.ownerId ?? ''), subject)) {
                throw new GenerateApiError('forbidden', 'この文書を参照する権限がありません。');
            }
            job = typeof document?.jobId === 'string' && document.jobId
                ? await getTranscriptionJob(document.jobId)
                : null;
            if (!job || job.docId !== body.docId) job = await getTranscriptionJobByDocId(body.docId);
        } else {
            job = await getTranscriptionJob(body.jobId);
        }
        if (!job) throw new GenerateApiError('media_not_found', '文字起こしジョブが見つかりません。');
        if (!isOwnedBySubject(job.ownerId, subject)) {
            throw new GenerateApiError('forbidden', 'このジョブを参照する権限がありません。');
        }

        const expiredFinalize = job.status === 'finalizing'
            && Date.now() - job.updatedAtMs > FINALIZE_LEASE_MS;
        if (job.status !== 'running' && !expiredFinalize) {
            return statusResponse(job);
        }

        // 直近に Gemini を確認したばかり（in_progress）なら、その観測を返す（監査 M-10）。
        // 確定権の取得（トランザクション）も Gemini への GET も走らせない。観測の時刻は進めない。
        if (isFreshInProgressObservation(job, Date.now())) {
            return statusResponse(job);
        }

        const claimedJob = await claimJobForFinalize(job.id);
        if (!claimedJob) {
            return await getCurrentPublicStatus(job.id);
        }

        return await finalizeIfTerminal(claimedJob);
    } catch (error) {
        if (error instanceof GenerateApiError) {
            logger.warn('status を拒否/失敗', { code: error.code, status: error.status });
            return errorResponse(error);
        }
        logger.error('status で想定外のエラー', error);
        return errorResponse(new GenerateApiError('upstream_error',
            '文字起こしの状態確認でエラーが発生しました。しばらくしてから再試行してください。'));
    }
}

export function GET(): Response {
    return jsonResponse({ error: 'invalid_request', message: 'POST でのみ利用できます。' }, 405);
}
