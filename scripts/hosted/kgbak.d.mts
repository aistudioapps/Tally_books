// Type declarations for kgbak.mjs (used by the tests in tests/scripts and tests/db).
export declare const MAGIC: Buffer;
export declare const FORMAT_VERSION: number;
export declare const HEADER_LENGTH: number;
export declare const TAG_LENGTH: number;
export declare const DEFAULT_KDF: Readonly<{ logN: number; r: number; p: number }>;
export declare const DEFAULT_CHUNK_LOG2: number;

export type KgbakErrorCode =
  "not_kgbak" | "unsupported_version" | "bad_header" | "wrong_passphrase" | "altered" | "truncated" | "trailing_data";

export declare class KgbakError extends Error {
  readonly code: KgbakErrorCode;
  constructor(code: KgbakErrorCode);
}

export interface Kdf {
  logN: number;
  r: number;
  p: number;
}

export declare function buildHeader(parts: { kdf: Kdf; chunkLog2: number; salt: Buffer; nonce: Buffer }): Buffer;
export declare function parseHeader(bytes: Buffer): {
  kdf: Kdf;
  chunkLog2: number;
  chunkSize: number;
  salt: Buffer;
  nonce: Buffer;
  bytes: Buffer;
};
export declare function encryptStream(
  source: AsyncIterable<Buffer | Uint8Array>,
  passphrase: string,
  options?: { kdf?: Kdf; chunkLog2?: number; salt?: Buffer; nonce?: Buffer },
): AsyncGenerator<Buffer, void, void>;
export declare function decryptStream(
  source: AsyncIterable<Buffer | Uint8Array>,
  passphrase: string,
): AsyncGenerator<Buffer, void, void>;
export declare function tap(
  onChunk: (piece: Buffer) => void,
): (source: AsyncIterable<Buffer>) => AsyncGenerator<Buffer, void, void>;
export declare function readEncryptedFile(
  file: string,
  passphrase: string,
  onPlain: (piece: Buffer) => void,
): Promise<number>;
export declare function decryptFile(options: {
  inFile: string;
  outFile: string;
  passphrase: string;
  expected?: { sizeBytes: number; sha256: string };
}): Promise<{ bytes: number; sha256: string }>;
