import assert from 'node:assert/strict';
import { createHmac, generateKeyPairSync, verify } from 'node:crypto';
import { describe, it } from 'node:test';
import { Effect, Layer, Option, Redacted } from 'effect';
import { TestClock } from 'effect/testing';
import {
	CryptoLayer,
	createAppJwt,
	importAppKey,
	parseSignatureHeader,
	verifyWebhookSignature,
} from './github.ts';

const TestLayer = Layer.mergeAll(CryptoLayer, TestClock.layer());
const run = <A, E>(eff: Effect.Effect<A, E, Layer.Success<typeof TestLayer>>) =>
	Effect.runPromise(eff.pipe(Effect.provide(TestLayer)));

describe('GitHub auth & webhook verification', () => {
	it('parses only well-formed sha256 signature headers', () => {
		const hex = 'ab'.repeat(32);
		assert.equal(Option.isSome(parseSignatureHeader(Option.some(`sha256=${hex}`))), true);
		assert.equal(
			Option.isSome(parseSignatureHeader(Option.some(`SHA256=${hex.toUpperCase()}`))),
			true,
		);
		for (const header of [
			Option.none(),
			Option.some('sha256=not-hex'),
			Option.some(`sha1=${'0'.repeat(40)}`),
		]) {
			assert.equal(Option.isNone(parseSignatureHeader(header)), true);
		}
	});

	it('verifies GitHub HMAC-SHA256 webhook signatures', async () => {
		const secret = Redacted.make('test-webhook-secret');
		const rawBody = new TextEncoder().encode('{"action":"opened"}');
		const tag = createHmac('sha256', Redacted.value(secret)).update(rawBody).digest();

		assert.equal(await run(verifyWebhookSignature(secret, rawBody, tag)), true);
		assert.equal(
			await run(verifyWebhookSignature(Redacted.make('wrong-secret'), rawBody, tag)),
			false,
		);
		assert.equal(
			await run(
				verifyWebhookSignature(
					secret,
					new TextEncoder().encode('{"action":"closed"}'),
					tag,
				),
			),
			false,
		);
	});

	it('signs valid RS256 GitHub App JWTs from both PKCS#1 and PKCS#8 PEM keys', async (t) => {
		const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
		const pkcs1Pem = privateKey.export({ type: 'pkcs1', format: 'pem' });
		const pkcs8Pem = privateKey.export({ type: 'pkcs8', format: 'pem' });

		for (const [name, pem] of [
			['PKCS#1', pkcs1Pem],
			['PKCS#8', pkcs8Pem],
			['escaped-newline PKCS#1', pkcs1Pem.replace(/\n/g, '\\n')],
		] as const) {
			await t.test(name, async () => {
				const token = await run(
					Effect.gen(function* () {
						yield* TestClock.setTime(1_700_000_000_000);
						const key = yield* importAppKey(Redacted.make(pem));
						const jwt = yield* createAppJwt('Iv23liTestClientId', key);
						return Redacted.value(jwt);
					}),
				);
				const [headerB64, payloadB64, sigB64] = token.split('.');
				assert.ok(headerB64 && payloadB64 && sigB64);

				assert.deepEqual(JSON.parse(Buffer.from(headerB64, 'base64url').toString('utf8')), {
					alg: 'RS256',
					typ: 'JWT',
				});
				assert.deepEqual(
					JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')),
					{
						iat: 1699999940,
						exp: 1700000540,
						iss: 'Iv23liTestClientId',
					},
				);
				assert.equal(
					verify(
						'RSA-SHA256',
						Buffer.from(`${headerB64}.${payloadB64}`),
						publicKey,
						Buffer.from(sigB64, 'base64url'),
					),
					true,
				);
			});
		}
	});
});
