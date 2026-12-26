export const object = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
export const integer = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value);
