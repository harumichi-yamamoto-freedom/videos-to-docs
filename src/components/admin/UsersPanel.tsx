'use client';

import React, { useState, useEffect } from 'react';
import { getAllUsers, UserProfile } from '@/lib/userManagement';
import { RefreshCw, Users as UsersIcon } from 'lucide-react';
import { logAudit } from '@/lib/auditLog';
import { createLogger } from '@/lib/logger';

const usersPanelLogger = createLogger('UsersPanel');

export default function UsersPanel() {
    const [users, setUsers] = useState<UserProfile[]>([]);
    const [loading, setLoading] = useState(true);
    const [loadError, setLoadError] = useState<string | null>(null);

    useEffect(() => {
        loadUsers();
    }, []);

    const loadUsers = async () => {
        try {
            setLoading(true);
            setLoadError(null);
            const data = await getAllUsers();
            setUsers(data);
            await logAudit('admin_user_view', 'users', 'all');
        } catch (error) {
            usersPanelLogger.error('ユーザー一覧の取得に失敗', error);
            setLoadError('ユーザー一覧を取得できませんでした。通信状況を確認して、もう一度お試しください。');
        } finally {
            setLoading(false);
        }
    };

    return (
        <div>
            <div className="flex items-center justify-between mb-6">
                <div>
                    <h2 className="text-2xl font-bold text-gray-900">ユーザー一覧</h2>
                    <p className="text-gray-600 text-sm mt-1">全ユーザーの情報と統計</p>
                </div>
                <button
                    onClick={loadUsers}
                    disabled={loading}
                    className="px-4 py-2 bg-purple-600 text-white rounded-lg hover:bg-purple-700 transition-colors flex items-center gap-2 disabled:opacity-50"
                >
                    <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
                    更新
                </button>
            </div>

            {loadError && (
                <div
                    role="alert"
                    className="mb-4 flex flex-wrap items-center gap-3 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800"
                >
                    <p className="min-w-0 flex-1">{loadError}</p>
                    <button
                        type="button"
                        onClick={loadUsers}
                        disabled={loading}
                        className="shrink-0 rounded-lg border border-red-300 bg-white px-3 py-1.5 text-xs font-medium text-red-700 transition-colors hover:bg-red-100 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                        再試行
                    </button>
                </div>
            )}

            {loading ? (
                <div className="text-center py-12">
                    <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-purple-600 mx-auto mb-4"></div>
                    <p className="text-gray-600">読み込み中...</p>
                </div>
            ) : (
                <div>
                    <div className="mb-4 flex items-center gap-2 text-gray-600">
                        <UsersIcon className="w-5 h-5" />
                        <span>合計: {users.length}人</span>
                    </div>

                    <div className="overflow-x-auto">
                        <table className="w-full">
                            <thead className="bg-gray-50">
                                <tr>
                                    <th className="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase">メール</th>
                                    <th className="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase">表示名</th>
                                    <th className="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase">権限</th>
                                    <th className="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase">プロンプト</th>
                                    <th className="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase">文書</th>
                                    <th className="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase">登録日</th>
                                    <th className="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase">最終ログイン</th>
                                </tr>
                            </thead>
                            <tbody className="divide-y divide-gray-200">
                                {users.map((user) => {
                                    // 登録日が欠けた・壊れた doc は null で届く (userManagement.toUserProfile)。「-」で出す
                                    const createdAt = user.createdAt
                                        ? (user.createdAt instanceof Date
                                            ? user.createdAt
                                            : user.createdAt.toDate())
                                        : null;
                                    const lastLoginAt = user.lastLoginAt
                                        ? (user.lastLoginAt instanceof Date
                                            ? user.lastLoginAt
                                            : user.lastLoginAt.toDate())
                                        : null;

                                    return (
                                        <tr key={user.uid} className="hover:bg-gray-50">
                                            <td className="px-4 py-3 text-sm text-gray-900">{user.email}</td>
                                            <td className="px-4 py-3 text-sm text-gray-600">{user.displayName || '-'}</td>
                                            <td className="px-4 py-3 text-sm">
                                                {user.superuser ? (
                                                    <span className="px-2 py-1 bg-purple-100 text-purple-800 rounded text-xs font-medium">
                                                        管理者
                                                    </span>
                                                ) : (
                                                    <span className="px-2 py-1 bg-gray-100 text-gray-800 rounded text-xs">
                                                        一般
                                                    </span>
                                                )}
                                            </td>
                                            <td className="px-4 py-3 text-sm text-gray-600">{user.promptCount || 0}</td>
                                            <td className="px-4 py-3 text-sm text-gray-600">{user.documentCount || 0}</td>
                                            <td className="px-4 py-3 text-sm text-gray-600">
                                                {createdAt ? createdAt.toLocaleDateString('ja-JP') : '-'}
                                            </td>
                                            <td className="px-4 py-3 text-sm text-gray-600">
                                                {lastLoginAt ? lastLoginAt.toLocaleDateString('ja-JP') : '-'}
                                            </td>
                                        </tr>
                                    );
                                })}
                            </tbody>
                        </table>
                        {users.length === 0 && (
                            <div className="text-center py-12 text-gray-500">
                                ユーザーがいません
                            </div>
                        )}
                    </div>
                </div>
            )}
        </div>
    );
}

