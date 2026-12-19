import { TEXT_REQUEST_CONVERSION_ADAPTERS } from '@octafuse/core/adapters/registry';
import { resolveUpstreamEndpoint } from '@octafuse/core/provider-endpoints';
import {
	convertTextHttpResponse,
	convertTextRequest,
	convertResponsesRequest,
	object,
	TextProtocolError,
	textErrorPayload,
	type JsonObject,
	type TextProtocol,
} from '@octafuse/core/text-protocol';
import type { ProxyDispatchResult } from '../failover-dispatch';
import type { RouteResult } from '../model-router';
import type { RequestTimingAttempt, RequestTimingCollector } from '../request-timing';
import { EMPTY_USAGE } from '../proxy';
import { buildRouteRequestBody } from '../route-default-params';
import { finalizeRequestLogJson } from '../request-log-shared';
import {
	summarizeAnthropicToolsForLog,
	summarizeGeminiToolsForLog,
	summarizeOpenAiToolsForLog,
} from '../request-log-tools-summary';
import { dispatchOpenAiRoute, type OpenAiDispatchOptions } from './openai-driver';
import { dispatchAnthropicRoute } from './anthropic-driver';
import { dispatchGeminiRoute } from './gemini-driver';
import { withoutOptionalResponsesWebSearch } from './openai-responses-compat';

type TextClientProtocol = TextProtocol | 'responses';

function convertRequest(route: RouteResult, from: TextClientProtocol, to: TextProtocol, body: JsonObject, stream: boolean): JsonObject {
	const wire = from === 'responses' ? convertResponsesRequest(to, body, stream) : convertTextRequest(from, to, body, stream);
	if (to !== 'anthropic') return wire;
	// AnyRouter's Gemini Messages bridge rejects Anthropic's parallel tool control.
	const toolChoice = object(wire.tool_choice);
	if (toolChoice.disable_parallel_tool_use != null && /^gemini-.*-cc-format$/.test(route.providerModelName)) {
		const endpoint = resolveUpstreamEndpoint('anthropic', 'messages', route.providerEndpoints, { providerId: route.providerId });
		if (new URL(endpoint).hostname === 'anyrouter.top') delete toolChoice.disable_parallel_tool_use;
	}
	if (buildRouteRequestBody(route, wire).max_tokens == null) wire.max_tokens = 4096;
	return wire;
}

export async function dispatchTextConversion(
	route: RouteResult,
	from: TextClientProtocol,
	body: JsonObject,
	stream: boolean,
	requestSignal?: AbortSignal,
	timing?: RequestTimingCollector | null,
	attempt?: RequestTimingAttempt,
	options?: OpenAiDispatchOptions
): Promise<ProxyDispatchResult> {
	const descriptor = TEXT_REQUEST_CONVERSION_ADAPTERS.find((adapter) => adapter.id === route.adapter);
	const clientProtocol = from === 'responses' ? 'openai' : from;
	if (
		!descriptor ||
		descriptor.request.protocol !== clientProtocol ||
		(descriptor.request.operation === 'responses') !== (from === 'responses') ||
		descriptor.upstream.protocol !== route.upstreamProtocol
	) {
		throw new Error(`Invalid text conversion adapter: ${route.adapter}`);
	}
	const to = descriptor.upstream.protocol;
	const fallback = from === 'responses' ? withoutOptionalResponsesWebSearch(body) : null;
	let wire: JsonObject;
	try {
		wire = convertRequest(route, from, to, fallback?.body ?? body, stream);
	} catch (error) {
		if (!(error instanceof TextProtocolError)) throw error;
		return {
			response: new Response(JSON.stringify(textErrorPayload(clientProtocol, error.message, 400)), {
				status: 400,
				headers: { 'Content-Type': 'application/json' },
			}),
			usagePromise: Promise.resolve({ ...EMPTY_USAGE }),
			upstreamRequestId: null,
			meta: { textConversionClientError: true },
		};
	}
	const result =
		to === 'openai'
			? await dispatchOpenAiRoute(route, wire, requestSignal, timing, attempt, options)
			: to === 'anthropic'
			? await dispatchAnthropicRoute(route, wire, requestSignal, timing, attempt, options)
			: await dispatchGeminiRoute(
					route,
					wire,
					stream ? 'streamGenerateContent' : 'generateContent',
					'',
					requestSignal,
					timing,
					attempt,
					options
			  );
	const converted = await convertTextHttpResponse(result.response, to, clientProtocol, {
		model: typeof body.model === 'string' ? body.model : route.providerModelName,
		responsesRequest: from === 'responses' ? body : undefined,
		includeUsage:
			(body.stream_options as { include_usage?: unknown } | undefined)?.include_usage === true,
	});
	if (fallback) {
		converted.response.headers.set('X-Octafuse-Disabled-Tools', fallback.disabledTools.join(','));
		converted.response.headers.append('Warning', '299 Octafuse "Upstream does not support built-in web search; optional tool disabled"');
	}
	return {
		...result,
		response: converted.response,
		usagePromise: Promise.all([result.usagePromise, converted.completion]).then(([usage, error]) =>
			error ? { ...usage, stream_error: error } : usage
		),
	};
}

/** Native upstream parameters, with conversation content and tool definitions redacted. */
export function textConversionUpstreamBodyForLog(
	route: RouteResult,
	from: TextClientProtocol,
	body: JsonObject,
	stream: boolean
): string | null {
	const descriptor = TEXT_REQUEST_CONVERSION_ADAPTERS.find((adapter) => adapter.id === route.adapter);
	if (!descriptor) return null;
	try {
		const to = descriptor.upstream.protocol;
		const fallback = from === 'responses' ? withoutOptionalResponsesWebSearch(body) : null;
		const converted = convertRequest(route, from, to, fallback?.body ?? body, stream);
		const wire = buildRouteRequestBody(route, converted);
		const redacted: JsonObject = {
			...wire,
			model: route.providerModelName,
			_adapter: route.adapter,
		};
		for (const key of ['messages', 'contents', 'system', 'systemInstruction', 'system_instruction'])
			delete redacted[key];
		if (wire.tools) {
			delete redacted.tools;
			Object.assign(
				redacted,
				to === 'openai'
					? summarizeOpenAiToolsForLog(wire.tools)
					: to === 'anthropic'
					? summarizeAnthropicToolsForLog(wire.tools)
					: summarizeGeminiToolsForLog(wire.tools)
			);
		}
		return finalizeRequestLogJson(redacted);
	} catch (error) {
		return finalizeRequestLogJson({
			_adapter: route.adapter,
			_conversion_error: error instanceof Error ? error.message : 'Invalid request',
		});
	}
}
