import type { CutChunk, FsNode } from "../fs/do-storage-fs.js";
export declare function gzip(data: Uint8Array): Promise<Uint8Array>;
export declare function gunzip(data: Uint8Array): Promise<Uint8Array>;
/** Where one chunk lives inside a pack object (absolute byte offset; only for un-gzipped packs). */
export interface ChunkLoc {
    fid: number;
    idx: number;
    ver: number;
    off: number;
    len: number;
}
export declare function encodePack(chunks: CutChunk[], o?: {
    fmt?: number;
    gzip?: boolean;
}): Promise<{
    bytes: Uint8Array;
    raw: number;
    locs: ChunkLoc[] | null;
}>;
export declare function decodePack(bytes: Uint8Array): Promise<{
    checksummed: boolean;
    fmt: number;
    chunks: CutChunk[];
    locs: ChunkLoc[] | null;
}>;
export declare function encodeNodes(nodes: FsNode[]): Promise<Uint8Array>;
export declare function decodeNodes(bytes: Uint8Array): Promise<FsNode[]>;
export interface IndexRows {
    packs: string[];
    sizes: number[];
    rows: Uint32Array;
}
export declare function encodeIndex(ix: IndexRows): Promise<Uint8Array>;
export declare function decodeIndex(bytes: Uint8Array): Promise<IndexRows>;
