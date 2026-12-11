/** PSD 파일 한 조각이 보관된 곳 (텔레그램 채널 메시지 하나, 테스트할 때는 로컬 파일 하나) */
export interface PsdPartRef {
  idx: number;
  size: number;
  chatId: string;
  messageId: string;
}

/**
 * PSD 파일 보관소.
 * 큰 파일은 서버가 여러 조각으로 나눠서 넣고, 받을 때 이어 붙여서 내보냄.
 */
export interface PsdFileStore {
  readonly kind: 'telegram' | 'local';
  /** 보관소에 연결돼 있어서 올리기 / 받기를 할 수 있는지 */
  isAvailable(): boolean;
  /** 한 조각 크기 상한 (텔레그램 봇은 파일 하나에 2000MB 까지) */
  readonly maxPartBytes: number;
  start?(): Promise<void>;
  stop?(): Promise<void>;
  /** filePath 파일 전체를 한 조각으로 보관 */
  putPart(opts: { filePath: string; size: number; name: string }): Promise<{ chatId: string; messageId: string }>;
  /** 조각 안의 [offset, offset + length) 바이트를 차례로 내보냄 */
  readPart(part: PsdPartRef, offset: number, length: number): AsyncIterable<Buffer>;
  removePart(part: PsdPartRef): Promise<void>;
}
