"""macOS menu bar item for the voice node: "Mute speech" and "Stop speaking".

"Mute speech" is a checkbox. While it is ticked, the node stops the clip that
plays, clears its queue and drops new speech; unticking it plays no backlog.
"Stop speaking" is a one-off stop, like the speaker button in Sovereign's
header. The icon shows whether speech is muted.

AppKit comes from PyObjC (pyobjc-framework-Cocoa), which pynput already
installs on macOS, so the menu needs no extra package. AppKit loads lazily, in
run(): on Linux, or on a Mac without PyObjC, available() is False and the node
runs without a menu, as before.

AppKit needs the main thread and its run loop. The node then runs its asyncio
loop in another thread (voice_node.run_with_menu_bar); the SpeechMenu
callbacks pass each click to that loop with call_soon_threadsafe.
"""

from __future__ import annotations

import importlib.util
import logging
import signal
import sys
from typing import Callable

log = logging.getLogger("voice-node")

# (SF Symbol, text fallback for a macOS without SF Symbols)
SPEAKING = ("speaker.wave.2.fill", "🔊")
MUTED = ("speaker.slash.fill", "🔇")


def available() -> bool:
    """True on macOS with PyObjC's AppKit installed."""
    return sys.platform == "darwin" and importlib.util.find_spec("AppKit") is not None


class SpeechMenu:
    """The menu's state and actions, without AppKit."""

    def __init__(self, on_mute: Callable[[bool], None], on_stop: Callable[[], None]):
        self.muted = False
        self._on_mute = on_mute
        self._on_stop = on_stop

    def toggle_mute(self) -> None:
        self.muted = not self.muted
        self._on_mute(self.muted)

    def stop(self) -> None:
        self._on_stop()

    def icon(self) -> tuple[str, str]:
        return MUTED if self.muted else SPEAKING


_target_class = None


def _target(menu: SpeechMenu, refresh: Callable[[], None]):
    """An NSObject that receives the menu items' actions (one class per process)."""
    global _target_class
    if _target_class is None:
        from Foundation import NSObject

        class VoiceNodeMenuTarget(NSObject):
            def mute_(self, _sender):
                try:
                    self.menu.toggle_mute()
                    self.refresh()
                except Exception:
                    log.exception("Menu bar: mute failed")

            def stopSpeaking_(self, _sender):
                try:
                    self.menu.stop()
                except Exception:
                    log.exception("Menu bar: stop failed")

        _target_class = VoiceNodeMenuTarget
    target = _target_class.alloc().init()
    target.menu = menu
    target.refresh = refresh
    return target


def run(menu: SpeechMenu) -> None:
    """Show the status item and run the AppKit loop on this (the main) thread until quit()."""
    from AppKit import (
        NSApplication,
        NSApplicationActivationPolicyAccessory,
        NSControlStateValueOff,
        NSControlStateValueOn,
        NSImage,
        NSMenu,
        NSMenuItem,
        NSStatusBar,
        NSVariableStatusItemLength,
    )
    from Foundation import NSTimer

    app = NSApplication.sharedApplication()
    app.setActivationPolicy_(NSApplicationActivationPolicyAccessory)  # no Dock icon

    item = NSStatusBar.systemStatusBar().statusItemWithLength_(NSVariableStatusItemLength)
    mute_item = NSMenuItem.alloc().initWithTitle_action_keyEquivalent_("Mute speech", "mute:", "")
    stop_item = NSMenuItem.alloc().initWithTitle_action_keyEquivalent_("Stop speaking", "stopSpeaking:", "")

    def refresh() -> None:
        symbol, text = menu.icon()
        label = "Sovereign speech muted" if menu.muted else "Sovereign speech on"
        image = NSImage.imageWithSystemSymbolName_accessibilityDescription_(symbol, label)
        button = item.button()
        if image is not None:
            image.setTemplate_(True)
            button.setImage_(image)
            button.setTitle_("")
        else:
            button.setTitle_(text)
        button.setToolTip_(label)
        mute_item.setState_(NSControlStateValueOn if menu.muted else NSControlStateValueOff)

    target = _target(menu, refresh)
    bar_menu = NSMenu.alloc().init()
    for entry in (mute_item, stop_item):
        entry.setTarget_(target)
        bar_menu.addItem_(entry)
    item.setMenu_(bar_menu)
    refresh()
    log.info("Menu bar: Mute speech / Stop speaking")

    # Ctrl+C in a terminal ends the loop. Python runs a signal handler only when the main
    # thread runs Python code, so a timer lets it in four times a second. SIGTERM
    # (launchd's stop) keeps its default: the process ends.
    signal.signal(signal.SIGINT, lambda _signum, _frame: _stop())
    NSTimer.scheduledTimerWithTimeInterval_repeats_block_(0.25, True, lambda _timer: None)
    # The locals (status item, target) stay alive while the loop runs, so the item stays shown.
    app.run()


def quit() -> None:
    """Make run() return; safe from any thread, also before the loop starts.

    Not AppHelper.stopEventLoop: outside runEventLoop it calls NSApp.terminate_,
    which exits the process with status 0 at once (a failed node would then not
    restart under launchd).
    """
    from PyObjCTools import AppHelper

    AppHelper.callAfter(_stop)


def _stop() -> None:
    """On the main thread: end NSApp.run(). stop_ takes effect after the next event, so post one."""
    from AppKit import NSApp, NSEvent, NSEventTypeApplicationDefined

    app = NSApp()
    app.stop_(None)
    wake = NSEvent.otherEventWithType_location_modifierFlags_timestamp_windowNumber_context_subtype_data1_data2_(
        NSEventTypeApplicationDefined, (0, 0), 0, 0, 0, None, 0, 0, 0
    )
    app.postEvent_atStart_(wake, True)
