/**
 * firestore.rules の `clientErrors` の錠（Firestore エミュレータで実ルールを評価する）。
 *
 * 監査 M-6: ルールの許可リストに 'audio_conversion' が無く、音声変換の失敗記録
 * （videoConversionService → reportHandledError）が本番で全て permission-denied になっていた。
 * 送信側は失敗を握りつぶすので気づけない。単体テストは Firestore をモックしていて拾えなかった。
 *
 * 🔴 「送信元が使う全 source が通る」は、送信側の型 (ClientErrorSource) から網羅を強制する。
 *    source を足したのにルールを直し忘れると、下の Record がコンパイルで落ちるか、テストが落ちる。
 *    送信側の実コード (reportHandledError) を実ルールに当てる確認は rules-tests/client-integration.test.ts。
 *
 * 監査 L-9: 未認証でも書けるので、未知のキーと巨大な値は拒否する。
 */
import { assertFails, assertSucceeds, type RulesTestContext, type RulesTestEnvironment } from '@firebase/rules-unit-testing';
import { addDoc, collection, deleteDoc, doc, getDoc, getDocs, serverTimestamp, setDoc, updateDoc } from 'firebase/firestore';
import { afterAll, beforeAll, beforeEach, describe, it, vi } from 'vitest';
import { createRulesEnvironment, emulatorUp } from './emulator';

// clientErrorReporter は上限の定数と型だけを借りる。実体の Firebase 初期化（鍵が要る）は走らせない
vi.mock('@/lib/firebase', () => ({ db: {}, auth: { currentUser: null } }));

import { MAX_MESSAGE_LENGTH, MAX_STACK_LENGTH, type ClientErrorSource } from '@/lib/clientErrorReporter';

/** 送信側 (clientErrorReporter.ts sendToFirestore) が書く形: 必須 7 項目 */
const baseReport = (userId: string, ownerType: 'user' | 'guest', source: ClientErrorSource = 'window.error') => ({
    message: 'boom',
    source,
    url: 'https://app.example.com/home',
    timestamp: new Date('2026-12-12T03:00:00.000Z').toISOString(),
    userId,
    ownerType,
    createdAt: serverTimestamp(),
});

/** 未捕捉エラーで付き得る任意項目を全部付けた形 */
const fullReport = (userId: string, ownerType: 'user' | 'guest') => ({
    ...baseReport(userId, ownerType),
    stack: 'Error: boom\n    at handler (https://app.example.com/_next/static/chunks/app.js:1:2)',
    filename: 'https://app.example.com/_next/static/chunks/app.js',
    lineno: 12,
    colno: 34,
    code: 'permission-denied',
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36',
});

/** 音声変換の失敗で videoConversionService が添える数字（ファイル名は含めない） */
const audioConversionContext = () => ({
    extension: 'mp4',
    sizeBytes: 1_300_000_000,
    bitrate: '64k',
    sampleRate: 16000,
    attempt: 1,
    workerDead: true,
    execCount: 4,
    generation: 2,
});

describe.skipIf(!emulatorUp)('firestore.rules: clientErrors', () => {
    let env: RulesTestEnvironment;

    beforeAll(async () => {
        env = await createRulesEnvironment('client-errors');
    });

    afterAll(async () => {
        await env?.cleanup();
    });

    beforeEach(async () => {
        await env.clearFirestore();
        await env.withSecurityRulesDisabled(async (ctx) => {
            await setDoc(doc(ctx.firestore(), 'users', 'admin-1'), { uid: 'admin-1', email: 'admin@example.com', superuser: true });
            await setDoc(doc(ctx.firestore(), 'clientErrors', 'existing'), { message: 'old', source: 'window.error', userId: 'GUEST' });
        });
    });

    const guest = (): RulesTestContext => env.unauthenticatedContext();
    const alice = (): RulesTestContext => env.authenticatedContext('alice', { email: 'alice@example.com' });
    const errors = (ctx: RulesTestContext) => collection(ctx.firestore(), 'clientErrors');

    describe('送信元が使う全 source が通る（M-6）', () => {
        // 🔴 ClientErrorSource に値を足すと、ここに行を足すまでコンパイルが通らない
        const everySource: Record<ClientErrorSource, true> = {
            'window.error': true,
            unhandledrejection: true,
            audio_conversion: true,
        };

        it.each(Object.keys(everySource) as ClientErrorSource[])('source: %s（ゲスト・ログイン利用者の両方）', async (source) => {
            await assertSucceeds(addDoc(errors(guest()), baseReport('GUEST', 'guest', source)));
            await assertSucceeds(addDoc(errors(alice()), baseReport('alice', 'user', source)));
        });

        it('音声変換の失敗: 数字だけの context を添えた形が通る（M-6 の本体）', async () => {
            await assertSucceeds(addDoc(errors(guest()), {
                ...baseReport('GUEST', 'guest', 'audio_conversion'),
                message: '音声変換に失敗: FFmpeg実行失敗 (rc=1)',
                userAgent: 'Mozilla/5.0',
                context: audioConversionContext(),
            }));
            await assertSucceeds(addDoc(errors(alice()), {
                ...baseReport('alice', 'user', 'audio_conversion'),
                context: audioConversionContext(),
            }));
        });

        it('許可リストに無い source は拒否する', async () => {
            for (const source of ['audio-conversion', 'console.error', '', 'AUDIO_CONVERSION']) {
                await assertFails(addDoc(errors(guest()), { ...baseReport('GUEST', 'guest'), source }));
            }
            const { source: _source, ...withoutSource } = baseReport('GUEST', 'guest');
            await assertFails(addDoc(errors(guest()), withoutSource));
        });
    });

    describe('未捕捉エラーの形（従来から送っている形を壊さない）', () => {
        it('任意項目を全部付けた形が通る', async () => {
            await assertSucceeds(addDoc(errors(guest()), fullReport('GUEST', 'guest')));
            await assertSucceeds(addDoc(errors(alice()), fullReport('alice', 'user')));
        });

        it('送信側の切り詰め上限ちょうど（message 1000 字 + …・stack 8000 字 + …）が通る', async () => {
            await assertSucceeds(addDoc(errors(guest()), {
                ...fullReport('GUEST', 'guest'),
                message: `${'あ'.repeat(MAX_MESSAGE_LENGTH)}…`,
                stack: `${'s'.repeat(MAX_STACK_LENGTH)}…`,
            }));
        });
    });

    describe('記録主体の偽装を拒否する（従来どおり）', () => {
        it('未ログインは GUEST だけ・ログイン利用者は自分の uid だけ', async () => {
            await assertFails(addDoc(errors(guest()), baseReport('alice', 'user')));
            await assertFails(addDoc(errors(alice()), baseReport('bob', 'user')));
            await assertFails(addDoc(errors(alice()), baseReport('GUEST', 'guest')));
        });

        it('必須項目が欠けた形は拒否する', async () => {
            for (const key of ['message', 'url', 'timestamp', 'userId', 'ownerType', 'createdAt'] as const) {
                const report: Record<string, unknown> = baseReport('GUEST', 'guest');
                delete report[key];
                await assertFails(addDoc(errors(guest()), report));
            }
        });
    });

    describe('未知のキー・巨大な値・型違いを拒否する（L-9）', () => {
        it('許可リストに無いトップレベルのキーは拒否する', async () => {
            await assertFails(addDoc(errors(guest()), { ...baseReport('GUEST', 'guest'), payload: 'x'.repeat(100) }));
            await assertFails(addDoc(errors(guest()), { ...baseReport('GUEST', 'guest'), fileName: '顧客名_商談.mp4' }));
        });

        it('context に顧客のファイル名や未知のキーを入れられない', async () => {
            const report = baseReport('GUEST', 'guest', 'audio_conversion');
            await assertFails(addDoc(errors(guest()), { ...report, context: { ...audioConversionContext(), fileName: '顧客名_商談.mp4' } }));
            await assertFails(addDoc(errors(guest()), { ...report, context: { ...audioConversionContext(), note: 'x' } }));
            await assertFails(addDoc(errors(guest()), { ...report, context: 'not-a-map' }));
            await assertFails(addDoc(errors(guest()), { ...report, context: { ...audioConversionContext(), extension: 'x'.repeat(17) } }));
            await assertFails(addDoc(errors(guest()), { ...report, context: { ...audioConversionContext(), sizeBytes: '1300000000' } }));
            await assertFails(addDoc(errors(guest()), { ...report, context: { ...audioConversionContext(), workerDead: 'yes' } }));
        });

        it('文字列の上限を超えた値は拒否する', async () => {
            const report = fullReport('GUEST', 'guest');
            await assertFails(addDoc(errors(guest()), { ...report, message: 'm'.repeat(4001) }));
            await assertFails(addDoc(errors(guest()), { ...report, stack: 's'.repeat(16001) }));
            await assertFails(addDoc(errors(guest()), { ...report, url: `https://app.example.com/?q=${'u'.repeat(8000)}` }));
            await assertFails(addDoc(errors(guest()), { ...report, timestamp: 't'.repeat(65) }));
            await assertFails(addDoc(errors(guest()), { ...report, filename: 'f'.repeat(4001) }));
            await assertFails(addDoc(errors(guest()), { ...report, code: 'c'.repeat(201) }));
            await assertFails(addDoc(errors(guest()), { ...report, userAgent: 'a'.repeat(2001) }));
        });

        it('型違いは拒否する', async () => {
            const report = fullReport('GUEST', 'guest');
            await assertFails(addDoc(errors(guest()), { ...report, message: 123 }));
            await assertFails(addDoc(errors(guest()), { ...report, url: 123 }));
            await assertFails(addDoc(errors(guest()), { ...report, stack: { nested: 'x' } }));
            await assertFails(addDoc(errors(guest()), { ...report, lineno: '12' }));
            await assertFails(addDoc(errors(guest()), { ...report, colno: '34' }));
            await assertFails(addDoc(errors(guest()), { ...report, ownerType: 'admin' }));
            await assertFails(addDoc(errors(guest()), { ...report, createdAt: 'yesterday' }));
            await assertFails(addDoc(errors(guest()), { ...report, createdAt: new Date('2020-01-01T00:00:00Z') }));
        });
    });

    describe('読み取り・更新・削除（従来どおり）', () => {
        it('読めるのは管理者だけ', async () => {
            await assertFails(getDocs(errors(guest())));
            await assertFails(getDocs(errors(alice())));
            await assertFails(getDoc(doc(alice().firestore(), 'clientErrors', 'existing')));
            const admin = env.authenticatedContext('admin-1', { email: 'admin@example.com' });
            await assertSucceeds(getDocs(errors(admin)));
        });

        it('誰も更新・削除できない（管理者を含む）', async () => {
            const admin = env.authenticatedContext('admin-1', { email: 'admin@example.com' });
            for (const ctx of [guest(), alice(), admin]) {
                await assertFails(updateDoc(doc(ctx.firestore(), 'clientErrors', 'existing'), { message: '改ざん' }));
                await assertFails(deleteDoc(doc(ctx.firestore(), 'clientErrors', 'existing')));
            }
        });
    });
});
