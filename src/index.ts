import { Config, ConfigProvider, Effect, Layer, Logger, References } from 'effect';
import { FetchHttpClient, HttpEffect } from 'effect/http';
import { CryptoLayer, GitHub } from './github.ts';
import type { JobEncoded } from './model.ts';
import { JobQueue, consumeBatch } from './queue.ts';
import { ClaStore } from './store.ts';
import { handleWebhookRequest } from './webhook.ts';

export interface WorkerEnv {
	readonly DB: D1Database;
	readonly QUEUE: Queue<JobEncoded>;
	readonly GITHUB_APP_CLIENT_ID: string;
	readonly GITHUB_APP_PRIVATE_KEY: string;
	readonly GITHUB_WEBHOOK_SECRET: string;
	readonly ALLOWLIST?: string;
	readonly PRIVACY_NOTICE_URL?: string;
	readonly LOG_LEVEL?: string;
}

const MinimumLogLevelLayer = Layer.effect(
	References.MinimumLogLevel,
	Config.LogLevel('LOG_LEVEL').pipe(Config.withDefault('Info')),
);

const baseLayer = (env: WorkerEnv) =>
	Layer.mergeAll(
		Logger.layer([Logger.withLeveledConsole(Logger.formatStructured)]),
		MinimumLogLevelLayer,
		CryptoLayer,
	).pipe(Layer.provideMerge(ConfigProvider.layer(ConfigProvider.fromUnknown(env))));

const ingressLayer = (env: WorkerEnv) =>
	JobQueue.layer(env.QUEUE).pipe(Layer.provideMerge(baseLayer(env)));

const consumerLayer = (env: WorkerEnv, fetchFn = globalThis.fetch) =>
	Layer.mergeAll(
		GitHub.layer.pipe(
			Layer.provide(FetchHttpClient.layer),
			Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetchFn)),
		),
		ClaStore.layer(env.DB),
		JobQueue.layer(env.QUEUE),
	).pipe(Layer.provideMerge(baseLayer(env)));

export const handleWebhook = (request: Request, env: WorkerEnv) =>
	HttpEffect.toWebHandler(
		handleWebhookRequest.pipe(
			// toWebHandler answers any failure with a silent 500, so log the cause first.
			Effect.tapCause((cause) => Effect.logError('Failed to handle webhook', cause)),
			Effect.withSpan('handleWebhook'),
			Effect.provide(ingressLayer(env)),
		),
	)(request);

export const handleQueue = (
	batch: MessageBatch<unknown>,
	env: WorkerEnv,
	fetchFn?: typeof globalThis.fetch,
) => Effect.runPromise(consumeBatch(batch).pipe(Effect.provide(consumerLayer(env, fetchFn))));

export default {
	fetch: handleWebhook,
	// Wrap handleQueue so Cloudflare Workers does not pass ExecutionContext as fetchFn.
	queue: (batch: MessageBatch<unknown>, env: WorkerEnv) => handleQueue(batch, env),
};
