/**
 * 非同期文字起こしの**ジョブ状態**を Firestore `transcriptionJobs/{jobId}` に持つ。
 *
 * 🔴 なぜ永続化するか（設計 §7.2・L5-#5 の指摘）: ジョブ状態がブラウザのメモリにしか無いと、
 *    タブを閉じる/リロード/スリープで全損し、再開は再提出（再課金）になる。
 *    `gemini-transcribe-1` (`background: true`) は Google 側で非同期に走るので、
 *    状態をサーバに持てば**タブ非依存**で完了を拾える。
 *
 * 🔴 このコレクションはサーバ (サービスアカウントの権限・Firestore REST) だけが書く。クライアントは status API 経由で読む。
 *    Firestore ルールでクライアントの直接読み書きは禁止する（`firestore.rules`）。
 */
import {
    FieldValue, getFirestoreRest, type DocumentData, type FirestoreRestClient,
} from './google/firestoreRest';
import { TRANSCRIPTIONS_COLLECTION, type TranscriptionDocStatus } from './transcriptionDocument';
import { createLogger } from '@/lib/logger';
import {
    isKnownInteractionStatus,
    isTerminalInteractionStatus,
    type GeminiInteractionStatus,
} from '@/lib/transcribeApiContract';
import type { TranscriptReview } from '@/lib/transcriptReviewContract';
import type { QualityGateId } from '@/lib/transcriptQuality';

const logger = createLogger('server/transcriptionJob');

export const TRANSCRIPTION_JOBS_COLLECTION = 'transcriptionJobs';

/**
 * Firestore の 1 文書上限（1 MiB）と、その手前で確保する余白。
 */
const FIRESTORE_DOC_LIMIT_BYTES = 1024 * 1024;
const DOC_WRITE_MARGIN_BYTES = 32 * 1024;

/**
 * 本文だけで 1 文書上限を超えるとき、末尾を省いて保存する旨の断り。
 */
const TRANSCRIPT_TRUNCATION_NOTICE =
    '\n\n---\n（この文字起こしは長すぎて全文を保存できなかったため、ここまでを保存しました。'
    + '全文が必要な場合は、録音を分割してから再度お試しください。）';

/**
 * UTF-8 バイト数で maxBytes 以下に収まる最大の前置きを返す。可能なら行境界（改行）で切る。
 * 多バイト文字を途中で割らない（割れた末尾は継続バイトを後退して落とす）。
 */
function truncateUtf8AtLine(text: string, maxBytes: number): string {
    const buf = Buffer.from(text, 'utf8');
    if (buf.length <= maxBytes) return text;
    let cut = Math.max(0, Math.min(maxBytes, buf.length));
    while (cut > 0 && (buf[cut] & 0xc0) === 0x80) cut--;
    let sliced = buf.subarray(0, cut).toString('utf8');
    const lastNewline = sliced.lastIndexOf('\n');
    if (lastNewline > 0) sliced = sliced.slice(0, lastNewline);
    return sliced;
}

/**
 * `finalizing` は確定処理中の一時状態（内部用）。
 * 🔴 並行に status が 2 回叩かれても確定を 1 回にするための CAS ロック（設計 §3.7・冪等性）。
 *    利用者向けの公開ステータスは running / succeeded / failed の 3 値だけ（finalizing は running 相当に見せる）。
 */
export type TranscriptionJobStatus = 'running' | 'finalizing' | 'succeeded' | 'failed';

/** finalizing のまま放置されたジョブ（確定中にプロセスが落ちた等）を再確定できるようにするリース期限 */
export const FINALIZE_LEASE_MS = 3 * 60 * 1000;

export type TranscriptionJobProvider = 'gemini' | 'legacy_azure';

/**
 * 品質ゲート不合格時に `transcriptionJobs/{jobId}.qualityFailure` へ保存する診断メトリクス。
 * 🔴 顧客データ保護: 本文・ファイル名・個人情報・自由記述テキストは一切含めず、
 *    ゲート ID 配列と有限数値 / null だけを保存する。
 * 🔴 Firestore は `undefined` を拒否するため、保存前に必ず `sanitizeQualityFailureDiagnostics` を通す。
 */
export interface QualityFailureDiagnostics {
    failedGates: QualityGateId[];
    warnedGates: QualityGateId[];
    charCount: number;
    unitCount: number;
    uniqueUnitRatio: number | null;
    minWindowUniqueUnitRatio: number | null;
    maxConsecutiveUnits: number;
    compressionRatio: number | null;
    outOfRangeAnnotationCount: number;
    wordCount: number;
    droppedWords: number;
    audioSec: number;
}

const VALID_QUALITY_GATE_IDS = new Set<QualityGateId>(['G1', 'G2', 'G3', 'G4', 'G5', 'G6', 'G7', 'G8']);

const toFiniteNumber = (value: unknown, fallback = 0): number =>
    typeof value === 'number' && Number.isFinite(value) ? value : fallback;

const toNullableFiniteNumber = (value: unknown): number | null =>
    typeof value === 'number' && Number.isFinite(value) ? value : null;

const toQualityGateIds = (value: unknown): QualityGateId[] =>
    Array.isArray(value)
        ? value.filter((item): item is QualityGateId =>
            typeof item === 'string' && VALID_QUALITY_GATE_IDS.has(item as QualityGateId))
        : [];

/**
 * Firestore 書き込み前に `undefined`・`NaN`・`Infinity`・未許可キーを確実に排除する。
 * 本文・ファイル名・個人情報が構造的型付け等で混入しても、許可した 12 項目だけを明示的に複製する。
 */
export function sanitizeQualityFailureDiagnostics(
    input: Partial<QualityFailureDiagnostics> & Record<string, unknown>,
): QualityFailureDiagnostics {
    return {
        failedGates: toQualityGateIds(input.failedGates),
        warnedGates: toQualityGateIds(input.warnedGates),
        charCount: toFiniteNumber(input.charCount),
        unitCount: toFiniteNumber(input.unitCount),
        uniqueUnitRatio: toNullableFiniteNumber(input.uniqueUnitRatio),
        minWindowUniqueUnitRatio: toNullableFiniteNumber(input.minWindowUniqueUnitRatio),
        maxConsecutiveUnits: toFiniteNumber(input.maxConsecutiveUnits),
        compressionRatio: toNullableFiniteNumber(input.compressionRatio),
        outOfRangeAnnotationCount: toFiniteNumber(input.outOfRangeAnnotationCount),
        wordCount: toFiniteNumber(input.wordCount),
        droppedWords: toFiniteNumber(input.droppedWords),
        audioSec: toFiniteNumber(input.audioSec),
    };
}

const parseQualityFailure = (raw: unknown): QualityFailureDiagnostics | undefined => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
    return sanitizeQualityFailureDiagnostics(raw as Record<string, unknown>);
};

export interface TranscriptionJob {
    id: string;
    ownerId: string;
    ownerType: 'guest' | 'user';
    /** 先に作っておく文書の ID。完了時にここへ本文を書き込む */
    docId: string;
    /** どのエンジンで提出されたジョブか（移行前の旧 Azure ジョブを識別するため） */
    provider: TranscriptionJobProvider;
    /** Gemini Interactions API の interaction ID（新規ジョブは常に保持） */
    geminiInteractionId?: string;
    /** Gemini Files API のアップロード済みファイル名 `files/<id>`（完了・失敗後に削除するため保持） */
    geminiFileName?: string;
    /** 移行前の旧 Azure ジョブ参照 URL（新規では書かない・読取互換のみ） */
    legacyAzureSelfUrl?: string;
    status: TranscriptionJobStatus;
    audioSec: number;
    storagePath: string;
    promptName: string;
    /** 失敗理由（利用者にも記録にも残す） */
    error?: string;
    /** 品質ゲート不合格時の診断メトリクス（サーバ側診断専用・クライアント応答には含めない） */
    qualityFailure?: QualityFailureDiagnostics;
    /** 話者数（話者分離 OFF の `gemini-transcribe-1` では 0） */
    speakers?: number;
    createdAtMs: number;
    updatedAtMs: number;
    /**
     * 上流完了後の結果取り込み（解析・整形）に失敗した回数。
     * 🔴 一時失敗で永久 failed にしないための再試行回数。上限は status route が持つ。
     */
    importFailureCount?: number;
    /** 最後に取得した有効な Gemini Interaction 状態。内部の finalizing とは区別する。 */
    upstreamStatus?: GeminiInteractionStatus;
    /** 有効観測のサーバ時刻。updatedAt のリース時計には使わない。 */
    statusCheckedAtMs?: number;
}

export interface CreateTranscriptionJobInput {
    ownerId: string;
    ownerType: 'guest' | 'user';
    docId: string;
    geminiInteractionId: string;
    geminiFileName?: string;
    audioSec: number;
    storagePath: string;
    promptName: string;
}

export type TerminalOutcome =
    | {
        kind: 'succeeded';
        transcription: string;
        generatedByModel: string;
        speakers: number;
        /** 要確認候補（旧 Azure 互換のために型を残す。`gemini-transcribe-1` では省略し書かない） */
        review?: TranscriptReview;
    }
    | {
        kind: 'failed';
        reason: string;
        /** 品質ゲート不合格時の診断メトリクス（本文・ファイル名・個人情報は含めない） */
        qualityFailure?: QualityFailureDiagnostics;
    };

const db = (): FirestoreRestClient => getFirestoreRest();

const toMs = (v: unknown): number => {
    try {
        const ms = v && typeof v === 'object' && typeof (v as { toMillis?: () => number }).toMillis === 'function'
            ? (v as { toMillis: () => number }).toMillis()
            : v;
        return typeof ms === 'number' && Number.isFinite(ms) && ms > 0 ? ms : 0;
    } catch {
        return 0;
    }
};

const parseJob = (id: string, data: DocumentData | undefined): TranscriptionJob | null => {
    if (!data || typeof data.docId !== 'string') return null;

    const geminiInteractionId = typeof data.geminiInteractionId === 'string' && data.geminiInteractionId
        ? data.geminiInteractionId
        : undefined;
    const legacyAzureSelfUrl = typeof data.azureSelfUrl === 'string' && data.azureSelfUrl
        ? data.azureSelfUrl
        : undefined;
    if (!geminiInteractionId && !legacyAzureSelfUrl) return null;

    const provider: TranscriptionJobProvider = geminiInteractionId ? 'gemini' : 'legacy_azure';
    const statusCheckedAtMs = toMs(data.statusCheckedAt) || toMs(data.azureStatusCheckedAt);
    const qualityFailure = parseQualityFailure(data.qualityFailure);

    return {
        id,
        ownerId: String(data.ownerId ?? ''),
        ownerType: data.ownerType === 'user' ? 'user' : 'guest',
        docId: data.docId,
        provider,
        ...(geminiInteractionId !== undefined && { geminiInteractionId }),
        ...(typeof data.geminiFileName === 'string' && data.geminiFileName && { geminiFileName: data.geminiFileName }),
        ...(legacyAzureSelfUrl !== undefined && { legacyAzureSelfUrl }),
        status: (['running', 'finalizing', 'succeeded', 'failed'] as const).includes(data.status) ? data.status : 'running',
        audioSec: typeof data.audioSec === 'number' ? data.audioSec : 0,
        storagePath: String(data.storagePath ?? ''),
        promptName: String(data.promptName ?? ''),
        ...(typeof data.error === 'string' && { error: data.error }),
        ...(qualityFailure !== undefined && { qualityFailure }),
        ...(typeof data.speakers === 'number' && { speakers: data.speakers }),
        ...(typeof data.importFailureCount === 'number' && Number.isFinite(data.importFailureCount)
            && { importFailureCount: data.importFailureCount }),
        createdAtMs: toMs(data.createdAt),
        updatedAtMs: toMs(data.updatedAt),
        ...(isKnownInteractionStatus(data.upstreamStatus) && { upstreamStatus: data.upstreamStatus }),
        ...(statusCheckedAtMs > 0 && { statusCheckedAtMs }),
    };
};

/** ジョブを作る。ID は Firestore の自動採番を使う。 */
export async function createTranscriptionJob(input: CreateTranscriptionJobInput): Promise<string> {
    const ref = db().collection(TRANSCRIPTION_JOBS_COLLECTION).doc();
    const { geminiFileName, ...rest } = input;
    await ref.set({
        ...rest,
        provider: 'gemini' satisfies TranscriptionJobProvider,
        ...(geminiFileName !== undefined && { geminiFileName }),
        status: 'running' satisfies TranscriptionJobStatus,
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
    });
    logger.info('文字起こしジョブを登録', { jobId: ref.id, ownerType: input.ownerType, audioSec: input.audioSec });
    return ref.id;
}

export async function getTranscriptionJob(jobId: string): Promise<TranscriptionJob | null> {
    const snap = await db().collection(TRANSCRIPTION_JOBS_COLLECTION).doc(jobId).get();
    return parseJob(jobId, snap.exists ? snap.data() : undefined);
}

/**
 * 有効な上流（Gemini Interactions API）観測だけを保存する。
 * 進捗確認で finalizing のリース時計 updatedAt を延ばさない。
 * 遅延したリクエストが終端状態や既に得た終端観測を巻き戻すことも防ぐ。
 */
export async function recordUpstreamObservation(
    jobId: string,
    upstreamStatus: GeminiInteractionStatus,
): Promise<TranscriptionJob | null> {
    const firestore = db();
    const ref = firestore.collection(TRANSCRIPTION_JOBS_COLLECTION).doc(jobId);
    return firestore.runTransaction(async tx => {
        const snap = await tx.get(ref);
        const job = parseJob(jobId, snap.exists ? snap.data() : undefined);
        if (!job || job.status === 'succeeded' || job.status === 'failed' || !isKnownInteractionStatus(upstreamStatus)) {
            return job;
        }
        if (isTerminalInteractionStatus(job.upstreamStatus) && job.upstreamStatus !== upstreamStatus) {
            return job;
        }

        tx.set(ref, { upstreamStatus, statusCheckedAt: FieldValue.serverTimestamp() }, { merge: true });
        return { ...job, upstreamStatus, statusCheckedAtMs: Date.now() };
    });
}

/** jobId 未付与の既存文書も、docId から最新のジョブを引けるようにする。 */
export async function getTranscriptionJobByDocId(docId: string): Promise<TranscriptionJob | null> {
    const snapshot = await db().collection(TRANSCRIPTION_JOBS_COLLECTION).where('docId', '==', docId).get();
    let latest: TranscriptionJob | null = null;
    for (const doc of snapshot.docs) {
        const job = parseJob(doc.id, doc.data());
        if (job && (!latest || job.createdAtMs > latest.createdAtMs)) latest = job;
    }
    return latest;
}

/** 確定権を取得する。処理中のリースが切れた場合だけ、別リクエストで再取得できる。 */
export async function claimJobForFinalize(jobId: string): Promise<TranscriptionJob | null> {
    const firestore = db();
    const ref = firestore.collection(TRANSCRIPTION_JOBS_COLLECTION).doc(jobId);
    return firestore.runTransaction(async tx => {
        const snap = await tx.get(ref);
        const job = parseJob(jobId, snap.exists ? snap.data() : undefined);
        if (!job || job.status === 'succeeded' || job.status === 'failed') return null;

        const nowMs = Date.now();
        if (job.status === 'finalizing' && nowMs - job.updatedAtMs <= FINALIZE_LEASE_MS) return null;

        tx.update(ref, { status: 'finalizing', updatedAt: FieldValue.serverTimestamp() });
        return { ...job, status: 'finalizing', updatedAtMs: nowMs };
    });
}

/** 文書とジョブを同時に終端化する。失敗時は両方の更新を取り消し、リース切れ後に再確定できる。 */
export async function commitTerminalOutcome(params: {
    jobId: string;
    docId: string;
    expectedOwnerId: string;
    outcome: TerminalOutcome;
}): Promise<'committed' | 'not_owner'> {
    const { jobId, docId, expectedOwnerId, outcome } = params;
    const firestore = db();
    const jobRef = firestore.collection(TRANSCRIPTION_JOBS_COLLECTION).doc(jobId);
    const docRef = firestore.collection(TRANSCRIPTIONS_COLLECTION).doc(docId);
    return firestore.runTransaction(async tx => {
        const jobSnap = await tx.get(jobRef);
        if (!jobSnap.exists || jobSnap.data()?.status !== 'finalizing') return 'not_owner';

        const docSnap = await tx.get(docRef);
        const doc = docSnap.data();
        const updatedAt = FieldValue.serverTimestamp();
        if (!docSnap.exists) {
            logger.warn('削除済みの文書の終端更新をスキップ', { docId });
        } else if (doc?.ownerId !== expectedOwnerId) {
            logger.warn('所有者が異なる文書の終端更新をスキップ', { docId });
        } else if (doc.status !== 'processing') {
            logger.warn('処理中でない文書の終端更新をスキップ', { docId });
        } else if (doc.jobId !== undefined && doc.jobId !== jobId) {
            logger.warn('ジョブが異なる文書の終端更新をスキップ', { docId });
        } else if (outcome.kind === 'succeeded') {
            const budget = FIRESTORE_DOC_LIMIT_BYTES - DOC_WRITE_MARGIN_BYTES;
            const projectedBytes = (body: string, review: TranscriptReview | undefined): number => {
                const projected: Record<string, unknown> = {
                    ...doc,
                    transcription: body,
                    generatedByModel: outcome.generatedByModel,
                    status: 'completed',
                    ...(review !== undefined && { transcriptReview: review }),
                };
                delete projected.processingProgress;
                return Buffer.byteLength(JSON.stringify(projected), 'utf8');
            };

            let reviewToWrite = outcome.review;
            let transcriptionToWrite = outcome.transcription;
            if (reviewToWrite !== undefined && projectedBytes(transcriptionToWrite, reviewToWrite) > budget) {
                logger.warn('文書全体が保存上限に近いため要確認データを省いて本文だけ保存', { docId });
                reviewToWrite = undefined;
            }
            const overheadBytes = projectedBytes('', undefined);
            if (overheadBytes < budget && projectedBytes(transcriptionToWrite, undefined) > budget) {
                let maxBodyBytes = Math.max(
                    0, budget - overheadBytes - Buffer.byteLength(TRANSCRIPT_TRUNCATION_NOTICE, 'utf8'));
                transcriptionToWrite = truncateUtf8AtLine(outcome.transcription, maxBodyBytes) + TRANSCRIPT_TRUNCATION_NOTICE;
                while (maxBodyBytes > 0 && projectedBytes(transcriptionToWrite, undefined) > budget) {
                    maxBodyBytes = Math.floor(maxBodyBytes * 0.9);
                    transcriptionToWrite = truncateUtf8AtLine(outcome.transcription, maxBodyBytes) + TRANSCRIPT_TRUNCATION_NOTICE;
                }
                reviewToWrite = undefined;
                logger.warn('本文が保存上限を超えるため末尾を省いて保存', { docId });
            } else if (overheadBytes >= budget) {
                logger.warn('本文以外のフィールドだけで保存上限を超えている（本文の切り詰めでは収まらない）', { docId });
            }
            tx.set(docRef, {
                transcription: transcriptionToWrite,
                generatedByModel: outcome.generatedByModel,
                ...(reviewToWrite !== undefined && { transcriptReview: reviewToWrite }),
                status: 'completed' satisfies TranscriptionDocStatus,
                processingProgress: FieldValue.delete(),
                updatedAt,
            }, { merge: true });
        } else {
            tx.set(docRef, {
                transcription: `文字起こしに失敗しました。\n\n理由: ${outcome.reason}\n\nお手数ですが、もう一度お試しください。`,
                status: 'failed' satisfies TranscriptionDocStatus,
                processingProgress: FieldValue.delete(),
                updatedAt,
            }, { merge: true });
        }

        tx.set(jobRef, outcome.kind === 'succeeded' ? {
            status: 'succeeded' satisfies TranscriptionJobStatus,
            speakers: outcome.speakers,
            updatedAt,
        } : {
            status: 'failed' satisfies TranscriptionJobStatus,
            error: outcome.reason,
            ...(outcome.qualityFailure !== undefined && {
                qualityFailure: sanitizeQualityFailureDiagnostics(
                    outcome.qualityFailure as Partial<QualityFailureDiagnostics> & Record<string, unknown>,
                ),
            }),
            updatedAt,
        }, { merge: true });
        return 'committed';
    });
}

export async function updateTranscriptionJob(
    jobId: string,
    patch: Partial<Pick<TranscriptionJob, 'status' | 'error' | 'speakers' | 'importFailureCount'>>,
): Promise<void> {
    const firestore = db();
    const ref = firestore.collection(TRANSCRIPTION_JOBS_COLLECTION).doc(jobId);
    if (patch.status === 'running' || patch.status === 'finalizing') {
        await firestore.runTransaction(async tx => {
            const snap = await tx.get(ref);
            const status = snap.data()?.status;
            if (!snap.exists || status === 'succeeded' || status === 'failed') return;
            tx.set(ref, { ...patch, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
        });
        return;
    }
    await ref.set(
        { ...patch, updatedAt: FieldValue.serverTimestamp() },
        { merge: true },
    );
}
