"""Filesystem helpers: path safety and project tree walking.

Every path that arrives from the browser goes through resolve_repo_path (for
files inside a project) or _static_path (for assets under public/). Both
refuse anything that escapes their root.
"""

import os
import re
import shutil
from pathlib import Path
from tempfile import NamedTemporaryFile

from gitlatex import state


def _public_dir():
    """The public/ assets folder (index.html, js/, css/).

    Resolved from the gitlatex package root, not from this file, so moving this
    module between subpackages cannot break it.
    """
    package_root = Path(os.path.realpath(__file__)).resolve().parent.parent
    return str(package_root / "public")


def _ui_dir():
    """The built editor UI (web/ compiled by Vite), if this install has one."""
    package_root = Path(os.path.realpath(__file__)).resolve().parent.parent
    return str(package_root / "ui")


def has_ui():
    return os.path.isfile(os.path.join(_ui_dir(), "index.html"))


def _static_path(relative_path, root=None):
    """Resolve path under public/ (or root); return None if outside or missing (security)."""
    public_dir = os.path.normpath(root or _public_dir())
    safe = relative_path.replace("\\", "/").lstrip("/")
    if ".." in safe:
        return None
    parts = [p for p in safe.split("/") if p]
    full = os.path.normpath(os.path.join(public_dir, *parts))
    try:
        common = os.path.commonpath([os.path.abspath(full), os.path.abspath(public_dir)])
        if os.path.normcase(common) != os.path.normcase(os.path.abspath(public_dir)):
            return None
    except (ValueError, OSError):
        return None
    return full if os.path.isfile(full) else None


def count_files_in_dir(dir_path):
    count = 0
    try:
        for name in os.listdir(dir_path):
            if name == ".git":
                continue
            full = os.path.join(dir_path, name)
            if os.path.isdir(full):
                count += count_files_in_dir(full)
            else:
                count += 1
    except OSError:
        pass
    return count



def project_file_stats(dir_path):
    """File count and latest source-file modification time for a project.

    Directory mtime is *not* updated when an existing file is saved.  Ignore
    .git internals and compiler outputs so recompiling does not make an
    otherwise unchanged project appear recently edited.
    """
    from gitlatex.services.sync import BUILD_SUFFIXES

    count = 0
    latest = None
    for current, subdirs, filenames in os.walk(dir_path):
        subdirs[:] = [d for d in subdirs if d != ".git"]
        in_metadata = ".gitlatex" in Path(current).relative_to(dir_path).parts
        names = {name.lower() for name in filenames}
        for name in filenames:
            count += 1
            lower = name.lower()
            if in_metadata or lower.endswith(BUILD_SUFFIXES):
                continue
            # A compiled main.pdf is build output, unlike user-supplied figure PDFs.
            if lower.endswith(".pdf") and lower[:-4] + ".tex" in names:
                continue
            try:
                modified = os.stat(os.path.join(current, name)).st_mtime
            except OSError:
                continue
            if latest is None or modified > latest:
                latest = modified

    # Empty projects still need an activity date.
    if latest is None:
        try:
            latest = os.stat(dir_path).st_mtime
        except OSError:
            pass
    return count, latest


def parse_owner_from_remote_url(url):
    if not url or not isinstance(url, str):
        return None
    u = url.strip()
    ssh_match = re.search(r"[:/](?:github\.com[/:])?([^/]+)/[^/]+(?:\.git)?$", u)
    if ssh_match:
        return ssh_match.group(1)
    https_match = re.search(r"github\.com[/]([^/]+)/[^/]+", u)
    if https_match:
        return https_match.group(1)
    generic = re.search(r"([^/]+)/[^/]+(?:\.git)?$", u)
    if generic:
        return generic.group(1)
    return None


def resolve_repo_path(relative_path):
    if not state.current_repo_path or relative_path is None:
        return None
    if not isinstance(relative_path, str):
        return None
    normalized = os.path.normpath(relative_path)
    normalized = re.sub(r"^(\.\.(/|\\|$))+", "", normalized).lstrip("/\\")
    if not normalized:
        return None
    full = os.path.abspath(os.path.join(state.current_repo_path, normalized))
    rel = os.path.relpath(full, state.current_repo_path)
    if rel.startswith("..") or os.path.isabs(rel):
        return None
    return full


def write_if_unchanged(root, full, expected, body):
    """Compare exact UTF-8 bytes under the project lock, then publish the whole file.

    None means create only. An external editor doesn't share our lock, so make
    the comparison as late as possible, immediately before replacing the file.
    """
    target = Path(full).resolve()
    if Path(root).resolve() not in target.parents:
        return False
    if expected is None:
        target.parent.mkdir(parents=True, exist_ok=True)
    elif not target.is_file():
        return False

    temp = NamedTemporaryFile(dir=target.parent, prefix=".gitlatex-", delete=False)
    try:
        with temp:
            temp.write(body)
        if expected is None:
            os.link(temp.name, target)  # never replace a file another writer just created
        else:
            shutil.copymode(target, temp.name)
            if target.read_bytes() != expected.encode("utf-8"):
                return False
            os.replace(temp.name, target)
        return True
    except (FileExistsError, FileNotFoundError):
        return False
    finally:
        Path(temp.name).unlink(missing_ok=True)


def read_dir_recursive(dir_path):
    entries = os.listdir(dir_path)
    result = []
    for file in entries:
        full = os.path.join(dir_path, file)
        # .gitlatex holds review comments - managed by the review panel, not
        # something to open in the editor.
        if file in (".git", ".gitlatex"):
            continue
        if os.path.isdir(full):
            result.append({"name": file, "type": "folder", "children": read_dir_recursive(full)})
        else:
            # SyncTeX data is for PDF <-> source jumps, not something to open.
            if file.lower().endswith((".synctex.gz", ".synctex")):
                continue
            # Compiled PDFs are listed too; clicking one opens it in the PDF viewer.
            result.append({"name": file, "type": "file"})
    return result


def flatten_file_tree(tree, prefix=""):
    out = []
    for node in tree:
        rel = os.path.join(prefix, node["name"]) if prefix else node["name"]
        if node.get("type") == "folder" and node.get("children") is not None:
            out.extend(flatten_file_tree(node["children"], rel))
        elif node.get("type") == "file":
            out.append(rel)
    return out
