/**
 * The README's "Timing out the upstream call" `fetch` wrapper, run as written between a real
 * `@ai-sdk/gateway` client and a fake gateway that the sample's `fetch` reaches. The sample's
 * `setTimeout` and `clearTimeout` are bound to a timer the test fires by hand, so no real time passes.
 * No gateway key, server or network is needed.
 */

import { readFileSync } from "node:fs";
import { createGateway } from "@ai-sdk/gateway";
import type { LanguageModelV4StreamPart } from "@ai-sdk/provider";
import ts from "@typescript/typescript6";
import { generateText, streamText } from "ai";
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import type { GatewayProxyLogger } from "./logger";
import { createGatewayProxy } from "./proxy";
import type { CreateGatewayProxyOptions } from "./types";

const MODEL = "test/fake-model";
const GATEWAY_KEY = "timeout-dummy-gateway-key";
const GATEWAY_URL = "https://gateway.test/v4/ai";
const ROUTE_URL = "https://app.test/api/ai";

const usage = {
	inputTokens: { total: 7, noCache: 7, cacheRead: 0, cacheWrite: 0 },
	outputTokens: { total: 5, text: 5, reasoning: 0 },
};

const streamParts: LanguageModelV4StreamPart[] = [
	{ type: "stream-start", warnings: [] },
	{ type: "text-start", id: "t1" },
	{ type: "text-delta", id: "t1", delta: "Hello " },
	{ type: "text-delta", id: "t1", delta: "slowly" },
	{ type: "text-end", id: "t1" },
	{ type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage },
];

type Proxy = (request: Request) => Promise<Response>;
type Timer = { ms: number; fire: () => void; cleared: boolean };

const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");

function readmeSample(): string {
	const start = readme.indexOf("\n### Timing out the upstream call\n");
	const end = readme.indexOf("\n### ", start + 1);
	const code = readme.slice(start, end).match(/^```typescript\n([\s\S]*?)^```$/m)?.[1];
	if (start === -1 || !code) throw new Error("README has no Timing out the upstream call sample");
	return code;
}

// Runs the sample as written, with its global fetch and timers bound to the fake gateway and test timers.
function readmeProxy(
	options: CreateGatewayProxyOptions,
	gateway: typeof fetch,
	timers: Timer[],
): Proxy {
	const script = `${
		ts.transpileModule(readmeSample(), {
			compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
		}).outputText
	}\nexports.proxy = proxy;`;
	const require = (name: string) => {
		if (name !== "ai-gateway-proxy") throw new Error(`unexpected import ${name}`);
		return {
			createGatewayProxy: (sampleOptions: CreateGatewayProxyOptions = {}) =>
				createGatewayProxy({ ...options, ...sampleOptions }),
		};
	};
	const setTimeout = (callback: () => void, ms: number) => {
		const timer: Timer = { ms, fire: callback, cleared: false };
		timers.push(timer);
		return timer;
	};
	const clearTimeout = (timer: Timer) => {
		timer.cleared = true;
	};
	const exports: { proxy?: Proxy } = {};
	new Function("exports", "require", "fetch", "setTimeout", "clearTimeout", script)(
		exports,
		require,
		gateway,
		setTimeout,
		clearTimeout,
	);
	if (typeof exports.proxy !== "function") throw new Error("README timeout sample has no proxy");
	return exports.proxy;
}

function languageModelCall(signal?: AbortSignal): Request {
	return new Request(`${ROUTE_URL}/language-model`, {
		method: "POST",
		headers: { "content-type": "application/json", "ai-language-model-id": MODEL },
		body: JSON.stringify({ prompt: [] }),
		signal,
	});
}

describe("README Timing out the upstream call", () => {
	let upstream: { url: string; redirect: RequestRedirect | undefined; signal: AbortSignal }[];
	let timers: Timer[];
	let logger: { error: Mock<GatewayProxyLogger["error"]> };
	let onCall: (signal: AbortSignal) => Promise<Response>;
	let proxy: Proxy;

	// Waits for the upstream signal's abort, as a fetch to a gateway that never answers does.
	const neverAnswers = (signal: AbortSignal) =>
		new Promise<Response>((_, reject) => {
			signal.addEventListener("abort", () => reject(signal.reason), { once: true });
		});

	beforeEach(() => {
		vi.stubEnv("AI_GATEWAY_API_KEY", GATEWAY_KEY);
		upstream = [];
		timers = [];
		logger = { error: vi.fn<GatewayProxyLogger["error"]>() };
		proxy = readmeProxy(
			{
				baseUrl: GATEWAY_URL,
				logger,
				extractPath: (request) => new URL(request.url).pathname.replace(/^\/api\/ai\//, ""),
			},
			async (input, init) => {
				const signal = init?.signal as AbortSignal;
				upstream.push({ url: String(input), redirect: init?.redirect, signal });
				return onCall(signal);
			},
			timers,
		);
	});

	afterEach(() => {
		vi.unstubAllEnvs();
	});

	function client() {
		return createGateway({
			baseURL: ROUTE_URL,
			apiKey: "caller-token",
			fetch: async (input, init) => proxy(new Request(input, init)),
		});
	}

	it("answers 500 proxy_failed and aborts the upstream request when the gateway misses the deadline", async () => {
		onCall = (signal) => {
			const pending = neverAnswers(signal);
			timers.at(-1)?.fire();
			return pending;
		};

		const response = await proxy(languageModelCall());

		expect(timers).toHaveLength(1);
		expect(timers[0].ms).toBe(30_000);
		expect(response.status).toBe(500);
		expect(await response.json()).toMatchObject({
			error: { type: "proxy_error", code: "proxy_failed" },
		});
		expect(upstream).toHaveLength(1);
		expect(upstream[0].url).toBe(`${GATEWAY_URL}/language-model`);
		expect(upstream[0].redirect).toBe("manual");
		expect(upstream[0].signal.aborted).toBe(true);
		expect(logger.error).toHaveBeenCalledWith(
			"AI Gateway proxy request failed:",
			expect.objectContaining({ message: "AI Gateway did not answer in time" }),
		);
	});

	it("gives the AI SDK client a 500 it retries", async () => {
		onCall = (signal) => {
			const pending = neverAnswers(signal);
			timers.at(-1)?.fire();
			return pending;
		};

		const error = await generateText({
			model: client()(MODEL),
			prompt: "Hi",
			maxRetries: 1,
		}).catch((e: unknown) => e);

		expect(upstream).toHaveLength(2);
		expect(upstream.every(({ signal }) => signal.aborted)).toBe(true);
		expect(error).toMatchObject({
			lastError: { statusCode: 500, message: "Error proxying request to AI Gateway" },
		});
	});

	it("answers 499 and cancels the upstream request when the client aborts before the deadline", async () => {
		const client = new AbortController();
		onCall = (signal) => {
			const pending = neverAnswers(signal);
			client.abort();
			return pending;
		};

		const response = await proxy(languageModelCall(client.signal));

		expect(response.status).toBe(499);
		expect(upstream[0].signal.aborted).toBe(true);
		expect(timers[0].cleared).toBe(true);
		expect(logger.error).not.toHaveBeenCalled();
	});

	it("clears the deadline once the gateway answers, so a stream longer than it is not cut", async () => {
		let stream!: ReadableStreamDefaultController<Uint8Array>;
		onCall = async () =>
			new Response(
				new ReadableStream<Uint8Array>({
					start(controller) {
						stream = controller;
					},
				}),
				{ headers: { "content-type": "text/event-stream" } },
			);

		const result = streamText({ model: client()(MODEL), prompt: "Hi", maxRetries: 0 });
		await vi.waitFor(() => expect(timers[0]?.cleared).toBe(true));
		expect(timers).toHaveLength(1);

		const encoder = new TextEncoder();
		for (const part of streamParts) {
			stream.enqueue(encoder.encode(`data: ${JSON.stringify(part)}\n\n`));
		}
		stream.close();

		expect(await result.text).toBe("Hello slowly");
		expect(upstream[0].signal.aborted).toBe(false);
	});
});
