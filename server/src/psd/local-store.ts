import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import type { PsdFileStore, PsdPartRef } from './types.js';

/** 텔레그램 없이 테스트할 때: 조각을 로컬 폴더에 파일로 보관 */
export class LocalPsdStore implements PsdFileStore {
  readonly kind = 'local' as const;
  constructor(
    private readonly root: string,
    readonly maxPartBytes = 1900 * 1024 * 1024,
  ) {}

  isAvailable(): boolean {
    return true;
  }

  private file(id: string): string {
    if (!/^[\w-]+$/.test(id)) throw new Error('잘못된 조각 ID');
    return path.join(this.root, `${id}.bin`);
  }

  async putPart(opts: { filePath: string; size: number; name: string }) {
    await fs.mkdir(this.root, { recursive: true });
    const id = crypto.randomUUID();
    await fs.copyFile(opts.filePath, this.file(id));
    return { chatId: 'local', messageId: id };
  }

  async *readPart(part: PsdPartRef, offset: number, length: number): AsyncIterable<Buffer> {
    if (length <= 0) return;
    const stream = createReadStream(this.file(part.messageId), { start: offset, end: offset + length - 1, highWaterMark: 256 * 1024 });
    for await (const chunk of stream) yield chunk as Buffer;
  }

  async removePart(part: PsdPartRef): Promise<void> {
    await fs.rm(this.file(part.messageId), { force: true });
  }
}
