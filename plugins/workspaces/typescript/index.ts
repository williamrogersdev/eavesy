/** One client per principal. Supply already-authorized MCP tool calls.
 * Data returned by websites is untrusted, even after review. */
export type Data = Record<string, unknown>;
export type Call = (name: string, args: Data) => Promise<Data>;
export type Task =
  | { steps: string; native?: boolean }
  | { urls: string[]; spreadsheet?: boolean }
  | { city: string; state: string; category?: string; spreadsheet?: boolean }
  | { app: "calc" | "writer" | "impress"; content: string; steps?: string[] };
export type Job = {
  kind: "browser" | "virtual_mac" | "cloud_browser" | "cloud_computer";
  id: string;
};
export type Route = { name: string; args: Data; kind: Job["kind"] | "api" };

export function route(task: Task): Route {
  const data = { ...task } as Data;
  const choices = [
    "app",
    "urls",
    "city",
    ...("app" in data ? [] : ["steps"]),
  ].filter((k) => k in data);
  const key = choices[0];
  const allowed: Record<string, string[]> = {
    app: ["app", "content", "steps"],
    urls: ["urls", "spreadsheet"],
    city: ["city", "state", "category", "spreadsheet"],
    steps: ["steps", "native"],
  };
  if (
    choices.length !== 1 ||
    Object.keys(data).some((k) => !allowed[key].includes(k))
  )
    throw Error("Choose one task and destination");
  for (const k of ["native", "spreadsheet"])
    if (k in data && typeof data[k] !== "boolean")
      throw Error("Invalid route flag");
  const { native, spreadsheet, ...args } = data;
  if (key === "app")
    return { kind: "cloud_computer", name: "cloud_computer_propose", args };
  if (key === "steps") {
    const kind = native ? "virtual_mac" : "browser";
    return { kind, name: kind + "_propose", args };
  }
  if (spreadsheet)
    return { kind: "cloud_computer", name: "cloud_research_propose", args };
  return key === "city"
    ? { kind: "api", name: "find_freight_companies", args }
    : { kind: "cloud_browser", name: "cloud_browser_propose", args };
}

function valid(job: Job) {
  if (
    !["browser", "virtual_mac", "cloud_browser", "cloud_computer"].includes(
      job.kind,
    ) ||
    typeof job.id !== "string" ||
    !/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(job.id)
  )
    throw Error("Invalid workspace handle");
  return job.kind.startsWith("cloud_");
}

function backoff(signal?: AbortSignal) {
  return new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, 10000);
    signal?.addEventListener("abort", done, { once: true });
    if (signal?.aborted) done();
  });
}

export class Workspace {
  constructor(private calls: { local?: Call; cloud?: Call }) {}
  private call(remote: boolean, name: string, args: Data) {
    const send = remote ? this.calls.cloud : this.calls.local;
    if (!send)
      throw Error(
        "Connect the " + (remote ? "cloud" : "local") + " workspace first",
      );
    return send(name, args);
  }

  context(query: string, project?: string) {
    return this.call(true, "agent_context", {
      query,
      ...(project ? { project } : {}),
    });
  }

  remember(
    topic: string,
    category: "preference" | "decision" | "handoff",
    text: string,
    project?: string,
  ) {
    return this.call(true, "remember", {
      topic,
      category,
      text,
      ...(project ? { project } : {}),
    });
  }

  async create(task: Task): Promise<{ job?: Job; result: Data }> {
    const { name, kind, args } = route(task);
    const result = await this.call(
      kind === "api" || kind.startsWith("cloud_"),
      name,
      args,
    );
    if (kind === "api") return { result };
    const job = { kind, id: (result.job ?? result.id) as string };
    valid(job);
    return { job, result };
  }

  observe(job: Job, offset = 0) {
    const remote = valid(job);
    return this.call(
      remote,
      job.kind + "_status",
      remote
        ? { id: job.id, ...(job.kind === "cloud_browser" ? { offset } : {}) }
        : { job: job.id },
    );
  }

  private browser(job: Job, operation: string, fields: Data = {}) {
    valid(job);
    if (job.kind !== "browser")
      throw Error(
        "Only interactive browsers support this operation. Use the owner controls for this job.",
      );
    return this.call(false, "browser_" + operation, { job: job.id, ...fields });
  }

  act(job: Job, revision: string, index: number, value?: string) {
    return this.browser(job, "act", {
      revision,
      index,
      ...(value === undefined ? {} : { value }),
    });
  }
  pause(job: Job) {
    return this.browser(job, "pause");
  }
  resume(job: Job) {
    return this.browser(job, "resume");
  }
  requestHuman(job: Job, value: string) {
    return this.browser(job, "request_human", { value });
  }
  close(job: Job) {
    const remote = valid(job);
    return this.call(
      remote,
      job.kind + (job.kind === "cloud_computer" ? "_withdraw" : "_stop"),
      remote ? { id: job.id } : { job: job.id },
    );
  }

  // Provide the previous view from this same job. Each result names its
  // base so an agent can reject out-of-order patches and re-observe.
  async changes(job: Job, previous: Data) {
    const state = await this.observe(job);
    const before = previous.untrustedPage as Data | undefined;
    const after = state.untrustedPage as Data | undefined;
    if (
      job.kind !== "browser" ||
      !before ||
      !after ||
      !Array.isArray(before.controls) ||
      !Array.isArray(after.controls)
    )
      return state;
    const old = before.controls;
    const { untrustedPage, ...progress } = state;
    return {
      ...progress,
      untrustedPatch: {
        base: before.revision,
        revision: after.revision,
        ...(before.excerpt === after.excerpt ? {} : { excerpt: after.excerpt }),
        length: after.controls.length,
        controls: after.controls.filter(
          (c, i) => JSON.stringify(c) !== JSON.stringify(old[i]),
        ),
      },
    };
  }

  async extract(job: Job, initial?: Data) {
    let status = initial ?? (await this.observe(job));
    if (job.kind === "browser")
      return status.untrustedPage ?? status.untrustedUserSharedText ?? null;
    if (job.kind !== "cloud_browser" || !Array.isArray(status.untrustedPages))
      return null;
    const pages = [...status.untrustedPages];
    let offset = 0;
    while (
      typeof status.nextOffset === "number" &&
      status.nextOffset > offset &&
      status.nextOffset < 50
    ) {
      offset = status.nextOffset;
      status = await this.observe(job, offset);
      if (!Array.isArray(status.untrustedPages))
        throw Error("Incomplete export");
      pages.push(...status.untrustedPages);
    }
    return pages;
  }

  // Event-backed for interactive browsers. Other backends have no change
  // stream, so coalesce status internally. Retry only transport read failures.
  async *events(job: Job, signal?: AbortSignal): AsyncGenerator<Data> {
    let last: Data | undefined;
    let failures = 0;
    while (!signal?.aborted) {
      let state: Data;
      try {
        if (last && job.kind === "browser" && typeof last.cursor === "string")
          state = await this.browser(job, "wait", { after: last.cursor });
        else {
          if (last) await backoff(signal);
          if (signal?.aborted) return;
          state = await this.observe(job);
        }
        failures = 0;
      } catch (e) {
        const transient =
          e instanceof Error &&
          (e.name === "TimeoutError" ||
            (e instanceof TypeError &&
              /fetch failed|network error|failed to fetch/i.test(e.message)));
        if (!transient || ++failures > 2) throw e;
        await backoff(signal);
        continue;
      }
      if (signal?.aborted) return;
      if (state.unchanged || JSON.stringify(last) === JSON.stringify(state))
        continue;
      if (typeof state.state !== "string")
        throw Error("Invalid workspace status");
      last = state;
      yield state;
      if (
        [
          "disconnected",
          "dismissed",
          "declined",
          "withdrawn",
          "stopped",
          "failed",
          "finished",
          "complete",
          "partial",
          "completed",
          "sleeping",
        ].includes(String(state.state)) ||
        (state.state === "ready" && state.phase !== "running")
      )
        return;
    }
  }
}

/** Adapt a standard MCP Client.callTool result. Do not treat tool errors as success. */
export function mcp(
  call: (params: { name: string; arguments: Data }) => Promise<Data>,
): Call {
  return async (name, args) => {
    const result = await call({ name, arguments: args });
    const text = (result.content as { text?: string }[] | undefined)?.[0]?.text;
    if (result.isError) throw Error(text || "Workspace tool failed");
    const data = result.structuredContent ?? JSON.parse(text ?? "null");
    if (!data || typeof data !== "object")
      throw Error("Unknown result. Inspect the workspace before retrying.");
    return data as Data;
  };
}
