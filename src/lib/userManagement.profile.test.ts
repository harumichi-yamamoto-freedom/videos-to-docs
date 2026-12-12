import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * users プロファイルの読み書きの錠（監査 H-1 / M-9 / L-16）。
 *
 *  - 返す uid は必ず文書 ID。本文の `uid` は本人が書ける領域なので信用しない
 *    （getUserByEmail の uid は上司-部下の関係 doc の supervisorId = 閲覧権限の宛先になる）
 *  - 1 件の壊れた doc（createdAt が文字列・欠落）で管理画面の一覧全体を落とさない・一覧から消さない
 *  - メールアドレスは正規形（小文字）で保存・検索し、正規形になる前の doc も引ける
 *  - 身元の欄の自己修復がルールに拒否されても、従来の更新（最終ログイン日時・表示名）は通す
 *
 * ルール側の錠は rules-tests/firestore.users.test.ts（エミュレータで実ルールを評価）。
 */

interface FakeDoc {
    id: string;
    data: Record<string, unknown>;
}

const mocks = vi.hoisted(() => ({
    db: { name: 'fake-firestore' },
    /** users コレクションの中身（文書 ID 順に並べて返す = Firestore の等値クエリの既定順） */
    users: new Map<string, Record<string, unknown>>(),
    setDocCalls: [] as Array<{ id: string; data: Record<string, unknown>; options?: unknown }>,
    /** setDoc を失敗させる判定（ルールの拒否を模す） */
    rejectSetDoc: null as ((data: Record<string, unknown>) => boolean) | null,
    whereCalls: [] as Array<[string, string, unknown]>,
    orderBy: vi.fn(),
    limit: vi.fn((count: number) => ({ kind: 'limit', count })),
    createDefaultPromptsForUser: vi.fn(async () => undefined),
    loggerWarn: vi.fn(),
    loggerError: vi.fn(),
    serverTimestamp: { server: 'timestamp' },
}));

const timestamp = (iso: string) => ({ toDate: () => new Date(iso) });

vi.mock('./firebase', () => ({ db: mocks.db }));
vi.mock('./logger', () => ({
    createLogger: () => ({ info: vi.fn(), warn: mocks.loggerWarn, error: mocks.loggerError }),
}));
vi.mock('./prompts', () => ({ createDefaultPromptsForUser: mocks.createDefaultPromptsForUser }));

vi.mock('firebase/firestore', () => {
    const snapshotOf = (docs: FakeDoc[]) => ({
        empty: docs.length === 0,
        docs: docs.map(entry => ({ id: entry.id, data: () => ({ ...entry.data }) })),
        forEach(callback: (doc: { id: string; data: () => Record<string, unknown> }) => void) {
            this.docs.forEach(callback);
        },
    });
    const sorted = (): FakeDoc[] =>
        [...mocks.users.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([id, data]) => ({ id, data }));

    return {
        collection: (_db: unknown, name: string) => ({ kind: 'collection', name }),
        doc: (_db: unknown, _collection: string, id: string) => ({ kind: 'doc', id }),
        where: (field: string, operator: string, value: unknown) => {
            mocks.whereCalls.push([field, operator, value]);
            return { kind: 'where', field, operator, value };
        },
        orderBy: mocks.orderBy,
        limit: mocks.limit,
        query: (_collection: unknown, ...constraints: Array<{ kind: string; field?: string; value?: unknown; count?: number }>) => ({
            kind: 'query', constraints,
        }),
        getDocs: async (target: { kind: string; constraints?: Array<{ kind: string; field?: string; value?: unknown; count?: number }> }) => {
            let docs = sorted();
            for (const constraint of target.constraints ?? []) {
                if (constraint.kind === 'where') {
                    docs = docs.filter(entry => entry.data[constraint.field as string] === constraint.value);
                }
                if (constraint.kind === 'limit') {
                    docs = docs.slice(0, constraint.count);
                }
            }
            return snapshotOf(docs);
        },
        getDoc: async (ref: { id: string }) => {
            const data = mocks.users.get(ref.id);
            return { id: ref.id, exists: () => data !== undefined, data: () => ({ ...(data ?? {}) }) };
        },
        setDoc: async (ref: { id: string }, data: Record<string, unknown>, options?: { merge?: boolean }) => {
            mocks.setDocCalls.push({ id: ref.id, data: { ...data }, options });
            if (mocks.rejectSetDoc?.(data)) {
                throw Object.assign(new Error('Missing or insufficient permissions.'), { code: 'permission-denied' });
            }
            mocks.users.set(ref.id, options?.merge ? { ...(mocks.users.get(ref.id) ?? {}), ...data } : { ...data });
        },
        runTransaction: vi.fn(),
        serverTimestamp: () => mocks.serverTimestamp,
        Timestamp: class {},
    };
});

import {
    createOrUpdateUserProfile, getAllUsers, getUserByEmail, getUserProfile, normalizeEmail,
} from './userManagement';

beforeEach(() => {
    mocks.users.clear();
    mocks.setDocCalls.length = 0;
    mocks.whereCalls.length = 0;
    mocks.rejectSetDoc = null;
    mocks.orderBy.mockClear();
    mocks.limit.mockClear();
    mocks.createDefaultPromptsForUser.mockClear();
    mocks.loggerWarn.mockClear();
    mocks.loggerError.mockClear();
});

describe('normalizeEmail', () => {
    it('前後の空白を除き、小文字にする', () => {
        expect(normalizeEmail('  Boss.Name@Example.COM ')).toBe('boss.name@example.com');
        expect(normalizeEmail(null)).toBe('');
        expect(normalizeEmail(undefined)).toBe('');
    });
});

describe('getUserByEmail（H-1: uid は文書 ID が正本）', () => {
    it('本文の uid が別の値でも、返す uid は文書 ID', async () => {
        mocks.users.set('real-doc-id', {
            uid: 'someone-else', email: 'boss@example.com', displayName: '上司', createdAt: timestamp('2026-08-01T00:00:00Z'),
        });

        const profile = await getUserByEmail('boss@example.com');

        expect(profile?.uid).toBe('real-doc-id');
        expect(profile).toMatchObject({ email: 'boss@example.com', displayName: '上司', superuser: false });
    });

    it('本文に uid が無い doc でも、文書 ID を返す', async () => {
        mocks.users.set('legacy-doc', { email: 'legacy@example.com' });
        expect((await getUserByEmail('legacy@example.com'))?.uid).toBe('legacy-doc');
    });

    it('入力の大文字小文字と前後の空白を正規化して引く（L-16）', async () => {
        mocks.users.set('boss', { uid: 'boss', email: 'boss@example.com' });

        const profile = await getUserByEmail('  Boss@Example.COM ');

        expect(profile?.uid).toBe('boss');
        expect(mocks.whereCalls[0]).toEqual(['email', '==', 'boss@example.com']);
        // 正規形で見つかったら 2 回目は引かない
        expect(mocks.whereCalls).toHaveLength(1);
    });

    it('正規形になる前に保存された大文字混じりの doc は、入力そのままの表記で引き当てる', async () => {
        mocks.users.set('mixed', { uid: 'mixed', email: 'Mixed.Case@Example.com' });

        const profile = await getUserByEmail('Mixed.Case@Example.com');

        expect(profile?.uid).toBe('mixed');
        expect(mocks.whereCalls).toEqual([
            ['email', '==', 'mixed.case@example.com'],
            ['email', '==', 'Mixed.Case@Example.com'],
        ]);
    });

    it('検索はどの回も等値 + limit(1)（firestore.rules の list が通す唯一の形）', async () => {
        await getUserByEmail('Nobody@Example.com');

        expect(mocks.whereCalls.every(([field, operator]) => field === 'email' && operator === '==')).toBe(true);
        expect(mocks.limit.mock.calls).toEqual([[1], [1]]);
        expect(mocks.orderBy).not.toHaveBeenCalled();
    });

    it('一致が無ければ null。既に正規形の入力は 1 回しか引かない', async () => {
        expect(await getUserByEmail('nobody@example.com')).toBeNull();
        expect(mocks.whereCalls).toHaveLength(1);
    });

    it('空の入力は問い合わせずに null', async () => {
        expect(await getUserByEmail('   ')).toBeNull();
        expect(mocks.whereCalls).toHaveLength(0);
    });

    it('createdAt が壊れていても落とさない', async () => {
        mocks.users.set('broken', { email: 'broken@example.com', createdAt: 'not-a-timestamp', lastLoginAt: 12345 });

        const profile = await getUserByEmail('broken@example.com');

        expect(profile).toMatchObject({ uid: 'broken', createdAt: null });
        expect(profile?.lastLoginAt).toBeUndefined();
        expect(mocks.loggerError).not.toHaveBeenCalled();
    });
});

describe('getAllUsers（M-9: 1 件の壊れた doc で一覧全体を落とさない）', () => {
    it('createdAt が文字列・欠落・toDate が例外でも、全員を返す', async () => {
        mocks.users.set('ok', { uid: 'ok', email: 'ok@example.com', createdAt: timestamp('2026-08-01T00:00:00Z') });
        mocks.users.set('string-created', { uid: 'string-created', email: 's@example.com', createdAt: '2026-01-01' });
        mocks.users.set('no-created', { uid: 'no-created', email: 'n@example.com' });
        mocks.users.set('throwing', {
            uid: 'throwing', email: 't@example.com',
            createdAt: { toDate: () => { throw new Error('broken timestamp'); } },
            lastLoginAt: 'yesterday',
        });

        const users = await getAllUsers();

        expect(users.map(user => user.uid).sort()).toEqual(['no-created', 'ok', 'string-created', 'throwing']);
        expect(users.find(user => user.uid === 'ok')?.createdAt).toEqual(new Date('2026-08-01T00:00:00Z'));
        for (const uid of ['string-created', 'no-created', 'throwing']) {
            expect(users.find(user => user.uid === uid)?.createdAt).toBeNull();
        }
        expect(users.find(user => user.uid === 'throwing')?.lastLoginAt).toBeUndefined();
    });

    it('クエリに orderBy を付けない（並び替えの欄が無い doc が結果から落ちるのを防ぐ）', async () => {
        mocks.users.set('no-created', { email: 'n@example.com' });

        const users = await getAllUsers();

        expect(mocks.orderBy).not.toHaveBeenCalled();
        expect(users.map(user => user.uid)).toEqual(['no-created']);
    });

    it('登録日の新しい順に並べ、登録日の無い doc は末尾（その中は uid 順）', async () => {
        mocks.users.set('b-old', { createdAt: timestamp('2026-01-01T00:00:00Z') });
        mocks.users.set('z-missing', {});
        mocks.users.set('a-new', { createdAt: timestamp('2026-12-01T00:00:00Z') });
        mocks.users.set('c-missing', { createdAt: 42 });
        mocks.users.set('m-mid', { createdAt: timestamp('2026-06-01T00:00:00Z') });

        expect((await getAllUsers()).map(user => user.uid)).toEqual(['a-new', 'm-mid', 'b-old', 'c-missing', 'z-missing']);
    });

    it('uid は文書 ID。本文の uid・型の違う欄は表示できる形に丸める', async () => {
        mocks.users.set('doc-id', {
            uid: 'tampered', email: 123, displayName: { nested: true }, superuser: 'yes',
            promptCount: 'many', documentCount: 4, createdAt: timestamp('2026-08-01T00:00:00Z'),
        });

        const [user] = await getAllUsers();

        expect(user).toMatchObject({ uid: 'doc-id', email: '', superuser: false, documentCount: 4 });
        expect(user.displayName).toBeUndefined();
        expect(user.promptCount).toBeUndefined();
    });
});

describe('getUserProfile', () => {
    it('uid は文書 ID。createdAt が無くても null を返さない（プロファイルは在る）', async () => {
        mocks.users.set('u1', { uid: 'other', email: 'u1@example.com', superuser: true });

        const profile = await getUserProfile('u1');

        expect(profile).toMatchObject({ uid: 'u1', email: 'u1@example.com', superuser: true, createdAt: null });
        expect(mocks.loggerError).not.toHaveBeenCalled();
    });

    it('doc が無ければ null', async () => {
        expect(await getUserProfile('missing')).toBeNull();
    });
});

describe('createOrUpdateUserProfile（H-1 / L-16: email は Auth の値を正規形で保存）', () => {
    it('新規: uid・正規形の email・サーバ時刻の createdAt で作る（ルールが要求する形）', async () => {
        await createOrUpdateUserProfile('new-user', 'New.User@Example.com', '新人');

        expect(mocks.setDocCalls).toHaveLength(1);
        expect(mocks.setDocCalls[0]).toMatchObject({
            id: 'new-user',
            data: {
                uid: 'new-user', email: 'new.user@example.com', superuser: false, displayName: '新人',
                createdAt: mocks.serverTimestamp, lastLoginAt: mocks.serverTimestamp, promptCount: 0, documentCount: 0,
            },
        });
        expect(mocks.setDocCalls[0].options).toBeUndefined();
        expect(mocks.createDefaultPromptsForUser).toHaveBeenCalledWith('new-user', 'user');
    });

    it('既存: 身元の欄が揃っていれば、最終ログイン日時（と表示名）だけを merge する', async () => {
        mocks.users.set('u1', { uid: 'u1', email: 'u1@example.com', createdAt: timestamp('2026-08-01T00:00:00Z') });

        await createOrUpdateUserProfile('u1', 'u1@example.com', '表示名');

        expect(mocks.setDocCalls).toEqual([
            { id: 'u1', data: { lastLoginAt: mocks.serverTimestamp, displayName: '表示名' }, options: { merge: true } },
        ]);
    });

    it('既存: 大文字混じりの email と欠けた uid を、ログイン時に Auth の値へ寄せる', async () => {
        mocks.users.set('u1', { email: 'U1@Example.com' });

        await createOrUpdateUserProfile('u1', 'U1@Example.com');

        expect(mocks.setDocCalls).toEqual([
            { id: 'u1', data: { lastLoginAt: mocks.serverTimestamp, uid: 'u1', email: 'u1@example.com' }, options: { merge: true } },
        ]);
    });

    it('既存: email が渡されない呼び出し（空文字）では email を書かない', async () => {
        mocks.users.set('u1', { uid: 'u1', email: 'u1@example.com' });

        await createOrUpdateUserProfile('u1', '', '新しい表示名');

        expect(mocks.setDocCalls).toEqual([
            { id: 'u1', data: { lastLoginAt: mocks.serverTimestamp, displayName: '新しい表示名' }, options: { merge: true } },
        ]);
    });

    it('既存: 修復がルールに拒否されても、修復なしでもう一度書いて従来の更新は通す', async () => {
        mocks.users.set('u1', { uid: 'u1', email: 'old@example.com' });
        mocks.rejectSetDoc = data => 'email' in data || 'uid' in data;

        await expect(createOrUpdateUserProfile('u1', 'new@example.com', '表示名')).resolves.toBeUndefined();

        expect(mocks.setDocCalls.map(call => call.data)).toEqual([
            { lastLoginAt: mocks.serverTimestamp, displayName: '表示名', email: 'new@example.com' },
            { lastLoginAt: mocks.serverTimestamp, displayName: '表示名' },
        ]);
        expect(mocks.users.get('u1')).toMatchObject({ email: 'old@example.com', displayName: '表示名' });
        expect(mocks.loggerWarn).toHaveBeenCalledTimes(1);
    });

    it('既存: 修復なしの更新まで拒否されたら、従来どおり失敗として伝える', async () => {
        mocks.users.set('u1', { uid: 'u1', email: 'u1@example.com' });
        mocks.rejectSetDoc = () => true;

        await expect(createOrUpdateUserProfile('u1', 'u1@example.com')).rejects.toThrow('ユーザープロファイルの作成に失敗しました');
    });
});
