#!/usr/bin/env python3
"""macOS menu bar helper for the voice node: "Mute speech" and "Stop speaking".

A separate process, started by the node:

    python menu_bar.py --node-pid <pid>

"Mute speech" is a checkbox. While it is ticked, the node stops the clip that
plays, clears its queue and drops new speech; unticking it plays no backlog.
"Stop speaking" is a one-off stop, like the speaker button in Sovereign's
header. The icon shows whether speech is muted.

Why a process of its own: AppKit and pynput's keyboard listener both call the
Text Services Manager, and macOS aborts a process that calls it from two
threads at once (the node's push-to-talk thread and AppKit's main thread). In
two processes they never meet.

The helper tells the node what to do with POSIX signals (see STOP_SIGNAL,
MUTE_SIGNAL, UNMUTE_SIGNAL); the node handles them on its asyncio loop and
passes them on to the Sovereign server. The helper sends the state its
checkbox shows (mute on, mute off), never a toggle: two equal signals that
arrive together merge into one, which would lose a toggle but not a "mute
on". The node and the helper both start unmuted, and the helper is new with
each node.

The mute can also change without the menu (the server's voice.tts.mute, a
signal sent by hand). The node writes every change to the helper's standard
input (state_line), and the helper sets its checkbox from it (read_mute_state)
on its next tick. A pipe, not a signal: a signal sent to a helper that has not
yet set up its handler would end it.

The helper ends when the node ends: it checks the node four times a second
and quits once the node's pid is gone (or it lost the node as its parent), so
a killed node leaves no icon behind.

AppKit comes from PyObjC (pyobjc-framework-Cocoa), which pynput already
installs on macOS. Only the helper imports it, in run(); the node imports this
module for the signal numbers and available(), which loads no AppKit.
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

# How often the helper checks that the node still runs, and reads its mute state.
WATCH_INTERVAL_S = 0.25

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
    """Start the helper as a child process. Its log goes to the node's stdout and stderr.

    The node writes its mute changes to the child's stdin (state_line).
    """
    return subprocess.Popen(helper_command(node_pid), stdin=subprocess.PIPE)


def stop_helper(proc: subprocess.Popen, timeout: float = 2.0) -> None:
    """End the helper: SIGTERM, then SIGKILL if it is still there after `timeout`."""
    if proc.stdin is not None:
        try:
            proc.stdin.close()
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


def read_mute_state(fd: int) -> bool | None:
    """The latest mute state waiting on `fd`, or None when there is none. Never blocks."""
    data = b""
    while select.select([fd], [], [], 0)[0]:
        more = os.read(fd, 4096)
        if not more:
            break  # the node closed its end
        data += more
    lines = data.split(b"\n")[:-1]
    return lines[-1] == b"muted" if lines else None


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
    """The menu's state and actions, without AppKit. `send` delivers a signal to the node."""

    def __init__(self, send: Callable[[int], None]):
        self.muted = False
        self._send = send

    def toggle_mute(self) -> None:
        self.muted = not self.muted
        self._send(MUTE_SIGNAL if self.muted else UNMUTE_SIGNAL)

    def show(self, muted: bool) -> None:
        """Take the node's mute state. Sends nothing back."""
        self.muted = muted

    def stop(self) -> None:
        self._send(STOP_SIGNAL)

    def icon(self) -> tuple[str, str]:
        return MUTED if self.muted else SPEAKING


def signal_sender(node_pid: int) -> Callable[[int], None]:
    def send(signum: int) -> None:
        os.kill(node_pid, signum)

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
        NSMenu,
        NSMenuItem,
        NSStatusBar,
        NSVariableStatusItemLength,
    )
    from Foundation import NSObject, NSTimer

    parented = os.getppid() == node_pid
    menu = SpeechMenu(signal_sender(node_pid))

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
            muted = read_mute_state(state_fd)
            if muted is not None:
                menu.show(muted)
                refresh()
        except Exception:
            log.exception("Menu bar: reading the node's mute state failed")

    class VoiceNodeMenuTarget(NSObject):
        def mute_(self, _sender):
            try:
                menu.toggle_mute()
                refresh()
            except ProcessLookupError:
                quit_if_node_gone()
            except Exception:
                log.exception("Menu bar: mute failed")

        def stopSpeaking_(self, _sender):
            try:
                menu.stop()
            except ProcessLookupError:
                quit_if_node_gone()
            except Exception:
                log.exception("Menu bar: stop failed")

    target = VoiceNodeMenuTarget.alloc().init()
    bar_menu = NSMenu.alloc().init()
    for entry in (mute_item, stop_item):
        entry.setTarget_(target)
        bar_menu.addItem_(entry)
    item.setMenu_(bar_menu)
    refresh()
    log.info("Menu bar: Mute speech / Stop speaking (voice node %d)", node_pid)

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
