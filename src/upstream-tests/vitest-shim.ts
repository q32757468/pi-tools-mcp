import assert from "node:assert/strict";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import { inspect } from "node:util";

const IS_MOCK_FN = Symbol("IS_MOCK_FN");
const ASYMMETRIC_MATCHER = Symbol("ASYMMETRIC_MATCHER");

interface AsymmetricMatcher {
	readonly [ASYMMETRIC_MATCHER]: true;
	matches(actual: unknown): boolean;
	describe(): string;
}

function isAsymmetricMatcher(value: unknown): value is AsymmetricMatcher {
	return typeof value === "object" && value !== null && ASYMMETRIC_MATCHER in value;
}

function matchesAnyConstructor(ctor: unknown, actual: unknown): boolean {
	if (ctor === Number) return typeof actual === "number" || actual instanceof Number;
	if (ctor === String) return typeof actual === "string" || actual instanceof String;
	if (ctor === Boolean) return typeof actual === "boolean" || actual instanceof Boolean;
	if (ctor === Symbol) return typeof actual === "symbol";
	if (ctor === BigInt) return typeof actual === "bigint";
	if (ctor === Function) return typeof actual === "function";
	if (ctor === Array) return Array.isArray(actual);
	if (ctor === Object) return typeof actual === "object" && actual !== null;
	return typeof ctor === "function" && actual instanceof ctor;
}

export interface MockFn<TArgs extends any[] = any[], TReturn = any> {
	(...args: TArgs): TReturn;
	readonly [IS_MOCK_FN]: true;
	mock: {
		calls: TArgs[];
	};
	mockReturnValue(value: TReturn): this;
	mockReturnValueOnce(value: TReturn): this;
	mockImplementation(impl: (...args: TArgs) => TReturn): this;
	mockImplementationOnce(impl: (...args: TArgs) => TReturn): this;
	mockClear(): this;
}

function createMockFn<TArgs extends any[] = any[], TReturn = any>(
	defaultImpl?: (...args: TArgs) => TReturn,
): MockFn<TArgs, TReturn> {
	let permanentImpl: ((...args: TArgs) => TReturn) | undefined = defaultImpl;
	const onceQueue: Array<(...args: TArgs) => TReturn> = [];
	const calls: TArgs[] = [];

	const fn = function (this: unknown, ...args: TArgs): TReturn {
		calls.push(args);
		const impl = onceQueue.length > 0 ? onceQueue.shift()! : permanentImpl;
		return impl ? impl.apply(this, args) : (undefined as TReturn);
	} as MockFn<TArgs, TReturn>;

	Object.defineProperty(fn, IS_MOCK_FN, { value: true });
	fn.mock = { calls };
	fn.mockReturnValue = (value: TReturn) => {
		permanentImpl = () => value;
		return fn;
	};
	fn.mockReturnValueOnce = (value: TReturn) => {
		onceQueue.push(() => value);
		return fn;
	};
	fn.mockImplementation = (impl: (...args: TArgs) => TReturn) => {
		permanentImpl = impl;
		return fn;
	};
	fn.mockImplementationOnce = (impl: (...args: TArgs) => TReturn) => {
		onceQueue.push(impl);
		return fn;
	};
	fn.mockClear = () => {
		calls.length = 0;
		onceQueue.length = 0;
		return fn;
	};
	return fn;
}

interface SpyRestoreEntry {
	target: Record<PropertyKey, unknown>;
	key: PropertyKey;
	hadOwn: boolean;
	descriptor: PropertyDescriptor | undefined;
}

const activeSpies: SpyRestoreEntry[] = [];
const activeEnvStubs: Array<{ name: string; hadOwn: boolean; value: string | undefined }> = [];

export const vi = {
	fn<TFn extends (...args: any[]) => any = (...args: any[]) => any>(
		defaultImpl?: TFn,
	): MockFn<Parameters<TFn>, ReturnType<TFn>> {
		return createMockFn<Parameters<TFn>, ReturnType<TFn>>(defaultImpl);
	},
	spyOn<T extends Record<PropertyKey, any>, K extends keyof T>(target: T, key: K): MockFn {
		const hadOwn = Object.prototype.hasOwnProperty.call(target, key);
		const descriptor = Object.getOwnPropertyDescriptor(target, key);
		activeSpies.push({ target, key, hadOwn, descriptor });

		const original = target[key];
		const spy = createMockFn(
			typeof original === "function" ? (...args: any[]) => original.apply(target, args) : undefined,
		);
		Object.defineProperty(target, key, {
			configurable: true,
			writable: true,
			value: spy,
		});
		return spy;
	},
	restoreAllMocks(): void {
		while (activeSpies.length > 0) {
			const entry = activeSpies.pop()!;
			if (entry.hadOwn && entry.descriptor) {
				Object.defineProperty(entry.target, entry.key, entry.descriptor);
			} else {
				delete entry.target[entry.key];
			}
		}
	},
	stubEnv(name: string, value: string | undefined): void {
		const hadOwn = Object.prototype.hasOwnProperty.call(process.env, name);
		activeEnvStubs.push({ name, hadOwn, value: process.env[name] });
		if (value === undefined) {
			delete process.env[name];
		} else {
			process.env[name] = value;
		}
	},
	unstubAllEnvs(): void {
		while (activeEnvStubs.length > 0) {
			const entry = activeEnvStubs.pop()!;
			if (!entry.hadOwn || entry.value === undefined) {
				delete process.env[entry.name];
			} else {
				process.env[entry.name] = entry.value;
			}
		}
	},
};

function containsAsymmetricMatcher(value: unknown, seen = new Set<unknown>()): boolean {
	if (isAsymmetricMatcher(value)) return true;
	if (typeof value !== "object" || value === null || seen.has(value)) return false;
	seen.add(value);
	if (Array.isArray(value)) {
		return value.some((item) => containsAsymmetricMatcher(item, seen));
	}
	return Object.values(value).some((item) => containsAsymmetricMatcher(item, seen));
}

function deepEqualWithMatchers(a: unknown, b: unknown): boolean {
	if (isAsymmetricMatcher(b)) return b.matches(a);
	if (isAsymmetricMatcher(a)) return a.matches(b);
	if (!containsAsymmetricMatcher(a) && !containsAsymmetricMatcher(b)) {
		try {
			assert.deepStrictEqual(a, b);
			return true;
		} catch {
			return false;
		}
	}
	if (Object.is(a, b)) return true;
	if (typeof a !== "object" || a === null || typeof b !== "object" || b === null) return false;
	if (Array.isArray(a) || Array.isArray(b)) {
		if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
		return a.every((item, idx) => deepEqualWithMatchers(item, b[idx]));
	}
	const keysA = Object.keys(a);
	const keysB = Object.keys(b);
	if (keysA.length !== keysB.length) return false;
	return keysA.every(
		(key) =>
			Object.prototype.hasOwnProperty.call(b, key) &&
			deepEqualWithMatchers((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]),
	);
}

function deepEqual(a: unknown, b: unknown): boolean {
	return deepEqualWithMatchers(a, b);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function matchesSubset(actual: unknown, subset: unknown): boolean {
	if (isAsymmetricMatcher(subset)) {
		return subset.matches(actual);
	}
	if (subset === null || typeof subset !== "object") {
		return Object.is(actual, subset);
	}
	if (!isPlainRecord(actual)) return false;
	if (Array.isArray(subset)) {
		if (!Array.isArray(actual) || actual.length !== subset.length) return false;
		return subset.every((item, index) => matchesSubset(actual[index], item));
	}
	for (const [key, expectedValue] of Object.entries(subset)) {
		if (!(key in actual)) return false;
		if (!matchesSubset((actual as Record<string, unknown>)[key], expectedValue)) return false;
	}
	return true;
}

function getPropertyAtPath(target: unknown, pathKey: string): { found: boolean; value: unknown } {
	if (!isPlainRecord(target)) return { found: false, value: undefined };
	if (pathKey in target) {
		return { found: true, value: (target as Record<string, unknown>)[pathKey] };
	}
	const parts = pathKey.split(".");
	let current: unknown = target;
	for (const part of parts) {
		if (!isPlainRecord(current) || !(part in current)) {
			return { found: false, value: undefined };
		}
		current = (current as Record<string, unknown>)[part];
	}
	return { found: true, value: current };
}

function matchesErrorExpectation(thrown: unknown, expected?: string | RegExp | Error | (new (...args: any[]) => Error)): boolean {
	if (expected === undefined) return true;
	const message = thrown instanceof Error ? thrown.message : String(thrown);
	if (typeof expected === "string") {
		return message.includes(expected);
	}
	if (expected instanceof RegExp) {
		return expected.test(message);
	}
	if (expected instanceof Error) {
		return thrown instanceof Error && thrown.message === expected.message && thrown.name === expected.name;
	}
	return thrown instanceof expected;
}

function formatMessage(customMessage: string | undefined, detail: string): string {
	return customMessage ? `${customMessage}: ${detail}` : detail;
}

function assertMock(actual: unknown, message?: string): MockFn {
	assert.ok(typeof actual === "function" && IS_MOCK_FN in actual, formatMessage(message, "expected a vi.fn/vi.spyOn mock"));
	return actual as MockFn;
}

function buildMatchers(actual: unknown, negated: boolean, message?: string) {
	const check = (passed: boolean, passMsg: string, failMsg: string) => {
		assert.ok(negated ? !passed : passed, formatMessage(message, negated ? passMsg : failMsg));
	};

	return {
		toBe(expected: unknown) {
			if (!negated && !message) {
				assert.strictEqual(actual, expected);
				return;
			}
			check(
				Object.is(actual, expected),
				`expected ${inspect(actual)} not to be ${inspect(expected)}`,
				`expected ${inspect(actual)} to be ${inspect(expected)}`,
			);
		},
		toEqual(expected: unknown) {
			if (!negated && !message && !containsAsymmetricMatcher(expected)) {
				assert.deepStrictEqual(actual, expected);
				return;
			}
			check(
				deepEqual(actual, expected),
				`expected ${inspect(actual)} not to deeply equal ${inspect(expected)}`,
				`expected ${inspect(actual)} to deeply equal ${inspect(expected)}`,
			);
		},
		toContain(expected: unknown) {
			let hasMatch = false;
			if (typeof actual === "string") {
				hasMatch = actual.includes(String(expected));
			} else if (actual && typeof (actual as Iterable<unknown>)[Symbol.iterator] === "function") {
				for (const item of actual as Iterable<unknown>) {
					if (Object.is(item, expected) || deepEqual(item, expected)) {
						hasMatch = true;
						break;
					}
				}
			}
			check(
				hasMatch,
				`expected ${inspect(actual)} not to contain ${inspect(expected)}`,
				`expected ${inspect(actual)} to contain ${inspect(expected)}`,
			);
		},
		toMatch(pattern: RegExp | string) {
			const text = String(actual);
			const matched = typeof pattern === "string" ? text.includes(pattern) : pattern.test(text);
			check(
				matched,
				`expected ${inspect(actual)} not to match ${inspect(pattern)}`,
				`expected ${inspect(actual)} to match ${inspect(pattern)}`,
			);
		},
		toHaveLength(expectedLength: number) {
			const length = (actual as { length?: unknown })?.length;
			check(
				length === expectedLength,
				`expected length not to be ${expectedLength}`,
				`expected length ${inspect(length)} to be ${expectedLength}`,
			);
		},
		toBeDefined() {
			check(actual !== undefined, "expected value to be undefined", "expected value to be defined");
		},
		toBeUndefined() {
			check(actual === undefined, "expected value not to be undefined", `expected ${inspect(actual)} to be undefined`);
		},
		toBeGreaterThan(n: number) {
			const num = Number(actual);
			check(num > n, `expected ${inspect(actual)} not to be > ${n}`, `expected ${inspect(actual)} to be > ${n}`);
		},
		toBeGreaterThanOrEqual(n: number) {
			const num = Number(actual);
			check(num >= n, `expected ${inspect(actual)} not to be >= ${n}`, `expected ${inspect(actual)} to be >= ${n}`);
		},
		toBeLessThan(n: number) {
			const num = Number(actual);
			check(num < n, `expected ${inspect(actual)} not to be < ${n}`, `expected ${inspect(actual)} to be < ${n}`);
		},
		toBeInstanceOf(ctor: new (...args: any[]) => unknown) {
			check(
				actual instanceof ctor,
				`expected ${inspect(actual)} not to be instance of ${ctor.name}`,
				`expected ${inspect(actual)} to be instance of ${ctor.name}`,
			);
		},
		toHaveProperty(key: string, expectedValue?: unknown) {
			const hasExpectedValue = arguments.length >= 2;
			const lookup = getPropertyAtPath(actual, key);
			const matched = lookup.found && (!hasExpectedValue || deepEqual(lookup.value, expectedValue));
			check(
				matched,
				`expected ${inspect(actual)} not to have property ${inspect(key)}`,
				`expected ${inspect(actual)} to have property ${inspect(key)}${hasExpectedValue ? ` with value ${inspect(expectedValue)}` : ""}`,
			);
		},
		toMatchObject(subset: Record<string, unknown>) {
			check(
				matchesSubset(actual, subset),
				`expected ${inspect(actual)} not to match object ${inspect(subset)}`,
				`expected ${inspect(actual)} to match object ${inspect(subset)}`,
			);
		},
		toThrow(expected?: string | RegExp | Error | (new (...args: any[]) => Error)) {
			assert.ok(typeof actual === "function", formatMessage(message, "expected a function for toThrow"));
			let didThrow = false;
			let thrown: unknown;
			try {
				(actual as () => unknown)();
			} catch (error) {
				didThrow = true;
				thrown = error;
			}
			const matched = didThrow && matchesErrorExpectation(thrown, expected);
			check(
				matched,
				`expected function not to throw${expected ? ` matching ${inspect(expected)}` : ""}, got ${inspect(thrown)}`,
				didThrow
					? `expected thrown error ${inspect(thrown)} to match ${inspect(expected)}`
					: `expected function to throw${expected ? ` matching ${inspect(expected)}` : ""}, but it did not throw`,
			);
		},
		toHaveBeenCalled() {
			const mock = assertMock(actual, message);
			check(mock.mock.calls.length > 0, "expected mock not to have been called", "expected mock to have been called");
		},
		toHaveBeenCalledTimes(times: number) {
			const mock = assertMock(actual, message);
			check(
				mock.mock.calls.length === times,
				`expected mock not to have been called ${times} times`,
				`expected mock to have been called ${times} times, got ${mock.mock.calls.length}`,
			);
		},
		toHaveBeenCalledWith(...expectedArgs: unknown[]) {
			const mock = assertMock(actual, message);
			const matched = mock.mock.calls.some((callArgs) => deepEqual(callArgs, expectedArgs));
			check(
				matched,
				`expected mock not to have been called with ${inspect(expectedArgs)}`,
				`expected mock to have been called with ${inspect(expectedArgs)}, got ${inspect(mock.mock.calls)}`,
			);
		},
	};
}

function createExpect(actual: unknown, message?: string) {
	const base = buildMatchers(actual, false, message);
	return {
		...base,
		not: buildMatchers(actual, true, message),
		rejects: {
			async toThrow(expected?: string | RegExp | Error | (new (...args: any[]) => Error)) {
				let didReject = false;
				let reason: unknown;
				try {
					await actual;
				} catch (error) {
					didReject = true;
					reason = error;
				}
				assert.ok(didReject, formatMessage(message, "expected promise to reject, but it resolved"));
				assert.ok(
					matchesErrorExpectation(reason, expected),
					formatMessage(message, `expected rejection ${inspect(reason)} to match ${inspect(expected)}`),
				);
			},
			not: {
				async toThrow() {
					await actual;
				},
			},
		},
	};
}

export const expect = Object.assign(createExpect, {
	any(ctor: Function): AsymmetricMatcher {
		return {
			[ASYMMETRIC_MATCHER]: true,
			matches: (actual: unknown) => matchesAnyConstructor(ctor, actual),
			describe: () => `expect.any(${ctor.name || "Function"})`,
		};
	},
});

type TestFn = () => void | Promise<void>;

function runIt(name: string, fn: TestFn, options?: { skip?: boolean; timeout?: number }) {
	const nodeOpts: { skip?: boolean; timeout?: number } = {};
	if (options?.skip) nodeOpts.skip = true;
	if (options?.timeout !== undefined) nodeOpts.timeout = options.timeout;
	return it(name, nodeOpts, async () => {
		await fn();
	});
}

function formatCaseTitle(template: string, item: unknown): string {
	let formatted = template;
	if (item && typeof item === "object" && !Array.isArray(item)) {
		formatted = formatted.replace(/\$([a-zA-Z0-9_]+)/g, (_match, key: string) => {
			const record = item as Record<string, unknown>;
			return key in record ? String(record[key]) : `$${key}`;
		});
	}
	const args = Array.isArray(item) ? item : [item];
	let index = 0;
	formatted = formatted.replace(/%[sidjoO%]/g, (token) => {
		if (token === "%%") return "%";
		if (index >= args.length) return token;
		const val = args[index++];
		if (token === "%j") return JSON.stringify(val);
		return String(val);
	});
	return formatted;
}

type MutableTuple<T extends readonly any[]> = { -readonly [K in keyof T]: T[K] };

interface EachFn {
	<const T extends readonly [any, ...any[]]>(
		cases: readonly T[],
	): (
		titleTemplate: string,
		fn: (...args: MutableTuple<T>) => void | Promise<void>,
		timeout?: number,
	) => void;
	<const T>(
		cases: readonly T[],
	): (
		titleTemplate: string,
		fn: (arg: T) => void | Promise<void>,
		timeout?: number,
	) => void;
}

const eachImpl: EachFn = <T>(cases: readonly T[]) => {
	return (
		titleTemplate: string,
		fn: (...args: any[]) => void | Promise<void>,
		timeout?: number,
	) => {
		for (const item of cases) {
			const title = formatCaseTitle(titleTemplate, item);
			const callback = () => (Array.isArray(item) ? fn(...item) : fn(item));
			runIt(title, callback, { timeout });
		}
	};
};

export const test = Object.assign(
	(name: string, fn: TestFn, timeout?: number) => runIt(name, fn, { timeout }),
	{
		skipIf(condition: unknown) {
			return (name: string, fn: TestFn, timeout?: number) => runIt(name, fn, { skip: Boolean(condition), timeout });
		},
		runIf(condition: unknown) {
			return (name: string, fn: TestFn, timeout?: number) => runIt(name, fn, { skip: !condition, timeout });
		},
		each: eachImpl,
	},
);

export function canCreateSymlink(): boolean {
	if (process.platform !== "win32") return true;
	const probeDir = mkdtempSync(join(tmpdir(), "pi-symlink-probe-"));
	try {
		symlinkSync("missing", join(probeDir, "link"));
		return true;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException)?.code;
		if (code === "EPERM" || code === "EACCES") return false;
		throw error;
	} finally {
		rmSync(probeDir, { recursive: true, force: true });
	}
}

export { test as it };
export { after as afterAll, afterEach, before as beforeAll, beforeEach, describe };
