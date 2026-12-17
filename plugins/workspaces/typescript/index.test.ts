import { expect, test } from "bun:test";
import { route, mcp, Workspace } from "./index";
const id = "8a790fb5-786c-48ef-9467-18c4a9941ad1";
test("explicit tasks never fall back across workspaces", async () => {
  expect(route({ steps: "Visit example.org" }).name).toBe("browser_propose");
  expect(route({ steps: "Calculate", native: true }).name).toBe(
    "virtual_mac_propose",
  );
  expect(route({ city: "Dallas", state: "TX" }).name).toBe(
    "find_freight_companies",
  );
  expect(route({ urls: ["https://example.org"], spreadsheet: true }).name).toBe(
    "cloud_research_propose",
  );
  expect(route({ app: "writer", content: "draft" }).name).toBe(
    "cloud_computer_propose",
  );
  expect(() => route({ urls: [], steps: "private" } as any)).toThrow();
  const ws = new Workspace({
    cloud: async () => {
      throw Error("wrong transport");
    },
  });
  await expect(ws.create({ steps: "local" })).rejects.toThrow("local");
});
test("event stream suppresses duplicate content and respects human intervention", async () => {
  const events = [
    { state: "running", cursor: "a" },
    { unchanged: true },
    { state: "awaiting_user", cursor: "b" },
    { state: "finished", untrustedPage: { excerpt: "test" } },
  ];
  const api = new Workspace({
    local: async (name, args) => {
      if (name === "browser_propose") return { job: id };
      if (name === "browser_wait") expect(["a", "b"]).toContain(args.after);
      return events.shift()!;
    },
  });
  const { job } = await api.create({ steps: "Visit example.org" });
  const seen = [];
  for await (const event of api.events(job!)) seen.push(event.state);
  expect(seen).toEqual(["running", "awaiting_user", "finished"]);
});
test("resume from stored handle, paginate, never retry writes", async () => {
  let count = 0;
  const api = new Workspace({
    cloud: async (_, args) =>
      args.offset
        ? { untrustedPages: [2] }
        : { nextOffset: 8, untrustedPages: [1] },
    local: mcp(async () => {
      count++;
      return { isError: true, content: [{ text: "uncertain" }] };
    }),
  });
  expect(await api.extract({ id, kind: "cloud_browser" })).toEqual([1, 2]);
  await expect(api.act({ id, kind: "browser" }, id, 1)).rejects.toThrow(
    "uncertain",
  );
  expect(count).toBe(1);
  expect(() => api.pause({ id, kind: "cloud_computer" })).toThrow();
});

test("patches omit repeated text and describe removed controls", async () => {
  const page = {
    revision: "a",
    excerpt: "Example",
    controls: [
      { index: 0, label: "About" },
      { index: 1, label: "Search" },
    ],
  };
  const ws = new Workspace({
    local: async () => ({
      untrustedPage: {
        ...page,
        revision: "b",
        controls: page.controls.slice(0, 1),
      },
    }),
  });
  expect(
    await ws.changes({ id, kind: "browser" }, { untrustedPage: page }),
  ).toEqual({
    untrustedPatch: { base: "a", revision: "b", length: 1, controls: [] },
  });
});

test("aborting during a cloud delay stops the next read", async () => {
  const signal = new AbortController();
  let calls = 0;
  const api = new Workspace({
    cloud: async () => {
      calls++;
      return { state: "running" };
    },
  });
  const stream = api.events({ kind: "cloud_browser", id }, signal.signal);
  await stream.next();
  const next = stream.next();
  signal.abort();
  expect((await next).done).toBe(true);
  expect(calls).toBe(1);
});

test("memory uses the library connection and never falls back to note writes", async () => {
  const tools: string[] = [];
  const ws = new Workspace({
    cloud: async (name, args) => {
      tools.push(name);
      if (name === "remember") throw Error("disabled");
      return args;
    },
  });
  expect(await ws.context("Launch", "Eavesy")).toEqual({
    query: "Launch",
    project: "Eavesy",
  });
  await expect(ws.remember("Launch", "decision", "Friday")).rejects.toThrow(
    "disabled",
  );
  expect(tools).toEqual(["agent_context", "remember"]);
});
