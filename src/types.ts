import type {
	LanguageModelV4CallOptions,
	LanguageModelV4Content,
	LanguageModelV4FinishReason,
	LanguageModelV4Usage,
	SharedV4ProviderMetadata,
	SharedV4Warning,
} from "@ai-sdk/provider";
import type { FetchFunction } from "@ai-sdk/provider-utils";
import type { GatewayApiKey, GatewayTeamIdOrSlug } from "./auth";
import type { GatewayProxyLogger } from "./logger";

/**
 * The response body from the AI Gateway for non-streaming requests.
 * For streaming requests, this is aggregated from the stream events.
 */
export type GatewayResponse = {
	content: LanguageModelV4Content[];
	finishReason: LanguageModelV4FinishReason;
	/** `undefined` when a stream ended without a `finish` event, so the usage is unknown. */
	usage: LanguageModelV4Usage | undefined;
	warnings: SharedV4Warning[];
	providerMetadata?: SharedV4ProviderMetadata;
	/**
	 * The provider's response id, model and start time, from a stream's `response-metadata` parts.
	 * `timestamp` is the string sent over the wire, not a `Date`. Neither the proxy nor the client reads it from a result.
	 */
	response?: GatewayResponseMetadata;
};

/**
 * What a stream's `response-metadata` parts say about the response, the latest value of each field winning.
 */
export type GatewayResponseMetadata = {
	id?: string;
	modelId?: string;
	timestamp?: string;
};

/**
 * Why a stream had no `finish` event; the cancel reason is in `cancelReason`.
 */
export type IncompleteStream =
	| { reason: "ended" }
	| { reason: "error"; error: unknown }
	| { reason: "cancelled"; cancelReason?: unknown };

/**
 * Error response from the AI Gateway.
 */
export type GatewayError = {
	error: {
		message: string;
		type: string;
		param?: unknown;
		code?: string | number | null;
	};
	/** The gateway's id for the failed generation, which `@ai-sdk/gateway` appends to the error message. */
	generationId?: string | null;
};

/**
 * The `error.code` of an error body the proxy generates itself; the README's "Responses the proxy
 * generates" table says when each is sent. The `message` may change between releases, the code does not.
 */
export type ProxyErrorCode =
	| "auth_not_configured"
	| "api_key_missing"
	| "team_option_failed"
	| "headers_option_failed"
	| "credential_rejected"
	| "invalid_path"
	| "invalid_json_body"
	| "invalid_request_body"
	| "body_too_large"
	| "proxy_failed"
	| "before_request_invalid"
	| "after_response_failed"
	| "after_response_invalid"
	| "no_response_body"
	| "upstream_redirect";

/**
 * The kind of a call that is not a language model call, named after the `@ai-sdk/gateway` model it comes from.
 */
export type ModelCallKind =
	"embedding" | "image" | "video" | "speech" | "transcription" | "reranking" | "decision" | "batch";

/**
 * What `beforeRawRequest` receives.
 */
export type RawRequestContext = {
	kind: ModelCallKind;
	/** The upstream path relative to `baseUrl`, such as `embedding-model` or `batch/start`. */
	path: string;
	/** The `ai-model-id` header the client sent, which names the model; a batch names it per request too. */
	modelId: string | undefined;
	/** The parsed JSON body, unchecked. */
	request: unknown;
	/** The `Request` the handler was called with, for its headers, URL and `signal`; its body has already been read. */
	incomingRequest: Request;
};

/**
 * What `afterRawResponse` receives.
 */
export type RawResponseContext = RawRequestContext & {
	/**
	 * The response the proxy would send: the upstream status, `content-type` and allowlisted
	 * headers, with the upstream body on success and a `GatewayError` JSON body on failure.
	 * Its body can be read once, so read `response.clone()` to leave it for the client.
	 */
	response: Response;
};

/**
 * Extra upstream headers, or a function of the incoming request that returns them.
 */
export type GatewayHeaders =
	| Record<string, string>
	| ((
			request: Request,
	  ) =>
			| Record<string, string>
			| null
			| undefined
			| Promise<Record<string, string> | null | undefined>);

/**
 * Options for creating a gateway proxy.
 */
export type CreateGatewayProxyOptions = {
	/**
	 * The gateway API key, or a function of the incoming request that returns it, resolved on every request.
	 * When set, it replaces `AI_GATEWAY_API_KEY` and Vercel OIDC: an empty result or a throw answers
	 * 500 `proxy_error` without calling the gateway. Read the request's headers or URL, not its body.
	 * @default the `AI_GATEWAY_API_KEY` environment variable, then Vercel OIDC
	 */
	apiKey?: GatewayApiKey;
	/**
	 * Base URL for the AI Gateway. A trailing slash is accepted.
	 * Request paths are resolved under it and cannot leave it; one that would returns 400 Invalid path.
	 * @default "https://ai-gateway.vercel.sh/v4/ai"
	 */
	baseUrl?: string;
	/**
	 * The largest request body, in bytes, the proxy reads before answering 413 `body_too_large`.
	 * A `content-length` above it is refused before the body is read; a body without one is counted as it streams.
	 * A positive integer. The default, 10 MiB, covers a language model call with inline image parts.
	 * @default 10485760
	 */
	maxBodyBytes?: number;
	/**
	 * Additional headers to send with requests.
	 * The proxy sets `authorization`, `ai-gateway-auth-method` and `ai-gateway-protocol-version` after these, so they win.
	 * On requests with a body it also sets `content-type`, drops entries naming the model call
	 * (`ai-language-model-*`, `ai-model-id`, `ai-*-model-specification-version`) in favour of the
	 * incoming request's, and lets the incoming `ai-o11y-*`, `idempotency-key` and `accept` override these.
	 * A function of the incoming request is resolved on every request, so the headers can follow the
	 * caller: a `null` or `undefined` result sends none, and a throw or a result that is not an object
	 * of strings answers 500 `proxy_error` without calling the gateway.
	 */
	headers?: GatewayHeaders;
	/**
	 * Vercel team ID or slug sent as `x-vercel-ai-gateway-team` on every upstream request, for a
	 * credential that can access several teams, such as a Vercel access token. It wins over `headers`.
	 * A function of the incoming request is resolved on every request, so the team can follow the
	 * caller: an empty, `null` or `undefined` result sends no team, and a throw or a non-string
	 * result answers 500 `proxy_error` without calling the gateway.
	 */
	teamIdOrSlug?: GatewayTeamIdOrSlug;
	/**
	 * The `fetch` used for upstream requests, such as an instrumented one or one with an outbound
	 * proxy dispatcher. It gets `redirect: "manual"` and the client's `signal`, and should honour both.
	 * @default the global `fetch`
	 */
	fetch?: FetchFunction;
	/**
	 * The name of the catch-all parameter in the route.
	 * @default "segments"
	 * @example
	 * // For Next.js route `app/api/ai/[...path]/route.ts`
	 * createGatewayProxy({ segmentsParam: "path" })
	 */
	segmentsParam?: string;
	/**
	 * Custom function to extract the path from the request.
	 * Use this for frameworks without catch-all route support (e.g., Hono, Express).
	 *
	 * When provided, `segmentsParam` is ignored.
	 *
	 * Return a path relative to `baseUrl`, without a leading `/`.
	 * A path that starts with `/`, contains `://`, or has a segment that fails to decode or decodes
	 * to `.` or `..` or contains `/`, `\` or a NUL byte returns 400 Invalid path.
	 *
	 * @example
	 * // Hono with a base path
	 * createGatewayProxy({
	 *   extractPath: (request) => {
	 *     const url = new URL(request.url);
	 *     return url.pathname.replace(/^\/api\/ai\//, "");
	 *   }
	 * })
	 */
	extractPath?: (request: Request) => string | Promise<string>;
	/**
	 * Called before the request is sent to the gateway.
	 * Allows modification of the request body. Returning `undefined` or `null` sends the
	 * parsed body unchanged and logs an error. Any other result that is not an object, such as
	 * a string or an array, is not sent: the client gets a 500 and the gateway is not called.
	 *
	 * A returned `Response` is sent to the client as is, without calling the gateway or running
	 * `afterResponse` or `onError`, so the hook can refuse a call with a status the client does
	 * not retry, such as a 402 or 403, where throwing would answer a retryable 500.
	 *
	 * Not called for GET, HEAD or other requests without a body, which are forwarded as is.
	 * A body that is JSON but not an object gets a 400 before this or any other language model
	 * hook runs.
	 *
	 * Not called when the path relative to `baseUrl` is exactly one of the paths `@ai-sdk/gateway`
	 * uses for other calls: `embedding-model`, `image-model`, `video-model`, `video-model/start`,
	 * `video-model/status`, `speech-model`, `transcription-model`, `reranking-model`,
	 * `decision-model`, `batch/start`, `batch/status`, `batch/results` and `batch/cancel`.
	 * Every other path runs it, whatever headers the request sends.
	 */
	beforeRequest?: (context: {
		request: LanguageModelV4CallOptions;
		/** The `ai-language-model-id` header the client sent, which names the model; the body does not. */
		modelId?: string;
		/** The `Request` the handler was called with, for its headers, URL and `signal`; its body has already been read. */
		incomingRequest: Request;
	}) => LanguageModelV4CallOptions | Response | Promise<LanguageModelV4CallOptions | Response>;
	/**
	 * Called after a successful response is received from the gateway.
	 * Allows modification of the response body.
	 *
	 * For non-streaming responses, the returned object replaces the JSON body sent to the client.
	 * A result with a missing or wrong-typed field is not sent: the client gets a 424 `proxy_error`
	 * naming the field, a status AI SDK clients do not retry since the gateway has already billed
	 * the call, and on a stream the original finish event is forwarded. `null` stands for an absent
	 * field, and `warnings` may be left out. An absent `usage` keeps the gateway's, on both paths.
	 *
	 * For streaming responses, this is called when the stream completes with
	 * the aggregated response. The content has already been streamed, but you
	 * can modify the finish event metadata (usage, finishReason, providerMetadata).
	 * If the hook throws while handling a stream, the error is logged and the
	 * original finish event is forwarded unchanged. It runs once per stream: a
	 * later finish event gets the same rewrite, or none if the hook failed.
	 *
	 * A stream that ends, fails or is cancelled before its finish event calls the hook once
	 * with the content received so far, `incomplete` set, `response.usage` undefined and
	 * `response.finishReason` `error` when the read failed or the stream sent an `error` part,
	 * `other` otherwise. Nothing can be rewritten then, so the
	 * returned value is ignored and a throw is logged.
	 *
	 * Not called for an event stream or JSON Lines body answering a request not marked
	 * `ai-language-model-streaming: true`, such as a video model call or batch results, which is
	 * forwarded as is.
	 *
	 * Not called for a 204 or 205 response, which is forwarded without a body.
	 *
	 * Not called for GET, HEAD or other requests without a body, which are forwarded as is.
	 *
	 * Not called when the path relative to `baseUrl` is exactly one of the paths `@ai-sdk/gateway`
	 * uses for other calls: `embedding-model`, `image-model`, `video-model`, `video-model/start`,
	 * `video-model/status`, `speech-model`, `transcription-model`, `reranking-model`,
	 * `decision-model`, `batch/start`, `batch/status`, `batch/results` and `batch/cancel`.
	 * Every other path runs it, whatever headers the request sends.
	 */
	afterResponse?: (context: {
		request: LanguageModelV4CallOptions;
		/** The `ai-language-model-id` header the client sent, which names the model; the body does not. */
		modelId?: string;
		/** The `Request` the handler was called with; its body has already been read. Unset when you call `createStreamTransformer` yourself. */
		incomingRequest?: Request;
		response: GatewayResponse;
		/** Set only for a stream that did not deliver its `finish` event. */
		incomplete?: IncompleteStream;
	}) => GatewayResponse | Promise<GatewayResponse>;
	/**
	 * Called when the gateway returns an error response.
	 * Allows custom error handling or modification.
	 *
	 * A returned error body is sent as JSON with the upstream status.
	 * A returned `Response` is sent as is.
	 * Returning `undefined`, `null` or a body without a string `error.message` (or with a
	 * non-string `error.type`, an `error.code` that is neither a string nor a number, or a
	 * non-string `generationId`) logs an error and sends the upstream error body instead, and so
	 * does a hook that throws.
	 *
	 * An `authentication_error` arrives retyped as `proxy_error` with code `credential_rejected`, its
	 * message prefixed with `AI Gateway rejected the proxy's credential: `, since only the proxy's
	 * credential reaches the gateway.
	 *
	 * Not called for GET, HEAD or other requests without a body, which are forwarded as is.
	 *
	 * Not called when the path relative to `baseUrl` is exactly one of the paths `@ai-sdk/gateway`
	 * uses for other calls: `embedding-model`, `image-model`, `video-model`, `video-model/start`,
	 * `video-model/status`, `speech-model`, `transcription-model`, `reranking-model`,
	 * `decision-model`, `batch/start`, `batch/status`, `batch/results` and `batch/cancel`.
	 * Every other path runs it, whatever headers the request sends.
	 */
	onError?: (context: {
		request: LanguageModelV4CallOptions;
		/** The `ai-language-model-id` header the client sent, which names the model; the body does not. */
		modelId?: string;
		/** The `Request` the handler was called with; its body has already been read. */
		incomingRequest?: Request;
		error: GatewayError;
		status: number;
	}) => GatewayError | Response | Promise<GatewayError | Response>;
	/**
	 * Called before a call that is not a language model call is sent to the gateway: a request
	 * with a body whose path relative to `baseUrl` is exactly `embedding-model`, `image-model`,
	 * `video-model`, `video-model/start`, `speech-model`, `transcription-model`,
	 * `reranking-model`, `decision-model` or `batch/start`. Job reads (`video-model/status` and
	 * `batch/status`, `batch/results`, `batch/cancel`) run no hook.
	 *
	 * A returned value replaces the body sent upstream; `undefined` or `null` sends the body as is.
	 * A returned `Response` is sent to the client as is, without calling the gateway or running
	 * `afterRawResponse`.
	 */
	beforeRawRequest?: (context: RawRequestContext) => unknown;
	/**
	 * Called with the response to a call `beforeRawRequest` would run for, on success and on an
	 * upstream error status, but not on a redirect, which is answered with a 502, nor when the
	 * upstream request fails.
	 *
	 * A returned `Response` is sent instead. Returning nothing sends `response`, which must then
	 * be unread; a hook that read it without returning a `Response`, or returned anything else,
	 * fails as a throw does. A failure after a successful call is a 424 `proxy_error`, a status
	 * AI SDK clients do not retry since the gateway has already billed the call; after an upstream
	 * error status it is a 500. When the hook returns another `Response`, throws or returns
	 * anything else, an unread `response.body` is cancelled unless the returned `Response` is
	 * built on it.
	 */
	afterRawResponse?: (
		context: RawResponseContext,
	) => Response | undefined | Promise<Response | undefined>;
	/**
	 * Receives every diagnostic the proxy writes: hook failures, invalid hook results, failed
	 * options and authentication, and unfinished streams. `detail` is the error or value behind a
	 * message, passed only when there is one. Without `warn`, warnings go to `error`.
	 * @default `console.error`, and `console.warn` for warnings
	 */
	logger?: GatewayProxyLogger;
};

/**
 * Route handler function signature for the gateway proxy.
 * Compatible with Next.js App Router and other frameworks.
 * Takes a Fetch API `Request`, not a Node or Express request object.
 */
export type CreateGatewayProxyFn = (
	request: Request,
	context?: { params: Promise<Record<string, string | string[] | undefined>> },
) => Promise<Response>;

/**
 * Result of createGatewayProxy - a handler function with HTTP method exports.
 */
export type CreateGatewayProxyResult = CreateGatewayProxyFn & {
	GET: CreateGatewayProxyFn;
	POST: CreateGatewayProxyFn;
	PUT: CreateGatewayProxyFn;
	DELETE: CreateGatewayProxyFn;
	PATCH: CreateGatewayProxyFn;
};
