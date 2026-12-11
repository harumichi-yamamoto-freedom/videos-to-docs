import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type JobRef = { id: string };
type JobData = Record<string, unknown>;
type Transaction = {
    get: (ref: JobRef) => Promise<{ exists: boolean; data: () => JobData | undefined }>;
    update: (ref: JobRef, patch: JobData) => void;
    set: (ref: JobRef, patch: JobData, options: { merge: boolean }) => void;
};

const doubles = vi.hoisted(() => ({
    jobs: new Map<string, JobData>(),
    transactionTail: Promise.resolve() as Promise<unknown>,
    commitError: undefined as Error | undefined,
    get: vi.fn(),
    update: vi.fn(),
    set: vi.fn(),
    runTransaction: vi.fn(),
    where: vi.fn(),
    queryGet: vi.fn(),
    warn: vi.fn(),
}));

vi.mock('@/lib/logger', () => ({ createLogger: () => ({ info: vi.fn(), warn: doubles.warn, error: vi.fn() }) }));
vi.mock('firebase-admin/firestore', () => ({
    FieldValue: { serverTimestamp: () => 'SERVER_TS', delete: () => 'SERVER_DELETE' },
}));
vi.mock('./firebaseAdmin', () => ({
    getAdminFirestore: () => ({
        collection: (name: string) => ({
            doc: (id: string) => ({
                id: `${name}/${id}`,
                get: async () => {
                    const data = doubles.jobs.get(`${name}/${id}`);
                    return { exists: data !== undefined, data: () => data };
                },
            }),
            where: doubles.where,
        }),
        runTransaction: doubles.runTransaction,
    }),
}));

import {
    claimJobForFinalize,
    commitTerminalOutcome,
    FINALIZE_LEASE_MS,
    getTranscriptionJob,
    getTranscriptionJobByDocId,
    recordUpstreamObservation,
    sanitizeQualityFailureDiagnostics,
    updateTranscriptionJob,
    type QualityFailureDiagnostics,
    type TerminalOutcome,
} from './transcriptionJob';
import type { GeminiInteractionStatus } from '@/lib/transcribeApiContract';
import type { TranscriptReview } from '@/lib/transcriptReviewContract';

const NOW_MS = 1_800_000_000_000;
const JOB_ID = 'synthetic-job';
const JOB_PATH = `transcriptionJobs/${JOB_ID}`;
const DOC_ID = 'synthetic-document';
const DOC_PATH = `transcriptions/${DOC_ID}`;
const OWNER_ID = 'synthetic-owner';

const makeJob = (patch: JobData = {}): JobData => ({
    ownerId: 'synthetic-owner',
    ownerType: 'user',
    docId: 'synthetic-document',
    provider: 'gemini',
    geminiInteractionId: 'interactions/synthetic-1',
    geminiFileName: 'files/synthetic-1',
    status: 'running',
    audioSec: 120,
    storagePath: 'audio/synthetic-owner/audio.mp3',
    promptName: '全文文字起こし',
    createdAt: { toMillis: () => NOW_MS - 60_000 },
    updatedAt: { toMillis: () => NOW_MS - 30_000 },
    ...patch,
});

const makeDocument = (patch: JobData = {}): JobData => ({
    ownerId: OWNER_ID,
    status: 'processing',
    transcription: '合成の処理中本文',
    title: '合成の文書',
    ...patch,
});

const successOutcome: TerminalOutcome = {
    kind: 'succeeded',
    transcription: '[00:00](#t=0) 合成の文字起こし結果',
    generatedByModel: 'Gemini Transcribe 1（話者分離なし・信頼度判定対象外）',
    speakers: 0,
};
const failureOutcome: TerminalOutcome = { kind: 'failed', reason: '合成の失敗理由' };
/** 後方互換テスト用の合成レビュー */
const syntheticReview: TranscriptReview = {
    version: 1,
    threshold: 0.75,
    sourceTextHash: 'a'.repeat(64),
    sourceJobId: JOB_ID,
    summary: {
        totalPhrases: 3, lowConfidence: 1, recognitionFlagged: 0, candidateTotal: 1,
        unknownConfidence: 0, unknownRecognitionStatus: 0, noTimeCandidates: 0, savedCandidates: 1,
    },
    availability: 'complete',
    candidates: [{
        phraseId: 'p1', reasons: ['low_confidence'], excerpt: '合成の低信頼句', excerptTruncated: false,
        confidence: 0.4, recognitionStatus: 'Success', speaker: 'spk:1', startSec: 1, endSec: 2, paragraphStartLine: 1,
    }],
};
const reviewOutcome: TerminalOutcome = { ...successOutcome, review: syntheticReview };
const terminalParams = (outcome: TerminalOutcome) => ({ jobId: JOB_ID, docId: DOC_ID, expectedOwnerId: OWNER_ID, outcome });

beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(Date, 'now').mockReturnValue(NOW_MS);
    doubles.jobs.clear();
    doubles.transactionTail = Promise.resolve();
    doubles.commitError = undefined;
    doubles.set.mockReset();
    doubles.where.mockReturnValue({ get: doubles.queryGet });
    doubles.queryGet.mockResolvedValue({ docs: [] });
    doubles.runTransaction.mockImplementation((fn: (tx: Transaction) => Promise<unknown>) => {
        const result = doubles.transactionTail.then(async () => {
            const pendingUpdates: Array<{ ref: JobRef; patch: JobData }> = [];
            const value = await fn({
                get: async ref => {
                    if (pendingUpdates.length > 0) throw new Error('Firestore reads must precede writes');
                    doubles.get({ id: ref.id });
                    const data = doubles.jobs.get(ref.id);
                    return { exists: data !== undefined, data: () => data };
                },
                update: (ref, patch) => {
                    doubles.update({ id: ref.id }, patch);
                    pendingUpdates.push({ ref, patch });
                },
                set: (ref, patch, options) => {
                    doubles.set({ id: ref.id }, patch, options);
                    pendingUpdates.push({ ref, patch });
                },
            });
            if (doubles.commitError) throw doubles.commitError;
            for (const { ref, patch } of pendingUpdates) {
                const next = { ...doubles.jobs.get(ref.id) };
                for (const [key, value] of Object.entries(patch)) {
                    if (value === 'SERVER_DELETE') delete next[key];
                    else next[key] = value === 'SERVER_TS' ? { toMillis: () => NOW_MS } : value;
                }
                doubles.jobs.set(ref.id, next);
            }
            return value;
        });
        doubles.transactionTail = result.catch(() => undefined);
        return result;
    });
});

afterEach(() => {
    vi.restoreAllMocks();
});

describe('上流観測と旧 Azure ジョブ互換の読み取り', () => {
    it.each(['in_progress', 'completed', 'failed', 'incomplete', 'cancelled'] as const)(
        '%s と Timestamp を読み取る',
        async upstreamStatus => {
            doubles.jobs.set(JOB_PATH, makeJob({ upstreamStatus, statusCheckedAt: { toMillis: () => NOW_MS - 1000 } }));
            await expect(getTranscriptionJob(JOB_ID)).resolves.toMatchObject({
                provider: 'gemini',
                geminiInteractionId: 'interactions/synthetic-1',
                geminiFileName: 'files/synthetic-1',
                upstreamStatus,
                statusCheckedAtMs: NOW_MS - 1000,
            });
        },
    );

    it('🔴 移行前の旧 Azure ジョブ（azureSelfUrl のみ）も null に落とさず legacy_azure として読み取る', async () => {
        doubles.jobs.set(JOB_PATH, {
            ownerId: OWNER_ID,
            ownerType: 'user',
            docId: DOC_ID,
            azureSelfUrl: 'https://example.invalid/speechtotext/transcriptions/old-1',
            azureStatusCheckedAt: { toMillis: () => NOW_MS - 5000 },
            status: 'running',
            audioSec: 120,
            storagePath: 'audio/synthetic-owner/audio.mp3',
            promptName: '全文文字起こし',
            createdAt: { toMillis: () => NOW_MS - 60_000 },
            updatedAt: { toMillis: () => NOW_MS - 30_000 },
        });
        await expect(getTranscriptionJob(JOB_ID)).resolves.toMatchObject({
            id: JOB_ID,
            provider: 'legacy_azure',
            legacyAzureSelfUrl: 'https://example.invalid/speechtotext/transcriptions/old-1',
            statusCheckedAtMs: NOW_MS - 5000,
        });
    });

    it('観測のないジョブには観測状態・観測時刻を補わない', async () => {
        doubles.jobs.set(JOB_PATH, makeJob());
        const job = await getTranscriptionJob(JOB_ID);
        expect(job).not.toHaveProperty('upstreamStatus');
        expect(job).not.toHaveProperty('statusCheckedAtMs');
    });

    it.each([
        undefined, null, 0, -1, Number.NaN, Number.POSITIVE_INFINITY, 'synthetic-date',
        { toMillis: () => Number.NaN }, { toMillis: () => 'synthetic-date' },
        { toMillis: () => { throw new Error('synthetic timestamp'); } },
    ])('不正な観測値 %s を省略する', async statusCheckedAt => {
        doubles.jobs.set(JOB_PATH, makeJob({ upstreamStatus: 'Unknown', statusCheckedAt }));
        const job = await getTranscriptionJob(JOB_ID);
        expect(job).not.toHaveProperty('upstreamStatus');
        expect(job).not.toHaveProperty('statusCheckedAtMs');
    });
});

describe('recordUpstreamObservation', () => {
    it.each(['in_progress', 'completed', 'failed', 'incomplete', 'cancelled'] as const)(
        '%s の観測だけを merge し、リース時計を変更しない',
        async upstreamStatus => {
            const before = makeJob({ status: 'finalizing' });
            doubles.jobs.set(JOB_PATH, before);
            await expect(recordUpstreamObservation(JOB_ID, upstreamStatus)).resolves.toMatchObject({
                upstreamStatus, statusCheckedAtMs: NOW_MS, status: 'finalizing', updatedAtMs: NOW_MS - 30_000,
            });
            expect(doubles.set).toHaveBeenCalledExactlyOnceWith(
                { id: JOB_PATH }, { upstreamStatus, statusCheckedAt: 'SERVER_TS' }, { merge: true },
            );
            expect(doubles.update).not.toHaveBeenCalled();
            expect(doubles.jobs.get(JOB_PATH)?.updatedAt).toBe(before.updatedAt);
        },
    );

    it('同じ段階でも有効観測時刻を更新する', async () => {
        doubles.jobs.set(JOB_PATH, makeJob({ upstreamStatus: 'in_progress', statusCheckedAt: NOW_MS - 1000 }));
        await expect(recordUpstreamObservation(JOB_ID, 'in_progress')).resolves.toMatchObject({ statusCheckedAtMs: NOW_MS });
        expect(doubles.set).toHaveBeenCalledTimes(1);
    });

    it('存在しないジョブを復活させない', async () => {
        await expect(recordUpstreamObservation(JOB_ID, 'in_progress')).resolves.toBeNull();
        expect(doubles.set).not.toHaveBeenCalled();
        expect(doubles.jobs.size).toBe(0);
    });

    it.each(['succeeded', 'failed'])('終端 %s に遅れた観測を書かない', async status => {
        const before = makeJob({ status, upstreamStatus: 'completed', statusCheckedAt: NOW_MS - 1000 });
        doubles.jobs.set(JOB_PATH, before);
        await expect(recordUpstreamObservation(JOB_ID, 'in_progress')).resolves.toMatchObject({
            status, upstreamStatus: 'completed', statusCheckedAtMs: NOW_MS - 1000,
        });
        expect(doubles.set).not.toHaveBeenCalled();
        expect(doubles.jobs.get(JOB_PATH)).toBe(before);
    });

    it.each(['in_progress', 'failed'] as const)('completed 観測後の %s で逆戻り・鮮度更新をしない', async upstreamStatus => {
        const before = makeJob({ upstreamStatus: 'completed', statusCheckedAt: NOW_MS - 1000 });
        doubles.jobs.set(JOB_PATH, before);
        await expect(recordUpstreamObservation(JOB_ID, upstreamStatus)).resolves.toMatchObject({
            upstreamStatus: 'completed', statusCheckedAtMs: NOW_MS - 1000,
        });
        expect(doubles.set).not.toHaveBeenCalled();
        expect(doubles.jobs.get(JOB_PATH)).toBe(before);
    });

    it('未知の状態で有効観測を置き換えない', async () => {
        doubles.jobs.set(JOB_PATH, makeJob({ upstreamStatus: 'in_progress', statusCheckedAt: NOW_MS - 1000 }));
        await expect(recordUpstreamObservation(JOB_ID, 'Unknown' as GeminiInteractionStatus)).resolves.toMatchObject({
            upstreamStatus: 'in_progress', statusCheckedAtMs: NOW_MS - 1000,
        });
        expect(doubles.set).not.toHaveBeenCalled();
    });

    it('観測が重なっても completed を in_progress に戻さない', async () => {
        doubles.jobs.set(JOB_PATH, makeJob());
        await Promise.all([recordUpstreamObservation(JOB_ID, 'completed'), recordUpstreamObservation(JOB_ID, 'in_progress')]);
        expect(doubles.jobs.get(JOB_PATH)?.upstreamStatus).toBe('completed');
        expect(doubles.set).toHaveBeenCalledTimes(1);
    });

    it('観測後も元のリース期限で再取得できる', async () => {
        doubles.jobs.set(JOB_PATH, makeJob({ status: 'finalizing', updatedAt: NOW_MS - FINALIZE_LEASE_MS - 1 }));
        await recordUpstreamObservation(JOB_ID, 'in_progress');
        await expect(claimJobForFinalize(JOB_ID)).resolves.toMatchObject({ status: 'finalizing', updatedAtMs: NOW_MS });
    });
});

describe('getTranscriptionJobByDocId', () => {
    it('docId 単一等値で検索し、該当がなければ null を返す', async () => {
        await expect(getTranscriptionJobByDocId(DOC_ID)).resolves.toBeNull();
        expect(doubles.where).toHaveBeenCalledExactlyOnceWith('docId', '==', DOC_ID);
        expect(doubles.queryGet).toHaveBeenCalledTimes(1);
    });

    it('クエリ順によらず createdAt が最新のジョブを採る', async () => {
        doubles.queryGet.mockResolvedValue({ docs: [
            { id: 'synthetic-middle', data: () => makeJob({ createdAt: NOW_MS - 1000 }) },
            { id: 'synthetic-newest', data: () => makeJob({ createdAt: { toMillis: () => NOW_MS } }) },
            { id: 'synthetic-oldest', data: () => makeJob({ createdAt: { toMillis: () => NOW_MS - 2000 } }) },
        ] });
        await expect(getTranscriptionJobByDocId(DOC_ID)).resolves.toMatchObject({
            id: 'synthetic-newest', docId: DOC_ID, createdAtMs: NOW_MS,
        });
    });

    it('壊れたジョブを除外し、有効な一件を返す', async () => {
        doubles.queryGet.mockResolvedValue({ docs: [
            { id: 'synthetic-invalid', data: () => ({ docId: DOC_ID, createdAt: NOW_MS }) },
            { id: JOB_ID, data: () => makeJob() },
        ] });
        await expect(getTranscriptionJobByDocId(DOC_ID)).resolves.toMatchObject({ id: JOB_ID, docId: DOC_ID });
    });
});

describe('updateTranscriptionJob の非終端更新', () => {
    it.each(['running', 'finalizing'] as const)('%s への通常更新は updatedAt を更新する', async status => {
        doubles.jobs.set(JOB_PATH, makeJob({ status: 'finalizing' }));
        await updateTranscriptionJob(JOB_ID, { status });
        expect(doubles.set).toHaveBeenCalledExactlyOnceWith(
            { id: JOB_PATH }, { status, updatedAt: 'SERVER_TS' }, { merge: true },
        );
        await expect(getTranscriptionJob(JOB_ID)).resolves.toMatchObject({ status, updatedAtMs: NOW_MS });
    });

    it.each([undefined, 'succeeded', 'failed'])('遅い running への解放は %s のジョブを復活させない', async status => {
        if (status !== undefined) doubles.jobs.set(JOB_PATH, makeJob({ status }));
        const before = new Map(doubles.jobs);
        await updateTranscriptionJob(JOB_ID, { status: 'running' });
        expect(doubles.set).not.toHaveBeenCalled();
        expect(doubles.jobs).toEqual(before);
    });
});

describe('claimJobForFinalize', () => {
    it('running を finalizing に変更し、更新後のジョブを返す', async () => {
        doubles.jobs.set(JOB_PATH, makeJob());
        await expect(claimJobForFinalize(JOB_ID)).resolves.toEqual({
            id: JOB_ID,
            ownerId: 'synthetic-owner',
            ownerType: 'user',
            docId: 'synthetic-document',
            provider: 'gemini',
            geminiInteractionId: 'interactions/synthetic-1',
            geminiFileName: 'files/synthetic-1',
            status: 'finalizing',
            audioSec: 120,
            storagePath: 'audio/synthetic-owner/audio.mp3',
            promptName: '全文文字起こし',
            createdAtMs: NOW_MS - 60_000,
            updatedAtMs: NOW_MS,
        });
    });

    it('並行した 2 リクエストのうち 1 つだけ確定権を得る', async () => {
        doubles.jobs.set(JOB_PATH, makeJob());
        const jobs = await Promise.all([claimJobForFinalize(JOB_ID), claimJobForFinalize(JOB_ID)]);
        expect(jobs.filter(job => job !== null)).toHaveLength(1);
        expect(jobs.filter(job => job === null)).toHaveLength(1);
    });
});

describe('commitTerminalOutcome', () => {
    beforeEach(() => {
        doubles.jobs.set(JOB_PATH, makeJob({ status: 'finalizing', updatedAt: { toMillis: () => NOW_MS } }));
        doubles.jobs.set(DOC_PATH, makeDocument());
    });

    it('文書とジョブを同じトランザクションで更新し、review 無しでは transcriptReview キーを書かない', async () => {
        await expect(commitTerminalOutcome(terminalParams(successOutcome))).resolves.toBe('committed');
        expect(doubles.set).toHaveBeenNthCalledWith(1, { id: DOC_PATH }, {
            transcription: successOutcome.transcription,
            generatedByModel: successOutcome.generatedByModel,
            status: 'completed',
            processingProgress: 'SERVER_DELETE',
            updatedAt: 'SERVER_TS',
        }, { merge: true });
        expect(doubles.set).toHaveBeenNthCalledWith(2, { id: JOB_PATH }, {
            status: 'succeeded', speakers: 0, updatedAt: 'SERVER_TS',
        }, { merge: true });
        expect(doubles.jobs.get(DOC_PATH)).not.toHaveProperty('transcriptReview');
    });

    it('review 付きでも文書全体が 1MiB を超えるときは本文優先で保存する', async () => {
        doubles.jobs.set(DOC_PATH, makeDocument({ title: 'a'.repeat(1_040_000) }));
        await expect(commitTerminalOutcome(terminalParams(reviewOutcome))).resolves.toBe('committed');
        const docWrite = doubles.set.mock.calls.find((call) => call[0].id === DOC_PATH)?.[1] as Record<string, unknown>;
        expect(docWrite).toMatchObject({ transcription: successOutcome.transcription, status: 'completed' });
        expect(docWrite).not.toHaveProperty('transcriptReview');
    });

    it('失敗でも文書を消さず理由本文を残し、ジョブも同じトランザクションで失敗にする（qualityFailure 未指定時はキーを書かない）', async () => {
        await expect(commitTerminalOutcome(terminalParams(failureOutcome))).resolves.toBe('committed');
        expect(doubles.jobs.get(DOC_PATH)).toMatchObject({
            status: 'failed', transcription: expect.stringContaining(failureOutcome.reason),
        });
        expect(doubles.jobs.get(JOB_PATH)).toMatchObject({ status: 'failed', error: failureOutcome.reason });
        const jobWrite = doubles.set.mock.calls.find((call) => call[0].id === JOB_PATH)?.[1] as Record<string, unknown>;
        expect(jobWrite).not.toHaveProperty('qualityFailure');
    });

    it('🔴 品質ゲート失敗の診断メトリクス qualityFailure を transcriptionJobs のみに保存し、transcriptions 文書には混ぜない', async () => {
        const qualityFailure: QualityFailureDiagnostics = {
            failedGates: ['G4'],
            warnedGates: ['G8'],
            charCount: 12000,
            unitCount: 2800,
            uniqueUnitRatio: 0.4175,
            minWindowUniqueUnitRatio: 0.01,
            maxConsecutiveUnits: 2,
            compressionRatio: 5.22,
            outOfRangeAnnotationCount: 1,
            wordCount: 9500,
            droppedWords: 0,
            audioSec: 4813.76,
        };
        await expect(commitTerminalOutcome(terminalParams({
            kind: 'failed',
            reason: '反復崩壊',
            qualityFailure,
        }))).resolves.toBe('committed');

        const docWrite = doubles.set.mock.calls.find((call) => call[0].id === DOC_PATH)?.[1] as Record<string, unknown>;
        const jobWrite = doubles.set.mock.calls.find((call) => call[0].id === JOB_PATH)?.[1] as Record<string, unknown>;
        expect(docWrite).not.toHaveProperty('qualityFailure');
        expect(jobWrite.qualityFailure).toEqual(qualityFailure);

        // Firestore 互換: 書き込みペイロードのどこにも undefined が混入しない
        const assertNoUndefined = (value: unknown): void => {
            expect(value).not.toBeUndefined();
            if (Array.isArray(value)) {
                value.forEach(assertNoUndefined);
            } else if (value && typeof value === 'object') {
                for (const v of Object.values(value)) assertNoUndefined(v);
            }
        };
        assertNoUndefined(jobWrite);

        await expect(getTranscriptionJob(JOB_ID)).resolves.toMatchObject({
            status: 'failed',
            error: '反復崩壊',
            qualityFailure,
        });
    });

    it('🔴 Firestore 対策: undefined・NaN・Infinity や未許可キー（本文・ファイル名等）が渡っても安全に正規化し排除する', async () => {
        const dirty = {
            failedGates: ['G2', 'INVALID_GATE'],
            warnedGates: undefined,
            charCount: Number.NaN,
            unitCount: undefined,
            uniqueUnitRatio: undefined,
            minWindowUniqueUnitRatio: Number.POSITIVE_INFINITY,
            maxConsecutiveUnits: Number.NEGATIVE_INFINITY,
            compressionRatio: Number.NaN,
            outOfRangeAnnotationCount: undefined,
            wordCount: 0,
            droppedWords: undefined,
            audioSec: 120,
            text: '秘匿すべき本文',
            fileName: 'secret.mp3',
        } as unknown as QualityFailureDiagnostics;

        const sanitized = sanitizeQualityFailureDiagnostics(dirty as Partial<QualityFailureDiagnostics> & Record<string, unknown>);
        expect(sanitized).toEqual({
            failedGates: ['G2'],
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
            audioSec: 120,
        });
        expect(sanitized).not.toHaveProperty('text');
        expect(sanitized).not.toHaveProperty('fileName');
        for (const v of Object.values(sanitized)) expect(v).not.toBeUndefined();

        await expect(commitTerminalOutcome(terminalParams({
            kind: 'failed',
            reason: '空出力',
            qualityFailure: dirty,
        }))).resolves.toBe('committed');
        const jobWrite = doubles.set.mock.calls.find((call) => call[0].id === JOB_PATH)?.[1] as Record<string, unknown>;
        expect(jobWrite.qualityFailure).toEqual(sanitized);
    });
});
