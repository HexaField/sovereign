#!/usr/bin/env python3
"""macOS menu bar helper for the voice node: "Mute speech", "Stop speaking", a
"Volume" slider, the unread notifications, and the desktop banners.

A separate process, started by the node:

    python menu_bar.py --node-pid <pid>

"Mute speech" is a checkbox. While it is ticked, the node stops the clip that
plays, clears its queue and drops new speech; unticking it plays no backlog.
The mute belongs to the device name: the speaker button in a Sovereign tab's
header shows and sets the same state. "Stop speaking" is a one-off stop of the
reply that plays. "Volume" (0–100 %) sets the level the node plays at. The icon shows
whether speech is muted, and the number of unread notifications beside it.

"Notifications" lists the latest unread ones: a click opens the thread it came
from and marks it read; "Mark all read" marks every one. "Show notifications"
is a checkbox for the desktop banners on this Mac, nothing else.

Why a process of its own: AppKit and pynput's keyboard listener both call the
Text Services Manager, and macOS aborts a process that calls it from two
threads at once (the node's push-to-talk thread and AppKit's main thread). In
two processes they never meet.

Helper → node, mute and stop: POSIX signals (see STOP_SIGNAL, MUTE_SIGNAL,
UNMUTE_SIGNAL); the node handles them on its asyncio loop and passes them on to
the Sovereign server. The helper sends the state its checkbox shows (mute on,
mute off), never a toggle: two equal signals that arrive together merge into
one, which would lose a toggle but not a "mute on".

Everything else goes over two pipes, one line per message (parse_line):

    helper → node (the helper's standard output)
        volume <0-100>              the slider moved to a new whole percent
        show-notifications on|off   the checkbox
        open <id>                   a click on an unread notification
        read-all                    "Mark all read"

    node → helper (the helper's standard input)
        muted | speaking            the mute (the Sovereign server owns it)
        volume <0-100>              when the node starts the helper
        show-notifications on|off   when the node starts the helper
        unread <n>                  the number of unread notifications
        recent <json>               the latest unread: [{"id", "title"}]
        notif <json>                show a banner: {"title", "body"}

Of the state lines that wait, the latest of each counts; every `notif`, `open`
and `read-all` counts. A line that is none of these is ignored and the first one
logged. The node keeps the volume and the checkbox; the volume never reaches the
server. A helper started by hand has no such pipes, so its slider and
notification items change nothing. The helper sets its menu from the node's
lines (read_node_state) on its next tick. A pipe, not a signal: a signal sent to
a helper that has not yet set up its handler would end it. A mute click that the
node refuses (it is not connected to the server) gets the unchanged state back,
which unticks or reticks the box.

Banners come from NSUserNotificationCenter, in this process (post_banner). It is
deprecated, but it works from a Python that is an app bundle (Homebrew's and
python.org's are), where macOS asks once whether "Python" may notify.
UNUserNotificationCenter needs a PyObjC framework that the node does not
install. `osascript -e 'display notification'` posts as Script Editor, which
macOS does not ask about: until it is allowed by hand, nothing shows and the
command still succeeds. It is only the fallback for a Python that is no bundle,
where there is no notification centre.

The helper ends when the node ends: it checks the node four times a second
and quits once the node's pid is gone (or it lost the node as its parent), so
a killed node leaves no icon behind.

AppKit comes from PyObjC (pyobjc-framework-Cocoa), which pynput already
installs on macOS. Only the helper imports it, in run(); the node imports this
module for the signal numbers, the pipe lines and available(), which loads no
AppKit.
"""

from __future__ import annotations

import argparse
import importlib.util
import json
import logging
import os
import select
import signal
import subprocess
import sys
from pathlib import Path
from typing import Callable

log = logging.getLogger("menu-bar")

# Helper → node. The node handles each on its asyncio loop (VoiceNode.handle_speech_signals).
STOP_SIGNAL = signal.SIGUSR1  # stop speaking now (a one-off)
MUTE_SIGNAL = signal.SIGUSR2  # mute speech
# Unmute speech. SIGURG, because its default action is to ignore it, and nothing else sends it
# to the node: the kernel sends it only for out-of-band data on a socket that a process has
# claimed with fcntl(F_SETOWN), which the node never does. (SIGWINCH would also be ignored by
# default, but a terminal sends it to the node on every resize, which would unmute the node
# while the menu shows "muted".) macOS has no real-time signals.
UNMUTE_SIGNAL = signal.SIGURG

# How often the helper checks that the node still runs, and reads what it wrote.
WATCH_INTERVAL_S = 0.25

# The volume, in percent of the clips' own level: the slider's top, and the default.
FULL_VOLUME = 100

# How many unread notifications the menu lists.
RECENT_LIMIT = 5

# The most characters of a notification that go over the pipe, and of a title in the menu.
TITLE_CHARS = 200
BODY_CHARS = 500
MENU_TITLE_CHARS = 60

# A banner for a Python without a notification centre. The text arrives as the script's
# arguments, so it is never read as AppleScript or by a shell.
OSASCRIPT_BANNER = (
    "/usr/bin/osascript",
    "-e", "on run argv",
    "-e", "display notification (item 2 of argv) with title (item 1 of argv)",
    "-e", "end run",
    "--",
)

# What the node tells the helper to show (read_node_state).
NODE_STATE = ("muted", "volume", "show_notifications", "unread", "recent")

# The icon states: the Sovereign hex (as in the web client's favicon.svg), with a slash when muted.
SPEAKING = "speaking"
MUTED = "muted"

SCRIPT = Path(__file__).resolve()


def available() -> bool:
    """True on macOS with PyObjC's AppKit installed (found, not imported)."""
    return sys.platform == "darwin" and importlib.util.find_spec("AppKit") is not None


def helper_command(node_pid: int) -> list[str]:
    """The command that starts the helper for the node with pid `node_pid`."""
    return [sys.executable, str(SCRIPT), "--node-pid", str(node_pid)]


def start_helper(node_pid: int) -> subprocess.Popen:
    """Start the helper as a child process. Its log goes to the node's stderr.

    The node writes its state to the child's stdin and reads the menu's lines from its stdout.
    """
    return subprocess.Popen(helper_command(node_pid), stdin=subprocess.PIPE, stdout=subprocess.PIPE)


def stop_helper(proc: subprocess.Popen, timeout: float = 2.0) -> None:
    """End the helper: SIGTERM, then SIGKILL if it is still there after `timeout`."""
    for pipe in (proc.stdin, proc.stdout):
        if pipe is not None:
            try:
                pipe.close()
            except OSError:
                pass  # it ended with data still unsent
    if proc.poll() is not None:
        return
    proc.terminate()
    try:
        proc.wait(timeout)
    except subprocess.TimeoutExpired:
        proc.kill()
        proc.wait()


def state_line(muted: bool) -> bytes:
    """What the node writes to the helper's stdin when its mute changes."""
    return b"muted\n" if muted else b"speaking\n"


def volume_line(percent: int) -> bytes:
    """The volume on either pipe."""
    return b"volume %d\n" % percent


def show_notifications_line(show: bool) -> bytes:
    """The \"Show notifications\" checkbox on either pipe."""
    return b"show-notifications on\n" if show else b"show-notifications off\n"


def unread_line(count: int) -> bytes:
    return b"unread %d\n" % count


def _clip(text: str, limit: int) -> str:
    """`text` without NULs (no argument or menu title may hold one), at most `limit` characters."""
    text = text.replace("\0", "")
    return text if len(text) <= limit else text[: limit - 1] + "…"


def _json_line(word: str, value) -> bytes:
    # JSON escapes newlines, and everything outside ASCII, so the value stays on its line.
    return f"{word} {json.dumps(value)}\n".encode()


def recent_line(notifications: list[dict]) -> bytes:
    """The latest unread notifications (each with \"id\" and \"title\"), newest first."""
    return _json_line("recent", [
        {"id": n["id"], "title": _clip(" ".join(n["title"].split()), TITLE_CHARS)} for n in notifications
    ])


def banner_line(title: str, body: str) -> bytes:
    return _json_line("notif", {"title": _clip(title, TITLE_CHARS), "body": _clip(body, BODY_CHARS)})


def open_line(notification_id: str) -> bytes:
    """A click on a notification. Its id holds no white space (the server's are UUIDs)."""
    return f"open {notification_id}\n".encode()


READ_ALL_LINE = b"read-all\n"


def _strings(value, *keys: str) -> bool:
    """True when `value` is an object with a string under each of `keys`."""
    return isinstance(value, dict) and all(isinstance(value.get(key), str) for key in keys)


def parse_line(line: bytes) -> tuple[str, object] | None:
    """One line from either pipe (without its newline) as (name, value), or None when it is no message."""
    if line in (b"muted", b"speaking"):
        return "muted", line == b"muted"
    if line == b"read-all":
        return "read_all", None
    word, _, rest = line.partition(b" ")
    try:
        if word == b"volume" and rest.isdigit() and int(rest) <= FULL_VOLUME:
            return "volume", int(rest)
        if word == b"show-notifications" and rest in (b"on", b"off"):
            return "show_notifications", rest == b"on"
        if word == b"unread" and rest.isdigit():
            return "unread", int(rest)
        if word == b"open" and rest.split() == [rest]:
            return "open", rest.decode()
        if word == b"recent":
            value = json.loads(rest)
            if isinstance(value, list) and all(_strings(item, "id", "title") for item in value):
                return "recent", value
        if word == b"notif":
            value = json.loads(rest)
            if _strings(value, "title", "body"):
                return "notif", value
    except ValueError:  # bad JSON or UTF-8, or a number too long to read
        pass
    return None


class LineReader:
    """The messages that arrive on a pipe, read without ever blocking.

    A line that has arrived only in part waits for the rest. Lines that are no message
    are dropped; the first one is logged.
    """

    def __init__(self, fd: int):
        self.fd = fd
        self._partial = b""
        self._complained = False

    def read(self) -> tuple[list[tuple[str, object]], bool]:
        """The messages waiting (see parse_line), and True once the other end has closed the pipe."""
        data = b""
        closed = False
        while not closed and select.select([self.fd], [], [], 0)[0]:
            more = os.read(self.fd, 4096)
            closed = not more
            data += more
        *lines, self._partial = (self._partial + data).split(b"\n")
        messages = []
        for line in lines:
            message = parse_line(line)
            if message is not None:
                messages.append(message)
            elif not self._complained:
                self._complained = True
                log.warning("Menu bar pipe: ignoring the line %r (further bad lines are not logged)", line[:80])
        return messages, closed


def read_node_state(reader: LineReader) -> tuple[dict, list[dict]]:
    """What the node has written: the latest of each state (NODE_STATE names, only those with
    news) and every banner to show, in order. Never blocks."""
    messages, _closed = reader.read()
    state = {name: value for name, value in messages if name in NODE_STATE}
    return state, [value for name, value in messages if name == "notif"]


def node_gone(node_pid: int, parented: bool) -> bool:
    """True once the node has ended.

    `parented`: the node started this helper. Then the helper's parent changes
    the moment the node ends, which also covers a recycled pid.
    """
    if parented and os.getppid() != node_pid:
        return True
    try:
        os.kill(node_pid, 0)
    except ProcessLookupError:
        return True
    except PermissionError:
        return False  # it exists, under another user
    return False


class SpeechMenu:
    """The menu's state and actions, without AppKit.

    `send` delivers a signal to the node, `write` a line (see parse_line).
    """

    def __init__(self, send: Callable[[int], None], write: Callable[[bytes], None]):
        self.muted = False
        self.volume = FULL_VOLUME
        self.show_notifications = True
        self.unread = 0
        self.recent: list[dict] = []
        self._send = send
        self._write = write

    def toggle_mute(self) -> None:
        self.muted = not self.muted
        self._send(MUTE_SIGNAL if self.muted else UNMUTE_SIGNAL)

    def set_volume(self, value: float) -> None:
        """The slider moved to `value`. Only a new whole percent goes to the node."""
        percent = min(FULL_VOLUME, max(0, round(value)))
        if percent != self.volume:
            self.volume = percent
            self._write(volume_line(percent))

    def toggle_notifications(self) -> None:
        self.show_notifications = not self.show_notifications
        self._write(show_notifications_line(self.show_notifications))

    def open(self, index: int) -> None:
        """A click on the notification listed at `index`."""
        if 0 <= index < len(self.recent):
            self._write(open_line(self.recent[index]["id"]))

    def mark_all_read(self) -> None:
        self._write(READ_ALL_LINE)

    def show(
        self,
        muted: bool | None = None,
        volume: int | None = None,
        show_notifications: bool | None = None,
        unread: int | None = None,
        recent: list[dict] | None = None,
    ) -> None:
        """Take what the node says (None: no news). Sends nothing back."""
        if muted is not None:
            self.muted = muted
        if volume is not None:
            self.volume = volume
        if show_notifications is not None:
            self.show_notifications = show_notifications
        if unread is not None:
            self.unread = unread
        if recent is not None:
            self.recent = recent[:RECENT_LIMIT]

    def stop(self) -> None:
        self._send(STOP_SIGNAL)

    def icon(self) -> str:
        return MUTED if self.muted else SPEAKING

    def badge(self) -> str:
        """The text beside the icon: the unread count, nothing when all is read."""
        if not self.unread:
            return ""
        return str(self.unread) if self.unread < 100 else "99+"

    def titles(self) -> list[str]:
        return [_clip(item["title"], MENU_TITLE_CHARS) for item in self.recent]


def signal_sender(node_pid: int) -> Callable[[int], None]:
    def send(signum: int) -> None:
        os.kill(node_pid, signum)

    return send

def line_sender(fd: int) -> Callable[[bytes], None]:
    def send(line: bytes) -> None:
        os.write(fd, line)

    return send


def post_banner(center, notification_class, title: str, body: str) -> None:
    """Show a desktop notification through `center` (an NSUserNotificationCenter, with its
    NSUserNotification class), or through osascript when there is none (see the module docstring)."""
    if center is None:
        subprocess.Popen([*OSASCRIPT_BANNER, title, body], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL)
        return
    banner = notification_class.alloc().init()
    banner.setTitle_(title)
    banner.setInformativeText_(body)
    center.deliverNotification_(banner)


def hex_image(muted: bool):
    """The Sovereign hex as an 18 pt template image (macOS tints it for a light or dark bar).

    Two nested hexagons, as in packages/client/public/favicon.svg; muted adds a slash.
    """
    import math

    from AppKit import NSBezierPath, NSColor, NSImage, NSLineJoinStyleRound
    from Foundation import NSMakePoint, NSMakeSize

    size = 18.0
    c = size / 2
    image = NSImage.alloc().initWithSize_(NSMakeSize(size, size))
    image.lockFocus()
    # Outer hex full strength; inner at 40 %, as in the favicon.
    for radius, width, alpha in ((7.6, 1.6, 1.0), (4.4, 1.0, 0.4)):
        NSColor.colorWithWhite_alpha_(0.0, alpha).set()
        path = NSBezierPath.bezierPath()
        for k in range(6):
            a = k * math.pi / 3  # pointy top, like the favicon
            point = NSMakePoint(c + radius * math.sin(a), c + radius * math.cos(a))
            if k == 0:
                path.moveToPoint_(point)
            else:
                path.lineToPoint_(point)
        path.closePath()
        path.setLineWidth_(width)
        path.setLineJoinStyle_(NSLineJoinStyleRound)
        path.stroke()
    if muted:
        NSColor.colorWithWhite_alpha_(0.0, 1.0).set()
        slash = NSBezierPath.bezierPath()
        slash.moveToPoint_(NSMakePoint(2.5, size - 2.5))
        slash.lineToPoint_(NSMakePoint(size - 2.5, 2.5))
        slash.setLineWidth_(1.6)
        slash.stroke()
    image.unlockFocus()
    image.setTemplate_(True)
    return image

def run(node_pid: int) -> None:
    """Show the status item and run the AppKit loop on this (the main) thread until the node ends."""
    from AppKit import (
        NSApp,
        NSApplication,
        NSApplicationActivationPolicyAccessory,
        NSControlStateValueOff,
        NSControlStateValueOn,
        NSFont,
        NSImageLeft,
        NSImageOnly,
        NSMenu,
        NSMenuItem,
        NSSlider,
        NSStatusBar,
        NSTextField,
        NSVariableStatusItemLength,
        NSView,
    )
    from Foundation import (
        NSMakeRect,
        NSObject,
        NSRunLoop,
        NSRunLoopCommonModes,
        NSTimer,
        NSUserNotification,
        NSUserNotificationCenter,
    )

    parented = os.getppid() == node_pid
    menu = SpeechMenu(signal_sender(node_pid), line_sender(sys.stdout.fileno()))

    app = NSApplication.sharedApplication()
    app.setActivationPolicy_(NSApplicationActivationPolicyAccessory)  # no Dock icon

    item = NSStatusBar.systemStatusBar().statusItemWithLength_(NSVariableStatusItemLength)

    def menu_item(title: str, action: str | None = None):
        """A menu entry; without an action AppKit greys it out."""
        return NSMenuItem.alloc().initWithTitle_action_keyEquivalent_(title, action, "")

    mute_item = menu_item("Mute speech", "mute:")
    stop_item = menu_item("Stop speaking", "stopSpeaking:")
    show_item = menu_item("Show notifications", "showNotifications:")
    unread_items = [menu_item("", "openNotification:") for _ in range(RECENT_LIMIT)]
    for index, entry in enumerate(unread_items):
        entry.setTag_(index)
    none_item = menu_item("No unread notifications")
    read_all_item = menu_item("Mark all read", "markAllRead:")

    icons = {state: hex_image(state == MUTED) for state in (SPEAKING, MUTED)}

    def refresh() -> None:
        label = "Sovereign speech muted" if menu.muted else "Sovereign speech on"
        badge = menu.badge()
        button = item.button()
        button.setImage_(icons[menu.icon()])
        button.setTitle_(badge)
        button.setImagePosition_(NSImageLeft if badge else NSImageOnly)
        button.setToolTip_(f"{label}, {menu.unread} unread" if badge else label)
        mute_item.setState_(NSControlStateValueOn if menu.muted else NSControlStateValueOff)
        slider.setIntValue_(menu.volume)
        show_item.setState_(NSControlStateValueOn if menu.show_notifications else NSControlStateValueOff)
        titles = menu.titles()
        for index, entry in enumerate(unread_items):
            entry.setHidden_(index >= len(titles))
            if index < len(titles):
                entry.setTitle_(titles[index])
        none_item.setHidden_(menu.unread > 0)
        read_all_item.setHidden_(menu.unread == 0)

    def quit_if_node_gone() -> None:
        if node_gone(node_pid, parented):
            log.info("Voice node %d ended — menu bar helper exits", node_pid)
            NSApp().terminate_(None)

    # The node's pipe (start_helper). Started by hand in a terminal, there is none.
    from_node = None if sys.stdin is None or sys.stdin.isatty() else LineReader(sys.stdin.fileno())
    # None for a Python that is no app bundle (post_banner then uses osascript).
    center = NSUserNotificationCenter.defaultUserNotificationCenter()

    def tick() -> None:
        quit_if_node_gone()
        if from_node is None:
            return
        try:
            state, banners = read_node_state(from_node)
            if state:
                menu.show(**state)
                refresh()
            for banner in banners:
                post_banner(center, NSUserNotification, banner["title"], banner["body"])
        except Exception:
            log.exception("Menu bar: taking the node's lines failed")

    def act(what: str, action: Callable[[], None]) -> None:
        """Run a menu action. An exception must not reach AppKit."""
        try:
            action()
            refresh()
        except (ProcessLookupError, BrokenPipeError):
            quit_if_node_gone()
        except Exception:
            log.exception("Menu bar: %s failed", what)

    class VoiceNodeMenuTarget(NSObject):
        def mute_(self, _sender):
            act("mute", menu.toggle_mute)

        def stopSpeaking_(self, _sender):
            act("stop", menu.stop)

        def volume_(self, sender):
            act("volume", lambda: menu.set_volume(sender.doubleValue()))

        def showNotifications_(self, _sender):
            act("show notifications", menu.toggle_notifications)

        def openNotification_(self, sender):
            act("open notification", lambda: menu.open(sender.tag()))

        def markAllRead_(self, _sender):
            act("mark all read", menu.mark_all_read)

    target = VoiceNodeMenuTarget.alloc().init()
    bar_menu = NSMenu.alloc().init()
    for entry in (mute_item, stop_item):
        entry.setTarget_(target)
        bar_menu.addItem_(entry)
    # A slider in a menu item: a view with its label above it.
    volume_view = NSView.alloc().initWithFrame_(NSMakeRect(0, 0, 220, 48))
    volume_label = NSTextField.labelWithString_("Volume")
    volume_label.setFont_(NSFont.menuFontOfSize_(0))  # 0: the menu's own size
    volume_label.setFrame_(NSMakeRect(20, 26, 186, 18))
    slider = NSSlider.sliderWithValue_minValue_maxValue_target_action_(
        menu.volume, 0, FULL_VOLUME, target, "volume:"
    )
    slider.setContinuous_(True)  # act while it is dragged, not only on release
    slider.setFrame_(NSMakeRect(20, 4, 186, 22))
    volume_view.addSubview_(volume_label)
    volume_view.addSubview_(slider)
    volume_item = NSMenuItem.alloc().init()
    volume_item.setView_(volume_view)
    bar_menu.addItem_(volume_item)
    bar_menu.addItem_(NSMenuItem.separatorItem())
    bar_menu.addItem_(menu_item("Notifications"))  # the section's heading
    for entry in (*unread_items, none_item, read_all_item, show_item):
        entry.setTarget_(target)
        bar_menu.addItem_(entry)
    item.setMenu_(bar_menu)
    refresh()
    log.info(
        "Menu bar: speech controls and notifications (voice node %d); banners through %s",
        node_pid,
        "osascript" if center is None else "NSUserNotificationCenter",
    )

    timer = NSTimer.scheduledTimerWithTimeInterval_repeats_block_(WATCH_INTERVAL_S, True, lambda _timer: tick())
    # Also while the menu is open: the node's writes must not pile up in the pipe and block it.
    NSRunLoop.currentRunLoop().addTimer_forMode_(timer, NSRunLoopCommonModes)
    # The locals (status item, target, timer) stay alive while the loop runs, so the item stays shown.
    app.run()


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(description="Sovereign voice node: macOS menu bar helper")
    parser.add_argument("--node-pid", type=int, required=True, help="pid of the voice node to control")
    args = parser.parse_args(argv)
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s [voice-node menu-bar] %(message)s")
    # Ctrl+C in a terminal reaches the whole process group: end at once, like SIGTERM (the
    # node's stop_helper). AppKit's loop runs no Python code that a KeyboardInterrupt could reach.
    signal.signal(signal.SIGINT, signal.SIG_DFL)
    if not available():
        log.error("Menu bar helper needs macOS with PyObjC (AppKit)")
        sys.exit(1)
    if node_gone(args.node_pid, os.getppid() == args.node_pid):
        log.error("Voice node %d is not running", args.node_pid)
        sys.exit(1)
    run(args.node_pid)


if __name__ == "__main__":
    main()
