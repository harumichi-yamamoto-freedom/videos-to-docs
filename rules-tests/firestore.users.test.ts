/**
 * firestore.rules の `users` の錠（Firestore エミュレータで実ルールを評価する）。
 *
 * - 一覧: 2026-09-22 レビュー S1 で `allow list` が 2 本あり OR で緩い方が実効になっていた。
 *   ログイン済みなら誰でも orderBy('email') + limit(1) + startAfter の反復で全ユーザーを列挙できた。
 *   2026-12-12（監査 M-8）: 等値に絞ったつもりの条件が不等号でも通り、同じ列挙が残っていた。
 * - 作成・更新: 監査 H-1（他人のメールアドレスを名乗って上司になり、部下の全文書を読める）と
 *   M-9（本人が uid / createdAt を壊すと管理画面の一覧が落ちる・一覧から消える）。
 *
 * 実行: `npm run test:rules`。skip と失敗の境界は ./emulator.ts を参照。
 */
import { assertFails, assertSucceeds, type RulesTestContext, type RulesTestEnvironment } from '@firebase/rules-unit-testing';
import {
    collection, deleteDoc, deleteField, doc, documentId, getDoc, getDocs, limit, orderBy, query, serverTimestamp,
    setDoc, startAfter, Timestamp, updateDoc, where,
} from 'firebase/firestore';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createRulesEnvironment, emulatorUp } from './emulator';

const ALICE = { uid: 'alice', email: 'alice@example.com' };
const BOB = { uid: 'bob', email: 'bob@example.com' };
const CREATED_AT = Timestamp.fromDate(new Date('2026-08-01T00:00:00Z'));

/** src/lib/userManagement.ts createOrUpdateUserProfile が新規作成で送る形 */
const newProfile = (uid: string, email: string, extra: Record<string, unknown> = {}) => ({
    uid,
    email,
    superuser: false,
    createdAt: serverTimestamp(),
    lastLoginAt: serverTimestamp(),
    promptCount: 0,
    documentCount: 0,
    ...extra,
});

describe.skipIf(!emulatorUp)('firestore.rules: users', () => {
    let env: RulesTestEnvironment;

    beforeAll(async () => {
        env = await createRulesEnvironment('users');
    });

    afterAll(async () => {
        await env?.cleanup();
    });

    beforeEach(async () => {
        await env.clearFirestore();
        await env.withSecurityRulesDisabled(async (ctx) => {
            const db = ctx.firestore();
            await setDoc(doc(db, 'users', 'admin-1'), {
                uid: 'admin-1', email: 'admin@example.com', displayName: '管理者', superuser: true, createdAt: CREATED_AT,
            });
            await setDoc(doc(db, 'users', ALICE.uid), {
                uid: ALICE.uid, email: ALICE.email, displayName: 'Alice', superuser: false, createdAt: CREATED_AT,
                promptCount: 1, documentCount: 2,
            });
            await setDoc(doc(db, 'users', BOB.uid), {
                uid: BOB.uid, email: BOB.email, displayName: 'Bob', superuser: false, createdAt: CREATED_AT,
            });
        });
    });

    const signedIn = (user: { uid: string; email?: string }): RulesTestContext =>
        env.authenticatedContext(user.uid, user.email === undefined ? {} : { email: user.email });
    const users = (ctx: RulesTestContext) => collection(ctx.firestore(), 'users');
    const userDoc = (ctx: RulesTestContext, uid: string) => doc(ctx.firestore(), 'users', uid);
    const readRaw = async (uid: string): Promise<Record<string, unknown> | undefined> => {
        let data: Record<string, unknown> | undefined;
        await env.withSecurityRulesDisabled(async (ctx) => {
            data = (await getDoc(doc(ctx.firestore(), 'users', uid))).data();
        });
        return data;
    };

    describe('一覧（上司追加のメールアドレス検索）', () => {
        it('一般ユーザーは email の等値検索 + limit(1) だけ通る', async () => {
            const snap = await assertSucceeds(getDocs(query(users(signedIn(ALICE)), where('email', '==', BOB.email), limit(1))));
            expect(snap.docs.map(d => d.id)).toEqual(['bob']);
        });

        it('他人の email でも等値検索は通る（上司候補の存在確認）', async () => {
            await assertSucceeds(getDocs(query(users(signedIn(ALICE)), where('email', '==', 'admin@example.com'), limit(1))));
        });

        it('一致が無い等値検索も通る（「見つかりません」を出すための問い合わせ）', async () => {
            const snap = await assertSucceeds(getDocs(query(users(signedIn(ALICE)), where('email', '==', 'nobody@example.com'), limit(1))));
            expect(snap.empty).toBe(true);
        });

        it('一般ユーザーは orderBy(email) + limit(1) で列挙できない（S1 の再発防止）', async () => {
            const ctx = signedIn(ALICE);
            await assertFails(getDocs(query(users(ctx), orderBy('email'), limit(1))));
            await assertFails(getDocs(query(users(ctx), orderBy('email'), startAfter('a'), limit(1))));
        });

        // 🔴 監査 M-8 の未実証項目。旧ルール (hasAll(['email']) だけ) ではここが全部通り、
        //    startAfter を進めるだけで全ユーザーの email / displayName / superuser を 1 件ずつ読めた。
        it.each([
            ['>=', () => where('email', '>=', 'a')],
            ['>', () => where('email', '>', '')],
            ['<', () => where('email', '<', 'zzzz')],
            ['<=', () => where('email', '<=', 'zzzz')],
            ['!=', () => where('email', '!=', 'x')],
            ['not-in', () => where('email', 'not-in', ['x'])],
        ])('一般ユーザーは email の不等号 (%s) + limit(1) で列挙できない', async (_operator, constraint) => {
            await assertFails(getDocs(query(users(signedIn(ALICE)), constraint(), limit(1))));
        });

        it('不等号に orderBy + startAfter を足した「1 件ずつめくる」形も通らない', async () => {
            const ctx = signedIn(ALICE);
            await assertFails(getDocs(query(users(ctx), where('email', '>=', 'a'), orderBy('email'), limit(1))));
            await assertFails(getDocs(query(users(ctx), where('email', '>=', 'a'), orderBy('email'), startAfter(ALICE.email), limit(1))));
            await assertFails(getDocs(query(users(ctx), where('email', '>=', 'a'), where('email', '<=', 'z'), limit(1))));
        });

        it('等値に文書 ID の startAfter を足しても、読めるのはその email の doc だけ', async () => {
            const snap = await assertSucceeds(getDocs(query(
                users(signedIn(ALICE)), where('email', '==', BOB.email), orderBy(documentId()), startAfter('a'), limit(1),
            )));
            expect(snap.docs.map(d => d.id)).toEqual(['bob']);
        });

        it('一般ユーザーは email を固定しても limit を 2 以上にできない', async () => {
            const ctx = signedIn(ALICE);
            await assertFails(getDocs(query(users(ctx), where('email', '==', BOB.email), limit(2))));
            await assertFails(getDocs(query(users(ctx), where('email', '==', BOB.email))));
        });

        it('一般ユーザーは email 以外の等値でも列挙できない', async () => {
            await assertFails(getDocs(query(users(signedIn(ALICE)), where('superuser', '==', false), limit(1))));
        });

        it('未ログインは email を固定しても読めない', async () => {
            await assertFails(getDocs(query(users(env.unauthenticatedContext()), where('email', '==', BOB.email), limit(1))));
        });

        it('管理者は全件を列挙できる（管理画面の一覧。並び替え無しでも・createdAt 順でも）', async () => {
            const ctx = signedIn({ uid: 'admin-1', email: 'admin@example.com' });
            expect((await assertSucceeds(getDocs(query(users(ctx), orderBy('email'))))).size).toBe(3);
            expect((await assertSucceeds(getDocs(users(ctx)))).size).toBe(3);
            expect((await assertSucceeds(getDocs(query(users(ctx), orderBy('createdAt', 'desc'))))).size).toBe(3);
        });
    });

    describe('作成（H-1: email は Auth のメールアドレス・uid は文書 ID に固定）', () => {
        const CAROL = { uid: 'carol', email: 'carol@example.com' };

        it('本人は、クライアントが送る正規の形で作れる', async () => {
            const ctx = signedIn(CAROL);
            await assertSucceeds(setDoc(userDoc(ctx, CAROL.uid), newProfile(CAROL.uid, CAROL.email, { displayName: 'Carol' })));
            expect(await readRaw(CAROL.uid)).toMatchObject({ uid: 'carol', email: 'carol@example.com', superuser: false });
        });

        it('displayName 無し・superuser フィールド無しでも作れる', async () => {
            const ctx = signedIn(CAROL);
            const { superuser: _superuser, ...withoutSuperuser } = newProfile(CAROL.uid, CAROL.email);
            await assertSucceeds(setDoc(userDoc(ctx, CAROL.uid), withoutSuperuser));
        });

        it('他人のメールアドレスを名乗って作れない（上司なりすましの入口）', async () => {
            const ctx = signedIn({ uid: 'mallory', email: 'mallory@evil.example' });
            await assertFails(setDoc(userDoc(ctx, 'mallory'), newProfile('mallory', BOB.email, { displayName: 'Bob' })));
        });

        it('大文字小文字だけが違う email は本人のものとして通る（旧クライアントは小文字化せずに送る）', async () => {
            // Auth 側が大文字混じりで持っている場合: 旧クライアントはそのまま、新クライアントは小文字で送る
            const mixed = { uid: 'dave', email: 'Dave.Sato@Example.com' };
            await assertSucceeds(setDoc(userDoc(signedIn(mixed), mixed.uid), newProfile(mixed.uid, 'Dave.Sato@Example.com')));
            await env.clearFirestore();
            await assertSucceeds(setDoc(userDoc(signedIn(mixed), mixed.uid), newProfile(mixed.uid, 'dave.sato@example.com')));
        });

        it('uid を偽れない・省けない', async () => {
            const ctx = signedIn(CAROL);
            await assertFails(setDoc(userDoc(ctx, CAROL.uid), newProfile(BOB.uid, CAROL.email)));
            const { uid: _uid, ...withoutUid } = newProfile(CAROL.uid, CAROL.email);
            await assertFails(setDoc(userDoc(ctx, CAROL.uid), withoutUid));
        });

        it('email を省けない・文字列以外にできない', async () => {
            const ctx = signedIn(CAROL);
            const { email: _email, ...withoutEmail } = newProfile(CAROL.uid, CAROL.email);
            await assertFails(setDoc(userDoc(ctx, CAROL.uid), withoutEmail));
            await assertFails(setDoc(userDoc(ctx, CAROL.uid), { ...newProfile(CAROL.uid, CAROL.email), email: 123 }));
            await assertFails(setDoc(userDoc(ctx, CAROL.uid), { ...newProfile(CAROL.uid, CAROL.email), email: '' }));
        });

        it('ID トークンに email が無い主体は作れない（fail-closed）', async () => {
            const ctx = signedIn({ uid: CAROL.uid });
            await assertFails(setDoc(userDoc(ctx, CAROL.uid), newProfile(CAROL.uid, CAROL.email)));
            await assertFails(setDoc(userDoc(ctx, CAROL.uid), newProfile(CAROL.uid, '')));
        });

        it('createdAt はサーバ時刻だけ（M-9: 文字列・任意の日時・欠落は不可）', async () => {
            const ctx = signedIn(CAROL);
            await assertFails(setDoc(userDoc(ctx, CAROL.uid), { ...newProfile(CAROL.uid, CAROL.email), createdAt: '2020-01-01' }));
            await assertFails(setDoc(userDoc(ctx, CAROL.uid), { ...newProfile(CAROL.uid, CAROL.email), createdAt: CREATED_AT }));
            const { createdAt: _createdAt, ...withoutCreatedAt } = newProfile(CAROL.uid, CAROL.email);
            await assertFails(setDoc(userDoc(ctx, CAROL.uid), withoutCreatedAt));
        });

        it('superuser: true では作れない（既存の保護の回帰）', async () => {
            const ctx = signedIn(CAROL);
            await assertFails(setDoc(userDoc(ctx, CAROL.uid), newProfile(CAROL.uid, CAROL.email, { superuser: true })));
        });

        it('他人の doc は作れない・未ログインは作れない', async () => {
            await assertFails(setDoc(userDoc(signedIn(CAROL), 'someone-else'), newProfile('someone-else', CAROL.email)));
            await assertFails(setDoc(userDoc(env.unauthenticatedContext(), CAROL.uid), newProfile(CAROL.uid, CAROL.email)));
        });
    });

    describe('更新（H-1 / M-9: uid・email・createdAt は不変）', () => {
        it('ログイン時の同期（lastLoginAt / displayName の merge）は通る', async () => {
            const ctx = signedIn(ALICE);
            await assertSucceeds(setDoc(userDoc(ctx, ALICE.uid), { lastLoginAt: serverTimestamp() }, { merge: true }));
            await assertSucceeds(setDoc(userDoc(ctx, ALICE.uid), { lastLoginAt: serverTimestamp(), displayName: '新しい名前' }, { merge: true }));
            expect(await readRaw(ALICE.uid)).toMatchObject({ uid: 'alice', email: 'alice@example.com', displayName: '新しい名前' });
        });

        it('件数だけの更新（updateUserStats・文書の作成/削除トランザクション）は通る', async () => {
            await assertSucceeds(updateDoc(userDoc(signedIn(ALICE), ALICE.uid), { promptCount: 2, documentCount: 3 }));
        });

        it('email を他人のものへ書き換えられない（上司なりすましの本体）', async () => {
            const ctx = signedIn(ALICE);
            await assertFails(updateDoc(userDoc(ctx, ALICE.uid), { email: BOB.email }));
            await assertFails(setDoc(userDoc(ctx, ALICE.uid), { email: BOB.email, displayName: 'Bob' }, { merge: true }));
            await assertFails(updateDoc(userDoc(ctx, ALICE.uid), { email: 'Bob@Example.com' }));
        });

        it('email を消せない・文字列以外にできない', async () => {
            const ctx = signedIn(ALICE);
            await assertFails(updateDoc(userDoc(ctx, ALICE.uid), { email: deleteField() }));
            await assertFails(updateDoc(userDoc(ctx, ALICE.uid), { email: 123 }));
        });

        it('自分の Auth のメールアドレスへ直す更新は通る（表記の正規化・古い値の自己修復）', async () => {
            await env.withSecurityRulesDisabled(async (ctx) => {
                await updateDoc(doc(ctx.firestore(), 'users', ALICE.uid), { email: 'Alice@Example.com' });
            });
            const ctx = signedIn(ALICE);
            await assertSucceeds(setDoc(userDoc(ctx, ALICE.uid), { lastLoginAt: serverTimestamp(), email: 'alice@example.com' }, { merge: true }));
            expect((await readRaw(ALICE.uid))?.email).toBe('alice@example.com');
        });

        it('ルール導入前から email が Auth と食い違う doc でも、email に触れない更新は止めない', async () => {
            await env.withSecurityRulesDisabled(async (ctx) => {
                await updateDoc(doc(ctx.firestore(), 'users', ALICE.uid), { email: 'old-address@example.com' });
            });
            const ctx = signedIn(ALICE);
            await assertSucceeds(setDoc(userDoc(ctx, ALICE.uid), { lastLoginAt: serverTimestamp() }, { merge: true }));
            await assertSucceeds(updateDoc(userDoc(ctx, ALICE.uid), { documentCount: 9 }));
            // ただし、別の値へ書き換えることはできない（直せるのは自分の Auth のメールアドレスだけ）
            await assertFails(updateDoc(userDoc(ctx, ALICE.uid), { email: BOB.email }));
            await assertSucceeds(updateDoc(userDoc(ctx, ALICE.uid), { email: ALICE.email }));
        });

        it('uid を書き換えられない・消せない', async () => {
            const ctx = signedIn(ALICE);
            await assertFails(updateDoc(userDoc(ctx, ALICE.uid), { uid: BOB.uid }));
            await assertFails(updateDoc(userDoc(ctx, ALICE.uid), { uid: deleteField() }));
            await assertSucceeds(updateDoc(userDoc(ctx, ALICE.uid), { uid: ALICE.uid, lastLoginAt: serverTimestamp() }));
        });

        it('createdAt を改ざん・削除できない（M-9: 管理画面の一覧が落ちる・一覧から消える）', async () => {
            const ctx = signedIn(ALICE);
            await assertFails(updateDoc(userDoc(ctx, ALICE.uid), { createdAt: 'not-a-timestamp' }));
            await assertFails(updateDoc(userDoc(ctx, ALICE.uid), { createdAt: Timestamp.fromDate(new Date('2020-01-01T00:00:00Z')) }));
            await assertFails(updateDoc(userDoc(ctx, ALICE.uid), { createdAt: serverTimestamp() }));
            await assertFails(updateDoc(userDoc(ctx, ALICE.uid), { createdAt: deleteField() }));
            await assertFails(setDoc(userDoc(ctx, ALICE.uid), { uid: ALICE.uid, email: ALICE.email, superuser: false }));
            expect((await readRaw(ALICE.uid))?.createdAt).toEqual(CREATED_AT);
        });

        it('superuser へ昇格できない（既存の保護の回帰）', async () => {
            const ctx = signedIn(ALICE);
            await assertFails(updateDoc(userDoc(ctx, ALICE.uid), { superuser: true }));
        });

        it('他人の doc は更新できない', async () => {
            await assertFails(updateDoc(userDoc(signedIn(ALICE), BOB.uid), { displayName: '改ざん' }));
            await assertFails(updateDoc(userDoc(env.unauthenticatedContext(), BOB.uid), { displayName: '改ざん' }));
        });

        it('作り直し（delete → create）でも偽の email / uid / createdAt は入れられない', async () => {
            const ctx = signedIn(ALICE);
            await assertSucceeds(deleteDoc(userDoc(ctx, ALICE.uid)));
            await assertFails(setDoc(userDoc(ctx, ALICE.uid), newProfile(ALICE.uid, BOB.email)));
            await assertFails(setDoc(userDoc(ctx, ALICE.uid), newProfile(BOB.uid, ALICE.email)));
            await assertFails(setDoc(userDoc(ctx, ALICE.uid), { ...newProfile(ALICE.uid, ALICE.email), createdAt: 'x' }));
            await assertSucceeds(setDoc(userDoc(ctx, ALICE.uid), newProfile(ALICE.uid, ALICE.email)));
        });
    });

    describe('旧形式の doc（uid / email / createdAt が無い。scripts 由来の updatedAt を持つ）', () => {
        const LEGACY = { uid: 'legacy', email: 'legacy@example.com' };

        beforeEach(async () => {
            await env.withSecurityRulesDisabled(async (ctx) => {
                await setDoc(doc(ctx.firestore(), 'users', LEGACY.uid), { displayName: '旧', superuser: false, updatedAt: CREATED_AT });
            });
        });

        it('欠けたままでも、ログイン時の同期と件数の更新は止めない', async () => {
            const ctx = signedIn(LEGACY);
            await assertSucceeds(setDoc(userDoc(ctx, LEGACY.uid), { lastLoginAt: serverTimestamp() }, { merge: true }));
            await assertSucceeds(updateDoc(userDoc(ctx, LEGACY.uid), { promptCount: 1, documentCount: 1 }));
        });

        it('正しい値での自己修復は通る（uid = 文書 ID・email = Auth・createdAt = サーバ時刻）', async () => {
            const ctx = signedIn(LEGACY);
            await assertSucceeds(setDoc(
                userDoc(ctx, LEGACY.uid),
                { uid: LEGACY.uid, email: LEGACY.email, createdAt: serverTimestamp(), lastLoginAt: serverTimestamp() },
                { merge: true },
            ));
            expect(await readRaw(LEGACY.uid)).toMatchObject({ uid: 'legacy', email: 'legacy@example.com' });
        });

        it('欠けていても、偽の値は入れられない', async () => {
            const ctx = signedIn(LEGACY);
            await assertFails(updateDoc(userDoc(ctx, LEGACY.uid), { email: BOB.email }));
            await assertFails(updateDoc(userDoc(ctx, LEGACY.uid), { uid: BOB.uid }));
            await assertFails(updateDoc(userDoc(ctx, LEGACY.uid), { createdAt: 'x' }));
            await assertFails(updateDoc(userDoc(ctx, LEGACY.uid), { createdAt: CREATED_AT }));
        });
    });

    describe('単体の読み取りと削除（従来どおり）', () => {
        it('ログイン済みは誰のプロファイルでも単体で読める・未ログインは読めない', async () => {
            await assertSucceeds(getDoc(userDoc(signedIn(ALICE), BOB.uid)));
            await assertFails(getDoc(userDoc(env.unauthenticatedContext(), BOB.uid)));
        });

        it('削除は本人だけ', async () => {
            await assertFails(deleteDoc(userDoc(signedIn(ALICE), BOB.uid)));
            await assertSucceeds(deleteDoc(userDoc(signedIn(ALICE), ALICE.uid)));
        });
    });
});
