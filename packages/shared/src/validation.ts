import { PRIVATE_IP_RANGES, SENSITIVE_REQUEST_HEADERS } from "./constants.js";

function parseIpv4MappedIpv6(bare: string): string | null {
	if (!bare.startsWith("::ffff:")) return null;
	const rest = bare.slice("::ffff:".length);
	if (/^\d{1,3}(\.\d{1,3}){3}$/.test(rest)) {
		return rest;
	}
	const match = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(rest);
	if (!match) return null;
	const high = Number.parseInt(match[1], 16);
	const low = Number.parseInt(match[2], 16);
	return `${(high >> 8) & 0xff}.${high & 0xff}.${(low >> 8) & 0xff}.${low & 0xff}`;
}

/**
 * Check if a hostname/IP resolves to a private/internal address.
 * Used to prevent SSRF attacks.
 */
export function isPrivateIp(hostname: string): boolean {
	const trimmed = hostname.trim().toLowerCase();
	const bare = trimmed.startsWith("[") && trimmed.endsWith("]") ? trimmed.slice(1, -1) : trimmed;
	const normalizedHost = bare.endsWith(".") ? bare.slice(0, -1) : bare;

	// Block IPv4-mapped IPv6 addresses (dotted or URL-normalized hex forms)
	const mappedIpv4 = parseIpv4MappedIpv6(bare);
	if (mappedIpv4) {
		return isPrivateIp(mappedIpv4);
	}

	// Block IPv6 loopback, unspecified (::), link-local (fe80::/10), and ULA (fc00::/7)
	if (bare.includes(":")) {
		const withoutZone = bare.split("%")[0];
		if (
			withoutZone === "::1" ||
			withoutZone === "::" ||
			/^(0{1,4}:){7}0{1,4}$/.test(withoutZone) ||
			/^(0{1,4}:){7}0{0,3}1$/.test(withoutZone)
		) {
			return true;
		}
		const firstGroup = withoutZone.split(":")[0];
		if (/^[0-9a-f]{1,4}$/.test(firstGroup)) {
			const value = Number.parseInt(firstGroup, 16);
			if ((value & 0xffc0) === 0xfe80 || (value & 0xfe00) === 0xfc00) {
				return true;
			}
		}
	}

	// Block localhost and *.localhost (with or without trailing dot)
	if (normalizedHost === "localhost" || normalizedHost.endsWith(".localhost")) {
		return true;
	}

	for (const range of PRIVATE_IP_RANGES) {
		if (bare.startsWith(range.prefix.toLowerCase())) {
			return true;
		}
	}
	// Block 0.0.0.0
	if (bare === "0.0.0.0") return true;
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
		return `Invalid URL: ${url}`;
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
