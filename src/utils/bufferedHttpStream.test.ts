import timers from 'node:timers';
import { describe, it, expect, vi } from 'vitest';
import { BufferedHttpStream, type HttpRangeFetcher } from './bufferedHttpStream.ts';

type RecordedRequest = {
    readonly start: number;
    readonly end: number;
    readonly signal: AbortSignal;
};

const createBody = (length: number) => Uint8Array.from({ length }, (_, i) => i % 256);

const readAll = async (chunks: AsyncIterable<Uint8Array>) => {
    const parts: Uint8Array[] = [];
    for await (const chunk of chunks) {
        parts.push(chunk);
    }
    return new Uint8Array(Buffer.concat(parts));
};

const createRangeServer = (body: Uint8Array, { reportTotal = true }: { readonly reportTotal?: boolean } = {}) => {
    const requests: RecordedRequest[] = [];
    const fetchRange: HttpRangeFetcher = (start, end, signal) => {
        requests.push({ start, end, signal });
        if (start >= body.byteLength) {
            return Promise.resolve(new Response(null, { status: 416 }));
        }

        const last = Math.min(end, body.byteLength - 1);
        return Promise.resolve(
            new Response(body.slice(start, last + 1), {
                status: 206,
                headers: { 'Content-Range': `bytes ${start}-${last}/${reportTotal ? body.byteLength : '*'}` },
            }),
        );
    };

    return { fetchRange, requests };
};

const createStatusFetcher = (status: number) => {
    let calls = 0;
    const fetchRange: HttpRangeFetcher = () => {
        calls++;
        return Promise.resolve(new Response(null, { status }));
    };

    return {
        fetchRange,
        get calls() {
            return calls;
        },
    };
};

describe('BufferedHttpStream', () => {
    it('reassembles a body split across chunks when Content-Range reports the total', async () => {
        const body = createBody(10);
        const { fetchRange, requests } = createRangeServer(body);

        expect(await readAll(new BufferedHttpStream({ fetchRange, chunkSize: 4 }))).toEqual(body);
        expect(requests.map(({ start, end }) => [start, end])).toEqual([
            [0, 3],
            [4, 7],
            [8, 11],
        ]);
    });

    it('stops at the given contentLength without an extra request', async () => {
        const body = createBody(8);
        const { fetchRange, requests } = createRangeServer(body, { reportTotal: false });

        expect(await readAll(new BufferedHttpStream({ fetchRange, chunkSize: 4, contentLength: 8 }))).toEqual(body);
        expect(requests.map(({ start }) => start)).toEqual([0, 4]);
    });

    it('ends on a short chunk when the length is unknown', async () => {
        const body = createBody(10);
        const { fetchRange, requests } = createRangeServer(body, { reportTotal: false });

        expect(await readAll(new BufferedHttpStream({ fetchRange, chunkSize: 4 }))).toEqual(body);
        expect(requests.map(({ start }) => start)).toEqual([0, 4, 8]);
    });

    it('ends on 416 when the length is unknown and the body is a multiple of the chunk size', async () => {
        const body = createBody(8);
        const { fetchRange, requests } = createRangeServer(body, { reportTotal: false });

        expect(await readAll(new BufferedHttpStream({ fetchRange, chunkSize: 4 }))).toEqual(body);
        expect(requests.map(({ start }) => start)).toEqual([0, 4, 8]);
    });

    it.each<{ readonly name: string; readonly chunkSize: number; readonly headers: Record<string, string> }>([
        { name: 'without Content-Length', chunkSize: 4, headers: {} },
        { name: 'with Content-Length larger than a chunk', chunkSize: 4, headers: { 'Content-Length': '10' } },
        { name: 'with Content-Length within a chunk', chunkSize: 16, headers: { 'Content-Length': '10' } },
    ])(
        'yields the whole body when the server ignores the range at the start ($name)',
        async ({ chunkSize, headers }) => {
            const body = createBody(10);
            let calls = 0;
            const fetchRange: HttpRangeFetcher = () => {
                calls++;
                return Promise.resolve(new Response(body, { status: 200, headers }));
            };

            expect(await readAll(new BufferedHttpStream({ fetchRange, chunkSize }))).toEqual(body);
            expect(calls).toBe(1);
        },
    );

    it('fails when the server ignores the range mid-stream', async () => {
        const body = createBody(10);
        const server = createRangeServer(body);
        let calls = 0;
        const fetchRange: HttpRangeFetcher = (start, end, signal) => {
            calls++;
            return start === 0
                ? server.fetchRange(start, end, signal)
                : Promise.resolve(new Response(body, { status: 200 }));
        };

        await expect(readAll(new BufferedHttpStream({ fetchRange, chunkSize: 4, retryBackoffMs: 0 }))).rejects.toThrow(
            'Server ignored the requested range mid-stream',
        );
        expect(calls).toBe(2);
    });

    it('retries a server error and then succeeds', async () => {
        const body = createBody(4);
        const server = createRangeServer(body);
        let calls = 0;
        const fetchRange: HttpRangeFetcher = (start, end, signal) => {
            calls++;
            return calls === 1
                ? Promise.resolve(new Response(null, { status: 503 }))
                : server.fetchRange(start, end, signal);
        };

        expect(await readAll(new BufferedHttpStream({ fetchRange, chunkSize: 8, retryBackoffMs: 0 }))).toEqual(body);
        expect(calls).toBe(2);
    });

    it('does not retry a client error', async () => {
        const fetcher = createStatusFetcher(404);

        await expect(
            readAll(new BufferedHttpStream({ fetchRange: fetcher.fetchRange, maxAttempts: 3, retryBackoffMs: 0 })),
        ).rejects.toThrow('HTTP request failed with status 404');
        expect(fetcher.calls).toBe(1);
    });

    it('gives up after maxAttempts server errors', async () => {
        const fetcher = createStatusFetcher(503);

        await expect(
            readAll(new BufferedHttpStream({ fetchRange: fetcher.fetchRange, maxAttempts: 3, retryBackoffMs: 0 })),
        ).rejects.toThrow('HTTP request failed with status 503');
        expect(fetcher.calls).toBe(3);
    });

    it('aborts the prefetch when the consumer stops early', async () => {
        const { fetchRange, requests } = createRangeServer(createBody(12));
        const chunks = new BufferedHttpStream({ fetchRange, chunkSize: 4 });

        await chunks.next();
        expect(requests.map(({ start }) => start)).toEqual([0, 4]);
        expect(requests[1]!.signal.aborted).toBe(false);

        await chunks.return();
        expect(requests[1]!.signal.aborted).toBe(true);
    });

    it('serves overlapping next() calls in order', async () => {
        const body = createBody(8);
        const { fetchRange } = createRangeServer(body);
        const chunks = new BufferedHttpStream({ fetchRange, chunkSize: 4 });

        const [first, second, third] = await Promise.all([chunks.next(), chunks.next(), chunks.next()]);

        expect(first).toEqual({ done: false, value: body.slice(0, 4) });
        expect(second).toEqual({ done: false, value: body.slice(4, 8) });
        expect(third).toEqual({ done: true, value: undefined });
    });

    it('makes no request when returned before the first read', async () => {
        const { fetchRange, requests } = createRangeServer(createBody(8));
        const chunks = new BufferedHttpStream({ fetchRange, chunkSize: 4 });

        expect(await chunks.return()).toEqual({ done: true, value: undefined });
        expect(await chunks.next()).toEqual({ done: true, value: undefined });
        expect(requests).toEqual([]);
    });

    it('cancels the response body when the consumer stops during an unranged read', async () => {
        const onCancel = vi.fn();
        const signals: AbortSignal[] = [];
        const fetchRange: HttpRangeFetcher = (_start, _end, signal) => {
            signals.push(signal);
            const body = new ReadableStream<Uint8Array>({
                pull: (controller) => {
                    controller.enqueue(createBody(4));
                },
                cancel: onCancel,
            });
            return Promise.resolve(new Response(body, { status: 200 }));
        };
        const chunks = new BufferedHttpStream({ fetchRange, chunkSize: 4 });

        expect(await chunks.next()).toEqual({ done: false, value: createBody(4) });
        expect(await chunks.return()).toEqual({ done: true, value: undefined });
        expect(onCancel).toHaveBeenCalledOnce();
        expect(signals).toHaveLength(1);
        expect(signals[0]!.aborted).toBe(true);
    });

    it('rejects with the error passed to throw() and stops', async () => {
        const { fetchRange, requests } = createRangeServer(createBody(12));
        const chunks = new BufferedHttpStream({ fetchRange, chunkSize: 4 });
        const error = new Error('consumer failed');

        await chunks.next();
        await expect(chunks.throw(error)).rejects.toBe(error);
        expect(requests[1]!.signal.aborted).toBe(true);
        expect(await chunks.next()).toEqual({ done: true, value: undefined });
    });

    it('reports a prefetch that failed while the consumer was idle on the next read', async () => {
        const server = createRangeServer(createBody(8));
        const fetchRange: HttpRangeFetcher = (start, end, signal) =>
            start === 0 ? server.fetchRange(start, end, signal) : Promise.resolve(new Response(null, { status: 403 }));
        const chunks = new BufferedHttpStream({ fetchRange, chunkSize: 4 });

        await chunks.next();
        // let the prefetch fail before anything awaits it
        await new Promise((resolve) => timers.setImmediate(resolve));

        await expect(chunks.next()).rejects.toThrow('HTTP request failed with status 403');
    });
});
