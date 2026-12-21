import { type ProxyResponse, type WsMessage, createMessage } from "@kaiwa/shared";
import { describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { ProxyAgent } from "./agent.js";

function createMockAgentSocket() {
	const sent: string[] = [];
	const socket = {
		readyState: WebSocket.OPEN,
		send: vi.fn((data: string) => {
			sent.push(data);
		}),
		close: vi.fn(),
		sent,
	};
	return socket as unknown as WebSocket & { sent: string[] };
}

describe("ProxyAgent", () => {
	it("drops in-flight proxy_response and proxy_error when the socket is replaced after reconnect", async () => {
		const agent = new ProxyAgent({
			relayUrl: "ws://localhost:8787/ws",
			nodeId: "node-test-1",
			preSharedKey: "test-pre-shared-key-1234",
			nodeSecret: "test-node-secret",
		});

		let resolveSuccess!: (res: ProxyResponse) => void;
		let rejectFailure!: (err: Error) => void;

		const handleRequest = vi
			.fn()
			.mockImplementationOnce(
				() =>
					new Promise<ProxyResponse>((resolve) => {
						resolveSuccess = resolve;
					}),
			)
			.mockImplementationOnce(
				() =>
					new Promise<ProxyResponse>((_resolve, reject) => {
						rejectFailure = reject;
					}),
			);

		const internals = agent as unknown as {
			ws: WebSocket | null;
			proxyServer: { handleRequest: typeof handleRequest };
			handleMessage: (msg: WsMessage, ws: WebSocket) => Promise<void>;
		};
		internals.proxyServer = { handleRequest };

		const oldWs = createMockAgentSocket();
		const newWs = createMockAgentSocket();
		internals.ws = oldWs;

		const req1Id = "550e8400-e29b-41d4-a716-446655440010";
		const req2Id = "550e8400-e29b-41d4-a716-446655440011";

		const p1 = internals.handleMessage(
			createMessage("proxy_request", {
				requestId: req1Id,
				method: "GET",
				url: "https://example.com/1",
				headers: {},
			}),
			oldWs,
		);
		const p2 = internals.handleMessage(
			createMessage("proxy_request", {
				requestId: req2Id,
				method: "GET",
				url: "https://example.com/2",
				headers: {},
			}),
			oldWs,
		);

		// Simulate disconnect and reconnect onto a brand-new WebSocket instance
		(oldWs as unknown as { readyState: number }).readyState = WebSocket.CLOSED;
		internals.ws = newWs;

		resolveSuccess({
			requestId: req1Id,
			statusCode: 200,
			headers: { "content-type": "text/plain" },
			body: "c3RhbGU=",
		});
		rejectFailure(new Error("stale failure"));
		await Promise.all([p1, p2]);

		// Neither oldWs nor reconnected newWs should receive the stale response or error
		expect(oldWs.sent).toHaveLength(0);
		expect(newWs.sent).toHaveLength(0);

		// A fresh request received on newWs still sends its response on newWs
		const req3Id = "550e8400-e29b-41d4-a716-446655440012";
		handleRequest.mockResolvedValueOnce({
			requestId: req3Id,
			statusCode: 200,
			headers: {},
			body: "ZnJlc2g=",
		});
		await internals.handleMessage(
			createMessage("proxy_request", {
				requestId: req3Id,
				method: "GET",
				url: "https://example.com/3",
				headers: {},
			}),
			newWs,
		);
		expect(newWs.sent).toHaveLength(1);
		const delivered = JSON.parse(newWs.sent[0]);
		expect(delivered.type).toBe("proxy_response");
		expect(delivered.payload.requestId).toBe(req3Id);
		expect(delivered.payload.body).toBe("ZnJlc2g=");
	});
});
