import { describe, expect, test } from "bun:test";
import { scanRpcJson } from "../src/modes/rpc/rpc-frame";

describe("RPC pre-JSON structural scanner", () => {
	test("rejects literal and escaped duplicate keys", () => {
		expect(() => scanRpcJson('{"type":"get_state","type":"get_state"}')).toThrow();
		expect(() => scanRpcJson('{"type":"get_state","\\u0074ype":"get_state"}')).toThrow();
	});
	test("bounds nesting and tokens", () => {
		expect(() => scanRpcJson(`${"[".repeat(66)}0${"]".repeat(66)}`)).toThrow(/depth/);
		expect(() => scanRpcJson(`[${Array.from({ length: 250_001 }, () => "0").join(",")}]`)).toThrow(/token/);
	});
	test("rejects malformed JSON and accepts valid frames", () => {
		expect(() => scanRpcJson('{"type":"get_state",}')).toThrow();
		expect(() => scanRpcJson('{"type":"get_state"}')).not.toThrow();
	});
});
