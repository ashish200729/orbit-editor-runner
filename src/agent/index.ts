import type { ModelSelection } from '../protocol/index.js';
import type { EventLog } from '../events/index.js';
import type { Isolator } from '../isolation/index.js';
import type { ProviderStore } from '../providers/index.js';
import type { AutoApproveSettings } from '../policies/index.js';
import { evaluatePermission } from '../policies/index.js';
import { getTool, normalizeToolArgs, toolsAsOpenAIFunctions, type ToolContext } from '../tools/index.js';
import { redactSecrets } from '../crypto/index.js';
import { buildRunnerSystemPrompt } from './systemPrompt.js';

export interface AgentLoopOptions {
	taskId: string;
	prompt: string;
	model: ModelSelection;
	workspaceRoot: string;
	workspaceContainerRoot: string;
	containerId: string;
	isolator: Isolator;
	providers: ProviderStore;
	events: EventLog;
	maxIterations: number;
	systemPromptAppend?: string;
	chatMode?: 'agent' | 'plan' | 'normal';
	autoApprove?: AutoApproveSettings;
	requestApproval: (
		toolName: string,
		args: Record<string, unknown>,
		reason: string,
		toolCallId?: string,
	) => Promise<boolean>;
	shouldCancel: () => boolean;
	signal: AbortSignal;
	deadlineAt: number;
	/** Tool names exposed for this turn. Used to enforce chat-mode semantics server-side. */
	allowedToolNames?: readonly string[];
}

export interface AgentLoopResult {
	status: 'completed' | 'failed' | 'cancelled' | 'waiting_approval';
	finalText?: string;
	error?: string;
	errorCode?: string;
	iterations: number;
}

interface ChatMessage {
	role: 'system' | 'user' | 'assistant' | 'tool';
	content: string | null;
	tool_calls?: Array<{
		id: string;
		type: 'function';
		function: { name: string; arguments: string };
	}>;
	tool_call_id?: string;
	name?: string;
}

const MAX_CONTEXT_CHARS = 400_000;

/** Shrink older tool outputs so long tasks stay within a soft context budget. */
function trimAgentContext(messages: ChatMessage[]): void {
	let total = messages.reduce((n, m) => n + (m.content?.length ?? 0), 0);
	if (total <= MAX_CONTEXT_CHARS) return;
	for (let i = 0; i < messages.length && total > MAX_CONTEXT_CHARS; i++) {
		const m = messages[i]!;
		if (m.role !== 'tool' || !m.content || m.content.length < 4_000) continue;
		const kept = m.content.slice(0, 2_000);
		total -= m.content.length - kept.length;
		m.content = `${kept}\n[earlier tool output truncated for context budget]`;
	}
}

/**
 * Headless OpenAI-compatible agent loop.
 * Resolves provider/model against the runner ProviderStore (editor copy or dashboard).
 * Never accepts raw API keys from task.create.
 */
export async function runAgentLoop(opts: AgentLoopOptions): Promise<AgentLoopResult> {
	const resolved = opts.providers.resolveModel(opts.model.provider, opts.model.modelId);
	if (!resolved.ok) {
		return {
			status: 'failed',
			error: resolved.reason,
			errorCode: resolved.code,
			iterations: 0,
		};
	}

	const apiKey = resolved.apiKey ?? '';
	const secretList = apiKey ? [apiKey] : [];
	if (apiKey) {
		opts.events.setExtraSecrets(opts.taskId, secretList);
	}

	const baseUrl = resolved.baseUrl.replace(/\/$/, '');
	const allowedToolNames = new Set(opts.allowedToolNames ?? toolsAsOpenAIFunctions().map(tool => tool.function.name));
	const messages: ChatMessage[] = [
		{
			role: 'system',
			content: buildRunnerSystemPrompt({
				workspaceContainerRoot: opts.workspaceContainerRoot,
				modelId: opts.model.modelId,
				chatMode: opts.chatMode,
				append: opts.systemPromptAppend,
			}),
		},
		{ role: 'user', content: opts.prompt },
	];

	const toolCtx: ToolContext = {
		taskId: opts.taskId,
		workspaceRoot: opts.workspaceRoot,
		workspaceContainerRoot: opts.workspaceContainerRoot,
		containerId: opts.containerId,
		isolator: opts.isolator,
		signal: opts.signal,
		deadlineAt: opts.deadlineAt,
		autoApprove: opts.autoApprove,
		requestApproval: opts.requestApproval,
		onEvent: (kind, data) => {
			opts.events.append(opts.taskId, kind, data);
		},
	};

	opts.events.append(opts.taskId, 'model.resolved', {
		providerId: opts.model.provider,
		modelId: opts.model.modelId,
		fingerprint: resolved.provider.fingerprint,
	});

	let iterations = 0;
	let finalText = '';

	while (iterations < opts.maxIterations) {
		if (opts.shouldCancel()) {
			return { status: 'cancelled', iterations, finalText };
		}
		iterations++;

		opts.events.append(opts.taskId, 'agent.iteration', { iterations });
		opts.events.append(opts.taskId, 'agent.progress', {
			phase: 'model',
			message: 'Working on the request…',
			iteration: iterations,
		});

		let response: OpenAIResponse;
		try {
			let reasoningStarted = false;
			response = await callChatCompletions(
				baseUrl,
				apiKey,
				resolved.headers,
				opts.model.provider,
				opts.model.modelId,
				{
					model: opts.model.modelId,
					messages,
					tools: toolsAsOpenAIFunctions(allowedToolNames),
					tool_choice: 'auto',
				},
				opts.signal,
				{
				onContent: (content) => {
					opts.events.append(opts.taskId, 'agent.message.delta', {
						content: redactSecrets(content, secretList),
						iteration: iterations,
					});
				},
				onReasoning: (content) => {
					opts.events.append(opts.taskId, 'agent.reasoning', {
						content: redactSecrets(content, secretList),
						iteration: iterations,
					});
				},
				onReasoningStarted: () => {
					if (reasoningStarted) return;
					reasoningStarted = true;
				},
			});
		} catch (err) {
			if (opts.signal.aborted || opts.shouldCancel()) {
				return { status: 'cancelled', iterations, finalText };
			}
			const message = redactSecrets(
				err instanceof Error ? err.message : String(err),
				secretList,
			);
			opts.events.append(opts.taskId, 'agent.error', { message });
			return { status: 'failed', error: message, iterations };
		}

		const choice = response.choices?.[0]?.message;
		if (!choice) {
			return { status: 'failed', error: 'Empty model response', iterations };
		}

		messages.push({
			role: 'assistant',
			content: choice.content ?? null,
			tool_calls: choice.tool_calls,
		});

	if (choice.content) {
		finalText = choice.content;
		opts.events.append(opts.taskId, 'agent.message', {
			content: redactSecrets(choice.content, secretList),
			iteration: iterations,
		});
	}

		const toolCalls = choice.tool_calls ?? [];
		if (toolCalls.length === 0) {
			return { status: 'completed', finalText, iterations };
		}

		for (const call of toolCalls) {
			if (opts.shouldCancel()) {
				return { status: 'cancelled', iterations, finalText };
			}
			const name = call.function.name;
			let args: Record<string, unknown> = {};
			try {
				args = JSON.parse(call.function.arguments || '{}') as Record<string, unknown>;
			} catch {
				args = {};
			}

			const tool = getTool(name);
			if (!tool || !allowedToolNames.has(name)) {
				messages.push({
					role: 'tool',
					tool_call_id: call.id,
					name,
					content: `Unknown tool: ${name}`,
				});
				continue;
			}

			const normalizedArgs = normalizeToolArgs(name, args);
			const permission = evaluatePermission({
				toolName: name,
				args: normalizedArgs,
				workspaceRoot: opts.workspaceRoot,
				workspaceContainerRoot: opts.workspaceContainerRoot,
				autoApprove: opts.autoApprove,
			});

			if (permission.decision === 'DENY') {
				const denied = `Denied: ${permission.reason}`;
				opts.events.append(opts.taskId, 'tool.result', {
					toolCallId: call.id,
					name,
					ok: false,
					output: '',
					error: denied,
					args: normalizedArgs,
				});
				messages.push({
					role: 'tool',
					tool_call_id: call.id,
					name,
					content: denied,
				});
				continue;
			}

			if (permission.decision === 'ASK') {
				const allowed = await opts.requestApproval(name, normalizedArgs, permission.reason, call.id);
				if (opts.shouldCancel()) {
					return { status: 'cancelled', iterations, finalText };
				}
				if (!allowed) {
					const denied = `User denied: ${permission.reason}`;
					opts.events.append(opts.taskId, 'tool.result', {
						toolCallId: call.id,
						name,
						ok: false,
						output: '',
						error: denied,
						args: normalizedArgs,
						rejected: true,
					});
					messages.push({
						role: 'tool',
						tool_call_id: call.id,
						name,
						content: denied,
					});
					continue;
				}
			}

			const callToolCtx: ToolContext = {
				...toolCtx,
				permissionAlreadyResolved: true,
				requestApproval: (toolName, toolArgs, reason) =>
					opts.requestApproval(toolName, toolArgs, reason, call.id),
			};
			// Emit start only after approval so the chat never shows "Running" while waiting.
			opts.events.append(opts.taskId, 'tool.start', { toolCallId: call.id, name, args: normalizedArgs });
			let resultText: string;
			let succeeded = false;
			try {
				const result = await tool.execute(normalizedArgs, callToolCtx);
				succeeded = result.ok;
				resultText = result.ok
					? result.output
					: (result.error ?? result.output ?? 'Tool failed');
			} catch (err) {
				resultText = `Tool error: ${err instanceof Error ? err.message : String(err)}`;
			}
			resultText = redactSecrets(resultText, secretList);
			if (resultText.length > 24_000) {
				resultText = `${resultText.slice(0, 24_000)}\n[tool output truncated by Orbit Runner]`;
			}
			opts.events.append(opts.taskId, 'tool.result', {
				toolCallId: call.id,
				name,
				ok: succeeded,
				output: resultText,
			});

			messages.push({
				role: 'tool',
				tool_call_id: call.id,
				name,
				content: resultText,
			});
			trimAgentContext(messages);
			continue;
		}
	}

	return {
		status: 'failed',
		error: `Max iterations (${opts.maxIterations}) reached`,
		iterations,
		finalText,
	};
}

interface OpenAIResponse {
	choices?: Array<{
		message: {
			content?: string | null;
			reasoning?: string | null;
			reasoning_content?: string | null;
			tool_calls?: Array<{
				id: string;
				type: 'function';
				function: { name: string; arguments: string };
			}>;
		};
	}>;
}

interface StreamCallbacks {
	onContent: (content: string) => void;
	onReasoning: (content: string) => void;
	onReasoningStarted: () => void;
}

interface OpenAIStreamChunk {
	choices?: Array<{
		delta?: {
			content?: string | null;
			reasoning?: string | null;
			reasoning_content?: string | null;
			tool_calls?: Array<{
				index?: number;
				id?: string;
				type?: 'function';
				function?: { name?: string; arguments?: string };
			}>;
		};
	}>;
}

async function callChatCompletions(
	baseUrl: string,
	apiKey: string,
	extraHeaders: Record<string, string>,
	providerId: string,
	modelId: string,
	body: unknown,
	signal: AbortSignal,
	callbacks: StreamCallbacks,
): Promise<OpenAIResponse> {
	const headers: Record<string, string> = {
		'Content-Type': 'application/json',
		...extraHeaders,
	};
	if (!headers['api-key'] && apiKey) {
		headers.Authorization = `Bearer ${apiKey}`;
	}
	const trimmedBase = baseUrl.replace(/\/$/, '');
	let url = `${trimmedBase}/chat/completions`;
	if (providerId === 'microsoftAzure') {
		const apiVersion = headers['api-version'] ?? '2024-05-01-preview';
		url = `${trimmedBase}/openai/deployments/${encodeURIComponent(modelId)}/chat/completions?api-version=${encodeURIComponent(apiVersion)}`;
	}
	const res = await fetch(url, {
		method: 'POST',
		headers,
		body: JSON.stringify({ ...(body as Record<string, unknown>), stream: true }),
		signal: AbortSignal.any([signal, AbortSignal.timeout(120_000)]),
	});
	if (!res.ok) {
		const text = await res.text();
		throw new Error(`Provider HTTP ${res.status}: ${text.slice(0, 500)}`);
	}
	const contentType = res.headers.get('content-type')?.toLowerCase() ?? '';
	if (!contentType.includes('text/event-stream')) {
		// Provider ignored `stream: true` and returned a single JSON completion.
		// Replay the message as content deltas so the editor's chat body fills in
		// with the same streamed UX as a real SSE response instead of staying
		// blank until the trailing `agent.message` event.
		const json = (await res.json()) as OpenAIResponse;
		const msg = json.choices?.[0]?.message;
		const reasoning = msg?.reasoning_content || msg?.reasoning;
		if (reasoning) {
			callbacks.onReasoningStarted();
			callbacks.onReasoning(reasoning);
		}
		const text = typeof msg?.content === 'string' ? msg.content : '';
		if (text) {
			for (let i = 0; i < text.length; i += 256) {
				callbacks.onContent(text.slice(i, i + 256));
			}
		}
		return json;
	}
	if (!res.body) throw new Error('Provider returned an empty streaming response');

	const decoder = new TextDecoder();
	const reader = res.body.getReader();
	let buffer = '';
	let content = '';
	let pendingContent = '';
	let reasoningStarted = false;
	const toolCalls = new Map<number, {
		id: string;
		type: 'function';
		function: { name: string; arguments: string };
	}>();
	const flushContent = () => {
		if (!pendingContent) return;
		callbacks.onContent(pendingContent);
		pendingContent = '';
	};
	const handleData = (raw: string) => {
		const data = raw.trim();
		if (!data || data === '[DONE]') return;
		let chunk: OpenAIStreamChunk;
		try {
			chunk = JSON.parse(data) as OpenAIStreamChunk;
		} catch {
			throw new Error('Provider returned invalid streaming JSON');
		}
		const delta = chunk.choices?.[0]?.delta;
		if (!delta) return;
		const reasoningDelta = delta.reasoning_content || delta.reasoning;
		if (reasoningDelta) {
			if (!reasoningStarted) {
				reasoningStarted = true;
				callbacks.onReasoningStarted();
			}
			callbacks.onReasoning(reasoningDelta);
		}
		if (delta.content) {
			content += delta.content;
			pendingContent += delta.content;
			if (pendingContent.length >= 256) flushContent();
		}
		for (const fragment of delta.tool_calls ?? []) {
			const index = fragment.index ?? 0;
			const existing = toolCalls.get(index) ?? {
				id: '',
				type: 'function' as const,
				function: { name: '', arguments: '' },
			};
			if (fragment.id) existing.id += fragment.id;
			if (fragment.function?.name) existing.function.name += fragment.function.name;
			if (fragment.function?.arguments) existing.function.arguments += fragment.function.arguments;
			toolCalls.set(index, existing);
		}
	};

	for (;;) {
		const { done, value } = await reader.read();
		buffer += decoder.decode(value, { stream: !done });
		let boundary: number;
		while ((boundary = buffer.indexOf('\n\n')) >= 0) {
			const event = buffer.slice(0, boundary).replace(/\r/g, '');
			buffer = buffer.slice(boundary + 2);
			const data = event.split('\n')
				.filter(line => line.startsWith('data:'))
				.map(line => line.slice(5).trimStart())
				.join('\n');
			if (data) handleData(data);
		}
		if (done) break;
	}
	if (buffer.trim()) {
		const data = buffer.replace(/\r/g, '').split('\n')
			.filter(line => line.startsWith('data:'))
			.map(line => line.slice(5).trimStart())
			.join('\n');
		if (data) handleData(data);
	}
	flushContent();

	return {
		choices: [{
			message: {
				content: content || null,
				tool_calls: [...toolCalls.entries()]
					.sort(([a], [b]) => a - b)
					.map(([, call]) => call),
			},
		}],
	};
}
