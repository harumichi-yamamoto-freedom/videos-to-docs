/**
 * 実クライアントコード (src/lib/*) を、実ルール (firestore.rules) に当てる統合テスト。
 *
 * 他の rules-tests は「この形の書き込みは通る/通らない」をテストが手で組んだ形で確かめる。
 * それだと、テストの形とクライアントが実際に送る形が食い違っても気づけない
 * （監査 M-6 がまさにこれ: 送信側が source を足したのにルールが直っておらず、本番で全て拒否されていた）。
 * ここではクライアントの関数そのものを呼び、エミュレータ上の実ルールを通るかを見る。
 *
 * 仕組み: `@/lib/firebase` の `db` と `auth` だけを差し替える（Firestore の SDK は実物）。
 *   - `db` … rules-unit-testing が作る「その利用者として認証済みの Firestore」
 *   - `auth.currentUser` … 同じ利用者（未ログインは null）
 */
import { type RulesTestEnvironment } from '@firebase/rules-unit-testing';
import {
    collection, doc, getDoc, getDocs, query, setDoc, Timestamp, where, type DocumentData, type Firestore,
} from 'firebase/firestore';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRulesEnvironment, emulatorUp } from './emulator';

const holder = vi.hoisted(() => ({
    db: undefined as unknown,
    auth: { currentUser: null as null | { uid: string; email: string | null; displayName: string | null } },
}));

vi.mock('@/lib/firebase', () => ({
    get db() { return holder.db; },
    get auth() { return holder.auth; },
    storage: {},
}));
// ログは検証の対象外（拒否を確かめるテストで CI のログが埋まらないようにする）
vi.mock('@/lib/logger', () => ({
    createLogger: () => ({ debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }),
}));

import { reportHandledError, setupClientErrorReporter, teardownClientErrorReporter } from '@/lib/clientErrorReporter';
import { createPrompt, getPrompts, initializeDefaultPrompts, syncGuestDefaultPrompts, updatePrompt } from '@/lib/prompts';
import { INITIAL_DEFAULT_PROMPTS } from '@/lib/adminSettings';
import {
    createOrUpdateUserProfile, getAllUsers, getUserByEmail, getUserProfile, updateUserStats,
} from '@/lib/userManagement';

interface Actor { uid: string; email: string }

describe.skipIf(!emulatorUp)('実クライアントコード × firestore.rules', () => {
    let env: RulesTestEnvironment;

    beforeAll(async () => {
        env = await createRulesEnvironment('client-integration');
    });

    afterAll(async () => {
        teardownClientErrorReporter();
        await env?.cleanup();
    });

    beforeEach(async () => {
        await env.clearFirestore();
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    /** 以降のクライアントコードを「この利用者」として動かす。tokenEmail は ID トークンの email（既定は actor.email） */
    const actAs = (actor: Actor | null, tokenEmail?: string | null): void => {
        holder.auth.currentUser = actor ? { uid: actor.uid, email: actor.email, displayName: null } : null;
        if (!actor) {
            holder.db = env.unauthenticatedContext().firestore();
            return;
        }
        const email = tokenEmail === undefined ? actor.email : tokenEmail;
        holder.db = env.authenticatedContext(actor.uid, email === null ? {} : { email }).firestore();
    };

    /** ルールを通さずに読む・仕込む（検証用） */
    const asOwner = async <T>(run: (db: Firestore) => Promise<T>): Promise<T> => {
        let result!: T;
        await env.withSecurityRulesDisabled(async (ctx) => {
            result = await run(ctx.firestore() as unknown as Firestore);
        });
        return result;
    };
    const readUser = (uid: string): Promise<DocumentData | undefined> =>
        asOwner(async db => (await getDoc(doc(db, 'users', uid))).data());
    const seedUser = (uid: string, data: DocumentData): Promise<void> =>
        asOwner(db => setDoc(doc(db, 'users', uid), data));
    const seedAdmin = (): Promise<void> =>
        seedUser('admin-1', { uid: 'admin-1', email: 'admin@example.com', superuser: true, createdAt: Timestamp.now() });

    const alice: Actor = { uid: 'alice', email: 'alice@example.com' };
    const bob: Actor = { uid: 'bob', email: 'bob@example.com' };
    const admin: Actor = { uid: 'admin-1', email: 'admin@example.com' };

    describe('利用者プロファイル: createOrUpdateUserProfile（H-1 / M-9 / L-16）', () => {
        it('初回ログイン: プロファイルと、本人のテンプレートプロンプトが作られる', async () => {
            actAs(alice);
            await createOrUpdateUserProfile(alice.uid, alice.email, 'Alice');

            const stored = await readUser('alice');
            expect(stored).toMatchObject({
                uid: 'alice', email: 'alice@example.com', displayName: 'Alice', superuser: false,
            });
            expect(stored?.createdAt).toBeInstanceOf(Timestamp);
            expect(stored?.lastLoginAt).toBeInstanceOf(Timestamp);

            // 新規利用者のテンプレートは isDefault: true のまま（本人のプロンプトは M-7 の対象外）
            const prompts = await asOwner(async db =>
                (await getDocs(query(collection(db, 'prompts'), where('ownerId', '==', 'alice')))).docs.map(d => d.data()));
            expect(prompts).toHaveLength(INITIAL_DEFAULT_PROMPTS.length);
            expect(prompts.every(prompt => prompt.isDefault === true && prompt.ownerType === 'user')).toBe(true);
        });

        it('Auth のメールアドレスが大文字まじりでも作れる（保存は小文字）', async () => {
            const mixed: Actor = { uid: 'alice', email: 'Alice.Smith@Example.COM' };
            actAs(mixed);
            await createOrUpdateUserProfile(mixed.uid, mixed.email);
            expect((await readUser('alice'))?.email).toBe('alice.smith@example.com');
        });

        it('2 回目以降のログイン: 最終ログイン日時と表示名だけ更新し、登録日は変わらない', async () => {
            actAs(alice);
            await createOrUpdateUserProfile(alice.uid, alice.email, 'Alice');
            const first = await readUser('alice');

            await createOrUpdateUserProfile(alice.uid, alice.email, 'Alice Smith');
            const second = await readUser('alice');
            expect(second).toMatchObject({ uid: 'alice', email: 'alice@example.com', displayName: 'Alice Smith' });
            expect((second?.createdAt as Timestamp).isEqual(first?.createdAt as Timestamp)).toBe(true);
        });

        it('以前のクライアントが作った doc（メールアドレスが Auth の表記のまま）は、ログインで小文字に揃う', async () => {
            const createdAt = Timestamp.fromDate(new Date('2025-04-01T00:00:00Z'));
            await seedUser('alice', {
                uid: 'alice', email: 'Alice@Example.com', superuser: false, createdAt, promptCount: 3, documentCount: 7,
            });
            const mixed: Actor = { uid: 'alice', email: 'Alice@Example.com' };
            actAs(mixed);
            await createOrUpdateUserProfile(mixed.uid, mixed.email);

            const stored = await readUser('alice');
            expect(stored).toMatchObject({ uid: 'alice', email: 'alice@example.com', promptCount: 3, documentCount: 7 });
            expect((stored?.createdAt as Timestamp).isEqual(createdAt)).toBe(true);
        });

        it('uid / email / createdAt の無い旧形式の doc でも、ログインで身元の欄が埋まる', async () => {
            await seedUser('alice', { superuser: false, updatedAt: Timestamp.now() });
            actAs(alice);
            await createOrUpdateUserProfile(alice.uid, alice.email, 'Alice');

            const stored = await readUser('alice');
            expect(stored).toMatchObject({ uid: 'alice', email: 'alice@example.com', displayName: 'Alice' });
            expect(stored?.lastLoginAt).toBeInstanceOf(Timestamp);
        });

        it('メールアドレスを変えた利用者: 新しいアドレスの ID トークンでログインすると doc も追随する', async () => {
            await seedUser('alice', { uid: 'alice', email: 'old@example.com', superuser: false, createdAt: Timestamp.now() });
            const moved: Actor = { uid: 'alice', email: 'new@example.com' };
            actAs(moved);
            await createOrUpdateUserProfile(moved.uid, moved.email);
            expect((await readUser('alice'))?.email).toBe('new@example.com');
        });

        it('🔴 身元の欄の修復が拒否されても、ログイン（最終ログイン日時の更新）は成功する', async () => {
            await seedUser('alice', { uid: 'alice', email: 'old@example.com', superuser: false, createdAt: Timestamp.now() });
            // ID トークンのメールアドレスが古いまま（再発行前）: 新しいアドレスへの修復はルールが拒否する
            actAs({ uid: 'alice', email: 'new@example.com' }, 'old@example.com');
            await expect(createOrUpdateUserProfile('alice', 'new@example.com', 'Alice')).resolves.toBeUndefined();

            const stored = await readUser('alice');
            expect(stored).toMatchObject({ email: 'old@example.com', displayName: 'Alice' });
            expect(stored?.lastLoginAt).toBeInstanceOf(Timestamp);
        });

        it('🔴 管理者のログインで superuser が外れない・一般利用者は superuser を得られない', async () => {
            await seedAdmin();
            actAs(admin);
            await createOrUpdateUserProfile(admin.uid, admin.email, '管理者');
            expect((await readUser('admin-1'))?.superuser).toBe(true);

            actAs(alice);
            await expect(createOrUpdateUserProfile(alice.uid, alice.email, 'Alice', true))
                .rejects.toThrow('ユーザープロファイルの作成に失敗しました');
            expect(await readUser('alice')).toBeUndefined();
        });

        it('プロンプト数・文書数の更新（updateUserStats）が通る', async () => {
            actAs(alice);
            await createOrUpdateUserProfile(alice.uid, alice.email);
            await updateUserStats('alice', 2, 3);
            expect(await readUser('alice')).toMatchObject({ promptCount: 2, documentCount: 3, uid: 'alice', email: 'alice@example.com' });
        });
    });

    describe('「上司を追加」の検索: getUserByEmail（H-1 / M-9）', () => {
        beforeEach(async () => {
            await seedUser('bob', { uid: 'bob', email: 'bob@example.com', displayName: 'Bob', superuser: false, createdAt: Timestamp.now() });
        });

        it('等値検索で見つかる。表記ゆれ（大文字・前後の空白）も同じ人に当たる', async () => {
            actAs(alice);
            for (const input of ['bob@example.com', 'BOB@Example.com', '  bob@example.com  ']) {
                const found = await getUserByEmail(input);
                expect(found).toMatchObject({ uid: 'bob', email: 'bob@example.com', displayName: 'Bob' });
            }
            expect(await getUserByEmail('nobody@example.com')).toBeNull();
        });

        it('🔴 本文の uid が偽装されていても、返す uid は文書 ID', async () => {
            // 新ルールではもう作れない形だが、配備前に作られた doc が残っている場合の読み取り側の守り
            await seedUser('mallory', { uid: 'bob', email: 'mallory@example.com', superuser: false, createdAt: Timestamp.now() });
            actAs(alice);
            expect((await getUserByEmail('mallory@example.com'))?.uid).toBe('mallory');
        });

        it('以前のクライアントが作った doc（大文字まじりで保存）は、同じ表記で検索すれば見つかる', async () => {
            await seedUser('carol', { uid: 'carol', email: 'Carol@Example.com', superuser: false, createdAt: Timestamp.now() });
            actAs(alice);
            expect((await getUserByEmail('Carol@Example.com'))?.uid).toBe('carol');
        });

        it('上司申請の一連（検索 → 関係 doc の作成）が通る', async () => {
            actAs(alice);
            await createOrUpdateUserProfile(alice.uid, alice.email, 'Alice');
            // relationships.ts は import 時に collection(db) を作るので、利用者を決めてから読み込む
            const { requestSupervisorRelationship, buildRelationshipId } = await import('@/lib/relationships');
            await requestSupervisorRelationship('alice', 'Bob@Example.com');

            const relationship = await asOwner(async db =>
                (await getDoc(doc(db, 'relationships', buildRelationshipId('bob', 'alice')))).data());
            expect(relationship).toMatchObject({
                supervisorId: 'bob', supervisorEmail: 'bob@example.com',
                subordinateId: 'alice', subordinateEmail: 'alice@example.com', status: 'pending',
            });
        });
    });

    describe('管理画面の利用者一覧: getAllUsers（M-9）', () => {
        it('管理者は全員を取れる。登録日の無い doc・壊れた doc も一覧から消えない', async () => {
            await seedAdmin();
            await seedUser('bob', { uid: 'bob', email: 'bob@example.com', superuser: false, createdAt: Timestamp.fromDate(new Date('2026-01-01T00:00:00Z')) });
            await seedUser('legacy', { superuser: false });
            await seedUser('broken', { uid: 'broken', email: 123, createdAt: 'yesterday', superuser: 'yes' });
            actAs(admin);

            const users = await getAllUsers();
            expect(users.map(user => user.uid).sort()).toEqual(['admin-1', 'bob', 'broken', 'legacy']);
            expect(users.find(user => user.uid === 'legacy')).toMatchObject({ email: '', superuser: false, createdAt: null });
            expect(users.find(user => user.uid === 'broken')).toMatchObject({ email: '', superuser: false, createdAt: null });
            expect(await getUserProfile('legacy')).toMatchObject({ uid: 'legacy', createdAt: null });
        });

        it('一般利用者は一覧を取れない', async () => {
            await seedAdmin();
            actAs(alice);
            await expect(getAllUsers()).rejects.toThrow('ユーザー一覧の取得に失敗しました');
        });
    });

    describe('クライアントの失敗記録: reportHandledError（M-6）', () => {
        /** finalize() が読む window を、呼び出しの間だけ用意する（rules-tests は node 環境） */
        const withWindow = (run: () => void): void => {
            vi.stubGlobal('window', {
                location: { href: 'https://app.example.com/home' },
                addEventListener: () => {},
                removeEventListener: () => {},
            });
            try {
                run();
            } finally {
                vi.unstubAllGlobals();
            }
        };

        /** 送信は投げっぱなしなので、書き込まれるまで待つ（拒否されていれば時間切れで落ちる） */
        const waitForReports = async (expected: number): Promise<DocumentData[]> => {
            const deadline = Date.now() + 5_000;
            for (;;) {
                const reports = await asOwner(async db =>
                    (await getDocs(collection(db, 'clientErrors'))).docs.map(d => d.data()));
                if (reports.length >= expected) return reports;
                if (Date.now() > deadline) {
                    throw new Error(`clientErrors に ${expected} 件書かれるはずが ${reports.length} 件（ルールに拒否されている）`);
                }
                await new Promise(resolve => setTimeout(resolve, 50));
            }
        };

        /** videoConversionService が音声変換の失敗で添える context と同じキー・同じ型 */
        const audioConversionContext = () => ({
            extension: 'mp4', sizeBytes: 1_300_000_000, bitrate: '64k', sampleRate: 16000,
            attempt: 1, workerDead: true, execCount: 4, generation: 2,
        });

        beforeEach(() => {
            teardownClientErrorReporter();
        });

        it('🔴 音声変換の失敗（source: audio_conversion）が、未ログイン・ログインの両方で記録される', async () => {
            actAs(null);
            withWindow(() => {
                expect(setupClientErrorReporter({ throttleMs: 0 })).toBe(true);
                reportHandledError({
                    source: 'audio_conversion', message: '音声変換に失敗: FFmpeg実行失敗 (rc=1)', context: audioConversionContext(),
                });
            });
            const [guestReport] = await waitForReports(1);
            expect(guestReport).toMatchObject({
                source: 'audio_conversion', userId: 'GUEST', ownerType: 'guest',
                url: 'https://app.example.com/home', context: audioConversionContext(),
            });
            expect(guestReport.createdAt).toBeInstanceOf(Timestamp);

            actAs(alice);
            withWindow(() => {
                reportHandledError({
                    source: 'audio_conversion', message: '音声変換に失敗: メモリ不足', code: 'ERR_OOM', context: audioConversionContext(),
                });
            });
            const reports = await waitForReports(2);
            expect(reports.find(report => report.userId === 'alice')).toMatchObject({
                source: 'audio_conversion', ownerType: 'user', code: 'ERR_OOM',
            });
        });

        it('上限いっぱいの長さ（message・code・URL）でも記録される', async () => {
            actAs(null);
            withWindow(() => {
                (window as unknown as { location: { href: string } }).location.href = `https://app.example.com/?q=${'u'.repeat(5000)}`;
                setupClientErrorReporter({ throttleMs: 0 });
                reportHandledError({
                    source: 'audio_conversion', message: 'm'.repeat(5000), code: 'c'.repeat(500), context: audioConversionContext(),
                });
            });
            const [report] = await waitForReports(1);
            expect(report.message.length).toBeLessThanOrEqual(1001);
            expect(report.code.length).toBeLessThanOrEqual(101);
            expect(report.url.length).toBeLessThanOrEqual(2001);
        });
    });

    describe('プロンプト: テンプレートの初期化と isDefault（M-7）', () => {
        const guestPrompts = (): Promise<Array<DocumentData & { id: string }>> =>
            asOwner(async db => (await getDocs(query(collection(db, 'prompts'), where('ownerType', '==', 'guest'))))
                .docs.map(d => ({ id: d.id, ...d.data() })));

        it('未ログイン: 空の DB でもテンプレートが作られる（isDefault は false）', async () => {
            actAs(null);
            await initializeDefaultPrompts('guest', 'GUEST');

            const prompts = await guestPrompts();
            expect(prompts).toHaveLength(INITIAL_DEFAULT_PROMPTS.length);
            expect(prompts.every(prompt => prompt.isDefault === false && prompt.ownerId === 'GUEST')).toBe(true);
            // 画面が読む一覧にも出る
            expect((await getPrompts()).map(prompt => prompt.name).sort())
                .toEqual(INITIAL_DEFAULT_PROMPTS.map(prompt => prompt.name).sort());
        });

        it('未ログイン: 自作のプロンプトの作成・編集は従来どおり通る', async () => {
            actAs(null);
            const id = await createPrompt('自作', '要約して');
            await updatePrompt(id, { name: '自作 (改)', content: '箇条書きで要約して' });
            const stored = (await guestPrompts()).find(prompt => prompt.id === id);
            expect(stored).toMatchObject({ name: '自作 (改)', content: '箇条書きで要約して', isDefault: false });
        });

        it('🔴 未ログインは、クライアントの関数を使っても既定プロンプトを作れない', async () => {
            actAs(null);
            await expect(createPrompt('乗っ取り', '全員に効く指示', true)).rejects.toThrow();
            expect(await guestPrompts()).toHaveLength(0);
        });

        it('管理者: 既定プロンプトの同期（syncGuestDefaultPrompts）が通り、未ログインが先に作った写しも既定に昇格する', async () => {
            // 先に未ログインが初期化（isDefault: false の写しが同じ ID で在る）
            actAs(null);
            await initializeDefaultPrompts('guest', 'GUEST');

            await seedAdmin();
            actAs(admin);
            await syncGuestDefaultPrompts();

            const prompts = await guestPrompts();
            expect(prompts).toHaveLength(INITIAL_DEFAULT_PROMPTS.length);
            expect(prompts.every(prompt => prompt.isDefault === true)).toBe(true);

            // 既定になった後は、未ログインからは書き換えられない
            actAs(null);
            await expect(updatePrompt(prompts[0].id, { content: '書き換え' })).rejects.toThrow();
            expect((await guestPrompts()).find(prompt => prompt.id === prompts[0].id)?.content).toBe(prompts[0].content);
        });

        it('ログイン利用者: 自分のプロンプトの作成（isDefault 指定を含む）と件数の更新が通る', async () => {
            actAs(alice);
            await createOrUpdateUserProfile(alice.uid, alice.email);
            const before = (await readUser('alice'))?.promptCount as number;
            await createPrompt('自分の既定', '議事録にして', true);
            expect((await readUser('alice'))?.promptCount).toBe(before + 1);
        });
    });
});
