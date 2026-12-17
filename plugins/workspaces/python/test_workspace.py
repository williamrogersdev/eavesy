import unittest
from eavesy_workspace import Workspace, route

ID = "8a790fb5-786c-48ef-9467-18c4a9941ad1"


class Tests(unittest.IsolatedAsyncioTestCase):
    def test_routing(self):
        self.assertEqual(route(dict(steps="Visit example.org"))[0], "browser")
        self.assertEqual(route(dict(native=True, steps="Calculate"))[0], "virtual_mac")
        self.assertEqual(route(dict(city="Dallas", state="TX"))[0], "api")
        self.assertEqual(route(dict(urls=["https://example.org"], spreadsheet=True))[1],
                         "cloud_research_propose")
        self.assertEqual(route(dict(app="writer", content="draft"))[1], "cloud_computer_propose")
        with self.assertRaises(ValueError):
            route(dict(urls=[], steps="private"))

    async def test_change_stream(self):
        replies = iter([{"job": ID}, {"state": "running", "cursor": "a"},
                        {"unchanged": True}, {"state": "finished"}])

        async def local(name, args):
            if name == "browser_wait":
                self.assertEqual(args["after"], "a")
            return next(replies)
        client = Workspace(local=local)
        job = (await client.create(steps="Visit example.org"))["job"]
        self.assertEqual([event["state"] async for event in client.events(job)], ["running", "finished"])

    async def test_no_replay(self):
        calls = []

        async def local(name, args):
            calls.append(name)
            raise ConnectionError()
        client = Workspace(local=local)
        with self.assertRaises(ConnectionError):
            await client.act({"id": ID, "kind": "browser"}, ID, 2)
        self.assertEqual(calls, ["browser_act"])
        with self.assertRaises(ValueError):
            await client.create(urls=["https://example.org"])

    async def test_pages(self):
        async def cloud(name, args):
            if args["offset"] == 0:
                return {"untrustedPages": [1], "nextOffset": 8}
            return {"untrustedPages": [2]}
        client = Workspace(cloud=cloud)
        self.assertEqual(await client.extract({"kind": "cloud_browser", "id": ID}), [1, 2])


    async def test_changes(self):
        old = {"revision": "a", "excerpt": "Example", "controls": [{"index": 0}]}

        async def local(name, args):
            return {"untrustedPage": dict(old, revision="b", controls=[])}
        client = Workspace(local=local)
        change = await client.changes({"kind": "browser", "id": ID}, {"untrustedPage": old})
        self.assertEqual(change["untrustedPatch"], {"base": "a", "revision": "b", "length": 0, "controls": []})

    async def test_invalid_status(self):
        async def local(name, args):
            return {"job": ID}
        client = Workspace(local=local)
        with self.assertRaisesRegex(ValueError, "Invalid workspace status"):
            await client.events({"id": ID, "kind": "browser"}).__anext__()

    async def test_memory(self):
        tools = []

        async def cloud(name, args):
            tools.append(name)
            if name == "remember":
                raise ValueError("disabled")
            return args
        client = Workspace(cloud=cloud)
        self.assertEqual(await client.context("Launch", "Eavesy"), {"query": "Launch", "project": "Eavesy"})
        with self.assertRaises(ValueError):
            await client.remember("Launch", "decision", "Friday")
        self.assertEqual(tools, ["agent_context", "remember"])
