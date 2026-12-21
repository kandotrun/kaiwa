import { createMessage, hmacSign } from "@kaiwa/shared";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SignalingRoom } from "./signaling.js";

// Mock WebSocket
function createMockWebSocket(): WebSocket & { sentMessages: string[] } {
	const messages: string[] = [];
	return {
		send: vi.fn((data: string) => messages.push(data)),
		close: vi.fn(),
		sentMessages: messages,
		readyState: 1,
		addEventListener: vi.fn(),
		removeEventListener: vi.fn(),
		dispatchEvent: vi.fn(() => true),
		binaryType: "blob",
		bufferedAmount: 0,
		extensions: "",
		onclose: null,
		onerror: null,
		onmessage: null,
		onopen: null,
		protocol: "",
		url: "",
		CONNECTING: 0,
		OPEN: 1,
		CLOSING: 2,
		CLOSED: 3,
	} as unknown as WebSocket & { sentMessages: string[] };
}

// Mock DurableObjectState
function createMockState(): DurableObjectState {
	return {
		acceptWebSocket: vi.fn(),
		id: { toString: () => "test-id" },
	} as unknown as DurableObjectState;
}

describe("SignalingRoom", () => {
	let room: SignalingRoom;
	let state: DurableObjectState;
	const env = { API_SECRET: "test-api-secret", NODE_SECRET: "test-node-secret" };

	beforeEach(() => {
		state = createMockState();
		room = new SignalingRoom(state, env);
	});

	describe("fetch", () => {
		it("returns node list on /nodes endpoint", async () => {
			const req = new Request("http://internal/nodes");
			const res = await room.fetch(req);
			const body = await res.json();
			expect(Array.isArray(body)).toBe(true);
		});

		it("returns 426 for non-WebSocket requests", async () => {
			const req = new Request("http://internal/ws");
			const res = await room.fetch(req);
			expect(res.status).toBe(426);
		});
	});

	describe("webSocketMessage", () => {
		it("requires auth as first message", async () => {
			const ws = createMockWebSocket();
			const session = new Map();
			// Simulate sessions map by calling fetch first
			// We'll directly test by setting up the session
			(room as unknown as { sessions: Map<WebSocket, unknown> }).sessions.set(ws, {
				ws,
				isNode: false,
				authenticated: false,
				seenRequestIds: new Set(),
				requestTimestamps: [],
			});

			const msg = JSON.stringify(createMessage("proxy_request", { requestId: "abc" }));
			await room.webSocketMessage(ws, msg);

			expect(ws.send).toHaveBeenCalled();
			const sent = JSON.parse(ws.sentMessages[0]);
			expect(sent.type).toBe("error");
			expect(sent.payload.code).toBe("AUTH_REQUIRED");
		});

		it("rejects oversized messages", async () => {
			const ws = createMockWebSocket();
			(room as unknown as { sessions: Map<WebSocket, unknown> }).sessions.set(ws, {
				ws,
				isNode: false,
				authenticated: false,
				seenRequestIds: new Set(),
				requestTimestamps: [],
			});

			const bigData = "x".repeat(1024 * 1024 + 1);
			await room.webSocketMessage(ws, bigData);

			expect(ws.send).toHaveBeenCalled();
			const sent = JSON.parse(ws.sentMessages[0]);
			expect(sent.type).toBe("error");
			expect(sent.payload.code).toBe("MESSAGE_TOO_LARGE");
		});

		it("rejects malformed JSON", async () => {
			const ws = createMockWebSocket();
			(room as unknown as { sessions: Map<WebSocket, unknown> }).sessions.set(ws, {
				ws,
				isNode: false,
				authenticated: false,
				seenRequestIds: new Set(),
				requestTimestamps: [],
			});

			await room.webSocketMessage(ws, "not valid json{{{");

			expect(ws.send).toHaveBeenCalled();
			const sent = JSON.parse(ws.sentMessages[0]);
			expect(sent.type).toBe("error");
			expect(sent.payload.code).toBe("INVALID_MESSAGE");
		});

		it("authenticates client with valid credentials", async () => {
			const ws = createMockWebSocket();
			(room as unknown as { sessions: Map<WebSocket, unknown> }).sessions.set(ws, {
				ws,
				isNode: false,
				authenticated: false,
				seenRequestIds: new Set(),
				requestTimestamps: [],
			});

			const apiKey = "kw_test";
			const timestamp = Date.now();
			const signature = await hmacSign("test-api-secret", `${apiKey}:${timestamp}`);

			const msg = JSON.stringify(createMessage("auth", { apiKey, timestamp, signature }));
			await room.webSocketMessage(ws, msg);

			expect(ws.send).toHaveBeenCalled();
			const sent = JSON.parse(ws.sentMessages[0]);
			expect(sent.type).toBe("auth_ok");
		});

		it("rejects client with bad credentials", async () => {
			const ws = createMockWebSocket();
			(room as unknown as { sessions: Map<WebSocket, unknown> }).sessions.set(ws, {
				ws,
				isNode: false,
				authenticated: false,
				seenRequestIds: new Set(),
				requestTimestamps: [],
			});

			const msg = JSON.stringify(
				createMessage("auth", {
					apiKey: "kw_test",
					timestamp: Date.now(),
					signature: "bad-signature",
				}),
			);
			await room.webSocketMessage(ws, msg);

			const sent = JSON.parse(ws.sentMessages[0]);
			expect(sent.type).toBe("auth_error");
		});

		it("authenticates and registers node", async () => {
			const ws = createMockWebSocket();
			(room as unknown as { sessions: Map<WebSocket, unknown> }).sessions.set(ws, {
				ws,
				isNode: false,
				authenticated: false,
				seenRequestIds: new Set(),
				requestTimestamps: [],
			});

			const nodeId = "node-test-1";
			const psk = "my-pre-shared-key";
			const timestamp = Date.now();
			const data = `${nodeId}:${psk}:${timestamp}`;
			const signature = await hmacSign("test-node-secret", data);

			const msg = JSON.stringify(
				createMessage("node_register", {
					nodeId,
					preSharedKey: psk,
					timestamp,
					signature,
					country: "JP",
					ipType: "residential",
				}),
			);
			await room.webSocketMessage(ws, msg);

			const sent = JSON.parse(ws.sentMessages[0]);
			expect(sent.type).toBe("auth_ok");
			expect(sent.payload.nodeId).toBe(nodeId);

			// Check node is listed
			const nodesReq = new Request("http://internal/nodes");
			const nodesRes = await room.fetch(nodesReq);
			const nodes = (await nodesRes.json()) as Array<{ id: string }>;
			expect(nodes.some((n) => n.id === nodeId)).toBe(true);
		});

		it("returns error when no nodes available for proxy request", async () => {
			const ws = createMockWebSocket();
			(room as unknown as { sessions: Map<WebSocket, unknown> }).sessions.set(ws, {
				ws,
				isNode: false,
				authenticated: true,
				apiKey: "kw_test",
				seenRequestIds: new Set(),
				requestTimestamps: [],
			});

			const msg = JSON.stringify(
				createMessage("proxy_request", {
					requestId: "550e8400-e29b-41d4-a716-446655440000",
					method: "GET",
					url: "https://example.com",
					headers: {},
				}),
			);
			await room.webSocketMessage(ws, msg);

			const sent = JSON.parse(ws.sentMessages[0]);
			expect(sent.type).toBe("error");
			expect(sent.payload.code).toBe("NODE_NOT_FOUND");
		});
	});

	describe("webSocketClose", () => {
		it("removes session and node on close", async () => {
			const ws = createMockWebSocket();
			const sessions = (room as unknown as { sessions: Map<WebSocket, unknown> }).sessions;
			const nodes = (room as unknown as { nodes: Map<string, unknown> }).nodes;

			sessions.set(ws, {
				ws,
				isNode: true,
				nodeId: "node-1",
				authenticated: true,
				seenRequestIds: new Set(),
				requestTimestamps: [],
			});
			nodes.set("node-1", { id: "node-1", status: "online", lastSeen: Date.now() });

			await room.webSocketClose(ws);

			expect(sessions.has(ws)).toBe(false);
			expect(nodes.has("node-1")).toBe(false);
		});

		it("notifies waiting clients and clears pending requests when assigned node disconnects", async () => {
			const clientWs = createMockWebSocket();
			const nodeWs = createMockWebSocket();
			const sessions = (room as unknown as { sessions: Map<WebSocket, unknown> }).sessions;
			const nodes = (room as unknown as { nodes: Map<string, unknown> }).nodes;
			const pendingRequests = (room as unknown as { pendingRequests: Map<string, unknown> })
				.pendingRequests;

			sessions.set(clientWs, {
				ws: clientWs,
				isNode: false,
				authenticated: true,
				apiKey: "kw_client",
				seenRequestIds: new Set(),
				requestTimestamps: [],
			});
			sessions.set(nodeWs, {
				ws: nodeWs,
				isNode: true,
				nodeId: "node-1",
				authenticated: true,
				seenRequestIds: new Set(),
				requestTimestamps: [],
			});
			nodes.set("node-1", { id: "node-1", status: "online", lastSeen: Date.now() });

			const requestId = "550e8400-e29b-41d4-a716-446655440001";
			await room.webSocketMessage(
				clientWs,
				JSON.stringify(
					createMessage("proxy_request", {
						requestId,
						method: "GET",
						url: "https://example.com",
						headers: {},
					}),
				),
			);
			expect(pendingRequests.has(requestId)).toBe(true);
			expect(nodeWs.sentMessages).toHaveLength(1);

			await room.webSocketClose(nodeWs);

			expect(pendingRequests.has(requestId)).toBe(false);
			expect(clientWs.sentMessages).toHaveLength(1);
			const errMsg = JSON.parse(clientWs.sentMessages[0]);
			expect(errMsg.type).toBe("proxy_error");
			expect(errMsg.payload.requestId).toBe(requestId);
			expect(errMsg.payload.code).toBe("NODE_OFFLINE");
		});
	});

	describe("proxy response authorization and send failure cleanup", () => {
		it("rejects proxy_response and proxy_error spoofed by clients or unassigned nodes without dropping the pending request", async () => {
			const clientWs = createMockWebSocket();
			const attackerClientWs = createMockWebSocket();
			const assignedNodeWs = createMockWebSocket();
			const otherNodeWs = createMockWebSocket();
			const sessions = (room as unknown as { sessions: Map<WebSocket, unknown> }).sessions;
			const nodes = (room as unknown as { nodes: Map<string, unknown> }).nodes;

			sessions.set(clientWs, {
				ws: clientWs,
				isNode: false,
				authenticated: true,
				apiKey: "kw_victim",
				seenRequestIds: new Set(),
				requestTimestamps: [],
			});
			sessions.set(attackerClientWs, {
				ws: attackerClientWs,
				isNode: false,
				authenticated: true,
				apiKey: "kw_attacker",
				seenRequestIds: new Set(),
				requestTimestamps: [],
			});
			sessions.set(assignedNodeWs, {
				ws: assignedNodeWs,
				isNode: true,
				nodeId: "node-assigned",
				authenticated: true,
				seenRequestIds: new Set(),
				requestTimestamps: [],
			});
			nodes.set("node-assigned", {
				id: "node-assigned",
				status: "online",
				lastSeen: Date.now(),
			});

			const requestId = "550e8400-e29b-41d4-a716-446655440002";
			await room.webSocketMessage(
				clientWs,
				JSON.stringify(
					createMessage("proxy_request", {
						requestId,
						method: "GET",
						url: "https://example.com",
						headers: {},
					}),
				),
			);

			// Add a second node after routing so we know node-assigned owns requestId
			sessions.set(otherNodeWs, {
				ws: otherNodeWs,
				isNode: true,
				nodeId: "node-other",
				authenticated: true,
				seenRequestIds: new Set(),
				requestTimestamps: [],
			});
			nodes.set("node-other", { id: "node-other", status: "online", lastSeen: Date.now() });

			// Spoofed response from another client must be rejected
			await room.webSocketMessage(
				attackerClientWs,
				JSON.stringify(
					createMessage("proxy_response", {
						requestId,
						statusCode: 200,
						headers: {},
						body: "c3Bvb2ZlZA==",
					}),
				),
			);
			expect(clientWs.sentMessages).toHaveLength(0);
			expect(JSON.parse(attackerClientWs.sentMessages[0]).type).toBe("error");

			// Spoofed error from an unassigned node must also be rejected
			await room.webSocketMessage(
				otherNodeWs,
				JSON.stringify(
					createMessage("proxy_error", {
						requestId,
						code: "PROXY_REQUEST_FAILED",
						message: "spoofed",
					}),
				),
			);
			expect(clientWs.sentMessages).toHaveLength(0);
			expect(JSON.parse(otherNodeWs.sentMessages[0]).type).toBe("error");

			// The assigned node can still deliver the genuine response
			await room.webSocketMessage(
				assignedNodeWs,
				JSON.stringify(
					createMessage("proxy_response", {
						requestId,
						statusCode: 200,
						headers: { "content-type": "text/plain" },
						body: "b2s=",
					}),
				),
			);
			expect(clientWs.sentMessages).toHaveLength(1);
			const forwarded = JSON.parse(clientWs.sentMessages[0]);
			expect(forwarded.type).toBe("proxy_response");
			expect(forwarded.payload.body).toBe("b2s=");
		});

		it("cleans up pending request and notifies client if forwarding to node throws", async () => {
			const clientWs = createMockWebSocket();
			const brokenNodeWs = createMockWebSocket();
			brokenNodeWs.send = vi.fn(() => {
				throw new Error("socket closed");
			});
			const sessions = (room as unknown as { sessions: Map<WebSocket, unknown> }).sessions;
			const nodes = (room as unknown as { nodes: Map<string, unknown> }).nodes;
			const pendingRequests = (room as unknown as { pendingRequests: Map<string, unknown> })
				.pendingRequests;

			sessions.set(clientWs, {
				ws: clientWs,
				isNode: false,
				authenticated: true,
				apiKey: "kw_client",
				seenRequestIds: new Set(),
				requestTimestamps: [],
			});
			sessions.set(brokenNodeWs, {
				ws: brokenNodeWs,
				isNode: true,
				nodeId: "node-broken",
				authenticated: true,
				seenRequestIds: new Set(),
				requestTimestamps: [],
			});
			nodes.set("node-broken", {
				id: "node-broken",
				status: "online",
				lastSeen: Date.now(),
			});

			const requestId = "550e8400-e29b-41d4-a716-446655440003";
			await room.webSocketMessage(
				clientWs,
				JSON.stringify(
					createMessage("proxy_request", {
						requestId,
						method: "GET",
						url: "https://example.com",
						headers: {},
					}),
				),
			);

			expect(pendingRequests.has(requestId)).toBe(false);
			expect(clientWs.sentMessages).toHaveLength(1);
			const errMsg = JSON.parse(clientWs.sentMessages[0]);
			expect(errMsg.type).toBe("error");
			expect(errMsg.payload.code).toBe("NODE_OFFLINE");
			expect(errMsg.payload.requestId).toBe(requestId);
		});
	});
});
