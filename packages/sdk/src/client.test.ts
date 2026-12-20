import { LIMITS } from "@kaiwa/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KaiwaClient } from "./client.js";

describe("KaiwaClient", () => {
	describe("constructor", () => {
		it("creates client with required options", () => {
			const client = new KaiwaClient({
				apiKey: "kw_test",
				apiSecret: "secret",
			});
			expect(client.state).toBe("disconnected");
			client.close();
		});

		it("creates client with custom options", () => {
			const client = new KaiwaClient({
				apiKey: "kw_test",
				apiSecret: "secret",
				relayUrl: "wss://custom.relay.com/ws",
				timeout: 60000,
				autoReconnect: false,
			});
			expect(client.state).toBe("disconnected");
			client.close();
		});
	});

	describe("state management", () => {
		it("starts in disconnected state", () => {
			const client = new KaiwaClient({
				apiKey: "kw_test",
				apiSecret: "secret",
			});
			expect(client.state).toBe("disconnected");
			client.close();
		});

		it("returns to disconnected state after close", () => {
			const client = new KaiwaClient({
				apiKey: "kw_test",
				apiSecret: "secret",
			});
			client.close();
			expect(client.state).toBe("disconnected");
		});
	});

	describe("close", () => {
		it("can be called multiple times safely", () => {
			const client = new KaiwaClient({
				apiKey: "kw_test",
				apiSecret: "secret",
			});
			client.close();
			client.close();
			client.close();
			expect(client.state).toBe("disconnected");
		});
	});

	describe("fetch", () => {
		it("throws when WebSocket is not available", async () => {
			// Mock WebSocket to fail connection
			const origWS = globalThis.WebSocket;
			globalThis.WebSocket = class MockWS {
				static CONNECTING = 0;
				static OPEN = 1;
				static CLOSING = 2;
				static CLOSED = 3;
				readyState = 3;
				close = vi.fn();
				send = vi.fn();
				addEventListener = vi.fn((event: string, handler: (ev: unknown) => void) => {
					if (event === "error") {
						setTimeout(() => handler(new Event("error")), 10);
					}
				});
				removeEventListener = vi.fn();
			} as unknown as typeof WebSocket;

			const client = new KaiwaClient({
				apiKey: "kw_test",
				apiSecret: "secret",
				relayUrl: "wss://nonexistent.example.com/ws",
				autoReconnect: false,
			});

			await expect(client.fetch("https://example.com")).rejects.toThrow();

			client.close();
			globalThis.WebSocket = origWS;
		});

		it("encodes UTF-8 strings, sliced Uint8Array views, large ArrayBuffers, and URLSearchParams", async () => {
			const origWS = globalThis.WebSocket;
			const sentPayloads: Array<{ type: string; payload: Record<string, unknown> }> = [];

			globalThis.WebSocket = class MockOpenWS {
				static CONNECTING = 0;
				static OPEN = 1;
				static CLOSING = 2;
				static CLOSED = 3;
				readyState = 1;
				private listeners = new Map<string, Array<(ev: unknown) => void>>();
				close = vi.fn();
				addEventListener = vi.fn((event: string, handler: (ev: unknown) => void) => {
					const list = this.listeners.get(event) ?? [];
					list.push(handler);
					this.listeners.set(event, list);
					if (event === "open") {
						queueMicrotask(() => handler(new Event("open")));
					}
				});
				removeEventListener = vi.fn();
				send = vi.fn((raw: string) => {
					const parsed = JSON.parse(raw) as { type: string; payload: Record<string, unknown> };
					sentPayloads.push(parsed);
					if (parsed.type === "auth") {
						this.emit("message", {
							data: JSON.stringify({ type: "auth_ok", payload: {}, timestamp: Date.now() }),
						});
					} else if (parsed.type === "proxy_request") {
						this.emit("message", {
							data: JSON.stringify({
								type: "proxy_response",
								payload: {
									requestId: parsed.payload.requestId,
									statusCode: 200,
									headers: { "content-type": "text/plain" },
									body: btoa("ok"),
								},
								timestamp: Date.now(),
							}),
						});
					}
				});

				private emit(event: string, data: unknown) {
					for (const handler of this.listeners.get(event) ?? []) {
						handler(data);
					}
				}
			} as unknown as typeof WebSocket;

			const client = new KaiwaClient({
				apiKey: "kw_test",
				apiSecret: "secret",
				relayUrl: "wss://mock.example.com/ws",
				autoReconnect: false,
			});

			try {
				const decodeBase64 = (value: string) =>
					Uint8Array.from(atob(value), (c) => c.charCodeAt(0));
				const decodeUtf8 = (value: string) => new TextDecoder().decode(decodeBase64(value));

				const utf8Text = JSON.stringify({ message: "こんにちは世界 👋" });
				const utf8Res = await client.fetch("https://example.jp/api", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: utf8Text,
				});
				expect(utf8Res.status).toBe(200);
				const utf8Req = sentPayloads.filter((m) => m.type === "proxy_request").at(-1);
				expect(typeof utf8Req?.payload.body).toBe("string");
				expect(decodeUtf8(utf8Req?.payload.body as string)).toBe(utf8Text);

				const backing = new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7]);
				const slice = backing.subarray(2, 6);
				await client.fetch("https://example.jp/bytes", {
					method: "POST",
					body: slice,
				});
				const sliceReq = sentPayloads.filter((m) => m.type === "proxy_request").at(-1);
				expect(decodeBase64(sliceReq?.payload.body as string)).toEqual(
					new Uint8Array([2, 3, 4, 5]),
				);

				const large = new Uint8Array(150 * 1024);
				for (let i = 0; i < large.length; i++) {
					large[i] = i & 0xff;
				}
				await client.fetch("https://example.jp/large", {
					method: "POST",
					body: large.buffer,
				});
				const largeReq = sentPayloads.filter((m) => m.type === "proxy_request").at(-1);
				expect(decodeBase64(largeReq?.payload.body as string)).toEqual(large);

				const params = new URLSearchParams({ q: "東京", page: "1" });
				await client.fetch("https://example.jp/form", {
					method: "POST",
					body: params,
				});
				const paramsReq = sentPayloads.filter((m) => m.type === "proxy_request").at(-1);
				expect(decodeUtf8(paramsReq?.payload.body as string)).toBe(params.toString());
				expect((paramsReq?.payload.headers as Record<string, string>)["content-type"]).toBe(
					"application/x-www-form-urlencoded;charset=UTF-8",
				);

				const blob = new Blob(["日本語Blob"], { type: "text/plain;charset=utf-8" });
				await client.fetch("https://example.jp/blob", {
					method: "POST",
					body: blob,
				});
				const blobReq = sentPayloads.filter((m) => m.type === "proxy_request").at(-1);
				expect(decodeUtf8(blobReq?.payload.body as string)).toBe("日本語Blob");
				expect((blobReq?.payload.headers as Record<string, string>)["content-type"]).toBe(
					"text/plain;charset=utf-8",
				);

				await client.fetch("https://example.jp/blob-custom", {
					method: "POST",
					headers: { "Content-Type": "application/octet-stream" },
					body: blob,
				});
				const customReq = sentPayloads.filter((m) => m.type === "proxy_request").at(-1);
				expect((customReq?.payload.headers as Record<string, string>)["content-type"]).toBe(
					"application/octet-stream",
				);

				await expect(
					client.fetch("https://example.jp/unsupported", {
						method: "POST",
						body: new FormData(),
					}),
				).rejects.toThrow(TypeError);

				let releaseBlob!: () => void;
				const slowBlob = new Blob(["late"]);
				vi.spyOn(slowBlob, "arrayBuffer").mockImplementation(
					() =>
						new Promise<ArrayBuffer>((resolve) => {
							releaseBlob = () => resolve(new Uint8Array([1, 2, 3]).buffer);
						}),
				);
				const pendingSlow = client.fetch("https://example.jp/slow-blob", {
					method: "POST",
					body: slowBlob,
				});
				await new Promise((resolve) => setTimeout(resolve, 10));
				client.close();
				releaseBlob();
				await expect(pendingSlow).rejects.toThrow("Client closed");
			} finally {
				client.close();
				globalThis.WebSocket = origWS;
			}
		});

		it("enforces MAX_PENDING_REQUESTS for concurrent requests", async () => {
			const origWS = globalThis.WebSocket;
			let proxySent = 0;

			globalThis.WebSocket = class MockHungWS {
				static CONNECTING = 0;
				static OPEN = 1;
				static CLOSING = 2;
				static CLOSED = 3;
				readyState = 1;
				private listeners = new Map<string, Array<(ev: unknown) => void>>();
				close = vi.fn();
				addEventListener = vi.fn((event: string, handler: (ev: unknown) => void) => {
					const list = this.listeners.get(event) ?? [];
					list.push(handler);
					this.listeners.set(event, list);
					if (event === "open") {
						queueMicrotask(() => handler(new Event("open")));
					}
				});
				removeEventListener = vi.fn();
				send = vi.fn((raw: string) => {
					const parsed = JSON.parse(raw) as { type: string };
					if (parsed.type === "auth") {
						for (const handler of this.listeners.get("message") ?? []) {
							handler({
								data: JSON.stringify({ type: "auth_ok", payload: {}, timestamp: Date.now() }),
							});
						}
					} else if (parsed.type === "proxy_request") {
						proxySent++;
					}
				});
			} as unknown as typeof WebSocket;

			const client = new KaiwaClient({
				apiKey: "kw_test",
				apiSecret: "secret",
				relayUrl: "wss://mock.example.com/ws",
				timeout: 5000,
				autoReconnect: false,
			});

			try {
				const attempts = Array.from({ length: LIMITS.MAX_PENDING_REQUESTS + 1 }, (_, i) =>
					client.fetch(`https://example.jp/item/${i}`).catch((err: Error) => err),
				);
				// Wait a tick for the overflow request to reject while the first 100 remain pending
				await new Promise((resolve) => setTimeout(resolve, 20));
				expect(proxySent).toBe(LIMITS.MAX_PENDING_REQUESTS);
				client.close();
				const results = await Promise.all(attempts);
				const overflowErrors = results.filter(
					(r): r is Error => r instanceof Error && r.message === "Too many pending requests",
				);
				expect(overflowErrors).toHaveLength(1);
			} finally {
				client.close();
				globalThis.WebSocket = origWS;
			}
		});
	});
});
