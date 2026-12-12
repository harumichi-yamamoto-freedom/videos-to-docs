/**
 * ユーザー管理
 */

import { db } from './firebase';
import { collection, doc, getDoc, setDoc, getDocs, query, runTransaction, serverTimestamp, Timestamp, where, limit, type DocumentData } from 'firebase/firestore';
import { createLogger } from './logger';

const userManagementLogger = createLogger('userManagement');

export interface UserProfile {
    /** 🔴 常に文書 ID (= Auth の uid)。本文の `uid` フィールドは信用しない (監査 H-1 / M-9) */
    uid: string;
    email: string;
    displayName?: string;
    superuser: boolean;
    /** 欠落・型異常の doc では null (監査 M-9: 1 件の壊れた doc で一覧全体を落とさない) */
    createdAt: Date | Timestamp | null;
    lastLoginAt?: Date | Timestamp;
    promptCount?: number;
    documentCount?: number;
}

/**
 * メールアドレスの保存・検索用の正規形 (前後の空白を除き、小文字にする)。
 * Firebase Auth はメールアドレスの大文字小文字を区別しないので、表記の違いで
 * 「上司を追加」の検索が外れないよう、保存と検索の両方をこの形に揃える (監査 L-16)。
 */
export function normalizeEmail(email: string | null | undefined): string {
    return (email ?? '').trim().toLowerCase();
}

/** Firestore の Timestamp / Date だけを Date にする。文字列・数値・欠落・壊れた値は null (例外にしない) */
function toDateOrNull(value: unknown): Date | null {
    try {
        if (value instanceof Date) {
            return Number.isNaN(value.getTime()) ? null : value;
        }
        if (value && typeof value === 'object' && typeof (value as { toDate?: unknown }).toDate === 'function') {
            const date = (value as { toDate: () => unknown }).toDate();
            return date instanceof Date && !Number.isNaN(date.getTime()) ? date : null;
        }
    } catch {
        // 壊れた値は欠落と同じ扱いにする
    }
    return null;
}

const toCount = (value: unknown): number | undefined =>
    typeof value === 'number' && Number.isFinite(value) ? value : undefined;

/**
 * users doc → UserProfile。🔴 uid は必ず文書 ID から取る。
 * 本文は本人が書ける領域なので、型が違っても例外にせず、表示できる形に丸める
 * (firestore.rules が uid / email / createdAt を固定するが、ルール導入前の doc と多重防御のため)。
 */
function toUserProfile(docId: string, data: DocumentData | undefined): UserProfile {
    const source = data ?? {};
    const lastLoginAt = toDateOrNull(source.lastLoginAt);
    return {
        uid: docId,
        email: typeof source.email === 'string' ? source.email : '',
        displayName: typeof source.displayName === 'string' ? source.displayName : undefined,
        superuser: source.superuser === true,
        createdAt: toDateOrNull(source.createdAt),
        lastLoginAt: lastLoginAt ?? undefined,
        promptCount: toCount(source.promptCount),
        documentCount: toCount(source.documentCount),
    };
}

/**
 * ユーザープロファイルを作成または更新
 */
export async function createOrUpdateUserProfile(
    uid: string,
    email: string,
    displayName?: string,
    superuser: boolean = false
): Promise<void> {
    // 🔴 email は Auth のメールアドレス (呼び出し側が user.email を渡す)。firestore.rules は
    //    ID トークンの email と一致する値しか受け付けない (監査 H-1)。保存は正規形 (小文字) に揃える。
    const normalizedEmail = normalizeEmail(email);

    try {
        const userRef = doc(db, 'users', uid);
        const userSnap = await getDoc(userRef);

        if (userSnap.exists()) {
            // 既存ユーザーの場合、最終ログイン日時のみ更新
            const updateData: Record<string, string | object> = {
                lastLoginAt: serverTimestamp(),
            };

            // displayNameがある場合のみ更新
            if (displayName) {
                updateData.displayName = displayName;
            } else if (!userSnap.data().displayName && displayName !== undefined) {
                // 既存データにもなく、新しい値もない場合は何もしない
            }

            // 自己修復: 身元の欄 (uid / email) が欠けている・表記が正規形でない・古い doc を、
            // ログインのたびに Auth の値へ寄せる。食い違っている欄だけを書く
            // (ルールは「既存値のまま」か「自分の Auth のメールアドレス」しか通さない)。
            const existing = userSnap.data();
            const identityRepair: Record<string, string> = {};
            if (existing.uid !== uid) {
                identityRepair.uid = uid;
            }
            if (normalizedEmail && existing.email !== normalizedEmail) {
                identityRepair.email = normalizedEmail;
            }

            if (Object.keys(identityRepair).length === 0) {
                await setDoc(userRef, updateData, { merge: true });
            } else {
                try {
                    await setDoc(userRef, { ...updateData, ...identityRepair }, { merge: true });
                } catch (error) {
                    // 修復がルールに拒否されても (ID トークンのメールアドレスが古い等)、従来の更新
                    // (最終ログイン日時・表示名) まで巻き添えにしない。修復は次のログインでまた試す。
                    userManagementLogger.warn('ユーザープロファイルの身元欄の修復に失敗。修復なしで更新する', {
                        uid,
                        repairedFields: Object.keys(identityRepair).join(','),
                        reason: error instanceof Error ? error.message : String(error),
                    });
                    await setDoc(userRef, updateData, { merge: true });
                }
            }
        } else {
            // 新規ユーザーの場合
            const userData: Record<string, string | number | boolean | object> = {
                uid,
                email: normalizedEmail,
                superuser,
                createdAt: serverTimestamp(),
                lastLoginAt: serverTimestamp(),
                promptCount: 0,
                documentCount: 0,
            };

            // displayNameがある場合のみ追加
            if (displayName) {
                userData.displayName = displayName;
            }

            await setDoc(userRef, userData);

            // 新規ユーザーのデフォルトプロンプトを作成
            try {
                const { createDefaultPromptsForUser } = await import('./prompts');
                await createDefaultPromptsForUser(uid, 'user');
            } catch (error) {
                userManagementLogger.error('デフォルトプロンプトの作成に失敗（ユーザー作成は成功）', error, {
                    uid,
                });
                // エラーが発生してもユーザー作成は成功扱い
            }
        }
    } catch (error) {
        userManagementLogger.error('ユーザープロファイルの作成または更新に失敗', error, { uid, email });
        throw new Error('ユーザープロファイルの作成に失敗しました');
    }
}

/**
 * ユーザープロファイルを取得
 */
export async function getUserProfile(uid: string): Promise<UserProfile | null> {
    try {
        const userRef = doc(db, 'users', uid);
        const userSnap = await getDoc(userRef);

        if (userSnap.exists()) {
            return toUserProfile(userSnap.id, userSnap.data());
        }

        return null;
    } catch (error) {
        userManagementLogger.error('ユーザープロファイルの取得に失敗', error, { uid });
        return null;
    }
}

/**
 * すべてのユーザーを取得（管理者用）
 */
export async function getAllUsers(): Promise<UserProfile[]> {
    try {
        // 🔴 orderBy('createdAt') をクエリに付けない。Firestore は並び替えの欄が無い doc を結果から
        //    落とすので、createdAt の欠けた利用者が管理画面の一覧から消える (監査 M-9)。
        //    全件を取り、ここで登録日の新しい順に並べる (登録日の無い doc は末尾)。
        const snapshot = await getDocs(collection(db, 'users'));
        const users: UserProfile[] = [];

        snapshot.forEach((docSnap) => {
            // 1 件の壊れた doc で一覧全体を落とさない (toUserProfile は例外を投げない)
            users.push(toUserProfile(docSnap.id, docSnap.data()));
        });

        const createdAtMs = (user: UserProfile): number =>
            user.createdAt instanceof Date ? user.createdAt.getTime() : Number.NEGATIVE_INFINITY;
        users.sort((left, right) => {
            const diff = createdAtMs(right) - createdAtMs(left);
            // 両方とも登録日が無いと -Infinity 同士の差が NaN になるので、uid で順序を決める
            return Number.isNaN(diff) || diff === 0 ? left.uid.localeCompare(right.uid) : diff;
        });

        return users;
    } catch (error) {
        userManagementLogger.error('ユーザー一覧の取得に失敗', error);
        throw new Error('ユーザー一覧の取得に失敗しました');
    }
}

/**
 * メールアドレスからユーザープロファイルを取得（「上司を追加」の検索）
 *
 * 🔴 返す uid は必ず文書 ID (= Auth の uid)。本文の `uid` フィールドは使わない。
 *    本文は本人が書ける領域で、ここの uid がそのまま上司-部下の関係 doc の supervisorId になる
 *    (= 閲覧権限の宛先)。本文の値を信じると、検索結果を他人の uid へ向けられる (監査 H-1)。
 *
 * 検索は等値 + limit(1) だけ (firestore.rules の `users` の list がこの形しか通さない)。
 * 正規形 (小文字) で引き、無ければ入力そのままの表記でもう一度だけ引く:
 * 正規形で保存するようになる前に作られた doc は、Auth が返した表記のまま入っている (監査 L-16)。
 */
export async function getUserByEmail(email: string): Promise<UserProfile | null> {
    try {
        userManagementLogger.info('メールアドレスによるユーザー検索を開始', { email });
        const trimmed = (email ?? '').trim();
        const candidates = [...new Set([normalizeEmail(trimmed), trimmed])].filter(candidate => candidate !== '');

        for (const candidate of candidates) {
            const q = query(
                collection(db, 'users'),
                where('email', '==', candidate),
                limit(1)
            );

            const snapshot = await getDocs(q);
            if (snapshot.empty) {
                continue;
            }

            const docSnap = snapshot.docs[0];
            const userProfile = toUserProfile(docSnap.id, docSnap.data());
            userManagementLogger.info('メールアドレスによるユーザー検索が完了', {
                email,
                uid: userProfile.uid,
            });
            return userProfile;
        }

        userManagementLogger.warn('メールアドレスによるユーザー検索に一致なし', { email });
        return null;
    } catch (error) {
        userManagementLogger.error('メールアドレスによるユーザー検索に失敗', error, { email });
        return null;
    }
}

/**
 * ユーザーが管理者かどうかをチェック
 */
export async function isSuperuser(uid: string): Promise<boolean> {
    try {
        const profile = await getUserProfile(uid);
        return profile?.superuser || false;
    } catch (error) {
        userManagementLogger.error('管理者権限チェックに失敗', error, { uid });
        return false;
    }
}

/**
 * ユーザーの統計情報を更新
 *
 * 読み取り時点の絶対値を setDoc で書き戻すと、並行する別の更新（プロンプト作成と
 * 文書保存の同時実行など）を巻き戻す。競合時に再試行されるトランザクションで
 * 「現在値 + 増分」を適用し、二重減算などでカウンタが負に沈まないよう 0 で止める。
 */
export async function updateUserStats(uid: string, incrementPrompts: number = 0, incrementDocuments: number = 0): Promise<void> {
    try {
        const userRef = doc(db, 'users', uid);
        await runTransaction(db, async (transaction) => {
            const userSnap = await transaction.get(userRef);
            if (!userSnap.exists()) return;

            const data = userSnap.data();
            transaction.update(userRef, {
                promptCount: Math.max(0, (data.promptCount || 0) + incrementPrompts),
                documentCount: Math.max(0, (data.documentCount || 0) + incrementDocuments),
            });
        });
    } catch (error) {
        userManagementLogger.error('ユーザー統計情報の更新に失敗', error, {
            uid,
            incrementPrompts,
            incrementDocuments,
        });
    }
}

