"""Async Eavesy workspace SDK. Transport callbacks return parsed tool data."""
import asyncio
import json
from uuid import UUID


def route(task):
    keys = [k for k in ("app", "urls", "city", "steps") if k in task and
            not (k == "steps" and "app" in task)]
    fields = {"app": {"app", "content", "steps"}, "urls": {"urls", "spreadsheet"},
              "city": {"city", "state", "category", "spreadsheet"}, "steps": {"steps", "native"}}
    if len(keys) != 1 or set(task) - fields[keys[0]]:
        raise ValueError("Choose one task and destination")
    args = dict(task)
    native, sheet = args.pop("native", False), args.pop("spreadsheet", False)
    if not isinstance(native, bool) or not isinstance(sheet, bool):
        raise ValueError("Invalid route flag")
    if "app" in args:
        return "cloud_computer", "cloud_computer_propose", args
    if "steps" in args:
        kind = "virtual_mac" if native else "browser"
        return kind, kind + "_propose", args
    if sheet:
        return "cloud_computer", "cloud_research_propose", args
    if "city" in args:
        return "api", "find_freight_companies", args
    return "cloud_browser", "cloud_browser_propose", args


def mcp(session):
    async def call(name, args):
        reply = await session.call_tool(name, arguments=args)
        text = getattr(reply.content[0], "text", "") if reply.content else ""
        if reply.isError:
            raise RuntimeError(text or "Workspace tool failed")
        data = getattr(reply, "structuredContent", None)
        if data is None:
            data = json.loads(text)
        if not isinstance(data, dict):
            raise ValueError("Unexpected tool result. Inspect before retrying.")
        return data
    return call


def validate(job):
    if job["kind"] not in ("browser", "virtual_mac", "cloud_browser", "cloud_computer"):
        raise ValueError("Unknown workspace")
    if str(UUID(job["id"])) != job["id"].lower():
        raise ValueError("Invalid job ID")
    return job["kind"].startswith("cloud_")


class Workspace:
    def __init__(self, *, local=None, cloud=None):
        self.local, self.cloud = local, cloud

    async def _call(self, remote, name, args):
        send = self.cloud if remote else self.local
        if send is None:
            raise ValueError("Connect the requested workspace first")
        return await send(name, args)

    async def context(self, query, project=None):
        return await self._call(True, "agent_context", dict(query=query, **({"project": project} if project else {})))

    async def remember(self, topic, category, text, project=None):
        args = dict(topic=topic, category=category, text=text)
        if project:
            args["project"] = project
        return await self._call(True, "remember", args)

    async def create(self, **task):
        kind, name, args = route(task)
        result = await self._call(kind == "api" or kind.startswith("cloud_"), name, args)
        if kind == "api":
            return {"result": result}
        job = {"kind": kind, "id": result.get("job") or result.get("id")}
        validate(job)
        return {"job": job, "result": result}

    async def observe(self, job, offset=0):
        remote = validate(job)
        args = {"id" if remote else "job": job["id"]}
        if job["kind"] == "cloud_browser":
            args["offset"] = offset
        return await self._call(remote, job["kind"] + "_status", args)

    async def _browser(self, job, op, **fields):
        validate(job)
        if job["kind"] != "browser":
            raise ValueError("Only interactive browsers support this operation")
        return await self._call(False, "browser_" + op, {"job": job["id"], **fields})

    async def act(self, job, revision, index, value=None):
        fields = {} if value is None else {"value": value}
        return await self._browser(job, "act", revision=revision, index=index, **fields)

    async def pause(self, job):
        return await self._browser(job, "pause")

    async def resume(self, job):
        return await self._browser(job, "resume")

    async def request_human(self, job, value):
        return await self._browser(job, "request_human", value=value)

    async def close(self, job):
        remote = validate(job)
        name = job["kind"] + ("_withdraw" if job["kind"] == "cloud_computer" else "_stop")
        return await self._call(remote, name, {"id" if remote else "job": job["id"]})

    async def changes(self, job, previous):
        state = await self.observe(job)
        before, after = previous.get("untrustedPage"), state.get("untrustedPage")
        if job["kind"] != "browser" or not before or not after:
            return state
        old, new = before["controls"], after["controls"]
        patch = {"base": before["revision"], "revision": after["revision"], "length": len(new),
                 "controls": [c for i, c in enumerate(new) if i >= len(old) or c != old[i]]}
        if before["excerpt"] != after["excerpt"]:
            patch["excerpt"] = after["excerpt"]
        return {**{k: v for k, v in state.items() if k != "untrustedPage"}, "untrustedPatch": patch}

    async def extract(self, job, initial=None):
        status = initial if initial is not None else await self.observe(job)
        if job["kind"] == "browser":
            return status.get("untrustedPage", status.get("untrustedUserSharedText"))
        if job["kind"] != "cloud_browser" or "untrustedPages" not in status:
            return None
        pages = list(status["untrustedPages"])
        offset = 0
        while offset < status.get("nextOffset", 0) < 50:
            offset = status["nextOffset"]
            status = await self.observe(job, offset)
            pages.extend(status["untrustedPages"])
        return pages

    async def events(self, job):
        last, failures = None, 0
        while True:
            try:
                if last and job["kind"] == "browser" and last.get("cursor"):
                    state = await self._browser(job, "wait", after=last["cursor"])
                else:
                    if last:
                        await asyncio.sleep(10)
                    state = await self.observe(job)
                failures = 0
            except (ConnectionError, TimeoutError, asyncio.TimeoutError):
                failures += 1
                if failures > 2:
                    raise
                await asyncio.sleep(10)
                continue
            if state.get("unchanged") or state == last:
                continue
            if not isinstance(state.get("state"), str):
                raise ValueError("Invalid workspace status")
            last = state
            yield state
            if state["state"] in ("disconnected", "dismissed", "declined", "withdrawn", "stopped", "failed",
                                  "finished", "complete", "partial", "completed", "sleeping"):
                return
            if state["state"] == "ready" and state.get("phase") != "running":
                return
