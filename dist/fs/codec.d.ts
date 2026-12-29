/**
 * Synchronous chunk codecs. PGlite's filesystem calls are synchronous, so the async
 * CompressionStream is not an option inside the read/write path.
 *
 * Stored chunk format (fs_meta chunkFormat = 2):
 *   empty blob        -> all zeros
 *   [0x00, ...raw]    -> uncompressed
 *   [0x01, ...zstd]   -> zstd frame (content size included)
 * Format 1 (databases created before codecs existed) stores raw bytes with no header.
 */
export interface ChunkCodec {
    readonly name: string;
    compress(raw: Uint8Array): Uint8Array;
    decompress(z: Uint8Array): Uint8Array;
}
export declare const TAG_RAW = 0;
export declare const TAG_ZSTD = 1;
export declare function encodeChunk(raw: Uint8Array, codec: ChunkCodec | undefined): Uint8Array;
/** Decode a stored chunk (format 2) into `into` (pre-zeroed). */
export declare function decodeChunkInto(stored: Uint8Array, into: Uint8Array, codec: ChunkCodec | undefined): void;
/**
 * zstd via @bokuweb/zstd-wasm. Its WASM is instantiated once (async); compress/decompress are
 * synchronous afterwards. Level 1 measured ~4x on typical row data at ~260 MB/s compress and
 * ~690 MB/s decompress in V8.
 */
export declare function createZstdCodec(level?: number, wasmBytes?: ArrayBuffer | Uint8Array): Promise<ChunkCodec>;
