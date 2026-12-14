#!/usr/bin/env python3
"""The stella machine's accessibility helper.

`vm_find`, `vm_do` and `vm_wait` are thin shims over this program: it walks the
AT-SPI tree of one application and answers one JSON object on stdout. The
platform knowledge lives here rather than in the server because the tree is
only reachable from inside the machine.

WHY A TREE. A screenshot tells the model what the screen looks like; it does
not say which of two identical buttons it is about to press, what a field is
called, or whether the click did anything. The accessibility tree answers
those with names and roles, and an action taken on a named element either
happened to that element or failed — it cannot land on a neighbour because the
layout moved.

REFS. `find` returns refs of the form `@s3f2a1:e12`: a snapshot id and the
element's index in that snapshot. The snapshot (each element's path from the
application root, plus its role and name) is written to disk, because every
tool call is a separate `podman exec` and therefore a separate process — an
in-memory store would be empty by the time `do` runs. `do` re-reads the live
tree, follows the stored path, and refuses the ref if the element's role or
name no longer matches: a ref that no longer identifies what it named is
refused rather than aimed at whatever now occupies that position.

Input: one JSON object on argv[1]. Output: one JSON object on stdout. Anything
that goes wrong is an `error` field holding a sentence a person can read — the
caller shows it to the agent verbatim, so a traceback is not an answer.
"""

import json
import os
import subprocess
import sys
import time

import pyatspi

# A tree walk is bounded so a wedged application cannot hold the run.
WALK_BUDGET_S = 8.0
# How deep the walk descends. Web content nests layout containers several
# levels before the first real widget.
MAX_DEPTH = 40
# Elements one `find` may answer.
DEFAULT_LIMIT = 20
MAX_LIMIT = 60

# Where snapshots are kept. Under /tmp because they are scratch: a machine
# restart drops them, and a ref from before the restart correctly fails.
# One directory per display: a ref names a path in the tree it was read from,
# and two agents' desktops are two trees. DISPLAY is indexed rather than read
# with a default, because without a display there is no tree to read at all.
DISPLAY = os.environ["DISPLAY"]
SNAPSHOT_DIR = os.path.join("/tmp/lumisca-a11y/snapshots", DISPLAY.lstrip(":"))
MAX_SNAPSHOTS = 8

# Roles an agent can act on, whether or not the toolkit advertises an action.
INTERACTIVE_ROLES = {
    "push button",
    "toggle button",
    "check box",
    "radio button",
    "combo box",
    "entry",
    "password text",
    "slider",
    "spin button",
    "menu item",
    "check menu item",
    "radio menu item",
    "page tab",
    "link",
    "tree item",
    "table cell",
    "list item",
    "option",
}

# Container roles that carry no meaning of their own. Reported only when the
# toolkit gave them a name (which an application does for a real region).
LAYOUT_ROLES = {
    "panel",
    "group",
    "filler",
    "section",
    "scroll pane",
    "viewport",
    "tool bar",
    "menu bar",
    "status bar",
    "application",
}

# Top-level children that are a window a person would name. A menu or a
# tooltip is not one: it belongs to the window that opened it.
WINDOW_ROLES = {"frame", "dialog", "alert", "window"}

# Roles whose text content is worth reporting separately from the name.
TEXT_ROLES = {
    "label",
    "paragraph",
    "heading",
    "static",
    "table cell",
    "list item",
}

# The action an agent means by "click", most specific first. A toolkit names
# its primary action differently (`press` for a GTK button, `click` for a web
# one, `jump` for a link, `doDefault` for a table cell).
PRIMARY_ACTIONS = (
    "click",
    "press",
    "activate",
    "select",
    "doDefault",
    "jump",
    "open",
)


def state_flags(node):
    """The states worth reporting, as words an agent can act on."""
    try:
        state = node.getState()
    except Exception:
        return []
    flags = []
    for name in (
        "ENABLED",
        "FOCUSED",
        "CHECKED",
        "EXPANDED",
        "SELECTED",
        "EDITABLE",
        "SHOWING",
    ):
        bit = getattr(pyatspi, "STATE_" + name, None)
        if bit is None:
            continue
        try:
            if state.contains(bit):
                flags.append(name.lower())
        except Exception:
            pass
    return flags


def bounds_of(node):
    """Screen rectangle of a node, or None when it cannot be read."""
    try:
        extent = node.queryComponent().getExtents(pyatspi.DESKTOP_COORDS)
    except Exception:
        return None
    if extent is None:
        return None
    return {
        "x": extent.x,
        "y": extent.y,
        "width": extent.width,
        "height": extent.height,
    }


def actions_of(node):
    """The action names a node advertises, in the toolkit's order."""
    try:
        action = node.queryAction()
    except Exception:
        return []
    names = []
    for i in range(action.nActions):
        try:
            names.append(action.getName(i))
        except Exception:
            pass
    return names


def text_of(node):
    """The text content of a node: a field's value, or a label's words.

    Object replacement characters stand in for embedded children (an icon, a
    button inside a toolbar); they are not words an agent can read, so they
    are dropped. A panel that says nothing else then reads as empty.
    """
    try:
        value = node.queryText().getText(0, -1)
        if value:
            return value.replace("\ufffc", "").strip()
    except Exception:
        pass
    if node.getRoleName() in TEXT_ROLES:
        return node.name or ""
    return ""


def children_of(node):
    out = []
    try:
        count = node.childCount
    except Exception:
        return out
    for i in range(count):
        try:
            child = node.getChildAtIndex(i)
        except Exception:
            continue
        if child is not None:
            out.append(child)
    return out


def node_at(app, path):
    """Follow a stored path from the application root."""
    node = app
    for index in path:
        try:
            node = node.getChildAtIndex(index)
        except Exception:
            return None
        if node is None:
            return None
    return node


def walk(app):
    """Every node of an application with the child-index path that reaches it.

    The path is built HERE, as the walk descends, rather than asked of each
    node afterwards: a node's `getIndexInParent` counts from its real parent
    up to the desktop, which is not the frame a walk from the application
    started at (an application's own index on the desktop, and the -1 an
    unparented frame answers, both leak in). A ref built from that chain points
    at a different element the next time it is followed.

    Iterative, because a web page nests deeper than Python's recursion limit,
    and bounded in depth and time. A walk that runs out of budget returns what
    it saw and says so, so a caller never mistakes a cut tree for a complete
    one.
    """
    started = time.time()
    out = []
    stack = [(app, (), 0)]
    complete = True
    while stack:
        if time.time() - started > WALK_BUDGET_S:
            complete = False
            break
        node, path, depth = stack.pop()
        out.append((node, path))
        if depth >= MAX_DEPTH:
            continue
        # Reversed so the children come out in document order.
        stack.extend(
            (child, path + (index,), depth + 1)
            for index, child in reversed(list(enumerate(children_of(node))))
        )
    return out, complete


def application_of(desktop, wanted):
    """The application whose name matches `wanted` (case-insensitive).

    An exact match wins over a substring, so `chromium` finds "Chromium" and a
    name that happens to be a prefix of another does not shadow it. Several
    substring matches are an error that names them: picking one would be a
    guess about which window the agent meant.
    """
    named = []
    for index in range(desktop.childCount):
        try:
            app = desktop.getChildAtIndex(index)
        except Exception:
            continue
        if app is None:
            continue
        name = app.name or ""
        if name:
            named.append((name, app))
    lowered = wanted.lower()
    exact = [app for name, app in named if name.lower() == lowered]
    if exact:
        return exact[0], [name for name, _ in named]
    partial = [(name, app) for name, app in named if lowered in name.lower()]
    if len(partial) == 1:
        return partial[0][1], [name for name, _ in named]
    if len(partial) > 1:
        raise LookupError(
            f"more than one application matches {wanted!r}: "
            + ", ".join(repr(name) for name, _ in partial)
            + ". Name one of them exactly."
        )
    return None, [name for name, _ in named]


def rectangle_contains(outer, inner):
    return (
        outer is not None
        and inner is not None
        and outer["x"] <= inner["x"]
        and outer["y"] <= inner["y"]
        and outer["x"] + outer["width"] >= inner["x"] + inner["width"]
        and outer["y"] + outer["height"] >= inner["y"] + inner["height"]
    )


def window_list(app):
    """The application's top-level windows, in the toolkit's order.

    A window id is positional: w1 is the first frame or dialog under the
    application. The order is stable while those windows exist, which is
    enough for one find, tree or wait to name one. The title is the name a
    person reads, and it is what a caller should use when it has one.
    """
    windows = []
    try:
        count = app.childCount
    except Exception:
        return windows
    for index in range(count):
        try:
            child = app.getChildAtIndex(index)
        except Exception:
            continue
        if child is None:
            continue
        role = child.getRoleName()
        if role not in WINDOW_ROLES:
            continue
        states = state_flags(child)
        try:
            active = child.getState().contains(pyatspi.STATE_ACTIVE)
        except Exception:
            active = False
        windows.append({
            "index": index,
            "id": f"w{len(windows) + 1}",
            "node": child,
            "role": role,
            "name": child.name or "",
            "bounds": bounds_of(child),
            "states": states,
            "active": active,
        })
    # Chromium publishes small internal frames (a toolbar, an overlay) as
    # top-level siblings of the real window. A frame that lies entirely inside
    # another frame is not a window a person would name; a dialog is kept even
    # when it sits inside the main window, because that is exactly the window
    # a modal step happens in.
    kept = []
    for window in windows:
        if window["role"] == "frame" and any(
            other is not window
            and other["role"] == "frame"
            and other["bounds"] != window["bounds"]
            and rectangle_contains(other["bounds"], window["bounds"])
            for other in windows
        ):
            continue
        kept.append(window)
    for position, window in enumerate(kept):
        window["id"] = f"w{position + 1}"
    return kept


def describe_windows(windows):
    """The one-line list a failed window lookup leaves behind."""
    if not windows:
        return "the application has no top-level windows"
    return ", ".join(
        f'{window["id"]} "{window["name"] or window["role"]}"'
        for window in windows
    )


def resolve_window(app, wanted):
    """The window a caller named by id or title, or None when it named none.

    An id is exact, an exact title wins over a substring, and several
    substring matches are an error that names them: picking one would be a
    guess about which window the agent meant.
    """
    if wanted is None or str(wanted).strip() == "":
        return None
    text = str(wanted).strip()
    windows = window_list(app)
    by_id = [window for window in windows if window["id"].lower() == text.lower()]
    if len(by_id) == 1:
        return by_id[0]
    exact = [
        window for window in windows
        if (window["name"] or "").lower() == text.lower()
    ]
    if len(exact) == 1:
        return exact[0]
    partial = [
        window for window in windows
        if text.lower() in (window["name"] or "").lower()
    ]
    if len(partial) == 1:
        return partial[0]
    if len(partial) > 1:
        raise ValueError(
            f"more than one window matches {text!r}: "
            + ", ".join(
                f'{window["id"]} "{window["name"]}"' for window in partial
            )
            + ". Name one of them by id or exact title."
        )
    raise ValueError(
        f"no window matches {text!r} (windows: {describe_windows(windows)})."
    )


def window_map(windows):
    return {window["index"]: window for window in windows}


def window_at(windows_by_index, path):
    """The window a node path belongs to, or None for an app-level node."""
    if not path:
        return None
    return windows_by_index.get(path[0])


def describe(node):
    role = node.getRoleName()
    return {
        "role": role,
        "name": node.name or "",
        "text": text_of(node),
        "states": state_flags(node),
        "actions": actions_of(node),
        "bounds": bounds_of(node),
    }


def matches(record, role, name, text):
    if role is not None and record["role"] != role:
        return False
    if name is not None and name.lower() not in record["name"].lower():
        return False
    if text is not None:
        haystack = (record["name"] + "\n" + record["text"]).lower()
        if text.lower() not in haystack:
            return False
    return True


def is_actionable(record):
    """Whether a record is something an agent can act on or point at."""
    if record["role"] in INTERACTIVE_ROLES:
        return True
    # `showContextMenu` is advertised on nearly every node of a web page and
    # says nothing about whether the node is a control.
    return any(name != "showContextMenu" for name in record["actions"])


def is_control(record):
    """Whether a record is a control, rather than a container that happens to
    answer `doDefault`.

    A Chromium panel advertises `doDefault` on every level of its layout; a
    tree that mints a ref for each of them is a tree of wrappers with the one
    button buried inside. Layout roles are excluded even when they answer an
    action; an interactive role or a named non-layout element is kept.
    """
    if record["role"] in WINDOW_ROLES:
        return False
    if record["role"] in INTERACTIVE_ROLES:
        return True
    if record["role"] in LAYOUT_ROLES:
        return False
    return any(name != "showContextMenu" for name in record["actions"])


# --- snapshots -------------------------------------------------------------


def snapshot_id():
    """An id unique enough for one machine's short-lived snapshots."""
    return f"s{int(time.time() * 1000) % 100000:05d}{os.getpid() % 100:02d}"


def save_snapshot(app_name, nodes, *, kind="find", window=None,
                  scope=None, detailed=False):
    """Write one walk to disk and return its id.

    Every tool call is its own process, so the tree a `find` returned cannot
    be kept in memory for the `do` that follows. The store is bounded: the
    oldest files are removed as new ones arrive, so a long conversation cannot
    fill the machine's disk with trees.

    A tree snapshot also keeps each row's text and states, because a later
    `since` diff compares those fields. A find snapshot keeps only what a ref
    needs to be resolved, which is smaller and is the common case.
    """
    identifier = snapshot_id()
    os.makedirs(SNAPSHOT_DIR, exist_ok=True)
    elements = []
    for node, path in nodes:
        element = {
            "path": list(path),
            "role": node.getRoleName(),
            "name": node.name or "",
        }
        if detailed:
            element["text"] = text_of(node)
            element["states"] = state_flags(node)
            element["bounds"] = bounds_of(node)
            element["depth"] = max(len(path) - 1, 0)
        elements.append(element)
    payload = {
        "id": identifier,
        "app": app_name,
        "kind": kind,
        "window": window,
        "scope": scope,
        "elements": elements,
    }
    target = os.path.join(SNAPSHOT_DIR, identifier + ".json")
    tmp = target + ".tmp"
    with open(tmp, "w", encoding="utf-8") as handle:
        json.dump(payload, handle, ensure_ascii=False)
    os.replace(tmp, target)
    prune_snapshots()
    return identifier


def prune_snapshots():
    """Keep the newest MAX_SNAPSHOTS files."""
    try:
        names = [n for n in os.listdir(SNAPSHOT_DIR) if n.endswith(".json")]
    except OSError:
        return
    if len(names) <= MAX_SNAPSHOTS:
        return
    paths = [os.path.join(SNAPSHOT_DIR, name) for name in names]
    paths.sort(key=lambda p: os.path.getmtime(p), reverse=True)
    for stale in paths[MAX_SNAPSHOTS:]:
        try:
            os.remove(stale)
        except OSError:
            pass


def load_snapshot(identifier):
    path = os.path.join(SNAPSHOT_DIR, identifier + ".json")
    try:
        with open(path, encoding="utf-8") as handle:
            return json.load(handle)
    except (OSError, json.JSONDecodeError):
        return None


# --- refs ------------------------------------------------------------------


def parse_ref(ref):
    """Split `@<snapshot>:e<index>` into its parts."""
    if not ref.startswith("@") or ":e" not in ref:
        raise ValueError(
            f"not a ref: {ref!r}. Use a value that find returned "
            "(they look like @s12345:e3)."
        )
    identifier, _, index = ref[1:].partition(":e")
    try:
        return identifier, int(index)
    except ValueError:
        raise ValueError(f"not a ref: {ref!r}") from None


def resolve(request):
    """The live node a ref names, re-identified against the current tree."""
    identifier, index = parse_ref(require(request, "ref"))
    snapshot = load_snapshot(identifier)
    if snapshot is None:
        raise LookupError(
            f"the snapshot {identifier} is gone (the machine restarted, or it "
            "was replaced). Run find again and use the new ref."
        )
    elements = snapshot["elements"]
    if index < 0 or index >= len(elements):
        raise ValueError(f"no element e{index} in snapshot {identifier}")
    element = elements[index]

    app, known = application_of(
        pyatspi.Registry.getDesktop(0), snapshot["app"]
    )
    if app is None:
        raise LookupError(
            f"the application {snapshot['app']!r} is no longer running"
            + (f" (running: {', '.join(known)})" if known else "")
        )
    node = node_at(app, element["path"])
    if node is None:
        raise LookupError(
            f"the element {request['ref']} is gone: the window changed. "
            "Run find again."
        )
    if node.getRoleName() != element["role"] or (node.name or "") != element["name"]:
        raise LookupError(
            f"the element {request['ref']} no longer matches what was found "
            f"({element['role']} {element['name']!r} is now "
            f"{node.getRoleName()} {node.name or ''!r}). Run find again."
        )
    return app, node, tuple(element["path"])


# --- commands --------------------------------------------------------------


def cmd_windows(request):
    """List the application's top-level windows, with the names and ids a
    find, tree or wait can use to scope themselves to one."""
    app, known = application_of(
        pyatspi.Registry.getDesktop(0), require(request, "app")
    )
    if app is None:
        return {
            "error": f"no running application matches {request['app']!r}"
            + (f" (running: {', '.join(known)})" if known else ""),
            "running": known,
        }
    windows = window_list(app)
    return {
        "app": request["app"],
        "count": len(windows),
        "windows": [
            {
                "id": window["id"],
                "name": window["name"],
                "role": window["role"],
                "bounds": window["bounds"],
                "states": window["states"],
                "active": window["active"],
            }
            for window in windows
        ],
    }


def cmd_find(request):
    """Locate elements by role, name or text, and mint refs for them."""
    app, known = application_of(
        pyatspi.Registry.getDesktop(0), require(request, "app")
    )
    if app is None:
        return {
            "error": f"no running application matches {request['app']!r}"
            + (f" (running: {', '.join(known)})" if known else ""),
            "running": known,
        }
    windows = window_list(app)
    by_index = window_map(windows)
    wanted_window = (
        resolve_window(app, request.get("window"))
        if request.get("window")
        else None
    )
    nodes, complete = walk(app)
    identifier = save_snapshot(request["app"], nodes)

    role = request.get("role")
    name = request.get("name")
    text = request.get("text")
    limit = min(max(int(request.get("limit", DEFAULT_LIMIT)), 1), MAX_LIMIT)
    # `actionable` (default yes) filters to what an agent can act on;
    # `actionable: "no"` removes that filter so text and containers can be read
    # too. Layout scaffolding is always skipped — it is not something an agent
    # can use, and naming every wrapper buries the controls it can — unless the
    # caller asked for that role by name.
    only_actionable = bool(request.get("actionable", True))

    found = []
    for index, (node, path) in enumerate(nodes):
        window = window_at(by_index, path)
        if wanted_window is not None and (
            window is None or window["id"] != wanted_window["id"]
        ):
            continue
        record = describe(node)
        if record["role"] == "application":
            continue
        if only_actionable and not is_actionable(record):
            continue
        if not matches(record, role, name, text):
            continue
        if record["name"] == "" and record["text"].strip() == "":
            # Nothing to tell the agent about, and nothing it could ask for by
            # name later. Its children are still in the walk.
            continue
        if record["role"] in LAYOUT_ROLES and role != record["role"]:
            continue
        record["ref"] = f"@{identifier}:e{index}"
        record["window"] = window["id"] if window is not None else None
        record["window_name"] = (
            window["name"] if window is not None else None
        )
        found.append(record)
        if len(found) >= limit:
            break

    answer = {
        "snapshot": identifier,
        "app": request["app"],
        "complete": complete,
        "count": len(found),
        "matches": found,
    }
    if wanted_window is not None:
        answer["window"] = {
            "id": wanted_window["id"],
            "name": wanted_window["name"],
        }
    # A control of zero size is one the toolkit keeps but does not draw (a
    # hidden toolbar button, a collapsed panel): reporting it first is how an
    # agent acts on something nobody can see. They are kept (a caller asking
    # for them by role must still find them) but listed last.
    found.sort(key=lambda record: (
        record["bounds"] is None
        or record["bounds"]["width"] == 0
        or record["bounds"]["height"] == 0
    ))
    if not found:
        # Telling a mistyped role from an empty window is the difference
        # between "look again" and "that control is not there".
        answer["roles_present"] = sorted({
            node.getRoleName() for node, _path in nodes
            if node.getRoleName() != "application"
        })
    return answer


def tree_included(record):
    """Whether a tree row tells the agent something it can use.

    Anonymous layout wrappers are dropped: naming every panel between a
    window and its first button buries the button. A named container stays,
    because the name is what a person calls that region.
    """
    return (
        record["role"] in WINDOW_ROLES
        or is_control(record)
        or record["name"] != ""
        or record["text"].strip() != ""
    )


def snapshot_key(value):
    """The snapshot id inside a `since` value: an id or a ref."""
    text = str(value).strip()
    if text.startswith("@"):
        text = text[1:]
    return text.split(":", 1)[0]


def cmd_tree(request):
    """Read a bounded tree, or only what changed since an earlier read.

    A tree row carries the same ref a find would mint, so a caller can read
    the structure first and act on any control it saw. The snapshot is the
    rows that were returned, not every node walked: a ref is an index into
    that list, and a later `do` follows the path it stores.
    """
    app, known = application_of(
        pyatspi.Registry.getDesktop(0), require(request, "app")
    )
    if app is None:
        return {
            "error": f"no running application matches {request['app']!r}"
            + (f" (running: {', '.join(known)})" if known else ""),
            "running": known,
        }
    windows = window_list(app)
    by_index = window_map(windows)
    wanted_window = (
        resolve_window(app, request.get("window"))
        if request.get("window")
        else None
    )
    max_depth = min(max(int(request.get("max_depth", 12)), 1), MAX_DEPTH)
    limit = min(max(int(request.get("limit", 200)), 1), 500)
    scope = {"max_depth": max_depth, "limit": limit}
    nodes, complete = walk(app)
    rows = []
    kept = []
    truncated = False
    for node, path in nodes:
        if not path:
            continue
        window = window_at(by_index, path)
        if wanted_window is not None and (
            window is None or window["id"] != wanted_window["id"]
        ):
            continue
        depth = len(path) - 1
        if wanted_window is not None:
            depth -= 1
        if depth < 0:
            depth = 0
        if depth > max_depth:
            continue
        record = describe(node)
        if record["role"] == "application":
            continue
        if not tree_included(record):
            continue
        if len(rows) >= limit:
            truncated = True
            break
        rows.append({
            "index": len(rows),
            "depth": depth,
            "path": list(path),
            "role": record["role"],
            "name": record["name"],
            "text": record["text"],
            "states": record["states"],
            "actions": record["actions"],
            "bounds": record["bounds"],
            "window": window["id"] if window is not None else None,
            "window_name": window["name"] if window is not None else None,
            "actionable": is_control(record),
        })
        kept.append((node, path))

    identifier = save_snapshot(
        request["app"],
        kept,
        kind="tree",
        window=wanted_window["id"] if wanted_window is not None else None,
        scope=scope,
        detailed=True,
    )
    for row in rows:
        row["ref"] = (
            f"@{identifier}:e{row['index']}" if row["actionable"] else None
        )

    since = request.get("since")
    added = []
    changed = []
    removed = []
    since_status = None
    if since:
        old = load_snapshot(snapshot_key(since))
        current = {tuple(row["path"]): row for row in rows}
        if old is None:
            since_status = "snapshot_gone"
        elif old.get("kind") != "tree":
            since_status = "not_a_tree"
        elif old.get("app") != request["app"]:
            since_status = "other_app"
        elif (old.get("window") or None) != (
            wanted_window["id"] if wanted_window is not None else None
        ):
            since_status = "other_window"
        elif old.get("scope") != scope:
            since_status = "other_scope"
        else:
            since_status = "ok"
            old_map = {
                tuple(element["path"]): element
                for element in old.get("elements", [])
            }
            for row in rows:
                previous = old_map.get(tuple(row["path"]))
                if previous is None:
                    row["change"] = "added"
                    added.append(row)
                elif (
                    previous.get("role") != row["role"]
                    or previous.get("name") != row["name"]
                    or previous.get("text") != row["text"]
                    or previous.get("states") != row["states"]
                ):
                    row["change"] = "changed"
                    changed.append(row)
            for path, element in old_map.items():
                if path in current:
                    continue
                removed.append({
                    "depth": element.get("depth", 0),
                    "role": element.get("role", ""),
                    "name": element.get("name", ""),
                    "text": element.get("text", ""),
                    "states": element.get("states", []),
                })

    answer = {
        "app": request["app"],
        "snapshot": identifier,
        "complete": complete,
        "truncated": truncated,
        "max_depth": max_depth,
        "limit": limit,
        "count": len(rows),
        "rows": (
            rows
            if since_status != "ok"
            else sorted(added + changed, key=lambda row: row["index"])
        ),
        "added": len(added),
        "changed": len(changed),
        "removed": len(removed),
        "removed_rows": removed,
        "since": since,
        "since_status": since_status,
        "no_change": (
            since_status == "ok"
            and not added
            and not changed
            and not removed
        ),
    }
    if wanted_window is not None:
        answer["window"] = {
            "id": wanted_window["id"],
            "name": wanted_window["name"],
        }
    return answer


def cmd_get(request):
    """Read one property of a ref."""
    _app, node, _path = resolve(request)
    prop = request.get("property", "text")
    if prop == "text":
        value = text_of(node)
    elif prop == "bounds":
        value = bounds_of(node)
    elif prop == "states":
        value = state_flags(node)
    elif prop == "actions":
        value = actions_of(node)
    elif prop == "value":
        value = text_of(node)
    elif prop == "role":
        value = node.getRoleName()
    elif prop == "name":
        value = node.name or ""
    else:
        raise ValueError(
            "property must be one of text, value, name, role, bounds, "
            "states, actions"
        )
    return {"ref": request["ref"], "property": prop, "value": value}


def cmd_do(request):
    """Act on a ref, then report what could be read back."""
    app, node, path = resolve(request)
    action = require(request, "action")
    before = state_flags(node)
    role = node.getRoleName()
    # The identity is read BEFORE the action: an action can rename the
    # element (a button that says "Send" becomes "Sending..."), and the read
    # back then has to look for what the ref named, not what it says now.
    name = node.name or ""
    box = bounds_of(node)

    if action == "click":
        outcome = activate(node, app)
    elif action == "focus":
        outcome = focus(node)
    elif action == "set_value":
        # An empty value is a request to clear the field, not a missing
        # argument: "write nothing here" is how a form is reset.
        value = request.get("value")
        if not isinstance(value, str):
            raise ValueError("value is required")
        outcome = set_value(node, value)
    elif action == "key":
        outcome = run_xdotool(["key", "--clearmodifiers", "--", require(request, "key")])
    elif action in ("check", "uncheck"):
        wanted = action == "check"
        if ("checked" in before) == wanted:
            return {
                "ok": True,
                "action": action,
                "unchanged": True,
                "states": before,
            }
        outcome = invoke(node, (action, "click", "press"))
    elif action == "select":
        outcome = select_option(node, app, require(request, "value"))
    elif action == "scroll":
        outcome = scroll(node, request)
    else:
        raise ValueError(
            f"unknown action {action!r}. Use click, focus, set_value, key, "
            "check, uncheck, select or scroll."
        )
    if isinstance(outcome, dict) and "error" in outcome:
        return outcome

    # Read the result back from the live tree. A failed read is reported as
    # `delivered_unverified`, never as success: the app was told to do
    # something and the toolkit accepted it, which is not the same as a
    # visible effect.
    after = read_back(app, role, name, path, box)
    return {
        "ok": True,
        "action": action,
        "role": role,
        "before": before,
        "delivery": "delivered_verified" if after else "delivered_unverified",
        "after": after,
        "outcome": outcome,
    }


def wait_matches(record, request):
    """Whether one element satisfies every condition a wait named."""
    if not matches(
        record,
        request.get("role"),
        request.get("name"),
        request.get("text"),
    ):
        return False
    value = request.get("value_contains")
    if value is not None:
        haystack = (record["name"] + "\n" + record["text"]).lower()
        if str(value).lower() not in haystack:
            return False
    for flag in ("enabled", "checked", "selected"):
        wanted = request.get(flag)
        if wanted is None:
            continue
        if bool(wanted) != (flag in record["states"]):
            return False
    return True


def cmd_wait(request):
    """Wait for a tree condition, or for a plain delay.

    A condition that never holds is an answer, not a broken call: the result
    says `timed_out` with what the last read saw, so the agent can decide
    whether to keep waiting, change the predicate or act on what is there.
    """
    if request.get("ms") is not None:
        milliseconds = min(max(int(request["ms"]), 0), 30_000)
        time.sleep(milliseconds / 1000.0)
        return {"ok": True, "waited_ms": milliseconds}

    app_name = require(request, "app")
    timeout_ms = min(max(int(request.get("timeout_ms", 5000)), 100), 30_000)
    wanted_count = min(max(int(request.get("count", 1)), 1), 1_000)
    gone = bool(request.get("gone", False))
    if gone and request.get("count") is not None:
        raise ValueError("gone and count cannot be combined")
    started = time.time()
    deadline = started + timeout_ms / 1000.0
    last_count = 0
    last_roles = []

    while True:
        app, _known = application_of(pyatspi.Registry.getDesktop(0), app_name)
        count = 0
        if app is not None:
            windows = window_list(app)
            by_index = window_map(windows)
            wanted_window = (
                resolve_window(app, request.get("window"))
                if request.get("window")
                else None
            )
            nodes, _complete = walk(app)
            last_roles = sorted({
                node.getRoleName() for node, _path in nodes
                if node.getRoleName() != "application"
            })
            for node, path in nodes:
                if node.getRoleName() == "application":
                    continue
                window = window_at(by_index, path)
                if wanted_window is not None and (
                    window is None or window["id"] != wanted_window["id"]
                ):
                    continue
                if wait_matches(describe(node), request):
                    count += 1
        last_count = count
        present = count == 0 if gone else count >= wanted_count
        if present:
            return {
                "ok": True,
                "present": not gone,
                "count": count,
                "waited_ms": int((time.time() - started) * 1000),
            }
        if time.time() >= deadline:
            answer = {
                "ok": False,
                "timed_out": True,
                "count": count,
                "waited_ms": int((time.time() - started) * 1000),
            }
            if last_roles:
                answer["roles_present"] = last_roles
            return answer
        time.sleep(0.2)


# --- actions ---------------------------------------------------------------


def invoke(node, preferred):
    """Run the first of `preferred` that the node advertises."""
    try:
        action = node.queryAction()
    except Exception:
        return {"error": f"the {node.getRoleName()} exposes no actions"}
    available = []
    for index in range(action.nActions):
        try:
            available.append((action.getName(index), index))
        except Exception:
            pass
    for wanted in preferred:
        for name, index in available:
            if name != wanted:
                continue
            try:
                ok = action.doAction(index)
            except Exception as error:
                return {"error": f"{name} failed: {error}"}
            if not ok:
                return {"error": f"{name} reported failure"}
            return {"done": name}
    offered = ", ".join(name for name, _ in available) or "none"
    return {
        "error": f"the {node.getRoleName()} has none of "
        f"{', '.join(preferred)} (it offers: {offered})"
    }


def activate(node, app):
    """Do what a click would: the primary action, or the pointer as a last
    resort when the toolkit exposes no action at all."""
    names = actions_of(node)
    for preferred in PRIMARY_ACTIONS:
        if preferred in names:
            return invoke(node, (preferred,))
    box = bounds_of(node)
    if box is None:
        return {"error": f"the {node.getRoleName()} has no action and no extent"}
    click_point(
        box["x"] + box["width"] // 2,
        box["y"] + box["height"] // 2,
    )
    return {"done": "pointer"}


def focus(node):
    try:
        node.queryComponent().grabFocus()
    except Exception as error:
        return {"error": f"the {node.getRoleName()} cannot take the focus: {error}"}
    return {"done": "focus"}


def _select_all(node):
    """Select a field's contents so typing replaces them.

    False means the node has no text to select: either it is not a text field
    at all, or the toolkit will not say how much text it holds. An empty field
    that answers with a Text interface returns True — there is nothing to
    select, and nothing to replace either.
    """
    try:
        text = node.queryText()
        count = text.characterCount
    except Exception:
        return False
    if count == 0:
        return True
    try:
        text.setSelection(0, 0, count)
    except Exception:
        return False
    return True


def types_via_keyboard(value):
    """Whether xdotool can type every character of `value`.

    xdotool sends a character that the X keyboard map lacks by assigning a
    temporary keycode. Chromium loses or reorders those characters: a
    seven-character Japanese word arrived with four of them missing. The
    clipboard carries any character intact, so printable ASCII takes the
    keyboard and everything else takes the clipboard.
    """
    # A tab or a newline is a KEY to xdotool, not text: in a field it moves
    # the focus or submits the form. Only printable ASCII is typed; anything
    # else, including line breaks, is pasted.
    return all(32 <= ord(character) <= 126 for character in value)


def read_clipboard():
    """The clipboard's text, or None when it holds no text.

    `xclip -o` waits for an owner that never answers when the clipboard is
    empty, so the read is bounded and a missing clipboard is not an error.
    """
    for target in ("UTF8_STRING", "STRING"):
        try:
            result = subprocess.run(
                ["timeout", "2", "xclip", "-o", "-selection", "clipboard",
                 "-t", target],
                capture_output=True,
                text=True,
                timeout=5,
            )
        except (FileNotFoundError, subprocess.TimeoutExpired):
            return None
        if result.returncode == 0:
            return result.stdout
    return None


def write_clipboard(value):
    """Put `value` on the clipboard, or say why it did not arrive."""
    # xclip forks a process that keeps serving the selection, and that child
    # inherits the parent's streams. Writing to a pipe here would therefore
    # wait for a process that is meant to outlive the call, so the output goes
    # to /dev/null and the exit code is the only answer.
    try:
        result = subprocess.run(
            ["timeout", "5", "xclip", "-i", "-selection", "clipboard"],
            input=value,
            text=True,
            timeout=8,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
    except FileNotFoundError:
        return {"error": "xclip is missing from the machine's image"}
    except (subprocess.TimeoutExpired, UnicodeError) as error:
        return {"error": f"the clipboard could not take the text: {error}"}
    if result.returncode != 0:
        return {"error": "the clipboard did not take the text"}
    return {"done": "clipboard"}


def paste_value(value):
    """Type `value` by pasting it, restoring the clipboard afterwards.

    The clipboard is the machine's own, which the chat's screen pane also
    writes the user's copied text to, so the previous text is put back as soon
    as the paste lands. A previous clipboard that held no text cannot be
    restored and is left holding the pasted value.
    """
    previous = read_clipboard()
    written = write_clipboard(value)
    if "error" in written:
        return written
    # xclip keeps a process alive to answer for the selection; give it a
    # moment to take ownership before the key that reads it.
    time.sleep(0.2)
    result = run_xdotool(["key", "--clearmodifiers", "--", "ctrl+v"])
    # Restoring before the application has read the selection would paste the
    # restored text instead of the value.
    time.sleep(0.3)
    if previous is not None and previous != value:
        write_clipboard(previous)
    if "error" in result:
        return result
    return {"done": "clipboard"}


def set_value(node, value):
    """Write text into a field.

    Three routes, because toolkits differ. GTK's fields have `EditableText`,
    whose `setTextContents` writes the value directly. A web field exposes
    only `Text` and takes keyboard input. Characters xdotool cannot type
    through the X keyboard map arrive through the clipboard.

    The field is read back before the call reports success. A write that did
    not land is an error naming what the field holds now, because a field left
    with the wrong value must not look delivered.
    """
    role = node.getRoleName()
    try:
        editable = node.queryEditableText()
    except Exception:
        editable = None
    if editable is not None:
        try:
            if editable.isEditable(0):
                editable.setTextContents(value)
                return {"done": "EditableText"}
        except NotImplementedError:
            pass
        except Exception as error:
            return {"error": f"writing into the {role} failed: {error}"}

    # Only a field that says it is editable takes typed text. Chromium's date
    # input is a "date editor" holding three spin buttons and no Text
    # interface; typing into it drops the digits into whichever segment has
    # the caret, so 2027-03-04 became 02/02/270304 and nothing read that back.
    if "editable" not in state_flags(node):
        return {
            "error": f"the {role} is not a text field: it reports no editable "
            "text, so set_value will not type into it. Set it through its own "
            "parts (vm_act on the segments, or the control's picker)."
        }

    try:
        node.queryComponent().grabFocus()
    except Exception:
        return {
            "error": "the field cannot take the focus, so no text can be "
            "typed into it"
        }
    # Wait for the focus to actually land: typing into a field the toolkit has
    # not focused yet loses the first characters, which reads as a corrupted
    # value rather than as a race.
    for _ in range(20):
        if "focused" in state_flags(node):
            break
        time.sleep(0.02)
    # Select everything so the write REPLACES the value rather than appending
    # to it (a click in a field leaves the caret anywhere). Without a
    # selection the field's old contents survive beside the new ones, and the
    # caller has no way to tell that from a successful write.
    if not _select_all(node):
        return {
            "error": f"the {role} offers no text selection, so its contents "
            "cannot be replaced and a write would append to them. Clear it "
            "first (vm_do key ctrl+a, then Delete) and retry."
        }
    time.sleep(0.05)

    if value == "":
        # Selecting all leaves the old text in place until a key replaces it,
        # and a write of nothing sends no key: Delete is what clears a field.
        result = run_xdotool(["key", "--clearmodifiers", "--", "Delete"])
        if "error" in result:
            return result
        for _ in range(10):
            time.sleep(0.05)
            if text_of(node) == "":
                return result
        return {
            "error": f"the {role} still holds {text_of(node)!r} after "
            "clearing it"
        }

    readable = role != "password text"
    held = ""
    for attempt in range(2):
        if attempt == 0 and types_via_keyboard(value):
            result = run_xdotool(
                ["type", "--clearmodifiers", "--delay", "20", "--", value]
            )
        else:
            result = paste_value(value)
        if "error" in result:
            return result
        if not readable:
            return result
        # A write lands asynchronously: the text is read once the toolkit has
        # applied the input, not when xdotool exits.
        for _ in range(10):
            time.sleep(0.05)
            held = text_of(node)
            if held == value:
                return result
        _select_all(node)
        time.sleep(0.05)
    return {
        "error": f"the {role} holds {held!r} after writing {value!r}: the "
        "field did not take the whole value. Check its format, or write it "
        "another way."
    }


def select_option(node, app, value):
    """Choose an option in a combo box or list, by its visible name."""
    names = actions_of(node)
    if "open" in names:
        if "expanded" in state_flags(node):
            # A popup left open by an earlier call: `open` on an open combo
            # does nothing, so the item would never be found.
            invoke(node, ("click", "press"))
            time.sleep(0.3)
        opened = invoke(node, ("open",))
        if "error" in opened:
            return opened
        # The popup is a separate window; give the toolkit a moment to
        # publish it before walking for the item.
        time.sleep(0.4)
        picked = pick_option(app, value)
        if "error" in picked:
            return picked
        # The popup closes after the choice, and the node held here still
        # carries the `expanded` it had while the popup was open. Wait until a
        # FRESH walk sees it collapsed, so the state the caller reads back
        # describes the combo rather than the popup.
        #
        # Choosing the item that was already selected changes nothing, and
        # some toolkits leave the popup open for it. Escape closes it, so the
        # screen is not left with a menu covering it after a successful call.
        for _ in range(25):
            latest = read_back(app, node.getRoleName(), node.name or "")
            if "expanded" not in latest.get("states", []):
                return picked
            time.sleep(0.06)
        run_xdotool(["key", "--clearmodifiers", "--", "Escape"])
        return picked
    for child in children_of(node):
        if (child.name or "") == value:
            return invoke(child, PRIMARY_ACTIONS)
    return {
        "error": f"no option named {value!r} in the {node.getRoleName()}"
    }


def pick_option(app, value):
    """Activate an item of the popup that just opened."""
    nodes, _complete = walk(app)
    options = []
    for node, _path in nodes:
        if node.getRoleName() not in ("menu item", "list item", "table cell"):
            continue
        if (node.name or "") == value:
            return invoke(node, PRIMARY_ACTIONS)
        if node.name:
            options.append(node.name)
    return {
        "error": f"no option named {value!r}"
        + (f" (offered: {', '.join(sorted(set(options)))})" if options else "")
    }


def scroll(node, request):
    """Scroll by wheel events over the target's centre."""
    vertical = int(request.get("vertical", 0))
    horizontal = int(request.get("horizontal", 0))
    if vertical == 0 and horizontal == 0:
        return {"error": "scroll needs a vertical or horizontal amount"}
    box = bounds_of(node)
    if box is None:
        return {"error": "the target has no extent to scroll over"}
    return wheel(
        box["x"] + box["width"] // 2,
        box["y"] + box["height"] // 2,
        vertical,
        horizontal,
    )


def wheel(x, y, vertical, horizontal):
    """Wheel input at a point.

    X11's wheel buttons are 4 up, 5 down, 6 left, 7 right, and they name the
    direction the WHEEL rolls rather than the direction the content moves:
    button 5 rolls down and the page scrolls down. One click is one notch, so
    the amount is divided by the notch size the tool documents (100) and
    capped at 20 notches — a request cannot spin a list for minutes.
    """
    buttons = []
    if vertical:
        buttons.append("5" if vertical > 0 else "4")
    if horizontal:
        buttons.append("7" if horizontal > 0 else "6")
    notches = max(1, min(20, (max(abs(vertical), abs(horizontal)) + 99) // 100))
    for button in buttons:
        result = run_xdotool(
            ["mousemove", str(x), str(y), "click", "--repeat", str(notches), button]
        )
        if "error" in result:
            return result
    return {"done": "wheel", "notches": notches}


def click_point(x, y):
    result = run_xdotool(["mousemove", str(x), str(y), "click", "1"])
    if "error" in result:
        return result
    return {"done": "pointer"}


def run_xdotool(argv):
    """Run xdotool, turning its failure into a sentence."""
    try:
        result = subprocess.run(
            ["xdotool", *argv], capture_output=True, text=True, timeout=20
        )
    except FileNotFoundError:
        return {"error": "xdotool is missing from the machine's image"}
    except subprocess.TimeoutExpired:
        return {"error": "the input call timed out"}
    if result.returncode != 0:
        return {"error": result.stderr.strip() or "the input call failed"}
    return {"done": "xdotool"}


def read_back(app, role, name, path=None, bounds=None):
    """What the acted-on element says about itself now, or {} when it cannot
    be found again.

    The element is looked up by IDENTITY in a fresh walk rather than
    assuming the tree stayed still. An action changes the tree (a menu closes
    and its row shows something else, a table re-sorts, a banner appears), so
    the index chain that reached the element before the action can reach a
    different element afterwards; reading that one would report a neighbour's
    state as the target's.

    Three identities, strongest first: the name and role it had before the
    action, the screen rectangle it occupied, and the path it was at. The
    rectangle is what makes an UNNAMED field readable back at all — the
    name-only lookup used to answer {} for every unnamed textarea, so a write
    that succeeded was reported as unverified. Nothing found means nothing is
    known, which the caller reports as `delivered_unverified` instead of
    guessing.
    """

    def record(node):
        states = state_flags(node)
        return {
            "name": node.name or "",
            "text": text_of(node),
            "states": states,
            "checked": "checked" in states,
        }

    nodes, _complete = walk(app)
    if name != "":
        for node, _path in nodes:
            if node.getRoleName() == role and (node.name or "") == name:
                return record(node)
    if bounds is not None:
        for node, _path in nodes:
            if node.getRoleName() != role:
                continue
            if bounds_of(node) == bounds:
                return record(node)
    if path is not None:
        node = node_at(app, path)
        if node is not None and node.getRoleName() == role:
            return record(node)
    return {}


# --- entry point -----------------------------------------------------------


def require(request, key):
    value = request.get(key)
    if value is None or value == "":
        raise ValueError(f"{key} is required")
    return value


COMMANDS = {
    "windows": cmd_windows,
    "find": cmd_find,
    "tree": cmd_tree,
    "get": cmd_get,
    "do": cmd_do,
    "wait": cmd_wait,
}


def main():
    if len(sys.argv) < 2:
        print(json.dumps({"error": "usage: a11y.py '<json request>'"}))
        return 1
    try:
        request = json.loads(sys.argv[1])
    except json.JSONDecodeError as error:
        print(json.dumps({"error": f"the request is not JSON: {error}"}))
        return 1
    command = request.get("command")
    handler = COMMANDS.get(command)
    if handler is None:
        print(json.dumps({
            "error": f"unknown command {command!r}",
            "commands": sorted(COMMANDS),
        }))
        return 1
    try:
        answer = handler(request)
    except (LookupError, ValueError) as error:
        answer = {"error": str(error)}
    except Exception as error:
        # A traceback is not something an agent can act on; the message is.
        answer = {"error": f"{type(error).__name__}: {error}"}
    print(json.dumps(answer, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
