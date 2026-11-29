#!/usr/bin/env python3
"""macOS menu bar helper for the voice node: "Mute speech", "Stop speaking" and
a "Volume" slider.

A separate process, started by the node:

    python menu_bar.py --node-pid <pid>

"Mute speech" is a checkbox. While it is ticked, the node stops the clip that
plays, clears its queue and drops new speech; unticking it plays no backlog.
The mute belongs to the device name: the speaker button in a Sovereign tab's
header shows and sets the same state. "Stop speaking" is a one-off stop of the
reply that plays. "Volume" (0–100 %) sets the level the node plays at. The icon shows
whether speech is muted.

Why a process of its own: AppKit and pynput's keyboard listener both call the
Text Services Manager, and macOS aborts a process that calls it from two
threads at once (the node's push-to-talk thread and AppKit's main thread). In
two processes they never meet.

Helper → node, mute and stop: POSIX signals (see STOP_SIGNAL, MUTE_SIGNAL,
UNMUTE_SIGNAL); the node handles them on its asyncio loop and passes them on to
the Sovereign server. The helper sends the state its checkbox shows (mute on,
mute off), never a toggle: two equal signals that arrive together merge into
one, which would lose a toggle but not a "mute on".

Helper → node, volume: a signal carries no value, so the helper writes a
`volume <0-100>` line (volume_line) to its standard output, a pipe the node
reads. It writes one line for each new whole percent while the slider moves,
and the node takes only the latest of the lines that wait. The volume stays on
the node; the server never hears of it. A helper started by hand has no such
pipe, so its slider changes nothing.

Node → helper: the Sovereign server owns the mute, and the node keeps the
volume. The node writes the volume when it starts the helper, and every mute
change (one from the menu, the server or a signal sent by hand), to the
helper's standard input (state_line, volume_line). The helper sets its checkbox
and slider from these lines (read_node_state) on its next tick. A pipe, not a
signal: a signal sent to a helper that has not yet set up its handler would end
it. A click that the node refuses (it is not connected to the server) gets the
unchanged state back, which unticks or reticks the box.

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

    The node writes its state to the child's stdin and reads the volume from its stdout.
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


def latest_volume(lines: list[bytes]) -> int | None:
    """The percent of the last valid volume line in `lines`, or None when there is none."""
    for line in reversed(lines):
        word, _, value = line.partition(b" ")
        if word == b"volume" and value.isdigit() and int(value) <= FULL_VOLUME:
            return int(value)
    return None


def read_lines(fd: int) -> tuple[list[bytes], bool]:
    """The lines waiting on `fd`, and True once the other end has closed it. Never blocks.

    Each line is written whole (it is far shorter than PIPE_BUF), so none arrives in parts.
    """
    data = b""
    closed = False
    while not closed and select.select([fd], [], [], 0)[0]:
        more = os.read(fd, 4096)
        closed = not more
        data += more
    return data.split(b"\n")[:-1], closed


def read_node_state(fd: int) -> tuple[bool | None, int | None]:
    """The latest mute and volume waiting on `fd`, each None when there is no news. Never blocks."""
    lines, _closed = read_lines(fd)
    mutes = [line == b"muted" for line in lines if line in (b"muted", b"speaking")]
    return (mutes[-1] if mutes else None), latest_volume(lines)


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

    `send` delivers a signal to the node, `send_volume` a volume in percent.
    """

    def __init__(self, send: Callable[[int], None], send_volume: Callable[[int], None]):
        self.muted = False
        self.volume = FULL_VOLUME
        self._send = send
        self._send_volume = send_volume

    def toggle_mute(self) -> None:
        self.muted = not self.muted
        self._send(MUTE_SIGNAL if self.muted else UNMUTE_SIGNAL)

    def set_volume(self, value: float) -> None:
        """The slider moved to `value`. Only a new whole percent goes to the node."""
        percent = min(FULL_VOLUME, max(0, round(value)))
        if percent != self.volume:
            self.volume = percent
            self._send_volume(percent)

    def show(self, muted: bool | None = None, volume: int | None = None) -> None:
        """Take what the node says (None: no news). Sends nothing back."""
        if muted is not None:
            self.muted = muted
        if volume is not None:
            self.volume = volume

    def stop(self) -> None:
        self._send(STOP_SIGNAL)

    def icon(self) -> tuple[str, str]:
        return MUTED if self.muted else SPEAKING


def signal_sender(node_pid: int) -> Callable[[int], None]:
    def send(signum: int) -> None:
        os.kill(node_pid, signum)

    return send

def volume_sender(fd: int) -> Callable[[int], None]:
    def send(percent: int) -> None:
        os.write(fd, volume_line(percent))

    return send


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
        NSMenu,
        NSMenuItem,
        NSSlider,
        NSStatusBar,
        NSTextField,
        NSVariableStatusItemLength,
        NSView,
    )
    from Foundation import NSMakeRect, NSObject, NSTimer

    parented = os.getppid() == node_pid
    menu = SpeechMenu(signal_sender(node_pid), volume_sender(sys.stdout.fileno()))

    app = NSApplication.sharedApplication()
    app.setActivationPolicy_(NSApplicationActivationPolicyAccessory)  # no Dock icon

    item = NSStatusBar.systemStatusBar().statusItemWithLength_(NSVariableStatusItemLength)
    mute_item = NSMenuItem.alloc().initWithTitle_action_keyEquivalent_("Mute speech", "mute:", "")
    stop_item = NSMenuItem.alloc().initWithTitle_action_keyEquivalent_("Stop speaking", "stopSpeaking:", "")

    icons = {state: hex_image(state == MUTED) for state in (SPEAKING, MUTED)}

    def refresh() -> None:
        label = "Sovereign speech muted" if menu.muted else "Sovereign speech on"
        button = item.button()
        button.setImage_(icons[menu.icon()])
        button.setTitle_("")
        button.setToolTip_(label)
        mute_item.setState_(NSControlStateValueOn if menu.muted else NSControlStateValueOff)
        slider.setIntValue_(menu.volume)

    def quit_if_node_gone() -> None:
        if node_gone(node_pid, parented):
            log.info("Voice node %d ended — menu bar helper exits", node_pid)
            NSApp().terminate_(None)

    # The node's pipe (start_helper). Started by hand in a terminal, there is none.
    state_fd = None if sys.stdin is None or sys.stdin.isatty() else sys.stdin.fileno()

    def tick() -> None:
        quit_if_node_gone()
        if state_fd is None:
            return
        try:
            muted, volume = read_node_state(state_fd)
            if muted is not None or volume is not None:
                menu.show(muted, volume)
                refresh()
        except Exception:
            log.exception("Menu bar: reading the node's state failed")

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
    item.setMenu_(bar_menu)
    refresh()
    log.info("Menu bar: Mute speech / Stop speaking / Volume (voice node %d)", node_pid)

    NSTimer.scheduledTimerWithTimeInterval_repeats_block_(WATCH_INTERVAL_S, True, lambda _timer: tick())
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
