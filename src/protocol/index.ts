import { z } from 'zod';

export const PROTOCOL_VERSION = 'orbit-runner-protocol/1' as const;

export const TaskStateSchema = z.enum([
	'CREATED',
	'QUEUED',
	'ASSIGNED',
	'PROVISIONING',
	'PREPARING_WORKSPACE',
	'RUNNING',
	'WAITING_FOR_APPROVAL',
	'VERIFYING',
	'FINALIZING',
	'COMPLETED',
	'FAILED',
	'CANCELLING',
	'CANCELLED',
	'TIMED_OUT',
	'LOST',
]);
export type TaskState = z.infer<typeof TaskStateSchema>;

export const PermissionDecisionSchema = z.enum(['ALLOW', 'ASK', 'DENY']);
export type PermissionDecision = z.infer<typeof PermissionDecisionSchema>;

export const CapabilitySchema = z.object({
	browser: z.boolean().default(false),
	computer_use: z.boolean().default(false),
	semantic_search: z.boolean().default(false),
	local_workspace_transfer: z.boolean().default(false),
	git_github: z.boolean().default(true),
	git_gitlab: z.boolean().default(true),
	/** Host-side branch push / PR handoff after completed tasks. */
	git_push: z.boolean().default(true),
	shell: z.boolean().default(true),
	file_tools: z.boolean().default(true),
	/** Editor-push provider sync (all copyable BYOK providers). */
	provider_sync: z.boolean().default(false),
});
export type Capabilities = z.infer<typeof CapabilitySchema>;

/** v1 advertised capabilities — unsupported features are false */
export const V1_CAPABILITIES: Capabilities = {
	browser: false,
	computer_use: false,
	semantic_search: false,
	local_workspace_transfer: false,
	git_github: true,
	git_gitlab: true,
	git_push: true,
	shell: true,
	file_tools: true,
	provider_sync: true,
};

export const GitRemoteProviderSchema = z.enum(['github', 'gitlab']);
export type GitRemoteProvider = z.infer<typeof GitRemoteProviderSchema>;

export const GitSpecSchema = z.object({
	provider: GitRemoteProviderSchema,
	repoUrl: z.string().url(),
	branch: z.string().min(1).optional(),
	commit: z.string().regex(/^[0-9a-f]{40}$/i),
	shallow: z.boolean().default(true),
});
export type GitSpec = z.infer<typeof GitSpecSchema>;

export const ModelSelectionSchema = z.object({
	/** Orbit ProviderName, e.g. openAI, anthropic, openAICompatible */
	provider: z.string().min(1),
	/** Orbit modelName */
	modelId: z.string().min(1),
	/** @deprecated Prefer runner-stored base URL from provisioned provider config. Ignored for secrets. */
	baseUrl: z.string().url().optional(),
});
export type ModelSelection = z.infer<typeof ModelSelectionSchema>;

export const ModelCapabilitiesSchema = z.object({
	streaming: z.boolean().default(true),
	toolCalling: z.boolean().default(true),
	parallelToolCalls: z.boolean().default(true),
	reasoning: z.boolean().default(false),
	vision: z.boolean().default(false),
	maxContextTokens: z.number().int().positive().optional(),
	maxOutputTokens: z.number().int().positive().optional(),
});

export const CatalogModelSchema = z.object({
	modelId: z.string().min(1),
	displayName: z.string().optional(),
	capabilities: ModelCapabilitiesSchema.default({
		streaming: true,
		toolCalling: true,
		parallelToolCalls: true,
		reasoning: false,
		vision: false,
	}),
});

export const ProviderCatalogEntrySchema = z.object({
	providerId: z.string().min(1),
	displayName: z.string().min(1),
	source: z.enum(['editor_copy', 'dashboard', 'local']),
	baseUrlFingerprint: z.string().nullable(),
	configVersion: z.string().min(1),
	fingerprint: z.string().min(1),
	enabled: z.boolean().default(true),
	hasCredential: z.boolean(),
	models: z.array(CatalogModelSchema),
	unavailableReason: z.string().optional(),
});

export const ProviderCatalogRequestSchema = z.object({
	includeDisabled: z.boolean().optional(),
});

export const ProviderCatalogResponseSchema = z.object({
	providers: z.array(ProviderCatalogEntrySchema),
	/** Explicit: Orbit Provider remote token issuance is not available without orbit-backend. */
	orbitProviderRemote: z.literal('unavailable'),
	automaticRouting: z.literal('unsupported'),
});

export const ProviderProvisionRequestSchema = z.object({
	providerId: z.string().min(1),
	displayName: z.string().min(1),
	apiKey: z.string().min(1).optional(),
	baseUrl: z.string().min(1).optional(),
	headersJSON: z.string().optional(),
	models: z.array(CatalogModelSchema).default([]),
	source: z.enum(['editor_copy', 'dashboard', 'local']).default('editor_copy'),
	configVersion: z.string().min(1).default('1'),
	/** Client confirmation flag — must be true */
	userConfirmed: z.literal(true),
});

export const ProviderProvisionResultSchema = z.object({
	ok: z.boolean(),
	providerId: z.string().min(1),
	fingerprint: z.string().optional(),
	error: z.string().optional(),
	code: z.string().optional(),
});

export const ProviderRevokeRequestSchema = z.object({
	providerId: z.string().min(1),
});

export const ProviderRevokeResultSchema = z.object({
	ok: z.boolean(),
	providerId: z.string().min(1),
});

export const ModelResolveRequestSchema = z.object({
	providerId: z.string().min(1),
	modelId: z.string().min(1),
});

export const ModelResolveResultSchema = z.object({
	ok: z.boolean(),
	providerId: z.string().min(1),
	modelId: z.string().min(1),
	fingerprint: z.string().optional(),
	capabilities: ModelCapabilitiesSchema.optional(),
	error: z.string().optional(),
	code: z.string().optional(),
});

export const ProviderProbeRequestSchema = z.object({
	providerId: z.string().min(1),
	baseUrl: z.string().min(1).optional(),
});

export const ProviderProbeResultSchema = z.object({
	ok: z.boolean(),
	providerId: z.string().min(1),
	models: z.array(CatalogModelSchema).default([]),
	probedAt: z.number().int().nonnegative().optional(),
	error: z.string().optional(),
	code: z.string().optional(),
});

export const DeviceRevokePayloadSchema = z.object({});
export const DeviceRevokeResultSchema = z.object({ ok: z.boolean() });

export const EnvelopeSchema = z.object({
	protocol: z.literal(PROTOCOL_VERSION),
	type: z.string().min(1),
	id: z.string().uuid(),
	ts: z.number().int().positive(),
	payload: z.unknown(),
});
export type Envelope = z.infer<typeof EnvelopeSchema>;

// --- Client → Runner ---

export const HelloPayloadSchema = z.object({
	clientName: z.string().default('orbit-editor'),
	clientVersion: z.string().optional(),
	deviceId: z.string().optional(),
});

export const PairRedeemPayloadSchema = z.object({
	pairingCode: z.string().length(8),
	deviceName: z.string().min(1).max(128),
	devicePublicKey: z.string().optional(),
});

export const AuthPayloadSchema = z.object({
	deviceId: z.string().min(1),
	credential: z.string().min(1),
});

export const HeartbeatPayloadSchema = z.object({
	lastAckSeq: z.number().int().nonnegative().optional(),
});

export const TaskCreatePayloadSchema = z.object({
	taskId: z.string().uuid().optional(),
	parentTaskId: z.string().uuid().optional(),
	prompt: z.string().min(1).max(200_000),
	model: ModelSelectionSchema,
	git: GitSpecSchema,
	requestedCapabilities: CapabilitySchema.partial().optional(),
	metadata: z.record(z.unknown()).refine(value => JSON.stringify(value).length <= 100_000, 'metadata is too large').optional(),
});

export const TaskAcceptPayloadSchema = z.object({
	taskId: z.string().uuid(),
});

export const TaskCancelPayloadSchema = z.object({
	taskId: z.string().uuid(),
	reason: z.string().optional(),
});

export const TaskLeaseRenewPayloadSchema = z.object({
	taskId: z.string().uuid(),
	leaseId: z.string().min(1),
	fenceToken: z.number().int().nonnegative(),
});

export const EventAckPayloadSchema = z.object({
	taskId: z.string().uuid(),
	lastAckSeq: z.number().int().nonnegative(),
});

export const EventReplayPayloadSchema = z.object({
	taskId: z.string().uuid(),
	/** Next sequence number the client needs (inclusive). */
	fromSeq: z.number().int().nonnegative(),
});

export const TaskSubscribePayloadSchema = EventReplayPayloadSchema;

export const TaskUnsubscribePayloadSchema = z.object({
	taskId: z.string().uuid(),
});

export const ApprovalResponsePayloadSchema = z.object({
	taskId: z.string().uuid(),
	approvalId: z.string().uuid(),
	decision: z.enum(['allow', 'deny']),
	remember: z.boolean().optional(),
});

export const CapabilitiesNegotiatePayloadSchema = z.object({
	requested: CapabilitySchema.partial(),
});

// --- Runner → Client ---

export const WelcomePayloadSchema = z.object({
	runnerId: z.string().min(1),
	runnerVersion: z.string(),
	protocol: z.literal(PROTOCOL_VERSION),
	capabilities: CapabilitySchema,
	uiLabel: z.literal('Self-hosted Runner'),
	transportMode: z.enum(['direct', 'relay']).default('direct'),
});

export const PairResultPayloadSchema = z.object({
	runnerId: z.string().min(1),
	deviceId: z.string().min(1),
	credential: z.string().min(1),
	expiresAt: z.number().int().nullable(),
});

export const AuthResultPayloadSchema = z.object({
	ok: z.boolean(),
	error: z.string().optional(),
	capabilities: CapabilitySchema.optional(),
});

export const HeartbeatAckPayloadSchema = z.object({
	serverTs: z.number().int().positive(),
	capabilities: CapabilitySchema,
});

export const TaskCreatedPayloadSchema = z.object({
	taskId: z.string().uuid(),
	state: TaskStateSchema,
});

export const TaskStateChangedPayloadSchema = z.object({
	taskId: z.string().uuid(),
	from: TaskStateSchema,
	to: TaskStateSchema,
	reason: z.string().optional(),
});

export const TaskLeasePayloadSchema = z.object({
	taskId: z.string().uuid(),
	leaseId: z.string().min(1),
	fenceToken: z.number().int().nonnegative(),
	expiresAt: z.number().int().positive(),
});

export const TaskEventPayloadSchema = z.object({
	taskId: z.string().uuid(),
	seq: z.number().int().nonnegative(),
	kind: z.string().min(1),
	data: z.unknown(),
	ts: z.number().int().positive(),
});

export const ApprovalRequestPayloadSchema = z.object({
	taskId: z.string().uuid(),
	approvalId: z.string().uuid(),
	toolCallId: z.string().min(1).optional(),
	toolName: z.string().min(1),
	toolArgs: z.unknown(),
	reason: z.string().optional(),
});

export const TaskSnapshotPayloadSchema = z.object({
	taskId: z.string().uuid(),
	state: TaskStateSchema,
	lastSeq: z.number().int(),
	error: z.string().optional(),
	pendingApproval: ApprovalRequestPayloadSchema.optional(),
});

export const ErrorPayloadSchema = z.object({
	code: z.string().min(1),
	message: z.string().min(1),
	retriable: z.boolean().default(false),
	relatedId: z.string().optional(),
});

export const CapabilitiesResultPayloadSchema = z.object({
	agreed: CapabilitySchema,
	unsupported: z.array(z.string()),
});

export const MessageTypeSchema = z.enum([
	'hello',
	'welcome',
	'pair.redeem',
	'pair.result',
	'auth',
	'auth.result',
	'heartbeat',
	'heartbeat.ack',
	'task.create',
	'task.created',
	'task.accept',
	'task.cancel',
	'task.subscribe',
	'task.unsubscribe',
	'task.snapshot',
	'task.lease.renew',
	'task.lease',
	'task.state',
	'task.event',
	'event.ack',
	'event.replay',
	'approval.request',
	'approval.response',
	'capabilities.negotiate',
	'capabilities.result',
	'provider.catalog.request',
	'provider.catalog.response',
	'provider.provision.request',
	'provider.provision.result',
	'provider.revoke.request',
	'provider.revoke.result',
	'provider.probe.request',
	'provider.probe.result',
	'model.resolve.request',
	'model.resolve.result',
	'device.revoke',
	'device.revoke.result',
	'error',
]);
export type MessageType = z.infer<typeof MessageTypeSchema>;

const payloadValidators: Record<string, z.ZodTypeAny> = {
	hello: HelloPayloadSchema,
	welcome: WelcomePayloadSchema,
	'pair.redeem': PairRedeemPayloadSchema,
	'pair.result': PairResultPayloadSchema,
	auth: AuthPayloadSchema,
	'auth.result': AuthResultPayloadSchema,
	heartbeat: HeartbeatPayloadSchema,
	'heartbeat.ack': HeartbeatAckPayloadSchema,
	'task.create': TaskCreatePayloadSchema,
	'task.created': TaskCreatedPayloadSchema,
	'task.accept': TaskAcceptPayloadSchema,
	'task.cancel': TaskCancelPayloadSchema,
	'task.subscribe': TaskSubscribePayloadSchema,
	'task.unsubscribe': TaskUnsubscribePayloadSchema,
	'task.snapshot': TaskSnapshotPayloadSchema,
	'task.lease.renew': TaskLeaseRenewPayloadSchema,
	'task.lease': TaskLeasePayloadSchema,
	'task.state': TaskStateChangedPayloadSchema,
	'task.event': TaskEventPayloadSchema,
	'event.ack': EventAckPayloadSchema,
	'event.replay': EventReplayPayloadSchema,
	'approval.request': ApprovalRequestPayloadSchema,
	'approval.response': ApprovalResponsePayloadSchema,
	'capabilities.negotiate': CapabilitiesNegotiatePayloadSchema,
	'capabilities.result': CapabilitiesResultPayloadSchema,
	'provider.catalog.request': ProviderCatalogRequestSchema,
	'provider.catalog.response': ProviderCatalogResponseSchema,
	'provider.provision.request': ProviderProvisionRequestSchema,
	'provider.provision.result': ProviderProvisionResultSchema,
	'provider.revoke.request': ProviderRevokeRequestSchema,
	'provider.revoke.result': ProviderRevokeResultSchema,
	'provider.probe.request': ProviderProbeRequestSchema,
	'provider.probe.result': ProviderProbeResultSchema,
	'model.resolve.request': ModelResolveRequestSchema,
	'model.resolve.result': ModelResolveResultSchema,
	'device.revoke': DeviceRevokePayloadSchema,
	'device.revoke.result': DeviceRevokeResultSchema,
	error: ErrorPayloadSchema,
};

export function parseEnvelope(raw: unknown): Envelope {
	const env = EnvelopeSchema.parse(raw);
	const validator = payloadValidators[env.type];
	if (!validator) {
		throw new Error(`Unknown message type: ${env.type}`);
	}
	// Use the validated (stripped) payload so unknown capability keys cannot leak
	// into negotiateCapabilities and hard-fail older runners.
	const payload = validator.parse(env.payload);
	return { ...env, payload };
}

export function createEnvelope<T>(type: MessageType, payload: T, id?: string): Envelope {
	const validator = payloadValidators[type];
	if (!validator) {
		throw new Error(`Unknown message type: ${type}`);
	}
	const validated = validator.parse(payload);
	return {
		protocol: PROTOCOL_VERSION,
		type,
		id: id ?? crypto.randomUUID(),
		ts: Date.now(),
		payload: validated,
	};
}

export function negotiateCapabilities(
	requested: Partial<Capabilities>,
): { agreed: Capabilities; unsupported: string[] } {
	const unsupported: string[] = [];
	const agreed: Capabilities = { ...V1_CAPABILITIES };

	for (const [key, value] of Object.entries(requested)) {
		const known = Object.prototype.hasOwnProperty.call(V1_CAPABILITIES, key);
		// Ignore unknown keys so newer editors can request optional caps (e.g. git_push)
		// against older runners without hard-failing the task.
		if (!known) {
			continue;
		}
		if (value === true && !(V1_CAPABILITIES as Record<string, boolean>)[key]) {
			unsupported.push(key);
			(agreed as Record<string, boolean>)[key] = false;
		} else if (typeof value === 'boolean') {
			(agreed as Record<string, boolean>)[key] =
				value && (V1_CAPABILITIES as Record<string, boolean>)[key];
		}
	}

	return { agreed, unsupported };
}
