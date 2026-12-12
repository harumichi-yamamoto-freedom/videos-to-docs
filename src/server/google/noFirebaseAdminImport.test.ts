/**
 * 静的検査: `src/` 配下に firebase-admin (サブパス含む) の import が 1 つも無いこと。
 *
 * 🔴 なぜ錠にするか (Phase 0 の実測): firebase-admin/firestore は読み込んだ時点で protobufjs が
 *    文字列からコードを生成し、Cloudflare Workers (workerd) では `EvalError` になる。
 *    1 つでも import が残ると、そのルートは要求を処理する前に 500 になる。
 *    vinext は依存を全て束ねるので、devDependencies へ移しただけでは防げない。
 *
 * firebase-admin は `scripts/` の運用スクリプト (手元の Node で走る) だけが使う。
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = resolve(__dirname, '..', '..', '..');
const SRC = join(ROOT, 'src');
const SOURCE_FILE = /\.(?:[cm]?[jt]sx?)$/;

// このファイル自身が検査に掛からないよう、対象の名前は分けて組み立てる
const PACKAGE = ['firebase', 'admin'].join('-');
const SPECIFIER = `['"\`]${PACKAGE}(?:/[^'"\`]*)?['"\`]`;
/** import / export … from・副作用 import・動的 import・require・vi.mock などのモジュール指定 */
const IMPORT_PATTERNS: RegExp[] = [
    new RegExp(`\\bfrom\\s*${SPECIFIER}`),
    new RegExp(`\\bimport\\s*${SPECIFIER}`),
    new RegExp(`\\bimport\\s*\\(\\s*${SPECIFIER}`),
    new RegExp(`\\brequire\\s*\\(\\s*${SPECIFIER}`),
    new RegExp(`\\b(?:mock|doMock|unmock|importActual|importMock|hoisted)\\s*(?:<[^>]*>)?\\s*\\(\\s*${SPECIFIER}`),
];

function listSourceFiles(dir: string): string[] {
    const files: string[] = [];
    for (const entry of readdirSync(dir)) {
        const path = join(dir, entry);
        if (statSync(path).isDirectory()) files.push(...listSourceFiles(path));
        else if (SOURCE_FILE.test(entry)) files.push(path);
    }
    return files;
}

const findImports = (text: string): string[] =>
    text.split('\n').filter(line => IMPORT_PATTERNS.some(pattern => pattern.test(line)));

describe(`${PACKAGE} を src/ から import しない`, () => {
    it('検査の式が、実際の書き方を拾える (検査そのものの確認)', () => {
        const samples = [
            `import { getFirestore } from '${PACKAGE}/firestore';`,
            `import * as admin from "${PACKAGE}";`,
            `import '${PACKAGE}/app';`,
            `export { FieldValue } from '${PACKAGE}/firestore';`,
            `const admin = await import('${PACKAGE}/auth');`,
            `const admin = require("${PACKAGE}");`,
            `vi.mock('${PACKAGE}/firestore', () => ({}));`,
            `import type { Firestore } from '${PACKAGE}/firestore';`,
        ];
        for (const sample of samples) expect(findImports(sample)).toEqual([sample]);

        const harmless = [
            `// 以前は ${PACKAGE} の verifyIdToken を使っていた`,
            ` * ${PACKAGE}/firestore の置き換え`,
            `import { initializeApp } from 'firebase/app';`,
            `import { x } from '${PACKAGE}-like-package';`,
        ];
        for (const sample of harmless) expect(findImports(sample)).toEqual([]);
    });

    it('src/ 配下の全ソース (テストも含む) に import が 0 件', () => {
        const files = listSourceFiles(SRC);
        // 検査対象を取りこぼしていないこと (サーバコード・API ルート・ライブラリが入っている)
        expect(files.length).toBeGreaterThan(100);
        expect(files.some(file => file.endsWith(join('src', 'server', 'auth.ts')))).toBe(true);
        expect(files.some(file => file.endsWith(join('app', 'api', 'generate', 'route.ts')))).toBe(true);

        const offenders = files.flatMap(file =>
            findImports(readFileSync(file, 'utf8')).map(line => `${relative(ROOT, file)}: ${line.trim()}`));
        expect(offenders).toEqual([]);
    });

    it('package.json: 実行時の依存 (dependencies) に無く、運用スクリプト用の devDependencies に在る。jose は dependencies', () => {
        const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as {
            dependencies?: Record<string, string>; devDependencies?: Record<string, string>;
        };
        expect(pkg.dependencies?.[PACKAGE]).toBeUndefined();
        expect(pkg.devDependencies?.[PACKAGE]).toBeDefined();
        expect(pkg.dependencies?.jose).toMatch(/^\^6\./);
    });
});
