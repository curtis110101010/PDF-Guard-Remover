import base64
import gc
import hashlib
import io
import itertools
import json
import multiprocessing
import os
import re
import struct
import sys
import tempfile
import time
from collections import Counter
from concurrent.futures import FIRST_COMPLETED, ProcessPoolExecutor, as_completed, wait
from dataclasses import dataclass
from pathlib import Path
import uuid
import shutil

PIPELINE_ORDER = ["unlock", "watermark", "annotations", "hardWatermark"]

if hasattr(sys.stdout, "reconfigure"):
    sys.stdin.reconfigure(encoding="utf-8")
    sys.stdout.reconfigure(encoding="utf-8", line_buffering=True)
    sys.stderr.reconfigure(encoding="utf-8", line_buffering=True)


def ensure_deps():
    missing = []
    try:
        import fitz  # noqa: F401
    except Exception:
        missing.append("PyMuPDF")
    try:
        import pypdf  # noqa: F401
    except Exception:
        missing.append("pypdf")
    try:
        import cryptography  # noqa: F401
    except Exception:
        missing.append("cryptography")
    try:
        import numpy  # noqa: F401
    except Exception:
        missing.append("numpy")
    if missing:
        raise RuntimeError(
            "缺少 Python 依赖："
            + ", ".join(missing)
            + "。请在项目目录运行：python -m pip install -r requirements.txt"
        )


ensure_deps()

import fitz
import numpy as np
from pypdf import PdfReader, PdfWriter
from pypdf.generic import (
    ArrayObject,
    ContentStream,
    DecodedStreamObject,
    DictionaryObject,
    NameObject,
    StreamObject,
)

fitz.TOOLS.mupdf_display_errors(False)
fitz.TOOLS.mupdf_display_warnings(False)


@dataclass
class Result:
    file: str
    ok: bool
    output: str = ""
    message: str = ""


DEFAULT_CONCURRENCY = max(1, min(os.cpu_count() or 2, 4))
UNLOCK_CONCURRENCY = DEFAULT_CONCURRENCY


def safe_output_path(input_path: str, output_dir: str, suffix: str, reserved_paths=None) -> str:
    source = Path(input_path)
    target_dir = Path(output_dir)
    target_dir.mkdir(parents=True, exist_ok=True)
    base = source.stem
    candidate = target_dir / f"{base}{suffix}.pdf"
    index = 2
    reserved_paths = reserved_paths if reserved_paths is not None else set()
    while candidate.exists() or os.path.normcase(os.path.abspath(candidate)) in reserved_paths:
        candidate = target_dir / f"{base}{suffix}-{index}.pdf"
        index += 1
    reserved_paths.add(os.path.normcase(os.path.abspath(candidate)))
    return str(candidate)


def get_output_subfolder_map(files: list[str]) -> dict[str, str]:
    """Computes a mapping from each input file path to its relative subfolder under output_dir

    when preserving original directory structure.
    """
    if not files:
        return {}
    abs_files = [os.path.abspath(f) for f in files]
    parent_dirs = [os.path.dirname(f) for f in abs_files]
    unique_parents = list(dict.fromkeys(parent_dirs))

    if len(unique_parents) == 1:
        folder_name = os.path.basename(unique_parents[0]) or "root"
        return {f: folder_name for f in files}

    try:
        common_root = os.path.commonpath(parent_dirs)
        is_drive_root = os.path.splitdrive(common_root)[1] in ("\\", "/", "")
        subfolder_map = {}
        for f, p in zip(files, parent_dirs):
            if is_drive_root:
                rel = os.path.relpath(p, common_root)
            else:
                rel = os.path.relpath(p, common_root)
                if rel == ".":
                    rel = os.path.basename(common_root)
            subfolder_map[f] = rel
        return subfolder_map
    except ValueError:
        # Files span multiple drives (Windows)
        by_drive = {}
        for f in files:
            d, _ = os.path.splitdrive(os.path.abspath(f))
            by_drive.setdefault(d.upper(), []).append(f)
        subfolder_map = {}
        has_name_collision = len(set(os.path.basename(p) for p in parent_dirs)) < len(unique_parents)
        for drive, drive_files in by_drive.items():
            d_parents = [os.path.dirname(os.path.abspath(f)) for f in drive_files]
            d_common = os.path.commonpath(d_parents) if len(d_parents) > 1 else d_parents[0]
            is_root = os.path.splitdrive(d_common)[1] in ("\\", "/", "")
            for f in drive_files:
                p = os.path.dirname(os.path.abspath(f))
                if is_root:
                    rel = os.path.relpath(p, d_common)
                else:
                    rel = os.path.relpath(p, d_common)
                    if rel == ".":
                        rel = os.path.basename(d_common)
                if has_name_collision:
                    drive_tag = drive.rstrip(":")
                    rel = os.path.join(f"Drive_{drive_tag}", rel)
                subfolder_map[f] = rel
        return subfolder_map


def open_reader(input_path: str, password: str):
    reader = PdfReader(input_path)
    if reader.is_encrypted:
        result = reader.decrypt(password or "")
        if result == 0:
            raise RuntimeError("PDF 已加密，打开密码不正确或未提供")
    return reader


def inherited_field_value(annotation, key: str):
    current = annotation
    visited = set()
    while current is not None:
        marker = id(current)
        if marker in visited:
            break
        visited.add(marker)
        if key in current:
            return current.get(key)
        parent = current.get("/Parent")
        current = parent.get_object() if parent is not None else None
    return None


def signature_appearance_stream(annotation):
    appearance = annotation.get("/AP")
    if appearance is None:
        return None
    appearance = appearance.get_object()
    normal = appearance.get("/N")
    if normal is None:
        return None
    normal = normal.get_object()
    if isinstance(normal, StreamObject):
        return normal
    if not isinstance(normal, DictionaryObject):
        return None
    state = annotation.get("/AS") or inherited_field_value(annotation, "/V")
    if isinstance(state, str) and state in normal:
        candidate = normal[state].get_object()
        return candidate if isinstance(candidate, StreamObject) else None
    for candidate in normal.values():
        candidate = candidate.get_object()
        if isinstance(candidate, StreamObject):
            return candidate
    return None


def is_signature_field(annotation) -> bool:
    if not hasattr(annotation, "get"):
        return False
    field_type = inherited_field_value(annotation, "/FT")
    value = inherited_field_value(annotation, "/V")
    value = value.get_object() if hasattr(value, "get_object") else value
    if field_type == "/Sig" or (hasattr(value, "get") and value.get("/Type") in ("/Sig", "/DocTimeStamp")):
        return True
    if annotation.get("/Subtype") == "/Sig":
        return True
    lock = annotation.get("/Lock")
    if lock is not None:
        lock_obj = lock.get_object() if hasattr(lock, "get_object") else lock
        if hasattr(lock_obj, "get") and lock_obj.get("/Type") == "/SigFieldLock":
            return True
    return False


def convert_signature_to_stamp(annotation):
    annotation[NameObject("/Subtype")] = NameObject("/Stamp")
    for key in ("/FT", "/V", "/T", "/TU", "/TM", "/Parent", "/Kids", "/Lock", "/SV", "/Ff"):
        annotation.pop(NameObject(key), None)


def remove_signature_certification(writer: PdfWriter, delete_signatures: bool = False) -> tuple[int, bool]:
    removed_signatures = 0
    certification_removed = "/Perms" in writer._root_object
    dss_removed = "/DSS" in writer._root_object
    seen_sig_objs = set()

    for page_index, page in enumerate(writer.pages):
        annotations = page.get("/Annots")
        if annotations is not None and hasattr(annotations, "get_object"):
            annotations = annotations.get_object()
        if not annotations:
            continue
        kept_annotations = ArrayObject()
        for annotation_ref in annotations:
            annotation = annotation_ref.get_object()
            if not is_signature_field(annotation):
                kept_annotations.append(annotation_ref)
                continue

            seen_sig_objs.add(id(annotation))
            removed_signatures += 1
            if delete_signatures:
                # 自动删除所有签名：直接移除签名注释，不压平保留可见外观，也不转为图章注释
                continue
            rectangle = annotation.get("/Rect")
            appearance_stream = signature_appearance_stream(annotation)
            has_visible_rectangle = (
                rectangle is not None
                and len(rectangle) == 4
                and float(rectangle[2]) > float(rectangle[0])
                and float(rectangle[3]) > float(rectangle[1])
            )
            if appearance_stream is not None and has_visible_rectangle:
                try:
                    if "/Resources" not in page:
                        page[NameObject("/Resources")] = DictionaryObject()
                    writer._add_apstream_object(
                        page,
                        appearance_stream,
                        f"SignatureAppearance_{page_index + 1}_{removed_signatures}",
                        float(rectangle[0]),
                        float(rectangle[1]),
                    )
                    continue
                except Exception:
                    convert_signature_to_stamp(annotation)
                    kept_annotations.append(annotation_ref)
                    continue

        if kept_annotations:
            page[NameObject("/Annots")] = kept_annotations
        else:
            page.pop(NameObject("/Annots"), None)

    acroform_ref = writer._root_object.get("/AcroForm")
    acroform_modified = False
    if acroform_ref is not None:
        acroform = acroform_ref.get_object()

        def clean_fields_list(fields_list):
            nonlocal removed_signatures, acroform_modified
            kept = ArrayObject()
            for field_ref in fields_list:
                field_obj = field_ref.get_object()
                if is_signature_field(field_obj):
                    acroform_modified = True
                    if id(field_obj) not in seen_sig_objs:
                        seen_sig_objs.add(id(field_obj))
                        removed_signatures += 1
                    continue
                kids = field_obj.get("/Kids")
                if kids:
                    kids_obj = kids.get_object() if hasattr(kids, "get_object") else kids
                    cleaned_kids = clean_fields_list(kids_obj)
                    if len(cleaned_kids) != len(kids_obj):
                        acroform_modified = True
                        if cleaned_kids:
                            field_obj[NameObject("/Kids")] = cleaned_kids
                        else:
                            field_obj.pop(NameObject("/Kids"), None)
                kept.append(field_ref)
            return kept

        fields = acroform.get("/Fields") or []
        fields_obj = fields.get_object() if hasattr(fields, "get_object") else fields
        kept_fields = clean_fields_list(fields_obj)
        if len(kept_fields) != len(fields_obj):
            acroform_modified = True

        if kept_fields:
            if acroform_modified:
                acroform[NameObject("/Fields")] = kept_fields
            if acroform.pop(NameObject("/SigFlags"), None) is not None:
                acroform_modified = True
        else:
            writer._root_object.pop(NameObject("/AcroForm"), None)
            acroform_modified = True

    if certification_removed:
        writer._root_object.pop(NameObject("/Perms"), None)
    if dss_removed:
        writer._root_object.pop(NameObject("/DSS"), None)

    return removed_signatures, (certification_removed or dss_removed or acroform_modified)


def remove_signature_lock(input_path: str, delete_signatures: bool = False) -> int:
    reader = PdfReader(input_path, strict=False)
    temporary_path = None
    try:
        writer = PdfWriter()
        writer.clone_document_from_reader(reader)
        removed_signatures, has_modifications = remove_signature_certification(
            writer, delete_signatures=delete_signatures
        )
        if not removed_signatures and not has_modifications:
            return 0

        input_path_obj = Path(input_path)
        with tempfile.NamedTemporaryFile(
            prefix=f".{input_path_obj.stem}-signature-",
            suffix=".pdf",
            dir=input_path_obj.parent,
            delete=False,
        ) as temporary:
            temporary_path = temporary.name
            writer.write(temporary)
        if getattr(reader, "stream", None) is not None:
            try:
                reader.stream.close()
            except Exception:
                pass
        os.replace(temporary_path, input_path)
        temporary_path = None
        return max(removed_signatures, 1 if has_modifications else 0)
    finally:
        if getattr(reader, "stream", None) is not None:
            try:
                reader.stream.close()
            except Exception:
                pass
        if temporary_path:
            try:
                os.unlink(temporary_path)
            except FileNotFoundError:
                pass


def _is_fitz_signature_xref(document: fitz.Document, xref: int) -> bool:
    try:
        current = xref
        visited = set()
        while current and current not in visited and len(visited) < 16:
            visited.add(current)
            _, ft_val = document.xref_get_key(current, "FT")
            if ft_val == "/Sig":
                return True
            _, subtype_val = document.xref_get_key(current, "Subtype")
            if subtype_val == "/Sig":
                return True
            v_type, v_val = document.xref_get_key(current, "V")
            if v_type == "xref":
                m = re.match(r"^(\d+)\s+0\s+R$", str(v_val or "").strip())
                if m:
                    _, target_type = document.xref_get_key(int(m.group(1)), "Type")
                    if target_type in ("/Sig", "/DocTimeStamp"):
                        return True
            elif v_type == "dict":
                v_str = str(v_val or "")
                if any(tok in v_str for tok in ("/Type /Sig", "/Type/Sig", "/Type /DocTimeStamp", "/Type/DocTimeStamp")):
                    return True
            lock_type, lock_val = document.xref_get_key(current, "Lock")
            if lock_type == "xref":
                m = re.match(r"^(\d+)\s+0\s+R$", str(lock_val or "").strip())
                if m:
                    _, target_type = document.xref_get_key(int(m.group(1)), "Type")
                    if target_type == "/SigFieldLock":
                        return True
            elif lock_type == "dict":
                lock_str = str(lock_val or "")
                if "/Type /SigFieldLock" in lock_str or "/Type/SigFieldLock" in lock_str:
                    return True
            p_type, p_val = document.xref_get_key(current, "Parent")
            if p_type == "xref":
                m = re.match(r"^(\d+)\s+0\s+R$", str(p_val or "").strip())
                current = int(m.group(1)) if m else 0
            else:
                break
    except Exception:
        pass
    return False


def remove_signature_annotations_in_doc(document: fitz.Document, page_indices=None) -> int:
    removed = 0
    indices = range(document.page_count) if page_indices is None else page_indices
    for p_idx in indices:
        if p_idx < 0 or p_idx >= document.page_count:
            continue
        handled_by_annots = False

        # 直接通过页面 page_xref 操作 /Annots 数组过滤签名 xref，覆盖 Widget 与自定义签名注释（如 /SM2:Annot、/Sig），
        # 避免提前持有 Page/Widget 对象引用导致 PyMuPDF reload_page 失败或延迟释放 Windows 文件句柄。
        try:
            page_xref = document.page_xref(p_idx)
            annots_type, annots_val = document.xref_get_key(page_xref, "Annots")
            arr_xref = None
            arr_str = None
            if annots_type == "xref":
                m = re.match(r"^(\d+)\s+0\s+R$", str(annots_val or "").strip())
                if m:
                    arr_xref = int(m.group(1))
                    arr_str = document.xref_object(arr_xref)
            elif annots_type == "array":
                arr_str = str(annots_val or "")
            elif annots_type in ("null", ""):
                handled_by_annots = True

            if arr_str is not None and re.match(r"^\[\s*(?:\d+\s+0\s+R\s*)*\]$", arr_str.strip()):
                handled_by_annots = True
                annot_xrefs = [int(x) for x in re.findall(r"(\d+)\s+0\s+R", arr_str)]
                kept_xrefs = []
                removed_on_page = 0
                for ax in annot_xrefs:
                    if _is_fitz_signature_xref(document, ax):
                        removed_on_page += 1
                    else:
                        kept_xrefs.append(ax)
                if removed_on_page > 0:
                    removed += removed_on_page
                    if not kept_xrefs:
                        document.xref_set_key(page_xref, "Annots", "[]")
                    else:
                        new_arr = "[ " + " ".join(f"{ax} 0 R" for ax in kept_xrefs) + " ]"
                        if arr_xref is not None:
                            document.update_object(arr_xref, new_arr)
                        else:
                            document.xref_set_key(page_xref, "Annots", new_arr)
        except Exception:
            pass

        if not handled_by_annots:
            page = document[p_idx]
            try:
                widgets = list(page.widgets() or [])
            except Exception:
                widgets = []
            for w in widgets:
                try:
                    is_sig = (
                        getattr(w, "field_type", None) == getattr(fitz, "PDF_WIDGET_TYPE_SIGNATURE", 6)
                        or getattr(w, "is_signed", False)
                        or _is_fitz_signature_xref(document, w.xref)
                    )
                    if is_sig:
                        page.delete_widget(w)
                        removed += 1
                except Exception:
                    continue
            widgets.clear()
    return removed


def is_screen_annotation(document: fitz.Document, annot: fitz.Annot) -> bool:
    try:
        if annot.type[0] == fitz.PDF_ANNOT_SCREEN:
            return True
        if annot.type[1] and str(annot.type[1]).lower() == "screen":
            return True
    except Exception:
        pass
    try:
        subtype_type, subtype_val = document.xref_get_key(annot.xref, "Subtype")
        if subtype_val and subtype_val.strip("/").lower() == "screen":
            return True
    except Exception:
        pass
    return False


def is_stamp_annotation(document: fitz.Document, annot: fitz.Annot) -> bool:
    try:
        if annot.type[0] == fitz.PDF_ANNOT_STAMP:
            return True
        if annot.type[1] and str(annot.type[1]).lower() == "stamp":
            return True
    except Exception:
        pass
    try:
        subtype_type, subtype_val = document.xref_get_key(annot.xref, "Subtype")
        if subtype_val and subtype_val.strip("/").lower() == "stamp":
            return True
    except Exception:
        pass
    return False


def is_convertible_image_annotation(document: fitz.Document, annot: fitz.Annot) -> bool:
    return is_screen_annotation(document, annot) or is_stamp_annotation(document, annot)


def determine_screen_annot_render_dpi(document: fitz.Document, annot: fitz.Annot, rect: fitz.Rect) -> int:
    base_dpi = 300
    try:
        ap_type, ap_val = document.xref_get_key(annot.xref, "AP")
        if ap_val:
            import re
            m = re.search(r"/N\s+(\d+)\s+0\s+R", ap_val)
            if m:
                form_xref = int(m.group(1))
                res_type, res_val = document.xref_get_key(form_xref, "Resources")
                if res_val:
                    img_matches = re.findall(r"/(\w+)\s+(\d+)\s+0\s+R", res_val)
                    max_dim = 0
                    for _, xref_str in img_matches:
                        try:
                            ixref = int(xref_str)
                            sub_t, sub_v = document.xref_get_key(ixref, "Subtype")
                            if sub_v and "Image" in sub_v:
                                wt, wv = document.xref_get_key(ixref, "Width")
                                ht, hv = document.xref_get_key(ixref, "Height")
                                if wv and hv:
                                    w, h = int(wv), int(hv)
                                    max_dim = max(max_dim, w, h)
                        except Exception:
                            continue
                    if max_dim > 0 and rect.width > 0 and rect.height > 0:
                        max_pt = max(rect.width, rect.height)
                        calc_dpi = int((max_dim / max_pt) * 72.0)
                        return max(300, min(600, calc_dpi))
    except Exception:
        pass
    return base_dpi


def convert_screen_annotations_to_images(document: fitz.Document) -> int:
    converted_count = 0
    for page in document:
        try:
            annots = list(page.annots())
        except Exception:
            continue
        if not annots:
            continue

        for annot in annots:
            try:
                if not is_convertible_image_annotation(document, annot):
                    continue

                rect = annot.rect
                if not rect or rect.width <= 0 or rect.height <= 0:
                    page.delete_annot(annot)
                    converted_count += 1
                    continue

                dpi = determine_screen_annot_render_dpi(document, annot, rect)
                scale = dpi / 72.0
                mat = fitz.Matrix(scale, scale).prerotate(page.rotation)

                pixmap = None
                try:
                    pixmap = annot.get_pixmap(matrix=mat, alpha=True)
                except Exception:
                    try:
                        pixmap = annot.get_pixmap(matrix=mat, alpha=False)
                    except Exception:
                        pixmap = None

                if pixmap and pixmap.width > 0 and pixmap.height > 0:
                    page.insert_image(rect, pixmap=pixmap)

                page.delete_annot(annot)
                converted_count += 1
            except Exception:
                continue

    return converted_count


def remove_edit_lock(
    input_path: str,
    output_path: str,
    password: str,
    convert_screens: bool = True,
    delete_signatures: bool = False,
) -> tuple[int, int]:
    document = fitz.open(input_path)
    converted_screens = 0
    try:
        if document.needs_pass and not document.authenticate(password or ""):
            raise RuntimeError("PDF 已加密，打开密码不正确或未提供")
        if convert_screens:
            converted_screens = convert_screen_annotations_to_images(document)
        document.save(
            output_path,
            encryption=fitz.PDF_ENCRYPT_NONE,
            garbage=4,
            deflate=True,
            clean=True,
        )
    except Exception:
        repaired_path = None
        try:
            document.close()
            document = None
            output_path_obj = Path(output_path)
            with tempfile.NamedTemporaryFile(
                prefix=f".{output_path_obj.stem}-repair-",
                suffix=".pdf",
                dir=output_path_obj.parent,
                delete=False,
            ) as temporary:
                repaired_path = temporary.name
            os.unlink(repaired_path)
            repaired = fitz.open(input_path)
            try:
                if repaired.needs_pass and not repaired.authenticate(password or ""):
                    raise RuntimeError("PDF 已加密，打开密码不正确或未提供")
                if convert_screens:
                    converted_screens = convert_screen_annotations_to_images(repaired)
                repaired.save(
                    repaired_path,
                    encryption=fitz.PDF_ENCRYPT_NONE,
                    garbage=4,
                    deflate=True,
                    clean=True,
                )
            finally:
                repaired.close()
            os.replace(repaired_path, output_path)
            repaired_path = None
        finally:
            if repaired_path:
                try:
                    os.unlink(repaired_path)
                except FileNotFoundError:
                    pass
    finally:
        if document is not None:
            document.close()
    removed_signatures = remove_signature_lock(output_path, delete_signatures=delete_signatures)
    return removed_signatures, converted_screens


def remove_edit_lock_job(file_path: str, output_path: str, password: str, options: dict = None):
    options = options or {}
    convert_screens = bool(options.get("convertScreenAnnotations", True))
    delete_signatures = bool(options.get("deleteAllSignatures", False))
    removed_signatures, converted_screens = remove_edit_lock(
        file_path,
        output_path,
        password,
        convert_screens=convert_screens,
        delete_signatures=delete_signatures,
    )
    details = []
    if removed_signatures:
        if delete_signatures:
            details.append(f"已自动删除 {removed_signatures} 处数字签名")
        else:
            details.append("已保留签章外观并移除数字签名验证")
    if converted_screens:
        details.append(f"已将 {converted_screens} 个 Screen 注释/电子图章转换为普通图片")
    message = "已移除编辑限制"
    if details:
        message += f"，{'，'.join(details)}"
    return Result(file_path, True, output_path, message).__dict__


WATERMARK_HINTS = (
    "watermark",
    "水印",
    "浮水印",
    "stamp",
    "layer",
    "background",
    "wm",
)


def text_matches_hints(value: str, hints: list[str]) -> bool:
    lower = value.lower()
    return any(hint and hint.lower() in lower for hint in hints)


def operator_name(operator) -> str:
    return operator.decode("latin1") if isinstance(operator, bytes) else str(operator)


def sanitize_content_operations(operations: list) -> list:
    """Ensure graphics state (q/Q), text (BT/ET), and marked content (BDC/BMC/EMC)

    stacks are strictly balanced and never underflow, avoiding Adobe Acrobat syntax errors.
    """
    sanitized = []
    q_depth = 0
    in_text = False
    mc_depth = 0

    for operands, operator in operations:
        op = operator_name(operator)

        if op == "q":
            q_depth += 1
            sanitized.append((operands, operator))
        elif op == "Q":
            if q_depth > 0:
                q_depth -= 1
                sanitized.append((operands, operator))
            else:
                # Underflow! Orphaned Q when depth is 0. Discard to prevent Acrobat crash.
                continue
        elif op == "BT":
            if in_text:
                sanitized.append(([], b"ET"))
            in_text = True
            sanitized.append((operands, operator))
        elif op == "ET":
            if in_text:
                in_text = False
                sanitized.append((operands, operator))
            else:
                continue
        elif op in {"BDC", "BMC"}:
            mc_depth += 1
            sanitized.append((operands, operator))
        elif op == "EMC":
            if mc_depth > 0:
                mc_depth -= 1
                sanitized.append((operands, operator))
            else:
                continue
        else:
            sanitized.append((operands, operator))

    if in_text:
        sanitized.append(([], b"ET"))
        in_text = False

    while mc_depth > 0:
        sanitized.append(([], b"EMC"))
        mc_depth -= 1

    while q_depth > 0:
        sanitized.append(([], b"Q"))
        q_depth -= 1

    return sanitized


def expand_block_graphics_state(operations: list, start: int, end: int) -> tuple[int, int]:
    """Expand block range so that any wrapping or unclosed q/Q operators are cleanly enclosed."""
    q_count = 0
    Q_count = 0
    for i in range(start, end + 1):
        op = operator_name(operations[i][1])
        if op == "q":
            q_count += 1
        elif op == "Q":
            Q_count += 1

    while q_count > Q_count and end + 1 < len(operations):
        next_op = operator_name(operations[end + 1][1])
        if next_op == "Q":
            end += 1
            Q_count += 1
        else:
            break

    while Q_count > q_count and start - 1 >= 0:
        prev_op = operator_name(operations[start - 1][1])
        if prev_op == "q":
            start -= 1
            q_count += 1
        else:
            break

    if (
        start - 1 >= 0
        and operator_name(operations[start - 1][1]) == "q"
        and end + 1 < len(operations)
        and operator_name(operations[end + 1][1]) == "Q"
    ):
        start -= 1
        end += 1

    return start, end


def find_xobject_block_bounds(operations: list, index: int) -> tuple[int, int]:
    """Find bounds for an XObject Do operation, safely including q...Q only if both match."""
    candidate_start = index
    has_q = False
    for i in range(index - 1, max(-1, index - 6), -1):
        prev_op = operator_name(operations[i][1])
        if prev_op in {"cm", "gs", "rg", "RG", "g", "G"}:
            candidate_start = i
            continue
        if prev_op == "q":
            candidate_start = i
            has_q = True
            break
        break

    has_Q = False
    candidate_end = index
    if index + 1 < len(operations) and operator_name(operations[index + 1][1]) == "Q":
        candidate_end = index + 1
        has_Q = True

    if has_q and has_Q:
        return candidate_start, candidate_end

    if index >= 1 and operator_name(operations[index - 1][1]) == "cm":
        return index - 1, index

    return index, index


def write_content_stream(page, operations):
    sanitized_operations = sanitize_content_operations(operations)
    content = ContentStream(page.get_contents(), page.pdf)
    content.operations = sanitized_operations
    stream = DecodedStreamObject()
    stream.set_data(content.get_data())
    page[NameObject("/Contents")] = stream


def collect_soft_watermark_properties(reader: PdfReader, extra_hints: list[str]) -> set[str]:
    hints = [*WATERMARK_HINTS, *extra_hints]
    matches: set[str] = set()

    for page in reader.pages:
        resources = page.get("/Resources") or {}
        resources = resources.get_object() if hasattr(resources, "get_object") else resources
        if not isinstance(resources, dict):
            continue
        properties = resources.get("/Properties") or {}
        properties = properties.get_object() if hasattr(properties, "get_object") else properties
        if not isinstance(properties, dict):
            continue
        for prop_name, prop_ref in properties.items():
            try:
                prop = prop_ref.get_object() if hasattr(prop_ref, "get_object") else prop_ref
            except Exception:
                prop = prop_ref
            if not isinstance(prop, dict):
                continue
            values = [str(prop_name)]
            for key in ("/Name", "/Intent", "/Usage"):
                if key in prop:
                    values.append(str(prop.get(key)))
            if any(text_matches_hints(value, hints) for value in values):
                matches.add(str(prop_name))

    try:
        root = reader.trailer.get("/Root")
        root = root.get_object() if hasattr(root, "get_object") else root
        if isinstance(root, dict):
            ocprops = root.get("/OCProperties") or {}
            ocprops = ocprops.get_object() if hasattr(ocprops, "get_object") else ocprops
            if isinstance(ocprops, dict):
                ocgs = ocprops.get("/OCGs") or []
                ocgs = ocgs.get_object() if hasattr(ocgs, "get_object") else ocgs
                if isinstance(ocgs, list):
                    for ocg in ocgs:
                        try:
                            ocg_obj = ocg.get_object() if hasattr(ocg, "get_object") else ocg
                        except Exception:
                            ocg_obj = ocg
                        if not isinstance(ocg_obj, dict):
                            continue
                        name = str(ocg_obj.get("/Name", ""))
                        if text_matches_hints(name, hints):
                            for page in reader.pages:
                                resources = page.get("/Resources") or {}
                                resources = resources.get_object() if hasattr(resources, "get_object") else resources
                                if not isinstance(resources, dict):
                                    continue
                                properties = resources.get("/Properties") or {}
                                properties = properties.get_object() if hasattr(properties, "get_object") else properties
                                if not isinstance(properties, dict):
                                    continue
                                for prop_name, prop_ref in properties.items():
                                    if getattr(prop_ref, "idnum", None) == getattr(ocg, "idnum", None):
                                        matches.add(str(prop_name))
    except Exception:
        pass

    return matches


def low_alpha_graphics_states(page, max_alpha: float = 0.50) -> set[str]:
    resources = page.get("/Resources") or {}
    resources = resources.get_object() if hasattr(resources, "get_object") else resources
    if not isinstance(resources, dict):
        return set()
    states = resources.get("/ExtGState") or {}
    states = states.get_object() if hasattr(states, "get_object") else states
    if not isinstance(states, dict):
        return set()
    matches: set[str] = set()
    for name, value in states.items():
        try:
            state = value.get_object() if hasattr(value, "get_object") else value
        except Exception:
            state = value
        if not isinstance(state, dict):
            continue
        fill_alpha = state.get("/ca")
        stroke_alpha = state.get("/CA")
        try:
            if (fill_alpha is not None and float(fill_alpha) <= max_alpha) or (stroke_alpha is not None and float(stroke_alpha) <= max_alpha):
                matches.add(str(name))
        except (TypeError, ValueError):
            pass
    return matches


def is_rotated_matrix(operands) -> bool:
    if len(operands) != 6:
        return False
    a, b, c, d, _e, _f = [float(item) for item in operands]
    return abs(b) > 0.2 and abs(c) > 0.2 and abs(a) > 0.2 and abs(d) > 0.2


def is_large_matrix(operands) -> bool:
    if len(operands) != 6:
        return False
    a, b, c, d, _e, _f = [float(item) for item in operands]
    return max(abs(a), abs(b), abs(c), abs(d)) >= 90


def is_short_text_operand(operands) -> bool:
    if not operands:
        return False
    value = operands[0]
    if isinstance(value, list):
        text_parts = [str(item) for item in value if isinstance(item, str)]
        text = "".join(text_parts)
    else:
        text = str(value)
    return 1 <= len(text) <= 24


def collect_repeated_transparent_text_blocks(content, low_alpha_states: set[str]) -> list[tuple[int, int]]:
    blocks: list[tuple[int, int]] = []
    operations = content.operations
    index = 0
    active_low_alpha = False

    while index < len(operations):
        operands, operator = operations[index]
        op = operator_name(operator)
        if op == "gs":
            active_low_alpha = bool(operands and str(operands[0]) in low_alpha_states)

        starts_candidate = (
            active_low_alpha
            and op == "q"
            and index + 7 < len(operations)
            and operator_name(operations[index + 1][1]) == "cm"
            and is_rotated_matrix(operations[index + 1][0])
        )

        if not starts_candidate:
            index += 1
            continue

        depth = 0
        end = None
        has_big_font = False
        has_short_text = False
        for cursor in range(index, min(index + 20, len(operations))):
            next_operands, next_operator = operations[cursor]
            next_op = operator_name(next_operator)
            if next_op == "q":
                depth += 1
            elif next_op == "Q":
                depth -= 1
                if depth == 0:
                    end = cursor
                    break
            elif next_op == "Tf" and len(next_operands) >= 2 and float(next_operands[1]) >= 28:
                has_big_font = True
            elif next_op in {"Tj", "TJ"} and is_short_text_operand(next_operands):
                has_short_text = True

        if end is not None and has_big_font and has_short_text:
            blocks.append((index, end))
            index = end + 1
            continue
        index += 1

    return blocks if len(blocks) >= 3 else []


def collect_tiled_rotated_text_blocks(content, low_alpha_states: set[str]) -> list[tuple[int, int]]:
    if not low_alpha_states:
        return []
    blocks: list[tuple[int, int]] = []
    operations = content.operations
    gs_stack: list[bool] = [False]
    active_low_alpha = False
    index = 0

    candidate_individual_blocks: list[tuple[int, int, list[str]]] = []

    while index < len(operations):
        operands, operator = operations[index]
        op = operator_name(operator)

        if op == "q":
            gs_stack.append(active_low_alpha)
        elif op == "Q":
            if len(gs_stack) > 1:
                active_low_alpha = gs_stack.pop()
            else:
                active_low_alpha = False
        elif op == "gs":
            active_low_alpha = bool(operands and str(operands[0]) in low_alpha_states)

        matched_candidate = False
        candidate_containers = ["q"] if op == "q" else (["BT"] if op == "BT" else [])
        for container_type in candidate_containers:
            close_op = "Q" if container_type == "q" else "ET"
            depth = 1
            cursor = index + 1
            end = None
            while cursor < len(operations):
                cur_operands, cur_operator = operations[cursor]
                cur_op = operator_name(cur_operator)
                if cur_op == container_type:
                    depth += 1
                elif cur_op == close_op:
                    depth -= 1
                    if depth == 0:
                        end = cursor
                        break
                cursor += 1

            if end is not None:
                sub_ops = operations[index : end + 1]
                has_alpha = active_low_alpha
                total_text_ops = 0
                rotated_text_ops = 0
                text_tokens: list[str] = []
                current_rotated = False

                for sub_operands, sub_operator in sub_ops:
                    sub_op = operator_name(sub_operator)
                    if sub_op == "gs" and sub_operands and str(sub_operands[0]) in low_alpha_states:
                        has_alpha = True
                    elif sub_op in {"Tm", "cm"}:
                        current_rotated = is_rotated_matrix(sub_operands)
                    elif sub_op in {"Tj", "TJ", "'", '"'}:
                        total_text_ops += 1
                        if current_rotated:
                            rotated_text_ops += 1
                            if sub_operands:
                                val = sub_operands[0]
                                if isinstance(val, list):
                                    text_tokens.append("".join(str(x) for x in val if isinstance(x, (str, bytes))))
                                else:
                                    text_tokens.append(str(val))

                if has_alpha and rotated_text_ops >= 3 and rotated_text_ops == total_text_ops:
                    counts = Counter(text_tokens)
                    if any(c >= 2 for c in counts.values()):
                        blocks.append((index, end))
                        if container_type == "q" and len(gs_stack) > 1:
                            active_low_alpha = gs_stack.pop()
                        index = end + 1
                        matched_candidate = True
                        break
                elif has_alpha and rotated_text_ops >= 1 and rotated_text_ops == total_text_ops:
                    candidate_individual_blocks.append((index, end, text_tokens))

        if not matched_candidate:
            index += 1

    if candidate_individual_blocks:
        all_tokens = [t for _, _, toks in candidate_individual_blocks for t in toks]
        counts = Counter(all_tokens)
        for s, e, toks in candidate_individual_blocks:
            if any(counts[t] >= 2 for t in toks) or len(candidate_individual_blocks) >= 3:
                blocks.append((s, e))

    return blocks


def has_watermark_artifact_metadata(operands) -> bool:
    if len(operands) < 2:
        return False
    tag = str(operands[0])
    props = operands[1]
    if tag not in {"/Artifact", "/Watermark"}:
        return False
    text = str(props).lower()
    return "watermark" in text or "水印" in text or "pagination" not in text


def collect_layer_blocks(content, layer_names: set[str]) -> list[tuple[int, int]]:
    if not layer_names:
        return []
    blocks: list[tuple[int, int]] = []
    operations = content.operations
    index = 0
    while index < len(operations):
        operands, operator = operations[index]
        op = operator_name(operator)
        starts_matching_layer = (
            op == "BDC"
            and len(operands) >= 2
            and str(operands[0]) == "/OC"
            and str(operands[1]) in layer_names
        )
        if not starts_matching_layer:
            index += 1
            continue
        depth = 1
        for cursor in range(index + 1, len(operations)):
            cursor_op = operator_name(operations[cursor][1])
            if cursor_op in {"BDC", "BMC"}:
                depth += 1
            elif cursor_op == "EMC":
                depth -= 1
                if depth == 0:
                    blocks.append(expand_block_graphics_state(operations, index, cursor))
                    index = cursor + 1
                    break
        else:
            index += 1
            continue
    return blocks


def collect_watermark_artifact_blocks(content) -> list[tuple[int, int]]:
    blocks: list[tuple[int, int]] = []
    operations = content.operations
    index = 0
    while index < len(operations):
        operands, operator = operations[index]
        op = operator_name(operator)
        if op not in {"BDC", "BMC"} or not has_watermark_artifact_metadata(operands):
            index += 1
            continue
        depth = 1
        for cursor in range(index + 1, len(operations)):
            cursor_op = operator_name(operations[cursor][1])
            if cursor_op in {"BDC", "BMC"}:
                depth += 1
            elif cursor_op == "EMC":
                depth -= 1
                if depth == 0:
                    blocks.append(expand_block_graphics_state(operations, index, cursor))
                    index = cursor + 1
                    break
        else:
            index += 1
            continue
    return blocks


def pagination_header_artifact(operands) -> bool:
    if len(operands) < 2 or str(operands[0]) != "/Artifact":
        return False
    metadata = operands[1]
    return (
        str(metadata.get("/Type", "")) == "/Pagination"
        and str(metadata.get("/Subtype", "")) == "/Header"
    )


def gray_fill_value(operands, operator: str):
    try:
        if operator == "g" and operands:
            return float(operands[0])
        if operator == "rg" and len(operands) >= 3:
            channels = [float(value) for value in operands[:3]]
            if max(channels) - min(channels) <= 0.015:
                return sum(channels) / 3
    except (TypeError, ValueError):
        pass
    return None


def path_operation_points(operands, operator: str) -> list[tuple[float, float]]:
    try:
        values = [float(value) for value in operands]
    except (TypeError, ValueError):
        return []
    if operator in {"m", "l"} and len(values) >= 2:
        return [(values[0], values[1])]
    if operator in {"c", "v", "y"}:
        return list(zip(values[0::2], values[1::2]))
    if operator == "re" and len(values) >= 4:
        x, y, width, height = values[:4]
        return [(x, y), (x + width, y + height)]
    return []


def collect_pagination_header_vector_watermark_blocks(content, page) -> list[tuple[int, int]]:
    operations = content.operations
    page_width = float(page.mediabox.width)
    page_height = float(page.mediabox.height)
    index = 0

    while index < len(operations):
        operands, operator = operations[index]
        if operator_name(operator) != "BDC" or not pagination_header_artifact(operands):
            index += 1
            continue

        depth = 1
        artifact_end = None
        first_text = None
        for cursor in range(index + 1, len(operations)):
            cursor_op = operator_name(operations[cursor][1])
            if cursor_op in {"BDC", "BMC"}:
                depth += 1
            elif cursor_op == "EMC":
                depth -= 1
                if depth == 0:
                    artifact_end = cursor
                    break
            elif cursor_op == "BT" and first_text is None:
                first_text = cursor

        if artifact_end is None:
            return []

        scan_end = min(first_text or artifact_end, artifact_end)
        current_gray = None
        gray_stack = []
        path_start = None
        path_points: list[tuple[float, float]] = []
        path_curve_count = 0
        candidate_ranges: list[tuple[int, int]] = []
        candidate_points: list[tuple[float, float]] = []
        candidate_curve_count = 0
        candidate_fill_count = 0

        for cursor in range(index + 1, scan_end):
            next_operands, next_operator = operations[cursor]
            next_op = operator_name(next_operator)
            if next_op == "q":
                gray_stack.append(current_gray)
            elif next_op == "Q":
                current_gray = gray_stack.pop() if gray_stack else None

            fill_gray = gray_fill_value(next_operands, next_op)
            if fill_gray is not None:
                current_gray = fill_gray

            points = path_operation_points(next_operands, next_op)
            if points:
                if path_start is None:
                    path_start = cursor
                path_points.extend(points)
                if next_op in {"c", "v", "y"}:
                    path_curve_count += 1
                continue

            if next_op in {"f", "f*", "B", "B*", "b", "b*"}:
                if (
                    path_start is not None
                    and current_gray is not None
                    and 0.55 <= current_gray <= 0.9
                    and path_curve_count > 0
                ):
                    candidate_ranges.append((path_start, cursor))
                    candidate_points.extend(path_points)
                    candidate_curve_count += path_curve_count
                    candidate_fill_count += 1
                path_start = None
                path_points = []
                path_curve_count = 0
            elif next_op in {"S", "s", "n", "BT", "Do"}:
                path_start = None
                path_points = []
                path_curve_count = 0

        if candidate_points:
            xs = [point[0] for point in candidate_points]
            ys = [point[1] for point in candidate_points]
            width = max(xs) - min(xs)
            height = max(ys) - min(ys)
            center_x = (min(xs) + max(xs)) / 2
            center_y = (min(ys) + max(ys)) / 2
            is_large_repeated_outline = (
                candidate_fill_count >= 8
                and candidate_curve_count >= 40
                and width >= page_width * 0.45
                and height >= page_height * 0.25
                and page_width * 0.2 <= center_x <= page_width * 0.8
                and page_height * 0.2 <= center_y <= page_height * 0.8
            )
            if is_large_repeated_outline:
                return candidate_ranges

        index = artifact_end + 1

    return []


def collect_edge_vector_watermark_details(content, page) -> list[dict]:
    operations = content.operations
    try:
        page_height = float(page.mediabox.height)
    except Exception:
        return []
    bottom_zone = page_height * 0.08
    top_zone = page_height * 0.92

    blocks: list[dict] = []
    seen_ids: dict[str, int] = {}
    index = 0
    while index < len(operations):
        operands, operator = operations[index]
        op = operator_name(operator)
        if op != "q":
            index += 1
            continue

        depth = 1
        block_end = None
        for cursor in range(index + 1, len(operations)):
            c_op = operator_name(operations[cursor][1])
            if c_op == "q":
                depth += 1
            elif c_op == "Q":
                depth -= 1
                if depth == 0:
                    block_end = cursor
                    break
        if block_end is None:
            index += 1
            continue

        sub_ops = operations[index : block_end + 1]
        has_text_or_image = False
        all_points: list[tuple[float, float]] = []
        fill_count = 0
        curve_count = 0
        gray_values: list[float] = []

        for sub_operands, sub_operator in sub_ops:
            s_op = operator_name(sub_operator)
            if s_op in {"BT", "Do"}:
                has_text_or_image = True
                break
            g = gray_fill_value(sub_operands, s_op)
            if g is not None:
                gray_values.append(g)
            pts = path_operation_points(sub_operands, s_op)
            if pts:
                all_points.extend(pts)
                if s_op in {"c", "v", "y"}:
                    curve_count += 1
            if s_op in {"f", "f*", "B", "B*", "b", "b*"}:
                fill_count += 1

        if not has_text_or_image and all_points and fill_count >= 10 and curve_count >= 30:
            ys = [p[1] for p in all_points]
            xs = [p[0] for p in all_points]
            min_y, max_y = min(ys), max(ys)
            min_x, max_x = min(xs), max(xs)
            is_in_bottom = (max_y <= bottom_zone)
            is_in_top = (min_y >= top_zone)
            is_gray = bool(gray_values and all(g >= 0.50 for g in gray_values))

            if (is_in_bottom or is_in_top) and is_gray:
                avg_gray = sum(gray_values) / len(gray_values) if gray_values else 0.70
                gray_pct = int(round(avg_gray * 100))
                zone_str = "bottom" if is_in_bottom else "top"
                base_id = f"edge_vector_{zone_str}_gray_{gray_pct}"
                if base_id in seen_ids:
                    seen_ids[base_id] += 1
                    edge_id = f"{base_id}_{seen_ids[base_id]}"
                else:
                    seen_ids[base_id] = 1
                    edge_id = base_id

                blocks.append({
                    "id": edge_id,
                    "range": (index, block_end),
                    "bbox_pdf": (min_x, min_y, max_x, max_y),
                    "gray": round(avg_gray, 2),
                    "fill_count": fill_count,
                    "curve_count": curve_count,
                    "zone": zone_str,
                    "aliases": {edge_id, f"edge_vector_gray_{gray_pct}", f"edge_vector_{zone_str}", "edge_vector_watermarks"},
                })
                index = block_end + 1
                continue
        index += 1
    return blocks


def collect_edge_vector_watermark_blocks(
    content,
    page,
    selected_ids: set[str] | list[str] | None = None,
) -> list[tuple[int, int]]:
    details = collect_edge_vector_watermark_details(content, page)
    if selected_ids is None:
        return [b["range"] for b in details]
    selected_set = set(selected_ids)
    return [
        b["range"]
        for b in details
        if b["id"] in selected_set or any(a in selected_set for a in b.get("aliases", set()))
    ]


def generate_edge_vector_thumbnail(pypdf_page, block: dict, all_blocks: list[dict], page_h: float) -> str:
    try:
        import copy
        w = PdfWriter()
        p_copy = copy.copy(pypdf_page)
        p_cs = ContentStream(pypdf_page.get_contents(), pypdf_page.pdf)
        all_ranges = [b["range"] for b in all_blocks]
        other_ranges = [r for r in all_ranges if r != block["range"]]
        skip_set = set()
        for s, e in other_ranges:
            skip_set.update(range(s, e + 1))
        for idx, (opnd, op) in enumerate(p_cs.operations):
            if operator_name(op) == "Do" and opnd and "Xi" in str(opnd[0]):
                skip_set.add(idx)
        p_cs.operations = [op for idx, op in enumerate(p_cs.operations) if idx not in skip_set]
        stream = DecodedStreamObject()
        stream.set_data(p_cs.get_data())
        p_copy[NameObject("/Contents")] = stream
        w.add_page(p_copy)
        buf = io.BytesIO()
        w.write(buf)
        d = fitz.open(stream=buf.getvalue(), filetype="pdf")
        min_x, min_y, max_x, max_y = block["bbox_pdf"]
        clip_rect = (fitz.Rect(min_x - 6, page_h - max_y - 4, max_x + 6, page_h - min_y + 4)) & d[0].rect
        pix = d[0].get_pixmap(clip=clip_rect, dpi=130)
        d.close()
        return "data:image/png;base64," + base64.b64encode(pix.tobytes("png")).decode("ascii")
    except Exception:
        return ""


def collect_transparent_xobject_blocks(content, low_alpha_states: set[str], watermark_xobjects: set[str]) -> list[tuple[int, int]]:
    if not low_alpha_states:
        return []
    blocks: list[tuple[int, int]] = []
    operations = content.operations
    gs_stack: list[bool] = [False]
    active_low_alpha = False
    for index, (operands, operator) in enumerate(operations):
        op = operator_name(operator)
        if op == "q":
            gs_stack.append(active_low_alpha)
        elif op == "Q":
            active_low_alpha = gs_stack.pop() if len(gs_stack) > 1 else False
        elif op == "gs":
            active_low_alpha = bool(operands and str(operands[0]) in low_alpha_states)
        if not active_low_alpha or op != "Do" or not operands:
            continue
        xobject_name = str(operands[0])
        if watermark_xobjects and xobject_name not in watermark_xobjects:
            continue
        blocks.append(find_xobject_block_bounds(operations, index))
    return blocks if len(blocks) >= 2 or watermark_xobjects else []


def collect_footer_image_blocks(content, footer_image_names: set[str]) -> list[tuple[int, int]]:
    if not footer_image_names:
        return []
    blocks: list[tuple[int, int]] = []
    operations = content.operations
    for index, (operands, operator) in enumerate(operations):
        if operator_name(operator) != "Do" or not operands or str(operands[0]) not in footer_image_names:
            continue
        blocks.append(find_xobject_block_bounds(operations, index))
    return blocks


def collect_watermark_xobjects(page) -> set[str]:
    resources = page.get("/Resources") or {}
    resources = resources.get_object() if hasattr(resources, "get_object") else resources
    if not isinstance(resources, dict):
        return set()
    xobjects = resources.get("/XObject") or {}
    xobjects = xobjects.get_object() if hasattr(xobjects, "get_object") else xobjects
    if not isinstance(xobjects, dict):
        return set()
    matches: set[str] = set()
    for name, ref in xobjects.items():
        try:
            obj = ref.get_object() if hasattr(ref, "get_object") else ref
        except Exception:
            obj = ref
        if not isinstance(obj, dict):
            continue
        values = [str(name)]
        for key in ("/Name", "/Subtype", "/Type"):
            if key in obj:
                values.append(str(obj.get(key)))
        if any(text_matches_hints(value, list(WATERMARK_HINTS)) for value in values):
            matches.add(str(name))
    return matches


def resolved_object(value):
    if value is None:
        return None
    try:
        return value.get_object() if hasattr(value, "get_object") else value
    except Exception:
        return value


def form_xobjects(value) -> dict:
    obj = resolved_object(value)
    if not isinstance(obj, dict):
        return {}
    resources = resolved_object(obj.get("/Resources") or {})
    if not isinstance(resources, dict):
        return {}
    res = resolved_object(resources.get("/XObject") or {})
    return res if isinstance(res, dict) else {}


def form_bbox_size(value) -> tuple[float, float]:
    obj = resolved_object(value)
    if not isinstance(obj, dict):
        return 0.0, 0.0
    bbox = obj.get("/BBox") or []
    if len(bbox) != 4:
        return 0.0, 0.0
    try:
        return abs(float(bbox[2]) - float(bbox[0])), abs(float(bbox[3]) - float(bbox[1]))
    except (TypeError, ValueError):
        return 0.0, 0.0


def form_structure_signature(value, pdf):
    obj = resolved_object(value)
    if not isinstance(obj, dict):
        return None
    try:
        content = ContentStream(obj, pdf)
    except Exception:
        return None
    child_types = []
    for _name, child_ref in form_xobjects(obj).items():
        child = resolved_object(child_ref)
        if not isinstance(child, dict):
            continue
        child_types.append((str(child.get("/Subtype", "")), form_bbox_size(child)))
    data = obj.get_data() if hasattr(obj, "get_data") else None
    return data, form_bbox_size(obj), tuple(sorted(child_types))


def contains_text_or_image(value, pdf, visited=None) -> bool:
    visited = visited if visited is not None else set()
    obj = resolved_object(value)
    if not isinstance(obj, dict):
        return False
    marker = id(obj)
    if marker in visited:
        return False
    visited.add(marker)
    if str(obj.get("/Subtype", "")) == "/Image":
        return True
    try:
        content = ContentStream(obj, pdf)
    except Exception:
        return True
    if any(operator_name(operator) in {"BT", "Tj", "TJ", "'", '"'} for _operands, operator in content.operations):
        return True
    return any(contains_text_or_image(child, pdf, visited) for child in form_xobjects(obj).values())


def is_repeated_tiled_form(value, pdf, page_width: float, page_height: float, depth=0) -> bool:
    if depth > 3:
        return False
    obj = resolved_object(value)
    if not isinstance(obj, dict) or str(obj.get("/Subtype", "")) != "/Form":
        return False
    try:
        content = ContentStream(obj, pdf)
    except Exception:
        return False

    calls = [str(operands[0]) for operands, operator in content.operations if operator_name(operator) == "Do" and operands]
    xobjects = form_xobjects(obj)
    children = [xobjects.get(NameObject(name)) for name in calls]
    children = [child for child in children if child is not None and isinstance(resolved_object(child), dict) and str(resolved_object(child).get("/Subtype", "")) == "/Form"]

    if len(calls) == 1 and len(children) == 1:
        return is_repeated_tiled_form(children[0], pdf, page_width, page_height, depth + 1)
    if len(calls) < 8 or len(children) != len(calls):
        return False

    signatures = [form_structure_signature(child, pdf) for child in children]
    if not signatures or not signatures[0] or any(signature != signatures[0] for signature in signatures[1:]):
        return False

    tile_width, tile_height = form_bbox_size(children[0])
    if not tile_width or not tile_height or tile_width * tile_height > page_width * page_height * 0.08:
        return False

    placements = []
    for child in children:
        child_obj = resolved_object(child)
        if not isinstance(child_obj, dict):
            return False
        matrix = child_obj.get("/Matrix") or []
        if len(matrix) != 6:
            return False
        try:
            placements.append((float(matrix[4]), float(matrix[5])))
        except (TypeError, ValueError):
            return False
    xs = {round(x, 2) for x, _y in placements}
    ys = {round(y, 2) for _x, y in placements}
    if len(xs) < 3 or len(ys) < 3 or max(xs) - min(xs) < page_width * 0.55 or max(ys) - min(ys) < page_height * 0.55:
        return False
    return not contains_text_or_image(obj, pdf)


def collect_tiled_form_watermark_xobjects(page) -> set[str]:
    resources = resolved_object(page.get("/Resources") or {})
    if not isinstance(resources, dict):
        return set()
    xobjects = resolved_object(resources.get("/XObject") or {})
    if not isinstance(xobjects, dict):
        return set()
    page_width = float(page.mediabox.width)
    page_height = float(page.mediabox.height)
    matches = set()
    for name, ref in xobjects.items():
        obj = resolved_object(ref)
        if not isinstance(obj, dict):
            continue
        if str(obj.get("/Subtype", "")) != "/Form":
            continue
        width, height = form_bbox_size(obj)
        if width < page_width * 0.85 or height < page_height * 0.85:
            continue
        if is_repeated_tiled_form(obj, page.pdf, page_width, page_height):
            matches.add(str(name))
    return matches


def collect_named_xobject_blocks(content, names: set[str]) -> list[tuple[int, int]]:
    if not names:
        return []
    return [
        find_xobject_block_bounds(content.operations, index)
        for index, (operands, operator) in enumerate(content.operations)
        if operator_name(operator) == "Do" and operands and str(operands[0]) in names
    ]


def page_xobject_names_by_xref(page) -> dict[int, str]:
    resources = page.get("/Resources") or {}
    resources = resources.get_object() if hasattr(resources, "get_object") else resources
    if not isinstance(resources, dict):
        return {}
    xobjects = resources.get("/XObject") or {}
    xobjects = xobjects.get_object() if hasattr(xobjects, "get_object") else xobjects
    if not isinstance(xobjects, dict):
        return {}
    names: dict[int, str] = {}
    for name, ref in xobjects.items():
        xref = getattr(ref, "idnum", None)
        if xref is not None:
            names[int(xref)] = str(name)
    return names


def page_image_xobject_names(page) -> set[str]:
    resources = resolved_object(page.get("/Resources") or {})
    if not isinstance(resources, dict):
        return set()
    xobjects = resolved_object(resources.get("/XObject") or {})
    if not isinstance(xobjects, dict):
        return set()
    return {
        str(name)
        for name, ref in xobjects.items()
        if isinstance(resolved_object(ref), dict) and str(resolved_object(ref).get("/Subtype", "")) == "/Image"
    }


def remove_xobject_resource_entries(page, names: set[str]):
    if not names:
        return
    resources = page.get("/Resources") or {}
    resources = resources.get_object() if hasattr(resources, "get_object") else resources
    if not isinstance(resources, dict):
        return
    xobjects = resources.get("/XObject") or {}
    xobjects = xobjects.get_object() if hasattr(xobjects, "get_object") else xobjects
    if not isinstance(xobjects, dict):
        return
    for name in names:
        key = NameObject(name)
        if key in xobjects:
            del xobjects[key]


def form_xobject_internal_low_alpha(xobj, max_alpha: float = 0.35) -> bool:
    obj = resolved_object(xobj)
    if not isinstance(obj, dict) or str(obj.get("/Subtype", "")) != "/Form":
        return False
    resources = resolved_object(obj.get("/Resources") or {})
    if not isinstance(resources, dict):
        return False
    extgstates = resolved_object(resources.get("/ExtGState") or {})
    if not isinstance(extgstates, dict):
        return False
    for _name, state_ref in extgstates.items():
        state = resolved_object(state_ref)
        if not isinstance(state, dict):
            continue
        for key in ("/ca", "/CA"):
            if key in state:
                try:
                    if float(state[key]) <= max_alpha:
                        return True
                except (TypeError, ValueError):
                    pass
    return False


def is_vector_tiled_form(obj, pdf) -> bool:
    if not isinstance(obj, dict) or not hasattr(obj, "get_data"):
        return False
    try:
        data = obj.get_data().decode("latin1", errors="ignore")
    except Exception:
        return False
    if "BT" in data and "ET" in data:
        return False
    res = resolved_object(obj.get("/Resources") or {})
    if not isinstance(res, dict):
        return False
    xobjs = resolved_object(res.get("/XObject") or {})
    if not isinstance(xobjs, dict):
        return False
    if any(isinstance(resolved_object(v), dict) and str(resolved_object(v).get("/Subtype", "")) == "/Image" for v in xobjs.values()):
        return False
    cms = re.findall(r'([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s+cm', data)
    if len(cms) >= 2:
        a0, b0 = float(cms[0][0]), float(cms[0][1])
        match_count = sum(1 for cm in cms if abs(float(cm[0]) - a0) < 0.01 and abs(float(cm[1]) - b0) < 0.01)
        if match_count >= 2:
            return True
    return False


def collect_transparent_form_xobject_blocks(content, page, max_alpha: float = 0.35) -> tuple[list[tuple[int, int]], set[str]]:
    resources = resolved_object(page.get("/Resources") or {})
    if not isinstance(resources, dict):
        return [], set()
    xobjects = resolved_object(resources.get("/XObject") or {})
    if not isinstance(xobjects, dict):
        return [], set()

    low_alpha_states = low_alpha_graphics_states(page, max_alpha=max_alpha)

    watermark_forms: set[str] = set()
    for name, ref in xobjects.items():
        obj = resolved_object(ref)
        if not isinstance(obj, dict) or str(obj.get("/Subtype", "")) != "/Form":
            continue
        if form_xobject_internal_low_alpha(ref, max_alpha=max_alpha):
            watermark_forms.add(str(name))
        elif is_vector_tiled_form(obj, page.pdf):
            watermark_forms.add(str(name))

    blocks: list[tuple[int, int]] = []
    clean_forms: set[str] = set()
    operations = content.operations
    gs_stack: list[bool] = [False]
    active_low_alpha = False

    for index, (operands, operator) in enumerate(operations):
        op = operator_name(operator)
        if op == "q":
            gs_stack.append(active_low_alpha)
        elif op == "Q":
            active_low_alpha = gs_stack.pop() if len(gs_stack) > 1 else False
        elif op == "gs":
            active_low_alpha = bool(operands and str(operands[0]) in low_alpha_states)

        if op != "Do" or not operands:
            continue
        name = str(operands[0])

        is_candidate = False
        if name in watermark_forms:
            is_candidate = True
        elif active_low_alpha:
            ref = xobjects.get(NameObject(name))
            ref_obj = resolved_object(ref) if ref else None
            if isinstance(ref_obj, dict) and str(ref_obj.get("/Subtype", "")) == "/Form":
                is_candidate = True

        if not is_candidate:
            continue

        start, end = find_xobject_block_bounds(operations, index)
        if (
            start >= 4
            and operator_name(operations[start - 1][1]) == "n"
            and operator_name(operations[start - 2][1]) in ("W*", "W")
            and operator_name(operations[start - 3][1]) == "re"
            and operator_name(operations[start - 4][1]) == "q"
            and end + 1 < len(operations)
            and operator_name(operations[end + 1][1]) == "Q"
        ):
            start -= 4
            end += 1

        blocks.append((start, end))
        clean_forms.add(name)

    return blocks, clean_forms


def is_footer_image_rect(rect, page_rect) -> bool:
    width = rect.width
    height = rect.height
    page_width = page_rect.width
    page_height = page_rect.height
    if width <= 0 or height <= 0:
        return False
    is_small = width <= page_width * 0.38 and height <= page_height * 0.14
    is_footer = rect.y0 >= page_height * 0.78
    is_side_logo = rect.x0 >= page_width * 0.55 or rect.x1 <= page_width * 0.45
    return is_small and is_footer and is_side_logo


def is_light_bg_watermark_pixmap(pix, doc=None, xref: int = 0) -> bool:
    if not pix or not pix.colorspace or pix.colorspace.n not in (1, 3):
        return False
    if pix.width < 500 or pix.height < 500:
        return False
    if doc is not None and xref > 0:
        try:
            smask_info = doc.xref_get_key(xref, "SMask")
            if smask_info and smask_info[0] == "xref":
                m_xref = int(smask_info[1].split()[0])
                m_pix = fitz.Pixmap(doc, m_xref)
                if m_pix and m_pix.colorspace and m_pix.colorspace.n == 1:
                    m_arr = np.frombuffer(m_pix.samples, dtype=np.uint8)
                    if m_arr.size > 0:
                        max_alpha = int(m_arr.max())
                        mean_alpha = float(m_arr.mean())
                        non_zero_ratio = float(np.mean(m_arr > 0))
                        if (max_alpha <= 64 or mean_alpha <= 10) and non_zero_ratio <= 0.20:
                            return True
        except Exception:
            pass
    try:
        samples = pix.samples
        if pix.colorspace.n == 1:
            arr = np.frombuffer(samples, dtype=np.uint8)[::4]
            min_val = int(arr.min())
            non_white = float(np.mean(arr < 250))
        else:
            arr = np.frombuffer(samples, dtype=np.uint8).reshape(-1, 3)[::4]
            min_val = int(arr.min())
            non_white = float(np.mean(np.any(arr < 250, axis=1)))
        return (0.001 <= non_white <= 0.15 and min_val >= 210)
    except Exception:
        return False


def collect_background_watermark_image_xrefs(doc_or_path, password: str = "") -> tuple[dict[int, set[int]], dict[int, dict]]:
    opened_locally = False
    if isinstance(doc_or_path, fitz.Document):
        doc = doc_or_path
    else:
        doc = fitz.open(doc_or_path)
        opened_locally = True
        if doc.needs_pass and password:
            doc.authenticate(password)

    cache: dict[int, bool] = {}
    info_by_xref: dict[int, dict] = {}
    page_xrefs: dict[int, set[int]] = {}

    try:
        for p_idx, page in enumerate(doc):
            cur_xrefs: set[int] = set()

            for img in page.get_image_info(xrefs=True):
                xr = int(img.get("xref") or 0)
                if xr > 0:
                    if xr not in cache:
                        try:
                            pix = fitz.Pixmap(doc, xr)
                            cache[xr] = is_light_bg_watermark_pixmap(pix, doc, xr)
                            if cache[xr]:
                                info_by_xref[xr] = {
                                    "xref": xr,
                                    "width": pix.width,
                                    "height": pix.height,
                                    "pages": [],
                                }
                        except Exception:
                            cache[xr] = False
                    if cache[xr]:
                        cur_xrefs.add(xr)

            res_str = ""
            try:
                res_str = doc.xref_object(page.xref)
            except Exception:
                pass
            if "/Pattern" in res_str:
                for px_str in re.findall(r"/P\d+\s+(\d+)\s+0\s+R", res_str):
                    try:
                        p_obj = doc.xref_object(int(px_str))
                        for ix_str in re.findall(r"/X\d+\s+(\d+)\s+0\s+R", p_obj):
                            ixr = int(ix_str)
                            if ixr not in cache:
                                try:
                                    pix = fitz.Pixmap(doc, ixr)
                                    cache[ixr] = is_light_bg_watermark_pixmap(pix, doc, ixr)
                                    if cache[ixr]:
                                        info_by_xref[ixr] = {
                                            "xref": ixr,
                                            "width": pix.width,
                                            "height": pix.height,
                                            "pages": [],
                                        }
                                except Exception:
                                    cache[ixr] = False
                            if cache[ixr]:
                                cur_xrefs.add(ixr)
                    except Exception:
                        pass

            if cur_xrefs:
                page_xrefs[p_idx] = cur_xrefs
                for xr in cur_xrefs:
                    if xr in info_by_xref:
                        info_by_xref[xr]["pages"].append(p_idx + 1)

        return page_xrefs, info_by_xref
    finally:
        if opened_locally:
            doc.close()


def clean_background_watermark_images_in_doc(doc: fitz.Document, target_xrefs: set[int]) -> int:
    cleaned_count = 0
    for xref in target_xrefs:
        try:
            w_str = doc.xref_get_key(xref, "Width")[1]
            h_str = doc.xref_get_key(xref, "Height")[1]
            if w_str and h_str:
                w, h = int(w_str), int(h_str)
                white_bytes = b"\xff" * (w * h * 3)
                doc.update_stream(xref, white_bytes)
                doc.xref_set_key(xref, "Filter", "/FlateDecode")
                smask_info = doc.xref_get_key(xref, "SMask")
                if smask_info and smask_info[0] == "xref":
                    m_xref = int(smask_info[1].split()[0])
                    doc.update_stream(m_xref, b"\x00" * (w * h))
                    doc.xref_set_key(m_xref, "Filter", "/FlateDecode")
                cleaned_count += 1
        except Exception:
            pass
    return cleaned_count


def metadata_matches_scan_app(metadata: dict) -> bool:
    text = " ".join(str(value) for value in metadata.values() if value).lower()
    return "camscanner" in text or "扫描全能王" in text


def collect_repeated_footer_image_xrefs(input_path: str, password: str) -> dict[int, set[int]]:
    doc = fitz.open(input_path)
    if doc.needs_pass:
        if not doc.authenticate(password or ""):
            raise RuntimeError("PDF 已加密，打开密码不正确或未提供")

    page_candidates: dict[int, set[int]] = {}
    appearances: dict[int, int] = {}
    allow_single_page_footer = metadata_matches_scan_app(doc.metadata or {})
    for page_index, page in enumerate(doc):
        page_candidates[page_index] = set()
        for image in page.get_images(full=True):
            xref = int(image[0])
            rects = page.get_image_rects(xref)
            if any(is_footer_image_rect(rect, page.rect) for rect in rects):
                page_candidates[page_index].add(xref)
                appearances[xref] = appearances.get(xref, 0) + 1

    has_multiple_pages = doc.page_count >= 2
    doc.close()

    result: dict[int, set[int]] = {}
    for page_index, xrefs in page_candidates.items():
        repeated = {xref for xref in xrefs if appearances.get(xref, 0) >= 2}
        if repeated:
            result[page_index] = repeated
        elif allow_single_page_footer and not has_multiple_pages and len(xrefs) == 1:
            result[page_index] = set(xrefs)
    return result


def collect_soft_watermark_scan_assets(
    doc_or_path,
    password: str = "",
    page_progress=None,
) -> tuple[dict[int, set[int]], dict[int, dict], dict[int, set[int]]]:
    opened_locally = False
    if isinstance(doc_or_path, fitz.Document):
        doc = doc_or_path
    else:
        doc = fitz.open(doc_or_path)
        opened_locally = True
        if doc.needs_pass and password:
            doc.authenticate(password)

    cache: dict[int, bool] = {}
    info_by_xref: dict[int, dict] = {}
    page_xrefs: dict[int, set[int]] = {}
    page_footer_candidates: dict[int, set[int]] = {}
    footer_appearances: dict[int, int] = {}
    allow_single_page_footer = metadata_matches_scan_app(doc.metadata or {})
    total_pages = len(doc)

    try:
        for p_idx, page in enumerate(doc):
            if page_progress and total_pages > 0:
                page_progress(max(1, int((p_idx + 1) * 0.5)), total_pages)
            cur_xrefs: set[int] = set()
            page_footer_candidates[p_idx] = set()

            for img in page.get_image_info(xrefs=True):
                xr = int(img.get("xref") or 0)
                if xr <= 0:
                    continue

                bbox = fitz.Rect(img.get("bbox"))
                if is_footer_image_rect(bbox, page.rect):
                    page_footer_candidates[p_idx].add(xr)
                    footer_appearances[xr] = footer_appearances.get(xr, 0) + 1

                if xr not in cache:
                    try:
                        w = int(img.get("width") or 0)
                        h = int(img.get("height") or 0)
                        if w < 500 or h < 500:
                            cache[xr] = False
                        else:
                            pix = fitz.Pixmap(doc, xr)
                            cache[xr] = is_light_bg_watermark_pixmap(pix, doc, xr)
                            if cache[xr]:
                                info_by_xref[xr] = {
                                    "xref": xr,
                                    "width": pix.width,
                                    "height": pix.height,
                                    "pages": [],
                                }
                    except Exception:
                        cache[xr] = False
                if cache[xr]:
                    cur_xrefs.add(xr)

            res_str = ""
            try:
                res_str = doc.xref_object(page.xref)
            except Exception:
                pass
            if "/Pattern" in res_str:
                for px_str in re.findall(r"/P\d+\s+(\d+)\s+0\s+R", res_str):
                    try:
                        p_obj = doc.xref_object(int(px_str))
                        for ix_str in re.findall(r"/X\d+\s+(\d+)\s+0\s+R", p_obj):
                            ixr = int(ix_str)
                            if ixr not in cache:
                                try:
                                    pix = fitz.Pixmap(doc, ixr)
                                    cache[ixr] = is_light_bg_watermark_pixmap(pix, doc, ixr)
                                    if cache[ixr]:
                                        info_by_xref[ixr] = {
                                            "xref": ixr,
                                            "width": pix.width,
                                            "height": pix.height,
                                            "pages": [],
                                        }
                                except Exception:
                                    cache[ixr] = False
                            if cache[ixr]:
                                cur_xrefs.add(ixr)
                    except Exception:
                        pass

            if cur_xrefs:
                page_xrefs[p_idx] = cur_xrefs
                for xr in cur_xrefs:
                    if xr in info_by_xref:
                        info_by_xref[xr]["pages"].append(p_idx + 1)

        has_multiple_pages = doc.page_count >= 2
        footer_result: dict[int, set[int]] = {}
        for page_index, xrefs in page_footer_candidates.items():
            repeated = {xr for xr in xrefs if footer_appearances.get(xr, 0) >= 2}
            if repeated:
                footer_result[page_index] = repeated
            elif allow_single_page_footer and not has_multiple_pages and len(xrefs) == 1:
                footer_result[page_index] = set(xrefs)

        return page_xrefs, info_by_xref, footer_result
    finally:
        if opened_locally:
            doc.close()


def collect_primary_page_image_xrefs(input_path: str, password: str) -> dict[int, int]:
    doc = fitz.open(input_path)
    if doc.needs_pass:
        if not doc.authenticate(password or ""):
            raise RuntimeError("PDF 已加密，打开密码不正确或未提供")

    primary_by_page: dict[int, int] = {}
    for page_index, page in enumerate(doc):
        page_area = max(page.rect.get_area(), 1e-9)
        candidates: dict[int, float] = {}
        for image in page.get_image_info(xrefs=True):
            xref = int(image.get("xref") or 0)
            if xref <= 0:
                continue
            rect = fitz.Rect(image.get("bbox")) & page.rect
            if rect.is_empty:
                continue
            coverage = rect.get_area() / page_area
            candidates[xref] = max(candidates.get(xref, 0.0), coverage)
        if not candidates:
            continue
        primary_xref, coverage = max(candidates.items(), key=lambda item: item[1])
        if coverage >= 0.72:
            primary_by_page[page_index] = primary_xref
    doc.close()
    return primary_by_page


def resolve_selected_image_xrefs(input_path: str, password: str, options: dict) -> set[int] | None:
    remove_image_xrefs = options.get("removeImageXrefs")
    remove_image_hashes = options.get("removeImageHashes")
    if remove_image_xrefs is None and remove_image_hashes is None:
        return None
    selected_xrefs: set[int] = set()
    if remove_image_xrefs:
        selected_xrefs.update(int(x) for x in remove_image_xrefs)
    if remove_image_hashes:
        target_hashes = set(remove_image_hashes)
        doc = fitz.open(input_path)
        try:
            if doc.needs_pass:
                doc.authenticate(password or "")
            for p in doc:
                for img_info in p.get_image_info(xrefs=True):
                    xr = int(img_info.get("xref") or 0)
                    if xr > 0 and xr not in selected_xrefs:
                        try:
                            ext = doc.extract_image(xr)
                            if ext and ext.get("image"):
                                h = hashlib.md5(ext["image"]).hexdigest()
                                if h in target_hashes:
                                    selected_xrefs.add(xr)
                        except Exception:
                            pass
        finally:
            doc.close()
    return selected_xrefs


def extract_non_primary_images(input_path: str, password: str, current_page: int | None = None) -> dict:
    doc = fitz.open(input_path)
    try:
        if doc.needs_pass:
            if not doc.authenticate(password or ""):
                raise RuntimeError("PDF 已加密，打开密码不正确或未提供")

        total_pages = doc.page_count
        if total_pages == 0:
            return {"ok": True, "images": [], "pageCount": 0}

        primary_by_page: dict[int, int] = {}
        for page_index, page in enumerate(doc):
            page_area = max(page.rect.get_area(), 1e-9)
            candidates: dict[int, float] = {}
            for img_info in page.get_image_info(xrefs=True):
                xref = int(img_info.get("xref") or 0)
                if xref <= 0:
                    continue
                rect = fitz.Rect(img_info.get("bbox")) & page.rect
                if rect.is_empty:
                    continue
                coverage = rect.get_area() / page_area
                candidates[xref] = max(candidates.get(xref, 0.0), coverage)
            if candidates:
                primary_xref, coverage = max(candidates.items(), key=lambda item: item[1])
                if coverage >= 0.65:
                    primary_by_page[page_index] = primary_xref

        image_map: dict[int, dict] = {}
        for page_index, page in enumerate(doc):
            primary_xref = primary_by_page.get(page_index)
            page_area = max(page.rect.get_area(), 1e-9)
            for img_info in page.get_image_info(xrefs=True):
                xref = int(img_info.get("xref") or 0)
                if xref <= 0 or xref == primary_xref:
                    continue
                rect = fitz.Rect(img_info.get("bbox")) & page.rect
                coverage = (rect.get_area() / page_area) if not rect.is_empty else 0.0

                if xref not in image_map:
                    image_map[xref] = {
                        "xref": xref,
                        "pages": [page_index + 1],
                        "width": int(img_info.get("width") or 0),
                        "height": int(img_info.get("height") or 0),
                        "maxCoverage": round(coverage * 100, 1),
                        "rectWidth": round(rect.width, 1) if not rect.is_empty else 0,
                        "rectHeight": round(rect.height, 1) if not rect.is_empty else 0,
                    }
                else:
                    if (page_index + 1) not in image_map[xref]["pages"]:
                        image_map[xref]["pages"].append(page_index + 1)
                    image_map[xref]["maxCoverage"] = max(image_map[xref]["maxCoverage"], round(coverage * 100, 1))

        images = []
        for xref, item in image_map.items():
            img_hash = ""
            thumb_data_url = ""
            try:
                extracted = doc.extract_image(xref)
                if extracted and extracted.get("image"):
                    img_hash = hashlib.md5(extracted["image"]).hexdigest()

                pix = fitz.Pixmap(doc, xref)
                if pix.colorspace != fitz.csRGB or pix.n >= 5:
                    pix = fitz.Pixmap(fitz.csRGB, pix)

                while max(pix.width, pix.height) > 240:
                    pix.shrink(1)

                thumb_bytes = pix.tobytes("png")
                thumb_data_url = "data:image/png;base64," + base64.b64encode(thumb_bytes).decode("ascii")
            except Exception:
                pass

            item["hash"] = img_hash
            item["thumbnail"] = thumb_data_url
            images.append(item)

        curr_page_1based = (int(current_page or 0) + 1)
        images.sort(key=lambda img: (
            0 if curr_page_1based in img["pages"] else 1,
            img["pages"][0] if img["pages"] else 99999,
            img["xref"],
        ))

        return {
            "ok": True,
            "images": images,
            "pageCount": total_pages,
        }
    finally:
        doc.close()


def collect_watermark_patterns(page) -> set[str]:
    resources = resolved_object(page.get("/Resources") or {})
    patterns = resolved_object(resources.get("/Pattern") or {})
    if not isinstance(patterns, dict):
        return set()
    watermark_patterns = set()
    for name, ref in patterns.items():
        obj = resolved_object(ref)
        if not isinstance(obj, dict):
            continue
        pt = obj.get("/PatternType")
        if pt != 1:
            continue
        name_str = str(name).lower()
        if any(h in name_str for h in WATERMARK_HINTS):
            watermark_patterns.add(str(name))
            continue
        p_res = resolved_object(obj.get("/Resources") or {})
        extg = resolved_object(p_res.get("/ExtGState") or {})
        has_low_alpha = False
        if isinstance(extg, dict):
            for _, s_ref in extg.items():
                st = resolved_object(s_ref)
                if isinstance(st, dict):
                    ca = st.get("/ca")
                    CA = st.get("/CA")
                    if (ca is not None and float(ca) <= 0.35) or (CA is not None and float(CA) <= 0.35):
                        has_low_alpha = True
                        break
        xobjs = resolved_object(p_res.get("/XObject") or {})
        has_watermark_image = False
        if isinstance(xobjs, dict):
            for _, xo_ref in xobjs.items():
                xo = resolved_object(xo_ref)
                if isinstance(xo, dict) and str(xo.get("/Subtype", "")) == "/Image":
                    if xo.get("/SMask"):
                        has_watermark_image = True
                        break
        if has_low_alpha or has_watermark_image:
            watermark_patterns.add(str(name))
            continue
        try:
            xstep = float(obj.get("/XStep") or 0)
            ystep = float(obj.get("/YStep") or 0)
            if xstep >= 200 or ystep >= 200:
                watermark_patterns.add(str(name))
        except (TypeError, ValueError):
            pass
    return watermark_patterns


def collect_pattern_watermark_blocks(content, watermark_patterns: set[str]) -> list[tuple[int, int]]:
    if not watermark_patterns:
        return []
    blocks = []
    operations = content.operations
    idx = 0
    while idx < len(operations):
        operands, operator = operations[idx]
        op_name = operator_name(operator)
        if op_name in {"scn", "SCN"} and operands and any(str(x) in watermark_patterns for x in operands):
            start = idx
            for b_idx in range(idx - 1, max(-1, idx - 5), -1):
                b_op = operator_name(operations[b_idx][1])
                b_opnds = operations[b_idx][0]
                if b_op in {"CS", "cs"} and b_opnds and str(b_opnds[0]) == "/Pattern":
                    start = b_idx
                elif b_op in {"RG", "rg", "G", "g", "k", "K"}:
                    break
                elif b_op == "q":
                    if b_idx == start - 1:
                        start = b_idx
                    break
            end = idx
            for f_idx in range(idx + 1, min(len(operations), idx + 8)):
                f_op = operator_name(operations[f_idx][1])
                if f_op in {"f", "f*", "F", "B", "B*", "b", "b*", "S", "s"}:
                    end = f_idx
                    break
            if (
                start > 0
                and operator_name(operations[start - 1][1]) == "q"
                and end + 1 < len(operations)
                and operator_name(operations[end + 1][1]) == "Q"
            ):
                start -= 1
                end += 1
            blocks.append((start, end))
            idx = end + 1
            continue
        idx += 1
    return blocks



TEXT_LAYER_NON_TEXT_OPERATORS = {
    "Do", "BI", "ID", "EI",  # Images
    "m", "l", "c", "v", "y", "h", "re",  # Path construction
    "S", "s", "f", "F", "f*", "B", "B*", "b", "b*", "n", "W", "W*",  # Path painting & clipping
    "sh",  # Shading
}


def collect_text_layer_blocks(content) -> list[tuple[int, int]]:
    """Collect all text blocks (BT ... ET), safely expanding to wrapping dedicated q...Q
    if the enclosing block contains only text styling and no images or drawings.
    """
    blocks: list[tuple[int, int]] = []
    operations = content.operations
    n = len(operations)
    i = 0
    while i < n:
        op = operator_name(operations[i][1])
        if op == "BT":
            bt_idx = i
            j = i + 1
            while j < n and operator_name(operations[j][1]) != "ET":
                j += 1
            et_idx = min(j, n - 1)

            cand_start = bt_idx
            cand_end = et_idx

            q_found = -1
            has_non_text_before = False
            for k in range(bt_idx - 1, -1, -1):
                prev_op = operator_name(operations[k][1])
                if prev_op in TEXT_LAYER_NON_TEXT_OPERATORS:
                    has_non_text_before = True
                    break
                if prev_op == "Q":
                    break
                if prev_op == "q":
                    q_found = k
                    break

            Q_found = -1
            has_non_text_after = False
            if q_found != -1 and not has_non_text_before:
                for k in range(et_idx + 1, n):
                    next_op = operator_name(operations[k][1])
                    if next_op in TEXT_LAYER_NON_TEXT_OPERATORS:
                        has_non_text_after = True
                        break
                    if next_op == "q":
                        break
                    if next_op == "Q":
                        Q_found = k
                        break

            if q_found != -1 and Q_found != -1 and not has_non_text_before and not has_non_text_after:
                cand_start = q_found
                cand_end = Q_found

            blocks.append((cand_start, cand_end))
            i = cand_end + 1
        else:
            i += 1
    return blocks


def filter_content_watermarks(
    page,
    layer_names: set[str],
    footer_image_names: set[str] | None = None,
    removable_image_names: set[str] | None = None,
    options: dict | None = None,
) -> bool:
    options = options or {}
    remove_tiled_text = options.get("removeTiledText", True)
    remove_large_rotated_text = options.get("removeLargeRotatedText", True)
    remove_ocg_layers = options.get("removeOcgLayers", True)
    remove_artifacts = options.get("removeArtifacts", True)
    remove_footer_images = options.get("removeFooterImages", True)
    remove_form_watermarks = options.get("removeFormWatermarks", True)
    remove_edge_vector_watermarks = options.get("removeEdgeVectorWatermarks", True)
    remove_watermark_text_layer = bool(options.get("removeWatermarkTextLayer") or options.get("removeTextLayer"))

    if not remove_footer_images:
        remove_edge_vector_watermarks = False

    selected_tiled_text = options.get("selectedTiledTextIds")
    if selected_tiled_text is not None:
        if "transparent_form_watermarks" not in selected_tiled_text and "removeTiledText" not in selected_tiled_text:
            remove_form_watermarks = False
    if not remove_tiled_text:
        remove_form_watermarks = False

    selected_edge_vector_ids = options.get("selectedEdgeVectorIds")
    if selected_edge_vector_ids is not None and len(selected_edge_vector_ids) == 0:
        remove_edge_vector_watermarks = False

    selected_ocg = options.get("selectedOcgLayers")
    if selected_ocg is not None:
        layer_names = {n for n in layer_names if n in set(selected_ocg)}

    contents = page.get_contents()
    if contents is None:
        return False

    content = ContentStream(contents, page.pdf)
    low_alpha_states = low_alpha_graphics_states(page)
    watermark_xobjects = collect_watermark_xobjects(page)
    tiled_form_xobjects = collect_tiled_form_watermark_xobjects(page)
    transparent_form_blocks: list[tuple[int, int]] = []
    transparent_form_names: set[str] = set()
    if remove_form_watermarks:
        transparent_form_blocks, transparent_form_names = collect_transparent_form_xobject_blocks(content, page)

    remove_bg_images = options.get("removeBackgroundImages", True)
    pattern_blocks: list[tuple[int, int]] = []
    if remove_bg_images or remove_tiled_text:
        watermark_patterns = collect_watermark_patterns(page)
        pattern_blocks = collect_pattern_watermark_blocks(content, watermark_patterns)

    edge_vector_blocks: list[tuple[int, int]] = []
    if remove_edge_vector_watermarks:
        edge_vector_blocks = collect_edge_vector_watermark_blocks(
            content,
            page,
            selected_ids=selected_edge_vector_ids,
        )

    blocks: list[tuple[int, int]] = []

    if remove_ocg_layers and layer_names:
        blocks.extend(collect_layer_blocks(content, layer_names))
    if remove_artifacts:
        blocks.extend(collect_watermark_artifact_blocks(content))
        blocks.extend(collect_pagination_header_vector_watermark_blocks(content, page))
    if remove_large_rotated_text:
        blocks.extend(collect_repeated_transparent_text_blocks(content, low_alpha_states))
    if remove_tiled_text:
        blocks.extend(collect_tiled_rotated_text_blocks(content, low_alpha_states))
    if remove_watermark_text_layer:
        blocks.extend(collect_text_layer_blocks(content))

    blocks.extend(collect_transparent_xobject_blocks(content, low_alpha_states, watermark_xobjects))
    blocks.extend(collect_named_xobject_blocks(content, tiled_form_xobjects))
    blocks.extend(transparent_form_blocks)
    blocks.extend(pattern_blocks)
    blocks.extend(edge_vector_blocks)

    if remove_footer_images and footer_image_names:
        blocks.extend(collect_footer_image_blocks(content, footer_image_names))
    if removable_image_names:
        blocks.extend(collect_footer_image_blocks(content, removable_image_names))

    if not blocks:
        return False

    skip_indexes = set()
    for start, end in blocks:
        skip_indexes.update(range(start, end + 1))
    if not skip_indexes:
        return False

    content.operations = [operation for index, operation in enumerate(content.operations) if index not in skip_indexes]
    clean_xobjects = set()
    if remove_footer_images and footer_image_names:
        clean_xobjects.update(footer_image_names)
    if removable_image_names:
        clean_xobjects.update(removable_image_names)
    clean_xobjects.update(tiled_form_xobjects)
    clean_xobjects.update(transparent_form_names)

    remove_xobject_resource_entries(page, clean_xobjects)

    write_content_stream(page, content.operations)
    return True


def remove_watermark_annotations(input_path: str, output_path: str, password: str, options: dict = None) -> bool:
    doc = fitz.open(input_path)
    if doc.needs_pass:
        if not doc.authenticate(password or ""):
            raise RuntimeError("PDF 已加密，打开密码不正确或未提供")

    options = options or {}
    selected_annot_ids = options.get("selectedWatermarkAnnotIds")
    selected_annot_set = set(selected_annot_ids) if selected_annot_ids is not None else None

    removed = 0
    for p_idx, page in enumerate(doc):
        annotations = list(page.annots() or [])
        for annot_idx, annot in enumerate(annotations):
            annot_id = f"annot_{p_idx}_{annot_idx}"
            if selected_annot_set is not None and annot_id not in selected_annot_set:
                continue
            content = (annot.info or {}).get("content", "")
            title = (annot.info or {}).get("title", "")
            annot_type = str(annot.type[1] if annot.type else "")
            if any(text_matches_hints(value, list(WATERMARK_HINTS)) for value in (content, title, annot_type)):
                page.delete_annot(annot)
                removed += 1

    if removed == 0:
        doc.close()
        return False

    doc.save(output_path, garbage=4, deflate=True, clean=True)
    doc.close()
    return True


def normalize_footer_text(text: str) -> str:
    return re.sub(r"\s+", "", text or "").lower()


def is_page_number_text(text: str) -> bool:
    normalized = normalize_footer_text(text)
    return bool(
        re.fullmatch(r"[.\-]*\d{1,4}[.\-]*", normalized)
        or re.fullmatch(r"第\d{1,4}页", normalized)
        or re.fullmatch(r"page\d{1,4}", normalized)
        or re.fullmatch(r"\d{1,4}/\d{1,4}", normalized)
    )


def header_footer_text_candidates(doc) -> list[list[tuple[fitz.Rect, str, str]]]:
    pages: list[list[tuple[fitz.Rect, str, str]]] = []
    for page in doc:
        page_candidates: list[tuple[fitz.Rect, str, str]] = []
        header_bottom = page.rect.height * 0.14
        footer_top = page.rect.height * 0.86
        for block in page.get_text("dict").get("blocks", []):
            if block.get("type") != 0:
                continue
            for line in block.get("lines", []):
                spans = line.get("spans", [])
                text = "".join(span.get("text", "") for span in spans).strip()
                if not text:
                    continue
                rect = fitz.Rect(line.get("bbox"))
                zone = ""
                if rect.y1 <= header_bottom:
                    zone = "header"
                elif rect.y0 >= footer_top:
                    zone = "footer"
                is_short = len(text) <= 80
                is_reasonable_height = rect.height <= page.rect.height * 0.04
                if zone and is_short and is_reasonable_height:
                    page_candidates.append((rect, text, zone))
        pages.append(page_candidates)
    return pages


def normalized_page_rect(page, value) -> fitz.Rect | None:
    if not isinstance(value, dict):
        return None
    try:
        x0 = max(0.0, min(1.0, float(value["x0"])))
        y0 = max(0.0, min(1.0, float(value["y0"])))
        x1 = max(0.0, min(1.0, float(value["x1"])))
        y1 = max(0.0, min(1.0, float(value["y1"])))
    except (KeyError, TypeError, ValueError):
        return None
    if x1 - x0 < 0.002 or y1 - y0 < 0.002:
        return None
    return fitz.Rect(
        page.rect.x0 + page.rect.width * x0,
        page.rect.y0 + page.rect.height * y0,
        page.rect.x0 + page.rect.width * x1,
        page.rect.y0 + page.rect.height * y1,
    )


def is_editable_text_in_rect(page, rect: fitz.Rect) -> bool:
    """
    判断指定区域内是否含有可编辑的正常可见文本。
    若是不可编辑文字（如纯图片/扫描件/无文字流/或仅有 OCR 渲染模式 Tr=3 的隐藏文字层），返回 False。
    """
    text = page.get_text("text", clip=rect).strip()
    if not text:
        return False
    try:
        traces = page.get_texttrace()
        traces_in_rect = [
            t for t in traces
            if fitz.Rect(t.get("bbox", (0, 0, 0, 0))).intersects(rect)
        ]
        if traces_in_rect:
            all_invisible = all(t.get("type") == 3 or t.get("opacity") == 0 for t in traces_in_rect)
            if all_invisible:
                return False
    except Exception:
        pass
    return True


def remove_header_footer_text(
    doc,
    clear_header: bool,
    clear_footer: bool,
    header_range=None,
    footer_range=None,
) -> int:
    if not clear_header and not clear_footer:
        return 0

    custom_ranges = []
    if clear_header and header_range:
        custom_ranges.append(("header", header_range))
    if clear_footer and footer_range:
        custom_ranges.append(("footer", footer_range))

    removed = 0
    if custom_ranges:
        for page in doc:
            page_ranges = [normalized_page_rect(page, value) for _zone, value in custom_ranges]
            page_ranges = [rect for rect in page_ranges if rect is not None]

            editable_rects = []
            non_editable_rects = []
            for rect in page_ranges:
                if is_editable_text_in_rect(page, rect):
                    editable_rects.append(rect)
                else:
                    non_editable_rects.append(rect)

            # 1. 可编辑文本：只删除文本即可，保留原背景（不填充白色，不修改底层图片和矢量图形）
            if editable_rects:
                for rect in editable_rects:
                    page.add_redact_annot(rect, fill=False)
                    removed += 1
                page.apply_redactions(
                    images=fitz.PDF_REDACT_IMAGE_NONE,
                    graphics=fitz.PDF_REDACT_LINE_ART_NONE,
                    text=fitz.PDF_REDACT_TEXT_REMOVE,
                )

            # 2. 不可编辑文字（扫描件/图片/转曲等）：连同背景一起变白（填充白色，抹白图片和线框）
            if non_editable_rects:
                for rect in non_editable_rects:
                    page.add_redact_annot(rect, fill=(1, 1, 1))
                    removed += 1
                page.apply_redactions(
                    images=fitz.PDF_REDACT_IMAGE_PIXELS,
                    graphics=fitz.PDF_REDACT_LINE_ART_REMOVE_IF_COVERED,
                    text=fitz.PDF_REDACT_TEXT_REMOVE,
                )

    auto_clear_header = clear_header and not header_range
    auto_clear_footer = clear_footer and not footer_range
    if not auto_clear_header and not auto_clear_footer:
        return removed

    candidates_by_page = header_footer_text_candidates(doc)
    text_counts: dict[str, int] = {}
    for candidates in candidates_by_page:
        seen_on_page = {normalize_footer_text(text) for _rect, text, _zone in candidates if normalize_footer_text(text)}
        for text in seen_on_page:
            text_counts[text] = text_counts.get(text, 0) + 1

    for page, candidates in zip(doc, candidates_by_page):
        page_removed = 0
        zones_by_text: dict[str, set[str]] = {}
        for _rect, text, zone in candidates:
            normalized = normalize_footer_text(text)
            if normalized:
                zones_by_text.setdefault(normalized, set()).add(zone)

        editable_auto_rects = []
        non_editable_auto_rects = []
        for rect, text, _zone in candidates:
            normalized = normalize_footer_text(text)
            appears_in_header_and_footer = zones_by_text.get(normalized, set()) == {"header", "footer"}
            zone_allowed = (_zone == "header" and auto_clear_header) or (_zone == "footer" and auto_clear_footer)
            should_remove = text_counts.get(normalized, 0) >= 2 or appears_in_header_and_footer or is_page_number_text(text)
            if not zone_allowed or not should_remove:
                continue
            redaction_rect = rect + (-2, -1, 2, 1)
            if is_editable_text_in_rect(page, redaction_rect):
                editable_auto_rects.append(redaction_rect)
            else:
                non_editable_auto_rects.append(redaction_rect)
            removed += 1
            page_removed += 1

        if editable_auto_rects:
            for r in editable_auto_rects:
                page.add_redact_annot(r, fill=False)
            page.apply_redactions(
                images=fitz.PDF_REDACT_IMAGE_NONE,
                graphics=fitz.PDF_REDACT_LINE_ART_NONE,
                text=fitz.PDF_REDACT_TEXT_REMOVE,
            )

        if non_editable_auto_rects:
            for r in non_editable_auto_rects:
                page.add_redact_annot(r, fill=(1, 1, 1))
            page.apply_redactions(
                images=fitz.PDF_REDACT_IMAGE_PIXELS,
                graphics=fitz.PDF_REDACT_LINE_ART_REMOVE_IF_COVERED,
                text=fitz.PDF_REDACT_TEXT_REMOVE,
            )
    return removed


def remove_soft_watermark(input_path: str, output_path: str, password: str, options: dict, page_progress=None) -> int:
    remove_bg_images = options.get("removeBackgroundImages", True)
    selected_bg_ids = options.get("selectedBackgroundImageIds")
    bg_page_xrefs, _bg_info, footer_image_xrefs = collect_soft_watermark_scan_assets(
        input_path, password, page_progress=page_progress
    )
    target_bg_xrefs: set[int] = set()
    if selected_bg_ids is not None:
        allowed_bg_set = {int(x) for x in selected_bg_ids if str(x).isdigit() and int(x) > 0}
        target_bg_xrefs = {x for p, xrefs in bg_page_xrefs.items() for x in xrefs if x in allowed_bg_set}
    elif remove_bg_images:
        target_bg_xrefs = {x for p, xrefs in bg_page_xrefs.items() for x in xrefs}

    intermediate_bytes = None
    if target_bg_xrefs:
        doc_bg = fitz.open(input_path)
        try:
            if doc_bg.needs_pass and password:
                doc_bg.authenticate(password)
            clean_background_watermark_images_in_doc(doc_bg, target_bg_xrefs)
            buf = io.BytesIO()
            doc_bg.save(buf, garbage=3, deflate=True)
            intermediate_bytes = buf.getvalue()
        finally:
            doc_bg.close()

    reader_source = io.BytesIO(intermediate_bytes) if intermediate_bytes else input_path
    reader = open_reader(reader_source, password)
    layer_names = collect_soft_watermark_properties(reader, [])
    if options.get("selectedOcgLayers") is not None:
        layer_names = {n for n in layer_names if n in set(options["selectedOcgLayers"])}

    if options.get("selectedFooterImageXrefs") is not None:
        allowed_footer_set = set(options["selectedFooterImageXrefs"])
        footer_image_xrefs = {p: {x for x in xrefs if x in allowed_footer_set} for p, xrefs in footer_image_xrefs.items()}
    elif not options.get("removeFooterImages", True):
        footer_image_xrefs = {}

    remove_non_primary_images = bool(options.get("removeNonPrimaryImages"))
    selected_specific_xrefs = resolve_selected_image_xrefs(input_path, password, options)
    has_specific_selection = (selected_specific_xrefs is not None)
    primary_image_xrefs = collect_primary_page_image_xrefs(input_path, password) if (remove_non_primary_images and not has_specific_selection) else {}
    writer = PdfWriter()
    removed_content = 0
    non_primary_image_pages = 0
    total_pages = len(reader.pages)

    for page_index, page in enumerate(reader.pages):
        if page_progress and total_pages > 0:
            page_progress(max(1, int(total_pages * 0.5 + (page_index + 1) * 0.5)), total_pages)
        names_by_xref = page_xobject_names_by_xref(page)
        footer_image_names = {names_by_xref[xref] for xref in footer_image_xrefs.get(page_index, set()) if xref in names_by_xref}
        removable_image_names: set[str] = set()
        if has_specific_selection:
            removable_image_names = {
                names_by_xref[xref]
                for xref in selected_specific_xrefs
                if xref in names_by_xref
            }
            if removable_image_names:
                non_primary_image_pages += 1
        elif remove_non_primary_images:
            primary_xref = primary_image_xrefs.get(page_index)
            if primary_xref is not None and primary_xref in names_by_xref:
                primary_name = names_by_xref[primary_xref]
                removable_image_names = page_image_xobject_names(page) - {primary_name}
                if removable_image_names:
                    non_primary_image_pages += 1
        if filter_content_watermarks(page, layer_names, footer_image_names, removable_image_names, options):
            removed_content += 1
        writer.add_page(page)

    if reader.metadata:
        writer.add_metadata(dict(reader.metadata))

    if removed_content:
        with open(output_path, "wb") as file:
            writer.write(file)
        if options.get("removeWatermarkAnnots", True):
            try:
                remove_watermark_annotations(output_path, output_path, password, options)
            except Exception:
                pass
        return non_primary_image_pages

    if intermediate_bytes:
        with open(output_path, "wb") as file:
            file.write(intermediate_bytes)
        if options.get("removeWatermarkAnnots", True):
            try:
                remove_watermark_annotations(output_path, output_path, password, options)
            except Exception:
                pass
        return non_primary_image_pages

    if options.get("removeWatermarkAnnots", True) and remove_watermark_annotations(input_path, output_path, password, options):
        return non_primary_image_pages

    raise RuntimeError("未发现可安全自动移除的浮水印")


def remove_all_annotations(input_path: str, output_path: str, password: str, options: dict, page_progress=None) -> tuple[int, int]:
    doc = fitz.open(input_path)
    if doc.needs_pass:
        if not doc.authenticate(password or ""):
            raise RuntimeError("PDF 已加密，打开密码不正确或未提供")

    removed_annotations = 0
    total_pages = len(doc)
    for p_idx, page in enumerate(doc):
        if page_progress and total_pages > 0:
            page_progress(p_idx + 1, total_pages)
        for annot in list(page.annots() or []):
            page.delete_annot(annot)
            removed_annotations += 1

    clear_header = bool(options.get("clearHeaderText") or options.get("clearHeaderFooterText"))
    clear_footer = bool(options.get("clearFooterText") or options.get("clearHeaderFooterText"))
    removed_header_footer_text = remove_header_footer_text(
        doc,
        clear_header,
        clear_footer,
        options.get("headerRange"),
        options.get("footerRange"),
    )

    if removed_annotations == 0 and removed_header_footer_text == 0:
        doc.close()
        raise RuntimeError("未发现可清理的 PDF 注释或页眉页脚文字")

    doc.save(output_path, garbage=4, deflate=True, clean=True)
    doc.close()
    return removed_annotations, removed_header_footer_text


HARD_WATERMARK_PRESETS = {
    "light": {
        "min_rgb": 190,
        "max_rgb": 248,
        "neutral_tolerance": 22,
    },
    "standard": {
        "min_rgb": 176,
        "max_rgb": 250,
        "neutral_tolerance": 36,
    },
    "strong": {
        "min_rgb": 152,
        "max_rgb": 250,
        "neutral_tolerance": 46,
    },
}

HARD_WATERMARK_DPI_PRESETS = {
    "balanced": 216,
    "high": 300,
}


def is_64bit_python() -> bool:
    return struct.calcsize("P") == 8


def unload_lama_sessions() -> dict:
    _LAMA_SESSION_CACHE.clear()
    gc.collect()
    return {"ok": True}


def get_default_lama_model_path(custom_path: str = None) -> str | None:
    candidates = []
    if custom_path and isinstance(custom_path, str) and custom_path.strip():
        candidates.append(custom_path.strip())

    local_app_data = os.environ.get("LOCALAPPDATA")
    if local_app_data:
        candidates.extend([
            os.path.join(local_app_data, "PDF Guard Remover", "models", "lama_fp32.onnx"),
            os.path.join(local_app_data, "PDF Guard Remover", "models", "big_lama.onnx"),
            os.path.join(local_app_data, "PDF Guard Remover", "models", "lama.onnx"),
        ])
    app_data = os.environ.get("APPDATA")
    if app_data:
        candidates.extend([
            os.path.join(app_data, "pdf-guard-remover", "models", "lama_fp32.onnx"),
            os.path.join(app_data, "pdf-guard-remover", "models", "big_lama.onnx"),
            os.path.join(app_data, "pdf-guard-remover", "models", "lama.onnx"),
        ])

    base_dir = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    candidates.extend([
        os.path.join(base_dir, "models", "lama_fp32.onnx"),
        os.path.join(base_dir, "models", "big_lama.onnx"),
        os.path.join(base_dir, "models", "lama.onnx"),
    ])

    for c in candidates:
        if os.path.isfile(c):
            try:
                if os.path.getsize(c) > 50 * 1024 * 1024:
                    return c
            except OSError:
                pass
    return None


_LAMA_SESSION_CACHE = {}


def get_lama_session(custom_path: str = None):
    if not is_64bit_python():
        raise RuntimeError("硬水印 AI 修复清除仅支持 64 位系统，当前为 32 位运行环境，请改用色阶差或框选色阶模式，或在 64 位电脑上使用")

    model_path = get_default_lama_model_path(custom_path)
    if not model_path:
        return None, None
    if model_path in _LAMA_SESSION_CACHE:
        return _LAMA_SESSION_CACHE[model_path], model_path

    try:
        import onnxruntime as ort
    except ImportError:
        raise RuntimeError("当前版本未内置 AI 深度学习运行组件（32 位系统不支持 AI 修复），请使用 64 位安装包或改用色阶差模式")

    opts = ort.SessionOptions()
    opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
    opts.inter_op_num_threads = 1
    opts.intra_op_num_threads = min(8, max(2, (os.cpu_count() or 4)))
    opts.log_severity_level = 3
    session = ort.InferenceSession(model_path, sess_options=opts, providers=["CPUExecutionProvider"])
    _LAMA_SESSION_CACHE[model_path] = session
    return session, model_path


def same_file_path(first: str, second: str) -> bool:
    if not first or not second:
        return False
    try:
        return os.path.normcase(os.path.abspath(str(first))) == os.path.normcase(os.path.abspath(str(second)))
    except Exception:
        return str(first) == str(second)


def stroke_applies_to_page(
    stroke: dict,
    page_index: int,
    scope: str,
    source_file_path: str = None,
) -> bool:
    if not isinstance(stroke, dict):
        return False
    stroke_file = stroke.get("file")
    if source_file_path and stroke_file and not stroke.get("applyAllFiles"):
        if not same_file_path(str(stroke_file), str(source_file_path)):
            return False
    stroke_page = stroke.get("page", 0)
    if scope == "currentPage" and stroke_page != page_index:
        return False
    return True


def has_active_brush_strokes_for_page(
    cleanup_options: dict,
    page_index: int,
    source_file_path: str = None,
) -> bool:
    strokes = cleanup_options.get("brush_strokes") or []
    scope = cleanup_options.get("brush_scope", "allPages")
    for stroke in strokes:
        if not stroke_applies_to_page(stroke, page_index, scope, source_file_path):
            continue
        if stroke.get("isEraser"):
            continue
        if stroke.get("shape") == "rect" and isinstance(stroke.get("rect"), dict):
            rect = stroke["rect"]
            try:
                x0 = float(rect.get("x0", 0))
                y0 = float(rect.get("y0", 0))
                x1 = float(rect.get("x1", 0))
                y1 = float(rect.get("y1", 0))
                if x1 > x0 and y1 > y0:
                    return True
            except (TypeError, ValueError):
                continue
        elif stroke.get("points"):
            return True
    return False


def render_brush_strokes_to_mask(
    strokes: list,
    width: int,
    height: int,
    page_index: int = 0,
    scope: str = "allPages",
    source_file_path: str = None,
) -> np.ndarray:
    mask = np.zeros((height, width), dtype=np.uint8)
    if not strokes or not isinstance(strokes, list):
        return mask

    try:
        import cv2
    except ImportError:
        return mask

    for stroke in strokes:
        if not stroke_applies_to_page(stroke, page_index, scope, source_file_path):
            continue

        color = 0 if stroke.get("isEraser") else 255

        if stroke.get("shape") == "rect" and isinstance(stroke.get("rect"), dict):
            rect = stroke["rect"]
            try:
                x0 = max(0.0, min(1.0, float(rect.get("x0", 0))))
                y0 = max(0.0, min(1.0, float(rect.get("y0", 0))))
                x1 = max(0.0, min(1.0, float(rect.get("x1", 0))))
                y1 = max(0.0, min(1.0, float(rect.get("y1", 0))))
            except (TypeError, ValueError):
                continue
            if x1 <= x0 or y1 <= y0:
                continue
            rx0 = max(0, min(width - 1, int(round(x0 * width))))
            ry0 = max(0, min(height - 1, int(round(y0 * height))))
            rx1 = max(0, min(width - 1, int(round(x1 * width))))
            ry1 = max(0, min(height - 1, int(round(y1 * height))))
            cv2.rectangle(mask, (rx0, ry0), (rx1, ry1), color, -1)
            continue

        points = stroke.get("points") or []
        if not points:
            continue
        base_size = float(stroke.get("size") or 24)
        radius = max(2, int(base_size * (width / 800.0) / 2))

        pixel_pts = []
        for pt in points:
            px = int(float(pt.get("x", 0)) * width)
            py = int(float(pt.get("y", 0)) * height)
            px = max(0, min(width - 1, px))
            py = max(0, min(height - 1, py))
            pixel_pts.append((px, py))
            cv2.circle(mask, (px, py), radius, color, -1)

        for i in range(len(pixel_pts) - 1):
            cv2.line(mask, pixel_pts[i], pixel_pts[i + 1], color, radius * 2)

    return mask


def apply_dark_text_protection(pixels_rgb: np.ndarray, mask: np.ndarray) -> np.ndarray:
    if not mask.any():
        return mask
    r = pixels_rgb[:, :, 0].astype(np.int16)
    g = pixels_rgb[:, :, 1].astype(np.int16)
    b = pixels_rgb[:, :, 2].astype(np.int16)
    gray = 0.299 * r + 0.587 * g + 0.114 * b
    chroma = np.maximum(np.maximum(r, g), b) - np.minimum(np.minimum(r, g), b)
    dark_text = (gray < 95.0) & (chroma <= 22)
    if not dark_text.any():
        return mask
    try:
        import cv2
        prot_k = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (3, 3))
        protected = cv2.dilate(dark_text.astype(np.uint8), prot_k, iterations=1) > 0
    except Exception:
        protected = dark_text
    return np.where(protected, np.uint8(0), mask)


def generate_auto_watermark_mask(pixels_rgb: np.ndarray, cleanup_options: dict) -> np.ndarray:
    h, w = pixels_rgb.shape[:2]
    flat = pixels_rgb.reshape(-1, 3)

    picked_colors = cleanup_options.get("picked_colors") or []
    picked_tolerance = cleanup_options.get("picked_color_tolerance", 24)

    # 1. Custom Picked Colors (pipette)
    if picked_colors:
        color_values = np.asarray(picked_colors, dtype=np.int16)
        squared_limit = (picked_tolerance * 1.5) ** 2
        packed = (
            (flat[:, 0].astype(np.uint32) << 16)
            | (flat[:, 1].astype(np.uint32) << 8)
            | flat[:, 2].astype(np.uint32)
        )
        unique_packed, inverse = np.unique(packed, return_inverse=True)
        unique_pixels = np.column_stack((
            (unique_packed >> 16) & 255,
            (unique_packed >> 8) & 255,
            (unique_packed & 255),
        )).astype(np.int16)
        difference = unique_pixels[:, None, :] - color_values[None, :, :]
        unique_matches = (
            (np.abs(difference).max(axis=2) <= picked_tolerance)
            & ((difference.astype(np.int32) ** 2).sum(axis=2) <= squared_limit)
        ).any(axis=1)
        matches = unique_matches[inverse]
        mask = np.zeros((h, w), dtype=np.uint8)
        mask.reshape(-1)[matches] = 255
        try:
            import cv2
            kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5))
            mask = cv2.dilate(mask, kernel, iterations=1)
        except Exception:
            pass
        return mask

    # 2. Smart Multi-Spectrum Watermark Detection
    detect_target = cleanup_options.get("ai_auto_target", "all")
    sensitivity = cleanup_options.get("ai_auto_sensitivity", "standard")

    r = pixels_rgb[:, :, 0].astype(int)
    g = pixels_rgb[:, :, 1].astype(int)
    b = pixels_rgb[:, :, 2].astype(int)
    chroma = np.ptp(pixels_rgb, axis=2)
    gray = (0.299 * r + 0.587 * g + 0.114 * b).astype(np.float32)

    # Estimate paper background luminance
    bg_thresh = max(228.0, float(np.percentile(gray, 85)))
    detected_mask = np.zeros((h, w), dtype=bool)

    # A: Colored Watermarks & Stamps (Red, Pink, Burgundy, Blue, Purple, Green, etc.)
    if detect_target in ("all", "color"):
        min_chroma = 16 if sensitivity == "sensitive" else (25 if sensitivity == "light" else 20)
        red_margin = 10 if sensitivity == "sensitive" else (18 if sensitivity == "light" else 14)
        blue_margin = 8 if sensitivity == "sensitive" else (15 if sensitivity == "light" else 11)

        is_red = (r - g >= red_margin) & (r - b >= red_margin) & (gray < bg_thresh - 4) & (r >= 50)
        is_blue = (b - r >= blue_margin) & (b - g >= blue_margin - 3) & (gray < bg_thresh - 4) & (b >= 50)
        is_chromatic = (chroma >= min_chroma) & (gray < bg_thresh - 4) & (np.maximum(np.maximum(r, g), b) >= 55)

        detected_mask |= (is_red | is_blue | is_chromatic)

    # B: Light / Low-Contrast Neutral Watermarks (with black body text protection)
    if detect_target in ("all", "gray"):
        black_thresh = 120 if sensitivity == "sensitive" else (105 if sensitivity == "light" else 112)
        black_text = (gray < black_thresh) & (chroma <= 16)
        try:
            import cv2
            prot_k = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (3, 3))
            protected_text = cv2.dilate(black_text.astype(np.uint8), prot_k, iterations=1) > 0
        except Exception:
            protected_text = black_text

        min_wm_l = 135.0 if sensitivity == "sensitive" else (160.0 if sensitivity == "light" else 145.0)
        max_wm_l = bg_thresh - 7.0

        light_gray_wm = (gray >= min_wm_l) & (gray <= max_wm_l) & (chroma <= 18) & (~protected_text)
        detected_mask |= light_gray_wm

    mask = (detected_mask * 255).astype(np.uint8)
    if mask.any():
        try:
            import cv2
            clean_k = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (3, 3))
            mask = cv2.morphologyEx(mask, cv2.MORPH_OPEN, clean_k)
            dilate_k = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5))
            mask = cv2.dilate(mask, dilate_k, iterations=1)
        except Exception:
            pass

    return mask


def inpaint_image_with_lama(image_rgb: np.ndarray, mask: np.ndarray, session) -> np.ndarray:
    if not mask.any():
        return image_rgb

    import cv2

    img_h, img_w = image_rgb.shape[:2]
    result = image_rgb.copy()
    raw_mask_bin = (mask > 0).astype(np.uint8) * 255

    # Slightly expand the inference mask so anti-aliased watermark edges are fully replaced
    dilate_px = 5 if min(img_w, img_h) >= 1200 else 3
    dilate_k = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (dilate_px, dilate_px))
    dilated_full_mask = cv2.dilate(raw_mask_bin, dilate_k, iterations=1)

    # Cluster nearby strokes/characters into cohesive watermark regions
    close_kw = max(31, int(img_w * 0.03))
    close_kh = max(25, int(img_h * 0.02))
    close_kernel = cv2.getStructuringElement(cv2.MORPH_RECT, (close_kw, close_kh))
    clustered_mask = cv2.morphologyEx((raw_mask_bin > 0).astype(np.uint8), cv2.MORPH_CLOSE, close_kernel)

    num_labels, _labels, stats, _centroids = cv2.connectedComponentsWithStats(clustered_mask, connectivity=8)
    boxes = []
    for i in range(1, num_labels):
        area = stats[i, cv2.CC_STAT_AREA]
        if area < 8:
            continue
        x = int(stats[i, cv2.CC_STAT_LEFT])
        y = int(stats[i, cv2.CC_STAT_TOP])
        w = int(stats[i, cv2.CC_STAT_WIDTH])
        h = int(stats[i, cv2.CC_STAT_HEIGHT])
        boxes.append([x, y, x + w, y + h])

    if not boxes:
        return image_rgb

    inps = session.get_inputs()
    img_inp = [i for i in inps if len(i.shape) >= 2 and i.shape[1] == 3][0]
    mask_inp = [i for i in inps if len(i.shape) >= 2 and i.shape[1] == 1][0]
    img_name = img_inp.name
    mask_name = mask_inp.name
    out_name = session.get_outputs()[0].name

    model_size = 512
    if len(img_inp.shape) >= 4 and isinstance(img_inp.shape[2], int) and img_inp.shape[2] > 0:
        model_size = int(img_inp.shape[2])

    def run_lama_patch(patch_rgb: np.ndarray, patch_mask: np.ndarray) -> np.ndarray:
        ph, pw = patch_rgb.shape[:2]
        if pw == model_size and ph == model_size:
            in_rgb = patch_rgb
            in_m = patch_mask
        else:
            resize_interp = cv2.INTER_AREA if max(pw, ph) > model_size else cv2.INTER_CUBIC
            in_rgb = cv2.resize(patch_rgb, (model_size, model_size), interpolation=resize_interp)
            in_m = cv2.resize(patch_mask, (model_size, model_size), interpolation=cv2.INTER_NEAREST)

        in_mask = (in_m > 128).astype(np.float32)[None, None, ...]
        in_img = (in_rgb.astype(np.float32) / 255.0).transpose(2, 0, 1)[None, ...]

        out = session.run([out_name], {img_name: in_img, mask_name: in_mask})[0]
        out_arr = out[0].transpose(1, 2, 0).astype(np.float32)
        if float(out_arr.max()) <= 1.5 and float(out_arr.min()) >= -0.5:
            out_arr = out_arr * 255.0
        out_img = np.clip(out_arr, 0, 255).astype(np.uint8)
        if pw == model_size and ph == model_size:
            return out_img
        restore_interp = cv2.INTER_CUBIC if max(pw, ph) > model_size else cv2.INTER_AREA
        return cv2.resize(out_img, (pw, ph), interpolation=restore_interp)

    def pad_to_border(arr: np.ndarray, top: int, bottom: int, left: int, right: int, constant: bool = False) -> np.ndarray:
        if top == 0 and bottom == 0 and left == 0 and right == 0:
            return arr
        if constant:
            return cv2.copyMakeBorder(arr, top, bottom, left, right, cv2.BORDER_CONSTANT, value=0)
        h_in, w_in = arr.shape[:2]
        can_reflect = max(left, right) < w_in and max(top, bottom) < h_in
        border_mode = cv2.BORDER_REFLECT_101 if can_reflect else cv2.BORDER_REPLICATE
        return cv2.copyMakeBorder(arr, top, bottom, left, right, border_mode)

    total_mask_pixels = int((raw_mask_bin > 0).sum())
    has_oversized_box = any(max(x1 - x0, y1 - y0) > 768 for x0, y0, x1, y1 in boxes)
    if len(boxes) > 15 or total_mask_pixels > (img_h * img_w * 0.3) or has_oversized_box:
        tile_size = model_size
        stride = max(64, int(tile_size * 0.7))

        y_starts = list(range(0, max(1, img_h - tile_size + 1), stride))
        if not y_starts or y_starts[-1] + tile_size < img_h:
            y_starts.append(max(0, img_h - tile_size))
        x_starts = list(range(0, max(1, img_w - tile_size + 1), stride))
        if not x_starts or x_starts[-1] + tile_size < img_w:
            x_starts.append(max(0, img_w - tile_size))

        acc_img = np.zeros((img_h, img_w, 3), dtype=np.float32)
        acc_weight = np.zeros((img_h, img_w, 1), dtype=np.float32)

        def make_weight_window(wh: int, ww: int) -> np.ndarray:
            wy = (0.5 - 0.45 * np.cos(2.0 * np.pi * (np.arange(wh, dtype=np.float32) + 0.5) / max(1, wh)))
            wx = (0.5 - 0.45 * np.cos(2.0 * np.pi * (np.arange(ww, dtype=np.float32) + 0.5) / max(1, ww)))
            return (wy[:, None] * wx[None, :])[:, :, None]

        full_win = make_weight_window(tile_size, tile_size)

        for y0 in y_starts:
            y1 = min(y0 + tile_size, img_h)
            for x0 in x_starts:
                x1 = min(x0 + tile_size, img_w)
                tile_mask = dilated_full_mask[y0:y1, x0:x1]
                if not tile_mask.any():
                    continue
                th, tw = y1 - y0, x1 - x0
                tile_img = result[y0:y1, x0:x1]
                if tw == tile_size and th == tile_size:
                    restored_tile = run_lama_patch(tile_img, tile_mask)
                    win = full_win
                else:
                    pad_r = tile_size - tw
                    pad_b = tile_size - th
                    p_img = pad_to_border(tile_img, 0, pad_b, 0, pad_r, constant=False)
                    p_mask = pad_to_border(tile_mask, 0, pad_b, 0, pad_r, constant=True)
                    restored_tile = run_lama_patch(p_img, p_mask)[:th, :tw]
                    win = make_weight_window(th, tw)
                acc_img[y0:y1, x0:x1] += restored_tile.astype(np.float32) * win
                acc_weight[y0:y1, x0:x1] += win

        reconstructed = result.astype(np.float32)
        covered = acc_weight[:, :, 0] > 1e-6
        reconstructed[covered] = acc_img[covered] / acc_weight[covered]
        ksize = 5 if min(img_w, img_h) > 20 else 3
        outer_blur = cv2.GaussianBlur(dilated_full_mask.astype(np.float32), (ksize, ksize), 0) / 255.0
        alpha = np.maximum((raw_mask_bin > 0).astype(np.float32), outer_blur)[:, :, None]
        return np.clip(result.astype(np.float32) * (1.0 - alpha) + reconstructed * alpha, 0, 255).astype(np.uint8)

    for x0, y0, x1, y1 in boxes:
        bw = x1 - x0
        bh = y1 - y0
        pad = max(48, int(max(bw, bh) * 0.35))
        side = max(bw + 2 * pad, bh + 2 * pad)
        cx = (x0 + x1) // 2
        cy = (y0 + y1) // 2
        sx0 = cx - side // 2
        sy0 = cy - side // 2
        sx1 = sx0 + side
        sy1 = sy0 + side

        vx0 = max(0, sx0)
        vy0 = max(0, sy0)
        vx1 = min(img_w, sx1)
        vy1 = min(img_h, sy1)
        if vx1 <= vx0 or vy1 <= vy0:
            continue

        valid_raw_mask = raw_mask_bin[vy0:vy1, vx0:vx1]
        valid_infer_mask = dilated_full_mask[vy0:vy1, vx0:vx1]
        if not valid_infer_mask.any():
            continue

        pad_left = vx0 - sx0
        pad_top = vy0 - sy0
        pad_right = sx1 - vx1
        pad_bottom = sy1 - vy1

        patch_img = pad_to_border(result[vy0:vy1, vx0:vx1], pad_top, pad_bottom, pad_left, pad_right, constant=False)
        patch_mask = pad_to_border(valid_infer_mask, pad_top, pad_bottom, pad_left, pad_right, constant=True)
        restored_patch = run_lama_patch(patch_img, patch_mask)
        restored_valid = restored_patch[pad_top:pad_top + (vy1 - vy0), pad_left:pad_left + (vx1 - vx0)]

        ksize = 5 if min(vx1 - vx0, vy1 - vy0) > 20 else 3
        outer_blur = cv2.GaussianBlur(valid_infer_mask.astype(np.float32), (ksize, ksize), 0) / 255.0
        alpha = np.maximum((valid_raw_mask > 0).astype(np.float32), outer_blur)[:, :, None]
        blended = result[vy0:vy1, vx0:vx1].astype(np.float32) * (1.0 - alpha) + restored_valid.astype(np.float32) * alpha
        result[vy0:vy1, vx0:vx1] = np.clip(blended, 0, 255).astype(np.uint8)

    return result


def hard_watermark_options(options: dict):
    preset_name = options.get("hardWatermarkPreset") or "standard"
    preset = HARD_WATERMARK_PRESETS.get(preset_name, HARD_WATERMARK_PRESETS["standard"])
    picked_colors = []
    for value in options.get("hardWatermarkColors") or []:
        if not isinstance(value, dict):
            continue
        try:
            picked_colors.append(tuple(max(0, min(255, int(value[channel]))) for channel in ("r", "g", "b")))
        except (KeyError, TypeError, ValueError):
            continue

    ai_enabled = bool(options.get("hardWatermarkAiEnabled", False))
    bg_fill = str(options.get("hardWatermarkBgFill") or "adaptive").lower()
    if bg_fill not in ("adaptive", "white"):
        bg_fill = "adaptive"
    output_format = str(options.get("hardWatermarkOutputFormat") or "auto").lower()
    if output_format not in ("auto", "jpeg", "png"):
        output_format = "auto"

    return {
        "min_rgb": int(preset["min_rgb"]),
        "max_rgb": int(preset["max_rgb"]),
        "neutral_tolerance": int(preset["neutral_tolerance"]),
        "picked_colors": picked_colors[:64],
        "picked_color_tolerance": max(2, min(80, int(options.get("hardWatermarkColorTolerance") or 24))),
        "dpi": HARD_WATERMARK_DPI_PRESETS.get(
            options.get("hardWatermarkQuality") or "balanced",
            HARD_WATERMARK_DPI_PRESETS["balanced"],
        ),
        "ai_enabled": ai_enabled,
        "ai_mode": options.get("hardWatermarkAiMode", "brush"),
        "ai_auto_target": options.get("hardWatermarkAiAutoTarget", "all"),
        "ai_auto_sensitivity": options.get("hardWatermarkAiAutoSensitivity", "standard"),
        "levels_enabled": bool(options.get("hardWatermarkLevelsEnabled", False if ai_enabled else True)),
        "brush_strokes": options.get("hardWatermarkBrushStrokes") or [],
        "brush_scope": options.get("hardWatermarkBrushScope", "allPages"),
        "lama_model_path": options.get("lamaModelPath"),
        "bg_fill": bg_fill,
        "output_format": output_format,
        "protect_dark_text": bool(options.get("hardWatermarkProtectDarkText", False)),
    }


def parse_page_numbers_spec(spec) -> set[int]:
    """Parses a 1-based page list or range string (e.g. '1, 3-5') into 0-based page indices."""
    pages = set()
    if not spec:
        return pages
    if isinstance(spec, (list, tuple, set)):
        for item in spec:
            try:
                num = int(item)
                if num >= 1:
                    pages.add(num - 1)
            except (TypeError, ValueError):
                continue
        return pages
    if isinstance(spec, str):
        tokens = re.split(r"[,，、;\s]+", spec.strip())
        for token in tokens:
            if not token:
                continue
            range_match = re.match(r"^(\d+)\s*[-~～]\s*(\d+)$", token)
            if range_match:
                start = int(range_match.group(1))
                end = int(range_match.group(2))
                if start > end:
                    start, end = end, start
                for num in range(max(1, start), min(end, 100000) + 1):
                    pages.add(num - 1)
            elif token.isdigit():
                num = int(token)
                if num >= 1:
                    pages.add(num - 1)
    return pages


def resolve_hard_watermark_skip_pages(options: dict, source_file_path: str = None) -> set[int]:
    """Resolves 0-based page indices to skip during hard watermark removal."""
    if not options:
        return set()
    skip_pages = parse_page_numbers_spec(options.get("hardWatermarkSkipPages"))
    by_file = options.get("hardWatermarkSkipPagesByFile")
    if isinstance(by_file, dict) and source_file_path:
        if source_file_path in by_file:
            skip_pages |= parse_page_numbers_spec(by_file.get(source_file_path))
        else:
            norm_target = os.path.normcase(os.path.abspath(source_file_path))
            for key, val in by_file.items():
                if key and os.path.normcase(os.path.abspath(str(key))) == norm_target:
                    skip_pages |= parse_page_numbers_spec(val)
                    break
    return skip_pages


def estimate_paper_background_color(pixels_img: np.ndarray) -> np.ndarray:
    h, w = pixels_img.shape[:2]
    step = max(1, min(h, w) // 256)
    sample = pixels_img[::step, ::step].reshape(-1, 3)
    bright = sample.max(axis=1).astype(np.int16)
    dark = sample.min(axis=1).astype(np.int16)
    chroma = bright - dark
    low_chroma = sample[chroma <= 55]
    if len(low_chroma) < 32:
        return np.array([255, 255, 255], dtype=np.uint8)
    luma = 0.299 * low_chroma[:, 0] + 0.587 * low_chroma[:, 1] + 0.114 * low_chroma[:, 2]
    low_q, high_q = np.percentile(luma, [88, 98])
    bg_candidates = low_chroma[(luma >= low_q) & (luma <= high_q)]
    if len(bg_candidates) < 8:
        bg_candidates = low_chroma[luma >= low_q]
    if len(bg_candidates) == 0:
        return np.array([255, 255, 255], dtype=np.uint8)
    median_rgb = np.median(bg_candidates, axis=0).round().astype(np.uint8)
    if int(median_rgb.min()) >= 248 or int(median_rgb.max()) < 200:
        return np.array([255, 255, 255], dtype=np.uint8)
    return median_rgb


def match_picked_colors_mask(
    pixels_img: np.ndarray,
    picked_colors: list,
    picked_tolerance: int,
    bg_color: np.ndarray = None,
) -> np.ndarray:
    """Returns a boolean (H, W) mask matching any of the sampled watermark colors and anti-aliased fringes."""
    height, width = pixels_img.shape[:2]
    flat_pixels = pixels_img.reshape(-1, 3)
    packed = (
        (flat_pixels[:, 0].astype(np.uint32) << 16)
        | (flat_pixels[:, 1].astype(np.uint32) << 8)
        | flat_pixels[:, 2].astype(np.uint32)
    )
    unique_packed, inverse = np.unique(packed, return_inverse=True)
    unique_pixels = np.column_stack((
        (unique_packed >> 16) & 255,
        (unique_packed >> 8) & 255,
        unique_packed & 255,
    )).astype(np.int16)
    color_values = np.asarray(picked_colors, dtype=np.int16)
    squared_limit = (picked_tolerance * 1.5) ** 2
    difference = unique_pixels[:, None, :] - color_values[None, :, :]
    unique_matches = (
        (np.abs(difference).max(axis=2) <= picked_tolerance)
        & ((difference.astype(np.int32) ** 2).sum(axis=2) <= squared_limit)
    ).any(axis=1)
    core_mask = unique_matches[inverse].reshape((height, width))

    if not core_mask.any():
        return core_mask

    try:
        import cv2
        halo_kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (3, 3))
        dilated = cv2.dilate(core_mask.astype(np.uint8), halo_kernel, iterations=1) > 0
        halo_ring = dilated & (~core_mask)
        if halo_ring.any():
            ring_pixels = pixels_img[halo_ring]
            ring_gray = 0.299 * ring_pixels[:, 0] + 0.587 * ring_pixels[:, 1] + 0.114 * ring_pixels[:, 2]
            non_bg_non_dark = (ring_gray > 105.0) & (ring_pixels.min(axis=1) < 252)

            relaxed_tol = min(90, int(picked_tolerance * 1.45))
            relaxed_sq = (relaxed_tol * 1.5) ** 2
            ring_diff = ring_pixels[:, None, :].astype(np.int16) - color_values[None, :, :]
            relaxed_match = (
                (np.abs(ring_diff).max(axis=2) <= relaxed_tol)
                & ((ring_diff.astype(np.int32) ** 2).sum(axis=2) <= relaxed_sq)
            ).any(axis=1)

            bg_vec = (bg_color if bg_color is not None else np.array([255, 255, 255], dtype=np.uint8)).astype(np.float32)
            c_float = color_values.astype(np.float32)
            v = bg_vec[None, :] - c_float
            v_norm2 = np.sum(v * v, axis=1)
            p_minus_c = ring_pixels[:, None, :].astype(np.float32) - c_float[None, :, :]
            t = np.sum(p_minus_c * v[None, :, :], axis=2) / np.maximum(v_norm2[None, :], 1.0)
            proj = c_float[None, :, :] + np.clip(t, 0.0, 1.0)[:, :, None] * v[None, :, :]
            dist = np.linalg.norm(ring_pixels[:, None, :].astype(np.float32) - proj, axis=2)
            seg_limit = max(16.0, picked_tolerance * 0.8)
            seg_match = ((t >= 0.05) & (t <= 0.95) & (dist <= seg_limit) & (v_norm2[None, :] > 400.0)).any(axis=1)

            halo_hits = non_bg_non_dark & (relaxed_match | seg_match)
            if halo_hits.any():
                core_mask = core_mask.copy()
                ring_y, ring_x = np.where(halo_ring)
                core_mask[ring_y[halo_hits], ring_x[halo_hits]] = True
    except Exception:
        pass

    return core_mask


def match_neutral_watermark_mask(pixels_img: np.ndarray, min_rgb: int, max_rgb: int, neutral_tolerance: int) -> np.ndarray:
    """Returns a boolean (H, W) mask matching light neutral gray watermark pixels."""
    brightest = pixels_img.max(axis=2)
    darkest = pixels_img.min(axis=2)
    chroma = brightest - darkest
    return (
        (darkest >= min_rgb)
        & (brightest <= max_rgb)
        & (chroma <= neutral_tolerance)
    )


def clean_hard_watermark_pixels(
    pixmap,
    cleanup_options: dict,
    page_index: int = 0,
    stats_out: dict = None,
    source_file_path: str = None,
) -> tuple[object, int]:
    width = pixmap.width
    height = pixmap.height
    pixels_img = np.frombuffer(pixmap.samples, dtype=np.uint8).reshape((height, width, 3)).copy()

    ai_enabled = bool(cleanup_options.get("ai_enabled"))
    levels_enabled = bool(cleanup_options.get("levels_enabled", False if ai_enabled else True))
    ai_mode = cleanup_options.get("ai_mode", "brush")
    protect_dark_text = bool(cleanup_options.get("protect_dark_text", False))
    bg_fill = cleanup_options.get("bg_fill", "adaptive")

    total_removed = 0

    if ai_enabled:
        session, _model_path = get_lama_session(cleanup_options.get("lama_model_path"))
        if session is None:
            raise RuntimeError("未检测到有效的 LaMa AI 模型文件，请先下载模型或在高级设置中指定本地模型文件")

        target_mask = np.zeros((height, width), dtype=np.uint8)

        if ai_mode in ("auto", "both"):
            auto_mask = generate_auto_watermark_mask(pixels_img, cleanup_options)
            if auto_mask.any():
                target_mask = np.bitwise_or(target_mask, auto_mask)

        if ai_mode in ("brush", "both"):
            brush_mask = render_brush_strokes_to_mask(
                cleanup_options.get("brush_strokes") or [],
                width,
                height,
                page_index,
                cleanup_options.get("brush_scope", "allPages"),
                source_file_path=source_file_path,
            )
            if brush_mask.any():
                target_mask = np.bitwise_or(target_mask, brush_mask)

        if protect_dark_text and target_mask.any():
            target_mask = apply_dark_text_protection(pixels_img, target_mask)

        if target_mask.any():
            pixels_img = inpaint_image_with_lama(pixels_img, target_mask, session)
            ai_removed = int((target_mask > 0).sum())
            total_removed += ai_removed
            if stats_out is not None:
                stats_out["aiRemovedPixels"] = ai_removed

    if levels_enabled:
        min_rgb = cleanup_options["min_rgb"]
        max_rgb = cleanup_options["max_rgb"]
        neutral_tolerance = cleanup_options["neutral_tolerance"]
        picked_colors = cleanup_options["picked_colors"]
        picked_tolerance = cleanup_options["picked_color_tolerance"]

        bg_color = (
            estimate_paper_background_color(pixels_img)
            if bg_fill == "adaptive"
            else np.array([255, 255, 255], dtype=np.uint8)
        )

        if picked_colors:
            matches = match_picked_colors_mask(pixels_img, picked_colors, picked_tolerance, bg_color=bg_color)
        else:
            matches = match_neutral_watermark_mask(pixels_img, min_rgb, max_rgb, neutral_tolerance)

        if protect_dark_text and matches.any():
            matches = apply_dark_text_protection(pixels_img, (matches.astype(np.uint8) * 255)) > 0

        if matches.any():
            pixels_img[matches] = bg_color
            levels_removed = int(matches.sum())
            total_removed += levels_removed
            if stats_out is not None:
                stats_out["levelsRemovedPixels"] = levels_removed

    cleaned = fitz.Pixmap(fitz.csRGB, width, height, pixels_img.tobytes(), False)
    return cleaned, total_removed


PDF_PREVIEW_BASE_SCALE = 2.0
PDF_PREVIEW_DISPLAY_SCALE = 1.25
PDF_PREVIEW_DISPLAY_MAX_PIXELS = 3_000_000
PDF_PREVIEW_DISPLAY_JPEG_QUALITY = 82
PDF_PREVIEW_MAX_REGION_SCALE = 60.0
PDF_PREVIEW_MAX_REGION_PIXELS = 12_000_000
HARD_WATERMARK_MAX_ANALYZED_COLORS = 16
HARD_WATERMARK_WHITE_BACKGROUND_MIN = 252
HARD_WATERMARK_NATIVE_IMAGE_MIN_COVERAGE = 0.9
HARD_WATERMARK_NATIVE_SCALE_TOLERANCE = 0.08


def open_pdf_preview_page(input_path: str, password: str, page_number: int):
    if not os.path.isfile(input_path):
        raise RuntimeError("文件不存在")
    document = fitz.open(input_path)
    if document.needs_pass and not document.authenticate(password or ""):
        document.close()
        raise RuntimeError("PDF 已加密，打开密码不正确或未提供")
    if document.page_count == 0:
        document.close()
        raise RuntimeError("PDF 没有可预览页面")
    selected_page = max(0, min(int(page_number or 0), document.page_count - 1))
    return document, document[selected_page], selected_page


def check_pdf_password(input_path: str, password: str):
    if not os.path.isfile(input_path):
        raise RuntimeError("文件不存在")
    document = fitz.open(input_path)
    try:
        requires_password = bool(document.needs_pass)
        authenticated = not requires_password or bool(document.authenticate(password or ""))
        return {
            "ok": True,
            "requiresPassword": requires_password,
            "authenticated": authenticated,
        }
    finally:
        document.close()


# ---------------------------------------------------------------------------
# 找回 PDF 打开密码
#
# 完全复用已打包的 pypdf / cryptography：pypdf 的 Encryption 校验器内部已实现
# RC4 40/128、AES-128、AES-256（R2~R6）的口令校验，底层哈希与 AES 走标准库
# hashlib 和 cryptography 的 OpenSSL 后端。这里只解析一次 PDF，之后每个候选
# 口令仅跑一次密钥校验，不重复解析文档、不解密页面内容，也不引入新依赖。
# ---------------------------------------------------------------------------

RECOVERY_CHARSETS = {
    "digits": "0123456789",
    "lower": "abcdefghijklmnopqrstuvwxyz",
    "upper": "ABCDEFGHIJKLMNOPQRSTUVWXYZ",
    "letters": "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ",
    "alnum": "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ",
}

# 内置常用字典全部按规则在运行时生成：不落地字典文件、不增加安装包体积，
# 也不包含任何第三方泄露的明文密码库（仅为常识性的弱口令/日期模式）。
# 前端 BUILTIN_DICTIONARY_OPTIONS 的 value 必须与这里的 key 保持一致。
COMMON_WEAK_PASSWORDS = """
000000
00000000
111111
11111111
111222
112233
121212
123123
123321
123456
1234567
12345678
123456789
1234567890
12341234
1234qwer
123qwe
131452
1314520
147258
159357
1q2w3e
1q2w3e4r
1qaz2wsx
201314
222222
258369
333333
444444
5201314
520520
555555
654321
666666
666888
777777
789456
888888
88888888
999999
987654
987654321
a123456
a1234567
a12345678
abc123
abc123456
abc@123
abcd1234
admin
admin123
asdf1234
asdfgh
asdasd
password
password1
password123
passwd
qazwsx
qwe123
qwer1234
qwerty
qwertyuiop
root
test123
test1234
welcome
welcome1
iloveyou
letmein
monkey
dragon
sunshine
princess
football
baseball
trustno1
superman
batman
123abc
Aa123456
Aa123456789
aA123456
P@ssw0rd
woaini
woaini1314
nihao123
111111a
000000a
123456a
123456aa
888666
666999
100000
200000
300000
900000
010101
101010
100861
112358
123654
456123
456789
567890
789012
987321
963852
852963
741852
159753
"""


def _builtin_common_weak():
    seen = set()
    for line in COMMON_WEAK_PASSWORDS.splitlines():
        candidate = line.strip()
        if candidate and candidate not in seen:
            seen.add(candidate)
            yield candidate


def _builtin_digits6():
    for value in range(1_000_000):
        yield f"{value:06d}"


def _builtin_birthdays():
    for year in range(1950, 2011):
        leap = (year % 4 == 0 and year % 100 != 0) or year % 400 == 0
        month_days = (31, 29 if leap else 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31)
        for month, days in enumerate(month_days, 1):
            for day in range(1, days + 1):
                yield f"{year:04d}{month:02d}{day:02d}"
                yield f"{year % 100:02d}{month:02d}{day:02d}"


def _builtin_birthday_size() -> int:
    total = 0
    for year in range(1950, 2011):
        leap = (year % 4 == 0 and year % 100 != 0) or year % 400 == 0
        month_days = (31, 29 if leap else 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31)
        total += sum(month_days) * 2
    return total


BUILTIN_DICTIONARY_SPECS = {
    "common-weak": {
        "label": "常见弱口令",
        "size": len({line.strip() for line in COMMON_WEAK_PASSWORDS.splitlines() if line.strip()}),
        "generate": _builtin_common_weak,
    },
    "digits6": {"label": "6 位纯数字", "size": 1_000_000, "generate": _builtin_digits6},
    "birthday": {"label": "常见生日日期", "size": _builtin_birthday_size(), "generate": _builtin_birthdays},
}


def builtin_dictionary_size(key: str) -> int:
    """返回内置字典的候选条数，用于进度条预计总数。"""
    spec = BUILTIN_DICTIONARY_SPECS.get(key or "")
    return spec["size"] if spec else 0


# 子进程内按文件路径缓存校验器，避免每批候选都重新打开 PDF。
_RECOVERY_ENCRYPTION_CACHE: dict = {}


def _recovery_int(value, default: int, low: int, high: int) -> int:
    try:
        return max(low, min(high, int(value)))
    except (TypeError, ValueError):
        return default


def recommended_recovery_workers() -> int:
    """密码校验默认并行数：逻辑核心数减 1，留 1 核给系统与界面，最少 1 核。"""
    return max(1, (os.cpu_count() or 1) - 1)


def recovery_encryption(file_path: str):
    """构造（或复用）PDF 加密校验器；未加密文档返回 None。"""
    cached = _RECOVERY_ENCRYPTION_CACHE.get(file_path)
    if cached is not None:
        return cached
    reader = PdfReader(file_path)
    if not reader.is_encrypted:
        return None
    encryption = getattr(reader, "_encryption", None)
    if encryption is None:
        from pypdf._encryption import Encryption

        entry = reader.trailer["/Encrypt"].get_object()
        first_id_entry = b""
        try:
            first_id_entry = reader.trailer["/ID"][0].original_bytes
        except Exception:
            pass
        encryption = Encryption.read(entry, first_id_entry)
    _RECOVERY_ENCRYPTION_CACHE[file_path] = encryption
    return encryption


def describe_pdf_encryption(file_path: str) -> dict:
    encryption = recovery_encryption(file_path)
    if encryption is None:
        return {"encrypted": False, "V": 0, "R": 0, "algorithm": "未加密"}
    version = int(getattr(encryption, "V", 0) or 0)
    revision = int(getattr(encryption, "R", 0) or 0)
    if revision >= 5:
        algorithm = "AES-256 (R5/R6)"
    elif version >= 4:
        algorithm = "AES-128 / RC4-128 (R4)"
    else:
        algorithm = "RC4 40/128 位 (R2/R3)"
    return {"encrypted": True, "V": version, "R": revision, "algorithm": algorithm}


def _recovery_brute_config(options: dict) -> dict:
    charset_key = str(options.get("recoverCharset") or "digits")
    if charset_key == "custom":
        charset = str(options.get("recoverCustomCharset") or "")
    else:
        charset = RECOVERY_CHARSETS.get(charset_key, RECOVERY_CHARSETS["digits"])
    charset = "".join(dict.fromkeys(charset))
    low = _recovery_int(options.get("recoverMinLength"), 1, 1, 12)
    high = _recovery_int(options.get("recoverMaxLength"), low, 1, 12)
    if high < low:
        high = low
    return {
        "charset": charset,
        "minLength": low,
        "maxLength": high,
        "prefix": str(options.get("recoverPrefix") or ""),
        "suffix": str(options.get("recoverSuffix") or ""),
    }


def _recovery_verify_batch(task):
    """子进程入口：校验一批候选口令，命中时返回 (口令, 类型)。"""
    from pypdf._encryption import PasswordType

    file_path, batch = task
    encryption = recovery_encryption(file_path)
    if encryption is None:
        return None
    for candidate in batch:
        try:
            result = encryption.verify(candidate)
        except Exception:
            continue
        if result != PasswordType.NOT_DECRYPTED:
            kind = "owner" if result == PasswordType.OWNER_PASSWORD else "user"
            return (candidate, kind)
    return None


def recovery_candidates(options: dict):
    """按「手动候选 → 内置字典 → 外部字典 → 穷举」顺序产出候选口令。"""
    seen = set()
    for line in str(options.get("recoverManualCandidates") or "").splitlines():
        candidate = line.rstrip("\r\n")
        if candidate and candidate not in seen:
            seen.add(candidate)
            yield candidate

    builtin_key = str(options.get("recoverBuiltinDictionary") or "")
    builtin_spec = BUILTIN_DICTIONARY_SPECS.get(builtin_key)
    if builtin_spec:
        # 内置字典自身无重复，跳过 seen 以免百万级候选占用大量内存。
        for candidate in builtin_spec["generate"]():
            if candidate:
                yield candidate

    dictionary_path = str(options.get("recoverDictionaryPath") or "")
    if dictionary_path and os.path.isfile(dictionary_path):
        with open(dictionary_path, "r", encoding="utf-8", errors="ignore") as handle:
            for line in handle:
                candidate = line.rstrip("\r\n")
                if candidate and candidate not in seen:
                    seen.add(candidate)
                    yield candidate

    if not options.get("recoverBruteEnabled"):
        return
    config = _recovery_brute_config(options)
    charset = config["charset"]
    if not charset:
        return
    for length in range(config["minLength"], config["maxLength"] + 1):
        for combo in itertools.product(charset, repeat=length):
            # 穷举结果本身不重复，不写入 seen 以免大字典占用内存。
            yield config["prefix"] + "".join(combo) + config["suffix"]


def _recovery_dictionary_lines(path: str) -> int:
    if not path or not os.path.isfile(path):
        return 0
    try:
        with open(path, "rb") as handle:
            return sum(1 for line in handle if line.strip())
    except Exception:
        return 0


def _recovery_batches(candidates, batch_size: int):
    batch = []
    for candidate in candidates:
        batch.append(candidate)
        if len(batch) >= batch_size:
            yield batch
            batch = []
    if batch:
        yield batch


def estimate_recovery_candidates(options: dict, max_candidates: int) -> int:
    manual_count = len([
        line for line in str(options.get("recoverManualCandidates") or "").splitlines() if line
    ])
    dictionary_count = _recovery_dictionary_lines(str(options.get("recoverDictionaryPath") or ""))
    builtin_count = builtin_dictionary_size(str(options.get("recoverBuiltinDictionary") or ""))
    brute_count = 0
    if options.get("recoverBruteEnabled"):
        config = _recovery_brute_config(options)
        size = len(config["charset"])
        if size:
            brute_count = sum(
                size ** length
                for length in range(config["minLength"], config["maxLength"] + 1)
            )
    return max(1, min(max_candidates, manual_count + builtin_count + dictionary_count + brute_count))


def recover_pdf_password(file_path: str, options: dict, progress_callback=None) -> dict:
    """在用户自备候选口令范围内找回 PDF 打开密码。"""
    options = options or {}
    started = time.perf_counter()
    if not os.path.isfile(file_path):
        raise RuntimeError("文件不存在")

    encryption_info = describe_pdf_encryption(file_path)
    if not encryption_info["encrypted"]:
        return {
            "ok": True,
            "found": True,
            "password": "",
            "passwordType": "none",
            "reason": "not-encrypted",
            "tried": 0,
            "elapsed": 0.0,
            "speed": 0.0,
            "encryption": encryption_info,
        }

    max_candidates = _recovery_int(options.get("recoverMaxCandidates"), 2_000_000, 1, 20_000_000)
    time_limit = _recovery_int(options.get("recoverTimeLimitSeconds"), 900, 1, 86400)
    cpu_count = max(1, os.cpu_count() or 1)
    workers = _recovery_int(
        options.get("recoverWorkers"), recommended_recovery_workers(), 1, cpu_count
    )
    batch_size = 200 if workers > 1 else 100
    estimated = estimate_recovery_candidates(options, max_candidates)

    tried = 0
    found = None
    reason = "exhausted"
    batches = _recovery_batches(recovery_candidates(options), batch_size)

    def emit(current: str = "") -> None:
        if not progress_callback:
            return
        elapsed = time.perf_counter() - started
        progress_callback({
            "file": file_path,
            "status": "processing",
            "index": 0,
            "total": 1,
            "recover": {
                "tried": tried,
                "total": estimated,
                "speed": round(tried / elapsed, 1) if elapsed > 0 else 0.0,
                "elapsed": round(elapsed, 1),
                "current": current,
                "workers": workers,
            },
        })

    def run_serial() -> None:
        nonlocal tried, found, reason
        from pypdf._encryption import PasswordType

        encryption = recovery_encryption(file_path)
        emit("")
        for batch in batches:
            for candidate in batch:
                if tried >= max_candidates:
                    reason = "limit"
                    return
                tried += 1
                try:
                    result = encryption.verify(candidate)
                except Exception:
                    continue
                if result != PasswordType.NOT_DECRYPTED:
                    found = (
                        candidate,
                        "owner" if result == PasswordType.OWNER_PASSWORD else "user",
                    )
                    return
            emit(batch[-1] if batch else "")
            if time.perf_counter() - started >= time_limit:
                reason = "timeout"
                return

    def run_parallel() -> None:
        nonlocal tried, found, reason
        pool = ProcessPoolExecutor(max_workers=workers)
        stop_early = False
        try:
            pending = {}
            exhausted = False
            while True:
                while not exhausted and len(pending) < workers * 2:
                    try:
                        batch = next(batches)
                    except StopIteration:
                        exhausted = True
                        break
                    if tried + sum(pending.values()) + len(batch) > max_candidates:
                        exhausted = True
                        reason = "limit"
                        break
                    future = pool.submit(_recovery_verify_batch, (file_path, batch))
                    pending[future] = len(batch)
                if not pending:
                    break
                done, _ = wait(pending, return_when=FIRST_COMPLETED)
                hit = None
                for future in done:
                    tried += pending.pop(future)
                    try:
                        candidate_hit = future.result()
                    except Exception:
                        candidate_hit = None
                    if candidate_hit and not hit:
                        hit = candidate_hit
                if hit:
                    found = hit
                    stop_early = True
                    break
                emit("")
                if time.perf_counter() - started >= time_limit:
                    reason = "timeout"
                    stop_early = True
                    break
        finally:
            pool.shutdown(wait=not stop_early, cancel_futures=stop_early)

    if workers > 1:
        try:
            run_parallel()
        except Exception:
            # 某些打包/受限环境下多进程不可用，退回单进程保证功能始终可用。
            tried = 0
            found = None
            reason = "exhausted"
            batches = _recovery_batches(recovery_candidates(options), batch_size)
            run_serial()
    else:
        run_serial()

    elapsed = round(time.perf_counter() - started, 2)
    emit("")
    return {
        "ok": True,
        "found": bool(found),
        "password": found[0] if found else "",
        "passwordType": found[1] if found else "",
        "reason": "found" if found else reason,
        "tried": tried,
        "elapsed": elapsed,
        "speed": round(tried / elapsed, 1) if elapsed > 0 else 0.0,
        "encryption": encryption_info,
    }


def source_password_for_file(options: dict, file_path: str) -> str:
    passwords = options.get("sourcePasswords") or {}
    if isinstance(passwords, dict) and passwords.get(file_path):
        return str(passwords[file_path])
    return str(options.get("sourcePassword") or "")


def source_file_requires_password(file_path: str, password: str) -> tuple[bool, bool]:
    document = fitz.open(file_path)
    try:
        if not document.needs_pass:
            return False, True
        return True, bool(password and document.authenticate(password))
    finally:
        document.close()


def resolve_source_password(file_path: str, password: str, input_callback=None) -> tuple[str, bool]:
    current_password = password or ""
    password_error = ""
    while True:
        requires_password, authenticated = source_file_requires_password(file_path, current_password)
        if not requires_password or authenticated:
            return current_password, False
        if input_callback is None:
            raise RuntimeError("PDF 需要打开密码")
        response = input_callback({"file": file_path, "error": password_error}) or {}
        if response.get("action") == "skip":
            return "", True
        current_password = str(response.get("password") or "")
        password_error = "打开密码不正确，请重新输入" if current_password else "请输入 PDF 打开密码"


def render_pdf_preview(input_path: str, password: str, page_number: int):
    document, page, selected_page = open_pdf_preview_page(input_path, password, page_number)
    try:
        page_pixels = page.rect.width * page.rect.height * PDF_PREVIEW_DISPLAY_SCALE ** 2
        render_scale = PDF_PREVIEW_DISPLAY_SCALE
        if page_pixels > PDF_PREVIEW_DISPLAY_MAX_PIXELS:
            render_scale *= (PDF_PREVIEW_DISPLAY_MAX_PIXELS / page_pixels) ** 0.5
        pixmap = page.get_pixmap(
            matrix=fitz.Matrix(render_scale, render_scale),
            alpha=False,
            colorspace=fitz.csRGB,
        )
        preview_image = pixmap.tobytes("jpeg", jpg_quality=PDF_PREVIEW_DISPLAY_JPEG_QUALITY)
        return {
            "ok": True,
            "page": selected_page,
            "pageCount": document.page_count,
            "width": pixmap.width,
            "height": pixmap.height,
            "renderScale": render_scale,
            "dataUrl": "data:image/jpeg;base64," + base64.b64encode(preview_image).decode("ascii"),
        }
    finally:
        document.close()


def render_pdf_preview_region(input_path: str, password: str, page_number: int, options: dict):
    document, page, selected_page = open_pdf_preview_page(input_path, password, page_number)
    try:
        clip_value = options.get("clip") or {}
        try:
            x0 = max(0.0, min(1.0, float(clip_value.get("x0", 0))))
            y0 = max(0.0, min(1.0, float(clip_value.get("y0", 0))))
            x1 = max(0.0, min(1.0, float(clip_value.get("x1", 1))))
            y1 = max(0.0, min(1.0, float(clip_value.get("y1", 1))))
            requested_scale = max(
                PDF_PREVIEW_BASE_SCALE,
                min(PDF_PREVIEW_MAX_REGION_SCALE, float(options.get("scale") or PDF_PREVIEW_BASE_SCALE)),
            )
        except (TypeError, ValueError):
            raise RuntimeError("高清预览区域参数无效") from None
        if x1 - x0 < 0.0001 or y1 - y0 < 0.0001:
            raise RuntimeError("高清预览区域过小")

        page_rect = page.rect
        clip_rect = fitz.Rect(
            page_rect.x0 + x0 * page_rect.width,
            page_rect.y0 + y0 * page_rect.height,
            page_rect.x0 + x1 * page_rect.width,
            page_rect.y0 + y1 * page_rect.height,
        )
        estimated_pixels = clip_rect.width * clip_rect.height * requested_scale * requested_scale
        render_scale = requested_scale
        if estimated_pixels > PDF_PREVIEW_MAX_REGION_PIXELS:
            render_scale *= (PDF_PREVIEW_MAX_REGION_PIXELS / estimated_pixels) ** 0.5

        pixmap = page.get_pixmap(
            matrix=fitz.Matrix(render_scale, render_scale),
            clip=clip_rect,
            alpha=False,
            colorspace=fitz.csRGB,
        )
        png = pixmap.tobytes("png")
        return {
            "ok": True,
            "page": selected_page,
            "width": pixmap.width,
            "height": pixmap.height,
            "renderScale": render_scale,
            "clip": {"x0": x0, "y0": y0, "x1": x1, "y1": y1},
            "dataUrl": "data:image/png;base64," + base64.b64encode(png).decode("ascii"),
        }
    finally:
        document.close()


def analyzed_color_matches(color: tuple[int, int, int], sample: tuple[int, int, int], tolerance: int) -> bool:
    red, green, blue = color
    sample_red, sample_green, sample_blue = sample
    return (
        max(abs(red - sample_red), abs(green - sample_green), abs(blue - sample_blue)) <= tolerance
        and (
            (red - sample_red) ** 2
            + (green - sample_green) ** 2
            + (blue - sample_blue) ** 2
        ) <= (tolerance * 1.5) ** 2
    )


def analyze_watermark_colors(input_path: str, password: str, page_number: int, options: dict):
    document, page, selected_page = open_pdf_preview_page(input_path, password, page_number)
    try:
        clip_value = options.get("clip") or {}
        try:
            x0 = max(0.0, min(1.0, float(clip_value.get("x0", 0))))
            y0 = max(0.0, min(1.0, float(clip_value.get("y0", 0))))
            x1 = max(0.0, min(1.0, float(clip_value.get("x1", 1))))
            y1 = max(0.0, min(1.0, float(clip_value.get("y1", 1))))
            tolerance = max(2, min(80, int(options.get("tolerance") or 24)))
        except (TypeError, ValueError):
            raise RuntimeError("水印区域参数无效") from None
        if x1 - x0 < 0.0001 or y1 - y0 < 0.0001:
            raise RuntimeError("框选的水印区域过小")

        page_rect = page.rect
        clip_rect = fitz.Rect(
            page_rect.x0 + x0 * page_rect.width,
            page_rect.y0 + y0 * page_rect.height,
            page_rect.x0 + x1 * page_rect.width,
            page_rect.y0 + y1 * page_rect.height,
        )
        native_matrix = native_scan_page_matrix(page)
        fallback_dpi = HARD_WATERMARK_DPI_PRESETS.get(
            options.get("hardWatermarkQuality") or "balanced",
            HARD_WATERMARK_DPI_PRESETS["balanced"],
        )
        render_matrix = native_matrix or fitz.Matrix(fallback_dpi / 72, fallback_dpi / 72)
        pixmap = page.get_pixmap(
            matrix=render_matrix,
            clip=clip_rect,
            alpha=False,
            colorspace=fitz.csRGB,
        )
        pixels = np.frombuffer(pixmap.samples, dtype=np.uint8).reshape(-1, 3)
        pixels = pixels[pixels.min(axis=1) < HARD_WATERMARK_WHITE_BACKGROUND_MIN]
        if bool(options.get("excludeDarkText", False)) and pixels.shape[0] > 0:
            dark_mask = (pixels.max(axis=1) < 105) & (np.ptp(pixels, axis=1) <= 24)
            filtered = pixels[~dark_mask]
            if filtered.shape[0] > 0:
                pixels = filtered
        analyzed_pixels = int(pixels.shape[0])
        if analyzed_pixels == 0:
            raise RuntimeError("框选区域内未发现非白色水印像素")

        packed = (
            (pixels[:, 0].astype(np.uint32) << 16)
            | (pixels[:, 1].astype(np.uint32) << 8)
            | pixels[:, 2].astype(np.uint32)
        )
        unique_packed, color_counts = np.unique(packed, return_counts=True)
        unique_arr = np.column_stack((
            (unique_packed >> 16) & 255,
            (unique_packed >> 8) & 255,
            unique_packed & 255,
        )).astype(np.int16)
        counts_arr = color_counts.astype(np.int64)
        alive = np.ones(len(unique_arr), dtype=bool)
        squared_limit = (tolerance * 1.5) ** 2

        palette = []
        covered_pixels = 0
        while alive.any() and len(palette) < HARD_WATERMARK_MAX_ANALYZED_COLORS:
            alive_indices = np.flatnonzero(alive)
            best_pos = int(alive_indices[int(np.argmax(counts_arr[alive_indices]))])
            sample = unique_arr[best_pos]
            palette.append((int(sample[0]), int(sample[1]), int(sample[2])))

            alive_colors = unique_arr[alive_indices]
            diff = alive_colors - sample[None, :]
            matches = (
                (np.abs(diff).max(axis=1) <= tolerance)
                & ((diff.astype(np.int32) ** 2).sum(axis=1) <= squared_limit)
            )
            matched_indices = alive_indices[matches]
            covered_pixels += int(counts_arr[matched_indices].sum())
            alive[matched_indices] = False

        colors = [
            {
                "r": red,
                "g": green,
                "b": blue,
                "hex": f"#{red:02x}{green:02x}{blue:02x}",
                "isDark": bool(max(red, green, blue) < 95 and (max(red, green, blue) - min(red, green, blue)) <= 24),
            }
            for red, green, blue in palette
        ]
        return {
            "ok": True,
            "page": selected_page,
            "clip": {"x0": x0, "y0": y0, "x1": x1, "y1": y1},
            "colors": colors,
            "analyzedPixels": analyzed_pixels,
            "coveredPixels": covered_pixels,
            "coverage": covered_pixels / analyzed_pixels,
            "truncated": bool(alive.any()),
            "nativeResolution": native_matrix is not None,
            "analysisDpi": ((render_matrix.a + render_matrix.d) / 2) * 72,
            "analysisWidth": pixmap.width,
            "analysisHeight": pixmap.height,
        }
    finally:
        document.close()


def analyze_soft_watermark_targets(input_path: str, password: str, page_number: int, options: dict = None) -> dict:
    if not os.path.isfile(input_path):
        raise RuntimeError("文件不存在")
    reader = open_reader(input_path, password)
    page_count = len(reader.pages)
    if page_count == 0:
        raise RuntimeError("PDF 没有可分析页面")
    selected_page_idx = max(0, min(int(page_number or 0), page_count - 1))
    page = reader.pages[selected_page_idx]

    doc = fitz.open(input_path)
    try:
        if doc.needs_pass and not doc.authenticate(password or ""):
            raise RuntimeError("PDF 已加密，打开密码不正确或未提供")
        fitz_page = doc[selected_page_idx]

        layer_names = collect_soft_watermark_properties(reader, [])
        footer_image_xrefs = collect_repeated_footer_image_xrefs(input_path, password)
        names_by_xref = page_xobject_names_by_xref(page)
        footer_image_names = {names_by_xref[xref] for xref in footer_image_xrefs.get(selected_page_idx, set()) if xref in names_by_xref}

        contents = page.get_contents()
        tiled_text_count = 0
        large_rotated_count = 0
        artifact_count = 0
        layer_count = 0

        if contents is not None:
            content = ContentStream(contents, page.pdf)
            low_alpha_states = low_alpha_graphics_states(page)
            tiled_blocks = collect_tiled_rotated_text_blocks(content, low_alpha_states)
            if tiled_blocks:
                for s, e in tiled_blocks:
                    for opnd, op in content.operations[s : e + 1]:
                        if operator_name(op) in {"Tj", "TJ"}:
                            tiled_text_count += 1

            large_blocks = collect_repeated_transparent_text_blocks(content, low_alpha_states)
            large_rotated_count = len(large_blocks)

            layer_blocks = collect_layer_blocks(content, layer_names)
            layer_count = len(layer_blocks)

            art_blocks = collect_watermark_artifact_blocks(content)
            artifact_count = len(art_blocks)

            form_blocks, _form_names = collect_transparent_form_xobject_blocks(content, page)
            form_watermark_count = len(form_blocks)

            edge_vector_details = collect_edge_vector_watermark_details(content, page)
            edge_vector_count = len(edge_vector_details)
        else:
            form_watermark_count = 0
            edge_vector_details = []
            edge_vector_count = 0

        text_layer_count = 0
        has_invisible_text = False
        if contents is not None:
            for _opnd, _op in content.operations:
                if operator_name(_op) == "BT":
                    text_layer_count += 1
            raw_c = page.get_contents()
            if raw_c is not None:
                try:
                    c_data = raw_c.get_data() if hasattr(raw_c, "get_data") else b""
                    if b"3 Tr" in c_data or b"3.0 Tr" in c_data or b"/Tr 3" in c_data:
                        has_invisible_text = True
                except Exception:
                    pass

        fitz_blocks = fitz_page.get_text("blocks")
        if not text_layer_count and fitz_blocks:
            text_layer_count = len(fitz_blocks)
        text_list = [b[4].strip() for b in fitz_blocks if b[4].strip() and len(b[4].strip()) <= 40]
        text_counts = Counter(text_list)
        repeated_samples = [t for t, c in text_counts.items() if c >= 2]
        sample_str = "、".join(repeated_samples[:2]) if repeated_samples else ""

        raw_images = fitz_page.get_images()
        image_items = []
        for img in raw_images:
            name = img[7] or f"xref{img[0]}"
            w, h = img[2], img[3]
            image_items.append(f"{name} ({w}×{h})")

        watermark_annots_count = 0
        for annot in list(fitz_page.annots() or []):
            content_str = (annot.info or {}).get("content", "")
            title_str = (annot.info or {}).get("title", "")
            annot_type = str(annot.type[1] if annot.type else "")
            if any(text_matches_hints(v, list(WATERMARK_HINTS)) for v in (content_str, title_str, annot_type)):
                watermark_annots_count += 1

        tiled_items = []
        if repeated_samples:
            for idx, s in enumerate(repeated_samples[:8]):
                thumb = ""
                for b in fitz_blocks:
                    if b[4].strip() == s:
                        try:
                            clip = (fitz.Rect(b[0], b[1], b[2], b[3]) + (-6, -4, 6, 4)) & fitz_page.rect
                            if clip.width > 4 and clip.height > 4:
                                pix = fitz_page.get_pixmap(clip=clip, dpi=120)
                                if pix.width > 0 and pix.height > 0:
                                    thumb = "data:image/png;base64," + base64.b64encode(pix.tobytes("png")).decode("ascii")
                                    break
                        except Exception:
                            pass
                tiled_items.append({
                    "id": f"tiled_{idx}",
                    "title": f"平铺文字样本 #{idx + 1}",
                    "text": s,
                    "detail": f"内容：\"{s}\"（重复约 {text_counts[s]} 次）",
                    "count": text_counts[s],
                    "pages": [selected_page_idx + 1],
                    "thumbnail": thumb,
                })
        elif tiled_text_count > 0 or large_rotated_count > 0:
            cnt = tiled_text_count or large_rotated_count
            tiled_items.append({
                "id": "tiled_text_blocks",
                "title": "半透明倾斜旋转文字水印",
                "text": sample_str or "半透明倾斜文字",
                "detail": f"检测到约 {cnt} 处半透明倾斜文本水印图元",
                "count": cnt,
                "pages": [selected_page_idx + 1],
            })

        if form_watermark_count > 0:
            tiled_items.append({
                "id": "transparent_form_watermarks",
                "title": "矢量表单浮水印 (Form XObject)",
                "text": "半透明矢量表单水印",
                "detail": f"检测到 {form_watermark_count} 处半透明独立矢量表单水印图元",
                "count": form_watermark_count,
                "pages": [selected_page_idx + 1],
            })

        layer_items = []
        for idx, name in enumerate(sorted(layer_names)):
            layer_items.append({
                "id": f"ocg_{name}",
                "title": f"OCG 分层: {name}",
                "name": name,
                "type": "OCG 隐藏图层",
                "detail": f"图层属性键: {name}",
                "pages": list(range(1, min(page_count + 1, 6))),
            })
        if artifact_count > 0:
            layer_items.append({
                "id": "artifact_blocks",
                "title": "Artifact 水印标记结构",
                "name": "Artifact",
                "type": "Artifact 标记",
                "detail": f"包含 {artifact_count} 处结构化 Artifact 标记",
                "pages": [selected_page_idx + 1],
            })

        footer_items = []
        all_footer_xrefs = set()
        for p_idx, xrefs in footer_image_xrefs.items():
            all_footer_xrefs.update(xrefs)
        for xref in sorted(all_footer_xrefs):
            pages = [p_idx + 1 for p_idx, xrefs in footer_image_xrefs.items() if xref in xrefs]
            thumb = ""
            w, h = 0, 0
            try:
                pix = fitz.Pixmap(doc, xref)
                w, h = pix.width, pix.height
                if pix.colorspace != fitz.csRGB or pix.n >= 5:
                    pix = fitz.Pixmap(fitz.csRGB, pix)
                while max(pix.width, pix.height) > 240:
                    pix.shrink(1)
                thumb = "data:image/png;base64," + base64.b64encode(pix.tobytes("png")).decode("ascii")
            except Exception:
                pass
            footer_items.append({
                "id": str(xref),
                "xref": xref,
                "title": f"页脚扫描软件标识 (XRef {xref})",
                "detail": f"尺寸 {w} × {h} px，出现在第 {', '.join(map(str, pages[:3]))} 页",
                "thumbnail": thumb,
                "width": w,
                "height": h,
                "pages": pages,
            })
        for b in edge_vector_details:
            thumb = generate_edge_vector_thumbnail(page, b, edge_vector_details, float(fitz_page.rect.height))
            gray_pct = int(round(b["gray"] * 100))
            is_bottom = b.get("zone") == "bottom"
            zone_desc = "页脚" if is_bottom else "页眉"
            if gray_pct == 70:
                title = f"{zone_desc}边缘版权声明 (灰度 {gray_pct}%)"
            elif gray_pct == 90:
                title = f"{zone_desc}边缘网站标识 (灰度 {gray_pct}%)"
            else:
                title = f"{zone_desc}边缘矢量水印 (灰度 {gray_pct}%)"
            detail = f"{zone_desc}灰色矢量文字轮廓 (填充图元: {b['fill_count']}, 曲线: {b['curve_count']})"
            footer_items.append({
                "id": b["id"],
                "xref": 0,
                "title": title,
                "detail": detail,
                "thumbnail": thumb,
                "width": round(b["bbox_pdf"][2] - b["bbox_pdf"][0]),
                "height": round(b["bbox_pdf"][3] - b["bbox_pdf"][1]),
                "pages": list(range(1, doc.page_count + 1)),
            })

        annot_items = []
        for p_idx in range(doc.page_count):
            p = doc[p_idx]
            for annot_idx, annot in enumerate(list(p.annots() or [])):
                content_str = (annot.info or {}).get("content", "")
                title_str = (annot.info or {}).get("title", "")
                annot_type = str(annot.type[1] if annot.type else "")
                if any(text_matches_hints(v, list(WATERMARK_HINTS)) for v in (content_str, title_str, annot_type)):
                    thumb = ""
                    try:
                        rect = annot.rect
                        if not rect.is_empty and rect.width > 2 and rect.height > 2:
                            clip = rect + (-4, -4, 4, 4) & p.rect
                            pix = p.get_pixmap(clip=clip, dpi=120)
                            if pix.width > 0 and pix.height > 0:
                                thumb = "data:image/png;base64," + base64.b64encode(pix.tobytes("png")).decode("ascii")
                    except Exception:
                        pass
                    annot_items.append({
                        "id": f"annot_{p_idx}_{annot_idx}",
                        "title": title_str or f"{annot_type} 水印",
                        "type": annot_type,
                        "text": content_str,
                        "detail": f"类型: {annot_type}" + (f"，内容: {content_str[:30]}" if content_str else ""),
                        "pages": [p_idx + 1],
                        "thumbnail": thumb,
                    })

        bg_page_xrefs, bg_info = collect_background_watermark_image_xrefs(doc)
        bg_image_items = []
        for xref, info in sorted(bg_info.items()):
            pages = info.get("pages", [])
            w = info.get("width", 0)
            h = info.get("height", 0)
            thumb = ""
            try:
                smask_info = doc.xref_get_key(xref, "SMask")
                if smask_info and smask_info[0] == "xref":
                    m_xref = int(smask_info[1].split()[0])
                    m_pix = fitz.Pixmap(doc, m_xref)
                    while max(m_pix.width, m_pix.height) > 200:
                        m_pix.shrink(1)
                    m_arr = np.frombuffer(m_pix.samples, dtype=np.uint8).copy()
                    m_arr = np.clip(m_arr.astype(int) * 16, 0, 255).astype(np.uint8)
                    enhanced_pix = fitz.Pixmap(fitz.csGRAY, m_pix.width, m_pix.height, m_arr.tobytes(), False)
                else:
                    pix = fitz.Pixmap(doc, xref)
                    while max(pix.width, pix.height) > 200:
                        pix.shrink(1)
                    arr = np.frombuffer(pix.samples, dtype=np.uint8).copy()
                    if pix.colorspace and pix.colorspace.n == 1:
                        mask = arr < 252
                        arr[mask] = np.clip((arr[mask].astype(int) - 230) * 8, 0, 255)
                    elif pix.colorspace and pix.colorspace.n == 3:
                        arr_rgb = arr.reshape(-1, 3)
                        mask = np.any(arr_rgb < 252, axis=1)
                        arr_rgb[mask] = np.clip((arr_rgb[mask].astype(int) - 230) * 8, 0, 255)
                    enhanced_pix = fitz.Pixmap(pix.colorspace, pix.width, pix.height, arr.tobytes(), False)
                thumb = "data:image/png;base64," + base64.b64encode(enhanced_pix.tobytes("png")).decode("ascii")
            except Exception:
                pass
            bg_image_items.append({
                "id": str(xref),
                "xref": xref,
                "title": f"平铺背景底图水印 (XRef {xref})",
                "detail": f"尺寸 {w} × {h} px，出现于第 {', '.join(map(str, pages[:3]))} 页{'等' if len(pages)>3 else ''}",
                "thumbnail": thumb,
                "width": w,
                "height": h,
                "pages": pages,
            })

        targets = []
        tiled_detected = len(tiled_items) > 0
        total_text_wm = sum(i.get("count", 1) for i in tiled_items) if tiled_items else (tiled_text_count or large_rotated_count)
        sample_hint = f"（文字示例：{sample_str}）" if sample_str else ""
        tiled_detail = f"检测到约 {total_text_wm} 处平铺倾斜文字{sample_hint}" if tiled_detected else "未检测到平铺倾斜文字"
        targets.append({
            "key": "removeTiledText",
            "name": "平铺半透明文字水印",
            "detected": tiled_detected,
            "count": len(tiled_items),
            "detail": tiled_detail,
            "safe": True,
            "default": True,
            "items": tiled_items,
        })

        bg_detected = len(bg_image_items) > 0
        bg_pages = sorted(list({p for item in bg_image_items for p in item.get("pages", [])}))
        bg_detail = f"检测到 {len(bg_image_items)} 处平铺背景底图/底纹水印（浅灰平铺文字，共 {len(bg_pages)} 页）" if bg_detected else "未检测到浅灰平铺背景底图或底纹水印"
        targets.append({
            "key": "removeBackgroundImages",
            "name": "平铺背景底图/底纹水印",
            "detected": bg_detected,
            "count": len(bg_image_items),
            "detail": bg_detail,
            "safe": True,
            "default": True,
            "items": bg_image_items,
        })

        ocg_detected = len(layer_items) > 0
        ocg_detail = f"检测到 {len(layer_items)} 处分层水印图元" if ocg_detected else "未检测到 OCG 分层或 Artifact 标记"
        targets.append({
            "key": "removeOcgLayers",
            "name": "分层 OCG / Artifact 图层",
            "detected": ocg_detected,
            "count": len(layer_items),
            "detail": ocg_detail,
            "safe": True,
            "default": True,
            "items": layer_items,
        })

        footer_detected = len(footer_items) > 0
        footer_detail = f"检测到 {len(footer_items)} 处页脚小图/边缘版权标识" if footer_detected else "未检测到重复页脚或边缘版权标识"
        targets.append({
            "key": "removeFooterImages",
            "name": "扫描页脚/边缘版权标识",
            "detected": footer_detected,
            "count": len(footer_items),
            "detail": footer_detail,
            "safe": True,
            "default": True,
            "items": footer_items,
        })

        annots_detected = len(annot_items) > 0
        annots_detail = f"检测到 {len(annot_items)} 处水印图章/批注" if annots_detected else "未检测到水印批注对象"
        targets.append({
            "key": "removeWatermarkAnnots",
            "name": "注释型水印",
            "detected": annots_detected,
            "count": len(annot_items),
            "detail": annots_detail,
            "safe": True,
            "default": True,
            "items": annot_items,
        })

        img_count = len(image_items)
        img_detail = f"包含 {img_count} 张非主体图片（{', '.join(image_items[:2])}），默认保留以防误删公文徽标/条码" if img_count > 0 else "无内嵌图片"
        targets.append({
            "key": "removeNonPrimaryImages",
            "name": "清理非主体图片型水印",
            "detected": img_count > 0,
            "count": img_count,
            "detail": img_detail,
            "safe": False,
            "default": False,
        })

        text_detected = text_layer_count > 0
        text_detail = (
            f"检测到页面包含约 {text_layer_count} 处文本块"
            + ("（含双层 OCR 不可见文本层）" if has_invisible_text else "（普通文本层）")
            + "。建议仅在 OCR 扫描件残留水印碎屑时勾选试用，纯排版电子文档请勿勾选"
            if text_detected
            else "未检测到文本层"
        )
        targets.append({
            "key": "removeWatermarkTextLayer",
            "name": "去除水印文本层 (OCR残留)",
            "detected": text_detected,
            "count": text_layer_count,
            "detail": text_detail,
            "safe": False,
            "default": False,
        })

        return {
            "ok": True,
            "page": selected_page_idx,
            "pageCount": page_count,
            "targets": targets,
        }
    finally:
        doc.close()


def relative_difference(first: float, second: float) -> float:
    return abs(first - second) / max(abs(first), abs(second), 1e-9)


def native_scan_page_matrix(page):
    images = page.get_image_info(xrefs=True)
    if len(images) != 1:
        return None

    image = images[0]
    image_width = int(image.get("width") or 0)
    image_height = int(image.get("height") or 0)
    image_rect = fitz.Rect(image.get("bbox"))
    if page.rotation:
        image_rect = image_rect * page.rotation_matrix
    page_rect = page.rect
    if image_width <= 0 or image_height <= 0 or image_rect.is_empty or page_rect.is_empty:
        return None

    visible_rect = image_rect & page_rect
    coverage = visible_rect.get_area() / max(page_rect.get_area(), 1e-9)
    if coverage < HARD_WATERMARK_NATIVE_IMAGE_MIN_COVERAGE:
        return None

    raw_aspect = image_width / image_height
    displayed_aspect = image_rect.width / image_rect.height
    normal_difference = relative_difference(raw_aspect, displayed_aspect)
    rotated_difference = relative_difference(1 / raw_aspect, displayed_aspect)
    if normal_difference <= rotated_difference and normal_difference <= HARD_WATERMARK_NATIVE_SCALE_TOLERANCE:
        displayed_width, displayed_height = image_width, image_height
    elif rotated_difference < normal_difference and rotated_difference <= HARD_WATERMARK_NATIVE_SCALE_TOLERANCE:
        displayed_width, displayed_height = image_height, image_width
    else:
        return None

    scale_x = displayed_width / image_rect.width
    scale_y = displayed_height / image_rect.height
    if relative_difference(scale_x, scale_y) > HARD_WATERMARK_NATIVE_SCALE_TOLERANCE:
        return None
    return fitz.Matrix(scale_x, scale_y)


def encode_cleaned_page_image(cleaned_pixmap, page, output_format: str = "auto") -> bytes:
    fmt = (output_format or "auto").lower()
    if fmt == "png":
        return cleaned_pixmap.tobytes("png")
    if fmt == "jpeg":
        return cleaned_pixmap.tobytes("jpeg", jpg_quality=90)

    try:
        arr = np.frombuffer(cleaned_pixmap.samples, dtype=np.uint8).reshape(
            (cleaned_pixmap.height, cleaned_pixmap.width, 3)
        )
        step = max(1, min(cleaned_pixmap.height, cleaned_pixmap.width) // 160)
        sub = arr[::step, ::step].reshape(-1, 3)
        non_white = sub[sub.min(axis=1) < 248]
        if len(non_white) == 0:
            return cleaned_pixmap.tobytes("png")
        packed = (
            (non_white[:, 0].astype(np.uint32) << 16)
            | (non_white[:, 1].astype(np.uint32) << 8)
            | non_white[:, 2].astype(np.uint32)
        )
        unique_count = int(len(np.unique(packed)))
        mean_chroma = float(np.ptp(non_white, axis=1).mean())
        is_full_scan = native_scan_page_matrix(page) is not None
        if unique_count > 256 or mean_chroma > 12.0 or (is_full_scan and unique_count > 64):
            return cleaned_pixmap.tobytes("jpeg", jpg_quality=90)
    except Exception:
        pass
    return cleaned_pixmap.tobytes("png")


def encode_preview_jpeg(pixmap, max_dim: int = 2200, quality: int = PDF_PREVIEW_DISPLAY_JPEG_QUALITY) -> tuple[bytes, int, int]:
    w, h = pixmap.width, pixmap.height
    if max(w, h) > max_dim:
        try:
            import cv2
            scale = max_dim / float(max(w, h))
            out_w = max(1, int(round(w * scale)))
            out_h = max(1, int(round(h * scale)))
            arr = np.frombuffer(pixmap.samples, dtype=np.uint8).reshape((h, w, 3))
            resized = cv2.resize(arr, (out_w, out_h), interpolation=cv2.INTER_AREA)
            resized_pix = fitz.Pixmap(fitz.csRGB, out_w, out_h, resized.tobytes(), False)
            return resized_pix.tobytes("jpeg", jpg_quality=quality), out_w, out_h
        except Exception:
            pass
    return pixmap.tobytes("jpeg", jpg_quality=quality), w, h


def render_and_clean_hard_watermark_page(
    input_path: str,
    password: str,
    page_index: int,
    cleanup_options: dict,
    source_file_path: str = None,
):
    source = fitz.open(input_path)
    try:
        if source.needs_pass and password:
            source.authenticate(password)
        page = source[page_index]
        page_width, page_height = page.rect.width, page.rect.height
        matrix = native_scan_page_matrix(page)
        is_native = matrix is not None
        if not is_native:
            scale = cleanup_options["dpi"] / 72
            matrix = fitz.Matrix(scale, scale)
        pixmap = page.get_pixmap(matrix=matrix, alpha=False, colorspace=fitz.csRGB)
        cleaned, page_removed_pixels = clean_hard_watermark_pixels(
            pixmap,
            cleanup_options,
            page_index=page_index,
            source_file_path=source_file_path,
        )
        img_bytes = encode_cleaned_page_image(cleaned, page, cleanup_options.get("output_format", "auto"))
        return page_index, page_width, page_height, img_bytes, page_removed_pixels, is_native
    finally:
        source.close()


def remove_watermark_job(file_path: str, output_path: str, password: str, options: dict, page_progress=None):
    non_primary_image_pages = remove_soft_watermark(
        file_path,
        output_path,
        password,
        options,
        page_progress=page_progress,
    )
    message = "已清理浮水印"
    if options.get("removeWatermarkTextLayer") or options.get("removeTextLayer"):
        message += "（已清理水印文本层）"
    if options.get("removeNonPrimaryImages"):
        message += f"，{non_primary_image_pages} 页已删除主体图片以外的图片"
    return Result(file_path, True, output_path, message).__dict__


def remove_annotations_job(file_path: str, output_path: str, password: str, options: dict, page_progress=None):
    removed_annotations, removed_header_footer_text = remove_all_annotations(
        file_path,
        output_path,
        password,
        options,
        page_progress=page_progress,
    )
    if removed_header_footer_text:
        clear_header = bool(options.get("clearHeaderText") or options.get("clearHeaderFooterText"))
        clear_footer = bool(options.get("clearFooterText") or options.get("clearHeaderFooterText"))
        target_kind = "内容" if options.get("headerRange") or options.get("footerRange") else "文字"
        if clear_header and clear_footer:
            text_target = f"页眉页脚{target_kind}"
        elif clear_header:
            text_target = f"页眉{target_kind}"
        else:
            text_target = f"页脚{target_kind}"
        message = f"已清理注释和{text_target}" if removed_annotations else f"已清理{text_target}"
    else:
        message = "已清理所有注释"
    return Result(file_path, True, output_path, message).__dict__


def remove_hard_watermark(
    input_path: str,
    output_path: str,
    password: str,
    options: dict,
    page_progress=None,
    source_file_path: str = None,
):
    source = fitz.open(input_path)
    if source.needs_pass:
        if not source.authenticate(password or ""):
            source.close()
            raise RuntimeError("PDF 已加密，打开密码不正确或未提供")

    cleanup_options = hard_watermark_options(options)
    effective_source_path = source_file_path or input_path
    total_pages = source.page_count
    skip_pages = {
        p for p in resolve_hard_watermark_skip_pages(options, effective_source_path)
        if 0 <= p < total_pages
    }
    if total_pages > 0 and len(skip_pages) >= total_pages:
        source.close()
        raise RuntimeError("所有页面均已设为跳过处理，未清理硬水印")

    pure_ai_mode = bool(cleanup_options.get("ai_enabled")) and not bool(cleanup_options.get("levels_enabled"))
    untouched_ai_pages = set()
    if pure_ai_mode:
        untouched_ai_pages = {
            p_idx for p_idx in range(total_pages)
            if p_idx not in skip_pages
            and not has_active_brush_strokes_for_page(cleanup_options, p_idx, effective_source_path)
        }
        if total_pages > 0 and len(skip_pages | untouched_ai_pages) >= total_pages:
            source.close()
            raise RuntimeError("当前处于仅 AI 修复模式，请先在「手动涂抹画板」中涂抹水印区域后再开始处理")

    passthrough_pages = skip_pages | untouched_ai_pages
    active_page_indices = [p_idx for p_idx in range(total_pages) if p_idx not in passthrough_pages]

    source_metadata = dict(source.metadata) if source.metadata else None
    try:
        source_toc = source.get_toc(simple=False)
    except Exception:
        source_toc = []
    source.close()

    removed_pixels = 0
    native_resolution_pages = 0
    processed_pages = len(active_page_indices)
    output = fitz.open()
    in_daemon_worker = multiprocessing.current_process().daemon

    if processed_pages > 1 and DEFAULT_CONCURRENCY > 1 and not cleanup_options.get("ai_enabled") and not in_daemon_worker:
        max_workers = min(DEFAULT_CONCURRENCY, processed_pages)
        max_in_flight = max_workers * 2
        done_count = len(passthrough_pages)
        if page_progress and done_count > 0:
            page_progress(done_count, total_pages)

        source = fitz.open(input_path) if passthrough_pages else None
        if source is not None and source.needs_pass and password:
            source.authenticate(password)
        try:
            ready_pages = {}
            next_write_idx = 0
            next_submit_pos = 0
            pending_futures = {}

            def flush_ready_pages():
                nonlocal next_write_idx, removed_pixels, native_resolution_pages
                while next_write_idx < total_pages:
                    if next_write_idx in passthrough_pages:
                        output.insert_pdf(source, from_page=next_write_idx, to_page=next_write_idx)
                        next_write_idx += 1
                    elif next_write_idx in ready_pages:
                        width, height, img_bytes, page_removed, is_native = ready_pages.pop(next_write_idx)
                        removed_pixels += page_removed
                        if is_native:
                            native_resolution_pages += 1
                        target_page = output.new_page(width=width, height=height)
                        target_page.insert_image(target_page.rect, stream=img_bytes)
                        next_write_idx += 1
                    else:
                        break

            with ProcessPoolExecutor(max_workers=max_workers) as executor:
                while next_submit_pos < processed_pages or pending_futures:
                    while next_submit_pos < processed_pages and len(pending_futures) < max_in_flight:
                        p_idx = active_page_indices[next_submit_pos]
                        fut = executor.submit(
                            render_and_clean_hard_watermark_page,
                            input_path,
                            password,
                            p_idx,
                            cleanup_options,
                            effective_source_path,
                        )
                        pending_futures[fut] = p_idx
                        next_submit_pos += 1

                    flush_ready_pages()
                    if not pending_futures:
                        break
                    completed, _ = wait(pending_futures, return_when=FIRST_COMPLETED)
                    for fut in completed:
                        pending_futures.pop(fut)
                        p_idx, width, height, img_bytes, page_removed, is_native = fut.result()
                        ready_pages[p_idx] = (width, height, img_bytes, page_removed, is_native)
                        done_count += 1
                        if page_progress:
                            page_progress(done_count, total_pages)
                    flush_ready_pages()

                flush_ready_pages()
        finally:
            if source is not None:
                source.close()
    else:
        source = fitz.open(input_path)
        if source.needs_pass and password:
            source.authenticate(password)
        scale = cleanup_options["dpi"] / 72
        fallback_matrix = fitz.Matrix(scale, scale)
        try:
            for page_number, page in enumerate(source, start=1):
                p_idx = page_number - 1
                if p_idx in passthrough_pages:
                    output.insert_pdf(source, from_page=p_idx, to_page=p_idx)
                    if page_progress:
                        page_progress(page_number, total_pages)
                    continue
                matrix = native_scan_page_matrix(page)
                if matrix is None:
                    matrix = fallback_matrix
                else:
                    native_resolution_pages += 1
                pixmap = page.get_pixmap(matrix=matrix, alpha=False, colorspace=fitz.csRGB)
                cleaned, page_removed_pixels = clean_hard_watermark_pixels(
                    pixmap,
                    cleanup_options,
                    page_index=p_idx,
                    source_file_path=effective_source_path,
                )
                removed_pixels += page_removed_pixels
                img_bytes = encode_cleaned_page_image(cleaned, page, cleanup_options.get("output_format", "auto"))
                target_page = output.new_page(width=page.rect.width, height=page.rect.height)
                target_page.insert_image(target_page.rect, stream=img_bytes)
                pixmap = None
                cleaned = None
                if page_progress:
                    page_progress(page_number, total_pages)
        finally:
            source.close()

    if source_metadata:
        output.set_metadata(source_metadata)
    if source_toc:
        try:
            output.set_toc(source_toc)
        except Exception:
            pass

    if removed_pixels == 0:
        output.close()
        if pure_ai_mode:
            raise RuntimeError("当前处于仅 AI 修复模式，未检测到有效涂抹区域，请先在「手动涂抹画板」中涂抹水印后再处理")
        raise RuntimeError("未发现符合阈值的浅色硬水印像素")

    output.save(output_path, garbage=4, deflate=True)
    output.close()
    return native_resolution_pages, max(0, processed_pages - native_resolution_pages), cleanup_options["dpi"]


def inspect_pdf_edit_lock(
    document: fitz.Document,
    input_path: str = None,
    password: str = None,
    delete_signatures: bool = False,
) -> dict:
    perms = int(document.permissions)
    restrictions = []

    if not (perms & fitz.PDF_PERM_MODIFY):
        restrictions.append("禁止修改正文与内容")
    if not (perms & fitz.PDF_PERM_COPY):
        restrictions.append("禁止复制文本与图像")
    if not (perms & fitz.PDF_PERM_ANNOTATE):
        restrictions.append("禁止添加/修改批注")
    if not (perms & fitz.PDF_PERM_PRINT):
        restrictions.append("禁止打印文档")
    if not (perms & fitz.PDF_PERM_ASSEMBLE):
        restrictions.append("禁止页面插入/删除/旋转")
    if not (perms & fitz.PDF_PERM_FORM):
        restrictions.append("禁止填写交互表单")

    if (document.is_encrypted or document.needs_pass) and not restrictions:
        restrictions.append("设置了权限密码与加密保护")

    sig_flags = 0
    try:
        sig_flags = int(document.get_sigflags() or 0)
    except Exception:
        sig_flags = 0

    has_acro_sigflags = False
    has_perms_lock = False
    perms_types = []
    acro_fields_sigs = 0

    try:
        catalog_xref = document.pdf_catalog()
        if catalog_xref:
            catalog_obj = document.xref_object(catalog_xref)
            if "/Perms" in catalog_obj:
                has_perms_lock = True
            _, acro_val = document.xref_get_key(catalog_xref, "AcroForm")
            if acro_val and acro_val != "null":
                import re
                m = re.search(r"(\d+)\s+0\s+R", acro_val)
                if m:
                    acro_xref = int(m.group(1))
                    acro_obj = document.xref_object(acro_xref)
                    if "/SigFlags" in acro_obj:
                        has_acro_sigflags = True
                    _, f_val = document.xref_get_key(acro_xref, "Fields")
                    if f_val:
                        for fx in re.findall(r"(\d+)\s+0\s+R", f_val):
                            try:
                                f_obj = document.xref_object(int(fx))
                                if "/FT /Sig" in f_obj or "/Type /Sig" in f_obj:
                                    acro_fields_sigs += 1
                            except Exception:
                                pass
                elif "/SigFlags" in acro_val:
                    has_acro_sigflags = True

            _, perms_val = document.xref_get_key(catalog_xref, "Perms")
            if perms_val and perms_val != "null":
                has_perms_lock = True
                import re
                pm = re.search(r"(\d+)\s+0\s+R", perms_val)
                perms_text = document.xref_object(int(pm.group(1))) if pm else perms_val
                if "DocMDP" in perms_text:
                    perms_types.append("DocMDP 认证签名锁定（禁止后续修改）")
                if "FieldMDP" in perms_text:
                    perms_types.append("FieldMDP 表单字段签名锁定")
                if "UR" in perms_text or "UR3" in perms_text:
                    perms_types.append("UR 扩展权限保护")
    except Exception:
        pass

    sig_count = 0
    signed_count = 0
    locked_stamps_count = 0
    try:
        for p in document:
            try:
                widgets = list(p.widgets())
            except Exception:
                widgets = []
            for w in widgets:
                if getattr(w, "field_type", None) == getattr(fitz, "PDF_WIDGET_TYPE_SIGNATURE", 6) or getattr(w, "is_signed", False):
                    sig_count += 1
                    if getattr(w, "is_signed", False):
                        signed_count += 1

            try:
                annots = list(p.annots() or [])
            except Exception:
                annots = []
            for a in annots:
                a_type = a.type[0] if a.type else None
                if a_type == getattr(fitz, "PDF_ANNOT_WIDGET", 21):
                    try:
                        _, ft_val = document.xref_get_key(a.xref, "FT")
                        if ft_val == "/Sig":
                            sig_count += 1
                    except Exception:
                        pass
                elif a_type == getattr(fitz, "PDF_ANNOT_STAMP", 13):
                    try:
                        _, lock_val = document.xref_get_key(a.xref, "Lock")
                        if lock_val and lock_val != "null":
                            locked_stamps_count += 1
                    except Exception:
                        pass
    except Exception:
        pass

    pypdf_sigs = 0
    if input_path and os.path.isfile(input_path):
        reader = None
        try:
            reader = open_reader(input_path, password)
            root = reader.trailer.get("/Root")
            if root:
                root_obj = root.get_object() if hasattr(root, "get_object") else root
                if "/Perms" in root_obj:
                    has_perms_lock = True
                acro = root_obj.get("/AcroForm")
                if acro:
                    acro_obj = acro.get_object() if hasattr(acro, "get_object") else acro
                    if hasattr(acro_obj, "get"):
                        if "/SigFlags" in acro_obj:
                            has_acro_sigflags = True
                        fields = acro_obj.get("/Fields") or []
                        fields = fields.get_object() if hasattr(fields, "get_object") else fields
                        for f_ref in fields:
                            f = f_ref.get_object() if hasattr(f_ref, "get_object") else f_ref
                            if is_signature_field(f):
                                pypdf_sigs += 1
            for page in reader.pages:
                annots = page.get("/Annots") or []
                annots = annots.get_object() if hasattr(annots, "get_object") else annots
                for annot_ref in annots:
                    annot = annot_ref.get_object() if hasattr(annot_ref, "get_object") else annot_ref
                    if is_signature_field(annot):
                        pypdf_sigs += 1
        except Exception:
            pass
        finally:
            if reader is not None and getattr(reader, "stream", None) is not None:
                try:
                    reader.stream.close()
                except Exception:
                    pass

    screen_annot_count = 0
    stamp_annot_count = 0
    try:
        for p in document:
            for a in (p.annots() or []):
                if is_screen_annotation(document, a):
                    screen_annot_count += 1
                elif is_stamp_annotation(document, a):
                    stamp_annot_count += 1
    except Exception:
        pass

    total_sigs = max(sig_count, signed_count, acro_fields_sigs, pypdf_sigs)

    if total_sigs > 0:
        if delete_signatures:
            restrictions.append(f"包含 {total_sigs} 处电子签章/数字签名（将自动删除）")
        else:
            restrictions.append(f"包含 {total_sigs} 处电子签章/数字签名锁定")
    elif has_perms_lock or has_acro_sigflags or (sig_flags > 0):
        restrictions.append("包含数字签名/只读锁定标记 (SigFlags/Perms)")

    if perms_types:
        for pt in perms_types:
            if pt not in restrictions:
                restrictions.append(pt)

    if locked_stamps_count > 0 and stamp_annot_count == 0:
        restrictions.append(f"包含 {locked_stamps_count} 处锁定状态的电子印章/图章")

    if screen_annot_count > 0:
        restrictions.append(f"包含 {screen_annot_count} 个 Screen 签章注释（将转为普通图片）")

    if stamp_annot_count > 0:
        restrictions.append(f"包含 {stamp_annot_count} 处电子图章注释（将转为普通图片）")

    has_sig_lock = (
        total_sigs > 0
        or has_perms_lock
        or has_acro_sigflags
        or (sig_flags > 0)
        or (locked_stamps_count > 0)
        or (screen_annot_count > 0)
        or (stamp_annot_count > 0)
    )

    has_lock = len(restrictions) > 0 or has_sig_lock or document.is_encrypted or (perms not in (-4, 0xFFFFFFFC))
    if has_lock:
        details = "、".join(restrictions) if restrictions else "设置了权限或签章保护"
        if has_sig_lock:
            if delete_signatures and (total_sigs > 0 or has_perms_lock or has_acro_sigflags or (sig_flags > 0)):
                extra_note = "（处理后将自动删除所有数字签名及其外观，并解除签名验证锁定）"
            else:
                extra_note = "（处理后将保留签章外观并移除数字签名验证锁定）"
        else:
            extra_note = ""
        return {
            "hasLock": True,
            "canRemove": True,
            "restrictions": restrictions,
            "lockStatus": "locked",
            "info": f"已检测到编辑锁与限制（{details}）。本软件支持 100% 完全去除此限制{extra_note}，恢复全部编辑、打印与复制权限！",
        }
    else:
        return {
            "hasLock": False,
            "canRemove": True,
            "restrictions": [],
            "lockStatus": "unlocked",
            "info": "未检测到编辑锁（当前文档无编辑、打印或复制限制，已具备完整权限）。",
        }


def format_hard_watermark_preview_info(
    cleanup_options: dict,
    removed_pixels: int,
    hw_stats: dict,
    is_pipeline: bool = False,
) -> str:
    prefix = "硬水印：" if is_pipeline else ""
    ai_enabled = bool(cleanup_options.get("ai_enabled"))
    levels_enabled = bool(cleanup_options.get("levels_enabled"))

    if ai_enabled:
        if removed_pixels > 0:
            msg = f"{prefix}已使用 LaMa 深度学习 AI 修复 {removed_pixels:,} 个水印像素"
            if levels_enabled:
                msg += "（联合色阶差去除模式）"
            return msg
        return f"{prefix}当前页尚未涂抹水印区域（请在手动涂抹画板中涂抹后再生成修复预览）"

    if removed_pixels > 0:
        return f"{prefix}已识别并清理 {removed_pixels:,} 个硬水印像素"
    if is_pipeline:
        return ""
    return "未检测到符合设定阈值的浅色硬水印像素（若水印较深或为彩色，请框选区域分析色阶或开启硬水印AI修复清除）"


def render_pdf_preview_effect_pipeline(input_path: str, password: str, page_number: int, active_modes: list[str], options: dict):
    document = fitz.open(input_path)
    try:
        if document.needs_pass and not document.authenticate(password or ""):
            raise RuntimeError("PDF 已加密，打开密码不正确或未提供")
        if document.page_count == 0:
            raise RuntimeError("PDF 没有可预览页面")
        selected_page = max(0, min(int(page_number or 0), document.page_count - 1))

        info_parts = []
        lock_info = None

        if "unlock" in active_modes:
            delete_signatures = bool(options.get("deleteAllSignatures", False))
            lock_info = inspect_pdf_edit_lock(
                document,
                input_path=input_path,
                password=password,
                delete_signatures=delete_signatures,
            )
            if options.get("convertScreenAnnotations", True):
                try:
                    convert_screen_annotations_to_images(document)
                except Exception:
                    pass
            if delete_signatures:
                try:
                    remove_signature_annotations_in_doc(document)
                except Exception:
                    pass
            if lock_info.get("hasLock"):
                info_parts.append(f"权限：{lock_info['info']}")

        if "watermark" in active_modes:
            remove_bg_images = options.get("removeBackgroundImages", True)
            selected_bg_ids = options.get("selectedBackgroundImageIds")
            bg_page_xrefs, _bg_info = collect_background_watermark_image_xrefs(document)
            target_bg_xrefs: set[int] = set()
            if selected_bg_ids is not None:
                allowed_bg_set = {int(x) for x in selected_bg_ids if str(x).isdigit() and int(x) > 0}
                target_bg_xrefs = {x for p, xrefs in bg_page_xrefs.items() for x in xrefs if x in allowed_bg_set}
            elif remove_bg_images:
                target_bg_xrefs = {x for p, xrefs in bg_page_xrefs.items() for x in xrefs}

            if target_bg_xrefs:
                clean_background_watermark_images_in_doc(document, target_bg_xrefs)
                info_parts.append("软水印：已移除平铺底图/浅色背景水印")

            buf = io.BytesIO()
            document.save(buf, garbage=3, deflate=True)
            buf.seek(0)
            reader = open_reader(buf, "")
            layer_names = collect_soft_watermark_properties(reader, [])
            if options.get("selectedOcgLayers") is not None:
                layer_names = {n for n in layer_names if n in set(options["selectedOcgLayers"])}

            footer_image_xrefs = collect_repeated_footer_image_xrefs(input_path, password)
            if options.get("selectedFooterImageXrefs") is not None:
                allowed_footer_set = set(options["selectedFooterImageXrefs"])
                footer_image_xrefs = {p: {x for x in xrefs if x in allowed_footer_set} for p, xrefs in footer_image_xrefs.items()}
            elif not options.get("removeFooterImages", True):
                footer_image_xrefs = {}

            remove_non_primary_images = bool(options.get("removeNonPrimaryImages"))
            selected_specific_xrefs = resolve_selected_image_xrefs(input_path, password, options)
            has_specific_selection = (selected_specific_xrefs is not None)
            primary_image_xrefs = collect_primary_page_image_xrefs(input_path, password) if (remove_non_primary_images and not has_specific_selection) else {}

            writer = PdfWriter()
            removed_content = 0
            for p_idx, p in enumerate(reader.pages):
                names_by_xref = page_xobject_names_by_xref(p)
                footer_image_names = {names_by_xref[xref] for xref in footer_image_xrefs.get(p_idx, set()) if xref in names_by_xref}
                removable_image_names = set()
                if has_specific_selection:
                    removable_image_names = {
                        names_by_xref[xref]
                        for xref in selected_specific_xrefs
                        if xref in names_by_xref
                    }
                elif remove_non_primary_images:
                    primary_xref = primary_image_xrefs.get(p_idx)
                    if primary_xref is not None and primary_xref in names_by_xref:
                        primary_name = names_by_xref[primary_xref]
                        removable_image_names = page_image_xobject_names(p) - {primary_name}
                if filter_content_watermarks(p, layer_names, footer_image_names, removable_image_names, options):
                    removed_content += 1
                writer.add_page(p)

            if removed_content > 0:
                buf_out = io.BytesIO()
                writer.write(buf_out)
                buf_out.seek(0)
                document.close()
                document = fitz.open("pdf", buf_out.read())
                info_parts.append(f"软水印：已移除 {removed_content} 页浮水印图层/对象")

            if options.get("removeWatermarkAnnots", True):
                selected_annot_ids = options.get("selectedWatermarkAnnotIds")
                selected_annot_set = set(selected_annot_ids) if selected_annot_ids is not None else None
                removed_wm_annots = 0
                for p_idx, p in enumerate(document):
                    for annot_idx, annot in enumerate(list(p.annots() or [])):
                        annot_id = f"annot_{p_idx}_{annot_idx}"
                        if selected_annot_set is not None and annot_id not in selected_annot_set:
                            continue
                        content = (annot.info or {}).get("content", "")
                        title = (annot.info or {}).get("title", "")
                        annot_type = str(annot.type[1] if annot.type else "")
                        if any(text_matches_hints(value, list(WATERMARK_HINTS)) for value in (content, title, annot_type)):
                            p.delete_annot(annot)
                            removed_wm_annots += 1
                if removed_wm_annots > 0:
                    info_parts.append(f"软水印：已移除 {removed_wm_annots} 个水印注释对象")

        if "annotations" in active_modes:
            removed_annots = 0
            for p in document:
                for annot in list(p.annots() or []):
                    p.delete_annot(annot)
                    removed_annots += 1

            clear_header = bool(options.get("clearHeaderText") or options.get("clearHeaderFooterText"))
            clear_footer = bool(options.get("clearFooterText") or options.get("clearHeaderFooterText"))
            removed_hf = 0
            if clear_header or clear_footer:
                removed_hf = remove_header_footer_text(
                    document,
                    clear_header,
                    clear_footer,
                    options.get("headerRange"),
                    options.get("footerRange"),
                )
            if removed_annots > 0 or removed_hf > 0:
                annot_details = []
                if removed_annots > 0:
                    annot_details.append(f"{removed_annots} 个批注")
                if removed_hf > 0:
                    annot_details.append(f"{removed_hf} 处页眉页脚")
                info_parts.append(f"注释：已清理 {'，'.join(annot_details)}")

        target_page = document[selected_page]
        cleanup_options = hard_watermark_options(options) if "hardWatermark" in active_modes else None
        skipped_hard_watermark = False
        if "hardWatermark" in active_modes:
            skip_pages = resolve_hard_watermark_skip_pages(options, input_path)
            scale = cleanup_options["dpi"] / 72
            fallback_matrix = fitz.Matrix(scale, scale)
            matrix = native_scan_page_matrix(target_page) or fallback_matrix
            pixmap = target_page.get_pixmap(matrix=matrix, alpha=False, colorspace=fitz.csRGB)
            render_scale = matrix.a
            if selected_page in skip_pages:
                skipped_hard_watermark = True
                info_parts.append(f"硬水印：第 {selected_page + 1} 页已设为跳过处理（保留原页）")
            else:
                hw_stats = {}
                cleaned, removed_pixels = clean_hard_watermark_pixels(
                    pixmap,
                    cleanup_options,
                    page_index=selected_page,
                    stats_out=hw_stats,
                    source_file_path=input_path,
                )
                pixmap = cleaned
                hw_info = format_hard_watermark_preview_info(
                    cleanup_options,
                    removed_pixels,
                    hw_stats,
                    is_pipeline=True,
                )
                if hw_info:
                    info_parts.append(hw_info)
        else:
            page_pixels = target_page.rect.width * target_page.rect.height * PDF_PREVIEW_DISPLAY_SCALE ** 2
            render_scale = PDF_PREVIEW_DISPLAY_SCALE
            if page_pixels > PDF_PREVIEW_DISPLAY_MAX_PIXELS:
                render_scale *= (PDF_PREVIEW_DISPLAY_MAX_PIXELS / page_pixels) ** 0.5
            pixmap = target_page.get_pixmap(
                matrix=fitz.Matrix(render_scale, render_scale),
                alpha=False,
                colorspace=fitz.csRGB,
            )

        preview_image, out_w, out_h = encode_preview_jpeg(pixmap)
        combined_info = "；".join(info_parts) if info_parts else "已生成组合处理预览效果"
        return {
            "ok": True,
            "page": selected_page,
            "pageCount": document.page_count,
            "width": out_w,
            "height": out_h,
            "renderScale": render_scale,
            "skipped": skipped_hard_watermark,
            "dataUrl": "data:image/jpeg;base64," + base64.b64encode(preview_image).decode("ascii"),
            "info": combined_info,
            "hasLock": lock_info.get("hasLock") if lock_info else False,
            "canRemove": True,
            "lockStatus": lock_info.get("lockStatus") if lock_info else "unlocked",
            "restrictions": lock_info.get("restrictions", []) if lock_info else [],
        }
    finally:
        document.close()


def render_pdf_preview_effect(input_path: str, password: str, page_number: int, process_mode: str, options: dict = None):
    if not os.path.isfile(input_path):
        raise RuntimeError("文件不存在")
    options = options or {}
    mode = process_mode or "watermark"

    modes_list = options.get("modes")
    if (isinstance(modes_list, list) and len(modes_list) > 1) or mode == "pipeline":
        active_pipeline_modes = [m for m in PIPELINE_ORDER if m in (modes_list or [])]
        if not active_pipeline_modes and mode == "pipeline":
            active_pipeline_modes = ["unlock"]
        if len(active_pipeline_modes) > 1:
            return render_pdf_preview_effect_pipeline(input_path, password, page_number, active_pipeline_modes, options)
        elif len(active_pipeline_modes) == 1:
            mode = active_pipeline_modes[0]

    if mode == "unlock":
        document, page, selected_page = open_pdf_preview_page(input_path, password, page_number)
        try:
            delete_signatures = bool(options.get("deleteAllSignatures", False))
            lock_info = inspect_pdf_edit_lock(
                document,
                input_path=input_path,
                password=password,
                delete_signatures=delete_signatures,
            )
            if options.get("convertScreenAnnotations", True):
                try:
                    convert_screen_annotations_to_images(document)
                except Exception:
                    pass
            page = None
            if delete_signatures:
                try:
                    remove_signature_annotations_in_doc(document, page_indices=[selected_page])
                except Exception:
                    pass
            page = document[selected_page]
            page_pixels = page.rect.width * page.rect.height * PDF_PREVIEW_DISPLAY_SCALE ** 2
            render_scale = PDF_PREVIEW_DISPLAY_SCALE
            if page_pixels > PDF_PREVIEW_DISPLAY_MAX_PIXELS:
                render_scale *= (PDF_PREVIEW_DISPLAY_MAX_PIXELS / page_pixels) ** 0.5
            pixmap = page.get_pixmap(
                matrix=fitz.Matrix(render_scale, render_scale),
                alpha=False,
                colorspace=fitz.csRGB,
            )
            preview_image = pixmap.tobytes("jpeg", jpg_quality=PDF_PREVIEW_DISPLAY_JPEG_QUALITY)
            return {
                "ok": True,
                "page": selected_page,
                "pageCount": document.page_count,
                "width": pixmap.width,
                "height": pixmap.height,
                "renderScale": render_scale,
                "dataUrl": "data:image/jpeg;base64," + base64.b64encode(preview_image).decode("ascii"),
                "hasLock": lock_info["hasLock"],
                "canRemove": lock_info["canRemove"],
                "lockStatus": lock_info["lockStatus"],
                "restrictions": lock_info["restrictions"],
                "info": lock_info["info"],
            }
        finally:
            page = None
            document.close()

    elif mode == "hardWatermark":
        document, page, selected_page = open_pdf_preview_page(input_path, password, page_number)
        try:
            cleanup_options = hard_watermark_options(options)
            skip_pages = resolve_hard_watermark_skip_pages(options, input_path)
            scale = cleanup_options["dpi"] / 72
            fallback_matrix = fitz.Matrix(scale, scale)
            matrix = native_scan_page_matrix(page) or fallback_matrix
            pixmap = page.get_pixmap(matrix=matrix, alpha=False, colorspace=fitz.csRGB)
            if selected_page in skip_pages:
                cleaned = pixmap
                removed_pixels = 0
                info = f"第 {selected_page + 1} 页已设为跳过去硬水印（将完整保留原页）"
                skipped = True
            else:
                hw_stats = {}
                cleaned, removed_pixels = clean_hard_watermark_pixels(
                    pixmap,
                    cleanup_options,
                    page_index=selected_page,
                    stats_out=hw_stats,
                    source_file_path=input_path,
                )
                info = format_hard_watermark_preview_info(
                    cleanup_options,
                    removed_pixels,
                    hw_stats,
                    is_pipeline=False,
                )
                skipped = False
            preview_image, out_w, out_h = encode_preview_jpeg(cleaned)
            return {
                "ok": True,
                "page": selected_page,
                "pageCount": document.page_count,
                "width": out_w,
                "height": out_h,
                "renderScale": matrix.a,
                "removedPixels": removed_pixels,
                "skipped": skipped,
                "info": info,
                "dataUrl": "data:image/jpeg;base64," + base64.b64encode(preview_image).decode("ascii"),
            }
        finally:
            document.close()

    elif mode == "annotations":
        document = fitz.open(input_path)
        try:
            if document.needs_pass and not document.authenticate(password or ""):
                raise RuntimeError("PDF 已加密，打开密码不正确或未提供")
            if document.page_count == 0:
                raise RuntimeError("PDF 没有可预览页面")
            selected_page = max(0, min(int(page_number or 0), document.page_count - 1))

            removed_annots = 0
            for p in document:
                for annot in list(p.annots() or []):
                    p.delete_annot(annot)
                    removed_annots += 1

            clear_header = bool(options.get("clearHeaderText") or options.get("clearHeaderFooterText"))
            clear_footer = bool(options.get("clearFooterText") or options.get("clearHeaderFooterText"))
            if clear_header or clear_footer:
                remove_header_footer_text(
                    document,
                    clear_header,
                    clear_footer,
                    options.get("headerRange"),
                    options.get("footerRange"),
                )

            target_page = document[selected_page]
            page_pixels = target_page.rect.width * target_page.rect.height * PDF_PREVIEW_DISPLAY_SCALE ** 2
            render_scale = PDF_PREVIEW_DISPLAY_SCALE
            if page_pixels > PDF_PREVIEW_DISPLAY_MAX_PIXELS:
                render_scale *= (PDF_PREVIEW_DISPLAY_MAX_PIXELS / page_pixels) ** 0.5
            pixmap = target_page.get_pixmap(
                matrix=fitz.Matrix(render_scale, render_scale),
                alpha=False,
                colorspace=fitz.csRGB,
            )
            preview_image = pixmap.tobytes("jpeg", jpg_quality=PDF_PREVIEW_DISPLAY_JPEG_QUALITY)
            return {
                "ok": True,
                "page": selected_page,
                "pageCount": document.page_count,
                "width": pixmap.width,
                "height": pixmap.height,
                "renderScale": render_scale,
                "dataUrl": "data:image/jpeg;base64," + base64.b64encode(preview_image).decode("ascii"),
                "info": f"已清除 {removed_annots} 个批注/注释" + ("及指定页眉页脚内容" if (clear_header or clear_footer) else ""),
            }
        finally:
            document.close()

    elif mode == "watermark":
        remove_bg_images = options.get("removeBackgroundImages", True)
        selected_bg_ids = options.get("selectedBackgroundImageIds")
        bg_page_xrefs, _bg_info = collect_background_watermark_image_xrefs(input_path, password)
        target_bg_xrefs: set[int] = set()
        if selected_bg_ids is not None:
            allowed_bg_set = {int(x) for x in selected_bg_ids if str(x).isdigit() and int(x) > 0}
            target_bg_xrefs = {x for p, xrefs in bg_page_xrefs.items() for x in xrefs if x in allowed_bg_set}
        elif remove_bg_images:
            target_bg_xrefs = {x for p, xrefs in bg_page_xrefs.items() for x in xrefs}

        intermediate_bytes = None
        if target_bg_xrefs:
            doc_bg = fitz.open(input_path)
            try:
                if doc_bg.needs_pass and password:
                    doc_bg.authenticate(password)
                clean_background_watermark_images_in_doc(doc_bg, target_bg_xrefs)
                buf = io.BytesIO()
                doc_bg.save(buf, garbage=3, deflate=True)
                intermediate_bytes = buf.getvalue()
            finally:
                doc_bg.close()

        reader_source = io.BytesIO(intermediate_bytes) if intermediate_bytes else input_path
        reader = open_reader(reader_source, password)
        page_count = len(reader.pages)
        if page_count == 0:
            raise RuntimeError("PDF 没有可预览页面")
        selected_page = max(0, min(int(page_number or 0), page_count - 1))

        layer_names = collect_soft_watermark_properties(reader, [])
        if options.get("selectedOcgLayers") is not None:
            layer_names = {n for n in layer_names if n in set(options["selectedOcgLayers"])}

        footer_image_xrefs = collect_repeated_footer_image_xrefs(input_path, password)
        if options.get("selectedFooterImageXrefs") is not None:
            allowed_footer_set = set(options["selectedFooterImageXrefs"])
            footer_image_xrefs = {p: {x for x in xrefs if x in allowed_footer_set} for p, xrefs in footer_image_xrefs.items()}
        elif not options.get("removeFooterImages", True):
            footer_image_xrefs = {}

        remove_non_primary_images = bool(options.get("removeNonPrimaryImages"))
        selected_specific_xrefs = resolve_selected_image_xrefs(input_path, password, options)
        has_specific_selection = (selected_specific_xrefs is not None)
        primary_image_xrefs = collect_primary_page_image_xrefs(input_path, password) if (remove_non_primary_images and not has_specific_selection) else {}

        writer = PdfWriter()
        removed_content = 0
        for p_idx, p in enumerate(reader.pages):
            names_by_xref = page_xobject_names_by_xref(p)
            footer_image_names = {names_by_xref[xref] for xref in footer_image_xrefs.get(p_idx, set()) if xref in names_by_xref}
            removable_image_names = set()
            if has_specific_selection:
                removable_image_names = {
                    names_by_xref[xref]
                    for xref in selected_specific_xrefs
                    if xref in names_by_xref
                }
            elif remove_non_primary_images:
                primary_xref = primary_image_xrefs.get(p_idx)
                if primary_xref is not None and primary_xref in names_by_xref:
                    primary_name = names_by_xref[primary_xref]
                    removable_image_names = page_image_xobject_names(p) - {primary_name}
            if filter_content_watermarks(p, layer_names, footer_image_names, removable_image_names, options):
                removed_content += 1
            writer.add_page(p)

        if removed_content > 0:
            buf = io.BytesIO()
            writer.write(buf)
            buf.seek(0)
            doc = fitz.open("pdf", buf.read())
            try:
                page = doc[selected_page]
                page_pixels = page.rect.width * page.rect.height * PDF_PREVIEW_DISPLAY_SCALE ** 2
                render_scale = PDF_PREVIEW_DISPLAY_SCALE
                if page_pixels > PDF_PREVIEW_DISPLAY_MAX_PIXELS:
                    render_scale *= (PDF_PREVIEW_DISPLAY_MAX_PIXELS / page_pixels) ** 0.5
                pixmap = page.get_pixmap(
                    matrix=fitz.Matrix(render_scale, render_scale),
                    alpha=False,
                    colorspace=fitz.csRGB,
                )
                preview_image = pixmap.tobytes("jpeg", jpg_quality=PDF_PREVIEW_DISPLAY_JPEG_QUALITY)
                return {
                    "ok": True,
                    "page": selected_page,
                    "pageCount": page_count,
                    "width": pixmap.width,
                    "height": pixmap.height,
                    "renderScale": render_scale,
                    "dataUrl": "data:image/jpeg;base64," + base64.b64encode(preview_image).decode("ascii"),
                    "info": "已成功移除浮水印图层/对象",
                }
            finally:
                doc.close()

        if intermediate_bytes:
            doc = fitz.open("pdf", intermediate_bytes)
            try:
                page = doc[selected_page]
                page_pixels = page.rect.width * page.rect.height * PDF_PREVIEW_DISPLAY_SCALE ** 2
                render_scale = PDF_PREVIEW_DISPLAY_SCALE
                if page_pixels > PDF_PREVIEW_DISPLAY_MAX_PIXELS:
                    render_scale *= (PDF_PREVIEW_DISPLAY_MAX_PIXELS / page_pixels) ** 0.5
                pixmap = page.get_pixmap(
                    matrix=fitz.Matrix(render_scale, render_scale),
                    alpha=False,
                    colorspace=fitz.csRGB,
                )
                preview_image = pixmap.tobytes("jpeg", jpg_quality=PDF_PREVIEW_DISPLAY_JPEG_QUALITY)
                return {
                    "ok": True,
                    "page": selected_page,
                    "pageCount": page_count,
                    "width": pixmap.width,
                    "height": pixmap.height,
                    "renderScale": render_scale,
                    "dataUrl": "data:image/jpeg;base64," + base64.b64encode(preview_image).decode("ascii"),
                    "info": "已成功移除平铺背景底图/底纹水印",
                }
            finally:
                doc.close()

        doc = fitz.open(input_path)
        try:
            if doc.needs_pass and not doc.authenticate(password or ""):
                raise RuntimeError("PDF 已加密，打开密码不正确或未提供")
            removed_annots = 0
            if options.get("removeWatermarkAnnots", True):
                selected_annot_ids = options.get("selectedWatermarkAnnotIds")
                selected_annot_set = set(selected_annot_ids) if selected_annot_ids is not None else None
                for p_idx, p in enumerate(doc):
                    for annot_idx, annot in enumerate(list(p.annots() or [])):
                        annot_id = f"annot_{p_idx}_{annot_idx}"
                        if selected_annot_set is not None and annot_id not in selected_annot_set:
                            continue
                        content = (annot.info or {}).get("content", "")
                        title = (annot.info or {}).get("title", "")
                        annot_type = str(annot.type[1] if annot.type else "")
                        if any(text_matches_hints(value, list(WATERMARK_HINTS)) for value in (content, title, annot_type)):
                            p.delete_annot(annot)
                            removed_annots += 1
            page = doc[selected_page]
            page_pixels = page.rect.width * page.rect.height * PDF_PREVIEW_DISPLAY_SCALE ** 2
            render_scale = PDF_PREVIEW_DISPLAY_SCALE
            if page_pixels > PDF_PREVIEW_DISPLAY_MAX_PIXELS:
                render_scale *= (PDF_PREVIEW_DISPLAY_MAX_PIXELS / page_pixels) ** 0.5
            pixmap = page.get_pixmap(
                matrix=fitz.Matrix(render_scale, render_scale),
                alpha=False,
                colorspace=fitz.csRGB,
            )
            preview_image = pixmap.tobytes("jpeg", jpg_quality=PDF_PREVIEW_DISPLAY_JPEG_QUALITY)
            if removed_annots > 0:
                info = f"已移除 {removed_annots} 个水印注释对象"
                warning = ""
            else:
                info = "未发现可安全自动移除的软水印"
                warning = "此页面未检测到可自动去除的软水印/浮水印图层。如果水印已与正文压平为图片，请切换至【去硬水印】功能。"
            return {
                "ok": True,
                "page": selected_page,
                "pageCount": doc.page_count,
                "width": pixmap.width,
                "height": pixmap.height,
                "renderScale": render_scale,
                "dataUrl": "data:image/jpeg;base64," + base64.b64encode(preview_image).decode("ascii"),
                "info": info,
                "warning": warning,
            }
        finally:
            doc.close()
    else:
        raise RuntimeError(f"不支持的效果预览模式：{mode}")


def run_pipeline_file_job(
    file_path: str,
    output_path: str,
    password: str,
    options: dict,
    modes: list[str],
    page_progress=None,
) -> dict:
    options = options or {}
    active_modes = [m for m in PIPELINE_ORDER if m in modes]
    if not active_modes:
        raise RuntimeError("请至少选择一个处理功能")

    is_multi = len(active_modes) > 1
    step_results = []
    current_file = file_path
    current_password = password
    modified_by_any = False

    with tempfile.TemporaryDirectory(prefix="pdf_pipe_", ignore_cleanup_errors=True) as tmp_dir:
        for idx, mode in enumerate(active_modes):
            step_output = os.path.join(tmp_dir, f"step_{idx}.pdf")
            if mode == "unlock":
                convert_screens = bool(options.get("convertScreenAnnotations", True))
                delete_signatures = bool(options.get("deleteAllSignatures", False))
                removed_signatures, converted_screens = remove_edit_lock(
                    current_file,
                    step_output,
                    current_password,
                    convert_screens=convert_screens,
                    delete_signatures=delete_signatures,
                )
                current_file = step_output
                current_password = ""
                modified_by_any = True
                details = []
                if removed_signatures:
                    if delete_signatures:
                        details.append(f"已删除 {removed_signatures} 处签名")
                    else:
                        details.append("已移除签名锁定")
                if converted_screens:
                    details.append(f"转换 {converted_screens} 个 Screen 注释")
                step_results.append("已解除权限锁" + (f"（{'，'.join(details)}）" if details else ""))

            elif mode == "watermark":
                try:
                    non_primary_image_pages = remove_soft_watermark(
                        current_file, step_output, current_password, options, page_progress=page_progress
                    )
                    current_file = step_output
                    modified_by_any = True
                    msg = "已清理软水印"
                    if options.get("removeWatermarkTextLayer") or options.get("removeTextLayer"):
                        msg += "（已清理水印文本层）"
                    if options.get("removeNonPrimaryImages") and non_primary_image_pages:
                        msg += f"（{non_primary_image_pages} 页已删除非主体图片）"
                    step_results.append(msg)
                except RuntimeError as exc:
                    err_msg = str(exc)
                    if "未发现可安全自动移除的浮水印" in err_msg:
                        if not is_multi:
                            raise
                    else:
                        raise

            elif mode == "annotations":
                try:
                    removed_annots, removed_hf = remove_all_annotations(
                        current_file, step_output, current_password, options, page_progress=page_progress
                    )
                    current_file = step_output
                    modified_by_any = True
                    details = []
                    if removed_annots:
                        details.append(f"清理 {removed_annots} 个注释")
                    if removed_hf:
                        details.append(f"清理 {removed_hf} 处页眉页脚")
                    step_results.append("，".join(details) if details else "已清理注释")
                except RuntimeError as exc:
                    err_msg = str(exc)
                    if "未发现可清理的 PDF 注释或页眉页脚文字" in err_msg:
                        if not is_multi:
                            raise
                    else:
                        raise

            elif mode == "hardWatermark":
                try:
                    native_pages, fallback_pages, fallback_dpi = remove_hard_watermark(
                        current_file,
                        step_output,
                        current_password,
                        options,
                        page_progress,
                        source_file_path=file_path,
                    )
                    current_file = step_output
                    modified_by_any = True
                    skip_pages_count = len(resolve_hard_watermark_skip_pages(options, file_path))
                    if options.get("hardWatermarkAiEnabled"):
                        msg = "已使用 AI 修复清理硬水印"
                        if options.get("hardWatermarkLevelsEnabled"):
                            msg += "（联合色阶差）"
                    elif options.get("hardWatermarkColors"):
                        msg = f"已按 {len(options['hardWatermarkColors'])} 个分析色阶清理硬水印"
                    else:
                        msg = "已按色阶差清理硬水印"
                    if native_pages:
                        msg += f"（{native_pages} 页保持原图分辨率）"
                    if skip_pages_count:
                        msg += f"，已跳过 {skip_pages_count} 页"
                    step_results.append(msg)
                except RuntimeError as exc:
                    err_msg = str(exc)
                    if "未发现符合阈值的浅色硬水印像素" in err_msg or "所有页面均已设为跳过" in err_msg or "未检测到有效涂抹区域" in err_msg:
                        if not is_multi:
                            raise
                    else:
                        raise

        Path(output_path).parent.mkdir(parents=True, exist_ok=True)
        if not modified_by_any or current_file == file_path:
            shutil.copyfile(file_path, output_path)
            final_message = "已完成处理（未检测到需要清理的水印或注释）"
        else:
            shutil.copyfile(current_file, output_path)
            final_message = "；".join(step_results) if step_results else "已完成处理"

        return Result(file_path, True, output_path, final_message).__dict__


def run_pipeline_batch(modes, files, output_dir, options, progress_callback, input_callback):
    total_files = len(files)
    results = [None] * total_files
    jobs = []
    reserved_paths = set()
    replace_jobs = {}

    replace_original = bool(options.get("replaceOriginal", False))
    preserve_dir_structure = bool(options.get("preserveDirStructure", False))
    append_suffix = bool(options.get("appendSuffix", True))

    subfolder_map = get_output_subfolder_map(files) if (preserve_dir_structure and not replace_original) else {}

    suffix_map = {
        "watermark": "-watermark-removed",
        "annotations": "-annotations-removed",
        "unlock": "-unlocked",
        "hardWatermark": "-hard-watermark-removed",
    }
    if len(modes) == 1:
        default_suffix = suffix_map.get(modes[0], "-processed")
    else:
        default_suffix = "-processed"

    def emit_result(index, item, skipped=False):
        results[index] = item
        if progress_callback:
            progress_callback({
                "file": files[index],
                "status": "completed" if item.get("ok") or skipped else "failed",
                "index": index,
                "total": total_files,
                "item": item,
            })

    for index, file_path in enumerate(files):
        try:
            if not os.path.isfile(file_path):
                raise RuntimeError("文件不存在")
            source_password, skipped = resolve_source_password(
                file_path,
                source_password_for_file(options, file_path),
                input_callback,
            )
            if skipped:
                emit_result(
                    index,
                    Result(file_path, False, "", "已跳过：需要打开密码").__dict__,
                    skipped=True,
                )
                continue
            target_output_file = options.get("targetOutputFile")
            if len(files) == 1 and target_output_file:
                output_path = str(Path(target_output_file).resolve())
                Path(os.path.dirname(output_path)).mkdir(parents=True, exist_ok=True)
            elif replace_original:
                source_dir = str(Path(file_path).parent)
                temp_tag = f".tmp_replace_{os.getpid()}_{uuid.uuid4().hex[:6]}"
                output_path = safe_output_path(file_path, source_dir, temp_tag, reserved_paths)
                replace_jobs[output_path] = file_path
            else:
                subfolder = subfolder_map.get(file_path, "")
                target_dir = os.path.join(output_dir, subfolder) if subfolder else output_dir
                suffix = default_suffix if append_suffix else ""
                output_path = safe_output_path(file_path, target_dir, suffix, reserved_paths)
            jobs.append((index, file_path, output_path, source_password))
        except Exception as exc:
            emit_result(index, Result(file_path, False, "", str(exc)).__dict__)

    if not jobs:
        return {"ok": True, "items": results}

    if len(jobs) == 1:
        index, file_path, output_path, source_password = jobs[0]
        if progress_callback:
            progress_callback({
                "file": file_path,
                "status": "processing",
                "index": index,
                "total": total_files,
            })

        def emit_single_pipeline_progress(page_number, page_total):
            if progress_callback:
                progress_callback({
                    "file": file_path,
                    "status": "processing",
                    "index": index,
                    "total": total_files,
                    "page": page_number,
                    "pageTotal": page_total,
                })

        try:
            item = run_pipeline_file_job(
                file_path,
                output_path,
                source_password,
                options,
                modes,
                page_progress=emit_single_pipeline_progress,
            )
        except Exception as exc:
            item = Result(file_path, False, "", str(exc)).__dict__

        if replace_original and output_path in replace_jobs:
            orig_path = replace_jobs[output_path]
            if item.get("ok"):
                try:
                    os.replace(output_path, orig_path)
                    item["output"] = orig_path
                except Exception as replace_err:
                    item["ok"] = False
                    item["message"] = f"替换原文件失败：{replace_err}"
            else:
                try:
                    os.unlink(output_path)
                except Exception:
                    pass

        emit_result(index, item)
        return {"ok": True, "items": results}

    if "hardWatermark" in modes and options.get("hardWatermarkAiEnabled"):
        concurrency = 1
    else:
        concurrency = min(DEFAULT_CONCURRENCY, len(jobs) or 1)
    next_job = 0
    active = {}
    try:
        with ProcessPoolExecutor(max_workers=concurrency) as executor:
            while next_job < len(jobs) or active:
                while next_job < len(jobs) and len(active) < concurrency:
                    index, file_path, output_path, source_password = jobs[next_job]
                    future = executor.submit(
                        run_pipeline_file_job,
                        file_path,
                        output_path,
                        source_password,
                        options,
                        modes,
                    )
                    active[future] = (index, file_path, output_path)
                    next_job += 1
                    if progress_callback:
                        progress_callback({
                            "file": file_path,
                            "status": "processing",
                            "index": index,
                            "total": total_files,
                        })

                completed, _ = wait(active, return_when=FIRST_COMPLETED)
                for future in completed:
                    index, file_path, output_path = active.pop(future)
                    try:
                        item = future.result()
                    except Exception as exc:
                        item = Result(file_path, False, "", str(exc)).__dict__

                    if replace_original and output_path in replace_jobs:
                        orig_path = replace_jobs[output_path]
                        if item.get("ok"):
                            try:
                                os.replace(output_path, orig_path)
                                item["output"] = orig_path
                            except Exception as replace_err:
                                item["ok"] = False
                                item["message"] = f"替换原文件失败：{replace_err}"
                                if os.path.exists(output_path):
                                    try:
                                        os.unlink(output_path)
                                    except Exception:
                                        pass
                        else:
                            if os.path.exists(output_path):
                                try:
                                    os.unlink(output_path)
                                except Exception:
                                    pass

                    emit_result(index, item)
    finally:
        if replace_original:
            for temp_path in replace_jobs:
                if os.path.exists(temp_path):
                    try:
                        os.unlink(temp_path)
                    except Exception:
                        pass

    return {"ok": True, "items": results}


def run_generic_batch(mode, files, output_dir, options, progress_callback, input_callback):
    total_files = len(files)
    results = [None] * total_files
    jobs = []
    reserved_paths = set()
    replace_jobs = {}

    replace_original = bool(options.get("replaceOriginal", False))
    preserve_dir_structure = bool(options.get("preserveDirStructure", False))
    append_suffix = bool(options.get("appendSuffix", True))

    subfolder_map = get_output_subfolder_map(files) if (preserve_dir_structure and not replace_original) else {}

    suffix_map = {
        "watermark": "-watermark-removed",
        "annotations": "-annotations-removed",
        "unlock": "-unlocked",
    }
    job_fn_map = {
        "watermark": remove_watermark_job,
        "annotations": remove_annotations_job,
        "unlock": remove_edit_lock_job,
    }

    def emit_result(index, item, skipped=False):
        results[index] = item
        if progress_callback:
            progress_callback({
                "file": files[index],
                "status": "completed" if item.get("ok") or skipped else "failed",
                "index": index,
                "total": total_files,
                "item": item,
            })

    for index, file_path in enumerate(files):
        try:
            if not os.path.isfile(file_path):
                raise RuntimeError("文件不存在")
            source_password, skipped = resolve_source_password(
                file_path,
                source_password_for_file(options, file_path),
                input_callback,
            )
            if skipped:
                emit_result(
                    index,
                    Result(file_path, False, "", "已跳过：需要打开密码").__dict__,
                    skipped=True,
                )
                continue
            target_output_file = options.get("targetOutputFile")
            if len(files) == 1 and target_output_file:
                output_path = str(Path(target_output_file).resolve())
                Path(os.path.dirname(output_path)).mkdir(parents=True, exist_ok=True)
            elif replace_original:
                source_dir = str(Path(file_path).parent)
                temp_tag = f".tmp_replace_{os.getpid()}_{uuid.uuid4().hex[:6]}"
                output_path = safe_output_path(file_path, source_dir, temp_tag, reserved_paths)
                replace_jobs[output_path] = file_path
            else:
                subfolder = subfolder_map.get(file_path, "")
                target_dir = os.path.join(output_dir, subfolder) if subfolder else output_dir
                suffix = suffix_map.get(mode, "-processed") if append_suffix else ""
                output_path = safe_output_path(file_path, target_dir, suffix, reserved_paths)
            jobs.append((index, file_path, output_path, source_password))
        except Exception as exc:
            emit_result(index, Result(file_path, False, "", str(exc)).__dict__)

    if not jobs:
        return {"ok": True, "items": results}

    runner = job_fn_map[mode]
    if len(jobs) == 1:
        index, file_path, output_path, source_password = jobs[0]
        if progress_callback:
            progress_callback({
                "file": file_path,
                "status": "processing",
                "index": index,
                "total": total_files,
            })

        def emit_single_generic_progress(page_number, page_total):
            if progress_callback:
                progress_callback({
                    "file": file_path,
                    "status": "processing",
                    "index": index,
                    "total": total_files,
                    "page": page_number,
                    "pageTotal": page_total,
                })

        try:
            import inspect
            sig = inspect.signature(runner)
            if "page_progress" in sig.parameters:
                item = runner(
                    file_path,
                    output_path,
                    source_password,
                    options,
                    page_progress=emit_single_generic_progress,
                )
            else:
                item = runner(file_path, output_path, source_password, options)
        except Exception as exc:
            item = Result(file_path, False, "", str(exc)).__dict__

        if replace_original and output_path in replace_jobs:
            orig_path = replace_jobs[output_path]
            if item.get("ok"):
                try:
                    os.replace(output_path, orig_path)
                    item["output"] = orig_path
                except Exception as replace_err:
                    item["ok"] = False
                    item["message"] = f"替换原文件失败：{replace_err}"
            else:
                try:
                    os.unlink(output_path)
                except Exception:
                    pass

        emit_result(index, item)
        return {"ok": True, "items": results}

    concurrency = min(DEFAULT_CONCURRENCY, len(jobs) or 1)
    next_job = 0
    active = {}
    try:
        with ProcessPoolExecutor(max_workers=concurrency) as executor:
            while next_job < len(jobs) or active:
                while next_job < len(jobs) and len(active) < concurrency:
                    index, file_path, output_path, source_password = jobs[next_job]
                    future = executor.submit(
                        runner,
                        file_path,
                        output_path,
                        source_password,
                        options,
                    )
                    active[future] = (index, file_path, output_path)
                    next_job += 1
                    if progress_callback:
                        progress_callback({
                            "file": file_path,
                            "status": "processing",
                            "index": index,
                            "total": total_files,
                        })

                completed, _ = wait(active, return_when=FIRST_COMPLETED)
                for future in completed:
                    index, file_path, output_path = active.pop(future)
                    try:
                        item = future.result()
                    except Exception as exc:
                        item = Result(file_path, False, "", str(exc)).__dict__

                    if replace_original and output_path in replace_jobs:
                        orig_path = replace_jobs[output_path]
                        if item.get("ok"):
                            try:
                                os.replace(output_path, orig_path)
                                item["output"] = orig_path
                            except Exception as replace_err:
                                item["ok"] = False
                                item["message"] = f"替换原文件失败：{replace_err}"
                                if os.path.exists(output_path):
                                    try:
                                        os.unlink(output_path)
                                    except Exception:
                                        pass
                        else:
                            if os.path.exists(output_path):
                                try:
                                    os.unlink(output_path)
                                except Exception:
                                    pass

                    emit_result(index, item)
    finally:
        if replace_original:
            for temp_path in replace_jobs:
                if os.path.exists(temp_path):
                    try:
                        os.unlink(temp_path)
                    except Exception:
                        pass

    return {"ok": True, "items": results}


def run_unlock_batch(files, output_dir, options, progress_callback, input_callback):
    return run_generic_batch("unlock", files, output_dir, options, progress_callback, input_callback)


def run(payload, progress_callback=None, input_callback=None):
    mode = payload.get("mode")
    if mode == "unload-lama":
        return unload_lama_sessions()
    if mode == "recover-password":
        # 找回口令不产生输出文件，也不需要输出目录，故在通用批处理校验之前处理。
        return recover_pdf_password(
            payload.get("file") or "",
            payload.get("options") or {},
            progress_callback,
        )
    if mode == "check-password":
        options = payload.get("options") or {}
        return check_pdf_password(
            payload.get("file") or "",
            options.get("sourcePassword", ""),
        )
    if mode == "encryption-info":
        info = describe_pdf_encryption(payload.get("file") or "")
        return {"ok": True, "encryption": info}
    if mode == "preview":
        return render_pdf_preview(
            payload.get("file") or "",
            (payload.get("options") or {}).get("sourcePassword", ""),
            payload.get("page", 0),
        )
    if mode == "preview-region":
        options = payload.get("options") or {}
        return render_pdf_preview_region(
            payload.get("file") or "",
            options.get("sourcePassword", ""),
            payload.get("page", 0),
            options,
        )
    if mode == "analyze-watermark-colors":
        options = payload.get("options") or {}
        return analyze_watermark_colors(
            payload.get("file") or "",
            options.get("sourcePassword", ""),
            payload.get("page", 0),
            options,
        )
    if mode == "analyze-soft-watermark-targets":
        options = payload.get("options") or {}
        return analyze_soft_watermark_targets(
            payload.get("file") or "",
            options.get("sourcePassword", ""),
            payload.get("page", 0),
            options,
        )
    if mode == "extract-non-primary-images":
        options = payload.get("options") or {}
        return extract_non_primary_images(
            payload.get("file") or "",
            options.get("sourcePassword", ""),
            payload.get("page", 0),
        )
    if mode == "preview-effect":
        options = payload.get("options") or {}
        return render_pdf_preview_effect(
            payload.get("file") or "",
            options.get("sourcePassword", ""),
            payload.get("page", 0),
            payload.get("processMode") or options.get("processMode") or "watermark",
            options,
        )
    files = payload.get("files") or []
    output_dir = payload.get("outputDir") or ""
    options = payload.get("options") or {}
    replace_original = bool(options.get("replaceOriginal", False))
    preserve_dir_structure = bool(options.get("preserveDirStructure", False))
    append_suffix = bool(options.get("appendSuffix", True))
    target_output_file = options.get("targetOutputFile")
    if not files:
        raise RuntimeError("请选择至少一个 PDF 文件")
    if not output_dir and not replace_original and not (len(files) == 1 and target_output_file):
        raise RuntimeError("请选择输出目录")

    modes = payload.get("modes")
    if (modes and isinstance(modes, list) and len(modes) > 0) or mode == "pipeline":
        pipeline_modes = modes if (modes and isinstance(modes, list) and len(modes) > 0) else (options.get("modes") or ["unlock"])
        return run_pipeline_batch(
            pipeline_modes,
            files,
            output_dir,
            options,
            progress_callback,
            input_callback,
        )

    if mode in ("unlock", "watermark", "annotations"):
        return run_generic_batch(
            mode,
            files,
            output_dir,
            options,
            progress_callback,
            input_callback,
        )

    results = []
    total_files = len(files)
    subfolder_map = get_output_subfolder_map(files) if (preserve_dir_structure and not replace_original) else {}
    reserved_paths = set()
    for index, file_path in enumerate(files):
        output = None
        if progress_callback:
            progress_callback({
                "file": file_path,
                "status": "processing",
                "index": index,
                "total": total_files,
            })
        try:
            if not os.path.isfile(file_path):
                raise RuntimeError("文件不存在")
            source_password, skipped = resolve_source_password(
                file_path,
                source_password_for_file(options, file_path),
                input_callback,
            )
            if skipped:
                item = Result(file_path, False, "", "已跳过：需要打开密码").__dict__
                results.append(item)
                if progress_callback:
                    progress_callback({
                        "file": file_path,
                        "status": "completed",
                        "index": index,
                        "total": total_files,
                        "item": item,
                    })
                continue
            if mode == "hardWatermark":
                if len(files) == 1 and target_output_file:
                    target_dir = os.path.dirname(target_output_file)
                    Path(target_dir).mkdir(parents=True, exist_ok=True)
                    output = target_output_file
                elif replace_original:
                    source_dir = str(Path(file_path).parent)
                    temp_tag = f".tmp_replace_{os.getpid()}_{uuid.uuid4().hex[:6]}"
                    output = safe_output_path(file_path, source_dir, temp_tag, reserved_paths)
                else:
                    subfolder = subfolder_map.get(file_path, "")
                    target_dir = os.path.join(output_dir, subfolder) if subfolder else output_dir
                    suffix = "-hard-watermark-removed" if append_suffix else ""
                    output = safe_output_path(file_path, target_dir, suffix, reserved_paths)

                def emit_page_progress(page_number, page_total):
                    if progress_callback:
                        progress_callback({
                            "file": file_path,
                            "status": "processing",
                            "index": index,
                            "total": total_files,
                            "page": page_number,
                            "pageTotal": page_total,
                        })

                native_resolution_pages, fallback_pages, fallback_dpi = remove_hard_watermark(
                    file_path,
                    output,
                    source_password,
                    options,
                    emit_page_progress,
                    source_file_path=file_path,
                )
                if replace_original:
                    os.replace(output, file_path)
                    final_output = file_path
                else:
                    final_output = output

                skip_pages_count = len(resolve_hard_watermark_skip_pages(options, file_path))
                if options.get("hardWatermarkAiEnabled"):
                    message = "已使用 AI 修复清理硬水印"
                    if options.get("hardWatermarkLevelsEnabled"):
                        message += "（联合色阶差）"
                elif options.get("hardWatermarkColors"):
                    message = f"已按 {len(options['hardWatermarkColors'])} 个分析色阶清理硬水印"
                else:
                    message = "已按色阶差清理硬水印"
                if native_resolution_pages:
                    message += f"，{native_resolution_pages} 页保持原图分辨率"
                if fallback_pages:
                    message += f"，{fallback_pages} 页按 {fallback_dpi} DPI 处理"
                if skip_pages_count:
                    message += f"，已跳过 {skip_pages_count} 页"
                results.append(Result(file_path, True, final_output, message).__dict__)
            else:
                raise RuntimeError("未知处理模式")
        except Exception as exc:
            if replace_original and output and os.path.exists(output):
                try:
                    os.unlink(output)
                except Exception:
                    pass
            results.append(Result(file_path, False, "", str(exc)).__dict__)
        if progress_callback:
            item = results[-1]
            progress_callback({
                "file": file_path,
                "status": "completed" if item["ok"] else "failed",
                "index": index,
                "total": total_files,
                "item": item,
            })
    return {"ok": True, "items": results}


def daemon_main():
    while True:
        raw_line = sys.stdin.readline()
        if not raw_line:
            break
        line = raw_line.strip()
        if not line:
            continue
        req = None
        try:
            req = json.loads(line)
            req_id = req.get("id")
            payload = req.get("payload") if isinstance(req, dict) and "payload" in req else req

            def emit_progress(progress):
                print(json.dumps({"type": "progress", "id": req_id, "payload": progress}, ensure_ascii=True), flush=True)

            def request_password(request):
                print(json.dumps({"type": "password-required", "id": req_id, "payload": request}, ensure_ascii=True), flush=True)
                res_line = sys.stdin.readline()
                if not res_line:
                    return {"action": "skip"}
                try:
                    return json.loads(res_line)
                except Exception:
                    return {"action": "skip"}

            result = run(payload, emit_progress, request_password)
            print(json.dumps({"type": "response", "id": req_id, "payload": result}, ensure_ascii=True), flush=True)
        except Exception as exc:
            req_id = req.get("id") if isinstance(req, dict) else None
            print(json.dumps({"type": "response", "id": req_id, "payload": {"ok": False, "error": str(exc), "items": []}}, ensure_ascii=True), flush=True)


def main():
    if "--daemon" in sys.argv:
        daemon_main()
        return

    payload = json.loads(sys.stdin.readline() or "{}")
    try:
        if payload.get("streamProgress"):
            def emit_progress(progress):
                print(json.dumps({"type": "progress", "payload": progress}, ensure_ascii=True), flush=True)

            def request_password(request):
                print(json.dumps({"type": "password-required", "payload": request}, ensure_ascii=True), flush=True)
                response_line = sys.stdin.readline()
                if not response_line:
                    return {"action": "skip"}
                try:
                    return json.loads(response_line)
                except json.JSONDecodeError:
                    return {"action": "skip"}

            result = run(payload, emit_progress, request_password)
            print(json.dumps({"type": "result", "payload": result}, ensure_ascii=True), flush=True)
        else:
            print(json.dumps(run(payload), ensure_ascii=True))
    except Exception as exc:
        error_result = {"ok": False, "error": str(exc), "items": []}
        if payload.get("streamProgress"):
            print(json.dumps({"type": "result", "payload": error_result}, ensure_ascii=True), flush=True)
        else:
            print(json.dumps(error_result, ensure_ascii=True))


if __name__ == "__main__":
    import multiprocessing

    multiprocessing.freeze_support()
    main()
