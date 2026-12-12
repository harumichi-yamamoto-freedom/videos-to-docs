/**
 * サーバ側の Firestore REST 層 (`src/server/google/firestoreRest.ts`) を、Firestore エミュレータに当てる実測テスト。
 *
 * 単体テスト (`src/server/google/firestoreRest.test.ts`) は「どんな要求を送るか」を確かめる。
 * ここでは、その要求を**本物の Firestore の意味論**で受けたときに期待どおりになることを確かめる:
 *   - 前提条件 (`exists=false` で二重作成が 409 になる)
 *   - `updateMask` + サーバ時刻 (`REQUEST_TIME`) + 項目の削除
 *   - トランザクション内の読み取り (`documents:batchGet` + `transaction`) とコミット
 *   - 🔴 確定権の排他: `claimJobForFinalize` を同時に呼んでも、成功は 1 回だけ (CAS)。
 *     Vercel と Cloudflare Workers が並行で動く移行期間に、二重確定を防ぐ要。
 *
 * サーバは `Authorization: Bearer owner` で繋ぐので、セキュリティルールは通らない (Admin SDK と同じ管理者権限)。
 * 実行: `npm run test:rules` (rules-tests と同じ枠で、エミュレータの下で走る)。
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { EMULATOR_HOST, EMULATOR_PORT, emulatorUp } from './emulator';

vi.mock('@/lib/logger', () => ({
    createLogger: () => ({ debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }),
}));

import { resetGoogleConfigCacheForTests } from '@/server/google/config';
import {
    FieldValue, FirestoreRestError, getFirestoreRest, Timestamp,
} from '@/server/google/firestoreRest';
import { consumeGuestRateLimit, consumeRateLimit } from '@/server/rateLimit';
import {
    attachJobToDocument, createProcessingDocument, TRANSCRIPTIONS_COLLECTION, writeProcessingProgress,
} from '@/server/transcriptionDocument';
import {
    claimJobForFinalize,
    commitTerminalOutcome,
    createTranscriptionJob,
    getTranscriptionJob,
    getTranscriptionJobByDocId,
    recordUpstreamObservation,
    TRANSCRIPTION_JOBS_COLLECTION,
    updateTranscriptionJob,
} from '@/server/transcriptionJob';

/** 他のテストファイルの clearFirestore() に消されないよう、このファイル専用のプロジェクトを使う */
const PROJECT_ID = 'demo-vtd-server-rest';
const EMULATOR = `${EMULATOR_HOST}:${EMULATOR_PORT}`;
const OWNER_ID = 'synthetic-owner';
const env = { ...process.env };

const clearDatabase = async (): Promise<void> => {
    const response = await fetch(
        `http://${EMULATOR}/emulator/v1/projects/${PROJECT_ID}/databases/(default)/documents`, { method: 'DELETE' });
    if (!response.ok) throw new Error(`エミュレータのデータを消せない: HTTP ${response.status}`);
};

describe.skipIf(!emulatorUp)('サーバの Firestore REST 層 (エミュレータ実測)', () => {
    const db = getFirestoreRest();

    beforeAll(() => {
        process.env.FIRESTORE_EMULATOR_HOST = EMULATOR;
        process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID = PROJECT_ID;
        for (const name of ['FIREBASE_SERVICE_ACCOUNT_JSON', 'FIREBASE_CLIENT_EMAIL', 'FIREBASE_PRIVATE_KEY']) {
            delete process.env[name];
        }
        resetGoogleConfigCacheForTests();
    });

    afterAll(() => {
        process.env = { ...env };
        resetGoogleConfigCacheForTests();
    });

    beforeEach(async () => {
        await clearDatabase();
    });

    describe('REST 層の疎通', () => {
        it('無いときだけ作る: 2 回目は 409 ALREADY_EXISTS (二重作成の防止)', async () => {
            const ref = db.doc('restProbe/create-once');
            await ref.create({ n: 1 });
            const error = await ref.create({ n: 2 }).catch(e => e);
            expect(error).toBeInstanceOf(FirestoreRestError);
            expect(error).toMatchObject({ status: 'ALREADY_EXISTS', httpStatus: 409, code: 6 });
            expect((await ref.get()).data()).toEqual({ n: 1 });
        });

        it('値の往復: 整数・小数・真偽・null・文字列・入れ子・配列・時刻', async () => {
            const ref = db.collection('restProbe').doc();
            expect(ref.id).toMatch(/^[A-Za-z0-9]{20}$/);
            const data = {
                integer: 1_800_000_000_000,
                negative: -3,
                double: 0.125,
                flag: false,
                nothing: null,
                text: '日本語の文字列',
                nested: { stage: 'transcribing', deep: { list: [1, 'two', { three: 3.5 }], empty: {} } },
                emptyList: [],
                when: Timestamp.fromMillis(1_800_000_000_123),
                date: new Date(1_800_000_000_456),
                'key-with-hyphen': 'ok',
            };
            await ref.set(data);
            const snapshot = await ref.get();
            expect(snapshot.exists).toBe(true);
            expect(snapshot.data()).toEqual({ ...data, date: Timestamp.fromMillis(1_800_000_000_456) });
            expect(snapshot.createTime).toBeInstanceOf(Timestamp);
        });

        it('無い文書は exists=false', async () => {
            const snapshot = await db.doc('restProbe/missing').get();
            expect(snapshot.exists).toBe(false);
            expect(snapshot.data()).toBeUndefined();
        });

        it('set (merge): 渡した項目だけを書き換え、サーバ時刻を入れ、項目を消す', async () => {
            const ref = db.doc('restProbe/merge');
            await ref.set({ keep: 'as-is', remove: 'gone soon', progress: { stage: 'checking', audioSec: 600 } });
            const before = Date.now();
            await ref.set({
                status: 'completed',
                remove: FieldValue.delete(),
                progress: { stage: 'importing', observedAt: FieldValue.serverTimestamp() },
                updatedAt: FieldValue.serverTimestamp(),
            }, { merge: true });

            const data = (await ref.get()).data()!;
            expect(data.keep).toBe('as-is');
            expect(data.status).toBe('completed');
            expect('remove' in data).toBe(false);
            // 入れ子の map は葉だけを書き換える (同じ map の他の項目 audioSec は残る)
            expect(data.progress.stage).toBe('importing');
            expect(data.progress.audioSec).toBe(600);
            expect(data.progress.observedAt).toBeInstanceOf(Timestamp);
            expect(data.updatedAt).toBeInstanceOf(Timestamp);
            expect(Math.abs(data.updatedAt.toMillis() - before)).toBeLessThan(60_000);
        });

        it('set (merge なし): 文書を丸ごと置き換える', async () => {
            const ref = db.doc('restProbe/replace');
            await ref.set({ a: 1, b: 2 });
            await ref.set({ c: 3, at: FieldValue.serverTimestamp() });
            const data = (await ref.get()).data()!;
            expect(Object.keys(data).sort()).toEqual(['at', 'c']);
        });

        it('update: 在る文書だけを書き換える。無ければ NOT_FOUND', async () => {
            const ref = db.doc('restProbe/update');
            await expect(ref.update({ status: 'x' })).rejects.toMatchObject({ status: 'NOT_FOUND' });
            expect((await ref.get()).exists).toBe(false);

            await ref.set({ status: 'running', other: { a: 1, b: 2 } });
            await ref.update({ status: 'finalizing', 'other.a': 10, updatedAt: FieldValue.serverTimestamp() });
            const data = (await ref.get()).data()!;
            expect(data.status).toBe('finalizing');
            expect(data.other).toEqual({ a: 10, b: 2 });
            expect(data.updatedAt).toBeInstanceOf(Timestamp);
        });

        it('delete', async () => {
            const ref = db.doc('restProbe/delete');
            await ref.set({ a: 1 });
            await ref.delete();
            expect((await ref.get()).exists).toBe(false);
        });

        it('runQuery: 等値の検索と件数上限', async () => {
            await db.doc('restProbe/q1').set({ docId: 'doc-a', n: 1 });
            await db.doc('restProbe/q2').set({ docId: 'doc-b', n: 2 });
            await db.doc('restProbe/q3').set({ docId: 'doc-a', n: 3 });

            const matched = await db.collection('restProbe').where('docId', '==', 'doc-a').get();
            expect(matched.docs.map(doc => doc.id).sort()).toEqual(['q1', 'q3']);
            expect(matched.docs.map(doc => doc.data()?.n).sort()).toEqual([1, 3]);

            const none = await db.collection('restProbe').where('docId', '==', 'doc-none').get();
            expect(none.empty).toBe(true);

            const limited = await db.collection('restProbe').where('docId', '==', 'doc-a').limit(1).get();
            expect(limited.size).toBe(1);
        });

        it('トランザクション: batchGet で読み、コミットで反映する。fn が失敗したら何も書かない', async () => {
            const ref = db.doc('restProbe/tx');
            await ref.set({ count: 1 });

            const next = await db.runTransaction(async tx => {
                const snapshot = await tx.get(ref);
                const count = (snapshot.data()?.count as number) + 1;
                tx.set(ref, { count, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
                return count;
            });
            expect(next).toBe(2);
            expect((await ref.get()).data()?.count).toBe(2);

            await expect(db.runTransaction(async tx => {
                await tx.get(ref);
                tx.set(ref, { count: 99 }, { merge: true });
                throw new Error('synthetic failure');
            })).rejects.toThrow('synthetic failure');
            expect((await ref.get()).data()?.count).toBe(2);
        });

        it('トランザクション: 同時に 8 本の加算を走らせても、取りこぼさない', async () => {
            const ref = db.doc('restProbe/counter');
            await ref.set({ count: 0 });
            await Promise.all(Array.from({ length: 8 }, () => db.runTransaction(async tx => {
                const snapshot = await tx.get(ref);
                tx.set(ref, { count: (snapshot.data()?.count as number) + 1 }, { merge: true });
            })));
            expect((await ref.get()).data()?.count).toBe(8);
        }, 120_000);
    });

    describe('文字起こしジョブ (実物の関数をエミュレータに通す)', () => {
        const createJob = async (): Promise<{ jobId: string; docId: string }> => {
            const docId = await createProcessingDocument({
                ownerId: OWNER_ID, ownerType: 'user', fileName: 'synthetic.mp3', promptName: '全文文字起こし',
                originalFileType: 'audio', audioStoragePath: `audio/${OWNER_ID}/synthetic.mp3`,
            });
            const jobId = await createTranscriptionJob({
                ownerId: OWNER_ID, ownerType: 'user', docId,
                geminiInteractionId: 'interactions/synthetic-1', geminiFileName: 'files/synthetic-1',
                audioSec: 600, storagePath: `audio/${OWNER_ID}/synthetic.mp3`, promptName: '全文文字起こし',
            });
            await attachJobToDocument(docId, jobId, OWNER_ID);
            return { jobId, docId };
        };

        it('作成 → 取得: サーバ時刻が入り、文書とジョブが紐付く', async () => {
            const { jobId, docId } = await createJob();
            const job = await getTranscriptionJob(jobId);
            expect(job).toMatchObject({
                id: jobId, docId, ownerId: OWNER_ID, ownerType: 'user', provider: 'gemini', status: 'running',
                geminiInteractionId: 'interactions/synthetic-1', geminiFileName: 'files/synthetic-1', audioSec: 600,
            });
            expect(Math.abs(job!.createdAtMs - Date.now())).toBeLessThan(60_000);
            expect(job!.updatedAtMs).toBe(job!.createdAtMs);

            const document = (await db.collection(TRANSCRIPTIONS_COLLECTION).doc(docId).get()).data()!;
            expect(document).toMatchObject({ jobId, ownerId: OWNER_ID, status: 'processing', fileName: 'synthetic.mp3' });
            expect(document.createdAt).toBeInstanceOf(Timestamp);

            await expect(getTranscriptionJobByDocId(docId)).resolves.toMatchObject({ id: jobId });
            await expect(getTranscriptionJobByDocId('synthetic-none')).resolves.toBeNull();
            await expect(getTranscriptionJob('synthetic-none')).resolves.toBeNull();
        });

        it('🔴 確定権の排他: claimJobForFinalize を同時に 2 本呼んでも、成功は 1 回だけ', async () => {
            const { jobId } = await createJob();
            const results = await Promise.all([claimJobForFinalize(jobId), claimJobForFinalize(jobId)]);
            const winners = results.filter(result => result !== null);
            expect(winners).toHaveLength(1);
            expect(winners[0]).toMatchObject({ id: jobId, status: 'finalizing' });
            expect((await getTranscriptionJob(jobId))?.status).toBe('finalizing');
            // リースが切れるまでは、後から来た要求も取れない
            await expect(claimJobForFinalize(jobId)).resolves.toBeNull();
        }, 120_000);

        it('🔴 確定権の排他: 5 件のジョブそれぞれに 4 本ずつ同時に呼んでも、各ジョブの成功は 1 回だけ', async () => {
            const jobs = await Promise.all(Array.from({ length: 5 }, () => createJob()));
            const perJob = await Promise.all(jobs.map(({ jobId }) =>
                Promise.all(Array.from({ length: 4 }, () => claimJobForFinalize(jobId)))));
            for (const results of perJob) {
                expect(results.filter(result => result !== null)).toHaveLength(1);
            }
        }, 180_000);

        it('リース (3 分) が切れた finalizing は、別の要求が取り直せる', async () => {
            const { jobId } = await createJob();
            await expect(claimJobForFinalize(jobId)).resolves.not.toBeNull();
            // updatedAt を 4 分前へ戻す (確定中にプロセスが落ちた状態の再現)
            await db.collection(TRANSCRIPTION_JOBS_COLLECTION).doc(jobId)
                .set({ updatedAt: Timestamp.fromMillis(Date.now() - 4 * 60 * 1000) }, { merge: true });
            const results = await Promise.all([claimJobForFinalize(jobId), claimJobForFinalize(jobId)]);
            expect(results.filter(result => result !== null)).toHaveLength(1);
        }, 120_000);

        it('確定: 文書とジョブを同時に終端化し、2 回目は not_owner (二重確定しない)', async () => {
            const { jobId, docId } = await createJob();
            await writeProcessingProgress(docId, OWNER_ID, { jobId, stage: 'transcribing', audioSec: 600 });
            const progress = (await db.collection(TRANSCRIPTIONS_COLLECTION).doc(docId).get()).data()!.processingProgress;
            expect(progress).toMatchObject({ stage: 'transcribing', audioSec: 600 });
            expect(progress.stageObservedAt).toBeInstanceOf(Timestamp);

            await expect(recordUpstreamObservation(jobId, 'completed')).resolves.toMatchObject({ upstreamStatus: 'completed' });
            await expect(claimJobForFinalize(jobId)).resolves.not.toBeNull();

            const outcome = {
                kind: 'succeeded' as const, transcription: '[00:00](#t=0) 合成の文字起こし結果',
                generatedByModel: 'Gemini Transcribe 1', speakers: 0,
            };
            const params = { jobId, docId, expectedOwnerId: OWNER_ID, outcome };
            await expect(commitTerminalOutcome(params)).resolves.toBe('committed');
            await expect(commitTerminalOutcome(params)).resolves.toBe('not_owner');

            const document = (await db.collection(TRANSCRIPTIONS_COLLECTION).doc(docId).get()).data()!;
            expect(document).toMatchObject({
                status: 'completed', transcription: outcome.transcription, generatedByModel: 'Gemini Transcribe 1',
                jobId, ownerId: OWNER_ID, fileName: 'synthetic.mp3',
            });
            // 進捗の投影は消える (FieldValue.delete)
            expect('processingProgress' in document).toBe(false);

            const job = await getTranscriptionJob(jobId);
            expect(job).toMatchObject({ status: 'succeeded', speakers: 0, upstreamStatus: 'completed' });
            expect(job!.statusCheckedAtMs).toBeGreaterThan(0);
            // 終端化したジョブは取り直せず、running へも戻らない
            await expect(claimJobForFinalize(jobId)).resolves.toBeNull();
            await updateTranscriptionJob(jobId, { status: 'running' });
            expect((await getTranscriptionJob(jobId))?.status).toBe('succeeded');
        }, 120_000);

        it('失敗の確定: 理由と診断メトリクスを保存する', async () => {
            const { jobId, docId } = await createJob();
            await claimJobForFinalize(jobId);
            await expect(commitTerminalOutcome({
                jobId, docId, expectedOwnerId: OWNER_ID,
                outcome: {
                    kind: 'failed', reason: '合成の失敗理由',
                    qualityFailure: {
                        failedGates: ['G4'], warnedGates: [], charCount: 10, unitCount: 5, uniqueUnitRatio: 0.5,
                        minWindowUniqueUnitRatio: null, maxConsecutiveUnits: 2, compressionRatio: null,
                        outOfRangeAnnotationCount: 0, wordCount: 5, droppedWords: 0, audioSec: 600,
                    },
                },
            })).resolves.toBe('committed');
            const job = await getTranscriptionJob(jobId);
            expect(job).toMatchObject({
                status: 'failed', error: '合成の失敗理由',
                qualityFailure: { failedGates: ['G4'], uniqueUnitRatio: 0.5, minWindowUniqueUnitRatio: null },
            });
            const document = (await db.collection(TRANSCRIPTIONS_COLLECTION).doc(docId).get()).data()!;
            expect(document.status).toBe('failed');
            expect(document.transcription).toContain('合成の失敗理由');
        });
    });

    describe('時間あたり上限 (実物の関数をエミュレータに通す)', () => {
        it('上限まで許可し、超えたら拒否する (窓と件数が Firestore に残る)', async () => {
            const nowMs = Date.now();
            await expect(consumeRateLimit('synthetic-uid', { nowMs, limit: 2 })).resolves.toMatchObject({ allowed: true, count: 1 });
            await expect(consumeRateLimit('synthetic-uid', { nowMs, limit: 2 })).resolves.toMatchObject({ allowed: true, count: 2 });
            await expect(consumeRateLimit('synthetic-uid', { nowMs, limit: 2 }))
                .resolves.toMatchObject({ allowed: false, count: 2 });
            const stored = (await db.doc('rateLimits/synthetic-uid').get()).data()!;
            expect(stored).toMatchObject({ windowStartMs: nowMs, count: 2, limit: 2 });
            expect(stored.updatedAt).toBeInstanceOf(Timestamp);
        });

        it('同時に来ても上限を超えて許可しない', async () => {
            const nowMs = Date.now();
            const decisions = await Promise.all(Array.from({ length: 4 }, () =>
                consumeRateLimit('synthetic-burst', { nowMs, limit: 2 })));
            expect(decisions.filter(decision => decision.allowed)).toHaveLength(2);
            expect((await db.doc('rateLimits/synthetic-burst').get()).data()?.count).toBe(2);
        }, 120_000);

        it('未ログイン: IP ごとの枠と全体の枠を同じトランザクションで進める (文書 ID に `:` を含む)', async () => {
            const nowMs = Date.now();
            const options = { nowMs, limit: 5, guestTotalPerHour: 1, guestTotalPerDay: 10 };
            await expect(consumeGuestRateLimit('guest:0123456789abcdef', options)).resolves.toMatchObject({ allowed: true });
            await expect(consumeGuestRateLimit('guest:fedcba9876543210', options))
                .resolves.toMatchObject({ allowed: false, scope: 'guest_total' });
            expect((await db.doc('rateLimits/guest:0123456789abcdef').get()).data()).toMatchObject({ count: 1 });
            // 全体の枠で拒否された要求は、IP ごとの枠も進めない
            expect((await db.doc('rateLimits/guest:fedcba9876543210').get()).exists).toBe(false);
            expect((await db.doc('rateLimits/guest-total').get()).data()).toMatchObject({
                hour: { count: 1 }, day: { count: 1 }, hourLimit: 1, dayLimit: 10,
            });
        });
    });
});
