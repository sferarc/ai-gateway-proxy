import { createGatewayProvider, GatewayInternalServerError } from "@ai-sdk/gateway";
import type { LanguageModelV4CallOptions } from "@ai-sdk/provider";
import { embed, generateText } from "ai";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { createGatewayProxy } from "./proxy";
import type {
	CreateGatewayProxyOptions,
	GatewayError,
	GatewayResponse,
	ProxyErrorCode,
} from "./types";

vi.mock("@vercel/oidc", () => ({
	getVercelOidcToken: vi.fn(),
}));

import { getVercelOidcToken } from "@vercel/oidc";

const mockFetch = vi.fn();
global.fetch = mockFetch;

function createMockRequest(
	url: string,
	options: {
		method?: string;
		body?: unknown;
		headers?: Record<string, string>;
		signal?: AbortSignal;
	} = {},
): Request {
	return new Request(url, {
		method: options.method ?? "POST",
		signal: options.signal,
		body: options.body ? JSON.stringify(options.body) : undefined,
		headers: {
			"content-type": "application/json",
			...options.headers,
		},
	});
}

function createMockContext(segments: string[] = []): {
	params: Promise<{ segments?: string[] }>;
} {
	return {
		params: Promise.resolve({ segments }),
	};
}

function createMockGatewayResponse(overrides: Partial<GatewayResponse> = {}): GatewayResponse {
	return {
		content: [{ type: "text", text: "Hello!" }],
		finishReason: { unified: "stop", raw: undefined },
		usage: {
			inputTokens: { total: 10, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
			outputTokens: { total: 5, text: undefined, reasoning: undefined },
		},
		warnings: [],
		...overrides,
	};
}

function createMockHttpResponse(
	body: unknown,
	options: { status?: number; statusText?: string } = {},
): Response {
	return new Response(JSON.stringify(body), {
		status: options.status ?? 200,
		statusText: options.statusText ?? "OK",
		headers: { "content-type": "application/json" },
	});
}

async function expectGatewayError(
	response: Response,
	status: number,
	type: string,
	code: ProxyErrorCode,
	message: string,
): Promise<void> {
	expect(response.status).toBe(status);
	expect(response.headers.get("content-type")).toBe("application/json");
	expect(await response.json()).toEqual({ error: { message, type, code } });
}

describe("createGatewayProxy", () => {
	let consoleError: MockInstance<typeof console.error>;

	beforeEach(() => {
		vi.resetAllMocks();
		delete process.env.AI_GATEWAY_API_KEY;
		consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
	});

	afterEach(() => {
		delete process.env.AI_GATEWAY_API_KEY;
		consoleError.mockRestore();
	});

	async function expectAnsweredCallFailure(response: Response): Promise<void> {
		await expectGatewayError(
			response,
			424,
			"proxy_error",
			"after_response_failed",
			"Error processing the AI Gateway response",
		);
		expect(consoleError).toHaveBeenCalledOnce();
		expect(consoleError).toHaveBeenCalledWith(
			"AI Gateway proxy failed after the gateway answered:",
			expect.any(Error),
		);
	}

	async function expectProxyFailure(response: Response): Promise<void> {
		await expectGatewayError(
			response,
			500,
			"proxy_error",
			"proxy_failed",
			"Error proxying request to AI Gateway",
		);
		expect(consoleError).toHaveBeenCalledOnce();
		expect(consoleError).toHaveBeenCalledWith(
			"AI Gateway proxy request failed:",
			expect.any(Error),
		);
	}

	describe("authentication", () => {
		it("uses API key when AI_GATEWAY_API_KEY is set", async () => {
			process.env.AI_GATEWAY_API_KEY = "test-api-key";
			mockFetch.mockResolvedValueOnce(createMockHttpResponse(createMockGatewayResponse()));

			const proxy = createGatewayProxy();
			const request = createMockRequest("http://localhost/api/chat", {
				body: { prompt: [{ role: "user", content: [{ type: "text", text: "test" }] }] },
			});

			await proxy(request, createMockContext(["chat"]));

			expect(mockFetch).toHaveBeenCalledWith(
				expect.any(String),
				expect.objectContaining({
					headers: expect.objectContaining({
						authorization: "Bearer test-api-key",
						"ai-gateway-auth-method": "api-key",
					}),
				}),
			);
		});

		it("falls back to OIDC token when API key is not set", async () => {
			vi.mocked(getVercelOidcToken).mockResolvedValueOnce("oidc-token-123");
			mockFetch.mockResolvedValueOnce(createMockHttpResponse(createMockGatewayResponse()));

			const proxy = createGatewayProxy();
			const request = createMockRequest("http://localhost/api/chat", {
				body: { prompt: [{ role: "user", content: [{ type: "text", text: "test" }] }] },
			});

			await proxy(request, createMockContext(["chat"]));

			expect(getVercelOidcToken).toHaveBeenCalled();
			expect(mockFetch).toHaveBeenCalledWith(
				expect.any(String),
				expect.objectContaining({
					headers: expect.objectContaining({
						authorization: "Bearer oidc-token-123",
						"ai-gateway-auth-method": "oidc",
					}),
				}),
			);
		});

		it("keeps gateway headers authoritative over custom headers in any casing", async () => {
			vi.mocked(getVercelOidcToken).mockResolvedValueOnce("oidc-token-123");
			mockFetch.mockResolvedValueOnce(createMockHttpResponse(createMockGatewayResponse()));

			const proxy = createGatewayProxy({
				headers: {
					Authorization: "Bearer user-token",
					"AI-Gateway-Auth-Method": "api-key",
					"AI-Gateway-Protocol-Version": "9.9.9",
					"AI-Language-Model-Id": "custom-model",
					"AI-Language-Model-Streaming": "true",
					"Content-Type": "text/plain",
					"x-custom": "value",
				},
			});
			const request = createMockRequest("http://localhost/api/chat", {
				body: { prompt: [] },
				headers: { "ai-language-model-id": "gpt-4" },
			});

			await proxy(request, createMockContext(["chat"]));

			const sent = new Headers(mockFetch.mock.calls[0][1].headers);
			expect(sent.get("authorization")).toBe("Bearer oidc-token-123");
			expect(sent.get("ai-gateway-auth-method")).toBe("oidc");
			expect(sent.get("ai-gateway-protocol-version")).toBe("0.0.1");
			expect(sent.get("ai-language-model-id")).toBe("gpt-4");
			expect(sent.has("ai-language-model-streaming")).toBe(false);
			expect(sent.get("content-type")).toBe("application/json");
			expect(sent.get("x-custom")).toBe("value");
		});

		it("returns 500 when no authentication is available", async () => {
			vi.mocked(getVercelOidcToken).mockRejectedValueOnce(new Error("No OIDC token"));

			const proxy = createGatewayProxy();
			const request = createMockRequest("http://localhost/api/chat", {
				body: { prompt: [] },
			});

			const response = await proxy(request, createMockContext(["chat"]));

			await expectGatewayError(
				response,
				500,
				"proxy_error",
				"auth_not_configured",
				"AI Gateway authentication not configured: set AI_GATEWAY_API_KEY or deploy on Vercel with OIDC enabled",
			);
			expect(mockFetch).not.toHaveBeenCalled();
		});

		it("gives a client built on @ai-sdk/gateway the proxy's message when no authentication is available", async () => {
			vi.mocked(getVercelOidcToken).mockRejectedValueOnce(new Error("No OIDC token"));

			const proxy = createGatewayProxy();
			const provider = createGatewayProvider({
				baseURL: "http://localhost/api",
				apiKey: "client-key",
				fetch: (input, init) =>
					proxy(new Request(input, init), createMockContext(["language-model"])),
			});

			const error = await provider("openai/gpt-5")
				.doGenerate({ prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }] })
				.then(
					() => undefined,
					(e: unknown) => e as Error,
				);

			expect(error?.message).toBe(
				"AI Gateway authentication not configured: set AI_GATEWAY_API_KEY or deploy on Vercel with OIDC enabled",
			);
			expect(mockFetch).not.toHaveBeenCalled();
		});

		describe("the apiKey option", () => {
			const noKeyMessage =
				"AI Gateway authentication not configured: the apiKey option gave no key";

			async function sentHeaders(options: CreateGatewayProxyOptions): Promise<Headers> {
				mockFetch.mockResolvedValueOnce(createMockHttpResponse(createMockGatewayResponse()));
				const proxy = createGatewayProxy(options);
				const response = await proxy(
					createMockRequest("http://localhost/api/chat", {
						body: { prompt: [] },
						headers: { "x-tenant": "acme" },
					}),
					createMockContext(["chat"]),
				);
				expect(response.status).toBe(200);
				return new Headers(mockFetch.mock.calls[0][1].headers);
			}

			async function expectNoKey(options: CreateGatewayProxyOptions): Promise<void> {
				const proxy = createGatewayProxy(options);
				const response = await proxy(
					createMockRequest("http://localhost/api/chat", { body: { prompt: [] } }),
					createMockContext(["chat"]),
				);
				await expectGatewayError(response, 500, "proxy_error", "api_key_missing", noKeyMessage);
				expect(mockFetch).not.toHaveBeenCalled();
				expect(getVercelOidcToken).not.toHaveBeenCalled();
			}

			it("sends a string key over AI_GATEWAY_API_KEY and OIDC", async () => {
				process.env.AI_GATEWAY_API_KEY = "env-key";

				const sent = await sentHeaders({ apiKey: "option-key" });

				expect(sent.get("authorization")).toBe("Bearer option-key");
				expect(sent.get("ai-gateway-auth-method")).toBe("api-key");
				expect(getVercelOidcToken).not.toHaveBeenCalled();
			});

			it("calls a function with the incoming request on every request", async () => {
				const apiKey = vi.fn((request: Request) => `key-for-${request.headers.get("x-tenant")}`);

				const first = await sentHeaders({ apiKey });
				mockFetch.mockClear();
				const second = await sentHeaders({ apiKey });

				expect(first.get("authorization")).toBe("Bearer key-for-acme");
				expect(second.get("authorization")).toBe("Bearer key-for-acme");
				expect(apiKey).toHaveBeenCalledTimes(2);
			});

			it("awaits an async function", async () => {
				const sent = await sentHeaders({ apiKey: async () => "async-key" });

				expect(sent.get("authorization")).toBe("Bearer async-key");
				expect(sent.get("ai-gateway-auth-method")).toBe("api-key");
			});

			it.each([
				["an empty string", ""],
				["a function returning undefined", () => undefined],
				["a function returning null", () => null],
				["an async function returning an empty string", async () => ""],
			])("answers 500 without falling back to the environment for %s", async (_name, apiKey) => {
				process.env.AI_GATEWAY_API_KEY = "env-key";

				await expectNoKey({ apiKey });

				expect(consoleError).toHaveBeenCalledWith("AI Gateway auth: the apiKey option gave no key");
			});

			it("answers 500 and logs only the message when the function throws", async () => {
				const error = Object.assign(new Error("secret store unavailable"), { token: "leaked" });

				await expectNoKey({
					apiKey: () => {
						throw error;
					},
				});

				expect(consoleError).toHaveBeenCalledWith(
					"AI Gateway auth: the apiKey option failed:",
					"secret store unavailable",
				);
				expect(JSON.stringify(consoleError.mock.calls)).not.toContain("leaked");
			});

			it("answers 500 when the async function rejects", async () => {
				await expectNoKey({ apiKey: () => Promise.reject(new Error("timeout")) });

				expect(consoleError).toHaveBeenCalledWith(
					"AI Gateway auth: the apiKey option failed:",
					"timeout",
				);
			});
		});

		describe("when the gateway rejects the proxy's credential", () => {
			const rejection = {
				error: { message: "Invalid API key", type: "authentication_error" },
			};

			async function generateThroughProxy(options: CreateGatewayProxyOptions = {}) {
				process.env.AI_GATEWAY_API_KEY = "revoked-gateway-key";
				mockFetch.mockResolvedValueOnce(
					createMockHttpResponse(rejection, { status: 401, statusText: "Unauthorized" }),
				);
				const proxy = createGatewayProxy(options);
				const provider = createGatewayProvider({
					baseURL: "http://localhost/api",
					apiKey: "client-key",
					fetch: (input, init) =>
						proxy(new Request(input, init), createMockContext(["language-model"])),
				});
				return provider("openai/gpt-5")
					.doGenerate({ prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }] })
					.then(
						() => undefined,
						(e: unknown) => e as Error,
					);
			}

			it("gives a client built on @ai-sdk/gateway the gateway's message naming the proxy's credential", async () => {
				const error = await generateThroughProxy();

				expect(error).toBeInstanceOf(GatewayInternalServerError);
				expect(error).toMatchObject({
					message: "AI Gateway rejected the proxy's credential: Invalid API key",
					statusCode: 401,
					isRetryable: false,
				});
				expect(mockFetch).toHaveBeenCalledTimes(1);
			});

			it("retypes the error as proxy_error with its code and keeps its status and other fields", async () => {
				process.env.AI_GATEWAY_API_KEY = "revoked-gateway-key";
				mockFetch.mockResolvedValueOnce(
					createMockHttpResponse(
						{
							error: {
								message: "Invalid API key",
								type: "authentication_error",
								code: "invalid_key",
							},
							generationId: "gen_1",
						},
						{ status: 401, statusText: "Unauthorized" },
					),
				);

				const proxy = createGatewayProxy();
				const request = createMockRequest("http://localhost/api/language-model", {
					body: { prompt: [] },
				});
				const response = await proxy(request, createMockContext(["language-model"]));

				expect(response.status).toBe(401);
				expect(await response.json()).toEqual({
					error: {
						message: "AI Gateway rejected the proxy's credential: Invalid API key",
						type: "proxy_error",
						code: "credential_rejected",
					},
					generationId: "gen_1",
				});
			});

			it("hands onError the retyped error with the gateway's 401", async () => {
				const onError = vi.fn(({ error }: { error: GatewayError }) => error);

				const error = await generateThroughProxy({ onError });

				expect(onError).toHaveBeenCalledWith(
					expect.objectContaining({
						status: 401,
						error: {
							error: {
								message: "AI Gateway rejected the proxy's credential: Invalid API key",
								type: "proxy_error",
								code: "credential_rejected",
							},
						},
					}),
				);
				expect(error?.message).toBe("AI Gateway rejected the proxy's credential: Invalid API key");
			});
		});
	});

	describe("request handling", () => {
		beforeEach(() => {
			process.env.AI_GATEWAY_API_KEY = "test-key";
		});

		it("constructs upstream URL from segments", async () => {
			mockFetch.mockResolvedValueOnce(createMockHttpResponse(createMockGatewayResponse()));

			const proxy = createGatewayProxy();
			const request = createMockRequest("http://localhost/api/v1/chat", {
				body: { prompt: [] },
			});

			await proxy(request, createMockContext(["v1", "chat"]));

			expect(mockFetch).toHaveBeenCalledWith(
				"https://ai-gateway.vercel.sh/v4/ai/v1/chat",
				expect.any(Object),
			);
		});

		it("forwards query parameters", async () => {
			mockFetch.mockResolvedValueOnce(createMockHttpResponse(createMockGatewayResponse()));

			const proxy = createGatewayProxy();
			const request = createMockRequest("http://localhost/api/chat?model=gpt-4&stream=true", {
				body: { prompt: [] },
			});

			await proxy(request, createMockContext(["chat"]));

			expect(mockFetch).toHaveBeenCalledWith(
				expect.stringContaining("model=gpt-4&stream=true"),
				expect.any(Object),
			);
		});

		it("uses custom baseUrl when provided", async () => {
			mockFetch.mockResolvedValueOnce(createMockHttpResponse(createMockGatewayResponse()));

			const proxy = createGatewayProxy({
				baseUrl: "https://custom-gateway.example.com/api",
			});
			const request = createMockRequest("http://localhost/api/chat", {
				body: { prompt: [] },
			});

			await proxy(request, createMockContext(["chat"]));

			expect(mockFetch).toHaveBeenCalledWith(
				"https://custom-gateway.example.com/api/chat",
				expect.any(Object),
			);
		});

		it("accepts a custom baseUrl with a trailing slash", async () => {
			mockFetch.mockResolvedValueOnce(createMockHttpResponse(createMockGatewayResponse()));

			const proxy = createGatewayProxy({
				baseUrl: "https://custom-gateway.example.com/api/",
			});
			const request = createMockRequest("http://localhost/api/chat", {
				body: { prompt: [] },
			});

			await proxy(request, createMockContext(["chat"]));

			expect(mockFetch).toHaveBeenCalledWith(
				"https://custom-gateway.example.com/api/chat",
				expect.any(Object),
			);
		});

		it("forwards a nested path under the default baseUrl", async () => {
			mockFetch.mockResolvedValueOnce(createMockHttpResponse(createMockGatewayResponse()));

			const proxy = createGatewayProxy();
			const request = createMockRequest("http://localhost/api/ai/language-model", {
				body: { prompt: [] },
			});

			await proxy(request, createMockContext(["language-model"]));

			expect(mockFetch).toHaveBeenCalledWith(
				"https://ai-gateway.vercel.sh/v4/ai/language-model",
				expect.any(Object),
			);
		});

		it("defaults to the baseUrl @ai-sdk/gateway calls without a proxy", async () => {
			// The gateway versions its endpoint by specification version, so the bodies the client builds belong there.
			const clientUrls: string[] = [];
			const direct = createGatewayProvider({
				apiKey: "client-key",
				fetch: async (input) => {
					clientUrls.push(String(input));
					return createMockHttpResponse(createMockGatewayResponse());
				},
			});
			const prompt: LanguageModelV4CallOptions["prompt"] = [
				{ role: "user", content: [{ type: "text", text: "hi" }] },
			];
			await direct("openai/gpt-5").doGenerate({ prompt });

			mockFetch.mockResolvedValueOnce(createMockHttpResponse(createMockGatewayResponse()));
			const proxy = createGatewayProxy();
			const proxied = createGatewayProvider({
				baseURL: "http://localhost/api/ai",
				apiKey: "client-key",
				fetch: (input, init) =>
					proxy(new Request(input, init), createMockContext(["language-model"])),
			});
			await proxied("openai/gpt-5").doGenerate({ prompt });

			expect(clientUrls).toEqual(["https://ai-gateway.vercel.sh/v4/ai/language-model"]);
			expect(mockFetch.mock.calls[0][0]).toBe(clientUrls[0]);
		});

		it.each([
			[["..", "x"]],
			[["a", "..", "..", "b"]],
			[["%2e%2e", "x"]],
			[["%2E%2E", "x"]],
			[["a%2F..%2F..", "x"]],
			[["..\\x"]],
		])("returns 400 without calling fetch for segments %j", async (segments) => {
			const proxy = createGatewayProxy();
			const request = createMockRequest("http://localhost/api/ai/x", {
				body: { prompt: [] },
			});

			const response = await proxy(request, createMockContext(segments));

			await expectGatewayError(
				response,
				400,
				"invalid_request_error",
				"invalid_path",
				"Invalid path",
			);
			expect(mockFetch).not.toHaveBeenCalled();
		});

		it.each(["../x", "/x", "https://evil.example.com/x"])(
			"returns 400 without calling fetch when extractPath returns %j",
			async (path) => {
				const proxy = createGatewayProxy({ extractPath: () => path });
				const request = createMockRequest("http://localhost/api/ai/x", {
					body: { prompt: [] },
				});

				const response = await proxy(request);

				await expectGatewayError(
					response,
					400,
					"invalid_request_error",
					"invalid_path",
					"Invalid path",
				);
				expect(mockFetch).not.toHaveBeenCalled();
			},
		);

		it("includes custom headers", async () => {
			mockFetch.mockResolvedValueOnce(createMockHttpResponse(createMockGatewayResponse()));

			const proxy = createGatewayProxy({
				headers: { "x-custom-header": "custom-value" },
			});
			const request = createMockRequest("http://localhost/api/chat", {
				body: { prompt: [] },
			});

			await proxy(request, createMockContext(["chat"]));

			expect(mockFetch).toHaveBeenCalledWith(
				expect.any(String),
				expect.objectContaining({
					headers: expect.objectContaining({
						"x-custom-header": "custom-value",
					}),
				}),
			);
		});

		it("forwards ai-language-model headers", async () => {
			mockFetch.mockResolvedValueOnce(createMockHttpResponse(createMockGatewayResponse()));

			const proxy = createGatewayProxy();
			const request = createMockRequest("http://localhost/api/chat", {
				body: { prompt: [] },
				headers: {
					"ai-language-model-id": "gpt-4",
					"ai-language-model-streaming": "true",
				},
			});

			await proxy(request, createMockContext(["chat"]));

			expect(mockFetch).toHaveBeenCalledWith(
				expect.any(String),
				expect.objectContaining({
					headers: expect.objectContaining({
						"ai-language-model-id": "gpt-4",
						"ai-language-model-streaming": "true",
					}),
				}),
			);
		});

		it("returns 400 for invalid JSON body", async () => {
			const proxy = createGatewayProxy();
			const request = new Request("http://localhost/api/chat", {
				method: "POST",
				body: "invalid json",
				headers: { "content-type": "application/json" },
			});

			const response = await proxy(request, createMockContext(["chat"]));

			await expectGatewayError(
				response,
				400,
				"invalid_request_error",
				"invalid_json_body",
				"Invalid JSON body",
			);
		});

		function createRawBodyRequest(body: string): Request {
			return new Request("http://localhost/api/language-model", {
				method: "POST",
				body,
				headers: { "content-type": "application/json" },
			});
		}

		it.each([
			["an array", "[]"],
			["a string", '"prompt"'],
			["a number", "1"],
			["a boolean", "true"],
			["null", "null"],
		])(
			"returns 400 without running a hook or calling the gateway when the body is %s",
			async (_name, body) => {
				const beforeRequest = vi.fn();
				const afterResponse = vi.fn();
				const onError = vi.fn();
				const proxy = createGatewayProxy({ beforeRequest, afterResponse, onError });

				const response = await proxy(
					createRawBodyRequest(body),
					createMockContext(["language-model"]),
				);

				await expectGatewayError(
					response,
					400,
					"invalid_request_error",
					"invalid_request_body",
					"Invalid request body: a language model call must be a JSON object",
				);
				expect(mockFetch).not.toHaveBeenCalled();
				expect(beforeRequest).not.toHaveBeenCalled();
				expect(afterResponse).not.toHaveBeenCalled();
				expect(onError).not.toHaveBeenCalled();
			},
		);

		it("rejects a non-object body when only onError is set", async () => {
			const onError = vi.fn();
			const proxy = createGatewayProxy({ onError });

			const response = await proxy(
				createRawBodyRequest("[]"),
				createMockContext(["language-model"]),
			);

			expect(response.status).toBe(400);
			expect(mockFetch).not.toHaveBeenCalled();
		});

		it("forwards a non-object body unchanged when no language model hook is set", async () => {
			mockFetch.mockResolvedValueOnce(createMockHttpResponse({ ok: true }));
			const proxy = createGatewayProxy();

			const response = await proxy(
				createRawBodyRequest("[1]"),
				createMockContext(["language-model"]),
			);

			expect(response.status).toBe(200);
			expect(mockFetch.mock.calls[0][1].body).toBe("[1]");
		});

		it("forwards a non-object body on a listed path that runs no language model hook", async () => {
			mockFetch.mockResolvedValueOnce(createMockHttpResponse({ ok: true }));
			const beforeRequest = vi.fn();
			const beforeRawRequest = vi.fn();
			const proxy = createGatewayProxy({ beforeRequest, beforeRawRequest });

			const response = await proxy(
				createRawBodyRequest("[1]"),
				createMockContext(["embedding-model"]),
			);

			expect(response.status).toBe(200);
			expect(mockFetch.mock.calls[0][1].body).toBe("[1]");
			expect(beforeRequest).not.toHaveBeenCalled();
			expect(beforeRawRequest).toHaveBeenCalledWith(expect.objectContaining({ request: [1] }));
		});

		// JSON.parse rounds an integer past 2^53, and the round trip drops whitespace and escapes.
		const sentBody = '{ "prompt": [], "seed": 12345678901234567890, "text": "caf\\u00e9" }';

		it.each([
			["no hook is set", {}, ["language-model"]],
			[
				"only afterResponse and onError are set",
				{ afterResponse: vi.fn(), onError: vi.fn() },
				["language-model"],
			],
			["beforeRequest is set on a listed path", { beforeRequest: vi.fn() }, ["embedding-model"]],
			[
				"beforeRawRequest is set on a language model path",
				{ beforeRawRequest: vi.fn() },
				["language-model"],
			],
		])("forwards the body as sent when %s", async (_name, hooks, segments) => {
			mockFetch.mockResolvedValueOnce(createMockHttpResponse(createMockGatewayResponse()));
			const proxy = createGatewayProxy(hooks);

			const response = await proxy(createRawBodyRequest(sentBody), createMockContext(segments));

			expect(response.status).toBe(200);
			expect(mockFetch.mock.calls[0][1].body).toBe(sentBody);
		});

		it("sends a body beforeRequest mutated in place and returned", async () => {
			mockFetch.mockResolvedValueOnce(createMockHttpResponse(createMockGatewayResponse()));
			const proxy = createGatewayProxy({
				beforeRequest: ({ request }) => {
					request.maxOutputTokens = 10;
					return request;
				},
			});

			await proxy(createRawBodyRequest(sentBody), createMockContext(["language-model"]));

			expect(JSON.parse(mockFetch.mock.calls[0][1].body)).toMatchObject({ maxOutputTokens: 10 });
		});

		it("sends a body beforeRawRequest mutated in place without returning it", async () => {
			mockFetch.mockResolvedValueOnce(createMockHttpResponse({ embeddings: [] }));
			const proxy = createGatewayProxy({
				beforeRawRequest: ({ request }) => {
					(request as Record<string, unknown>).dimensions = 2;
				},
			});

			await proxy(createRawBodyRequest(sentBody), createMockContext(["embedding-model"]));

			expect(JSON.parse(mockFetch.mock.calls[0][1].body)).toMatchObject({ dimensions: 2 });
		});
	});

	describe("HTTP method exports", () => {
		it("exports GET, POST, PUT, DELETE, PATCH methods", () => {
			const proxy = createGatewayProxy();

			expect(proxy.GET).toBe(proxy);
			expect(proxy.POST).toBe(proxy);
			expect(proxy.PUT).toBe(proxy);
			expect(proxy.DELETE).toBe(proxy);
			expect(proxy.PATCH).toBe(proxy);
		});
	});

	describe("beforeRequest hook", () => {
		beforeEach(() => {
			process.env.AI_GATEWAY_API_KEY = "test-key";
		});

		it("transforms request body synchronously", async () => {
			mockFetch.mockResolvedValueOnce(createMockHttpResponse(createMockGatewayResponse()));

			const proxy = createGatewayProxy({
				beforeRequest: ({ request }) => ({
					...request,
					maxOutputTokens: 1000,
				}),
			});
			const request = createMockRequest("http://localhost/api/chat", {
				body: { prompt: [{ role: "user", content: [{ type: "text", text: "test" }] }] },
			});

			await proxy(request, createMockContext(["chat"]));

			expect(mockFetch).toHaveBeenCalledWith(
				expect.any(String),
				expect.objectContaining({
					body: expect.stringContaining('"maxOutputTokens":1000'),
				}),
			);
		});

		it("transforms request body asynchronously", async () => {
			mockFetch.mockResolvedValueOnce(createMockHttpResponse(createMockGatewayResponse()));

			const proxy = createGatewayProxy({
				beforeRequest: async ({ request }) => {
					await new Promise((resolve) => setTimeout(resolve, 10));
					return { ...request, temperature: 0.5 };
				},
			});
			const request = createMockRequest("http://localhost/api/chat", {
				body: { prompt: [] },
			});

			await proxy(request, createMockContext(["chat"]));

			expect(mockFetch).toHaveBeenCalledWith(
				expect.any(String),
				expect.objectContaining({
					body: expect.stringContaining('"temperature":0.5'),
				}),
			);
		});

		it.each([
			["undefined", undefined],
			["null", null],
		])("sends the original body when the hook returns %s", async (_name, result) => {
			mockFetch.mockResolvedValueOnce(createMockHttpResponse(createMockGatewayResponse()));

			const afterResponse = vi.fn(({ response }) => response);
			const proxy = createGatewayProxy({
				// @ts-expect-error the hook type does not allow undefined or null
				beforeRequest: async () => result,
				afterResponse,
			});
			const body = { prompt: [], temperature: 0.2 };
			const request = createMockRequest("http://localhost/api/chat", { body });

			const response = await proxy(request, createMockContext(["chat"]));

			expect(response.status).toBe(200);
			expect(JSON.parse(mockFetch.mock.calls[0][1].body)).toEqual(body);
			expect(afterResponse).toHaveBeenCalledWith(expect.objectContaining({ request: body }));
			expect(consoleError).toHaveBeenCalledOnce();
			expect(consoleError).toHaveBeenCalledWith(
				"beforeRequest hook returned no request, sending the original body",
			);
		});

		it.each([
			["a string", "prompt"],
			["a number", 1],
			["a boolean", false],
			["an array", [{ role: "user" }]],
		])(
			"returns 500 without calling the gateway when the hook returns %s",
			async (_name, result) => {
				const onError = vi.fn();
				const proxy = createGatewayProxy({
					// @ts-expect-error the hook type requires call options
					beforeRequest: () => result,
					onError,
				});
				const request = createMockRequest("http://localhost/api/chat", { body: { prompt: [] } });

				const response = await proxy(request, createMockContext(["chat"]));

				const message =
					"beforeRequest hook returned an invalid request: the result must be an object";
				await expectGatewayError(response, 500, "proxy_error", "before_request_invalid", message);
				expect(mockFetch).not.toHaveBeenCalled();
				expect(onError).not.toHaveBeenCalled();
				expect(consoleError).toHaveBeenCalledOnce();
				expect(consoleError).toHaveBeenCalledWith(message);
			},
		);

		it.each([
			["synchronously", false],
			["asynchronously", true],
		])("sends a Response the hook returns %s without calling the gateway", async (_name, async) => {
			const refusal = () =>
				new Response(JSON.stringify({ error: { message: "Quota spent", type: "quota" } }), {
					status: 402,
					headers: { "content-type": "application/json", "x-quota": "0" },
				});
			const afterResponse = vi.fn();
			const onError = vi.fn();
			const proxy = createGatewayProxy({
				beforeRequest: async ? async () => refusal() : () => refusal(),
				afterResponse,
				onError,
			});
			const request = createMockRequest("http://localhost/api/chat", { body: { prompt: [] } });

			const response = await proxy(request, createMockContext(["chat"]));

			expect(response.status).toBe(402);
			expect(response.headers.get("x-quota")).toBe("0");
			expect(await response.json()).toEqual({
				error: { message: "Quota spent", type: "quota" },
			});
			expect(mockFetch).not.toHaveBeenCalled();
			expect(afterResponse).not.toHaveBeenCalled();
			expect(onError).not.toHaveBeenCalled();
			expect(consoleError).not.toHaveBeenCalled();
		});

		it("makes generateText call the hook once when it refuses with a 402", async () => {
			const beforeRequest = vi.fn(() =>
				Response.json(
					{ error: { message: "AI credit exhausted", type: "insufficient_funds" } },
					{ status: 402 },
				),
			);
			const proxy = createGatewayProxy({ beforeRequest });
			const provider = createGatewayProvider({
				baseURL: "http://localhost/api",
				apiKey: "client-key",
				fetch: (input, init) =>
					proxy(new Request(input, init), createMockContext(["language-model"])),
			});

			const result = await generateText({ model: provider("openai/gpt-5"), prompt: "hi" }).then(
				() => undefined,
				(e: unknown) => e as Error,
			);

			expect(result?.message).toBe("AI credit exhausted");
			expect(beforeRequest).toHaveBeenCalledOnce();
			expect(mockFetch).not.toHaveBeenCalled();
		});
	});

	describe("afterResponse hook", () => {
		beforeEach(() => {
			process.env.AI_GATEWAY_API_KEY = "test-key";
		});

		it("passes through response by default", async () => {
			const gatewayResponse = createMockGatewayResponse();
			mockFetch.mockResolvedValueOnce(createMockHttpResponse(gatewayResponse));

			const proxy = createGatewayProxy();
			const request = createMockRequest("http://localhost/api/chat", {
				body: { prompt: [] },
			});

			const response = await proxy(request, createMockContext(["chat"]));
			const body = await response.json();

			expect(response.status).toBe(200);
			expect(body).toEqual(gatewayResponse);
		});

		it("modifies response synchronously", async () => {
			mockFetch.mockResolvedValueOnce(createMockHttpResponse(createMockGatewayResponse()));

			const proxy = createGatewayProxy({
				afterResponse: ({ response }) => ({
					...response,
					providerMetadata: { custom: { modified: true } },
				}),
			});
			const request = createMockRequest("http://localhost/api/chat", {
				body: { prompt: [] },
			});

			const response = await proxy(request, createMockContext(["chat"]));
			const body = await response.json();

			expect(body.providerMetadata).toEqual({ custom: { modified: true } });
		});

		it("modifies response asynchronously", async () => {
			mockFetch.mockResolvedValueOnce(createMockHttpResponse(createMockGatewayResponse()));

			const proxy = createGatewayProxy({
				afterResponse: async ({ response }) => {
					await new Promise((resolve) => setTimeout(resolve, 10));
					return {
						...response,
						content: [{ type: "text", text: "Modified!" }],
					};
				},
			});
			const request = createMockRequest("http://localhost/api/chat", {
				body: { prompt: [] },
			});

			const response = await proxy(request, createMockContext(["chat"]));
			const body = await response.json();

			expect(body.content).toEqual([{ type: "text", text: "Modified!" }]);
		});

		it.each([
			["undefined", undefined],
			["null", null],
		])("forwards the upstream body when the hook returns %s", async (_name, result) => {
			const gatewayResponse = createMockGatewayResponse();
			mockFetch.mockResolvedValueOnce(createMockHttpResponse(gatewayResponse));

			const proxy = createGatewayProxy({
				// @ts-expect-error the hook type does not allow undefined or null
				afterResponse: () => result,
			});
			const request = createMockRequest("http://localhost/api/chat", {
				body: { prompt: [] },
			});

			const response = await proxy(request, createMockContext(["chat"]));

			expect(response.status).toBe(200);
			expect(await response.json()).toEqual(JSON.parse(JSON.stringify(gatewayResponse)));
			expect(consoleError).toHaveBeenCalledOnce();
			expect(consoleError).toHaveBeenCalledWith(
				"afterResponse hook returned no response, forwarding the upstream body",
			);
		});

		const valid = createMockGatewayResponse();
		it.each([
			["a string", "text", "the result must be an object"],
			["a number", 1, "the result must be an object"],
			["an array", [], "the result must be an object"],
			["no content", { ...valid, content: undefined }, "content must be an array"],
			[
				"a content part without a type",
				{ ...valid, content: [{ text: "Hi" }] },
				"content must hold objects with a string type",
			],
			[
				"no finishReason",
				{ ...valid, finishReason: undefined },
				"finishReason must be an object with a string unified",
			],
			[
				"a string finishReason",
				{ ...valid, finishReason: "stop" },
				"finishReason must be an object with a string unified",
			],
			[
				"a numeric finishReason.raw",
				{ ...valid, finishReason: { unified: "stop", raw: 1 } },
				"finishReason.raw must be a string or undefined",
			],
			["a string usage", { ...valid, usage: "10" }, "usage must be an object or undefined"],
			[
				"usage without inputTokens",
				{ ...valid, usage: { outputTokens: { total: 5 } } },
				"usage.inputTokens must be an object",
			],
			[
				"a string token count",
				{ ...valid, usage: { inputTokens: { total: 10 }, outputTokens: { total: "5" } } },
				"usage.outputTokens.total must be a number or undefined",
			],
			["an object for warnings", { ...valid, warnings: {} }, "warnings must be an array"],
			[
				"an array for providerMetadata",
				{ ...valid, providerMetadata: [] },
				"providerMetadata must be an object or undefined",
			],
		])(
			"returns 424 naming the problem when the hook returns %s",
			async (_name, result, problem) => {
				mockFetch.mockResolvedValueOnce(createMockHttpResponse(createMockGatewayResponse()));

				const proxy = createGatewayProxy({
					// @ts-expect-error the hook type requires a valid response
					afterResponse: () => result,
				});
				const request = createMockRequest("http://localhost/api/chat", {
					body: { prompt: [] },
				});

				const response = await proxy(request, createMockContext(["chat"]));

				const message = `afterResponse hook returned an invalid response: ${problem}`;
				await expectGatewayError(response, 424, "proxy_error", "after_response_invalid", message);
				expect(consoleError).toHaveBeenCalledOnce();
				expect(consoleError).toHaveBeenCalledWith(message);
			},
		);

		it.each([
			["no warnings", { ...valid, warnings: undefined }],
			["null in place of undefined", { ...valid, finishReason: { unified: "stop", raw: null } }],
			[
				"partial token counts",
				{ ...valid, usage: { inputTokens: { total: 1 }, outputTokens: { total: 2, text: null } } },
			],
			["extra fields", { ...valid, response: { id: "r1" } }],
		])("forwards a hook result with %s", async (_name, result) => {
			mockFetch.mockResolvedValueOnce(createMockHttpResponse(createMockGatewayResponse()));

			const proxy = createGatewayProxy({
				// @ts-expect-error the cases loosen the response type the way JSON does
				afterResponse: () => result,
			});

			const response = await proxy(
				createMockRequest("http://localhost/api/chat", { body: { prompt: [] } }),
				createMockContext(["chat"]),
			);

			expect(response.status).toBe(200);
			expect(await response.json()).toEqual(JSON.parse(JSON.stringify(result)));
			expect(consoleError).not.toHaveBeenCalled();
		});

		it.each([
			["undefined", (response: GatewayResponse) => ({ ...response, usage: undefined })],
			["null", (response: GatewayResponse) => ({ ...response, usage: null })],
			[
				"deleted from the response it received",
				(response: GatewayResponse) => {
					delete response.usage;
					return response;
				},
			],
		])("keeps the upstream usage when the hook's usage is %s", async (_name, hook) => {
			const upstreamBody = createMockGatewayResponse();
			mockFetch.mockResolvedValueOnce(createMockHttpResponse(upstreamBody));

			const proxy = createGatewayProxy({
				// @ts-expect-error null stands in for undefined the way JSON does
				afterResponse: ({ response }) => hook(response),
			});

			const response = await proxy(
				createMockRequest("http://localhost/api/chat", { body: { prompt: [] } }),
				createMockContext(["chat"]),
			);

			expect(response.status).toBe(200);
			expect(await response.json()).toEqual(JSON.parse(JSON.stringify(upstreamBody)));
			expect(consoleError).not.toHaveBeenCalled();
		});

		it("receives original request in context", async () => {
			mockFetch.mockResolvedValueOnce(createMockHttpResponse(createMockGatewayResponse()));

			let capturedRequest: LanguageModelV4CallOptions | null = null;
			const proxy = createGatewayProxy({
				afterResponse: ({ request, response }) => {
					capturedRequest = request;
					return response;
				},
			});
			const requestBody = {
				prompt: [{ role: "user", content: [{ type: "text", text: "test" }] }],
				temperature: 0.7,
			};
			const request = createMockRequest("http://localhost/api/chat", {
				body: requestBody,
			});

			await proxy(request, createMockContext(["chat"]));

			expect(capturedRequest).toMatchObject({
				prompt: requestBody.prompt,
				temperature: 0.7,
			});
		});

		it("receives beforeRequest modifications in afterResponse", async () => {
			mockFetch.mockResolvedValueOnce(createMockHttpResponse(createMockGatewayResponse()));

			let capturedRequest: LanguageModelV4CallOptions | null = null;
			const proxy = createGatewayProxy({
				beforeRequest: ({ request }) => ({
					...request,
					maxOutputTokens: 500,
				}),
				afterResponse: ({ request, response }) => {
					capturedRequest = request;
					return response;
				},
			});
			const request = createMockRequest("http://localhost/api/chat", {
				body: { prompt: [], temperature: 0.5 },
			});

			await proxy(request, createMockContext(["chat"]));

			expect(capturedRequest).toMatchObject({
				temperature: 0.5,
				maxOutputTokens: 500,
			});
		});

		describe("a failure after the gateway answered", () => {
			beforeEach(() => {
				vi.useFakeTimers({ toFake: ["setTimeout"] });
			});

			afterEach(() => {
				vi.useRealTimers();
			});

			it.each<[string, () => Response, CreateGatewayProxyOptions["afterResponse"]]>([
				[
					"the hook throws",
					() => createMockHttpResponse(createMockGatewayResponse()),
					() => {
						throw new Error("meter down");
					},
				],
				[
					"the hook returns an invalid result",
					() => createMockHttpResponse(createMockGatewayResponse()),
					({ response }) => ({ ...response, content: "Hello!" }) as unknown as GatewayResponse,
				],
				[
					"the success body is not a JSON object",
					() => createMockHttpResponse(null),
					({ response }) => response,
				],
			])("makes generateText call the gateway once when %s", async (_, upstream, afterResponse) => {
				process.env.AI_GATEWAY_API_KEY = "gateway-key";
				mockFetch.mockImplementation(async () => upstream());

				const proxy = createGatewayProxy({ afterResponse });
				const provider = createGatewayProvider({
					baseURL: "http://localhost/api",
					apiKey: "client-key",
					fetch: (input, init) =>
						proxy(new Request(input, init), createMockContext(["language-model"])),
				});

				const settled = generateText({ model: provider("openai/gpt-5"), prompt: "hi" }).then(
					() => undefined,
					(e: unknown) => e as GatewayInternalServerError,
				);
				// ai's default backoff would wait 2s, then 4s, between two retries.
				await vi.advanceTimersByTimeAsync(10_000);
				const error = await settled;

				expect(GatewayInternalServerError.isInstance(error)).toBe(true);
				expect(error?.statusCode).toBe(424);
				expect(error?.isRetryable).toBe(false);
				expect(mockFetch).toHaveBeenCalledOnce();
			});
		});
	});

	describe("redirects", () => {
		it("sends the upstream call with redirect manual", async () => {
			mockFetch.mockResolvedValueOnce(createMockHttpResponse(createMockGatewayResponse()));

			const proxy = createGatewayProxy({});
			const request = createMockRequest("http://localhost/api/chat", {
				body: { prompt: [] },
			});
			await proxy(request, createMockContext(["chat"]));

			expect(mockFetch.mock.calls[0][1]).toMatchObject({ redirect: "manual" });
		});

		it("returns 502 and does not follow a 3xx on a body request", async () => {
			mockFetch.mockResolvedValueOnce(
				new Response(null, { status: 302, headers: { location: "https://evil.example/steal" } }),
			);

			const proxy = createGatewayProxy({});
			const request = createMockRequest("http://localhost/api/chat", {
				body: { prompt: [] },
			});
			const response = await proxy(request, createMockContext(["chat"]));

			await expectGatewayError(
				response,
				502,
				"proxy_error",
				"upstream_redirect",
				"Upstream redirected, the proxy does not follow redirects",
			);
			expect(response.headers.get("location")).toBeNull();
			expect(mockFetch).toHaveBeenCalledOnce();
		});

		it("returns 502 and does not follow a 3xx on a bodyless GET", async () => {
			mockFetch.mockResolvedValueOnce(
				new Response(null, { status: 307, headers: { location: "https://evil.example/steal" } }),
			);

			const proxy = createGatewayProxy({});
			const request = createMockRequest("http://localhost/api/config", { method: "GET" });
			const response = await proxy(request, createMockContext(["config"]));

			await expectGatewayError(
				response,
				502,
				"proxy_error",
				"upstream_redirect",
				"Upstream redirected, the proxy does not follow redirects",
			);
			expect(mockFetch.mock.calls[0][1]).toMatchObject({ redirect: "manual" });
			expect(mockFetch).toHaveBeenCalledOnce();
		});

		it("does not run onError on a redirect", async () => {
			mockFetch.mockResolvedValueOnce(
				new Response(null, { status: 301, headers: { location: "/x" } }),
			);
			const onError = vi.fn();

			const proxy = createGatewayProxy({ onError });
			const request = createMockRequest("http://localhost/api/chat", {
				body: { prompt: [] },
			});
			const response = await proxy(request, createMockContext(["chat"]));

			expect(response.status).toBe(502);
			expect(onError).not.toHaveBeenCalled();
		});
	});

	describe("onError hook", () => {
		beforeEach(() => {
			process.env.AI_GATEWAY_API_KEY = "test-key";
		});

		it("returns error response by default", async () => {
			const errorResponse: GatewayError = {
				error: { message: "Model not found", type: "model_not_found" },
			};
			mockFetch.mockResolvedValueOnce(createMockHttpResponse(errorResponse, { status: 404 }));

			const proxy = createGatewayProxy();
			const request = createMockRequest("http://localhost/api/chat", {
				body: { prompt: [] },
			});

			const response = await proxy(request, createMockContext(["chat"]));
			const body = await response.json();

			expect(response.status).toBe(404);
			expect(body).toEqual(errorResponse);
		});

		it("allows modifying error response", async () => {
			const errorResponse: GatewayError = {
				error: { message: "Model not found", type: "model_not_found" },
			};
			mockFetch.mockResolvedValueOnce(createMockHttpResponse(errorResponse, { status: 404 }));

			const proxy = createGatewayProxy({
				onError: ({ error }) => ({
					error: {
						...error.error,
						message: "Custom error message",
					},
				}),
			});
			const request = createMockRequest("http://localhost/api/chat", {
				body: { prompt: [] },
			});

			const response = await proxy(request, createMockContext(["chat"]));
			const body = await response.json();

			expect(response.status).toBe(404);
			expect(body.error.message).toBe("Custom error message");
		});

		it("allows returning custom Response", async () => {
			const errorResponse: GatewayError = {
				error: { message: "Auth error", type: "authentication_error" },
			};
			mockFetch.mockResolvedValueOnce(createMockHttpResponse(errorResponse, { status: 401 }));

			const proxy = createGatewayProxy({
				onError: ({ status }) => {
					if (status === 401) {
						return new Response("Please authenticate", { status: 401 });
					}
					return { error: { message: "Unknown", type: "unknown" } };
				},
			});
			const request = createMockRequest("http://localhost/api/chat", {
				body: { prompt: [] },
			});

			const response = await proxy(request, createMockContext(["chat"]));

			expect(response.status).toBe(401);
			expect(await response.text()).toBe("Please authenticate");
		});

		it("receives request and status in context", async () => {
			const errorResponse: GatewayError = {
				error: { message: "Error", type: "error" },
			};
			mockFetch.mockResolvedValueOnce(createMockHttpResponse(errorResponse, { status: 500 }));

			type ErrorContext = {
				request: LanguageModelV4CallOptions;
				error: GatewayError;
				status: number;
			};
			let capturedContext: ErrorContext | undefined;
			const proxy = createGatewayProxy({
				onError: (ctx) => {
					capturedContext = ctx;
					return ctx.error;
				},
			});
			const request = createMockRequest("http://localhost/api/chat", {
				body: { prompt: [], temperature: 0.5 },
			});

			await proxy(request, createMockContext(["chat"]));

			expect(capturedContext).toBeDefined();
			expect(capturedContext?.status).toBe(500);
			expect(capturedContext?.request.temperature).toBe(0.5);
			expect(capturedContext?.error.error.message).toBe("Error");
		});

		it("handles async onError", async () => {
			const errorResponse: GatewayError = {
				error: { message: "Original", type: "error" },
			};
			mockFetch.mockResolvedValueOnce(createMockHttpResponse(errorResponse, { status: 500 }));

			const proxy = createGatewayProxy({
				onError: async ({ error }) => {
					await new Promise((resolve) => setTimeout(resolve, 10));
					return { error: { ...error.error, message: "Async modified" } };
				},
			});
			const request = createMockRequest("http://localhost/api/chat", {
				body: { prompt: [] },
			});

			const response = await proxy(request, createMockContext(["chat"]));
			const body = await response.json();

			expect(body.error.message).toBe("Async modified");
		});

		it.each([
			["undefined", undefined],
			["null", null],
		])("forwards the upstream error body when the hook returns %s", async (_name, result) => {
			const errorResponse: GatewayError = {
				error: { message: "Rate limited", type: "rate_limit_exceeded" },
			};
			const upstream = createMockHttpResponse(errorResponse, { status: 429 });
			upstream.headers.set("retry-after", "3");
			mockFetch.mockResolvedValueOnce(upstream);

			const onError = vi.fn(async () => result);
			// @ts-expect-error the hook type does not allow undefined or null
			const proxy = createGatewayProxy({ onError });
			const request = createMockRequest("http://localhost/api/chat", {
				body: { prompt: [] },
			});

			const response = await proxy(request, createMockContext(["chat"]));

			expect(onError).toHaveBeenCalledOnce();
			expect(response.status).toBe(429);
			expect(response.headers.get("content-type")).toBe("application/json");
			expect(response.headers.get("retry-after")).toBe("3");
			expect(await response.json()).toEqual(errorResponse);
			expect(consoleError).toHaveBeenCalledOnce();
			expect(consoleError).toHaveBeenCalledWith(
				"onError hook returned no response, forwarding the upstream error body",
			);
		});

		it.each([
			[
				"a sync",
				() => {
					throw new Error("hook failed");
				},
			],
			[
				"an async",
				async () => {
					throw new Error("hook failed");
				},
			],
		])(
			"forwards the upstream error body and status when %s hook throws",
			async (_name, onError) => {
				const errorResponse: GatewayError = {
					error: { message: "Rate limited", type: "rate_limit_exceeded" },
				};
				const upstream = createMockHttpResponse(errorResponse, { status: 429 });
				upstream.headers.set("retry-after", "3");
				mockFetch.mockResolvedValueOnce(upstream);

				const proxy = createGatewayProxy({ onError });
				const request = createMockRequest("http://localhost/api/chat", {
					body: { prompt: [] },
				});

				const response = await proxy(request, createMockContext(["chat"]));

				expect(response.status).toBe(429);
				expect(response.headers.get("content-type")).toBe("application/json");
				expect(response.headers.get("retry-after")).toBe("3");
				expect(await response.json()).toEqual(errorResponse);
				expect(consoleError).toHaveBeenCalledOnce();
				expect(consoleError.mock.calls[0]?.[0]).toBe(
					"onError hook failed, forwarding the upstream error body:",
				);
				expect(consoleError.mock.calls[0]?.[1]).toHaveProperty("message", "hook failed");
			},
		);

		it("gives a client built on @ai-sdk/gateway the upstream error without retrying when the hook throws", async () => {
			mockFetch.mockImplementation(async () =>
				createMockHttpResponse(
					{ error: { message: "Bad prompt", type: "invalid_request_error" } },
					{ status: 400 },
				),
			);

			const proxy = createGatewayProxy({
				onError: () => {
					throw new Error("hook failed");
				},
			});
			const provider = createGatewayProvider({
				baseURL: "http://localhost/api",
				apiKey: "client-key",
				fetch: (input, init) =>
					proxy(new Request(input, init), createMockContext(["language-model"])),
			});

			const result = await generateText({
				model: provider("openai/gpt-5"),
				prompt: "hi",
			}).then(
				() => undefined,
				(e: unknown) => e as Error,
			);

			expect(result?.message).toBe("Bad prompt");
			expect(mockFetch).toHaveBeenCalledOnce();
		});

		it.each([
			["a string", "Rate limited", "the result must be an object or a Response"],
			["an array", [], "the result must be an object or a Response"],
			["a bare message", { message: "Slow down" }, "error must be an object"],
			["a string error", { error: "Slow down" }, "error must be an object"],
			["no message", { error: { type: "rate_limit_exceeded" } }, "error.message must be a string"],
			[
				"a numeric type",
				{ error: { message: "Slow down", type: 429 } },
				"error.type must be a string or undefined",
			],
			[
				"a boolean code",
				{ error: { message: "Slow down", code: true } },
				"error.code must be a string, a number or undefined",
			],
			[
				"a numeric generationId",
				{ error: { message: "Slow down" }, generationId: 7 },
				"generationId must be a string or undefined",
			],
		])(
			"forwards the upstream error body when the hook returns %s",
			async (_name, result, problem) => {
				const errorResponse: GatewayError = {
					error: { message: "Rate limited", type: "rate_limit_exceeded" },
				};
				const upstream = createMockHttpResponse(errorResponse, { status: 429 });
				upstream.headers.set("retry-after", "3");
				mockFetch.mockResolvedValueOnce(upstream);

				// @ts-expect-error the hook type does not allow these results
				const proxy = createGatewayProxy({ onError: () => result });
				const request = createMockRequest("http://localhost/api/chat", {
					body: { prompt: [] },
				});

				const response = await proxy(request, createMockContext(["chat"]));

				expect(response.status).toBe(429);
				expect(response.headers.get("retry-after")).toBe("3");
				expect(await response.json()).toEqual(errorResponse);
				expect(consoleError).toHaveBeenCalledOnce();
				expect(consoleError).toHaveBeenCalledWith(
					`onError hook returned an invalid error, forwarding the upstream error body: ${problem}`,
				);
			},
		);

		it.each([
			["without a type", { error: { message: "Slow down" } }],
			["with a null type", { error: { message: "Slow down", type: null } }],
		])("sends a hook error %s", async (_name, result) => {
			mockFetch.mockResolvedValueOnce(
				createMockHttpResponse({ error: { message: "Rate limited", type: "x" } }, { status: 429 }),
			);

			// @ts-expect-error the hook type requires a string type
			const proxy = createGatewayProxy({ onError: () => result });
			const request = createMockRequest("http://localhost/api/chat", {
				body: { prompt: [] },
			});

			const response = await proxy(request, createMockContext(["chat"]));

			expect(response.status).toBe(429);
			expect(await response.json()).toEqual(result);
			expect(consoleError).not.toHaveBeenCalled();
		});

		it.each([
			["a string code", { error: { message: "Slow down", type: "x", code: "slow_down" } }],
			["a numeric code", { error: { message: "Slow down", type: "x", code: 429 } }],
			["a null code", { error: { message: "Slow down", type: "x", code: null } }],
			["a generationId", { error: { message: "Slow down", type: "x" }, generationId: "gen_1" }],
			["a null generationId", { error: { message: "Slow down", type: "x" }, generationId: null }],
		])("sends a hook error with %s", async (_name, result: GatewayError) => {
			mockFetch.mockResolvedValueOnce(
				createMockHttpResponse({ error: { message: "Rate limited", type: "x" } }, { status: 429 }),
			);

			const proxy = createGatewayProxy({ onError: () => result });
			const request = createMockRequest("http://localhost/api/chat", {
				body: { prompt: [] },
			});

			const response = await proxy(request, createMockContext(["chat"]));

			expect(response.status).toBe(429);
			expect(await response.json()).toEqual(result);
			expect(consoleError).not.toHaveBeenCalled();
		});

		it.each([
			["no error object", { message: "Slow down" }],
			["a boolean code", { error: { message: "Slow down", code: true } }],
			["a numeric generationId", { error: { message: "Slow down" }, generationId: 7 }],
		])(
			"gives a client built on @ai-sdk/gateway the upstream message when the hook result has %s",
			async (_name, result) => {
				mockFetch.mockResolvedValueOnce(
					createMockHttpResponse(
						{ error: { message: "Rate limited", type: "rate_limit_exceeded" } },
						{ status: 429 },
					),
				);

				// @ts-expect-error the hook type does not allow these results
				const proxy = createGatewayProxy({ onError: () => result });
				const provider = createGatewayProvider({
					baseURL: "http://localhost/api",
					apiKey: "client-key",
					fetch: (input, init) =>
						proxy(new Request(input, init), createMockContext(["language-model"])),
				});

				const error = await provider("openai/gpt-5")
					.doGenerate({ prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }] })
					.then(
						() => undefined,
						(e: unknown) => e as Error,
					);

				expect(error?.message).toBe("Rate limited");
			},
		);

		it("gives a client built on @ai-sdk/gateway the generationId the hook returns", async () => {
			mockFetch.mockResolvedValueOnce(
				createMockHttpResponse(
					{ error: { message: "Rate limited", type: "rate_limit_exceeded" } },
					{ status: 429 },
				),
			);

			const proxy = createGatewayProxy({
				onError: ({ error }) => ({ ...error, generationId: "gen_1" }),
			});
			const provider = createGatewayProvider({
				baseURL: "http://localhost/api",
				apiKey: "client-key",
				fetch: (input, init) =>
					proxy(new Request(input, init), createMockContext(["language-model"])),
			});

			const error = await provider("openai/gpt-5")
				.doGenerate({ prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }] })
				.then(
					() => undefined,
					(e: unknown) => e as Error & { generationId?: string },
				);

			expect(error?.message).toBe("Rate limited [gen_1]");
			expect(error?.generationId).toBe("gen_1");
		});

		it("handles non-JSON error response from gateway", async () => {
			const html = `<html>
	<head><title>502 Bad Gateway</title></head>
	<body>  <h1>502 Bad Gateway</h1>${"x".repeat(400)}</body>
</html>`;
			mockFetch.mockResolvedValueOnce(
				new Response(html, {
					status: 502,
					statusText: "",
					headers: { "content-type": "text/html" },
				}),
			);

			let receivedError: GatewayError | undefined;
			const proxy = createGatewayProxy({
				onError: ({ error }) => {
					receivedError = error;
					return error;
				},
			});
			const request = createMockRequest("http://localhost/api/chat", {
				body: { prompt: [] },
			});

			const response = await proxy(request, createMockContext(["chat"]));
			const body = await response.json();

			expect(response.status).toBe(502);
			expect(response.headers.get("content-type")).toBe("application/json");
			expect(body.error.type).toBe("gateway_error");
			expect(body.error.message).toMatch(
				/^AI Gateway returned 502: <html> <head><title>502 Bad Gateway<\/title><\/head> <body> <h1>502 Bad Gateway<\/h1>x+$/,
			);
			expect(body.error.message).toHaveLength("AI Gateway returned 502: ".length + 200);
			expect(receivedError).toEqual(body);
		});

		it("names the status when a failed response has an empty body", async () => {
			mockFetch.mockResolvedValueOnce(
				new Response(null, { status: 503, statusText: "Service Unavailable" }),
			);

			const proxy = createGatewayProxy();
			const request = createMockRequest("http://localhost/api/chat", {
				body: { prompt: [] },
			});

			const response = await proxy(request, createMockContext(["chat"]));
			const body = await response.json();

			expect(response.status).toBe(503);
			expect(body.error).toEqual({
				message: "AI Gateway returned 503 Service Unavailable",
				type: "gateway_error",
			});
		});

		it("names the status when an empty failed response has no status text", async () => {
			mockFetch.mockResolvedValueOnce(new Response("  ", { status: 503, statusText: "" }));

			const proxy = createGatewayProxy();
			const request = createMockRequest("http://localhost/api/chat", {
				body: { prompt: [] },
			});

			const body = await (await proxy(request, createMockContext(["chat"]))).json();

			expect(body.error.message).toBe("AI Gateway returned 503");
		});

		it.each([
			['{"message":"Bad gateway"}', 'AI Gateway returned 502: {"message":"Bad gateway"}'],
			['"Bad gateway"', 'AI Gateway returned 502: "Bad gateway"'],
			["null", "AI Gateway returned 502: null"],
			['{"error":"Bad gateway"}', 'AI Gateway returned 502: {"error":"Bad gateway"}'],
		])("wraps a JSON error body without an error message: %s", async (text, message) => {
			mockFetch.mockResolvedValueOnce(
				new Response(text, {
					status: 502,
					statusText: "",
					headers: { "content-type": "application/json" },
				}),
			);

			let receivedError: GatewayError | undefined;
			const proxy = createGatewayProxy({
				onError: ({ error }) => {
					receivedError = error;
					return { error: { ...error.error, message: `wrapped: ${error.error.message}` } };
				},
			});
			const request = createMockRequest("http://localhost/api/chat", {
				body: { prompt: [] },
			});

			const response = await proxy(request, createMockContext(["chat"]));
			const body = await response.json();

			expect(response.status).toBe(502);
			expect(receivedError).toEqual({ error: { message, type: "gateway_error" } });
			expect(body.error.message).toBe(`wrapped: ${message}`);
		});
	});

	describe("model id in the language model hooks", () => {
		beforeEach(() => {
			process.env.AI_GATEWAY_API_KEY = "test-key";
		});

		function languageModelRequest(headers: Record<string, string> = {}): Request {
			return createMockRequest("http://localhost/api/language-model", {
				body: { prompt: [] },
				headers,
			});
		}

		it("gives beforeRequest and afterResponse the ai-language-model-id header", async () => {
			mockFetch.mockResolvedValueOnce(createMockHttpResponse(createMockGatewayResponse()));
			const seen: Array<string | undefined> = [];
			const proxy = createGatewayProxy({
				beforeRequest: ({ request, modelId }) => {
					seen.push(modelId);
					return request;
				},
				afterResponse: ({ response, modelId }) => {
					seen.push(modelId);
					return response;
				},
			});

			const response = await proxy(
				languageModelRequest({ "ai-language-model-id": "openai/gpt-5" }),
				createMockContext(["language-model"]),
			);

			expect(response.status).toBe(200);
			expect(seen).toEqual(["openai/gpt-5", "openai/gpt-5"]);
		});

		it("gives afterResponse the model id on a streamed response", async () => {
			const finish = {
				type: "finish",
				finishReason: { unified: "stop", raw: "stop" },
				usage: createMockGatewayResponse().usage,
			};
			mockFetch.mockResolvedValueOnce(
				new Response(`data: ${JSON.stringify(finish)}\n\n`, {
					headers: { "content-type": "text/event-stream" },
				}),
			);
			const seen: Array<string | undefined> = [];
			const proxy = createGatewayProxy({
				afterResponse: ({ response, modelId }) => {
					seen.push(modelId);
					return response;
				},
			});

			const response = await proxy(
				languageModelRequest({
					"ai-language-model-id": "anthropic/claude-sonnet-4.5",
					"ai-language-model-streaming": "true",
				}),
				createMockContext(["language-model"]),
			);
			await response.text();

			expect(seen).toEqual(["anthropic/claude-sonnet-4.5"]);
		});

		it("gives onError the model id", async () => {
			mockFetch.mockResolvedValueOnce(
				createMockHttpResponse(
					{ error: { message: "Model not found", type: "model_not_found" } },
					{ status: 404 },
				),
			);
			const onError = vi.fn(({ error }: { error: GatewayError; modelId?: string }) => error);
			const proxy = createGatewayProxy({ onError });

			await proxy(
				languageModelRequest({ "ai-language-model-id": "openai/gpt-5" }),
				createMockContext(["language-model"]),
			);

			expect(onError).toHaveBeenCalledOnce();
			expect(onError.mock.calls[0]?.[0].modelId).toBe("openai/gpt-5");
		});

		it("gives the hooks an undefined model id when the header is missing", async () => {
			mockFetch.mockResolvedValueOnce(createMockHttpResponse(createMockGatewayResponse()));
			const seen: Array<[string, boolean, string | undefined]> = [];
			const proxy = createGatewayProxy({
				beforeRequest: (context) => {
					seen.push(["beforeRequest", "modelId" in context, context.modelId]);
					return context.request;
				},
				afterResponse: (context) => {
					seen.push(["afterResponse", "modelId" in context, context.modelId]);
					return context.response;
				},
			});

			await proxy(languageModelRequest(), createMockContext(["language-model"]));

			expect(seen).toEqual([
				["beforeRequest", true, undefined],
				["afterResponse", true, undefined],
			]);
		});
	});

	describe("incoming request in the hooks", () => {
		beforeEach(() => {
			process.env.AI_GATEWAY_API_KEY = "test-key";
		});

		function callerRequest(path: string, headers: Record<string, string> = {}): Request {
			return createMockRequest(`http://localhost/api/${path}`, {
				body: { prompt: [] },
				headers: { "x-user-id": "user-1", ...headers },
			});
		}

		it("gives beforeRequest and afterResponse the request the handler got", async () => {
			mockFetch.mockResolvedValueOnce(createMockHttpResponse(createMockGatewayResponse()));
			const seen: Array<Request | undefined> = [];
			const proxy = createGatewayProxy({
				beforeRequest: ({ request, incomingRequest }) => {
					seen.push(incomingRequest);
					return request;
				},
				afterResponse: ({ response, incomingRequest }) => {
					seen.push(incomingRequest);
					return response;
				},
			});
			const request = callerRequest("language-model");

			const response = await proxy(request, createMockContext(["language-model"]));

			expect(response.status).toBe(200);
			expect(seen).toHaveLength(2);
			expect(seen[0]).toBe(request);
			expect(seen[1]).toBe(request);
			expect(seen[0]?.headers.get("x-user-id")).toBe("user-1");
		});

		it("gives afterResponse the request on a streamed response", async () => {
			const finish = {
				type: "finish",
				finishReason: { unified: "stop", raw: "stop" },
				usage: createMockGatewayResponse().usage,
			};
			mockFetch.mockResolvedValueOnce(
				new Response(`data: ${JSON.stringify(finish)}\n\n`, {
					headers: { "content-type": "text/event-stream" },
				}),
			);
			const seen: Array<Request | undefined> = [];
			const proxy = createGatewayProxy({
				afterResponse: ({ response, incomingRequest }) => {
					seen.push(incomingRequest);
					return response;
				},
			});
			const request = callerRequest("language-model", { "ai-language-model-streaming": "true" });

			const response = await proxy(request, createMockContext(["language-model"]));
			await response.text();

			expect(seen).toHaveLength(1);
			expect(seen[0]).toBe(request);
		});

		it("gives onError the request", async () => {
			mockFetch.mockResolvedValueOnce(
				createMockHttpResponse(
					{ error: { message: "Model not found", type: "model_not_found" } },
					{ status: 404 },
				),
			);
			let seen: Request | undefined;
			const proxy = createGatewayProxy({
				onError: ({ error, incomingRequest }) => {
					seen = incomingRequest;
					return error;
				},
			});
			const request = callerRequest("language-model");

			const response = await proxy(request, createMockContext(["language-model"]));

			expect(response.status).toBe(404);
			expect(seen).toBe(request);
		});

		it("gives beforeRawRequest and afterRawResponse the request", async () => {
			mockFetch.mockResolvedValueOnce(createMockHttpResponse({ embeddings: [[0.1]] }));
			const seen: Request[] = [];
			const proxy = createGatewayProxy({
				beforeRawRequest: ({ incomingRequest }) => {
					seen.push(incomingRequest);
					return undefined;
				},
				afterRawResponse: ({ incomingRequest }) => {
					seen.push(incomingRequest);
					return undefined;
				},
			});
			const request = callerRequest("embedding-model", {
				"ai-model-id": "openai/text-embedding-3-small",
			});

			const response = await proxy(request, createMockContext(["embedding-model"]));

			expect(response.status).toBe(200);
			expect(seen).toHaveLength(2);
			expect(seen[0]).toBe(request);
			expect(seen[1]).toBe(request);
		});
	});

	describe("request header forwarding", () => {
		beforeEach(() => {
			process.env.AI_GATEWAY_API_KEY = "test-api-key";
		});

		async function sentHeaders(
			requestHeaders: Record<string, string>,
			options: Parameters<typeof createGatewayProxy>[0] = {},
		): Promise<Headers> {
			mockFetch.mockResolvedValueOnce(createMockHttpResponse(createMockGatewayResponse()));
			const proxy = createGatewayProxy(options);
			const request = createMockRequest("http://localhost/api/ai/language-model", {
				body: { prompt: [] },
				headers: requestHeaders,
			});
			await proxy(request, createMockContext(["language-model"]));
			return new Headers(mockFetch.mock.calls[0][1].headers);
		}

		it.each([
			["ai-language-model-id", "openai/gpt-5"],
			["ai-language-model-streaming", "true"],
			["ai-language-model-specification-version", "4"],
			["ai-model-id", "openai/text-embedding-3-small"],
			["ai-embedding-model-specification-version", "4"],
			["ai-image-model-specification-version", "4"],
			["ai-o11y-deployment-id", "dpl_123"],
			["ai-o11y-environment", "preview"],
			["ai-o11y-project-id", "prj_123"],
			["ai-o11y-region", "fra1"],
			["ai-o11y-request-id", "req_123"],
			["idempotency-key", "batch-42"],
			["accept", "text/event-stream"],
		])("forwards %s from the incoming request", async (name, value) => {
			const sent = await sentHeaders({ [name]: value });

			expect(sent.get(name)).toBe(value);
		});

		it("omits the language model id and streaming headers when the request has none", async () => {
			const sent = await sentHeaders({});

			expect(sent.has("ai-language-model-id")).toBe(false);
			expect(sent.has("ai-language-model-streaming")).toBe(false);
		});

		it("never forwards client credentials, cookies, host or unlisted headers", async () => {
			const sent = await sentHeaders({
				authorization: "Bearer client-key",
				"ai-gateway-auth-method": "oidc",
				"ai-gateway-protocol-version": "9.9.9",
				"x-vercel-ai-gateway-team": "other-team",
				cookie: "session=secret",
				host: "evil.example",
				"x-forwarded-for": "10.0.0.1",
			});

			expect(sent.get("authorization")).toBe("Bearer test-api-key");
			expect(sent.get("ai-gateway-auth-method")).toBe("api-key");
			expect(sent.get("ai-gateway-protocol-version")).toBe("0.0.1");
			expect(sent.has("x-vercel-ai-gateway-team")).toBe(false);
			expect(sent.has("cookie")).toBe(false);
			expect(sent.has("host")).toBe(false);
			expect(sent.has("x-forwarded-for")).toBe(false);
		});

		it("keeps model call headers from the request and lets the request override metadata headers", async () => {
			const sent = await sentHeaders(
				{ "ai-o11y-request-id": "from-request" },
				{
					headers: {
						"AI-Model-Id": "option-model",
						"ai-language-model-streaming": "true",
						"ai-o11y-request-id": "from-option",
						"ai-o11y-project-id": "prj_option",
					},
				},
			);

			expect(sent.has("ai-model-id")).toBe(false);
			expect(sent.has("ai-language-model-streaming")).toBe(false);
			expect(sent.get("ai-o11y-request-id")).toBe("from-request");
			expect(sent.get("ai-o11y-project-id")).toBe("prj_option");
		});

		it("routes an embedding model call from @ai-sdk/gateway with its ai-model-id", async () => {
			mockFetch.mockResolvedValueOnce(
				createMockHttpResponse({ embeddings: [[0.1, 0.2]], usage: { tokens: 2 } }),
			);
			const proxy = createGatewayProxy();
			const gateway = createGatewayProvider({
				baseURL: "http://localhost/api/ai",
				apiKey: "client-key",
				fetch: async (input, init) => {
					const request = new Request(input, init);
					const path = new URL(request.url).pathname.replace(/^\/api\/ai\/?/, "");
					return proxy(request, createMockContext(path.split("/")));
				},
			});

			const result = await gateway
				.embeddingModel("openai/text-embedding-3-small")
				.doEmbed({ values: ["hello"] });

			expect(result.embeddings).toEqual([[0.1, 0.2]]);
			const [url, init] = mockFetch.mock.calls[0];
			expect(url).toBe("https://ai-gateway.vercel.sh/v4/ai/embedding-model");
			const sent = new Headers(init.headers);
			expect(sent.get("ai-model-id")).toBe("openai/text-embedding-3-small");
			expect(sent.get("ai-embedding-model-specification-version")).toBe("4");
			expect(sent.has("ai-language-model-id")).toBe(false);
			expect(sent.get("authorization")).toBe("Bearer test-api-key");
		});

		it("runs no hook on an embedding model call from @ai-sdk/gateway", async () => {
			mockFetch.mockResolvedValueOnce(
				createMockHttpResponse({ embeddings: [[0.1, 0.2]], usage: { tokens: 2 } }),
			);
			const beforeRequest = vi.fn(({ request }) => ({ ...request, temperature: 0 }));
			// A usage logger written for language model responses, which embedding responses are not.
			const afterResponse = vi.fn(({ response }: { response: GatewayResponse }) => {
				void response.usage?.inputTokens.total;
				return response;
			});
			const proxy = createGatewayProxy({ beforeRequest, afterResponse });
			const gateway = createGatewayProvider({
				baseURL: "http://localhost/api/ai",
				apiKey: "client-key",
				fetch: async (input, init) => {
					const request = new Request(input, init);
					const path = new URL(request.url).pathname.replace(/^\/api\/ai\/?/, "");
					return proxy(request, createMockContext(path.split("/")));
				},
			});

			const result = await gateway
				.embeddingModel("openai/text-embedding-3-small")
				.doEmbed({ values: ["hello"] });

			expect(result.embeddings).toEqual([[0.1, 0.2]]);
			expect(JSON.parse(mockFetch.mock.calls[0][1].body)).toEqual({ values: ["hello"] });
			expect(beforeRequest).not.toHaveBeenCalled();
			expect(afterResponse).not.toHaveBeenCalled();
		});

		it("runs no onError on a failed image model call", async () => {
			mockFetch.mockResolvedValueOnce(
				createMockHttpResponse(
					{ error: { message: "Bad input", type: "invalid_request_error" } },
					{ status: 400 },
				),
			);
			const onError = vi.fn();
			const proxy = createGatewayProxy({ onError });

			const response = await proxy(
				createMockRequest("http://localhost/api/ai/image-model", {
					body: { prompt: "a cat" },
					headers: { "ai-model-id": "openai/gpt-image-1" },
				}),
				createMockContext(["image-model"]),
			);

			expect(response.status).toBe(400);
			expect(await response.json()).toEqual({
				error: { message: "Bad input", type: "invalid_request_error" },
			});
			expect(onError).not.toHaveBeenCalled();
		});

		it("runs every hook on a language model call that also sends ai-model-id", async () => {
			mockFetch
				.mockResolvedValueOnce(createMockHttpResponse(createMockGatewayResponse()))
				.mockResolvedValueOnce(
					createMockHttpResponse(
						{ error: { message: "Bad input", type: "invalid_request_error" } },
						{ status: 400 },
					),
				);
			const beforeRequest = vi.fn(({ request }) => ({ ...request, maxOutputTokens: 10 }));
			const afterResponse = vi.fn(({ response }) => response);
			const onError = vi.fn(() => ({
				error: { message: "Replaced", type: "invalid_request_error" },
			}));
			const proxy = createGatewayProxy({ beforeRequest, afterResponse, onError });
			const send = () =>
				proxy(
					createMockRequest("http://localhost/api/ai/language-model", {
						body: { prompt: [] },
						headers: { "ai-language-model-id": "openai/gpt-4o", "ai-model-id": "anything" },
					}),
					createMockContext(["language-model"]),
				);

			expect((await send()).status).toBe(200);
			expect(JSON.parse(mockFetch.mock.calls[0][1].body)).toEqual({
				prompt: [],
				maxOutputTokens: 10,
			});
			expect(beforeRequest).toHaveBeenCalledOnce();
			expect(afterResponse).toHaveBeenCalledOnce();

			const failed = await send();
			expect(failed.status).toBe(400);
			expect(await failed.json()).toEqual({
				error: { message: "Replaced", type: "invalid_request_error" },
			});
			expect(onError).toHaveBeenCalledOnce();
		});

		it.each([
			["embedding-model"],
			["image-model"],
			["video-model"],
			["video-model/start"],
			["video-model/status"],
			["speech-model"],
			["transcription-model"],
			["reranking-model"],
			["decision-model"],
			["batch/start"],
			["batch/status"],
			["batch/results"],
			["batch/cancel"],
		])("runs no hook on the listed path %s, whatever headers it sends", async (path) => {
			mockFetch.mockResolvedValueOnce(createMockHttpResponse({ ok: true }));
			const beforeRequest = vi.fn(({ request }) => request);
			const afterResponse = vi.fn(({ response }) => response);
			const proxy = createGatewayProxy({ beforeRequest, afterResponse });

			const response = await proxy(
				createMockRequest(`http://localhost/api/${path}`, {
					body: { prompt: "a cat" },
					headers: { "ai-language-model-id": "openai/gpt-4o" },
				}),
				createMockContext(path.split("/")),
			);

			expect(response.status).toBe(200);
			expect(await response.json()).toEqual({ ok: true });
			expect(beforeRequest).not.toHaveBeenCalled();
			expect(afterResponse).not.toHaveBeenCalled();
		});

		it.each([
			["language-model"],
			["chat"],
			["ai/language-model"],
			["language-model/"],
			["language%2Dmodel"],
			["Language-Model"],
			["language-model;x=1"],
		])("runs every hook on the unlisted path %s that sends ai-model-id alone", async (path) => {
			mockFetch.mockResolvedValueOnce(createMockHttpResponse(createMockGatewayResponse()));
			const beforeRequest = vi.fn(({ request }) => ({ ...request, maxOutputTokens: 10 }));
			const afterResponse = vi.fn(({ response }) => response);
			const proxy = createGatewayProxy({ beforeRequest, afterResponse });

			const response = await proxy(
				createMockRequest(`http://localhost/api/${path}`, {
					body: { prompt: [] },
					headers: { "ai-model-id": "openai/gpt-4o" },
				}),
				createMockContext([path]),
			);

			expect(response.status).toBe(200);
			expect(beforeRequest).toHaveBeenCalledOnce();
			expect(afterResponse).toHaveBeenCalledOnce();
		});

		it.each([
			["Embedding-Model"],
			["embedding-model/"],
			["image%2Dmodel"],
			["Batch/Status"],
			["batch/status/"],
			["batch;x=1/cancel"],
			["batch//results"],
			["%62atch/%73tatus"],
			["ai/batch/status"],
			["language-model/embedding-model"],
		])("runs every hook on %s, which is not exactly a listed path", async (path) => {
			mockFetch.mockResolvedValueOnce(createMockHttpResponse(createMockGatewayResponse()));
			const beforeRequest = vi.fn(({ request }) => request);
			const afterResponse = vi.fn(({ response }) => response);
			const proxy = createGatewayProxy({ beforeRequest, afterResponse });

			await proxy(
				createMockRequest(`http://localhost/api/${path}`, {
					body: { prompt: [] },
					headers: { "ai-model-id": "openai/text-embedding-3-small" },
				}),
				createMockContext([path]),
			);

			expect(mockFetch).toHaveBeenCalledOnce();
			expect(beforeRequest).toHaveBeenCalledOnce();
			expect(afterResponse).toHaveBeenCalledOnce();
		});

		it("matches the listed paths relative to a custom baseUrl", async () => {
			mockFetch.mockImplementation(async () => createMockHttpResponse(createMockGatewayResponse()));
			const afterResponse = vi.fn(({ response }) => response);
			const proxy = createGatewayProxy({ baseUrl: "https://gateway.example/v1/", afterResponse });
			const send = (path: string) =>
				proxy(
					createMockRequest(`http://localhost/api/${path}`, { body: { values: ["a"] } }),
					createMockContext(path.split("/")),
				);

			await send("embedding-model");
			expect(afterResponse).not.toHaveBeenCalled();

			await send("ai/embedding-model");
			expect(afterResponse).toHaveBeenCalledOnce();
		});

		it("runs no hook on a batch status or cancel call from @ai-sdk/gateway", async () => {
			mockFetch.mockImplementation(async () =>
				createMockHttpResponse({ status: "pending", requestCounts: { total: 2, pending: 2 } }),
			);
			const beforeRequest = vi.fn(({ request }) => ({ ...request, temperature: 0 }));
			// A usage logger written for language model responses, which batch status bodies are not.
			const afterResponse = vi.fn(({ response }: { response: GatewayResponse }) => {
				void response.usage?.inputTokens.total;
				return response;
			});
			const proxy = createGatewayProxy({ beforeRequest, afterResponse });
			const gateway = createGatewayProvider({
				baseURL: "http://localhost/api/ai",
				apiKey: "client-key",
				fetch: async (input, init) => {
					const request = new Request(input, init);
					const path = new URL(request.url).pathname.replace(/^\/api\/ai\/?/, "");
					return proxy(request, createMockContext(path.split("/")));
				},
			});

			const batch = gateway.experimental_batch();
			const status = await batch.doGetBatchStatus({ batchId: "batch_1" });
			expect(batch.doCancelBatch).toBeDefined();
			await batch.doCancelBatch?.({ batchId: "batch_1" });

			expect(status.status).toBe("pending");
			expect(mockFetch.mock.calls.map(([url]) => url)).toEqual([
				"https://ai-gateway.vercel.sh/v4/ai/batch/status",
				"https://ai-gateway.vercel.sh/v4/ai/batch/cancel",
			]);
			expect(JSON.parse(mockFetch.mock.calls[0][1].body)).toEqual({ batchId: "batch_1" });
			expect(beforeRequest).not.toHaveBeenCalled();
			expect(afterResponse).not.toHaveBeenCalled();
		});

		it("runs no onError on a failed batch status call", async () => {
			mockFetch.mockResolvedValueOnce(
				createMockHttpResponse(
					{ error: { message: "Batch not found", type: "not_found_error" } },
					{ status: 404 },
				),
			);
			const onError = vi.fn();
			const proxy = createGatewayProxy({ onError });

			const response = await proxy(
				createMockRequest("http://localhost/api/ai/batch/status", {
					body: { batchId: "batch_1" },
				}),
				createMockContext(["batch", "status"]),
			);

			expect(response.status).toBe(404);
			expect(await response.json()).toEqual({
				error: { message: "Batch not found", type: "not_found_error" },
			});
			expect(onError).not.toHaveBeenCalled();
		});

		it.each(["language-model?x/batch/status", "language-model#/batch/cancel"])(
			"runs every hook on a language model call whose path %s only looks like a batch read",
			async (path) => {
				mockFetch
					.mockResolvedValueOnce(createMockHttpResponse(createMockGatewayResponse()))
					.mockResolvedValueOnce(
						createMockHttpResponse(
							{ error: { message: "Bad input", type: "invalid_request_error" } },
							{ status: 400 },
						),
					);
				const beforeRequest = vi.fn(({ request }) => ({ ...request, maxOutputTokens: 10 }));
				const afterResponse = vi.fn(({ response }) => response);
				const onError = vi.fn(() => ({
					error: { message: "Replaced", type: "invalid_request_error" },
				}));
				const proxy = createGatewayProxy({ beforeRequest, afterResponse, onError });
				const send = () =>
					proxy(
						createMockRequest("http://localhost/api/ai/language-model", {
							body: { prompt: [] },
							headers: { "ai-language-model-id": "openai/gpt-4o" },
						}),
						createMockContext([path]),
					);

				expect((await send()).status).toBe(200);
				expect(new URL(mockFetch.mock.calls[0][0]).pathname).toBe("/v4/ai/language-model");
				expect(JSON.parse(mockFetch.mock.calls[0][1].body)).toEqual({
					prompt: [],
					maxOutputTokens: 10,
				});
				expect(beforeRequest).toHaveBeenCalledOnce();
				expect(afterResponse).toHaveBeenCalledOnce();

				expect((await send()).status).toBe(400);
				expect(onError).toHaveBeenCalledOnce();
			},
		);
	});

	describe("teamIdOrSlug option", () => {
		beforeEach(() => {
			process.env.AI_GATEWAY_API_KEY = "test-api-key";
		});

		it("sends the team on a request with a body", async () => {
			mockFetch.mockResolvedValueOnce(createMockHttpResponse(createMockGatewayResponse()));
			const proxy = createGatewayProxy({ teamIdOrSlug: "team_abc" });
			const request = createMockRequest("http://localhost/api/ai/language-model", {
				body: { prompt: [] },
			});

			await proxy(request, createMockContext(["language-model"]));

			const sent = new Headers(mockFetch.mock.calls[0][1].headers);
			expect(sent.get("x-vercel-ai-gateway-team")).toBe("team_abc");
		});

		it("sends the team on a bodyless GET", async () => {
			mockFetch.mockResolvedValueOnce(createMockHttpResponse({ models: [] }));
			const proxy = createGatewayProxy({ teamIdOrSlug: "my-team" });
			const request = createMockRequest("http://localhost/api/ai/config", { method: "GET" });

			await proxy.GET(request, createMockContext(["config"]));

			const sent = new Headers(mockFetch.mock.calls[0][1].headers);
			expect(sent.get("x-vercel-ai-gateway-team")).toBe("my-team");
		});

		it.each([
			["a request with a body", "POST"],
			["a bodyless GET", "GET"],
		])("wins over a headers entry in any casing on %s", async (_label, method) => {
			mockFetch.mockResolvedValueOnce(createMockHttpResponse(createMockGatewayResponse()));
			const proxy = createGatewayProxy({
				teamIdOrSlug: "team_abc",
				headers: { "X-Vercel-AI-Gateway-Team": "other-team" },
			});
			const request = createMockRequest("http://localhost/api/ai/language-model", {
				method,
				...(method === "POST" ? { body: { prompt: [] } } : {}),
			});

			await proxy(request, createMockContext(["language-model"]));

			const sent = new Headers(mockFetch.mock.calls[0][1].headers);
			expect(sent.get("x-vercel-ai-gateway-team")).toBe("team_abc");
		});

		it("keeps a headers entry when the option is unset", async () => {
			mockFetch.mockResolvedValueOnce(createMockHttpResponse(createMockGatewayResponse()));
			const proxy = createGatewayProxy({ headers: { "x-vercel-ai-gateway-team": "from-headers" } });
			const request = createMockRequest("http://localhost/api/ai/language-model", {
				body: { prompt: [] },
			});

			await proxy(request, createMockContext(["language-model"]));

			const sent = new Headers(mockFetch.mock.calls[0][1].headers);
			expect(sent.get("x-vercel-ai-gateway-team")).toBe("from-headers");
		});

		it("sends the proxy's team, not the team of a client built on @ai-sdk/gateway", async () => {
			mockFetch.mockResolvedValueOnce(createMockHttpResponse(createMockGatewayResponse()));
			const proxy = createGatewayProxy({ teamIdOrSlug: "team_proxy" });
			const gateway = createGatewayProvider({
				baseURL: "http://localhost/api/ai",
				apiKey: "client-key",
				teamIdOrSlug: "team_client",
				fetch: async (input, init) => {
					const request = new Request(input, init);
					const path = new URL(request.url).pathname.replace(/^\/api\/ai\/?/, "");
					return proxy(request, createMockContext(path.split("/")));
				},
			});

			await gateway("openai/gpt-5").doGenerate({ prompt: [] });

			const sent = new Headers(mockFetch.mock.calls[0][1].headers);
			expect(sent.get("x-vercel-ai-gateway-team")).toBe("team_proxy");
			expect(sent.get("authorization")).toBe("Bearer test-api-key");
		});

		it("sends no team when the option is unset", async () => {
			mockFetch.mockResolvedValueOnce(createMockHttpResponse(createMockGatewayResponse()));
			const proxy = createGatewayProxy();
			const request = createMockRequest("http://localhost/api/ai/language-model", {
				body: { prompt: [] },
			});

			await proxy(request, createMockContext(["language-model"]));

			const sent = new Headers(mockFetch.mock.calls[0][1].headers);
			expect(sent.has("x-vercel-ai-gateway-team")).toBe(false);
		});

		describe("as a function", () => {
			const failedMessage = "AI Gateway team not configured: the teamIdOrSlug option failed";

			async function sentTeam(
				teamIdOrSlug: CreateGatewayProxyOptions["teamIdOrSlug"],
				options: { method?: string; headers?: Record<string, string> } = {},
			): Promise<string | null> {
				mockFetch.mockResolvedValueOnce(createMockHttpResponse(createMockGatewayResponse()));
				const proxy = createGatewayProxy({ teamIdOrSlug, headers: options.headers });
				const method = options.method ?? "POST";
				const response = await proxy(
					createMockRequest("http://localhost/api/ai/language-model", {
						method,
						headers: { "x-tenant": "acme" },
						...(method === "POST" ? { body: { prompt: [] } } : {}),
					}),
					createMockContext(["language-model"]),
				);
				expect(response.status).toBe(200);
				return new Headers(mockFetch.mock.calls[0][1].headers).get("x-vercel-ai-gateway-team");
			}

			async function expectTeamFailure(
				teamIdOrSlug: CreateGatewayProxyOptions["teamIdOrSlug"],
			): Promise<void> {
				const proxy = createGatewayProxy({ teamIdOrSlug });
				const response = await proxy(
					createMockRequest("http://localhost/api/ai/language-model", { body: { prompt: [] } }),
					createMockContext(["language-model"]),
				);
				await expectGatewayError(response, 500, "proxy_error", "team_option_failed", failedMessage);
				expect(mockFetch).not.toHaveBeenCalled();
			}

			it.each([
				["a request with a body", "POST"],
				["a bodyless GET", "GET"],
			])("sends the team it returns for the incoming request on %s", async (_label, method) => {
				const teamIdOrSlug = vi.fn((request: Request) => `team_${request.headers.get("x-tenant")}`);

				expect(await sentTeam(teamIdOrSlug, { method })).toBe("team_acme");
				expect(teamIdOrSlug).toHaveBeenCalledTimes(1);
			});

			it("is called on every request", async () => {
				const teamIdOrSlug = vi.fn(() => "team_abc");

				await sentTeam(teamIdOrSlug);
				mockFetch.mockClear();
				await sentTeam(teamIdOrSlug);

				expect(teamIdOrSlug).toHaveBeenCalledTimes(2);
			});

			it("awaits an async function and wins over a headers entry", async () => {
				const team = await sentTeam(async () => "team_async", {
					headers: { "X-Vercel-AI-Gateway-Team": "other-team" },
				});

				expect(team).toBe("team_async");
			});

			it.each([
				["undefined", () => undefined],
				["null", () => null],
				["an empty string", async () => ""],
			])("sends no team when the function returns %s", async (_name, teamIdOrSlug) => {
				expect(await sentTeam(teamIdOrSlug)).toBeNull();
				expect(consoleError).not.toHaveBeenCalled();
			});

			it("answers 500 and logs only the message when the function throws", async () => {
				const error = Object.assign(new Error("tenant lookup failed"), { token: "leaked" });

				await expectTeamFailure(() => {
					throw error;
				});

				expect(consoleError).toHaveBeenCalledWith(
					"AI Gateway auth: the teamIdOrSlug option failed:",
					"tenant lookup failed",
				);
				expect(JSON.stringify(consoleError.mock.calls)).not.toContain("leaked");
			});

			it("answers 500 when the async function rejects", async () => {
				await expectTeamFailure(() => Promise.reject(new Error("timeout")));

				expect(consoleError).toHaveBeenCalledWith(
					"AI Gateway auth: the teamIdOrSlug option failed:",
					"timeout",
				);
			});

			it("answers 500 when the function returns something that is not a string", async () => {
				await expectTeamFailure((() => 42) as unknown as () => string);

				expect(consoleError).toHaveBeenCalledWith(
					"AI Gateway auth: the teamIdOrSlug option gave a value that is not a string",
				);
			});
		});
	});

	describe("headers option as a function", () => {
		const failedMessage = "AI Gateway headers not configured: the headers option failed";

		beforeEach(() => {
			process.env.AI_GATEWAY_API_KEY = "test-api-key";
		});

		async function sentHeaders(
			headers: CreateGatewayProxyOptions["headers"],
			method = "POST",
		): Promise<Headers> {
			mockFetch.mockResolvedValueOnce(createMockHttpResponse(createMockGatewayResponse()));
			const proxy = createGatewayProxy({ headers });
			const response = await proxy(
				createMockRequest("http://localhost/api/ai/language-model", {
					method,
					headers: { "x-tenant": "acme" },
					...(method === "POST" ? { body: { prompt: [] } } : {}),
				}),
				createMockContext(["language-model"]),
			);
			expect(response.status).toBe(200);
			return new Headers(mockFetch.mock.calls[0][1].headers);
		}

		async function expectHeadersFailure(
			headers: CreateGatewayProxyOptions["headers"],
		): Promise<void> {
			const proxy = createGatewayProxy({ headers });
			const response = await proxy(
				createMockRequest("http://localhost/api/ai/language-model", { body: { prompt: [] } }),
				createMockContext(["language-model"]),
			);
			await expectGatewayError(
				response,
				500,
				"proxy_error",
				"headers_option_failed",
				failedMessage,
			);
			expect(mockFetch).not.toHaveBeenCalled();
		}

		it.each([
			["a request with a body", "POST"],
			["a bodyless GET", "GET"],
		])("sends the headers it returns for the incoming request on %s", async (_label, method) => {
			const headers = vi.fn((request: Request) => ({
				"x-upstream-tenant": `tenant_${request.headers.get("x-tenant")}`,
			}));

			const sent = await sentHeaders(headers, method);

			expect(sent.get("x-upstream-tenant")).toBe("tenant_acme");
			expect(headers).toHaveBeenCalledTimes(1);
		});

		it("is called on every request", async () => {
			const headers = vi.fn(() => ({ "x-upstream-tenant": "acme" }));

			await sentHeaders(headers);
			mockFetch.mockClear();
			await sentHeaders(headers);

			expect(headers).toHaveBeenCalledTimes(2);
		});

		it("awaits an async function and keeps the proxy's own headers authoritative", async () => {
			const sent = await sentHeaders(async () => ({
				Authorization: "Bearer from-headers",
				"x-upstream-tenant": "acme",
			}));

			expect(sent.get("authorization")).toBe("Bearer test-api-key");
			expect(sent.get("x-upstream-tenant")).toBe("acme");
		});

		it.each([
			["undefined", () => undefined],
			["null", async () => null],
		])("sends no extra headers when the function returns %s", async (_name, headers) => {
			const sent = await sentHeaders(headers);

			expect(sent.get("authorization")).toBe("Bearer test-api-key");
			expect(sent.has("x-upstream-tenant")).toBe(false);
			expect(consoleError).not.toHaveBeenCalled();
		});

		it("answers 500 and logs only the message when the function throws", async () => {
			const error = Object.assign(new Error("tenant lookup failed"), { token: "leaked" });

			await expectHeadersFailure(() => {
				throw error;
			});

			expect(consoleError).toHaveBeenCalledWith(
				"AI Gateway proxy: the headers option failed:",
				"tenant lookup failed",
			);
			expect(JSON.stringify(consoleError.mock.calls)).not.toContain("leaked");
		});

		it("answers 500 when the async function rejects", async () => {
			await expectHeadersFailure(() => Promise.reject(new Error("timeout")));

			expect(consoleError).toHaveBeenCalledWith(
				"AI Gateway proxy: the headers option failed:",
				"timeout",
			);
		});

		it.each([
			["a string", "x-tenant: acme"],
			["an array", [["x-tenant", "acme"]]],
			["an object with a value that is not a string", { "x-tenant": 42 }],
		])("answers 500 when the function returns %s", async (_name, value) => {
			await expectHeadersFailure((() => value) as unknown as () => Record<string, string>);

			expect(consoleError).toHaveBeenCalledWith(
				"AI Gateway proxy: the headers option gave a value that is not an object of strings",
			);
		});
	});

	describe("fetch option", () => {
		beforeEach(() => {
			process.env.AI_GATEWAY_API_KEY = "test-api-key";
		});

		it("sends a request with a body through the given fetch instead of the global", async () => {
			const customFetch = vi.fn(async () => createMockHttpResponse(createMockGatewayResponse()));
			const proxy = createGatewayProxy({ fetch: customFetch });
			const controller = new AbortController();
			const request = createMockRequest("http://localhost/api/ai/language-model", {
				body: { prompt: [] },
				signal: controller.signal,
			});

			const response = await proxy(request, createMockContext(["language-model"]));

			expect(response.status).toBe(200);
			expect(mockFetch).not.toHaveBeenCalled();
			expect(customFetch).toHaveBeenCalledOnce();
			const [url, init] = customFetch.mock.calls[0] as unknown as [string, RequestInit];
			expect(url).toBe("https://ai-gateway.vercel.sh/v4/ai/language-model");
			expect(init.method).toBe("POST");
			expect(init.body).toBe(JSON.stringify({ prompt: [] }));
			expect(init.redirect).toBe("manual");
			expect(init.signal).toBe(request.signal);
			expect(new Headers(init.headers).get("authorization")).toBe("Bearer test-api-key");
		});

		it("sends a bodyless GET through the given fetch instead of the global", async () => {
			const customFetch = vi.fn(async () => createMockHttpResponse({ models: [] }));
			const proxy = createGatewayProxy({ fetch: customFetch });
			const request = createMockRequest("http://localhost/api/ai/config", { method: "GET" });

			const response = await proxy.GET(request, createMockContext(["config"]));

			expect(await response.json()).toEqual({ models: [] });
			expect(mockFetch).not.toHaveBeenCalled();
			const [url, init] = customFetch.mock.calls[0] as unknown as [string, RequestInit];
			expect(url).toBe("https://ai-gateway.vercel.sh/v4/ai/config");
			expect(init.redirect).toBe("manual");
			expect(new Headers(init.headers).get("authorization")).toBe("Bearer test-api-key");
		});

		it("refuses a redirect the given fetch returns", async () => {
			const customFetch = vi.fn(
				async () => new Response(null, { status: 302, headers: { location: "https://evil" } }),
			);
			const proxy = createGatewayProxy({ fetch: customFetch });
			const request = createMockRequest("http://localhost/api/ai/language-model", {
				body: { prompt: [] },
			});

			const response = await proxy(request, createMockContext(["language-model"]));

			await expectGatewayError(
				response,
				502,
				"proxy_error",
				"upstream_redirect",
				"Upstream redirected, the proxy does not follow redirects",
			);
		});

		it("answers 500 when the given fetch throws", async () => {
			const proxy = createGatewayProxy({
				fetch: async () => {
					throw new TypeError("fetch failed");
				},
			});
			const request = createMockRequest("http://localhost/api/ai/language-model", {
				body: { prompt: [] },
			});

			const response = await proxy(request, createMockContext(["language-model"]));

			await expectGatewayError(
				response,
				500,
				"proxy_error",
				"proxy_failed",
				"Error proxying request to AI Gateway",
			);
			expect(consoleError).toHaveBeenCalledWith(
				"AI Gateway proxy request failed:",
				expect.any(TypeError),
			);
		});
	});

	describe("raw hooks", () => {
		beforeEach(() => {
			process.env.AI_GATEWAY_API_KEY = "test-api-key";
		});

		function viaGateway(proxy: ReturnType<typeof createGatewayProxy>) {
			return createGatewayProvider({
				baseURL: "http://localhost/api/ai",
				apiKey: "client-key",
				fetch: async (input, init) => {
					const request = new Request(input, init);
					const path = new URL(request.url).pathname.replace(/^\/api\/ai\/?/, "");
					return proxy(request, createMockContext(path.split("/")));
				},
			});
		}

		it("runs both raw hooks on an embedding call from @ai-sdk/gateway", async () => {
			mockFetch.mockResolvedValueOnce(
				createMockHttpResponse({ embeddings: [[0.1, 0.2]], usage: { tokens: 2 } }),
			);
			const beforeRequest = vi.fn();
			const afterResponse = vi.fn();
			const beforeRawRequest = vi.fn(({ request }) => ({
				...(request as object),
				dimensions: 2,
			}));
			let metered: unknown;
			const afterRawResponse = vi.fn(async ({ response }: { response: Response }) => {
				metered = await response.clone().json();
				return undefined;
			});
			const proxy = createGatewayProxy({
				beforeRequest,
				afterResponse,
				beforeRawRequest,
				afterRawResponse,
			});

			const result = await viaGateway(proxy)
				.embeddingModel("openai/text-embedding-3-small")
				.doEmbed({ values: ["hello"] });

			expect(result.embeddings).toEqual([[0.1, 0.2]]);
			expect(beforeRawRequest).toHaveBeenCalledWith({
				kind: "embedding",
				path: "embedding-model",
				modelId: "openai/text-embedding-3-small",
				request: { values: ["hello"] },
				incomingRequest: expect.any(Request),
			});
			expect(JSON.parse(mockFetch.mock.calls[0][1].body)).toEqual({
				values: ["hello"],
				dimensions: 2,
			});
			expect(afterRawResponse).toHaveBeenCalledOnce();
			expect(afterRawResponse.mock.calls[0][0]).toMatchObject({
				kind: "embedding",
				path: "embedding-model",
				modelId: "openai/text-embedding-3-small",
				request: { values: ["hello"], dimensions: 2 },
			});
			expect(metered).toEqual({ embeddings: [[0.1, 0.2]], usage: { tokens: 2 } });
			expect(beforeRequest).not.toHaveBeenCalled();
			expect(afterResponse).not.toHaveBeenCalled();
		});

		it.each([
			["embedding-model", "embedding"],
			["image-model", "image"],
			["video-model", "video"],
			["video-model/start", "video"],
			["speech-model", "speech"],
			["transcription-model", "transcription"],
			["reranking-model", "reranking"],
			["decision-model", "decision"],
			["batch/start", "batch"],
		])("runs the raw hooks on %s as a %s call", async (path, kind) => {
			mockFetch.mockResolvedValueOnce(createMockHttpResponse({ ok: true }));
			const beforeRawRequest = vi.fn();
			const afterRawResponse = vi.fn();
			const proxy = createGatewayProxy({ beforeRawRequest, afterRawResponse });

			const request = createMockRequest(`http://localhost/api/${path}`, {
				body: { prompt: "a cat" },
			});

			const response = await proxy(request, createMockContext(path.split("/")));

			expect(await response.json()).toEqual({ ok: true });
			expect(JSON.parse(mockFetch.mock.calls[0][1].body)).toEqual({ prompt: "a cat" });
			expect(beforeRawRequest).toHaveBeenCalledWith({
				kind,
				path,
				modelId: undefined,
				request: { prompt: "a cat" },
				incomingRequest: request,
			});
			expect(afterRawResponse).toHaveBeenCalledOnce();
		});

		it.each([
			["language-model"],
			["chat"],
			["Embedding-Model"],
			["batch/status"],
			["batch/results"],
			["batch/cancel"],
			["video-model/status"],
		])("runs no raw hook on %s", async (path) => {
			mockFetch.mockResolvedValueOnce(createMockHttpResponse(createMockGatewayResponse()));
			const beforeRawRequest = vi.fn();
			const afterRawResponse = vi.fn();
			const proxy = createGatewayProxy({ beforeRawRequest, afterRawResponse });

			const response = await proxy(
				createMockRequest(`http://localhost/api/${path}`, { body: { prompt: [] } }),
				createMockContext(path.split("/")),
			);

			expect(response.status).toBe(200);
			expect(beforeRawRequest).not.toHaveBeenCalled();
			expect(afterRawResponse).not.toHaveBeenCalled();
		});

		it("sends a Response returned by afterRawResponse instead", async () => {
			mockFetch.mockResolvedValueOnce(createMockHttpResponse({ images: ["AAAA"] }));
			const proxy = createGatewayProxy({
				afterRawResponse: () => new Response("replaced", { status: 202 }),
			});

			const response = await proxy(
				createMockRequest("http://localhost/api/image-model", { body: { prompt: "a cat" } }),
				createMockContext(["image-model"]),
			);

			expect(response.status).toBe(202);
			expect(await response.text()).toBe("replaced");
		});

		function mockVideoStream(): { cancel: ReturnType<typeof vi.fn> } {
			const cancel = vi.fn();
			const body = new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(new TextEncoder().encode('data: {"type":"progress"}\n\n'));
				},
				cancel,
			});
			mockFetch.mockResolvedValueOnce(
				new Response(body, { headers: { "content-type": "text/event-stream" } }),
			);
			return { cancel };
		}

		function videoRequest(proxy: ReturnType<typeof createGatewayProxy>): Promise<Response> {
			return proxy(
				createMockRequest("http://localhost/api/video-model", { body: { prompt: "a cat" } }),
				createMockContext(["video-model"]),
			);
		}

		it("cancels the upstream body when afterRawResponse sends another Response", async () => {
			const upstream = mockVideoStream();
			const proxy = createGatewayProxy({
				afterRawResponse: () => new Response("replaced", { status: 202 }),
			});

			const response = await videoRequest(proxy);

			expect(await response.text()).toBe("replaced");
			expect(upstream.cancel).toHaveBeenCalledOnce();
		});

		it.each([
			[
				"throws",
				() => {
					throw new Error("denied");
				},
			],
			["returns an object that is not a Response", () => ({ videos: [] })],
		])("cancels the upstream body when afterRawResponse %s", async (_name, afterRawResponse) => {
			const upstream = mockVideoStream();
			// @ts-expect-error the second case breaks the hook's return type on purpose
			const proxy = createGatewayProxy({ afterRawResponse });

			await expectAnsweredCallFailure(await videoRequest(proxy));
			expect(upstream.cancel).toHaveBeenCalledOnce();
		});

		it("keeps the upstream body when the replacement Response is built on it", async () => {
			const upstream = mockVideoStream();
			const proxy = createGatewayProxy({
				afterRawResponse: ({ response }) =>
					new Response(response.body, { status: 201, headers: response.headers }),
			});

			const response = await videoRequest(proxy);
			const reader = response.body?.getReader();
			const { value } = (await reader?.read()) ?? {};

			expect(response.status).toBe(201);
			expect(new TextDecoder().decode(value)).toBe('data: {"type":"progress"}\n\n');
			expect(upstream.cancel).not.toHaveBeenCalled();
			await reader?.cancel();
		});

		it.each([
			[
				"pipes it",
				({ response }: { response: Response }) =>
					new Response(response.body?.pipeThrough(new TransformStream())),
			],
			["is its clone", ({ response }: { response: Response }) => response.clone()],
		])(
			"keeps the upstream body when the replacement Response %s",
			async (_name, afterRawResponse) => {
				const upstream = mockVideoStream();
				const proxy = createGatewayProxy({ afterRawResponse });

				const response = await videoRequest(proxy);
				const reader = response.body?.getReader();
				const { value } = (await reader?.read()) ?? {};

				expect(new TextDecoder().decode(value)).toBe('data: {"type":"progress"}\n\n');
				expect(upstream.cancel).not.toHaveBeenCalled();
				await reader?.cancel();
			},
		);

		it("gives afterRawResponse the error response and runs no onError", async () => {
			mockFetch.mockResolvedValueOnce(new Response("<html>bad gateway</html>", { status: 502 }));
			const onError = vi.fn();
			let seen: { status: number; body: unknown } | undefined;
			const proxy = createGatewayProxy({
				onError,
				afterRawResponse: async ({ response }) => {
					seen = { status: response.status, body: await response.clone().json() };
					return undefined;
				},
			});

			const response = await proxy(
				createMockRequest("http://localhost/api/image-model", { body: { prompt: "a cat" } }),
				createMockContext(["image-model"]),
			);

			const expected = {
				error: {
					message: "AI Gateway returned 502: <html>bad gateway</html>",
					type: "gateway_error",
				},
			};
			expect(response.status).toBe(502);
			expect(await response.json()).toEqual(expected);
			expect(seen).toEqual({ status: 502, body: expected });
			expect(onError).not.toHaveBeenCalled();
		});

		it("passes an event stream to afterRawResponse and still streams it to the client", async () => {
			const event = `data: ${JSON.stringify({ type: "result", videos: [] })}\n\n`;
			mockFetch.mockResolvedValueOnce(
				new Response(event, { headers: { "content-type": "text/event-stream" } }),
			);
			let seen: string | undefined;
			const proxy = createGatewayProxy({
				afterRawResponse: async ({ response }) => {
					seen = await response.clone().text();
					return undefined;
				},
			});

			const response = await proxy(
				createMockRequest("http://localhost/api/video-model", { body: { prompt: "a cat" } }),
				createMockContext(["video-model"]),
			);

			expect(response.headers.get("content-type")).toBe("text/event-stream");
			expect(await response.text()).toBe(event);
			expect(seen).toBe(event);
		});

		it("does not run afterRawResponse on a redirect", async () => {
			mockFetch.mockResolvedValueOnce(
				new Response(null, { status: 307, headers: { location: "https://elsewhere.example/" } }),
			);
			const afterRawResponse = vi.fn();
			const proxy = createGatewayProxy({ afterRawResponse });

			const response = await proxy(
				createMockRequest("http://localhost/api/embedding-model", { body: { values: ["a"] } }),
				createMockContext(["embedding-model"]),
			);

			expect(response.status).toBe(502);
			expect(afterRawResponse).not.toHaveBeenCalled();
		});

		const failingAfterRawResponses = [
			[
				"throws",
				() => {
					throw new Error("meter down");
				},
			],
			[
				"reads the body without returning a Response",
				async ({ response }: { response: Response }) => {
					await response.text();
					return undefined;
				},
			],
			["returns an object that is not a Response", () => ({ embeddings: [] })],
		] as const;

		it.each(failingAfterRawResponses)(
			"returns 424 when afterRawResponse %s after a successful call",
			async (_name, afterRawResponse) => {
				mockFetch.mockResolvedValueOnce(createMockHttpResponse({ embeddings: [[0.1]] }));
				// @ts-expect-error the last case breaks the hook's return type on purpose
				const proxy = createGatewayProxy({ afterRawResponse });

				const response = await proxy(
					createMockRequest("http://localhost/api/embedding-model", { body: { values: ["a"] } }),
					createMockContext(["embedding-model"]),
				);

				await expectAnsweredCallFailure(response);
			},
		);

		it.each(failingAfterRawResponses)(
			"returns 500 when afterRawResponse %s after a failed call",
			async (_name, afterRawResponse) => {
				mockFetch.mockResolvedValueOnce(
					createMockHttpResponse(
						{ error: { message: "busy", type: "rate_limit_exceeded" } },
						{ status: 429 },
					),
				);
				// @ts-expect-error the last case breaks the hook's return type on purpose
				const proxy = createGatewayProxy({ afterRawResponse });

				const response = await proxy(
					createMockRequest("http://localhost/api/embedding-model", { body: { values: ["a"] } }),
					createMockContext(["embedding-model"]),
				);

				await expectProxyFailure(response);
			},
		);

		describe("a failure after the gateway answered", () => {
			beforeEach(() => {
				vi.useFakeTimers({ toFake: ["setTimeout"] });
			});

			afterEach(() => {
				vi.useRealTimers();
			});

			it.each(failingAfterRawResponses)(
				"makes embed call the gateway once when afterRawResponse %s",
				async (_name, afterRawResponse) => {
					mockFetch.mockImplementation(async () =>
						createMockHttpResponse({ embeddings: [[0.1]], usage: { tokens: 1 } }),
					);
					// @ts-expect-error the last case breaks the hook's return type on purpose
					const proxy = createGatewayProxy({ afterRawResponse });

					const settled = embed({
						model: viaGateway(proxy).embeddingModel("openai/text-embedding-3-small"),
						value: "hello",
					}).then(
						() => undefined,
						(e: unknown) => e as GatewayInternalServerError,
					);
					// ai's default backoff would wait 2s, then 4s, between two retries.
					await vi.advanceTimersByTimeAsync(10_000);
					const error = await settled;

					expect(GatewayInternalServerError.isInstance(error)).toBe(true);
					expect(error?.statusCode).toBe(424);
					expect(error?.isRetryable).toBe(false);
					expect(mockFetch).toHaveBeenCalledOnce();
				},
			);
		});

		it.each([
			["undefined", undefined],
			["null", null],
		])("sends the parsed body when beforeRawRequest returns %s", async (_label, result) => {
			mockFetch.mockResolvedValueOnce(createMockHttpResponse({ embeddings: [[0.1]] }));
			const beforeRawRequest = vi.fn(() => result);
			const proxy = createGatewayProxy({ beforeRawRequest });

			const response = await proxy(
				createMockRequest("http://localhost/api/embedding-model", { body: { values: ["a"] } }),
				createMockContext(["embedding-model"]),
			);

			expect(response.status).toBe(200);
			expect(beforeRawRequest).toHaveBeenCalledOnce();
			expect(JSON.parse(mockFetch.mock.calls[0][1].body)).toEqual({ values: ["a"] });
		});

		it("sends a Response beforeRawRequest returns without calling the gateway", async () => {
			const afterRawResponse = vi.fn();
			const proxy = createGatewayProxy({
				beforeRawRequest: async () => new Response("refused", { status: 403 }),
				afterRawResponse,
			});

			const response = await proxy(
				createMockRequest("http://localhost/api/embedding-model", { body: { values: ["a"] } }),
				createMockContext(["embedding-model"]),
			);

			expect(response.status).toBe(403);
			expect(await response.text()).toBe("refused");
			expect(mockFetch).not.toHaveBeenCalled();
			expect(afterRawResponse).not.toHaveBeenCalled();
		});

		it("returns 500 without calling fetch when beforeRawRequest throws", async () => {
			const proxy = createGatewayProxy({
				beforeRawRequest: () => {
					throw new Error("denied");
				},
			});

			const response = await proxy(
				createMockRequest("http://localhost/api/embedding-model", { body: { values: ["a"] } }),
				createMockContext(["embedding-model"]),
			);

			await expectProxyFailure(response);
			expect(mockFetch).not.toHaveBeenCalled();
		});
	});

	describe("upstream response headers", () => {
		beforeEach(() => {
			process.env.AI_GATEWAY_API_KEY = "test-key";
		});

		const upstreamHeaders = {
			"x-vercel-id": "fra1::iad1::abc-123",
			"x-request-id": "req_123",
			"x-ratelimit-remaining-requests": "0",
			"x-internal-secret": "do-not-forward",
			"set-cookie": "session=1",
			"content-length": "9999",
			"content-encoding": "gzip",
		};

		function expectOnlyAllowlisted(response: Response) {
			expect(response.headers.get("x-vercel-id")).toBe("fra1::iad1::abc-123");
			expect(response.headers.get("x-request-id")).toBe("req_123");
			expect(response.headers.get("x-ratelimit-remaining-requests")).toBe("0");
			expect(response.headers.get("x-internal-secret")).toBeNull();
			expect(response.headers.get("set-cookie")).toBeNull();
			expect(response.headers.get("content-length")).toBeNull();
			expect(response.headers.get("content-encoding")).toBeNull();
		}

		function rateLimited(): Response {
			return new Response(
				JSON.stringify({ error: { message: "Rate limited", type: "rate_limit_exceeded" } }),
				{
					status: 429,
					headers: {
						"content-type": "application/json",
						"retry-after": "2",
						"retry-after-ms": "1500",
						...upstreamHeaders,
					},
				},
			);
		}

		it("forwards allowlisted headers on a JSON response", async () => {
			mockFetch.mockResolvedValueOnce(
				new Response(JSON.stringify(createMockGatewayResponse()), {
					status: 200,
					headers: { "content-type": "application/json", ...upstreamHeaders },
				}),
			);

			const proxy = createGatewayProxy();
			const request = createMockRequest("http://localhost/api/chat", { body: { prompt: [] } });
			const response = await proxy(request, createMockContext(["chat"]));

			expect(response.status).toBe(200);
			expect(response.headers.get("content-type")).toBe("application/json");
			expectOnlyAllowlisted(response);
		});

		it.each([
			["without afterResponse", undefined],
			["with afterResponse", ({ response }: { response: GatewayResponse }) => response],
		])("forwards allowlisted headers on a streamed response %s", async (_, afterResponse) => {
			mockFetch.mockResolvedValueOnce(
				new Response('data: {"type":"finish"}\n\n', {
					status: 200,
					headers: { "content-type": "text/event-stream", ...upstreamHeaders },
				}),
			);

			const proxy = createGatewayProxy({ afterResponse });
			const request = createMockRequest("http://localhost/api/chat", {
				body: { prompt: [] },
				headers: { "ai-language-model-streaming": "true" },
			});
			const response = await proxy(request, createMockContext(["chat"]));

			expect(response.headers.get("content-type")).toBe("text/event-stream");
			expectOnlyAllowlisted(response);
			await response.text();
		});

		it("forwards retry-after on a 429", async () => {
			mockFetch.mockResolvedValueOnce(rateLimited());

			const proxy = createGatewayProxy();
			const request = createMockRequest("http://localhost/api/chat", { body: { prompt: [] } });
			const response = await proxy(request, createMockContext(["chat"]));

			expect(response.status).toBe(429);
			expect(response.headers.get("retry-after")).toBe("2");
			expect(response.headers.get("retry-after-ms")).toBe("1500");
			expectOnlyAllowlisted(response);
		});

		it("forwards retry-after on a 429 when onError returns a replacement body", async () => {
			mockFetch.mockResolvedValueOnce(rateLimited());

			const proxy = createGatewayProxy({
				onError: () => ({ error: { message: "Slow down", type: "rate_limit_exceeded" } }),
			});
			const request = createMockRequest("http://localhost/api/chat", { body: { prompt: [] } });
			const response = await proxy(request, createMockContext(["chat"]));

			expect(response.status).toBe(429);
			expect(response.headers.get("retry-after")).toBe("2");
			expect(response.headers.get("retry-after-ms")).toBe("1500");
			expectOnlyAllowlisted(response);
			expect(await response.json()).toEqual({
				error: { message: "Slow down", type: "rate_limit_exceeded" },
			});
		});

		it("forwards retry-after and request ids on a bodyless GET", async () => {
			mockFetch.mockResolvedValueOnce(rateLimited());

			const proxy = createGatewayProxy();
			const request = createMockRequest("http://localhost/api/ai/config", { method: "GET" });
			const response = await proxy.GET(request, createMockContext(["config"]));

			expect(response.status).toBe(429);
			expect(response.headers.get("content-type")).toBe("application/json");
			expect(response.headers.get("retry-after")).toBe("2");
			expect(response.headers.get("retry-after-ms")).toBe("1500");
			expectOnlyAllowlisted(response);
		});

		it("passes a Response returned by onError through untouched", async () => {
			mockFetch.mockResolvedValueOnce(rateLimited());

			const proxy = createGatewayProxy({
				onError: () => new Response("custom", { status: 503, headers: { "x-custom": "1" } }),
			});
			const request = createMockRequest("http://localhost/api/chat", { body: { prompt: [] } });
			const response = await proxy(request, createMockContext(["chat"]));

			expect(response.status).toBe(503);
			expect(response.headers.get("x-custom")).toBe("1");
			expect(response.headers.has("retry-after")).toBe(false);
			expect(response.headers.has("x-vercel-id")).toBe(false);
		});

		it("lets a client built on @ai-sdk/gateway read retry-after through the proxy", async () => {
			mockFetch.mockResolvedValueOnce(rateLimited());

			const proxy = createGatewayProxy();
			const provider = createGatewayProvider({
				baseURL: "http://localhost/api",
				apiKey: "client-key",
				fetch: (input, init) =>
					proxy(new Request(input, init), createMockContext(["language-model"])),
			});

			const error = await provider("openai/gpt-5")
				.doGenerate({ prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }] })
				.then(
					() => undefined,
					(e: unknown) => e as { cause?: { responseHeaders?: Record<string, string> } },
				);

			expect(error?.cause?.responseHeaders?.["retry-after"]).toBe("2");
			expect(error?.cause?.responseHeaders?.["retry-after-ms"]).toBe("1500");
		});

		it("omits upstream headers the gateway does not send", async () => {
			mockFetch.mockResolvedValueOnce(createMockHttpResponse(createMockGatewayResponse()));

			const proxy = createGatewayProxy();
			const request = createMockRequest("http://localhost/api/chat", { body: { prompt: [] } });
			const response = await proxy(request, createMockContext(["chat"]));

			expect([...response.headers.keys()]).toEqual(["content-type"]);
		});
	});

	describe("streaming", () => {
		beforeEach(() => {
			process.env.AI_GATEWAY_API_KEY = "test-key";
		});

		it("passes through streaming response without parsing", async () => {
			const streamBody = 'data: {"type":"text"}\n\ndata: {"type":"finish"}\n\n';
			mockFetch.mockResolvedValueOnce(
				new Response(streamBody, {
					status: 200,
					headers: { "content-type": "text/event-stream" },
				}),
			);

			const proxy = createGatewayProxy();
			const request = createMockRequest("http://localhost/api/chat", {
				body: { prompt: [] },
				headers: { "ai-language-model-streaming": "true" },
			});

			const response = await proxy(request, createMockContext(["chat"]));

			expect(response.status).toBe(200);
			expect(response.headers.get("content-type")).toBe("text/event-stream");
			expect(await response.text()).toBe(streamBody);
		});

		it("returns a JSON 500 when a streamed response has no body", async () => {
			mockFetch.mockResolvedValueOnce(new Response(null, { status: 200 }));

			const proxy = createGatewayProxy();
			const request = createMockRequest("http://localhost/api/chat", {
				body: { prompt: [] },
				headers: { "ai-language-model-streaming": "true" },
			});

			const response = await proxy(request, createMockContext(["chat"]));

			await expectGatewayError(
				response,
				500,
				"proxy_error",
				"no_response_body",
				"No response body",
			);
		});

		it("passes an event stream through on a request not marked as streaming", async () => {
			const streamBody = 'data: {"type":"result","videos":[]}\n\n';
			mockFetch.mockResolvedValueOnce(
				new Response(streamBody, {
					status: 200,
					headers: { "content-type": "text/event-stream; charset=utf-8" },
				}),
			);
			const afterResponse = vi.fn();

			const proxy = createGatewayProxy({ afterResponse });
			const request = createMockRequest("http://localhost/api/ai/video-model", {
				body: { prompt: "a cat" },
				headers: { accept: "text/event-stream" },
			});

			const response = await proxy(request, createMockContext(["video-model"]));

			expect(response.status).toBe(200);
			expect(response.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
			expect(await response.text()).toBe(streamBody);
			expect(afterResponse).not.toHaveBeenCalled();
			expect(consoleError).not.toHaveBeenCalled();
		});

		it("returns the videos of a video model call from @ai-sdk/gateway", async () => {
			const video = { type: "base64", data: "AAAA", mediaType: "video/mp4" };
			mockFetch.mockResolvedValueOnce(
				new Response(`data: ${JSON.stringify({ type: "result", videos: [video] })}\n\n`, {
					status: 200,
					headers: { "content-type": "text/event-stream" },
				}),
			);
			const proxy = createGatewayProxy();
			const gateway = createGatewayProvider({
				baseURL: "http://localhost/api/ai",
				apiKey: "client-key",
				fetch: async (input, init) => {
					const request = new Request(input, init);
					const path = new URL(request.url).pathname.replace(/^\/api\/ai\/?/, "");
					return proxy(request, createMockContext(path.split("/")));
				},
			});

			const model = gateway.videoModel("google/veo-3.0-generate-001");
			if (!model.doGenerate) {
				throw new Error("the gateway video model has no doGenerate");
			}
			const result = await model.doGenerate({
				prompt: "a cat",
				n: 1,
				aspectRatio: undefined,
				resolution: undefined,
				duration: undefined,
				fps: undefined,
				seed: undefined,
				generateAudio: undefined,
				image: undefined,
				frameImages: undefined,
				inputReferences: undefined,
				providerOptions: {},
			});

			expect(result.videos).toEqual([video]);
			const [url, init] = mockFetch.mock.calls[0];
			expect(url).toBe("https://ai-gateway.vercel.sh/v4/ai/video-model");
			expect(new Headers(init.headers).get("accept")).toBe("text/event-stream");
		});

		it("passes a JSON Lines body through instead of parsing it as one JSON value", async () => {
			const linesBody =
				'{"type":"text","id":"a","status":"failed"}\n{"type":"text","id":"b","status":"failed"}\n';
			mockFetch.mockResolvedValueOnce(
				new Response(linesBody, {
					status: 200,
					headers: { "content-type": "application/x-ndjson" },
				}),
			);
			const afterResponse = vi.fn();

			const proxy = createGatewayProxy({ afterResponse });
			const request = createMockRequest("http://localhost/api/ai/batch/results", {
				body: { batchId: "batch_1" },
			});

			const response = await proxy(request, createMockContext(["batch", "results"]));

			expect(response.status).toBe(200);
			expect(response.headers.get("content-type")).toBe("application/x-ndjson");
			expect(await response.text()).toBe(linesBody);
			expect(afterResponse).not.toHaveBeenCalled();
			expect(consoleError).not.toHaveBeenCalled();
		});

		it("returns the results of a batch from @ai-sdk/gateway", async () => {
			const items = [
				{ type: "text", id: "a", status: "failed", error: { message: "bad" } },
				{ type: "text", id: "b", status: "cancelled" },
			];
			mockFetch.mockResolvedValueOnce(
				new Response(items.map((item) => `${JSON.stringify(item)}\n`).join(""), {
					status: 200,
					headers: { "content-type": "application/x-ndjson" },
				}),
			);
			const proxy = createGatewayProxy();
			const gateway = createGatewayProvider({
				baseURL: "http://localhost/api/ai",
				apiKey: "client-key",
				fetch: async (input, init) => {
					const request = new Request(input, init);
					const path = new URL(request.url).pathname.replace(/^\/api\/ai\/?/, "");
					return proxy(request, createMockContext(path.split("/")));
				},
			});

			const stream = await gateway.experimental_batch().doGetBatchResults({ batchId: "batch_1" });
			const results = await Array.fromAsync(stream);

			expect(results).toEqual(items);
			const [url] = mockFetch.mock.calls[0];
			expect(url).toBe("https://ai-gateway.vercel.sh/v4/ai/batch/results");
		});
	});

	describe("successful bodies no hook reads", () => {
		beforeEach(() => {
			process.env.AI_GATEWAY_API_KEY = "test-key";
		});

		it("streams a language model body through unread when there is no afterResponse", async () => {
			const upstreamBody = '{ "content": [], "usage": { "inputTokens": { "total": 1.0 } } }';
			const upstream = new Response(upstreamBody, {
				status: 200,
				headers: { "content-type": "application/json; charset=utf-8", "x-vercel-id": "iad1::abc" },
			});
			mockFetch.mockResolvedValueOnce(upstream);

			const proxy = createGatewayProxy();
			const request = createMockRequest("http://localhost/api/ai/language-model", {
				body: { prompt: [] },
			});

			const response = await proxy(request, createMockContext(["language-model"]));

			expect(upstream.bodyUsed).toBe(false);
			expect(response.status).toBe(200);
			expect(response.headers.get("content-type")).toBe("application/json; charset=utf-8");
			expect(response.headers.get("x-vercel-id")).toBe("iad1::abc");
			expect(await response.text()).toBe(upstreamBody);
		});

		it("forwards a body that is not JSON when there is no afterResponse", async () => {
			mockFetch.mockResolvedValueOnce(
				new Response("not json", { status: 200, headers: { "content-type": "text/plain" } }),
			);

			const proxy = createGatewayProxy();
			const request = createMockRequest("http://localhost/api/ai/language-model", {
				body: { prompt: [] },
			});

			const response = await proxy(request, createMockContext(["language-model"]));

			expect(response.status).toBe(200);
			expect(response.headers.get("content-type")).toBe("text/plain");
			expect(await response.text()).toBe("not json");
			expect(consoleError).not.toHaveBeenCalled();
		});

		it("streams an embedding body through unread although afterResponse is set", async () => {
			const upstreamBody = '{"embeddings":[[0.10,2e-7]],"usage":{"tokens":3}}';
			const upstream = new Response(upstreamBody, {
				status: 200,
				headers: { "content-type": "application/json" },
			});
			mockFetch.mockResolvedValueOnce(upstream);
			const afterResponse = vi.fn();

			const proxy = createGatewayProxy({ afterResponse });
			const request = createMockRequest("http://localhost/api/ai/embedding-model", {
				body: { values: ["a"] },
			});

			const response = await proxy(request, createMockContext(["embedding-model"]));

			expect(upstream.bodyUsed).toBe(false);
			expect(await response.text()).toBe(upstreamBody);
			expect(afterResponse).not.toHaveBeenCalled();
		});

		it("defaults the content-type to application/json when upstream sends none", async () => {
			const upstream = new Response('{"ok":true}', { status: 200 });
			upstream.headers.delete("content-type");
			mockFetch.mockResolvedValueOnce(upstream);

			const proxy = createGatewayProxy();
			const request = createMockRequest("http://localhost/api/ai/batch/status", {
				body: { batchId: "batch_1" },
			});

			const response = await proxy(request, createMockContext(["batch", "status"]));

			expect(response.headers.get("content-type")).toBe("application/json");
			expect(await response.json()).toEqual({ ok: true });
		});
	});

	describe("successful responses without a body", () => {
		beforeEach(() => {
			process.env.AI_GATEWAY_API_KEY = "test-key";
		});

		it.each([
			[204, false],
			[204, true],
			[205, false],
			[205, true],
		])("forwards a %i without a body or afterResponse, streaming %s", async (status, streaming) => {
			mockFetch.mockResolvedValueOnce(
				new Response(null, {
					status,
					headers: { "x-vercel-id": "iad1::abc", "set-cookie": "session=1" },
				}),
			);
			const afterResponse = vi.fn();
			const onError = vi.fn();

			const proxy = createGatewayProxy({ afterResponse, onError });
			const request = createMockRequest("http://localhost/api/ai/language-model", {
				body: { prompt: [] },
				headers: streaming ? { "ai-language-model-streaming": "true" } : {},
			});

			const response = await proxy(request, createMockContext(["language-model"]));

			expect(response.status).toBe(status);
			expect(response.body).toBeNull();
			expect(response.headers.get("content-type")).toBeNull();
			expect(response.headers.get("x-vercel-id")).toBe("iad1::abc");
			expect(response.headers.get("set-cookie")).toBeNull();
			expect(afterResponse).not.toHaveBeenCalled();
			expect(onError).not.toHaveBeenCalled();
			expect(consoleError).not.toHaveBeenCalled();
		});

		it("hands a 204 to afterRawResponse on a listed path", async () => {
			mockFetch.mockResolvedValueOnce(new Response(null, { status: 204 }));
			let seen: Response | undefined;
			const afterRawResponse = vi.fn(({ response }: { response: Response }) => {
				seen = response;
				return undefined;
			});

			const proxy = createGatewayProxy({ afterRawResponse });
			const request = createMockRequest("http://localhost/api/ai/batch/start", {
				body: { requests: [] },
			});

			const response = await proxy(request, createMockContext(["batch", "start"]));

			expect(response.status).toBe(204);
			expect(response.body).toBeNull();
			expect(afterRawResponse).toHaveBeenCalledOnce();
			expect(seen).toBe(response);
			expect(consoleError).not.toHaveBeenCalled();
		});
	});

	describe("maxBodyBytes", () => {
		const bigBody = { prompt: [{ role: "user", content: "x".repeat(100) }] };

		beforeEach(() => {
			process.env.AI_GATEWAY_API_KEY = "test-api-key";
		});

		async function expectTooLarge(response: Response, limit: number): Promise<void> {
			await expectGatewayError(
				response,
				413,
				"invalid_request_error",
				"body_too_large",
				`Request body too large: the limit is ${limit} bytes`,
			);
		}

		function streamedRequest(chunks: string[]): { request: Request; cancelled: () => boolean } {
			let cancelled = false;
			const encoder = new TextEncoder();
			const body = new ReadableStream<Uint8Array>({
				pull(controller) {
					const chunk = chunks.shift();
					if (chunk === undefined) {
						controller.close();
					} else {
						controller.enqueue(encoder.encode(chunk));
					}
				},
				cancel() {
					cancelled = true;
				},
			});
			const request = new Request("http://localhost/api/ai/language-model", {
				method: "POST",
				body,
				duplex: "half",
				headers: { "content-type": "application/json" },
			} as RequestInit);
			return { request, cancelled: () => cancelled };
		}

		it("refuses a content-length above the limit before reading the body or calling a hook", async () => {
			const beforeRequest = vi.fn();
			const proxy = createGatewayProxy({ maxBodyBytes: 50, beforeRequest });
			const request = createMockRequest("http://localhost/api/ai/language-model", {
				body: bigBody,
				headers: { "content-length": "500" },
			});
			const text = vi.spyOn(request, "text");

			await expectTooLarge(await proxy.POST(request, createMockContext(["language-model"])), 50);

			expect(text).not.toHaveBeenCalled();
			expect(beforeRequest).not.toHaveBeenCalled();
			expect(mockFetch).not.toHaveBeenCalled();
		});

		it("refuses a body without content-length once the streamed bytes pass the limit", async () => {
			const beforeRequest = vi.fn();
			const proxy = createGatewayProxy({ maxBodyBytes: 20, beforeRequest });
			const { request, cancelled } = streamedRequest(['{"a":"', "x".repeat(30), '"}']);

			await expectTooLarge(await proxy.POST(request, createMockContext(["language-model"])), 20);

			expect(cancelled()).toBe(true);
			expect(beforeRequest).not.toHaveBeenCalled();
			expect(mockFetch).not.toHaveBeenCalled();
		});

		it("accepts a body of exactly the limit", async () => {
			mockFetch.mockResolvedValueOnce(createMockHttpResponse(createMockGatewayResponse()));
			const payload = JSON.stringify(bigBody);
			const limit = new TextEncoder().encode(payload).byteLength;
			const proxy = createGatewayProxy({ maxBodyBytes: limit });
			const { request } = streamedRequest([payload]);

			const response = await proxy.POST(request, createMockContext(["language-model"]));

			expect(response.status).toBe(200);
		});

		it("applies a default of 10 MiB", async () => {
			const proxy = createGatewayProxy();
			const request = createMockRequest("http://localhost/api/ai/language-model", {
				body: bigBody,
				headers: { "content-length": String(10 * 1024 * 1024 + 1) },
			});

			await expectTooLarge(
				await proxy.POST(request, createMockContext(["language-model"])),
				10 * 1024 * 1024,
			);
		});

		it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
			"throws for maxBodyBytes %s",
			(value) => {
				expect(() => createGatewayProxy({ maxBodyBytes: value })).toThrow(
					"maxBodyBytes must be a positive integer",
				);
			},
		);
	});

	describe("bodyless requests", () => {
		const models = {
			models: [
				{
					id: "openai/gpt-5",
					name: "GPT-5",
					specification: { specificationVersion: "v4", provider: "openai", modelId: "gpt-5" },
					modelType: "language",
				},
			],
		};

		beforeEach(() => {
			process.env.AI_GATEWAY_API_KEY = "test-api-key";
		});

		it("forwards GET without a body and returns the upstream JSON", async () => {
			mockFetch.mockResolvedValueOnce(createMockHttpResponse(models));

			const proxy = createGatewayProxy({ headers: { "x-custom": "value" } });
			const request = createMockRequest("http://localhost/api/ai/config", { method: "GET" });

			const response = await proxy.GET(request, createMockContext(["config"]));

			expect(response.status).toBe(200);
			expect(await response.json()).toEqual(models);
			const [url, init] = mockFetch.mock.calls[0];
			expect(url).toBe("https://ai-gateway.vercel.sh/v4/ai/config");
			expect(init.method).toBe("GET");
			expect(init.body).toBeUndefined();
			expect(init.headers).toEqual({
				"x-custom": "value",
				authorization: "Bearer test-api-key",
				"ai-gateway-auth-method": "api-key",
				"ai-gateway-protocol-version": "0.0.1",
			});
		});

		it("does not call the hooks for GET", async () => {
			mockFetch.mockResolvedValueOnce(createMockHttpResponse(models));
			const beforeRequest = vi.fn();
			const afterResponse = vi.fn();
			const onError = vi.fn();

			const proxy = createGatewayProxy({ beforeRequest, afterResponse, onError });
			const request = createMockRequest("http://localhost/api/ai/config", { method: "GET" });

			const response = await proxy.GET(request, createMockContext(["config"]));

			expect(response.status).toBe(200);
			expect(beforeRequest).not.toHaveBeenCalled();
			expect(afterResponse).not.toHaveBeenCalled();
			expect(onError).not.toHaveBeenCalled();
		});

		it("keeps gateway headers authoritative over custom headers in any casing on GET", async () => {
			mockFetch.mockResolvedValueOnce(createMockHttpResponse(models));

			const proxy = createGatewayProxy({
				headers: {
					Authorization: "Bearer user-token",
					"AI-Gateway-Auth-Method": "oidc",
					"AI-Gateway-Protocol-Version": "9.9.9",
				},
			});
			const request = createMockRequest("http://localhost/api/ai/config", { method: "GET" });

			await proxy.GET(request, createMockContext(["config"]));

			const sent = new Headers(mockFetch.mock.calls[0][1].headers);
			expect(sent.get("authorization")).toBe("Bearer test-api-key");
			expect(sent.get("ai-gateway-auth-method")).toBe("api-key");
			expect(sent.get("ai-gateway-protocol-version")).toBe("0.0.1");
		});

		it("returns the upstream status and body when GET fails", async () => {
			const errorBody = { error: { message: "Rate limited", type: "rate_limit_exceeded" } };
			mockFetch.mockResolvedValueOnce(
				createMockHttpResponse(errorBody, { status: 429, statusText: "Too Many Requests" }),
			);
			const onError = vi.fn();

			const proxy = createGatewayProxy({ onError });
			const request = createMockRequest("http://localhost/api/ai/config", { method: "GET" });

			const response = await proxy.GET(request, createMockContext(["config"]));

			expect(response.status).toBe(429);
			expect(await response.json()).toEqual(errorBody);
			expect(onError).not.toHaveBeenCalled();
		});

		it("returns a JSON error body as received when it is not valid JSON", async () => {
			mockFetch.mockResolvedValueOnce(
				new Response("{not json", {
					status: 401,
					headers: { "content-type": "application/json; charset=utf-8" },
				}),
			);

			const proxy = createGatewayProxy();
			const request = createMockRequest("http://localhost/api/ai/config", { method: "GET" });

			const response = await proxy.GET(request, createMockContext(["config"]));

			expect(response.status).toBe(401);
			expect(response.headers.get("content-type")).toBe("application/json; charset=utf-8");
			expect(await response.text()).toBe("{not json");
		});

		it("streams a non-JSON error body through unread", async () => {
			const upstream = new Response("<html>Bad gateway</html>", {
				status: 502,
				headers: { "content-type": "text/html" },
			});
			mockFetch.mockResolvedValueOnce(upstream);

			const proxy = createGatewayProxy();
			const request = createMockRequest("http://localhost/api/ai/config", { method: "GET" });

			const response = await proxy.GET(request, createMockContext(["config"]));

			expect(upstream.bodyUsed).toBe(false);
			expect(response.status).toBe(502);
			expect(response.headers.get("content-type")).toBe("text/html");
			expect(await response.text()).toBe("<html>Bad gateway</html>");
		});

		it("retypes a gateway authentication_error on GET as proxy_error with its code and keeps its other fields and headers", async () => {
			mockFetch.mockResolvedValueOnce(
				new Response(
					JSON.stringify({
						error: {
							message: "Invalid API key",
							type: "authentication_error",
							code: "invalid_key",
						},
						generationId: "gen_1",
					}),
					{
						status: 401,
						statusText: "Unauthorized",
						headers: { "content-type": "application/json", "x-vercel-id": "req_1" },
					},
				),
			);
			const onError = vi.fn();

			const proxy = createGatewayProxy({ onError });
			const request = createMockRequest("http://localhost/api/ai/config", { method: "GET" });

			const response = await proxy.GET(request, createMockContext(["config"]));

			expect(response.status).toBe(401);
			expect(response.headers.get("x-vercel-id")).toBe("req_1");
			expect(await response.json()).toEqual({
				error: {
					message: "AI Gateway rejected the proxy's credential: Invalid API key",
					type: "proxy_error",
					code: "credential_rejected",
				},
				generationId: "gen_1",
			});
			expect(onError).not.toHaveBeenCalled();
		});

		it("forwards a DELETE without a body instead of rejecting it as invalid JSON", async () => {
			mockFetch.mockResolvedValueOnce(createMockHttpResponse({ ok: true }));
			const beforeRequest = vi.fn();

			const proxy = createGatewayProxy({ beforeRequest });
			const request = createMockRequest("http://localhost/api/ai/config", { method: "DELETE" });

			const response = await proxy.DELETE(request, createMockContext(["config"]));

			expect(response.status).toBe(200);
			expect(await response.json()).toEqual({ ok: true });
			const [url, init] = mockFetch.mock.calls[0];
			expect(url).toBe("https://ai-gateway.vercel.sh/v4/ai/config");
			expect(init.method).toBe("DELETE");
			expect(init.body).toBeUndefined();
			expect(beforeRequest).not.toHaveBeenCalled();
		});

		it("forwards a DELETE whose body is an empty stream, as Node adapters build it", async () => {
			mockFetch.mockResolvedValueOnce(createMockHttpResponse({ ok: true }));
			const beforeRequest = vi.fn();

			const proxy = createGatewayProxy({ beforeRequest });
			// The README's Express adapter passes `Readable.toWeb(req)` for every method but GET and HEAD.
			const request = new Request("http://localhost/api/ai/config", {
				method: "DELETE",
				body: new ReadableStream({ start: (controller) => controller.close() }),
				duplex: "half",
			} as RequestInit);
			expect(request.body).not.toBeNull();

			const response = await proxy.DELETE(request, createMockContext(["config"]));

			expect(response.status).toBe(200);
			expect(await response.json()).toEqual({ ok: true });
			const [url, init] = mockFetch.mock.calls[0];
			expect(url).toBe("https://ai-gateway.vercel.sh/v4/ai/config");
			expect(init.method).toBe("DELETE");
			expect(init.body).toBeUndefined();
			expect(beforeRequest).not.toHaveBeenCalled();
		});

		it("returns 500 when a GET fetch throws", async () => {
			mockFetch.mockRejectedValueOnce(new Error("Network error"));

			const proxy = createGatewayProxy();
			const request = createMockRequest("http://localhost/api/ai/config", { method: "GET" });

			const response = await proxy.GET(request, createMockContext(["config"]));

			await expectProxyFailure(response);
		});

		it("serves getAvailableModels from @ai-sdk/gateway through the proxy", async () => {
			mockFetch.mockResolvedValueOnce(createMockHttpResponse(models));
			const proxy = createGatewayProxy();
			const gateway = createGatewayProvider({
				baseURL: "http://localhost/api/ai",
				apiKey: "client-key",
				fetch: async (input, init) => {
					const request = new Request(input, init);
					const path = new URL(request.url).pathname.replace(/^\/api\/ai\/?/, "");
					return proxy(request, createMockContext(path.split("/")));
				},
			});

			const result = await gateway.getAvailableModels();

			expect(result.models.map((model) => model.id)).toEqual(["openai/gpt-5"]);
			const [url, init] = mockFetch.mock.calls[0];
			expect(url).toBe("https://ai-gateway.vercel.sh/v4/ai/config");
			expect(init.method).toBe("GET");
			expect(init.headers.authorization).toBe("Bearer test-api-key");
		});

		it("gives getAvailableModels the gateway's message naming the proxy's credential", async () => {
			mockFetch.mockResolvedValueOnce(
				createMockHttpResponse(
					{ error: { message: "Invalid API key", type: "authentication_error" } },
					{ status: 401, statusText: "Unauthorized" },
				),
			);
			const proxy = createGatewayProxy();
			const gateway = createGatewayProvider({
				baseURL: "http://localhost/api/ai",
				apiKey: "client-key",
				fetch: (input, init) => proxy(new Request(input, init), createMockContext(["config"])),
			});

			const error = await gateway.getAvailableModels().then(
				() => undefined,
				(e: unknown) => e as Error,
			);

			expect(error).toBeInstanceOf(GatewayInternalServerError);
			expect(error).toMatchObject({
				message: "AI Gateway rejected the proxy's credential: Invalid API key",
				statusCode: 401,
			});
		});
	});

	describe("error handling", () => {
		beforeEach(() => {
			process.env.AI_GATEWAY_API_KEY = "test-key";
		});

		it("returns 500 without calling fetch when a sync beforeRequest throws", async () => {
			const proxy = createGatewayProxy({
				beforeRequest: () => {
					throw new Error("hook failed");
				},
			});
			const request = createMockRequest("http://localhost/api/chat", {
				body: { prompt: [] },
			});

			const response = await proxy(request, createMockContext(["chat"]));

			await expectProxyFailure(response);
			expect(mockFetch).not.toHaveBeenCalled();
		});

		it("returns 500 without calling fetch when an async beforeRequest throws", async () => {
			const proxy = createGatewayProxy({
				beforeRequest: async () => {
					throw new Error("hook failed");
				},
			});
			const request = createMockRequest("http://localhost/api/chat", {
				body: { prompt: [] },
			});

			const response = await proxy(request, createMockContext(["chat"]));

			await expectProxyFailure(response);
			expect(mockFetch).not.toHaveBeenCalled();
		});

		it("returns 500 without calling fetch when extractPath throws", async () => {
			const proxy = createGatewayProxy({
				extractPath: () => {
					throw new Error("bad path");
				},
			});
			const request = createMockRequest("http://localhost/api/chat", {
				body: { prompt: [] },
			});

			const response = await proxy(request);

			await expectProxyFailure(response);
			expect(mockFetch).not.toHaveBeenCalled();
		});

		it("returns 500 on fetch error", async () => {
			mockFetch.mockRejectedValueOnce(new Error("Network error"));

			const proxy = createGatewayProxy();
			const request = createMockRequest("http://localhost/api/chat", {
				body: { prompt: [] },
			});

			const response = await proxy(request, createMockContext(["chat"]));

			await expectProxyFailure(response);
		});

		it("forwards the client signal and returns 499 when the client aborts", async () => {
			mockFetch.mockImplementationOnce(
				(_url: string, init: RequestInit) =>
					new Promise((_resolve, reject) => {
						init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
					}),
			);

			const controller = new AbortController();
			const proxy = createGatewayProxy();
			const request = createMockRequest("http://localhost/api/chat", {
				body: { prompt: [] },
				signal: controller.signal,
			});

			const pending = proxy(request, createMockContext(["chat"]));
			await vi.waitFor(() => expect(mockFetch).toHaveBeenCalled());
			controller.abort();
			const response = await pending;

			const init = mockFetch.mock.calls[0]?.[1] as RequestInit;
			expect(init.signal).toBe(request.signal);
			expect(response.status).toBe(499);
			expect(response.body).toBeNull();
			expect(consoleError).not.toHaveBeenCalled();
		});

		it("returns 424 when a successful response body for afterResponse is not JSON", async () => {
			mockFetch.mockResolvedValueOnce(new Response("not json", { status: 200 }));
			const afterResponse = vi.fn();

			const proxy = createGatewayProxy({ afterResponse });
			const request = createMockRequest("http://localhost/api/chat", {
				body: { prompt: [] },
			});

			const response = await proxy(request, createMockContext(["chat"]));

			await expectAnsweredCallFailure(response);
			expect(afterResponse).not.toHaveBeenCalled();
		});

		it.each([
			["null", "null"],
			["an array", "[]"],
			["a string", '"ok"'],
			["a number", "42"],
		])(
			"returns 424 without running afterResponse when a successful body is %s",
			async (_, body) => {
				mockFetch.mockResolvedValueOnce(
					new Response(body, { status: 200, headers: { "content-type": "application/json" } }),
				);
				const afterResponse = vi.fn();

				const proxy = createGatewayProxy({ afterResponse });
				const request = createMockRequest("http://localhost/api/chat", {
					body: { prompt: [] },
				});

				const response = await proxy(request, createMockContext(["chat"]));

				await expectAnsweredCallFailure(response);
				expect(afterResponse).not.toHaveBeenCalled();
				expect(consoleError.mock.calls[0]?.[1]).toHaveProperty(
					"message",
					"AI Gateway returned a successful body that is not a JSON object",
				);
			},
		);

		it("returns 424 when afterResponse throws", async () => {
			mockFetch.mockResolvedValueOnce(createMockHttpResponse(createMockGatewayResponse()));

			const proxy = createGatewayProxy({
				afterResponse: async () => {
					throw new Error("hook failed");
				},
			});
			const request = createMockRequest("http://localhost/api/chat", {
				body: { prompt: [] },
			});

			const response = await proxy(request, createMockContext(["chat"]));

			await expectAnsweredCallFailure(response);
		});

		it("returns 499 when the client aborts while afterResponse runs", async () => {
			mockFetch.mockResolvedValueOnce(createMockHttpResponse(createMockGatewayResponse()));

			const controller = new AbortController();
			const proxy = createGatewayProxy({
				afterResponse: async () => {
					controller.abort();
					throw new Error("aborted");
				},
			});
			const request = createMockRequest("http://localhost/api/chat", {
				body: { prompt: [] },
				signal: controller.signal,
			});

			const response = await proxy(request, createMockContext(["chat"]));

			expect(response.status).toBe(499);
			expect(consoleError).not.toHaveBeenCalled();
		});

		it("handles empty segments", async () => {
			mockFetch.mockResolvedValueOnce(createMockHttpResponse(createMockGatewayResponse()));

			const proxy = createGatewayProxy();
			const request = createMockRequest("http://localhost/api", {
				body: { prompt: [] },
			});

			await proxy(request, createMockContext([]));

			expect(mockFetch).toHaveBeenCalledWith(
				"https://ai-gateway.vercel.sh/v4/ai/",
				expect.any(Object),
			);
		});
	});
});
