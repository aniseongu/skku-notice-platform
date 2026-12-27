import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

// package.json의 overrides로 workbox-build가 쓰는 glob을 올렸다. 맞지 않는 조합이면 빌드는 성공한 채
// 하위 폴더 파일이 서비스 워커 precache에서 조용히 빠지므로(36개 → 12개), 그 조합 그대로 `**/`를 확인한다.
test('the glob that workbox-build uses still finds files in subfolders', () => {
  const require = createRequire(import.meta.url);
  const { globSync } = require(require.resolve('glob', { paths: [require.resolve('workbox-build')] }));
  const root = mkdtempSync(path.join(tmpdir(), 'precache-glob-'));
  try {
    mkdirSync(path.join(root, 'code'));
    writeFileSync(path.join(root, 'index.html'), '');
    writeFileSync(path.join(root, 'code', 'app.js'), '');
    const found = globSync('**/*.{html,js}', { cwd: root, nodir: true, posix: true }).sort();
    assert.deepEqual(found, ['code/app.js', 'index.html']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
