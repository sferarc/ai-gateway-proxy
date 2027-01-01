import { readFileSync } from "node:fs";
import type { LanguageModelV4CallOptions } from "@ai-sdk/provider";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import type { GatewayProxyLogger } from "./logger";
import { createGatewayProxy } from "./proxy";
import { createStreamTransformer } from "./stream";
import type { CreateGatewayProxyOptions } from "./types";

vi.mock("@vercel/oidc", () => ({
	getVercelOidcToken: vi.fn(async () => {
		throw new Error("oidc unavailable");
	}),
}));

const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");

const callBody = { prompt: [{ role: "user", content: [{ type: "text", text: "Hi" }] }] };

const finishEvent = {
	type: "finish",
	finishReason: { unified: "stop", raw: "stop" },
	usage: {
		inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
		outputTokens: { total: 1, text: 1, reasoning: undefined },
	},
};

function sseBody(...data: string[]): string {
	return data.map((line) => `data: ${line}\n\n`).join("");
}

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
}

function streamResponse(text: string): Response {
	return new Response(text, { headers: { "content-type": "text/event-stream" } });
}

const upstreamError = { error: { message: "bad call", type: "invalid_request_error" } };
const thrown = new Error("hook failed");

type Case = {
	name: string;
	options: CreateGatewayProxyOptions;
	path?: string;
	streaming?: boolean;
	bodyless?: boolean;
	upstream?: () => Response;
	level?: "error" | "warn";
	message: string | RegExp;
	detail?: unknown;
};

// One case per diagnostic the README's Logging table lists.
const cases: Case[] = [
	{
		name: "OIDC unavailable",
		options: { apiKey: undefined },
		message: "AI Gateway auth: no AI_GATEWAY_API_KEY and Vercel OIDC token unavailable:",
		detail: "oidc unavailable",
	},
	{
		name: "apiKey gave no key",
		options: { apiKey: () => undefined },
		message: "AI Gateway auth: the apiKey option gave no key",
	},
	{
		name: "apiKey threw",
		options: {
			apiKey: () => {
				throw new Error("vault down");
			},
		},
		message: "AI Gateway auth: the apiKey option failed:",
		detail: "vault down",
	},
	{
		name: "teamIdOrSlug gave a non-string",
		options: { teamIdOrSlug: () => 5 as never },
		message: "AI Gateway auth: the teamIdOrSlug option gave a value that is not a string",
	},
	{
		name: "teamIdOrSlug threw",
		options: {
			teamIdOrSlug: () => {
				throw new Error("no team");
			},
		},
		message: "AI Gateway auth: the teamIdOrSlug option failed:",
		detail: "no team",
	},
	{
		name: "headers gave a non-object",
		options: { headers: () => "x" as never },
		message: "AI Gateway proxy: the headers option gave a value that is not an object of strings",
	},
	{
		name: "headers threw",
		options: {
			headers: () => {
				throw new Error("no headers");
			},
		},
		message: "AI Gateway proxy: the headers option failed:",
		detail: "no headers",
	},
	{
		name: "fetch threw on a bodyless request",
		options: {},
		path: "config",
		bodyless: true,
		upstream: () => {
			throw thrown;
		},
		message: "AI Gateway proxy request failed:",
		detail: thrown,
	},
	{
		name: "fetch threw",
		options: {},
		upstream: () => {
			throw thrown;
		},
		message: "AI Gateway proxy request failed:",
		detail: thrown,
	},
	{
		name: "afterRawResponse threw after a successful call",
		options: {
			afterRawResponse: () => {
				throw thrown;
			},
		},
		path: "embedding-model",
		message: "AI Gateway proxy failed after the gateway answered:",
		detail: thrown,
	},
	{
		name: "beforeRequest returned nothing",
		options: { beforeRequest: () => undefined as never },
		message: "beforeRequest hook returned no request, sending the original body",
	},
	{
		name: "beforeRequest returned a non-object",
		options: { beforeRequest: () => 5 as never },
		message: "beforeRequest hook returned an invalid request: the result must be an object",
	},
	{
		name: "afterResponse returned nothing",
		options: { afterResponse: () => undefined as never },
		message: "afterResponse hook returned no response, forwarding the upstream body",
	},
	{
		name: "afterResponse returned an invalid response",
		options: { afterResponse: () => ({}) as never },
		message: /^afterResponse hook returned an invalid response: /,
	},
	{
		name: "afterResponse threw on a stream",
		options: {
			afterResponse: () => {
				throw thrown;
			},
		},
		streaming: true,
		upstream: () => streamResponse(sseBody(JSON.stringify(finishEvent))),
		message: "afterResponse hook failed, forwarding original finish event:",
		detail: thrown,
	},
	{
		name: "afterResponse returned an invalid response on a stream",
		options: { afterResponse: () => ({}) as never },
		streaming: true,
		upstream: () => streamResponse(sseBody(JSON.stringify(finishEvent))),
		message: /^afterResponse hook returned an invalid response, forwarding original finish event: /,
	},
	{
		name: "afterResponse threw on an unfinished stream",
		options: {
			afterResponse: () => {
				throw thrown;
			},
		},
		streaming: true,
		upstream: () => streamResponse(sseBody('{"type":"text-start","id":"t1"}')),
		message: "afterResponse hook failed on an unfinished stream:",
		detail: thrown,
	},
	{
		name: "a stream event is not JSON",
		options: { afterResponse: ({ response }) => response },
		streaming: true,
		upstream: () => streamResponse(sseBody("not json", JSON.stringify(finishEvent))),
		level: "warn",
		message: "upstream stream event is not a JSON object, passing it through unparsed",
	},
	{
		name: "onError threw",
		options: {
			onError: () => {
				throw thrown;
			},
		},
		upstream: () => jsonResponse(upstreamError, 400),
		message: "onError hook failed, forwarding the upstream error body:",
		detail: thrown,
	},
	{
		name: "onError returned nothing",
		options: { onError: () => undefined as never },
		upstream: () => jsonResponse(upstreamError, 400),
		message: "onError hook returned no response, forwarding the upstream error body",
	},
	{
		name: "onError returned an invalid error",
		options: { onError: () => ({}) as never },
		upstream: () => jsonResponse(upstreamError, 400),
		message: /^onError hook returned an invalid error, forwarding the upstream error body: /,
	},
];

async function runCase(testCase: Case, logger: GatewayProxyLogger | undefined): Promise<void> {
	const upstream =
		testCase.upstream ?? (() => jsonResponse({ content: [], finishReason: { unified: "stop" } }));
	const proxy = createGatewayProxy({
		apiKey: "test-key",
		fetch: async () => upstream(),
		...testCase.options,
		...(logger && { logger }),
	});
	const response = await proxy(
		new Request("http://localhost/api/ai", {
			method: testCase.bodyless ? "GET" : "POST",
			body: testCase.bodyless ? undefined : JSON.stringify(callBody),
			headers: {
				"content-type": "application/json",
				...(testCase.streaming && { "ai-language-model-streaming": "true" }),
			},
		}),
		{ params: Promise.resolve({ segments: [testCase.path ?? "language-model"] }) },
	);
	await response.text();
}

function expectedArgs(testCase: Case): unknown[] {
	const message =
		typeof testCase.message === "string"
			? testCase.message
			: expect.stringMatching(testCase.message);
	return "detail" in testCase ? [message, testCase.detail] : [message];
}

describe("logger option", () => {
	let consoleError: MockInstance<typeof console.error>;
	let consoleWarn: MockInstance<typeof console.warn>;

	beforeEach(() => {
		vi.stubEnv("AI_GATEWAY_API_KEY", "");
		consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
		consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
	});

	afterEach(() => {
		vi.unstubAllEnvs();
		vi.restoreAllMocks();
	});

	it.each(cases)("sends $name to the logger and nothing to the console", async (testCase) => {
		const logger = { error: vi.fn(), warn: vi.fn() };
		await runCase(testCase, logger);

		const level = testCase.level ?? "error";
		const other = level === "error" ? "warn" : "error";
		expect(logger[level]).toHaveBeenCalledOnce();
		expect(logger[level].mock.calls[0]).toEqual(expectedArgs(testCase));
		expect(logger[other]).not.toHaveBeenCalled();
		expect(consoleError).not.toHaveBeenCalled();
		expect(consoleWarn).not.toHaveBeenCalled();
	});

	it.each(cases)("writes $name to the console by default", async (testCase) => {
		await runCase(testCase, undefined);

		const spy = (testCase.level ?? "error") === "error" ? consoleError : consoleWarn;
		expect(spy).toHaveBeenCalledOnce();
		expect(spy.mock.calls[0]).toEqual(expectedArgs(testCase));
	});

	it("sends warnings to error when the logger has no warn", async () => {
		const warningCase = cases.find((testCase) => testCase.level === "warn") as Case;
		const logger = { error: vi.fn() };
		await runCase(warningCase, logger);

		expect(logger.error).toHaveBeenCalledOnce();
		expect(logger.error.mock.calls[0]).toEqual(expectedArgs(warningCase));
		expect(consoleWarn).not.toHaveBeenCalled();
	});

	it("calls the logger's methods on the logger, as a class-based logger needs", async () => {
		class ClassLogger {
			lines: string[] = [];
			error(message: string): void {
				this.lines.push(message);
			}
		}
		const logger = new ClassLogger();
		await runCase(cases.find((testCase) => testCase.level === "warn") as Case, logger);
		await runCase(
			cases.find((testCase) => testCase.name === "beforeRequest returned nothing") as Case,
			logger,
		);

		expect(logger.lines).toHaveLength(2);
	});

	it("gives createStreamTransformer its own logger", async () => {
		const failure = new Error("connection reset");
		const source = new ReadableStream<Uint8Array>({
			pull(controller) {
				controller.error(failure);
			},
		});
		const logger = { error: vi.fn() };
		const stream = createStreamTransformer(
			source,
			callBody as unknown as LanguageModelV4CallOptions,
			({ response }) => response,
			undefined,
			logger,
		);

		await expect(stream.getReader().read()).rejects.toThrow("connection reset");
		expect(logger.error).toHaveBeenCalledWith(
			"upstream stream failed, erroring the client stream:",
			failure,
		);
		expect(consoleError).not.toHaveBeenCalled();
	});

	it.each(cases)("lists $name in the README's Logging table", (testCase) => {
		const text =
			typeof testCase.message === "string"
				? testCase.message
				: testCase.message.source.replace(/^\^/, "").replaceAll("\\", "");
		expect(readme).toContain(`| ${testCase.level ?? "error"} | \`${text}`);
	});

	// The pino adapter in README.md's Logging section; change both together.
	it("passes the README's pino adapter the detail as err", async () => {
		const log = { error: vi.fn(), warn: vi.fn() };
		const logger: GatewayProxyLogger = {
			error: (message, detail) => log.error({ err: detail }, message),
			warn: (message, detail) => log.warn({ err: detail }, message),
		};
		await runCase(cases.find((testCase) => testCase.name === "onError threw") as Case, logger);

		expect(log.error).toHaveBeenCalledWith(
			{ err: thrown },
			"onError hook failed, forwarding the upstream error body:",
		);
	});
});
