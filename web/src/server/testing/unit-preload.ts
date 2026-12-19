// Unit tests run outside a Worker, where `cloudflare:workers` does not exist.
// Stubbing it once here means a test file does not depend on another file
// having stubbed it first: Bun 1.5 no longer carries one file's module mock
// into the next. A test that needs real bindings sets its own mock.
import { mock } from 'bun:test';

mock.module('cloudflare:workers', () => ({ env: {}, waitUntil: () => undefined, DurableObject: class {} }));
