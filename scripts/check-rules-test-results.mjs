#!/usr/bin/env node
/**
 * Firestore ルールのテスト（rules-tests/）が「本当に走って全件通った」ことを確かめる（監査 M-8）。
 *
 * rules-tests はエミュレータが居ないと skip になる作りなので、CI で 1 件も走っていなくても
 * vitest は成功で終わっていた。`npm run test:rules:ci` が vitest の JSON レポートを書き出し、
 * このスクリプトが「1 件以上走った・skip が 0・失敗が 0」でなければ exit 1 にする。
 *
 * 使い方: node scripts/check-rules-test-results.mjs <vitest の JSON レポートのパス>
 */
import { readFileSync } from 'node:fs';

const reportPath = process.argv[2];
if (!reportPath) {
    console.error('使い方: node scripts/check-rules-test-results.mjs <vitest の JSON レポートのパス>');
    process.exit(2);
}

let report;
try {
    report = JSON.parse(readFileSync(reportPath, 'utf8'));
} catch (error) {
    console.error(`ルールのテストの結果 (${reportPath}) を読めない: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
}

const count = (key) => (Number.isInteger(report[key]) ? report[key] : NaN);
const total = count('numTotalTests');
const passed = count('numPassedTests');
const failed = count('numFailedTests');
const skipped = count('numPendingTests') + count('numTodoTests');
const files = Array.isArray(report.testResults) ? report.testResults.length : 0;

console.log(`Firestore rules tests: ${passed} passed / ${failed} failed / ${skipped} skipped (total ${total}, ${files} files)`);

const problems = [];
if (![total, passed, failed, skipped].every(Number.isFinite)) problems.push('レポートの件数を読み取れない');
if (!(total > 0)) problems.push('テストが 1 件も走っていない');
if (failed !== 0) problems.push(`失敗が ${failed} 件ある`);
if (skipped !== 0) problems.push(`skip が ${skipped} 件ある（エミュレータに接続できていない・it.skip が残っている）`);
if (passed !== total) problems.push(`通過 ${passed} 件が全 ${total} 件と一致しない`);
if (report.success !== true) problems.push('vitest が成功を報告していない');

if (problems.length > 0) {
    for (const problem of problems) console.error(`NG: ${problem}`);
    process.exit(1);
}
console.log('OK: ルールのテストは全件走り、全件通った（skip 0）');
