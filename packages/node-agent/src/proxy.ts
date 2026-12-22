import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import {
	type ProxyRequest,
	type ProxyResponse,
	TIMEOUTS,
	isPrivateIp,
	sanitizeHeaders,
	validateProxyUrl,
} from "@kaiwa/shared";

class BlockedPrivateIpError extends Error {
	constructor() {
		super("Blocked: private IP address");
		this.name = "BlockedPrivateIpError";
	}
}

type LookupFn = (
	hostname: string,
	options: dns.LookupAllOptions,
	callback: (err: NodeJS.ErrnoException | null, addresses: dns.LookupAddress[]) => void,
) => void;

type LookupAllCallback = (
	err: NodeJS.ErrnoException | null,
	addresses: dns.LookupAddress[],
) => void;
type LookupSingleCallback = (
	err: NodeJS.ErrnoException | null,
	address: string,
	family: number,
) => void;

function createSafeLookup(resolveAll: LookupFn): http.RequestOptions["lookup"] {
	return ((
		hostname: string,
		options: dns.LookupOptions | LookupSingleCallback,
		callback?: LookupSingleCallback | LookupAllCallback,
	) => {
		const opts = typeof options === "function" ? {} : options;
		const cb = typeof options === "function" ? options : callback;
		if (!cb) return;

		resolveAll(hostname, { ...opts, all: true }, (err, addresses) => {
			if (opts.all) {
				const allCb = cb as LookupAllCallback;
				if (err) {
					allCb(err, []);
					return;
				}
				if (!addresses || addresses.length === 0) {
					allCb(new Error("No DNS addresses resolved") as NodeJS.ErrnoException, []);
					return;
				}
				if (addresses.some((entry) => isPrivateIp(entry.address))) {
					allCb(new BlockedPrivateIpError() as NodeJS.ErrnoException, []);
					return;
				}
				allCb(null, addresses);
				return;
			}

			const singleCb = cb as LookupSingleCallback;
			if (err) {
				singleCb(err, "", 4);
				return;
			}
			if (!addresses || addresses.length === 0) {
				singleCb(new Error("No DNS addresses resolved") as NodeJS.ErrnoException, "", 4);
				return;
			}
			if (addresses.some((entry) => isPrivateIp(entry.address))) {
				singleCb(new BlockedPrivateIpError() as NodeJS.ErrnoException, "", 4);
				return;
			}
			singleCb(null, addresses[0].address, addresses[0].family);
		});
	}) as http.RequestOptions["lookup"];
}

/**
 * ProxyServer handles HTTP requests on behalf of clients.
 *
 * Security:
 * - Blocks private/internal IPs (SSRF prevention), including resolved DNS targets
 * - Strips sensitive headers
 * - Does NOT store any proxied data
 * - Request timeout handling
 */
export class ProxyServer {
	private readonly safeLookup: http.RequestOptions["lookup"];

	constructor(lookupAll: LookupFn = (hostname, options, cb) => dns.lookup(hostname, options, cb)) {
		this.safeLookup = createSafeLookup(lookupAll);
	}

	async handleRequest(msg: ProxyRequest): Promise<ProxyResponse> {
		// Validate URL
		const urlError = validateProxyUrl(msg.url);
		if (urlError) {
			return {
				requestId: msg.requestId,
				statusCode: 403,
				headers: {},
				body: urlError,
			};
		}

		// Additional hostname check
		try {
			const parsed = new URL(msg.url);
			if (isPrivateIp(parsed.hostname)) {
				return {
					requestId: msg.requestId,
					statusCode: 403,
					headers: {},
					body: "Blocked: private IP address",
				};
			}
		} catch {
			return {
				requestId: msg.requestId,
				statusCode: 400,
				headers: {},
				body: "Invalid URL",
			};
		}

		// Sanitize request headers
		const sanitizedHeaders = sanitizeHeaders(msg.headers);

		try {
			const url = new URL(msg.url);
			const transport = url.protocol === "https:" ? https : http;

			return await new Promise<ProxyResponse>((resolve, reject) => {
				const timeout = setTimeout(() => {
					req.destroy();
					resolve({
						requestId: msg.requestId,
						statusCode: 504,
						headers: {},
						body: "Gateway timeout",
					});
				}, TIMEOUTS.PROXY_REQUEST);

				const req = transport.request(
					msg.url,
					{
						method: msg.method,
						headers: sanitizedHeaders,
						timeout: TIMEOUTS.PROXY_REQUEST,
						lookup: this.safeLookup,
					},
					(res) => {
						const chunks: Buffer[] = [];
						res.on("data", (chunk: Buffer) => chunks.push(chunk));
						res.on("end", () => {
							clearTimeout(timeout);
							const rawHeaders = res.headers as Record<string, string | string[] | undefined>;
							const responseHeaders: Record<string, string> = {};
							for (const [key, value] of Object.entries(rawHeaders)) {
								if (value !== undefined) {
									responseHeaders[key] = Array.isArray(value) ? value.join(", ") : value;
								}
							}
							resolve({
								requestId: msg.requestId,
								statusCode: res.statusCode ?? 500,
								headers: responseHeaders,
								body: Buffer.concat(chunks).toString("base64"),
							});
						});
						res.on("error", (err) => {
							clearTimeout(timeout);
							reject(err);
						});
					},
				);

				if (msg.body) {
					// Body is base64 encoded
					req.write(Buffer.from(msg.body, "base64"));
				}
				req.end();
				req.on("error", (err) => {
					clearTimeout(timeout);
					reject(err);
				});
			});
		} catch (err) {
			if (err instanceof BlockedPrivateIpError) {
				return {
					requestId: msg.requestId,
					statusCode: 403,
					headers: {},
					body: err.message,
				};
			}
			return {
				requestId: msg.requestId,
				statusCode: 502,
				headers: {},
				body: `Proxy error: ${err instanceof Error ? err.message : "Unknown error"}`,
			};
		}
	}
}
