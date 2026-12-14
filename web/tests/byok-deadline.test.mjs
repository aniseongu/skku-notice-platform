import assert from 'node:assert/strict';
import test from 'node:test';
import { isOpenPeriodStart } from '../../supabase/functions/byok/deadline.ts';

test('a rolling recruitment opening is not a closing date, while an explicit deadline still counts', () => {
  const at = '2026-12-14T14:59:00Z';
  const body = '모집 기간: 2026년 12월 14일 ~ 채용 시까지\n인턴십 기간: 12월 19일부터 약 3개월';
  assert.ok(isOpenPeriodStart(at, body));
  assert.equal(isOpenPeriodStart(at, body, '서류 제출: 12월 14일까지'), false);
  assert.equal(isOpenPeriodStart(at, body, '서류 제출: 12월 14일 18:00까지'), false);
  assert.equal(isOpenPeriodStart(at, '모집 기간: 2025년 12월 14일 ~ 채용 시까지'), false);
  assert.equal(isOpenPeriodStart(at, '지원 기간: 12/13~12/14'), false);
});
