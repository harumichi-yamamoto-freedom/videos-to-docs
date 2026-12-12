/**
 * rules-tests 共通: Firestore エミュレータへの接続と、実ルール (firestore.rules) の読み込み。
 *
 * 実行: `npm run test:rules`（`firebase emulators:exec` が Firestore エミュレータを立てて vitest を回す）。
 *
 * 🔴 skip と失敗の境界（監査 M-8: CI でルールのテストが 1 件も走っていなかった）
 *   - `emulators:exec` の配下では `FIRESTORE_EMULATOR_HOST` が設定される。このときエミュレータに
 *     接続できなければ **skip ではなく失敗** にする（CI で黙って 0 件になるのを防ぐ）。
 *   - 素の `npm test` では変数が無いので、既定の 127.0.0.1:8080 に居なければ skip（従来どおり）。
 *
 * 🔴 テストファイルごとに別の projectId を使う。vitest はファイルを並列に走らせるので、
 *    同じ projectId だと beforeEach の clearFirestore() が他ファイルのデータを消す。
 */
import { initializeTestEnvironment, type RulesTestEnvironment } from '@firebase/rules-unit-testing';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 8080;

function resolveEmulatorAddress(): { host: string; port: number; required: boolean } {
    const raw = process.env.FIRESTORE_EMULATOR_HOST?.trim();
    const required = Boolean(raw) || process.env.RULES_TESTS_REQUIRE_EMULATOR === '1';
    if (!raw) return { host: DEFAULT_HOST, port: DEFAULT_PORT, required };
    const separator = raw.lastIndexOf(':');
    const port = separator >= 0 ? Number(raw.slice(separator + 1)) : NaN;
    if (separator <= 0 || !Number.isInteger(port) || port <= 0) {
        throw new Error(`FIRESTORE_EMULATOR_HOST の形式が不正: ${raw}（host:port を想定）`);
    }
    return { host: raw.slice(0, separator), port, required };
}

const address = resolveEmulatorAddress();

export const EMULATOR_HOST = address.host;
export const EMULATOR_PORT = address.port;

export const emulatorUp: boolean = await fetch(`http://${EMULATOR_HOST}:${EMULATOR_PORT}/`)
    .then(response => response.ok)
    .catch(() => false);

if (!emulatorUp && address.required) {
    throw new Error(
        `Firestore エミュレータ (${EMULATOR_HOST}:${EMULATOR_PORT}) に接続できない。`
        + 'emulators:exec の配下ではルールのテストを skip にしない（npm run test:rules を確認）。',
    );
}

/** 実ルール。RULES_FILE で別のルールを差せる（旧ルールで落ちることを確かめる変異検証用） */
export const loadRules = (): string =>
    readFileSync(process.env.RULES_FILE ?? resolve(__dirname, '..', 'firestore.rules'), 'utf8');

/** テストファイルごとに独立した環境を作る。`name` は英小文字とハイフン（projectId の一部になる） */
export function createRulesEnvironment(name: string): Promise<RulesTestEnvironment> {
    return initializeTestEnvironment({
        projectId: `demo-vtd-rules-${name}`,
        firestore: { host: EMULATOR_HOST, port: EMULATOR_PORT, rules: loadRules() },
    });
}
