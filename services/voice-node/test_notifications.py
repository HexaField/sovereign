"""Tests for the voice node's notifications: the lines between node and menu bar helper,
the banners, the "Show notifications" setting, the unread count, and the REST calls
against a stand-in Sovereign.
Run: python3 -m unittest test_notifications"""

import asyncio
import json
import os
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

from aiohttp import web

import menu_bar
from notifications import Unread, fetch_unread, mark_read, parse_notification, thread_url
from voice_node import VoiceNode, load_show_notifications, save_setting

# Text that would break a shell command, an AppleScript literal or the line protocol.
HOSTILE = '-e "quoted" $(id) `id` \\ ; & é 日本 🎉\nsecond line\r\tdone'


def notification(notification_id: str, minute: int = 0, **fields) -> dict:
    """A server Notification."""
    return {
        "id": notification_id,
        "timestamp": f"2026-01-01T10:{minute:02d}:00.000Z",
        "severity": "info",
        "title": f"Title {notification_id}",
        "body": f"Body {notification_id}",
        "read": False,
        **fields,
    }


def new_event(notification_id: str, minute: int = 0, **fields) -> dict:
    return {"type": "notification.new", **notification(notification_id, minute, **fields)}


def read_event(*ids: str) -> dict:
    return {"type": "notification.read", "ids": list(ids)}


def parsed(chunks: list[bytes]) -> list[tuple]:
    """The messages in what was written to a pipe; every line must be one."""
    messages = [menu_bar.parse_line(line) for line in b"".join(chunks).split(b"\n")[:-1]]
    assert None not in messages, chunks
    return messages


async def until(condition, timeout: float = 5.0):
    end = time.monotonic() + timeout
    while not condition():
        assert time.monotonic() < end, "timed out"
        await asyncio.sleep(0.01)


class FakeSovereign:
    """The notification routes and the WebSocket of a Sovereign server, on a local port."""

    def __init__(self):
        self.unread: list[dict] = []
        self.fail = 0  # how many of the next requests answer 500
        self.lists: list[tuple[dict, dict]] = []  # (query, headers) of each list request
        self.patches: list = []  # the JSON body of each mark-read request
        self.from_node: list[dict] = []
        self.socket: web.WebSocketResponse | None = None

    async def start(self) -> str:
        app = web.Application()
        app.router.add_get("/api/notifications", self._list)
        app.router.add_patch("/api/notifications/read", self._read)
        app.router.add_get("/ws", self._websocket)
        self.runner = web.AppRunner(app)
        await self.runner.setup()
        await web.TCPSite(self.runner, "127.0.0.1", 0).start()
        return f"http://127.0.0.1:{self.runner.addresses[0][1]}"

    async def stop(self):
        await self.runner.cleanup()

    def _failing(self) -> bool:
        if self.fail <= 0:
            return False
        self.fail -= 1
        return True

    async def _list(self, request: web.Request):
        self.lists.append((dict(request.query), dict(request.headers)))
        if self._failing():
            return web.Response(status=500)
        return web.json_response({"notifications": self.unread, "total": len(self.unread)})

    async def _read(self, request: web.Request):
        self.patches.append(await request.json())
        if self._failing():
            return web.Response(status=500)
        return web.json_response({"ok": True})

    async def _websocket(self, request: web.Request):
        self.socket = web.WebSocketResponse()
        await self.socket.prepare(request)
        async for message in self.socket:
            self.from_node.append(json.loads(message.data))
        return self.socket


class LineProtocolTest(unittest.TestCase):
    def one(self, line: bytes):
        """The message in `line`, which must be exactly one line."""
        self.assertEqual(line.count(b"\n"), 1)
        self.assertTrue(line.endswith(b"\n"))
        return menu_bar.parse_line(line[:-1])

    def test_every_message_round_trips(self):
        items = [{"id": "n2", "title": "Second"}, {"id": "n1", "title": "First"}]
        for line, message in (
            (menu_bar.state_line(True), ("muted", True)),
            (menu_bar.state_line(False), ("muted", False)),
            (menu_bar.volume_line(45), ("volume", 45)),
            (menu_bar.show_notifications_line(True), ("show_notifications", True)),
            (menu_bar.show_notifications_line(False), ("show_notifications", False)),
            (menu_bar.unread_line(0), ("unread", 0)),
            (menu_bar.unread_line(1234), ("unread", 1234)),
            (menu_bar.recent_line(items), ("recent", items)),
            (menu_bar.recent_line([]), ("recent", [])),
            (menu_bar.banner_line("Title", "Body"), ("notif", {"title": "Title", "body": "Body"})),
            (menu_bar.open_line("3f2a-9"), ("open", "3f2a-9")),
            (menu_bar.READ_ALL_LINE, ("read_all", None)),
        ):
            with self.subTest(line=line):
                self.assertEqual(self.one(line), message)

    def test_any_text_stays_on_its_line(self):
        self.assertEqual(
            self.one(menu_bar.banner_line(HOSTILE, HOSTILE)), ("notif", {"title": HOSTILE, "body": HOSTILE})
        )
        _, items = self.one(menu_bar.recent_line([{"id": "n", "title": HOSTILE}]))
        self.assertEqual(items[0]["title"], " ".join(HOSTILE.split()))  # a menu title is one line

    def test_long_text_is_cut_and_nul_removed(self):
        _, banner = self.one(menu_bar.banner_line("t\0" * 5000, "b" * 100_000))
        self.assertEqual(len(banner["title"]), menu_bar.TITLE_CHARS)
        self.assertEqual(len(banner["body"]), menu_bar.BODY_CHARS)
        self.assertNotIn("\0", banner["title"])
        self.assertTrue(banner["body"].endswith("…"))

    def test_what_is_no_message(self):
        for line in (
            b"", b"nonsense", b"muted now", b"read-all please", b"show-notifications",
            b"show-notifications maybe", b"unread", b"unread -1", b"unread many", b"unread " + b"9" * 10_000,
            b"open", b"open ", b"open two ids", b"open \xff", b"recent", b"recent {", b"recent {}",
            b'recent [1]', b'recent [{"id": "n"}]', b'recent [{"id": 1, "title": "t"}]',
            b"notif []", b'notif {"title": "t"}', b'notif {"title": 1, "body": "b"}', b"notif \xff",
        ):
            with self.subTest(line=line[:40]):
                self.assertIsNone(menu_bar.parse_line(line))


class LineReaderTest(unittest.TestCase):
    def setUp(self):
        self.read, self.write = os.pipe()
        self.addCleanup(os.close, self.read)
        self.reader = menu_bar.LineReader(self.read)

    def test_a_line_in_pieces_arrives_whole(self):
        self.addCleanup(os.close, self.write)
        line = menu_bar.banner_line("Title", "b" * menu_bar.BODY_CHARS)
        os.write(self.write, menu_bar.unread_line(1) + line[:7])
        self.assertEqual(self.reader.read(), ([("unread", 1)], False))
        os.write(self.write, line[7:-1])
        self.assertEqual(self.reader.read(), ([], False))
        os.write(self.write, b"\n")
        self.assertEqual([name for name, _ in self.reader.read()[0]], ["notif"])

    def test_more_than_one_read_buffer_arrives_at_once(self):
        self.addCleanup(os.close, self.write)
        os.write(self.write, b"".join(menu_bar.unread_line(n) for n in range(700)))
        messages, _ = self.reader.read()
        self.assertEqual([value for _, value in messages], list(range(700)))

    def test_bad_lines_are_dropped_and_the_first_one_logged(self):
        self.addCleanup(os.close, self.write)
        with self.assertLogs("menu-bar", "WARNING") as logs:
            os.write(self.write, b"garbage one\nunread 2\ngarbage two\n")
            self.assertEqual(self.reader.read()[0], [("unread", 2)])
            os.write(self.write, b"garbage three\nunread 3\n")
            self.assertEqual(self.reader.read()[0], [("unread", 3)])
        self.assertEqual(len(logs.output), 1)
        self.assertIn("garbage one", logs.output[0])

    def test_the_end_of_the_pipe(self):
        os.write(self.write, menu_bar.READ_ALL_LINE + b"unread")
        os.close(self.write)
        self.assertEqual(self.reader.read(), ([("read_all", None)], True))

    def test_the_helper_keeps_the_latest_state_and_every_banner(self):
        self.addCleanup(os.close, self.write)
        first, second = [{"id": "a", "title": "A"}], [{"id": "b", "title": "B"}]
        os.write(self.write, b"".join((
            menu_bar.unread_line(1), menu_bar.recent_line(first), menu_bar.banner_line("A", "1"),
            menu_bar.unread_line(2), menu_bar.recent_line(second), menu_bar.banner_line("B", "2"),
            menu_bar.show_notifications_line(False),
        )))
        state, banners = menu_bar.read_node_state(self.reader)
        self.assertEqual(state, {"unread": 2, "recent": second, "show_notifications": False})
        self.assertEqual(banners, [{"title": "A", "body": "1"}, {"title": "B", "body": "2"}])
        menu = menu_bar.SpeechMenu(send=self.fail, write=self.fail)
        menu.show(**state)  # the state's names are show()'s; showing sends nothing back
        self.assertEqual((menu.unread, menu.titles(), menu.show_notifications), (2, ["B"], False))


class NotificationMenuTest(unittest.TestCase):
    def setUp(self):
        self.written: list[bytes] = []
        self.menu = menu_bar.SpeechMenu(send=self.fail, write=self.written.append)

    def test_show_notifications_starts_ticked_and_each_click_tells_the_node(self):
        self.assertTrue(self.menu.show_notifications)
        self.menu.toggle_notifications()
        self.menu.toggle_notifications()
        self.assertEqual(parsed(self.written), [("show_notifications", False), ("show_notifications", True)])

    def test_a_click_opens_the_notification_listed_there(self):
        self.menu.show(unread=2, recent=[{"id": "b", "title": "B"}, {"id": "a", "title": "A"}])
        self.menu.open(1)
        self.menu.open(2)  # a hidden entry
        self.menu.open(-1)
        self.menu.mark_all_read()
        self.assertEqual(parsed(self.written), [("open", "a"), ("read_all", None)])

    def test_at_most_five_short_titles(self):
        self.menu.show(recent=[{"id": str(n), "title": f"{n} " + "x" * 200} for n in range(8)])
        titles = self.menu.titles()
        self.assertEqual([t.split()[0] for t in titles], ["0", "1", "2", "3", "4"])
        self.assertEqual({len(t) for t in titles}, {menu_bar.MENU_TITLE_CHARS})

    def test_the_badge_counts_the_unread(self):
        for unread, badge in ((0, ""), (1, "1"), (99, "99"), (100, "99+")):
            self.menu.show(unread=unread)
            self.assertEqual(self.menu.badge(), badge)


class BannerTest(unittest.TestCase):
    def test_the_notification_centre_gets_the_text_as_it_is(self):
        center, notification_class = mock.Mock(), mock.Mock()
        with mock.patch.object(menu_bar.subprocess, "Popen") as popen:
            menu_bar.post_banner(center, notification_class, HOSTILE, "body")
        banner = notification_class.alloc().init()
        banner.setTitle_.assert_called_once_with(HOSTILE)
        banner.setInformativeText_.assert_called_once_with("body")
        center.deliverNotification_.assert_called_once_with(banner)
        popen.assert_not_called()

    def test_without_a_notification_centre_osascript_gets_the_text_as_arguments(self):
        with mock.patch.object(menu_bar.subprocess, "Popen") as popen:
            menu_bar.post_banner(None, None, HOSTILE, "$(touch x)")
        (argv,), options = popen.call_args
        self.assertEqual(argv[0], "/usr/bin/osascript")
        self.assertEqual(argv[-3:], ["--", HOSTILE, "$(touch x)"])
        self.assertNotIn(HOSTILE, " ".join(argv[:-3]))  # never part of the script
        self.assertNotIn("shell", options)
        # Its output must not reach the helper's stdout, which is the pipe to the node.
        self.assertEqual(options["stdout"], menu_bar.subprocess.DEVNULL)


class ShowNotificationsSettingTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / "voice" / "node-notifications"

    def node(self) -> VoiceNode:
        return VoiceNode("http://server", "node", "model", notifications_file=self.path)

    def test_on_when_none_is_saved(self):
        with self.assertNoLogs("voice-node", "WARNING"):
            self.assertTrue(load_show_notifications(self.path))
            self.assertTrue(self.node().show_notifications)
        self.assertTrue(VoiceNode("http://server", "node", "model").show_notifications)

    def test_a_change_is_saved_and_applied_at_the_next_start(self):
        self.node().set_show_notifications(False)
        self.assertEqual(self.path.read_text(), "off\n")
        node = self.node()
        self.assertFalse(node.show_notifications)
        node.set_show_notifications(True)
        self.assertTrue(self.node().show_notifications)
        self.assertEqual([p.name for p in self.path.parent.iterdir()], ["node-notifications"])

    def test_a_file_that_says_neither_means_on(self):
        self.path.parent.mkdir()
        for content in (b"", b"false", b"\xff"):
            self.path.write_bytes(content)
            with self.subTest(content=content), self.assertLogs("voice-node", "WARNING"):
                self.assertTrue(load_show_notifications(self.path))

    def test_a_setting_that_cannot_be_saved_still_applies(self):
        self.path.parent.write_text("a file where the directory should be")
        node = VoiceNode("http://server", "node", "model")
        node.notifications_file = self.path
        with self.assertLogs("voice-node", "WARNING"):
            node.set_show_notifications(False)
        self.assertFalse(node.show_notifications)
        with self.assertLogs("voice-node", "WARNING"):
            save_setting(self.path, "on")


class UnreadTest(unittest.TestCase):
    def setUp(self):
        self.unread = Unread()

    def add(self, *args, **fields):
        self.unread.add(parse_notification(notification(*args, **fields)))

    def latest(self, limit: int = 10) -> list[str]:
        return [n["id"] for n in self.unread.latest(limit)]

    def test_new_and_read_events_keep_the_count(self):
        self.add("a", 1)
        self.add("b", 2)
        self.add("b", 2)  # the same one again counts once
        self.assertEqual(self.unread.count, 2)
        self.assertTrue(self.unread.read(["a", "unknown"]))
        self.assertFalse(self.unread.read(["a"]))
        self.assertFalse(self.unread.read([None, 7, ["b"], {}]))
        self.assertEqual((self.unread.count, self.latest()), (1, ["b"]))

    def test_the_latest_come_newest_first(self):
        for notification_id, minute in (("c", 3), ("a", 1), ("d", 4), ("b", 2)):
            self.add(notification_id, minute)
        self.assertEqual(self.latest(3), ["d", "c", "b"])

    def test_the_servers_list_replaces_what_was_kept(self):
        self.add("read-while-away")
        self.unread.begin_load()
        self.unread.load([notification("a", 1), notification("b", 2), notification("seen", read=True)])
        self.assertEqual(self.latest(), ["b", "a"])

    def test_what_happens_during_the_fetch_wins_over_the_answer(self):
        self.unread.begin_load()
        self.add("new", 9)  # created after the server answered
        self.add("new-and-read", 8)
        self.unread.read(["new-and-read", "read-meanwhile"])
        self.unread.load([notification("read-meanwhile", 1), notification("old", 2)])
        self.assertEqual(self.latest(), ["new", "old"])

    def test_unusable_notifications_are_left_out(self):
        for data in (None, [], "x", {}, {"id": 7}, {"id": ""}, {"id": "two words"}, {"id": "line\nbreak"}):
            with self.subTest(data=data):
                self.assertIsNone(parse_notification(data))
        self.unread.load([None, {"id": "bare"}])
        self.assertEqual(
            self.unread.get("bare"),
            {"id": "bare", "read": False, "title": "", "body": "", "timestamp": "", "entityType": "", "entityId": ""},
        )

    def test_the_threads_address(self):
        self.assertEqual(thread_url("https://hub:5801", "0a1b-2c"), "https://hub:5801/#thread=0a1b-2c")
        self.assertEqual(thread_url("http://hub", "agent:main:thread:x"), "http://hub/#thread=agent:main:thread:x")
        self.assertEqual(thread_url("http://hub", 'a "b"'), "http://hub/#thread=a%20%22b%22")


class RestTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.server = FakeSovereign()
        self.url = await self.server.start()
        self.addAsyncCleanup(self.server.stop)

    async def test_the_unread_list_is_asked_for_whole_and_as_the_node_asks_everything(self):
        self.server.unread = [notification(str(n)) for n in range(60)]
        self.assertEqual(await fetch_unread(self.url), self.server.unread)
        query, headers = self.server.lists[0]
        self.assertEqual(query, {"read": "false"})
        # No credentials, and no browser headers (the server's request guard passes such calls).
        self.assertFalse({"Authorization", "Cookie", "Origin"} & set(headers))

    async def test_mark_read_patches_the_ids(self):
        await mark_read(self.url, ["a", "b"])
        self.assertEqual(self.server.patches, [{"ids": ["a", "b"]}])

    async def test_a_refused_request_raises(self):
        self.server.fail = 2
        with self.assertRaises(Exception):
            await fetch_unread(self.url)
        with self.assertRaises(Exception):
            await mark_read(self.url, ["a"])


class NodeNotificationTest(unittest.IsolatedAsyncioTestCase):
    """The node between a stand-in Sovereign and what it tells the helper."""

    async def asyncSetUp(self):
        self.server = FakeSovereign()
        url = await self.server.start()
        self.addAsyncCleanup(self.server.stop)
        self.node = VoiceNode(url, "node", "model")
        self.addCleanup(self.node._player.close)
        self.written: list[bytes] = []
        patcher = mock.patch.object(self.node, "_tell_menu_bar", self.written.append)
        patcher.start()
        self.addCleanup(patcher.stop)
        browser = mock.patch("voice_node.webbrowser.open", return_value=True)
        self.browser = browser.start()
        self.addCleanup(browser.stop)

    def told(self) -> list[tuple]:
        """What the helper was told since the last call."""
        messages = parsed(self.written)
        self.written.clear()
        return messages

    def shown(self, *ids: str) -> list[tuple]:
        """The lines that show these (newest first) as unread."""
        return [("unread", len(ids)), ("recent", [{"id": i, "title": f"Title {i}"} for i in ids])]

    async def test_a_new_notification_is_logged_counted_listed_and_shown(self):
        with self.assertLogs("voice-node", "INFO") as logs:
            self.node._on_message(new_event("a", 1, severity="error"))
        self.assertIn("Notification (error): Title a — Body a", logs.output[0])
        self.assertEqual(
            self.told(), [*self.shown("a"), ("notif", {"title": "Title a", "body": "Body a"})]
        )
        self.node._on_message(new_event("b", 2))
        self.assertEqual(self.told()[:2], self.shown("b", "a"))

    async def test_with_show_notifications_off_there_is_no_banner_but_the_count_stays_true(self):
        self.node.set_show_notifications(False)
        with self.assertLogs("voice-node", "INFO"):
            self.node._on_message(new_event("a"))
        self.assertEqual(self.told(), self.shown("a"))
        self.node.set_show_notifications(True)
        self.node._on_message(new_event("b", 1))
        self.assertEqual([name for name, _ in self.told()], ["unread", "recent", "notif"])

    async def test_a_read_or_unusable_notification_changes_nothing(self):
        self.node._on_message(new_event("a", read=True))
        self.node._on_message({"type": "notification.new", "title": "no id"})
        self.node._on_message({"type": "notification.read", "ids": "a"})
        self.node._on_message(read_event("unknown"))
        self.assertEqual(self.told(), [])

    async def test_notifications_read_elsewhere_leave_the_menu(self):
        for notification_id, minute in (("a", 1), ("b", 2), ("c", 3)):
            self.node._on_message(new_event(notification_id, minute))
        self.told()
        self.node._on_message(read_event("a", "c"))
        self.assertEqual(self.told(), self.shown("b"))

    async def test_without_a_menu_bar_a_notification_is_only_logged(self):
        node = VoiceNode("http://server", "node", "model")  # as on Linux: no helper
        with self.assertLogs("voice-node", "INFO") as logs:
            node._on_message(new_event("a"))
        self.assertIn("Title a", logs.output[0])
        self.assertEqual(node._unread.count, 1)

    async def test_the_fetched_list_is_shown_without_banners_after_a_retry(self):
        self.server.unread = [notification(str(n), n) for n in range(7)]
        self.server.fail = 1
        with mock.patch("voice_node.UNREAD_RETRY_S", 0.01), self.assertLogs("voice-node", "WARNING"):
            await asyncio.wait_for(self.node._load_unread(), 5)
        self.assertEqual(len(self.server.lists), 2)
        count, recent = self.told()
        self.assertEqual(count, ("unread", 7))
        self.assertEqual([item["id"] for item in recent[1]], ["6", "5", "4", "3", "2"])

    async def test_a_click_on_a_threads_notification_opens_the_thread_and_marks_it_read(self):
        self.node._on_message(new_event("a", 1, entityType="thread", entityId="t-1"))
        self.node._on_message(new_event("b", 2))
        self.told()
        await self.node._open_notification("a")
        self.browser.assert_called_once_with(f"{self.node.server_url}/#thread=t-1")
        self.assertEqual(self.server.patches, [{"ids": ["a"]}])
        self.assertEqual(self.told(), self.shown("b"))

    async def test_a_click_on_another_notification_only_marks_it_read(self):
        self.node._on_message(new_event("a", entityType="pr", entityId="7"))
        await self.node._open_notification("a")
        await self.node._open_notification("a")  # gone already
        self.browser.assert_not_called()
        self.assertEqual(self.server.patches, [{"ids": ["a"]}])
        self.assertEqual(self.node._unread.count, 0)

    async def test_mark_read_that_fails_leaves_it_unread(self):
        self.node._on_message(new_event("a"))
        self.told()
        self.server.fail = 1
        with self.assertLogs("voice-node", "WARNING") as logs:
            await self.node._mark_read(["a"])
        self.assertIn("Cannot mark notifications read", logs.output[0])
        self.assertEqual((self.node._unread.count, self.told()), (1, []))

    async def test_nothing_to_mark_sends_nothing(self):
        await self.node._mark_read([])
        self.assertEqual(self.server.patches, [])

    async def test_over_the_websocket_it_subscribes_fetches_and_follows_events(self):
        self.server.unread = [notification("old", 1)]
        self.node._running = True
        listener = asyncio.create_task(self.node._ws_listener())
        try:
            await until(lambda: self.node._unread.count == 1 and len(self.server.from_node) >= 3)
            self.assertIn({"type": "subscribe", "channels": ["notifications"]}, self.server.from_node)
            await self.server.socket.send_json(new_event("new", 2))
            await until(lambda: self.node._unread.count == 2)
            await self.server.socket.send_json(read_event("old", "new"))
            await until(lambda: self.node._unread.count == 0)
        finally:
            self.node._running = False
            listener.cancel()
            await asyncio.gather(listener, return_exceptions=True)
        self.assertEqual(
            [name for name, _ in self.told()],
            ["unread", "recent", "unread", "recent", "notif", "unread", "recent"],
        )

    async def test_the_end_of_a_connection_ends_its_fetch(self):
        self.server.fail = 1000
        self.node._running = True
        before = asyncio.all_tasks()
        with self.assertLogs("voice-node", "WARNING"):
            listener = asyncio.create_task(self.node._ws_listener())
            await until(lambda: self.server.lists)
            await asyncio.sleep(0.05)  # the fetch now waits to try again
            self.node._running = False
            await self.server.socket.close()
            await asyncio.wait_for(listener, 5)
        self.assertFalse([t for t in asyncio.all_tasks() - before if "_load_unread" in repr(t)])


class HelperPipeTest(unittest.IsolatedAsyncioTestCase):
    """The node with a real child process at the other end of the pipes."""

    async def asyncSetUp(self):
        self.server = FakeSovereign()
        url = await self.server.start()
        self.addAsyncCleanup(self.server.stop)
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = Path(tmp.name)
        self.node = VoiceNode(url, "node", "model", notifications_file=self.dir / "node-notifications")
        self.addCleanup(self.node._player.close)
        for notification_id, minute in (("a", 1), ("b", 2)):
            self.node._on_message(new_event(notification_id, minute, entityType="thread", entityId="t"))

    def start_helper(self, script: str, *args: str):
        command = [sys.executable, "-c", script, *args]
        with mock.patch.object(menu_bar, "helper_command", lambda _pid: command):
            self.node._start_menu_bar()

        async def stop():
            self.node._stop_menu_bar()  # on the loop, as run() does

        self.addAsyncCleanup(stop)

    def clicking(self, lines: bytes):
        """A helper that writes `lines`, as its menu would, and stays."""
        self.start_helper(f"import os, sys\nos.write(1, {lines!r})\nsys.stdin.buffer.read()\n")

    async def test_the_checkbox_is_saved_and_not_echoed(self):
        with mock.patch.object(self.node, "_tell_menu_bar", wraps=self.node._tell_menu_bar) as told:
            self.clicking(menu_bar.show_notifications_line(False))
            await until(lambda: not self.node.show_notifications)
        told.assert_called_once()  # the settings at the start, nothing after the click
        self.assertEqual((self.dir / "node-notifications").read_text(), "off\n")

    async def test_a_click_on_a_notification_opens_and_marks_it(self):
        with mock.patch("voice_node.webbrowser.open", return_value=True) as browser:
            self.clicking(menu_bar.open_line("b"))
            await until(lambda: self.node._unread.count == 1)
        browser.assert_called_once_with(f"{self.node.server_url}/#thread=t")
        self.assertEqual(self.server.patches, [{"ids": ["b"]}])

    async def test_mark_all_read_marks_every_unread_one(self):
        self.clicking(menu_bar.READ_ALL_LINE)
        await until(lambda: self.node._unread.count == 0)
        self.assertEqual(self.server.patches, [{"ids": ["a", "b"]}])

    async def test_the_helper_starts_with_the_saved_setting_and_hears_the_news(self):
        self.node.set_show_notifications(False)
        heard = self.dir / "stdin"
        self.start_helper(
            "import sys\n"
            "with open(sys.argv[1], 'ab', buffering=0) as out:\n"
            "    for line in sys.stdin.buffer:\n"
            "        out.write(line)\n",
            str(heard),
        )
        self.node._on_message(read_event("a"))
        expected = b"".join((
            menu_bar.volume_line(100),
            menu_bar.show_notifications_line(False),
            menu_bar.unread_line(1),
            menu_bar.recent_line([{"id": "b", "title": "Title b"}]),
        ))
        await until(lambda: heard.exists() and heard.read_bytes() == expected)


if __name__ == "__main__":
    unittest.main()
