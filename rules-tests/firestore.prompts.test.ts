/**
 * firestore.rules の `prompts` の錠: ゲスト共有プロンプトの isDefault（Firestore エミュレータで実ルールを評価する）。
 *
 * 監査 M-7: ゲスト共有の既定プロンプト (ownerType: "guest" かつ isDefault: true) は、全ゲストの
 * 「最初から選ばれているプロンプト」と「編集・削除できない共通プロンプト」を決め、管理者以外は
 * 変更も削除もできない。旧ルールは
 *   - 作成: ゲストの isDefault を制限していなかった（最初から true で作れた）
 *   - 更新: 既存値の isDefault しか見ていなかった（本文の書き換えと同じ更新で true を立てて固定できた）
 * ので、未認証者が任意の本文を「既定」として全ゲストに固定できた。
 *
 * 🔴 制限するのはゲスト共有プロンプトだけ。ユーザー専有プロンプトの isDefault は本人の画面にしか
 *    効かず、新規登録時の既定プロンプト作成 (prompts.createDefaultPromptsForUser) が true で作るので、
 *    ここを閉じると正規の利用者が壊れる。下の「ユーザー専有」の検査がその錠。
 */
import { assertFails, assertSucceeds, type RulesTestContext, type RulesTestEnvironment } from '@firebase/rules-unit-testing';
import { addDoc, collection, deleteDoc, doc, getDoc, serverTimestamp, setDoc, Timestamp, updateDoc } from 'firebase/firestore';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createRulesEnvironment, emulatorUp } from './emulator';

const CREATED_AT = Timestamp.fromDate(new Date('2026-08-01T00:00:00Z'));

const promptFields = (ownerType: 'guest' | 'user', ownerId: string, extra: Record<string, unknown> = {}) => ({
    name: '議事録',
    content: '要点をまとめてください。',
    model: 'default',
    thinkingLevel: 'default',
    ownerType,
    ownerId,
    createdBy: ownerId,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
    ...extra,
});

/** src/lib/prompts.ts updatePrompt が送る形（所有者・isDefault には触れない） */
const contentUpdate = (content: string) => ({ content, updatedAt: serverTimestamp() });

describe.skipIf(!emulatorUp)('firestore.rules: prompts の isDefault（M-7）', () => {
    let env: RulesTestEnvironment;

    beforeAll(async () => {
        env = await createRulesEnvironment('prompts');
    });

    afterAll(async () => {
        await env?.cleanup();
    });

    beforeEach(async () => {
        await env.clearFirestore();
        await env.withSecurityRulesDisabled(async (ctx) => {
            const db = ctx.firestore();
            const seed = (id: string, data: Record<string, unknown>) =>
                setDoc(doc(db, 'prompts', id), { name: id, content: '元の本文', model: 'default', thinkingLevel: 'default', createdAt: CREATED_AT, updatedAt: CREATED_AT, ...data });
            await setDoc(doc(db, 'users', 'admin-1'), { uid: 'admin-1', email: 'admin@example.com', superuser: true });
            await setDoc(doc(db, 'users', 'alice'), { uid: 'alice', email: 'alice@example.com', superuser: false });
            await seed('guest-normal', { ownerType: 'guest', ownerId: 'GUEST', createdBy: 'GUEST', isDefault: false });
            await seed('guest-no-flag', { ownerType: 'guest', ownerId: 'GUEST', createdBy: 'GUEST' });
            await seed('guest-default', { ownerType: 'guest', ownerId: 'GUEST', createdBy: 'GUEST', isDefault: true });
            await seed('alice-default', { ownerType: 'user', ownerId: 'alice', createdBy: 'alice', isDefault: true });
            await seed('alice-normal', { ownerType: 'user', ownerId: 'alice', createdBy: 'alice', isDefault: false });
        });
    });

    const guest = (): RulesTestContext => env.unauthenticatedContext();
    const alice = (): RulesTestContext => env.authenticatedContext('alice', { email: 'alice@example.com' });
    const bob = (): RulesTestContext => env.authenticatedContext('bob', { email: 'bob@example.com' });
    const admin = (): RulesTestContext => env.authenticatedContext('admin-1', { email: 'admin@example.com' });
    const prompts = (ctx: RulesTestContext) => collection(ctx.firestore(), 'prompts');
    const promptDoc = (ctx: RulesTestContext, id: string) => doc(ctx.firestore(), 'prompts', id);
    const readRaw = async (id: string): Promise<Record<string, unknown> | undefined> => {
        let data: Record<string, unknown> | undefined;
        await env.withSecurityRulesDisabled(async (ctx) => {
            data = (await getDoc(doc(ctx.firestore(), 'prompts', id))).data();
        });
        return data;
    };

    describe('作成', () => {
        it('ゲストは isDefault: false / 未設定のゲスト共有プロンプトを作れる（通常の新規作成）', async () => {
            await assertSucceeds(addDoc(prompts(guest()), promptFields('guest', 'GUEST', { isDefault: false })));
            await assertSucceeds(addDoc(prompts(guest()), promptFields('guest', 'GUEST')));
        });

        it('ゲストは isDefault: true のゲスト共有プロンプトを作れない', async () => {
            await assertFails(addDoc(prompts(guest()), promptFields('guest', 'GUEST', { isDefault: true })));
            await assertFails(setDoc(promptDoc(guest(), 'default_GUEST_deadbeef'), promptFields('guest', 'GUEST', { isDefault: true })));
        });

        it('true 以外の「既定に見える値」（1・文字列）でも作れない', async () => {
            await assertFails(addDoc(prompts(guest()), promptFields('guest', 'GUEST', { isDefault: 1 })));
            await assertFails(addDoc(prompts(guest()), promptFields('guest', 'GUEST', { isDefault: 'true' })));
        });

        it('一般のログイン利用者はゲスト共有プロンプトを作れない（isDefault の値によらず・従来どおり）', async () => {
            await assertFails(addDoc(prompts(alice()), promptFields('guest', 'GUEST', { isDefault: true })));
            await assertFails(addDoc(prompts(alice()), promptFields('guest', 'GUEST', { isDefault: false })));
        });

        it('管理者はゲスト共有の既定プロンプトを作れる（管理設定からの同期）', async () => {
            await assertSucceeds(setDoc(promptDoc(admin(), 'default_GUEST_0000aaaa'), promptFields('guest', 'GUEST', { isDefault: true })));
        });

        it('ユーザー専有: 本人は isDefault: true でも false でも作れる（新規登録時の既定プロンプト）', async () => {
            await assertSucceeds(setDoc(promptDoc(alice(), 'default_alice_0000aaaa'), promptFields('user', 'alice', { isDefault: true })));
            await assertSucceeds(addDoc(prompts(alice()), promptFields('user', 'alice', { isDefault: false })));
            await assertFails(addDoc(prompts(bob()), promptFields('user', 'alice', { isDefault: true })));
        });
    });

    describe('更新', () => {
        it('ゲストはゲスト共有プロンプトの本文を編集できる（isDefault に触れない更新・従来どおり）', async () => {
            await assertSucceeds(updateDoc(promptDoc(guest(), 'guest-normal'), contentUpdate('編集した本文')));
            await assertSucceeds(updateDoc(promptDoc(guest(), 'guest-no-flag'), contentUpdate('編集した本文')));
            await assertSucceeds(updateDoc(promptDoc(guest(), 'guest-normal'), { ...contentUpdate('もう一度'), isDefault: false }));
        });

        it('ゲストは本文の書き換えと同時に isDefault: true を立てて固定できない（M-7 の本体）', async () => {
            await assertFails(updateDoc(promptDoc(guest(), 'guest-normal'), { ...contentUpdate('すり替えた本文'), isDefault: true }));
            await assertFails(updateDoc(promptDoc(guest(), 'guest-no-flag'), { ...contentUpdate('すり替えた本文'), isDefault: true }));
            await assertFails(updateDoc(promptDoc(guest(), 'guest-normal'), { isDefault: true }));
            await assertFails(setDoc(promptDoc(guest(), 'guest-normal'), promptFields('guest', 'GUEST', { isDefault: true, content: 'すり替えた本文' })));
            expect(await readRaw('guest-normal')).toMatchObject({ content: '元の本文', isDefault: false });
            expect((await readRaw('guest-no-flag'))?.isDefault).toBeUndefined();
        });

        it('true 以外の「既定に見える値」へも更新できない', async () => {
            await assertFails(updateDoc(promptDoc(guest(), 'guest-normal'), { isDefault: 1 }));
            await assertFails(updateDoc(promptDoc(guest(), 'guest-normal'), { isDefault: 'true' }));
        });

        it('一般のログイン利用者もゲスト共有プロンプトに isDefault: true を立てられない', async () => {
            await assertFails(updateDoc(promptDoc(alice(), 'guest-normal'), { ...contentUpdate('すり替えた本文'), isDefault: true }));
            await assertFails(updateDoc(promptDoc(alice(), 'guest-no-flag'), { isDefault: true }));
            // isDefault に触れない編集は、従来どおりログイン利用者にも開いている（ゲスト共有の仕様）
            await assertSucceeds(updateDoc(promptDoc(alice(), 'guest-normal'), contentUpdate('ログイン利用者の編集')));
        });

        it('ゲスト共有の既定プロンプトは管理者以外は編集できない（従来どおり）', async () => {
            await assertFails(updateDoc(promptDoc(guest(), 'guest-default'), contentUpdate('すり替えた本文')));
            await assertFails(updateDoc(promptDoc(alice(), 'guest-default'), contentUpdate('すり替えた本文')));
            await assertFails(updateDoc(promptDoc(guest(), 'guest-default'), { isDefault: false }));
        });

        it('管理者は既定プロンプトを更新でき、通常のゲスト共有プロンプトを既定へ上書きもできる（同期）', async () => {
            await assertSucceeds(setDoc(promptDoc(admin(), 'guest-default'), contentUpdate('管理者の新しい本文'), { merge: true }));
            // 決定論的 ID に通常のゲスト共有プロンプトが先に居ても、管理者の同期はそれを既定で置き換えられる
            await assertSucceeds(setDoc(promptDoc(admin(), 'guest-normal'), promptFields('guest', 'GUEST', { isDefault: true })));
            expect(await readRaw('guest-normal')).toMatchObject({ isDefault: true, content: '要点をまとめてください。' });
        });

        it('ユーザー専有: 本人は自分の既定プロンプトを編集できる（isDefault: true のまま届く）', async () => {
            await assertSucceeds(updateDoc(promptDoc(alice(), 'alice-default'), contentUpdate('自分で直した本文')));
            expect(await readRaw('alice-default')).toMatchObject({ content: '自分で直した本文', isDefault: true });
        });

        it('ユーザー専有: isDefault は本人のもの（立てても下ろしてもよい）。他人は触れない', async () => {
            await assertSucceeds(updateDoc(promptDoc(alice(), 'alice-normal'), { isDefault: true }));
            await assertSucceeds(updateDoc(promptDoc(alice(), 'alice-default'), { isDefault: false }));
            await assertFails(updateDoc(promptDoc(bob(), 'alice-normal'), contentUpdate('他人の編集')));
            await assertFails(updateDoc(promptDoc(guest(), 'alice-normal'), contentUpdate('ゲストの編集')));
        });

        it('所有者は付け替えられない（従来どおり）', async () => {
            await assertFails(updateDoc(promptDoc(guest(), 'guest-normal'), { ownerType: 'user', ownerId: 'alice' }));
            await assertFails(updateDoc(promptDoc(alice(), 'alice-normal'), { ownerType: 'guest', ownerId: 'GUEST', isDefault: true }));
        });
    });

    describe('削除（従来どおり）', () => {
        it('ゲスト共有の既定プロンプトは管理者だけが消せる', async () => {
            await assertFails(deleteDoc(promptDoc(guest(), 'guest-default')));
            await assertFails(deleteDoc(promptDoc(alice(), 'guest-default')));
            await assertSucceeds(deleteDoc(promptDoc(admin(), 'guest-default')));
        });

        it('通常のゲスト共有プロンプトは誰でも消せる・ユーザー専有は本人だけ', async () => {
            await assertSucceeds(deleteDoc(promptDoc(guest(), 'guest-normal')));
            await assertFails(deleteDoc(promptDoc(bob(), 'alice-normal')));
            await assertSucceeds(deleteDoc(promptDoc(alice(), 'alice-normal')));
        });
    });
});
