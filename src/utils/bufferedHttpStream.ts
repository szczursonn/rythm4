import timersp from 'node:timers/promises';

export type HttpRangeFetcher = (start: number, end: number, signal: AbortSignal) => Promise<Response>;

class HttpStreamError extends Error {
    public readonly status;

    public constructor(status: number, message = `HTTP request failed with status ${status}`) {
        super(message);
        this.name = 'HttpStreamError';
        this.status = status;
    }
}

type FetchChunkResult =
    | { readonly type: 'chunk'; readonly data: Uint8Array; readonly totalLength: number | null }
    | { readonly type: 'end' }
    | { readonly type: 'unranged'; readonly body: ReadableStream<Uint8Array> };

type ReadState =
    | { readonly type: 'idle' } // nothing requested yet
    | { readonly type: 'ranged'; readonly start: number; readonly pending: Promise<FetchChunkResult> }
    | { readonly type: 'unranged'; readonly body: AsyncIterator<Uint8Array> }
    | { readonly type: 'ended' }; // nothing more to read

export class BufferedHttpStream implements AsyncGenerator<Uint8Array, void, undefined> {
    static readonly #DEFAULT_CHUNK_SIZE = 2 * 1024 * 1024; // 2MiB
    static readonly #DEFAULT_MAX_ATTEMPTS = 3;
    static readonly #DEFAULT_RETRY_BACKOFF_MS = 500;
    static readonly #CONTENT_RANGE_TOTAL_REGEX = /^bytes \d+-\d+\/(\d+)$/;

    readonly #fetchRange;
    readonly #chunkSize;
    readonly #maxAttempts;
    readonly #retryBackoffMs;
    readonly #abortController = new AbortController();

    #totalLength;
    #state: ReadState = { type: 'idle' };
    // like an async generator, next/return/throw run one at a time in call order
    #queue: Promise<unknown> = Promise.resolve();

    public constructor({
        fetchRange,
        contentLength,
        chunkSize = BufferedHttpStream.#DEFAULT_CHUNK_SIZE,
        maxAttempts = BufferedHttpStream.#DEFAULT_MAX_ATTEMPTS,
        retryBackoffMs = BufferedHttpStream.#DEFAULT_RETRY_BACKOFF_MS,
    }: {
        readonly fetchRange: HttpRangeFetcher;
        readonly contentLength?: number | null;
        readonly chunkSize?: number;
        readonly maxAttempts?: number;
        readonly retryBackoffMs?: number;
    }) {
        this.#fetchRange = fetchRange;
        this.#chunkSize = chunkSize;
        this.#maxAttempts = maxAttempts;
        this.#retryBackoffMs = retryBackoffMs;
        // a zero length is treated as unknown rather than as an empty resource
        this.#totalLength = contentLength && contentLength > 0 ? contentLength : null;
    }

    public next() {
        return this.#enqueue(() => this.#next());
    }

    public return() {
        return this.#enqueue(async (): Promise<IteratorResult<Uint8Array, void>> => {
            await this.#close();
            return { done: true, value: undefined };
        });
    }

    public throw(err: unknown) {
        return this.#enqueue(async (): Promise<IteratorResult<Uint8Array, void>> => {
            try {
                await this.#close();
            } catch {
                // the consumer's error takes precedence
            }
            throw err;
        });
    }

    public [Symbol.asyncIterator]() {
        return this;
    }

    public async [Symbol.asyncDispose]() {
        await this.return();
    }

    #enqueue<T>(step: () => Promise<T>) {
        const result = this.#queue.then(step);
        this.#queue = result.catch(() => {
            // a failed step must not block the ones queued after it
        });
        return result;
    }

    async #next(): Promise<IteratorResult<Uint8Array, void>> {
        try {
            const chunk = await this.#readChunk();
            if (chunk !== null) {
                return { done: false, value: chunk };
            }
        } catch (err) {
            this.#finish();
            throw err;
        }

        this.#finish();
        return { done: true, value: undefined };
    }

    // resolves to null once there is nothing more to read
    async #readChunk(): Promise<Uint8Array | null> {
        const state = this.#state;
        switch (state.type) {
            case 'idle':
                this.#state = this.#createRangedState(0);
                return this.#readChunk();
            case 'ranged':
                return this.#readRangedChunk(state.start, state.pending);
            case 'unranged': {
                const result = await state.body.next();
                return result.done ? null : result.value;
            }
            case 'ended':
                return null;
        }
    }

    async #readRangedChunk(start: number, pending: Promise<FetchChunkResult>) {
        const result = await pending;

        if (result.type === 'end') {
            return null;
        }

        if (result.type === 'unranged') {
            this.#state = { type: 'unranged', body: result.body[Symbol.asyncIterator]() };
            return this.#readChunk();
        }

        this.#totalLength ??= result.totalLength;
        const nextStart = start + result.data.byteLength;
        // without a known length, a short chunk means end of a resource
        const isLast =
            result.data.byteLength === 0 ||
            (this.#totalLength !== null ? nextStart >= this.#totalLength : result.data.byteLength < this.#chunkSize);

        // prefetch while the current chunk is consumed
        this.#state = isLast ? { type: 'ended' } : this.#createRangedState(nextStart);

        // an empty chunk is always the last one
        return result.data.byteLength > 0 ? result.data : null;
    }

    #createRangedState(start: number): ReadState {
        const pending = this.#fetchChunkWithRetries(start);
        pending.catch(() => {
            // surfaced by the read that awaits it, until then it must not count as unhandled
        });
        return { type: 'ranged', start, pending };
    }

    // early stop requested by the consumer
    async #close() {
        const state = this.#state;
        try {
            if (state.type === 'unranged') {
                // cancel the body before aborting, which would error it
                await state.body.return?.();
            }
        } finally {
            this.#finish();
        }
    }

    #finish() {
        this.#state = { type: 'ended' };
        this.#abortController.abort();
    }

    async #fetchChunkWithRetries(start: number) {
        const signal = this.#abortController.signal;
        for (let attempt = 1; ; attempt++) {
            try {
                return await this.#fetchChunk(start);
            } catch (err) {
                const isClientError = err instanceof HttpStreamError && err.status < 500;
                if (signal.aborted || isClientError || attempt >= this.#maxAttempts) {
                    throw err;
                }
            }

            await timersp.setTimeout(this.#retryBackoffMs * attempt, undefined, { signal });
        }
    }

    async #fetchChunk(start: number): Promise<FetchChunkResult> {
        const end = start + this.#chunkSize - 1;
        const response = await this.#fetchRange(start, end, this.#abortController.signal);

        // range starts past the end
        if (response.status === 416 && start > 0) {
            await BufferedHttpStream.#discardBody(response);
            return { type: 'end' };
        }

        if (!response.ok) {
            await BufferedHttpStream.#discardBody(response);
            throw new HttpStreamError(response.status);
        }

        if (response.status !== 206) {
            const responseLength = BufferedHttpStream.#parseNonNegativeInt(response.headers.get('Content-Length'));
            if (responseLength === null || responseLength > this.#chunkSize) {
                if (start === 0 && response.body) {
                    return { type: 'unranged', body: response.body };
                }

                await BufferedHttpStream.#discardBody(response);
                throw new HttpStreamError(response.status, 'Server ignored the requested range mid-stream');
            }
        }

        return {
            type: 'chunk',
            data: new Uint8Array(await response.arrayBuffer()),
            totalLength: BufferedHttpStream.#parseNonNegativeInt(
                BufferedHttpStream.#CONTENT_RANGE_TOTAL_REGEX.exec(response.headers.get('Content-Range') ?? '')?.[1],
            ),
        };
    }

    static async #discardBody(response: Response) {
        try {
            await response.body?.cancel();
        } catch {}
    }

    static #parseNonNegativeInt(value: string | null | undefined) {
        if (!value) {
            return null;
        }
        const parsed = Number(value);
        return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
    }
}
