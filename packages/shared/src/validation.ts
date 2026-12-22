import { SENSITIVE_REQUEST_HEADERS } from "./constants.js";

function parseIpv4(host: string): [number, number, number, number] | null {
	const parts = host.split(".");
	if (parts.length !== 4) return null;
	const octets: number[] = [];
	for (const part of parts) {
		if (!/^(0|[1-9]\d{0,2})$/.test(part)) return null;
		const value = Number.parseInt(part, 10);
		if (value > 255) return null;
		octets.push(value);
	}
	return [octets[0], octets[1], octets[2], octets[3]];
}

function isPrivateIpv4([a, b]: [number, number, number, number]): boolean {
	// 0.0.0.0/8 (this network), 10.0.0.0/8 (RFC 1918), 127.0.0.0/8 (loopback)
	if (a === 0 || a === 10 || a === 127) return true;
	// 100.64.0.0/10 (RFC 6598 CGNAT / Tailscale / NetBird)
	if (a === 100 && b >= 64 && b <= 127) return true;
	// 169.254.0.0/16 (link-local / cloud metadata)
	if (a === 169 && b === 254) return true;
	// 172.16.0.0/12 (RFC 1918)
	if (a === 172 && b >= 16 && b <= 31) return true;
	// 192.168.0.0/16 (RFC 1918)
	if (a === 192 && b === 168) return true;
	return false;
}

function parseIpv6Groups(segment: string, allowIpv4Tail: boolean): number[] | null {
	if (segment === "") return [];
	const parts = segment.split(":");
	const groups: number[] = [];
	for (let i = 0; i < parts.length; i++) {
		const part = parts[i];
		if (allowIpv4Tail && i === parts.length - 1 && part.includes(".")) {
			const ipv4 = parseIpv4(part);
			if (!ipv4) return null;
			groups.push((ipv4[0] << 8) | ipv4[1], (ipv4[2] << 8) | ipv4[3]);
			continue;
		}
		if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
		groups.push(Number.parseInt(part, 16));
	}
	return groups;
}

function parseIpv6(host: string): number[] | null {
	const zoneIndex = host.indexOf("%");
	const addr = zoneIndex >= 0 ? host.slice(0, zoneIndex) : host;
	if (!addr.includes(":")) return null;

	const halves = addr.split("::");
	if (halves.length > 2) return null;

	if (halves.length === 1) {
		const groups = parseIpv6Groups(halves[0], true);
		return groups && groups.length === 8 ? groups : null;
	}

	const left = parseIpv6Groups(halves[0], false);
	const right = parseIpv6Groups(halves[1], true);
	if (!left || !right) return null;
	const missing = 8 - left.length - right.length;
	if (missing < 1) return null;
	return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function isPrivateIpv6(groups: number[]): boolean {
	const allZeroPrefix5 =
		groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0 && groups[4] === 0;

	// Unspecified (::) and loopback (::1)
	if (
		allZeroPrefix5 &&
		groups[5] === 0 &&
		groups[6] === 0 &&
		(groups[7] === 0 || groups[7] === 1)
	) {
		return true;
	}

	// IPv4-mapped IPv6 (::ffff:0:0/96) in both compressed and expanded forms
	if (allZeroPrefix5 && groups[5] === 0xffff) {
		return isPrivateIpv4([
			(groups[6] >> 8) & 0xff,
			groups[6] & 0xff,
			(groups[7] >> 8) & 0xff,
			groups[7] & 0xff,
		]);
	}

	// IPv4-translated (::ffff:0:0:0/96)
	if (
		groups[0] === 0 &&
		groups[1] === 0 &&
		groups[2] === 0 &&
		groups[3] === 0 &&
		groups[4] === 0xffff &&
		groups[5] === 0
	) {
		return isPrivateIpv4([
			(groups[6] >> 8) & 0xff,
			groups[6] & 0xff,
			(groups[7] >> 8) & 0xff,
			groups[7] & 0xff,
		]);
	}

	// Deprecated IPv4-compatible IPv6 (::/96)
	if (allZeroPrefix5 && groups[5] === 0) {
		return isPrivateIpv4([
			(groups[6] >> 8) & 0xff,
			groups[6] & 0xff,
			(groups[7] >> 8) & 0xff,
			groups[7] & 0xff,
		]);
	}

	// Link-local (fe80::/10) and unique local (fc00::/7)
	if ((groups[0] & 0xffc0) === 0xfe80 || (groups[0] & 0xfe00) === 0xfc00) {
		return true;
	}

	return false;
}

/**
 * Check if a hostname/IP resolves to a private/internal address.
 * Used to prevent SSRF attacks.
 */
export function isPrivateIp(hostname: string): boolean {
	const trimmed = hostname.trim().toLowerCase();
	const bare = trimmed.startsWith("[") && trimmed.endsWith("]") ? trimmed.slice(1, -1) : trimmed;
	const normalizedHost = bare.endsWith(".") ? bare.slice(0, -1) : bare;

	// Block localhost, *.localhost, and localhost.localdomain (with or without trailing dot)
	if (
		normalizedHost === "localhost" ||
		normalizedHost.endsWith(".localhost") ||
		normalizedHost === "localhost.localdomain" ||
		normalizedHost.endsWith(".localhost.localdomain")
	) {
		return true;
	}

	const ipv4 = parseIpv4(normalizedHost);
	if (ipv4) {
		return isPrivateIpv4(ipv4);
	}

	const ipv6 = parseIpv6(bare);
	if (ipv6) {
		return isPrivateIpv6(ipv6);
	}

	return false;
}

/**
 * Validate a target URL for proxying.
 * Returns error message if invalid, null if OK.
 */
export function validateProxyUrl(url: string): string | null {
	try {
		const parsed = new URL(url);
		if (!["http:", "https:"].includes(parsed.protocol)) {
			return `Unsupported protocol: ${parsed.protocol}`;
		}
		if (isPrivateIp(parsed.hostname)) {
			return `Blocked private IP: ${parsed.hostname}`;
		}
		return null;
	} catch {
		return "Invalid URL";
	}
}

/**
 * Strip sensitive headers from a headers record.
 * Returns a new object with sensitive headers removed.
 */
export function sanitizeHeaders(headers: Record<string, string>): Record<string, string> {
	const blocklist = new Set(SENSITIVE_REQUEST_HEADERS.map((h) => h.toLowerCase()));
	const result: Record<string, string> = {};
	for (const [key, value] of Object.entries(headers)) {
		if (!blocklist.has(key.toLowerCase())) {
			result[key] = value;
		}
	}
	return result;
}

/**
 * Generate an HMAC-SHA256 signature.
 * Uses Web Crypto API (works in both Node.js and CF Workers).
 */
export async function hmacSign(key: string, data: string): Promise<string> {
	const encoder = new TextEncoder();
	const cryptoKey = await crypto.subtle.importKey(
		"raw",
		encoder.encode(key),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"],
	);
	const signature = await crypto.subtle.sign("HMAC", cryptoKey, encoder.encode(data));
	return Array.from(new Uint8Array(signature))
		.map((b) => b.toString(16).padStart(2, "0"))
		.join("");
}

/**
 * Verify an HMAC-SHA256 signature.
 */
export async function hmacVerify(key: string, data: string, signature: string): Promise<boolean> {
	const expected = await hmacSign(key, data);
	// Constant-time comparison
	if (expected.length !== signature.length) return false;
	let result = 0;
	for (let i = 0; i < expected.length; i++) {
		result |= expected.charCodeAt(i) ^ signature.charCodeAt(i);
	}
	return result === 0;
}
