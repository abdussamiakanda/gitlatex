"""Reading and writing files inside the selected project."""

import base64
import io
import os
import shutil
import zipfile

from flask import Blueprint, jsonify, request, send_file

from gitlatex import state
from gitlatex.http import MIME_TYPES, _json
from gitlatex.services import comments, figures
from gitlatex.services.paths import flatten_file_tree, read_dir_recursive, resolve_repo_path

bp = Blueprint("files", __name__)


@bp.route("/files")
def get_files():
    if not state.current_repo_path:
        return jsonify([])
    return jsonify(read_dir_recursive(state.current_repo_path))


@bp.route("/repo-files-content")
def repo_files_content():
    if not state.current_repo_path:
        return jsonify(error="No repository selected"), 400

    def read_dir(dir_path):
        out = []
        for file in os.listdir(dir_path):
            full = os.path.join(dir_path, file)
            if file == ".git":
                continue
            if os.path.isdir(full):
                out.append({"name": file, "type": "folder", "children": read_dir(full)})
            else:
                out.append({"name": file, "type": "file"})
        return out

    tree = read_dir(state.current_repo_path)
    paths = flatten_file_tree(tree)
    files = []
    for rel in paths:
        full_path = os.path.join(state.current_repo_path, rel)
        try:
            if not os.path.isfile(full_path):
                continue
            rel_slash = rel.replace("\\", "/")
            with open(full_path, "rb") as f:
                raw = f.read()
            # Sniff the bytes rather than trusting the extension: anything that
            # is not valid UTF-8 (binary .eps, fonts, archives) must travel as
            # base64, or lossy decoding silently corrupts it in transit.
            if b"\0" in raw:
                text = None
            else:
                try:
                    text = raw.decode("utf-8")
                except UnicodeDecodeError:
                    text = None
            if text is None:
                files.append({"path": rel_slash, "base64": base64.b64encode(raw).decode("ascii")})
            else:
                files.append({"path": rel_slash, "content": text})
        except OSError:
            pass
    return jsonify(files=files)


@bp.route("/file")
def get_file():
    if not state.current_repo_path:
        return jsonify(error="No repository selected"), 400
    file_path = os.path.join(state.current_repo_path, request.args.get("path", ""))
    ext = os.path.splitext(file_path)[1].lower()
    if ext in MIME_TYPES:
        return jsonify(error="Use file-raw for binary/viewable files"), 415
    with open(file_path, "r", encoding="utf-8", errors="replace") as f:
        content = f.read()
    return jsonify(content=content)


@bp.route("/save", methods=["POST"])
def save_file():
    if not state.current_repo_path:
        return jsonify(error="No repository selected"), 400
    data = _json()
    file_path = os.path.join(state.current_repo_path, data.get("path", ""))
    content = data.get("content", "")
    with open(file_path, "w", encoding="utf-8") as f:
        f.write(content)
    print("Saved", data.get("path"))
    return jsonify(success=True)


@bp.route("/file-raw")
def file_raw():
    root = state.current_repo_path
    if "project" in request.args and (not root or request.args["project"] != os.path.basename(root)):
        return jsonify(error="The selected project changed", code="project_changed"), 409
    if not root:
        return "No repository selected", 400
    raw_path = (request.args.get("path") or "").strip().lstrip("/\\")
    if not raw_path:
        return "Missing path", 400
    full_path = os.path.normpath(os.path.join(root, raw_path))
    repo_root = os.path.realpath(root)
    if os.path.realpath(full_path) != repo_root and not os.path.realpath(full_path).startswith(repo_root + os.sep):
        return "File not found", 404
    if not os.path.isfile(full_path):
        return "File not found", 404
    ext = os.path.splitext(full_path)[1].lower()
    mime = MIME_TYPES.get(ext)
    return send_file(full_path, mimetype=mime or "application/octet-stream")


@bp.route("/download")
def download():
    """A file as an attachment, or a folder as a .zip of everything inside it."""
    if not state.current_repo_path:
        return "No repository selected", 400
    rel = (request.args.get("path") or "").strip().replace("\\", "/").strip("/")
    full_path = resolve_repo_path(rel) if rel else None
    if not full_path or not os.path.exists(full_path):
        return "File not found", 404
    name = os.path.basename(full_path)
    if os.path.isfile(full_path):
        return send_file(full_path, as_attachment=True, download_name=name)
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        for root, dirs, files in os.walk(full_path):
            dirs[:] = [d for d in dirs if d != ".git"]
            for f in files:
                path = os.path.join(root, f)
                zf.write(path, os.path.join(name, os.path.relpath(path, full_path)))
    buf.seek(0)
    return send_file(buf, mimetype="application/zip", as_attachment=True, download_name=name + ".zip")


@bp.route("/create-file", methods=["POST"])
def create_file():
    if not state.current_repo_path:
        return jsonify(error="No repository selected"), 400
    data = _json()
    relative_path = (data.get("path") or data.get("name") or "").strip()
    if not relative_path:
        return jsonify(error="Missing path"), 400
    full_path = resolve_repo_path(relative_path)
    if not full_path:
        return jsonify(error="Invalid path"), 400
    try:
        os.makedirs(os.path.dirname(full_path), exist_ok=True)
        content = data.get("content") if data.get("content") is not None else ""
        with open(full_path, "w", encoding="utf-8") as f:
            f.write(content)
        print("Created file", relative_path)
        return jsonify(success=True, path=relative_path)
    except Exception as e:
        return jsonify(error=str(e)), 500


@bp.route("/create-folder", methods=["POST"])
def create_folder():
    if not state.current_repo_path:
        return jsonify(error="No repository selected"), 400
    data = _json()
    relative_path = (data.get("path") or data.get("name") or "").strip()
    if not relative_path:
        return jsonify(error="Missing path"), 400
    full_path = resolve_repo_path(relative_path)
    if not full_path:
        return jsonify(error="Invalid path"), 400
    try:
        if os.path.exists(full_path):
            return jsonify(error="Path already exists"), 400
        os.makedirs(full_path, exist_ok=True)
        print("Created folder", relative_path)
        return jsonify(success=True, path=relative_path)
    except Exception as e:
        return jsonify(error=str(e)), 500


@bp.route("/move", methods=["POST"])
def move_path():
    if not state.current_repo_path:
        return jsonify(error="No repository selected"), 400
    data = _json()
    from_rel = (data.get("from") or "").strip().lstrip("/\\")
    to_rel = (data.get("to") or "").strip().lstrip("/\\")
    if not from_rel or not to_rel:
        return jsonify(error="Missing from or to"), 400
    from_full = resolve_repo_path(from_rel)
    to_full = resolve_repo_path(to_rel)
    if not from_full or not to_full:
        return jsonify(error="Invalid path"), 400
    try:
        if not os.path.exists(from_full):
            return jsonify(error="Source not found"), 404
        from_stat = os.stat(from_full)
        from_name = os.path.basename(from_rel)
        if os.path.exists(to_full) and os.path.isdir(to_full):
            to_full = os.path.join(to_full, from_name)
        else:
            os.makedirs(os.path.dirname(to_full), exist_ok=True)
        if from_full == to_full:
            return jsonify(success=True)
        to_norm = os.path.normpath(to_full)
        from_norm = os.path.normpath(from_full)
        if os.path.isdir(from_full) and (to_norm == from_norm or to_norm.startswith(from_norm + os.sep)):
            return jsonify(error="Cannot move folder into itself or a descendant"), 400
        if os.path.exists(to_full):
            return jsonify(error="Destination already exists"), 400
        shutil.move(from_full, to_full)
        new_rel = os.path.relpath(to_full, state.current_repo_path).replace("\\", "/")
        comments.move_file(state.current_repo_path, from_rel, new_rel)
        return jsonify(success=True, path=new_rel)
    except Exception as e:
        return jsonify(error=str(e)), 500


@bp.route("/delete", methods=["POST"])
def delete_path():
    if not state.current_repo_path:
        return jsonify(error="No repository selected"), 400
    data = _json()
    relative_path = (data.get("path") or data.get("name") or "").strip()
    if not relative_path:
        return jsonify(error="Missing path"), 400
    full_path = resolve_repo_path(relative_path)
    if not full_path:
        return jsonify(error="Invalid path"), 400
    try:
        if not os.path.exists(full_path):
            return jsonify(error="Path not found"), 404
        if os.path.isdir(full_path):
            shutil.rmtree(full_path)
        else:
            os.unlink(full_path)
        comments.drop_file(state.current_repo_path, relative_path)
        print("Deleted", relative_path)
        return jsonify(success=True)
    except Exception as e:
        return jsonify(error=str(e)), 500


@bp.route("/upload", methods=["POST"])
def upload_files():
    if not state.current_repo_path:
        return jsonify(error="No repository selected"), 400
    data = _json()
    files = data.get("files")
    if not isinstance(files, list) or len(files) == 0:
        return jsonify(error="No files provided"), 400
    created = []
    try:
        for item in files:
            name = (item.get("name") or "").strip()
            if not name:
                continue
            full_path = resolve_repo_path(name)
            if not full_path:
                continue
            os.makedirs(os.path.dirname(full_path), exist_ok=True)
            content = item.get("content") or ""
            raw = base64.b64decode(content)
            with open(full_path, "wb") as f:
                f.write(raw)
            created.append(name)
        return jsonify(success=True, created=created)
    except Exception as e:
        return jsonify(error=str(e)), 500


@bp.route("/api/figure/preview", methods=["POST"])
def figure_preview():
    """An EPS figure of the project as PDF, for the LyX-style editor to show."""
    if not state.current_repo_path:
        return jsonify(error="No repository selected"), 400
    rel = _json().get("path") or ""
    full = resolve_repo_path(rel)
    if not full or not full.lower().endswith((".eps", ".ps")):
        return jsonify(error="Not an EPS figure in the project"), 400
    if not os.path.isfile(full):
        return jsonify(error="File not found"), 404
    pdf = figures.eps_to_pdf(full)
    if pdf is None:
        return jsonify(error="No EPS converter (epstopdf or Ghostscript) is installed"), 404
    return send_file(io.BytesIO(pdf), mimetype="application/pdf")
