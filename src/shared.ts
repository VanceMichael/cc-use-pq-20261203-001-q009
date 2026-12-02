
import { createHash } from 'node:crypto';

export class BusinessError extends Error {
  constructor(readonly status: number, readonly code: string, explanation: string) {
    super(explanation);
  }
}

export function check(condition: unknown, code: string, explanation: string, status = 409): asserts condition {
  if (!condition) {
    throw new BusinessError(status, code, explanation);
  }
}

export function object(value: unknown, name: string): Record<string, unknown> {
  check(value !== null && typeof value === 'object' && !Array.isArray(value),
    'INVALID_INPUT', name + ' 必须是对象', 400);
  return value as Record<string, unknown>;
}

export function keys(value: Record<string, unknown>, allowed: readonly string[]): void {
  for (const key of Object.keys(value)) {
    check(allowed.includes(key), 'INVALID_INPUT', '无法识别的字段 ' + key, 400);
  }
}

export function id(value: unknown, name: string): string {
  check(typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/.test(value),
    'INVALID_INPUT', name + ' 需要一个编号', 400);
  return value;
}

export function label(value: unknown, name: string, length = 160): string {
  check(typeof value === 'string' && value.trim().length > 0 && value.length <= length
    && !/[\u0000-\u001f\u007f]/u.test(value), 'INVALID_INPUT', name + ' 需要填写有效文字', 400);
  return value.trim();
}

export function count(value: unknown, name: string, min = 1, max = 1_000_000): number {
  check(typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max,
    'INVALID_INPUT', name + ' 数量超出允许范围', 400);
  return value;
}

export function list(value: unknown, name: string, max: number, min = 1): unknown[] {
  check(Array.isArray(value) && value.length >= min && value.length <= max,
    'INVALID_INPUT', name + ' 数量超出允许范围', 400);
  return value;
}

export function pick<T extends string>(value: unknown, choices: readonly T[], name: string): T {
  check(choices.some(choice => choice === value), 'INVALID_INPUT', name + ' 值无效', 400);
  return value as T;
}

export function instant(value: unknown, name: string): string {
  check(typeof value === 'string' && /^20\d\d-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(value),
    'INVALID_TIME', name + ' 需要 UTC 时间（精确到秒）', 400);
  const date = new Date(value);
  check(Number.isFinite(date.getTime()) && date.toISOString().replace('.000Z', 'Z') === value,
    'INVALID_TIME', name + ' 不是有效日期', 400);
  return value;
}

export function wholeSeconds(value: Date): string {
  return value.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

export function upperSeconds(at: string, seconds: number): string {
  return wholeSeconds(new Date(Date.parse(at) + seconds * 1000));
}

export function canonical(value: unknown): string {
  return JSON.stringify(value, (_, current) => {
    if (current === null || typeof current !== 'object' || Array.isArray(current)) {
      return current;
    }
    return Object.fromEntries(Object.keys(current).sort().map(key => [key, current[key]]));
  });
}

export function fingerprint(value: unknown): string {
  return createHash('sha256').update(canonical(value)).digest('hex');
}

export function indexOfUnique<T>(entries: T[], getKey: (item: T) => string, name: string): Map<string, T> {
  const result = new Map<string, T>();
  for (const entry of entries) {
    const key = getKey(entry);
    check(!result.has(key), 'DUPLICATE_ENTRY', name + ' 出现重复编号 ' + key, 400);
    result.set(key, entry);
  }
  return result;
}

export function sum<T>(items: Iterable<T>, value: (item: T) => number): number {
  let result = 0;
  for (const item of items) {
    result += value(item);
  }
  return result;
}

export function unexpected(value: never): never {
  throw new Error('未处理类型 ' + String(value));
}
