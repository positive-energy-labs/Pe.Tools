export class LocalOpError {
  readonly key: string;
  readonly note: string;
  readonly statusCode?: number;
  readonly _tag = "LocalOpError";
  constructor(key: string, note: string, statusCode?: number) {
    this.key = key;
    this.note = note;
    this.statusCode = statusCode;
  }
  get message() {
    return `${this.key} failed in @pe/host: ${this.note}`;
  }
}

export function localOpHttpStatus(error: unknown): number {
  return error instanceof LocalOpError && error.statusCode ? error.statusCode : 500;
}
