# -*- coding: utf-8 -*-
"""AU native marker commands (WM_COMMAND), no clicking the Markers panel.

Verified on Audition 26.0.0.56:
  35593  Move playhead to next point  -- ALSO selects that marker in the Markers panel
  35594  Move playhead to previous point
  35079  Delete selected markers   (one undo step)
  35081  Rename selected marker    (opens an inline editor inside the Markers panel)
  35080  Delete all markers
  35073  Add cue marker

So a marker can be selected without any mouse work: seek just before it (JSX
AU_SEEK), then post 35593; the panel selection follows the playhead.

Usage:
  python au_marks.py next            # playhead -> next point (selects it)
  python au_marks.py prev
  python au_marks.py del-selected    # delete whatever is selected
  python au_marks.py rename-selected "new name"
  python au_marks.py del-all
"""
import ctypes
import sys
import time
from ctypes import wintypes as wt

u = ctypes.WinDLL("user32", use_last_error=True)
u.FindWindowW.restype = wt.HWND
u.FindWindowW.argtypes = [wt.LPCWSTR, wt.LPCWSTR]

CMD_DELETE_SELECTED = 35079
CMD_DELETE_ALL = 35080
CMD_RENAME_SELECTED = 35081
CMD_ADD_CUE = 35073
CMD_NEXT_POINT = 35593
CMD_PREV_POINT = 35594

WM_COMMAND = 0x0111
WM_SETTEXT = 0x000C
WM_KEYDOWN = 0x0100
WM_KEYUP = 0x0101
VK_RETURN = 0x0D


def au_window():
    h = u.FindWindowW("audition26", None)
    if not h:
        raise RuntimeError("Audition window not found (class audition26)")
    return h


def post(cid, hwnd=None):
    h = hwnd or au_window()
    return bool(u.PostMessageW(h, WM_COMMAND, cid, 0))


def next_point():
    return post(CMD_NEXT_POINT)


def prev_point():
    return post(CMD_PREV_POINT)


def delete_selected():
    return post(CMD_DELETE_SELECTED)


def delete_all():
    return post(CMD_DELETE_ALL)


def _edits(hwnd):
    out = []
    CB = ctypes.WINFUNCTYPE(wt.BOOL, wt.HWND, wt.LPARAM)

    def cb(h, l):
        buf = ctypes.create_unicode_buffer(64)
        u.GetClassNameW(h, buf, 64)
        if buf.value == "Edit":
            r = wt.RECT()
            u.GetWindowRect(h, ctypes.byref(r))
            out.append((h, r.left, r.top, r.right - r.left, r.bottom - r.top))
        return True

    u.EnumChildWindows(hwnd, CB(cb), 0)
    return out


def rename_selected(name, wait=0.5, tries=6):
    """Rename the selected marker. 35081 opens an in-panel EDIT; we fill it by
    WM_SETTEXT and confirm with Enter, so no typing/IME involved."""
    h = au_window()
    if not post(CMD_RENAME_SELECTED, h):
        return False
    tgt = None
    for _ in range(tries):
        time.sleep(wait)
        cand = [e for e in _edits(h) if e[1] < 200 and e[2] > 300 and e[3] > 20]
        if cand:
            tgt = cand[0]
            break
    if not tgt:
        return False
    edit = tgt[0]
    u.SendMessageW(edit, WM_SETTEXT, 0, ctypes.c_wchar_p(name))
    time.sleep(0.15)
    u.PostMessageW(edit, WM_KEYDOWN, VK_RETURN, 0)
    u.PostMessageW(edit, WM_KEYUP, VK_RETURN, 0)
    time.sleep(0.25)
    return True


def main(argv=None):
    argv = list(sys.argv[1:] if argv is None else argv)
    if not argv:
        print(__doc__)
        return 1
    cmd = argv[0]
    if cmd == "next":
        print("ok" if next_point() else "fail")
    elif cmd == "prev":
        print("ok" if prev_point() else "fail")
    elif cmd == "del-selected":
        print("ok" if delete_selected() else "fail")
    elif cmd == "del-all":
        print("ok" if delete_all() else "fail")
    elif cmd == "rename-selected":
        if len(argv) < 2:
            print("need a name")
            return 1
        print("ok" if rename_selected(argv[1]) else "no-rename-editor")
    else:
        print("unknown command: " + cmd)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
