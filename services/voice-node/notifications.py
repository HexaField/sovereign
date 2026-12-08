"""The voice node's view of Sovereign's notifications: which are unread, and the
REST calls about them.

The server sends `notification.new` and `notification.read` on the WebSocket's
`notifications` channel. They only carry changes, so each connection also
fetches the unread list. The REST calls need no credentials: Sovereign has no
login (the network decides who reaches it), the same as for the node's
transcription upload.
"""

from __future__ import annotations

from urllib.parse import quote

import aiohttp

REQUEST_TIMEOUT = aiohttp.ClientTimeout(total=20)


def _valid_id(value) -> bool:
    """A string without white space, as the pipe's `open <id>` line needs."""
    return isinstance(value, str) and value.split() == [value]


def parse_notification(data) -> dict | None:
    """The fields the node uses from a server Notification, or None when it has no usable id."""
    if not isinstance(data, dict) or not _valid_id(data.get("id")):
        return None
    text = {key: str(data.get(key) or "") for key in ("title", "body", "timestamp", "entityType", "entityId")}
    return {"id": data["id"], "read": bool(data.get("read")), **text}


class Unread:
    """The unread notifications, kept from the server's list and its events.

    The list is fetched while events arrive: begin_load() before the request, and
    load() applies what happened since on top of the answer.
    """

    def __init__(self):
        self._items: dict[str, dict] = {}
        # Since begin_load(): what the answer may not know yet.
        self._added: dict[str, dict] = {}
        self._read: set[str] = set()

    @property
    def count(self) -> int:
        return len(self._items)

    def ids(self) -> list[str]:
        return list(self._items)

    def get(self, notification_id: str) -> dict | None:
        return self._items.get(notification_id)

    def latest(self, limit: int) -> list[dict]:
        """The newest `limit` unread notifications, newest first."""
        return sorted(self._items.values(), key=lambda n: n["timestamp"], reverse=True)[:limit]

    def add(self, notification: dict) -> None:
        """A new unread notification (parse_notification)."""
        self._items[notification["id"]] = self._added[notification["id"]] = notification

    def read(self, ids: list) -> bool:
        """These were marked read (here or elsewhere). True when one of them was unread."""
        changed = False
        for notification_id in filter(_valid_id, ids):
            self._read.add(notification_id)
            self._added.pop(notification_id, None)
            changed = self._items.pop(notification_id, None) is not None or changed
        return changed

    def begin_load(self) -> None:
        self._added.clear()
        self._read.clear()

    def load(self, listed: list) -> None:
        """The server's list of unread notifications replaces what was kept."""
        parsed = filter(None, map(parse_notification, listed))
        items = {n["id"]: n for n in parsed if not n["read"] and n["id"] not in self._read}
        self._items = {**items, **self._added}


def _session() -> aiohttp.ClientSession:
    # No TLS verification, as for the node's other requests (Tailscale Serve's internal certs).
    return aiohttp.ClientSession(connector=aiohttp.TCPConnector(ssl=False), timeout=REQUEST_TIMEOUT)


async def fetch_unread(server_url: str) -> list:
    """Every unread notification.

    All of them, not a page: the server lists the oldest first, the menu shows the newest,
    and "Mark all read" needs every id. Their number is the unread count.
    """
    async with _session() as session:
        async with session.get(f"{server_url}/api/notifications", params={"read": "false"}) as response:
            response.raise_for_status()
            listed = (await response.json())["notifications"]
    if not isinstance(listed, list):
        raise ValueError("the server's notification list is not a list")
    return listed


async def mark_read(server_url: str, ids: list[str]) -> None:
    """Mark these read on the server. Raises when it does not take them."""
    async with _session() as session:
        async with session.patch(f"{server_url}/api/notifications/read", json={"ids": ids}) as response:
            response.raise_for_status()


def thread_url(server_url: str, thread_id: str) -> str:
    """The web client's address for a thread (it reads `#thread=<id>` from the URL)."""
    return f"{server_url}/#thread={quote(thread_id, safe=':/')}"
