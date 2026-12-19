import { object, string, type JsonObject, type TextPart } from './request';
import { responsesEnvelope, responsesFunctionItems, responsesFunctionNames, responsesText, type ResponsesOutputOptions } from './responses';
import type { TextFinish, TextUsage } from './response';

/** Emits Responses SSE lifecycle events from the shared Gemini stream decoder. */
export class ResponsesStreamWriter {
	private readonly id = `resp_${crypto.randomUUID()}`;
	private readonly created = Math.floor(Date.now() / 1000);
	private readonly output: JsonObject[] = [];
	private sequence = 0;
	private messageId: string | null = null;
	private text = '';
	private summary = '';
	private readonly functionNames;

	constructor(private readonly options: ResponsesOutputOptions) {
		this.functionNames = responsesFunctionNames(options.request).byAlias;
	}

	private event(type: string, data: JsonObject): string {
		return `event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: this.sequence++, ...data })}\n\n`;
	}

	begin(): string[] {
		const response = responsesEnvelope(this.options, this.id, this.created, []);
		return [
			this.event('response.created', { response }),
			this.event('response.in_progress', { response }),
		];
	}

	private flushSummary(): string[] {
		if (!this.summary) return [];
		const part = { type: 'summary_text', text: this.summary };
		const item = { type: 'reasoning', id: `rs_${crypto.randomUUID()}`, summary: [part] };
		const index = this.output.length;
		const at = { item_id: item.id, output_index: index, summary_index: 0 };
		this.summary = '';
		this.output.push(item);
		return [
			this.event('response.output_item.added', { output_index: index, item: { ...item, summary: [] } }),
			this.event('response.reasoning_summary_part.added', { ...at, part: { ...part, text: '' } }),
			this.event('response.reasoning_summary_text.delta', { ...at, delta: part.text }),
			this.event('response.reasoning_summary_text.done', { ...at, text: part.text }),
			this.event('response.reasoning_summary_part.done', { ...at, part }),
			this.event('response.output_item.done', { output_index: index, item }),
		];
	}

	write(text: string, reasoning: boolean): string[] {
		if (reasoning) {
			if (object(this.options.request.reasoning).summary == null) return [];
			const events = this.closeText('completed');
			this.summary += text;
			return events;
		}
		const events = this.flushSummary();
		const output_index = this.output.length;
		if (!this.messageId) {
			this.messageId = `msg_${crypto.randomUUID()}`;
			events.push(
				this.event('response.output_item.added', { output_index, item: this.message('in_progress', []) }),
				this.event('response.content_part.added', {
					item_id: this.messageId, output_index, content_index: 0, part: responsesText(''),
				}),
			);
		}
		this.text += text;
		events.push(this.event('response.output_text.delta', {
			item_id: this.messageId, output_index, content_index: 0, delta: text, logprobs: [],
		}));
		return events;
	}

	private message(status: string, content: JsonObject[]): JsonObject {
		return { id: this.messageId, type: 'message', role: 'assistant', status, content };
	}

	private closeText(status: string): string[] {
		if (!this.messageId) return [];
		const part = responsesText(this.text);
		const item = this.message(status, [part]);
		const output_index = this.output.length;
		const at = { item_id: this.messageId, output_index, content_index: 0 };
		const events = [
			this.event('response.output_text.done', { ...at, text: this.text, logprobs: [] }),
			this.event('response.content_part.done', { ...at, part }),
			this.event('response.output_item.done', { output_index, item }),
		];
		this.output.push(item);
		this.messageId = null;
		this.text = '';
		return events;
	}

	private toolEvents(call: Extract<TextPart, { type: 'call' }>): string[] {
		const events: string[] = [];
		for (const item of responsesFunctionItems(call, this.options, this.functionNames)) {
			const output_index = this.output.length;
			if (item.type === 'function_call') {
				const at = { item_id: item.id, output_index };
				events.push(
					this.event('response.output_item.added', { output_index, item: { ...item, status: 'in_progress', arguments: '' } }),
					this.event('response.function_call_arguments.delta', { ...at, delta: string(item.arguments) }),
					this.event('response.function_call_arguments.done', { ...at, name: item.name, arguments: item.arguments }),
				);
			} else {
				events.push(this.event('response.output_item.added', { output_index, item }));
			}
			events.push(this.event('response.output_item.done', { output_index, item }));
			this.output.push(item);
		}
		return events;
	}

	finalize(finish: TextFinish, usage: TextUsage, calls: Array<Extract<TextPart, { type: 'call' }>>): string[] {
		const status = finish === 'length' || finish === 'content_filter' ? 'incomplete' : 'completed';
		return [
			...this.closeText(status),
			...this.flushSummary(),
			...calls.flatMap((call) => this.toolEvents(call)),
			this.event(`response.${status}`, {
				response: responsesEnvelope(this.options, this.id, this.created, this.output, finish, usage),
			}),
		];
	}

	fail(message: string): string {
		return this.event('error', { code: 'protocol_conversion_error', message, param: null });
	}
}
