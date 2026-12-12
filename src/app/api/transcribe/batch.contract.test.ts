/**
 * 契約テスト: submit / status の**実ルート**を、外界の I/O だけ差し替えて通す。
 *
 * 🔴 parseStoragePath / isOwnedBySubject / parseGeminiInteractionResult / evaluateChunkQuality /
 *    groupWordAnnotationsIntoParagraphs / buildTranscriptMarkdownFromBatch を**実物のまま**通し、
 *    「submit がストリーム転送 → Interactions 提出 → 文書/ジョブ作成を配線していること」
 *    「status が completed で品質ゲートを通し、異常（反復崩壊・空・時刻欠落・時刻暴走）を弾き、
 *    正常時は段落化 Markdown を保存し、Gemini 側リソース（Interaction + File）を掃除すること」を錠にする。
 */
import { Readable } from 'node:stream';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { FieldValue, Timestamp } from '@/server/google/firestoreRest';
import {
    TRANSCRIBE_MAX_AUDIO_BYTES,
    TRANSCRIBE_MAX_AUDIO_SEC,
    TRANSCRIBE_MODEL_DISPLAY_LABEL,
    type GeminiInteractionStatus,
} from '@/lib/transcribeApiContract';
import { NORMAL_80MIN_SALES_TALK, NORMAL_LONG_TRANSCRIPT } from '@/lib/transcriptQuality.fixtures';
import type { TranscribeJobPublicStatus, TranscribeProgressStage } from '@/lib/transcribeBatchContract';

const documentDb = vi.hoisted(() => ({
    data: undefined as Record<string, unknown> | undefined,
    jobData: undefined as Record<string, unknown> | undefined,
    ref: { id: 'doc-1', path: 'transcriptions/doc-1', get: vi.fn(), set: vi.fn() },
    jobRef: { id: 'job-1', path: 'transcriptionJobs/job-1' },
    tx: { get: vi.fn(), set: vi.fn() },
    runTransaction: vi.fn(),
    commitError: undefined as Error | undefined,
    warn: vi.fn(),
}));

// Firestore の窓口だけを差し替える (FieldValue / Timestamp は実物)
vi.mock('@/server/google/firestoreRest', async (importActual) => ({
    ...(await importActual<typeof import('@/server/google/firestoreRest')>()),
    getFirestoreRest: () => ({
        collection: (name: string) => ({
            doc: () => name === 'transcriptionJobs' ? documentDb.jobRef : documentDb.ref,
        }),
        runTransaction: documentDb.runTransaction,
    }),
}));
vi.mock('@/lib/logger', () => ({
    createLogger: () => ({ info: vi.fn(), warn: documentDb.warn, error: vi.fn(), debug: vi.fn() }),
}));
vi.mock('@/server/auth', () => ({
    GUEST_OWNER_ID: 'GUEST',
    resolveRequestSubject: vi.fn(),
}));
vi.mock('@/server/rateLimit', () => ({
    enforceRateLimit: vi.fn(async () => ({ allowed: true, count: 1, limit: 50 })),
    clientIpFromHeaders: vi.fn(() => '203.0.113.1'),
}));
vi.mock('@/server/geminiServer', async (importActual) => ({
    ...(await importActual<typeof import('@/server/geminiServer')>()),
    getGeminiApiKey: vi.fn(() => 'synthetic-gemini-key'),
}));
vi.mock('@/server/mediaSource', async (importActual) => ({
    ...(await importActual<typeof import('@/server/mediaSource')>()),
    statMedia: vi.fn(async () => ({ storagePath: 'audio/GUEST/x.mp3', sizeBytes: 8_000_000 })),
    openMediaReadStream: vi.fn(() => Readable.from([Buffer.from('synthetic-audio')])),
}));
vi.mock('@/server/geminiBatchTranscribe', async (importActual) => ({
    ...(await importActual<typeof import('@/server/geminiBatchTranscribe')>()),
    uploadMediaStreamToGeminiFiles: vi.fn(async () => ({
        fileName: 'files/synth-audio-1',
        fileUri: 'https://generativelanguage.googleapis.com/v1beta/files/synth-audio-1',
        mimeType: 'audio/mpeg',
    })),
    submitGeminiTranscription: vi.fn(async () => ({
        interactionId: 'interactions/synth-1',
        status: 'in_progress' as const,
    })),
    getGeminiInteraction: vi.fn(),
    cleanupGeminiResources: vi.fn(async () => undefined),
}));
vi.mock('@/server/transcriptionDocument', async (importActual) => {
    const actual = await importActual<typeof import('@/server/transcriptionDocument')>();
    return {
        ...actual,
        createProcessingDocument: vi.fn(async () => 'doc-1'),
        attachJobToDocument: vi.fn(actual.attachJobToDocument),
        writeProcessingProgress: vi.fn(actual.writeProcessingProgress),
    };
});
vi.mock('@/server/transcriptionJob', async (importActual) => {
    const actual = await importActual<typeof import('@/server/transcriptionJob')>();
    return {
        ...actual,
        claimJobForFinalize: vi.fn(),
        commitTerminalOutcome: vi.fn(actual.commitTerminalOutcome),
        recordUpstreamObservation: vi.fn(actual.recordUpstreamObservation),
        createTranscriptionJob: vi.fn(async () => 'job-1'),
        getTranscriptionJob: vi.fn(),
        getTranscriptionJobByDocId: vi.fn(),
        updateTranscriptionJob: vi.fn(async () => undefined),
    };
});

import { POST as submitPOST } from './submit/route';
import { MAX_IMPORT_FAILURES, POST as statusPOST } from './status/route';
import { resolveRequestSubject } from '@/server/auth';
import { getGeminiApiKey } from '@/server/geminiServer';
import {
    cleanupGeminiResources,
    getGeminiInteraction,
    submitGeminiTranscription,
    uploadMediaStreamToGeminiFiles,
} from '@/server/geminiBatchTranscribe';
import { openMediaReadStream, statMedia } from '@/server/mediaSource';
import { enforceRateLimit } from '@/server/rateLimit';
import {
    resetStatusThrottleForTests,
    STATUS_OBSERVATION_FRESH_MS,
    STATUS_THROTTLE_MAX_PER_WINDOW,
    STATUS_THROTTLE_WINDOW_MS,
} from '@/server/statusThrottle';
import { GenerateApiError } from '@/server/errors';
import { attachJobToDocument, createProcessingDocument, writeProcessingProgress } from '@/server/transcriptionDocument';
import {
    claimJobForFinalize,
    commitTerminalOutcome,
    createTranscriptionJob,
    FINALIZE_LEASE_MS,
    getTranscriptionJob,
    getTranscriptionJobByDocId,
    recordUpstreamObservation,
    updateTranscriptionJob,
    type TranscriptionJob,
} from '@/server/transcriptionJob';

const syntheticNowMs = 1_788_000_000_000;
const syntheticCreatedAtMs = syntheticNowMs - 600_000;

const expectedStatus = (status: TranscribeJobPublicStatus, options: {
    stage?: TranscribeProgressStage; observed?: boolean; error?: string;
} = {}) => ({
    status, docId: 'doc-1',
    stage: options.stage ?? (status === 'succeeded' ? 'completed' : status === 'failed' ? 'failed' : 'checking'),
    createdAtMs: syntheticCreatedAtMs, audioSec: 600, serverNowMs: syntheticNowMs,
    ...(options.observed && {
        statusCheckedAtMs: syntheticNowMs,
        azureStatusCheckedAtMs: syntheticNowMs,
    }),
    ...(options.error !== undefined && { error: options.error }),
});

const mergeFirestorePatch = (data: Record<string, unknown> | undefined, patch: Record<string, unknown>) => {
    const result = { ...data };
    for (const [key, value] of Object.entries(patch)) {
        if (value instanceof FieldValue && value.isEqual(FieldValue.delete())) delete result[key];
        else if (value instanceof FieldValue && value.isEqual(FieldValue.serverTimestamp())) {
            result[key] = Timestamp.fromMillis(Date.now());
        } else if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
            result[key] = mergeFirestorePatch(undefined, value as Record<string, unknown>);
        } else result[key] = value;
    }
    return result;
};

const guest = { kind: 'guest' as const };
const req = (body: unknown) => new Request('http://t/api', { method: 'POST', body: JSON.stringify(body) });

/** 正常な合成 Gemini Interactions GET 応答（先頭に user_input ステップを含む実応答の形） */
const sampleCompletedInteractionRaw = (): Record<string, unknown> => ({
    id: 'interactions/synth-1',
    status: 'completed',
    steps: [
        {
            id: 'step_000',
            type: 'user_input',
            content: [{ type: 'audio', uri: 'https://generativelanguage.googleapis.com/v1beta/files/synth-audio-1' }],
        },
        {
            id: 'step_001',
            type: 'model_output',
            content: [{
                type: 'text',
                text: 'こんにちは。本日はお時間いただきありがとうございます。',
                annotations: [
                    { type: 'word_info', text: 'こんにちは。', start_offset: '0.200s', end_offset: '1.100s' },
                    { type: 'word_info', text: '本日は', start_offset: '3.600s', end_offset: '4.100s' },
                    { type: 'word_info', text: 'お時間いただきありがとうございます。', start_offset: '4.200s', end_offset: '6.500s' },
                ],
            }],
        },
    ],
    usage: {
        model_invocation_token_counts: [
            { candidates_tokens_details: [{ modality: 'text', tokenCount: 150 }] },
        ],
    },
});

const runningJob: TranscriptionJob = {
    id: 'job-1',
    ownerId: 'GUEST',
    ownerType: 'guest',
    docId: 'doc-1',
    provider: 'gemini',
    geminiInteractionId: 'interactions/synth-1',
    geminiFileName: 'files/synth-audio-1',
    status: 'running',
    audioSec: 600,
    storagePath: 'audio/GUEST/x.mp3',
    promptName: '全文文字起こし',
    createdAtMs: syntheticCreatedAtMs,
    updatedAtMs: syntheticNowMs,
};

beforeEach(() => {
    vi.clearAllMocks();
    resetStatusThrottleForTests();
    vi.spyOn(Date, 'now').mockReturnValue(syntheticNowMs);
    vi.mocked(resolveRequestSubject).mockResolvedValue(guest);
    vi.mocked(getGeminiApiKey).mockReturnValue('synthetic-gemini-key');
    documentDb.data = { ownerId: 'GUEST', status: 'processing', title: '合成の文書', transcription: '処理中' };
    documentDb.jobData = {
        ownerId: 'GUEST', ownerType: 'guest', docId: 'doc-1', status: 'finalizing',
        provider: 'gemini',
        geminiInteractionId: 'interactions/synth-1',
        geminiFileName: 'files/synth-audio-1',
        audioSec: 600, storagePath: 'audio/GUEST/x.mp3', promptName: '全文文字起こし',
        createdAt: Timestamp.fromMillis(syntheticCreatedAtMs), updatedAt: Timestamp.fromMillis(syntheticNowMs),
    };
    documentDb.commitError = undefined;
    documentDb.ref.get.mockImplementation(async () => ({
        exists: documentDb.data !== undefined,
        data: () => documentDb.data,
    }));
    documentDb.ref.set.mockImplementation(async (patch) => {
        documentDb.data = mergeFirestorePatch(documentDb.data, patch);
    });
    documentDb.tx.get.mockImplementation(async (ref) => {
        const data = ref.path === documentDb.jobRef.path ? documentDb.jobData : documentDb.data;
        return { exists: data !== undefined, data: () => data };
    });
    documentDb.runTransaction.mockImplementation(async (fn) => {
        const writes: Array<{ ref: { path: string }; patch: Record<string, unknown> }> = [];
        documentDb.tx.set.mockImplementation((ref, patch) => { writes.push({ ref, patch }); });
        const result = await fn(documentDb.tx);
        if (documentDb.commitError && writes.some(({ ref, patch }) =>
            ref.path === documentDb.jobRef.path && (patch.status === 'succeeded' || patch.status === 'failed'))) {
            const error = documentDb.commitError;
            documentDb.commitError = undefined;
            throw error;
        }
        for (const { ref, patch } of writes) {
            if (ref.path === documentDb.jobRef.path) documentDb.jobData = mergeFirestorePatch(documentDb.jobData, patch);
            else documentDb.data = mergeFirestorePatch(documentDb.data, patch);
        }
        return result;
    });
});

afterEach(() => {
    vi.restoreAllMocks();
});

describe('POST /api/transcribe/submit（gemini-transcribe-1 実ルートの配線）', () => {
    const validBody = {
        storagePath: 'audio/GUEST/x.mp3',
        fileName: 'x.mp3',
        mimeType: 'audio/mpeg',
        audioSec: 600,
        promptName: '全文文字起こし',
        originalFileType: 'audio',
    };

    it('🔴 ストリーム転送・Interactions 提出・文書作成・ジョブ作成を順に呼び {jobId,docId} を返す', async () => {
        const res = await submitPOST(req(validBody));
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ jobId: 'job-1', docId: 'doc-1' });
        expect(statMedia).toHaveBeenCalledWith('audio/GUEST/x.mp3', TRANSCRIBE_MAX_AUDIO_BYTES);
        expect(openMediaReadStream).toHaveBeenCalledWith('audio/GUEST/x.mp3');
        expect(uploadMediaStreamToGeminiFiles).toHaveBeenCalledTimes(1);
        expect(submitGeminiTranscription).toHaveBeenCalledWith(
            'https://generativelanguage.googleapis.com/v1beta/files/synth-audio-1',
            'audio/mpeg',
            'synthetic-gemini-key',
        );
        expect(createProcessingDocument).toHaveBeenCalledTimes(1);
        expect(createTranscriptionJob).toHaveBeenCalledWith(expect.objectContaining({
            docId: 'doc-1',
            geminiInteractionId: 'interactions/synth-1',
            geminiFileName: 'files/synth-audio-1',
            audioSec: 600,
        }));
        expect(attachJobToDocument).toHaveBeenCalledExactlyOnceWith('doc-1', 'job-1', 'GUEST');
        // 正常提出では Gemini ファイルを消さない（非同期推論が参照し続けるため）
        expect(cleanupGeminiResources).not.toHaveBeenCalled();
    });

    it('🔴 GEMINI_API_KEY が未設定ならレート消費・転送の前に 503 not_configured で止める', async () => {
        vi.mocked(getGeminiApiKey).mockImplementationOnce(() => {
            throw new GenerateApiError('not_configured', 'サーバの設定が完了していません');
        });
        const res = await submitPOST(req(validBody));
        expect(res.status).toBe(503);
        expect(enforceRateLimit).not.toHaveBeenCalled();
        expect(uploadMediaStreamToGeminiFiles).not.toHaveBeenCalled();
    });

    it('240 分超の音声は 400 で拒否する', async () => {
        const res = await submitPOST(req({ ...validBody, audioSec: TRANSCRIBE_MAX_AUDIO_SEC + 1 }));
        expect(res.status).toBe(400);
        expect(uploadMediaStreamToGeminiFiles).not.toHaveBeenCalled();
    });

    it('他人の storagePath は 403 で拒否する', async () => {
        const res = await submitPOST(req({ ...validBody, storagePath: 'audio/other-user/x.mp3' }));
        expect(res.status).toBe(403);
    });

    it('🔴 Files API 転送後に Interactions 提出が失敗したら、アップロード済みファイルを即座に掃除する', async () => {
        vi.mocked(submitGeminiTranscription).mockRejectedValueOnce(
            new GenerateApiError('upstream_error', '登録失敗'),
        );
        const res = await submitPOST(req(validBody));
        expect(res.status).toBe(502);
        expect(cleanupGeminiResources).toHaveBeenCalledExactlyOnceWith(
            { fileName: 'files/synth-audio-1' },
            'synthetic-gemini-key',
        );
    });

    it('🔴 Interactions 提出後に DB 作成が失敗したら、Interaction と File の両方を掃除する', async () => {
        vi.mocked(createProcessingDocument).mockRejectedValueOnce(new Error('firestore down'));
        const res = await submitPOST(req(validBody));
        expect(res.status).toBe(502);
        expect(cleanupGeminiResources).toHaveBeenCalledExactlyOnceWith(
            { interactionId: 'interactions/synth-1', fileName: 'files/synth-audio-1' },
            'synthetic-gemini-key',
        );
    });
});

describe('POST /api/transcribe/status（ポーリング・品質ゲート・確定・掃除）', () => {
    beforeEach(() => {
        vi.mocked(getTranscriptionJob).mockResolvedValue(runningJob);
        vi.mocked(claimJobForFinalize).mockResolvedValue({ ...runningJob, status: 'finalizing' });
    });

    it('in_progress は stage: transcribing を返し、確定権を解放して文書へ段階を投影する', async () => {
        vi.mocked(getGeminiInteraction).mockResolvedValueOnce({
            status: 'in_progress', errorCodes: [], raw: { status: 'in_progress' },
        });
        const res = await statusPOST(req({ jobId: 'job-1' }));
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual(expectedStatus('running', { stage: 'transcribing', observed: true }));
        expect(recordUpstreamObservation).toHaveBeenCalledExactlyOnceWith('job-1', 'in_progress');
        expect(writeProcessingProgress).toHaveBeenCalledWith('doc-1', 'GUEST', expect.objectContaining({
            jobId: 'job-1', stage: 'transcribing',
        }));
        expect(updateTranscriptionJob).toHaveBeenCalledWith('job-1', { status: 'running' });
        expect(cleanupGeminiResources).not.toHaveBeenCalled();
    });

    it('🔴 completed 正常: 話者なし段落化 Markdown を保存し、transcriptReview を書かず、Gemini 側リソースを掃除する', async () => {
        vi.mocked(getGeminiInteraction).mockResolvedValueOnce({
            status: 'completed', errorCodes: [], raw: sampleCompletedInteractionRaw(),
        });
        const res = await statusPOST(req({ jobId: 'job-1' }));
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual(expectedStatus('succeeded', { observed: true }));

        expect(commitTerminalOutcome).toHaveBeenCalledTimes(1);
        expect(documentDb.data?.status).toBe('completed');
        expect(documentDb.data?.generatedByModel).toBe(TRANSCRIBE_MODEL_DISPLAY_LABEL);
        // 無音間隔 2.5s を跨いだ 2 段落（話者ラベルなし・各段落に時刻リンク付き）
        expect(documentDb.data?.transcription).toBe(
            '[00:00](#t=0) こんにちは。\n\n[00:03](#t=3) 本日はお時間いただきありがとうございます。',
        );
        // 0 件合格と誤認させないため transcriptReview フィールドを書かない
        expect(documentDb.data).not.toHaveProperty('transcriptReview');
        expect(documentDb.jobData).toMatchObject({ status: 'succeeded', speakers: 0 });
        expect(cleanupGeminiResources).toHaveBeenCalledExactlyOnceWith(
            { interactionId: 'interactions/synth-1', fileName: 'files/synth-audio-1' },
            'synthetic-gemini-key',
        );
    });

    it('🔴 9 月の教訓: status: completed でも反復崩壊（「はい。」連打）は品質ゲートで failed にし掃除する', async () => {
        const repeatedText = 'はい。'.repeat(200);
        const repeatedWords = Array.from({ length: 200 }, (_, i) => ({
            type: 'word_info',
            text: 'はい。',
            start_offset: `${i}.0s`,
            end_offset: `${i}.5s`,
        }));
        vi.mocked(getGeminiInteraction).mockResolvedValueOnce({
            status: 'completed',
            errorCodes: [],
            raw: {
                status: 'completed',
                steps: [{ type: 'model_output', content: [{ type: 'text', text: repeatedText, annotations: repeatedWords }] }],
            },
        });

        const res = await statusPOST(req({ jobId: 'job-1' }));
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.status).toBe('failed');
        expect(body.error).toContain('繰り返し');
        // クライアント応答・transcriptions 文書契約は変えない（qualityFailure を漏らさない）
        expect(body).not.toHaveProperty('qualityFailure');
        expect(documentDb.data?.status).toBe('failed');
        expect(documentDb.data).not.toHaveProperty('qualityFailure');
        // transcriptionJobs に診断メトリクス（数値とゲート ID のみ・undefined なし）が保存される
        expect(documentDb.jobData?.qualityFailure).toEqual({
            failedGates: ['G3', 'G4', 'G5'],
            warnedGates: [],
            charCount: repeatedText.length,
            unitCount: 200,
            uniqueUnitRatio: 1 / 200,
            minWindowUniqueUnitRatio: 1 / 200,
            maxConsecutiveUnits: 200,
            compressionRatio: expect.any(Number),
            outOfRangeAnnotationCount: 0,
            wordCount: 200,
            droppedWords: 0,
            audioSec: 600,
        });
        for (const value of Object.values(documentDb.jobData?.qualityFailure as Record<string, unknown>)) {
            expect(value).not.toBeUndefined();
        }
        expect(cleanupGeminiResources).toHaveBeenCalledTimes(1);
    });

    it('🔴 80 分級長尺の正常商談（全体ユニーク率 ≒ 0.45・各窓 ≧ 0.50）が status 経路で G4 誤検知されず成功する', async () => {
        const longAudioSec = 4813.76;
        const longJob: TranscriptionJob = { ...runningJob, audioSec: longAudioSec };
        documentDb.jobData = { ...documentDb.jobData, audioSec: longAudioSec };
        vi.mocked(getTranscriptionJob).mockResolvedValueOnce(longJob);
        vi.mocked(claimJobForFinalize).mockResolvedValueOnce({ ...longJob, status: 'finalizing' });

        const units = NORMAL_80MIN_SALES_TALK.split('。').filter((u) => u.length > 0);
        const stepSec = (longAudioSec - 5) / units.length;
        const words = units.map((u, i) => ({
            type: 'word_info',
            text: `${u}。`,
            start_offset: `${(i * stepSec).toFixed(2)}s`,
            end_offset: `${((i + 1) * stepSec).toFixed(2)}s`,
        }));
        vi.mocked(getGeminiInteraction).mockResolvedValueOnce({
            status: 'completed',
            errorCodes: [],
            raw: {
                status: 'completed',
                steps: [{
                    type: 'model_output',
                    content: [{ type: 'text', text: NORMAL_80MIN_SALES_TALK, annotations: words }],
                }],
            },
        });

        const res = await statusPOST(req({ jobId: 'job-1' }));
        expect(res.status).toBe(200);
        expect((await res.json()).status).toBe('succeeded');
        expect(documentDb.data?.status).toBe('completed');
        expect(documentDb.jobData).toMatchObject({ status: 'succeeded', speakers: 0 });
        expect(documentDb.jobData).not.toHaveProperty('qualityFailure');
        expect(cleanupGeminiResources).toHaveBeenCalledTimes(1);
    });

    it('🔴 status: completed でも空出力は品質ゲート G2 で failed にする', async () => {
        vi.mocked(getGeminiInteraction).mockResolvedValueOnce({
            status: 'completed',
            errorCodes: [],
            raw: { status: 'completed', steps: [] },
        });

        const res = await statusPOST(req({ jobId: 'job-1' }));
        const body = await res.json();
        expect(body.status).toBe('failed');
        expect(body.error).toContain('文字を認識できませんでした');
        expect(body).not.toHaveProperty('qualityFailure');
        expect(documentDb.jobData?.qualityFailure).toEqual({
            failedGates: ['G2', 'G8'],
            warnedGates: [],
            charCount: 0,
            unitCount: 0,
            uniqueUnitRatio: null,
            minWindowUniqueUnitRatio: null,
            maxConsecutiveUnits: 0,
            compressionRatio: null,
            outOfRangeAnnotationCount: 0,
            wordCount: 0,
            droppedWords: 0,
            audioSec: 600,
        });
        expect(cleanupGeminiResources).toHaveBeenCalledTimes(1);
    });

    it('🔴 status: completed でも単語タイムスタンプ 0 件は品質ゲート G8 で failed にする', async () => {
        vi.mocked(getGeminiInteraction).mockResolvedValueOnce({
            status: 'completed',
            errorCodes: [],
            raw: {
                status: 'completed',
                steps: [{ type: 'model_output', content: [{ type: 'text', text: '時刻なしの本文だけ。', annotations: [] }] }],
            },
        });

        const res = await statusPOST(req({ jobId: 'job-1' }));
        const body = await res.json();
        expect(body.status).toBe('failed');
        expect(body.error).toContain('時刻情報');
        expect(cleanupGeminiResources).toHaveBeenCalledTimes(1);
    });

    it('🔴 範囲外時刻が全体の 1% 超なら G8 不合格で failed にする', async () => {
        vi.mocked(getGeminiInteraction).mockResolvedValueOnce({
            status: 'completed',
            errorCodes: [],
            raw: {
                status: 'completed',
                steps: [{
                    type: 'model_output',
                    content: [{
                        type: 'text',
                        text: '正常な語と暴走した語。',
                        annotations: [
                            { type: 'word_info', text: '正常な語と', start_offset: '1.0s', end_offset: '2.0s' },
                            { type: 'word_info', text: '暴走した語。', start_offset: '70000s', end_offset: '70710s' },
                        ],
                    }],
                }],
            },
        });

        const res = await statusPOST(req({ jobId: 'job-1' }));
        const body = await res.json();
        expect(body.status).toBe('failed');
        expect(body.error).toContain('時刻情報に異常');
        expect(cleanupGeminiResources).toHaveBeenCalledTimes(1);
    });

    it('🔴 範囲外時刻が全体の 1% 以下（200 語中 1 語）ならその時刻だけ隔離し本文を保持して成功する', async () => {
        // 較正済みの正常日本語フィクスチャを 200 語に刻み、1 語だけ範囲外時刻（70,000 秒）を混ぜる
        const chars = Array.from(NORMAL_LONG_TRANSCRIPT.replace(/\s+/g, ''));
        const wordLen = Math.max(1, Math.floor(chars.length / 200));
        const words = Array.from({ length: 200 }, (_, i) => {
            const slice = chars.slice(i * wordLen, i === 199 ? chars.length : (i + 1) * wordLen).join('');
            return {
                type: 'word_info',
                text: slice,
                start_offset: i === 100 ? '70000s' : `${i * 2}.0s`,
                end_offset: i === 100 ? '70710s' : `${i * 2 + 1}.0s`,
            };
        });
        const quarantinedText = words[100].text;
        vi.mocked(getGeminiInteraction).mockResolvedValueOnce({
            status: 'completed',
            errorCodes: [],
            raw: {
                status: 'completed',
                steps: [{ type: 'model_output', content: [{ type: 'text', text: NORMAL_LONG_TRANSCRIPT, annotations: words }] }],
            },
        });

        const res = await statusPOST(req({ jobId: 'job-1' }));
        expect(res.status).toBe(200);
        expect((await res.json()).status).toBe('succeeded');
        const saved = String(documentDb.data?.transcription ?? '');
        // 隔離された語の本文は保持されるが、暴走時刻リンクは出ない
        expect(saved).toContain(quarantinedText);
        expect(saved).not.toContain('#t=70000');
    });

    it.each([
        ['incomplete', '途中で打ち切られました'],
        ['cancelled', 'キャンセルされました'],
        ['failed', '利用枠'],
    ] as const)('異常終端 %s は failed で確定し Gemini 側リソースを掃除する', async (status, expectedMsg) => {
        vi.mocked(getGeminiInteraction).mockResolvedValueOnce({
            status: status as GeminiInteractionStatus,
            errorCodes: status === 'failed' ? ['RESOURCE_EXHAUSTED'] : [],
            ...(status === 'failed' && { errorMessage: 'Gemini API の利用枠が一時的に上限に達しました。' }),
            raw: { status },
        });
        const res = await statusPOST(req({ jobId: 'job-1' }));
        const body = await res.json();
        expect(body.status).toBe('failed');
        expect(body.error).toContain(expectedMsg);
        expect(cleanupGeminiResources).toHaveBeenCalledTimes(1);
    });

    it('🔴 移行前の旧 Azure ジョブが running のまま残っていたら明示的に failed で終端化する', async () => {
        const legacyJob: TranscriptionJob = {
            id: 'job-old',
            ownerId: 'GUEST',
            ownerType: 'guest',
            docId: 'doc-1',
            provider: 'legacy_azure',
            legacyAzureSelfUrl: 'https://old.invalid/transcriptions/1',
            status: 'running',
            audioSec: 600,
            storagePath: 'audio/GUEST/x.mp3',
            promptName: '全文文字起こし',
            createdAtMs: syntheticCreatedAtMs,
            updatedAtMs: syntheticNowMs,
        };
        vi.mocked(getTranscriptionJob).mockResolvedValueOnce(legacyJob);
        vi.mocked(claimJobForFinalize).mockResolvedValueOnce({ ...legacyJob, status: 'finalizing' });

        const res = await statusPOST(req({ jobId: 'job-old' }));
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.status).toBe('failed');
        expect(body.error).toContain('旧方式');
        expect(getGeminiInteraction).not.toHaveBeenCalled();
    });

    it('docId 指定での再確定も jobId 紐付けまたは docId 検索で引ける', async () => {
        vi.mocked(getTranscriptionJobByDocId).mockResolvedValueOnce({ ...runningJob, status: 'succeeded' });
        const res = await statusPOST(req({ docId: 'doc-1' }));
        expect(res.status).toBe(200);
        expect((await res.json()).status).toBe('succeeded');
    });

    it('finalizing のリース切れ後だけ再取得する', async () => {
        const expired: TranscriptionJob = {
            ...runningJob, status: 'finalizing', updatedAtMs: syntheticNowMs - FINALIZE_LEASE_MS - 1,
        };
        vi.mocked(getTranscriptionJob).mockResolvedValueOnce(expired);
        vi.mocked(getGeminiInteraction).mockResolvedValueOnce({
            status: 'in_progress', errorCodes: [], raw: { status: 'in_progress' },
        });
        const res = await statusPOST(req({ jobId: 'job-1' }));
        expect(res.status).toBe(200);
        expect(claimJobForFinalize).toHaveBeenCalledWith('job-1');
    });

    it('取り込みで想定外例外が MAX_IMPORT_FAILURES 回続いたら failed に打ち切り掃除する', async () => {
        documentDb.jobData = { ...documentDb.jobData, importFailureCount: MAX_IMPORT_FAILURES - 1 };
        vi.mocked(getTranscriptionJob).mockResolvedValueOnce({
            ...runningJob, importFailureCount: MAX_IMPORT_FAILURES - 1,
        });
        vi.mocked(claimJobForFinalize).mockResolvedValueOnce({
            ...runningJob, status: 'finalizing', importFailureCount: MAX_IMPORT_FAILURES - 1,
        });
        // steps の getter が例外を投げる破損オブジェクト
        const poisonedRaw: Record<string, unknown> = { status: 'completed' };
        Object.defineProperty(poisonedRaw, 'steps', { get: () => { throw new Error('boom'); } });
        vi.mocked(getGeminiInteraction).mockResolvedValueOnce({
            status: 'completed', errorCodes: [], raw: poisonedRaw,
        });

        const res = await statusPOST(req({ jobId: 'job-1' }));
        const body = await res.json();
        expect(body.status).toBe('failed');
        expect(body.error).toContain(`${MAX_IMPORT_FAILURES} 回失敗`);
        expect(cleanupGeminiResources).toHaveBeenCalledTimes(1);
    });
});

describe('POST /api/transcribe/status: 連打への最小限の防御 (監査 M-10)', () => {
    const inProgress = { status: 'in_progress' as const, errorCodes: [], raw: { status: 'in_progress' } };
    /** 直前の確認で Gemini が in_progress だったジョブ（確定権は解放済み = running） */
    const observedJob = (checkedAgoMs: number): TranscriptionJob => ({
        ...runningJob, upstreamStatus: 'in_progress', statusCheckedAtMs: syntheticNowMs - checkedAgoMs,
    });

    beforeEach(() => {
        vi.mocked(claimJobForFinalize).mockResolvedValue({ ...runningJob, status: 'finalizing' });
        vi.mocked(getGeminiInteraction).mockResolvedValue(inProgress);
    });

    it('直近 (5 秒以内) に Gemini を確認済みなら、保存済みの観測を返す。確定権も Gemini も触らない', async () => {
        vi.mocked(getTranscriptionJob).mockResolvedValue(observedJob(STATUS_OBSERVATION_FRESH_MS - 1));
        for (let i = 0; i < 20; i += 1) {
            const res = await statusPOST(req({ jobId: 'job-1' }));
            expect(res.status).toBe(200);
            expect(await res.json()).toEqual({
                status: 'running', docId: 'doc-1', stage: 'transcribing',
                createdAtMs: syntheticCreatedAtMs, audioSec: 600, serverNowMs: syntheticNowMs,
                // 🔴 観測の時刻は「本当に Gemini を確認した時刻」のまま (連打で新しく見せない)
                statusCheckedAtMs: syntheticNowMs - (STATUS_OBSERVATION_FRESH_MS - 1),
                azureStatusCheckedAtMs: syntheticNowMs - (STATUS_OBSERVATION_FRESH_MS - 1),
            });
        }
        expect(claimJobForFinalize).not.toHaveBeenCalled();
        expect(getGeminiInteraction).not.toHaveBeenCalled();
        expect(recordUpstreamObservation).not.toHaveBeenCalled();
        expect(updateTranscriptionJob).not.toHaveBeenCalled();
        expect(writeProcessingProgress).not.toHaveBeenCalled();
    });

    it('🔴 5 秒経てば必ず Gemini を確認する (観測が古いまま返り続けない)', async () => {
        vi.mocked(getTranscriptionJob).mockResolvedValue(observedJob(STATUS_OBSERVATION_FRESH_MS));
        const res = await statusPOST(req({ jobId: 'job-1' }));
        expect(res.status).toBe(200);
        expect(claimJobForFinalize).toHaveBeenCalledExactlyOnceWith('job-1');
        expect(getGeminiInteraction).toHaveBeenCalledTimes(1);
        expect(recordUpstreamObservation).toHaveBeenCalledExactlyOnceWith('job-1', 'in_progress');
    });

    it('🔴 正規のクライアントの確認間隔 (15 秒) では、毎回 Gemini を確認する', async () => {
        vi.mocked(getTranscriptionJob).mockResolvedValue(observedJob(15_000));
        const res = await statusPOST(req({ jobId: 'job-1' }));
        expect(res.status).toBe(200);
        expect(getGeminiInteraction).toHaveBeenCalledTimes(1);
    });

    it.each([
        ['まだ一度も確認していない (観測なし)', { ...runningJob }],
        ['観測の時刻が未来 (時計のずれ)', { ...runningJob, upstreamStatus: 'in_progress' as const, statusCheckedAtMs: syntheticNowMs + 1 }],
        ['completed を観測済み (取り込みの再試行中)', { ...runningJob, upstreamStatus: 'completed' as const, statusCheckedAtMs: syntheticNowMs - 1 }],
    ])('観測を再利用しない: %s', async (_label, job) => {
        vi.mocked(getTranscriptionJob).mockResolvedValue(job);
        await statusPOST(req({ jobId: 'job-1' }));
        expect(claimJobForFinalize).toHaveBeenCalledExactlyOnceWith('job-1');
        expect(getGeminiInteraction).toHaveBeenCalledTimes(1);
    });

    it('🔴 完了は遅らせない: in_progress を確認した直後でも、5 秒後の確認で completed を取り込む', async () => {
        vi.mocked(getTranscriptionJob).mockResolvedValue(observedJob(STATUS_OBSERVATION_FRESH_MS));
        vi.mocked(getGeminiInteraction).mockResolvedValueOnce({
            status: 'completed', errorCodes: [], raw: sampleCompletedInteractionRaw(),
        });
        const res = await statusPOST(req({ jobId: 'job-1' }));
        expect((await res.json()).status).toBe('succeeded');
        expect(documentDb.data?.status).toBe('completed');
    });

    it('429: 1 分の上限を超えた連打は Firestore に触らず拒否し、Retry-After を返す。次の窓で再開する', async () => {
        vi.mocked(getTranscriptionJob).mockResolvedValue(observedJob(1_000));
        for (let i = 0; i < STATUS_THROTTLE_MAX_PER_WINDOW; i += 1) {
            expect((await statusPOST(req({ jobId: 'job-1' }))).status).toBe(200);
        }
        vi.mocked(getTranscriptionJob).mockClear();
        vi.mocked(Date.now).mockReturnValue(syntheticNowMs + 20_000);
        const res = await statusPOST(req({ jobId: 'job-1' }));
        expect(res.status).toBe(429);
        const body = await res.json();
        expect(body).toMatchObject({ error: 'rate_limited', retryAfterSec: 40 });
        expect(res.headers.get('retry-after')).toBe('40');
        expect(getTranscriptionJob).not.toHaveBeenCalled();

        // ログイン利用者は別の鍵 (同じ送信元 IP でも巻き込まれない)
        vi.mocked(resolveRequestSubject).mockResolvedValueOnce({ kind: 'user', uid: 'uid-1' });
        vi.mocked(getTranscriptionJob).mockResolvedValueOnce({ ...runningJob, ownerId: 'uid-1', ownerType: 'user', status: 'succeeded' });
        expect((await statusPOST(req({ jobId: 'job-1' }))).status).toBe(200);

        // 窓が開けば再開する
        vi.mocked(Date.now).mockReturnValue(syntheticNowMs + STATUS_THROTTLE_WINDOW_MS);
        vi.mocked(getTranscriptionJob).mockResolvedValue({ ...runningJob, status: 'succeeded' });
        expect((await statusPOST(req({ jobId: 'job-1' }))).status).toBe(200);
    });

    it('🔴 正規の利用は上限に届かない: 同じ送信元から 100 ジョブを 15 秒ごとに 10 分確認しても 429 にならない', async () => {
        vi.mocked(getTranscriptionJob).mockResolvedValue({ ...runningJob, status: 'succeeded' });
        for (let tick = 0; tick < 40; tick += 1) {
            vi.mocked(Date.now).mockReturnValue(syntheticNowMs + tick * 15_000);
            for (let jobIndex = 0; jobIndex < 100; jobIndex += 1) {
                const res = await statusPOST(req({ jobId: `job-${jobIndex}` }));
                expect(res.status).toBe(200);
            }
        }
    });
});
