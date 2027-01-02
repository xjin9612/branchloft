// 依 key 排隊：順序、失敗後繼續、不同 key 互不影響
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runExclusive } from '../src/git/exclusive';

test('同一個 key 依序執行，前一個失敗不影響下一個；不同 key 不互相等待', async () => {
  const log: string[] = [];
  let fail = () => {};
  const first = runExclusive('a', () => {
    log.push('1 開始');
    return new Promise<void>((_, reject) => (fail = () => reject(new Error('1'))));
  });
  const second = runExclusive('a', async () => {
    log.push('2');
    return 'ok';
  });
  // 1 還沒結束時，另一個 key 已可完成
  await runExclusive('b', async () => void log.push('3'));
  assert.deepEqual(log.sort(), ['1 開始', '3']);
  fail();
  await assert.rejects(first, /1/);
  assert.equal(await second, 'ok');
});
