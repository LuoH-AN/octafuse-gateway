import { convertTextRequest, object, objects, signedAnthropicThinking, string, TextProtocolError, toolCallExtraContent, type JsonObject, type TextPart, type TextProtocol } from './request';
import { emptyTextUsage, type TextFinish, type TextResponse, type TextUsage } from './response';

const SIGNATURE_PREFIX = 'octafuse-gemini:';
const ANTHROPIC_THINKING_PREFIX = 'octafuse-anthropic:';
const UPSTREAM_FUNCTION_NAME_MAX = 64;
const FNV_OFFSET_BASIS = BigInt('0xcbf29ce484222325');
const FNV_PRIME = BigInt('0x100000001b3');

type ResponsesFunction = { name: string; namespace: string };
type ResponsesTool = { definition: JsonObject; namespace: string; namespaceDescription?: string };

function flattenResponsesTools(value: unknown): ResponsesTool[] {
	return objects(value).flatMap((tool): ResponsesTool[] => {
		if (tool.type !== 'namespace') return [{ definition: tool, namespace: '' }];
		const namespace = string(tool.name);
		const tools = objects(tool.tools);
		if (!namespace || !tools.length)
			throw new TextProtocolError('Responses namespace tools require a name and a non-empty tools array');
		return tools.map((definition) => ({ definition, namespace, namespaceDescription: string(tool.description) }));
	});
}

function functionIdentity(namespace: string, name: string): string {
	return JSON.stringify([namespace, name]);
}

function functionAliasSuffix(key: string): string {
	// FNV-1a gives each pair a stable suffix even if the client changes its tool list on a later turn.
	let hash = FNV_OFFSET_BASIS;
	for (const byte of new TextEncoder().encode(key)) {
		hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * FNV_PRIME);
	}
	return hash.toString(36);
}

export function responsesFunctionNames(request: JsonObject, tools = flattenResponsesTools(request.tools)) {
	const reserved = new Set<string>();
	const scoped = new Map<string, ResponsesFunction>();
	function register(namespace: string, name: string): void {
		if (namespace) scoped.set(functionIdentity(namespace, name), { namespace, name });
		else reserved.add(name);
	}
	for (const { definition, namespace } of tools) {
		if (definition.type === 'function') register(namespace, string(definition.name));
	}
	for (const item of objects(request.input)) {
		if (item.type === 'function_call') register(string(item.namespace), string(item.name));
	}

	const byAlias = new Map<string, ResponsesFunction>();
	const aliases = new Map<string, string>();
	// Preserve top-level names and keep namespaced aliases within the upstream name limit.
	for (const key of [...scoped.keys()].sort()) {
		const fn = scoped.get(key)!;
		const namespace = fn.namespace.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 24);
		const name = fn.name.replace(/[^a-zA-Z0-9_-]/g, '_');
		const suffix = `_${functionAliasSuffix(key)}`;
		const stem = `ns_${namespace}__${name}`.slice(0, UPSTREAM_FUNCTION_NAME_MAX - suffix.length);
		const base = stem + suffix;
		let alias = base;
		for (let index = 2; reserved.has(alias); index++) {
			const collisionSuffix = `${suffix}_${index}`;
			alias = stem.slice(0, UPSTREAM_FUNCTION_NAME_MAX - collisionSuffix.length) + collisionSuffix;
		}
		reserved.add(alias);
		aliases.set(key, alias);
		byAlias.set(alias, fn);
	}
	return {
		byAlias,
		toUpstream: (namespace: string, name: string) => namespace ? aliases.get(functionIdentity(namespace, name)) : name,
	};
}

function contentParts(content: unknown): unknown {
	if (!Array.isArray(content)) return content;
	return content.map((raw) => {
		const part = object(raw);
		if (part.type === 'input_text' || part.type === 'output_text')
			return { type: 'text', text: part.text };
		if (part.type === 'input_image')
			return { type: 'image_url', image_url: { url: part.image_url } };
		if (part.type === 'refusal') return { type: 'text', text: part.refusal };
		throw new TextProtocolError(`Unsupported Responses content type: ${string(part.type) || 'unknown'}`);
	});
}

export function responsesToGeminiRequest(body: JsonObject): JsonObject {
	return convertResponsesRequest('gemini', body);
}

export function convertResponsesRequest(to: TextProtocol, body: JsonObject, stream = body.stream === true): JsonObject {
	if (to === 'openai') throw new TextProtocolError('Use a Responses passthrough route for an OpenAI upstream');
	if (body.previous_response_id != null || body.conversation != null || body.store === true || body.background === true)
		throw new TextProtocolError('This route requires stateless Responses requests. Send the full input history with store=false.');
	if (body.max_tool_calls != null || body.truncation === 'auto')
		throw new TextProtocolError('max_tool_calls and automatic truncation are unavailable on this Responses route');
	const messages: JsonObject[] = [];
	if (typeof body.instructions === 'string') messages.push({ role: 'system', content: body.instructions });
	const input = typeof body.input === 'string' ? [{ role: 'user', content: body.input }] : body.input;
	if (!Array.isArray(input) || !input.length) throw new TextProtocolError('Responses input must contain a conversation');
	const definitions = flattenResponsesTools(body.tools);
	const names = responsesFunctionNames(body, definitions);
	const signatures = new Map<string, string>();
	const anthropicThinking = new Map<string, JsonObject[]>();
	for (const raw of input) {
		const item = object(raw);
		if (item.type === 'reasoning') {
			const encrypted = string(item.encrypted_content);
			if (to === 'anthropic' && encrypted.startsWith(ANTHROPIC_THINKING_PREFIX)) {
				let state: JsonObject;
				try {
					state = object(JSON.parse(encrypted.slice(ANTHROPIC_THINKING_PREFIX.length)));
				} catch {
					throw new TextProtocolError('Invalid Anthropic reasoning item');
				}
				const blocks = objects(state.blocks).map(signedAnthropicThinking);
				const id = string(state.call_id);
				if (!id || !blocks.length || blocks.some((block) => block === undefined))
					throw new TextProtocolError('Invalid Anthropic reasoning item');
				anthropicThinking.set(id, blocks as JsonObject[]);
			} else if (encrypted.startsWith(SIGNATURE_PREFIX)) {
				const data = encrypted.slice(SIGNATURE_PREFIX.length);
				const separator = data.indexOf(':');
				if (separator > 0) signatures.set(data.slice(0, separator), data.slice(separator + 1));
			}
		}
	}
	for (const raw of input) {
		const item = object(raw);
		switch (item.type) {
			case 'reasoning':
				break;
			case undefined:
			case 'message':
				messages.push({ role: item.role, content: contentParts(item.content) });
				break;
			case 'function_call': {
				const id = string(item.call_id);
				const name = string(item.name);
				if (!id || !name) throw new TextProtocolError('Responses function calls require call_id and name');
				const signature = string(object(object(item.extra_content).google).thought_signature) || signatures.get(id);
				messages.push({
					role: 'assistant',
					tool_calls: [{
						id,
						type: 'function',
						function: { name: names.toUpstream(string(item.namespace), name), arguments: item.arguments },
						...toolCallExtraContent(signature, anthropicThinking.get(id)),
					}],
				});
				break;
			}
			case 'function_call_output':
				if (!string(item.call_id)) throw new TextProtocolError('Responses function outputs require call_id');
				messages.push({ role: 'tool', tool_call_id: item.call_id, content: contentParts(item.output) });
				break;
			default:
				throw new TextProtocolError(`Unsupported Responses input item: ${String(item.type)}`);
		}
	}
	const tools = definitions.map(({ definition: tool, namespace, namespaceDescription }) => {
		if (tool.type !== 'function')
			throw new TextProtocolError(`Unsupported Responses tools type '${string(tool.type)}'`);
		const name = string(tool.name);
		if (!name) throw new TextProtocolError('Function tool name is required');
		const description = [string(tool.description), namespaceDescription].filter(Boolean).join('\n\n');
		return { type: 'function', function: { ...tool, name: names.toUpstream(namespace, name), description } };
	});
	const choice = object(body.tool_choice);
	const choiceFunction = object(choice.function);
	const choiceNamespace = choice.type === 'function' ? string(choiceFunction.namespace ?? choice.namespace) : '';
	let toolChoice = body.tool_choice;
	if (choiceNamespace) {
		const name = names.toUpstream(choiceNamespace, string(choiceFunction.name ?? choice.name));
		if (!name) throw new TextProtocolError('Forced function must be present in tools');
		toolChoice = { ...choice, function: { name } };
	}
	const format = object(object(body.text).format);
	const effort = string(object(body.reasoning).effort);
	const result = convertTextRequest('openai', to, {
		messages,
		tools,
		tool_choice: !tools.length && (toolChoice === 'auto' || toolChoice === 'none')
			? undefined
			: toolChoice,
		parallel_tool_calls: tools.length && toolChoice !== 'none' ? body.parallel_tool_calls : undefined,
		max_completion_tokens: body.max_output_tokens,
		temperature: body.temperature,
		top_p: body.top_p,
		reasoning_effort: effort === 'xhigh' ? 'high' : effort || undefined,
		response_format: format.type === 'json_schema'
			? { type: 'json_schema', json_schema: format }
			: format,
	}, stream);
	if (to === 'gemini' && object(body.reasoning).summary == null) {
		const thinking = object(object(result.generationConfig).thinkingConfig);
		if (thinking.includeThoughts) thinking.includeThoughts = false;
	}
	return result;
}

export type ResponsesOutputOptions = {
	model: string;
	request: JsonObject;
};

export function responsesText(text: string): JsonObject {
	return { type: 'output_text', text, annotations: [], logprobs: [] };
}

export function responsesFunctionItems(
	part: Extract<TextPart, { type: 'call' }>, options: ResponsesOutputOptions,
	functionNames: ReadonlyMap<string, ResponsesFunction>,
): JsonObject[] {
	const callId = (part.anthropicThinking?.length && part.id) || `call_${crypto.randomUUID()}`;
	const fn = functionNames.get(part.name);
	const call = {
		type: 'function_call',
		id: `fc_${crypto.randomUUID()}`,
		call_id: callId,
		name: fn?.name ?? part.name,
		...(fn ? { namespace: fn.namespace } : {}),
		arguments: JSON.stringify(part.args),
		status: 'completed',
		...(part.signature ? { extra_content: { google: { thought_signature: part.signature } } } : {}),
	};
	const encrypted = part.anthropicThinking?.length
		? ANTHROPIC_THINKING_PREFIX + JSON.stringify({ call_id: callId, blocks: part.anthropicThinking })
		: part.signature ? `${SIGNATURE_PREFIX}${callId}:${part.signature}` : undefined;
	if (!encrypted || !Array.isArray(options.request.include) ||
		!options.request.include.includes('reasoning.encrypted_content')) return [call];
	// Responses clients can replay this opaque item even when they strip extension fields.
	return [{
		type: 'reasoning', id: `rs_${crypto.randomUUID()}`, summary: [],
		encrypted_content: encrypted,
	}, call];
}

export function responsesEnvelope(
	options: ResponsesOutputOptions, id: string, created: number, output: JsonObject[],
	finish?: TextFinish, usage: TextUsage = emptyTextUsage(),
): JsonObject {
	const request = options.request;
	const reason = finish === 'length' ? 'max_output_tokens' : finish === 'content_filter' ? 'content_filter' : null;
	return {
		id, object: 'response', created_at: created, model: options.model,
		status: !finish ? 'in_progress' : reason ? 'incomplete' : 'completed',
		error: null,
		incomplete_details: reason ? { reason } : null,
		instructions: request.instructions ?? null,
		max_output_tokens: request.max_output_tokens ?? null,
		metadata: request.metadata ?? {},
		output,
		parallel_tool_calls: request.parallel_tool_calls !== false,
		reasoning: request.reasoning ?? { effort: null, summary: null },
		store: false,
		temperature: request.temperature ?? 1,
		text: request.text ?? { format: { type: 'text' } },
		tool_choice: request.tool_choice ?? 'auto',
		tools: request.tools ?? [],
		top_p: request.top_p ?? 1,
		truncation: 'disabled',
		usage: finish ? {
			input_tokens: usage.input,
			input_tokens_details: { cached_tokens: usage.cached },
			output_tokens: usage.output,
			output_tokens_details: { reasoning_tokens: usage.reasoning },
			total_tokens: usage.input + usage.output,
		} : null,
	};
}

export function encodeResponsesOutput(response: TextResponse, options: ResponsesOutputOptions): JsonObject {
	const output: JsonObject[] = [];
	const { byAlias } = responsesFunctionNames(options.request);
	for (const part of response.parts) {
		if (part.type === 'text') {
			const last = output[output.length - 1];
			if (last?.type === 'message') {
				const text = (last.content as JsonObject[])[0]!;
				text.text = string(text.text) + part.text;
			} else {
				output.push({
					type: 'message', id: `msg_${crypto.randomUUID()}`, role: 'assistant',
					status: response.finish === 'length' || response.finish === 'content_filter' ? 'incomplete' : 'completed',
					content: [responsesText(part.text)],
				});
			}
		} else if (part.type === 'call') output.push(...responsesFunctionItems(part, options, byAlias));
		else if (part.type === 'thinking' && object(options.request.reasoning).summary != null)
			output.push({ type: 'reasoning', id: `rs_${crypto.randomUUID()}`, summary: [{ type: 'summary_text', text: part.text }] });
	}
	return responsesEnvelope(options, `resp_${crypto.randomUUID()}`, Math.floor(Date.now() / 1000), output, response.finish, response.usage);
}
