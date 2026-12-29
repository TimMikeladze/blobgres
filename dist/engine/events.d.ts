export interface EventSink {
    send(event: string, data: unknown): void;
    /** End the stream; with an error, send it as an `error` event first. */
    close(error?: {
        message: string;
        code?: string;
    }): void;
    readonly closed: boolean;
}
/** A stream and its sink. `onClose` runs once, whether the reader cancelled or the sink closed. */
export declare function eventStream(onClose: () => void): {
    stream: ReadableStream<Uint8Array>;
    sink: EventSink;
};
export declare const EVENT_STREAM_HEADERS: {
    "content-type": string;
    "cache-control": string;
    "x-accel-buffering": string;
};
