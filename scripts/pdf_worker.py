import base64
import gc
import hashlib
import hmac
import io
import itertools
import json
import math
import multiprocessing
import os
import re
import struct
import sys
import tempfile
import time
from collections import Counter, OrderedDict
from concurrent.futures import FIRST_COMPLETED, ProcessPoolExecutor, as_completed, wait
from dataclasses import dataclass
from datetime import datetime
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
        # 仅解锁必须保持页面内容流原样无损：clean=True 或 garbage>=1 会触发 MuPDF 重洗页面内容流，
        # 导致将非规范嵌套（如 BT...ET 内嵌 q...cm...Q 平铺绘制）的后续文本/水印指令剥离到 BT 外而丢失。
        document.save(
            output_path,
            encryption=fitz.PDF_ENCRYPT_NONE,
            garbage=0,
            deflate=True,
            clean=False,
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
                    garbage=0,
                    deflate=True,
                    clean=False,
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
    "wm",
)

WATERMARK_STRUCTURAL_HINTS = (
    *WATERMARK_HINTS,
    "background",
)


def text_matches_hints(value: str, hints: list[str] | tuple[str, ...]) -> bool:
    lower = (value or "").lower()
    if not lower:
        return False
    for hint in hints:
        h = (hint or "").strip().lower()
        if not h:
            continue
        if len(h) <= 3 and h.isascii() and h.isalpha():
            if re.search(r"(?:^|[^a-z])" + re.escape(h) + r"(?:[^a-z]|$)", lower):
                return True
            if value and re.search(r"(?:^|[a-z0-9_/-])" + re.escape(h.capitalize()) + r"(?:[^a-z]|$)", value):
                return True
        elif h in lower:
            return True
    return False


def parse_soft_watermark_keywords(options: dict | None) -> list[str]:
    raw = (options or {}).get("softWatermarkKeywords")
    parts: list[str] = []
    if isinstance(raw, str):
        parts = re.split(r"[,，;\n\r]+", raw)
    elif isinstance(raw, (list, tuple, set)):
        for item in raw:
            if isinstance(item, str):
                parts.extend(re.split(r"[,，;\n\r]+", item))
            elif item is not None:
                parts.append(str(item))
    seen: set[str] = set()
    keywords: list[str] = []
    for part in parts:
        cleaned = part.strip()
        if not cleaned:
            continue
        key = cleaned.lower()
        if key not in seen:
            seen.add(key)
            keywords.append(cleaned)
    return keywords


def is_watermark_annotation(annot, extra_hints: list[str] | None = None) -> bool:
    info = annot.info or {}
    content = str(info.get("content", "") or "")
    title = str(info.get("title", "") or "")
    subject = str(info.get("subject", "") or "")
    annot_type = str(annot.type[1] if annot.type else "")
    if annot_type.lower() == "watermark":
        return True
    hints = [*WATERMARK_HINTS, *(extra_hints or [])]
    return any(text_matches_hints(value, hints) for value in (content, title, subject))


def operator_name(operator) -> str:
    return operator.decode("latin1") if isinstance(operator, bytes) else str(operator)


IDENTITY_MATRIX = (1.0, 0.0, 0.0, 1.0, 0.0, 0.0)


def build_operator_pair_map(operations: list) -> dict[int, int]:
    """Build an O(N) mapping of matching q->Q, BT->ET, and BDC/BMC->EMC indices."""
    pair_map: dict[int, int] = {}
    q_stack: list[int] = []
    bt_stack: list[int] = []
    mc_stack: list[int] = []
    for index, (_operands, operator) in enumerate(operations):
        op = operator_name(operator)
        if op == "q":
            q_stack.append(index)
        elif op == "Q":
            if q_stack:
                pair_map[q_stack.pop()] = index
        elif op == "BT":
            bt_stack.append(index)
        elif op == "ET":
            if bt_stack:
                pair_map[bt_stack.pop()] = index
        elif op in {"BDC", "BMC"}:
            mc_stack.append(index)
        elif op == "EMC":
            if mc_stack:
                pair_map[mc_stack.pop()] = index
    return pair_map


def _parse_matrix_operands(operands) -> tuple[float, float, float, float, float, float] | None:
    if not operands or len(operands) != 6:
        return None
    try:
        return (
            float(operands[0]),
            float(operands[1]),
            float(operands[2]),
            float(operands[3]),
            float(operands[4]),
            float(operands[5]),
        )
    except (TypeError, ValueError):
        return None


def _concat_ctm(
    cur: tuple[float, float, float, float, float, float],
    cm_vals: tuple[float, float, float, float, float, float],
) -> tuple[float, float, float, float, float, float]:
    """Concatenate PDF row-vector matrix: M' = cm_vals x cur."""
    a1, b1, c1, d1, e1, f1 = cm_vals
    a2, b2, c2, d2, e2, f2 = cur
    return (
        a1 * a2 + b1 * c2,
        a1 * b2 + b1 * d2,
        c1 * a2 + d1 * c2,
        c1 * b2 + d1 * d2,
        e1 * a2 + f1 * c2 + e2,
        e1 * b2 + f1 * d2 + f2,
    )


def _transform_point(ctm: tuple[float, float, float, float, float, float], x: float, y: float) -> tuple[float, float]:
    a, b, c, d, e, f = ctm
    return (a * x + c * y + e, b * x + d * y + f)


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
    content = ContentStream(None, page.pdf)
    content.operations = sanitized_operations
    stream = DecodedStreamObject()
    stream.set_data(content.get_data())
    try:
        encoded = stream.flate_encode()
    except Exception:
        encoded = stream
    if hasattr(page.pdf, "_add_object"):
        page[NameObject("/Contents")] = page.pdf._add_object(encoded)
    else:
        page[NameObject("/Contents")] = encoded


def collect_soft_watermark_properties(reader: PdfReader, extra_hints: list[str]) -> set[str]:
    hints = [*WATERMARK_STRUCTURAL_HINTS, *extra_hints]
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


def is_rotated_matrix(operands, min_angle_deg: float = 5.0) -> bool:
    parsed = _parse_matrix_operands(operands)
    if parsed is None:
        return False
    a, b, c, d, _e, _f = parsed
    norm1 = math.hypot(a, b)
    norm2 = math.hypot(c, d)
    if norm1 < 1e-6 or norm2 < 1e-6:
        return False
    sin_min = math.sin(math.radians(min_angle_deg))
    cos_max = math.cos(math.radians(min_angle_deg))
    r_a = abs(a) / norm1
    r_b = abs(b) / norm1
    r_c = abs(c) / norm2
    r_d = abs(d) / norm2
    return (sin_min <= r_b <= cos_max) and (sin_min <= r_c <= cos_max) and (r_a >= sin_min) and (r_d >= sin_min)


def is_light_watermark_fill_color(operands, op: str) -> bool | None:
    """Return True if op sets a light/pastel watermark fill color, False if op sets a non-light color, None if not a color op."""
    if op not in {"g", "rg", "k", "sc", "scn"}:
        return None
    if not operands:
        return False
    if op in {"sc", "scn"}:
        if any(isinstance(item, NameObject) or (isinstance(item, str) and item.startswith("/")) for item in operands):
            return False
        if len(operands) == 1:
            op = "g"
        elif len(operands) == 3:
            op = "rg"
        elif len(operands) == 4:
            op = "k"
        else:
            return False
    try:
        if op == "g":
            v = float(operands[0])
            return 0.65 <= v <= 0.985
        if op == "rg" and len(operands) >= 3:
            r, g, b = float(operands[0]), float(operands[1]), float(operands[2])
            lum = 0.299 * r + 0.587 * g + 0.114 * b
            return 0.70 <= lum <= 0.985 and min(r, g, b) >= 0.55
        if op == "k" and len(operands) >= 4:
            c, m, y, k_val = float(operands[0]), float(operands[1]), float(operands[2]), float(operands[3])
            r = (1.0 - c) * (1.0 - k_val)
            g = (1.0 - m) * (1.0 - k_val)
            b = (1.0 - y) * (1.0 - k_val)
            lum = 0.299 * r + 0.587 * g + 0.114 * b
            return 0.70 <= lum <= 0.985 and min(r, g, b) >= 0.55
    except (TypeError, ValueError):
        return False
    return False


def is_large_matrix(operands) -> bool:
    parsed = _parse_matrix_operands(operands)
    if parsed is None:
        return False
    a, b, c, d, _e, _f = parsed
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


def _normalize_wm_text(value: str) -> str:
    return re.sub(r"\s+", "", value or "").lower()


def _decode_pdf_text_piece(val) -> str:
    if isinstance(val, bytes):
        if val.startswith(b"\xfe\xff"):
            return val[2:].decode("utf-16-be", errors="ignore")
        return val.decode("latin1", errors="ignore")
    return str(val)


def _extract_text_from_operand(operands) -> str:
    if not operands:
        return ""
    val = operands[0]
    if isinstance(val, list):
        return "".join(_decode_pdf_text_piece(x) for x in val if isinstance(x, (str, bytes)))
    return _decode_pdf_text_piece(val)


def _build_resource_font_decoders(resource_owner) -> dict[str, tuple]:
    decoders: dict[str, tuple] = {}
    if resource_owner is None or not hasattr(resource_owner, "get"):
        return decoders
    try:
        resources = resolved_object(resource_owner.get("/Resources") or {})
        if not isinstance(resources, dict):
            return decoders
        fonts = resolved_object(resources.get("/Font") or {})
        if not isinstance(fonts, dict) or not fonts:
            return decoders
        from pypdf._cmap import build_char_map

        for font_name, font_ref in fonts.items():
            key = str(font_name)
            try:
                font_obj = resolved_object(font_ref)
                subtype = str(font_obj.get("/Subtype", "")) if isinstance(font_obj, dict) else ""
                enc_name = str(font_obj.get("/Encoding", "")) if isinstance(font_obj, dict) else ""
                cm = build_char_map(key, 1000, resource_owner)
                cm_enc = cm[2] if len(cm) > 2 else None
                map_dict = cm[3] if len(cm) > 3 else {}
                if isinstance(map_dict, dict) and len(map_dict) > 0:
                    decoders[key] = ("cmap", cm_enc, map_dict)
                elif subtype == "/Type0" and any(t in enc_name for t in ("UTF16", "UCS2")):
                    decoders[key] = ("utf16be", "utf-16-be", None)
                elif isinstance(cm_enc, dict) or (isinstance(cm_enc, str) and cm_enc):
                    decoders[key] = ("enc", cm_enc, None)
            except Exception:
                continue
    except Exception:
        pass
    return decoders


def _raw_bytes_from_text_piece(piece) -> bytes:
    if hasattr(piece, "original_bytes"):
        try:
            return bytes(piece.original_bytes)
        except Exception:
            pass
    if isinstance(piece, (bytes, bytearray)):
        return bytes(piece)
    return str(piece).encode("latin1", errors="ignore")


def _decode_text_operand_with_font(operands, font_decoder: tuple | None) -> str:
    fallback = _extract_text_from_operand(operands)
    if not operands or font_decoder is None:
        return fallback
    val = operands[0]
    pieces = [x for x in val if isinstance(x, (str, bytes))] if isinstance(val, list) else [val]
    raw_bytes = b"".join(_raw_bytes_from_text_piece(p) for p in pieces if not isinstance(p, (int, float)))
    if not raw_bytes:
        return fallback
    try:
        mode, cm_enc, map_dict = font_decoder
        decoded = ""
        if mode == "cmap" and isinstance(map_dict, dict):
            if isinstance(cm_enc, dict):
                intermediate = "".join(cm_enc.get(b, chr(b)) for b in raw_bytes)
            elif isinstance(cm_enc, str) and cm_enc and cm_enc != "charmap":
                intermediate = raw_bytes.decode(cm_enc, errors="ignore")
            else:
                intermediate = raw_bytes.decode("latin1", errors="ignore")
            decoded = "".join(str(map_dict.get(ch, ch)) for ch in intermediate)
        elif mode == "utf16be":
            decoded = raw_bytes.decode("utf-16-be", errors="ignore")
        elif mode == "enc":
            if isinstance(cm_enc, dict):
                decoded = "".join(cm_enc.get(b, chr(b)) for b in raw_bytes)
            elif isinstance(cm_enc, str) and cm_enc and cm_enc != "charmap":
                decoded = raw_bytes.decode(cm_enc, errors="ignore")
            else:
                decoded = fallback
        return decoded if decoded else fallback
    except Exception:
        return fallback


def _tokens_match_sample_norms(tokens: list[str], sample_norms: set[str]) -> bool:
    if not sample_norms:
        return False
    joined = _normalize_wm_text("".join(tokens))
    norm_tokens = [_normalize_wm_text(t) for t in tokens if _normalize_wm_text(t)]
    if joined:
        norm_tokens.append(joined)
    for tok in norm_tokens:
        if tok in sample_norms:
            return True
        for sample in sample_norms:
            if len(sample) >= 2 and len(tok) >= 2 and (sample in tok or tok in sample):
                return True
    return False


def _filter_text_blocks_by_samples(
    candidate_blocks: list[tuple[int, int, list[str]]],
    allowed_texts: list[str] | set[str] | None,
    all_sample_texts: list[str] | set[str] | None,
) -> list[tuple[int, int]]:
    if not candidate_blocks:
        return []
    if allowed_texts is None:
        return [(s, e) for s, e, _ in candidate_blocks]
    allowed_norms = {_normalize_wm_text(t) for t in allowed_texts if _normalize_wm_text(t)}
    if not allowed_norms:
        return []
    known_norms = {_normalize_wm_text(t) for t in (all_sample_texts or allowed_texts) if _normalize_wm_text(t)}
    if known_norms and not any(_tokens_match_sample_norms(toks, known_norms) for _, _, toks in candidate_blocks):
        return [(s, e) for s, e, _ in candidate_blocks]
    return [(s, e) for s, e, toks in candidate_blocks if _tokens_match_sample_norms(toks, allowed_norms)]


def _scan_faint_rotated_text_container(
    operations: list,
    start: int,
    end: int,
    low_alpha_states: set[str],
    init_alpha: bool,
    init_light: bool,
    init_ctm: tuple[float, float, float, float, float, float],
    init_font: str,
    init_font_size: float,
    font_decoders: dict[str, tuple] | None = None,
) -> dict | None:
    """Inspect operations[start..end] and return metrics if every text op is faint and rotated (and no Do appears)."""
    inner_stack: list[tuple[bool, bool, tuple[float, float, float, float, float, float], str, float]] = []
    in_alpha = init_alpha
    in_light = init_light
    in_ctm = init_ctm
    in_tm = IDENTITY_MATRIX
    in_font = init_font
    in_font_size = init_font_size

    total_text_ops = 0
    has_big_font = False
    has_short_text = False
    max_eff_font_size = 0.0
    raw_tokens: list[str] = []
    decoded_tokens: list[str] = []
    last_tx = 0.0
    last_ty = 0.0

    for cursor in range(start, end + 1):
        sub_operands, sub_operator = operations[cursor]
        sub_op = operator_name(sub_operator)
        if sub_op == "q":
            inner_stack.append((in_alpha, in_light, in_ctm, in_font, in_font_size))
        elif sub_op == "Q":
            if inner_stack:
                in_alpha, in_light, in_ctm, in_font, in_font_size = inner_stack.pop()
        elif sub_op == "gs":
            in_alpha = bool(sub_operands and str(sub_operands[0]) in low_alpha_states)
        elif (color_res := is_light_watermark_fill_color(sub_operands, sub_op)) is not None:
            in_light = color_res
        elif sub_op == "cm":
            parsed_m = _parse_matrix_operands(sub_operands)
            if parsed_m is not None:
                in_ctm = _concat_ctm(in_ctm, parsed_m)
        elif sub_op == "BT":
            in_tm = IDENTITY_MATRIX
        elif sub_op == "Tm":
            parsed_m = _parse_matrix_operands(sub_operands)
            if parsed_m is not None:
                in_tm = parsed_m
        elif sub_op in {"Td", "TD"} and len(sub_operands) >= 2:
            try:
                tx, ty = float(sub_operands[0]), float(sub_operands[1])
                in_tm = _concat_ctm(in_tm, (1.0, 0.0, 0.0, 1.0, tx, ty))
            except (TypeError, ValueError):
                pass
        elif sub_op == "Tf" and len(sub_operands) >= 2:
            in_font = str(sub_operands[0])
            try:
                in_font_size = abs(float(sub_operands[1]))
            except (TypeError, ValueError):
                in_font_size = 0.0
        elif sub_op == "Do":
            return None
        elif sub_op in {"Tj", "TJ", "'", '"'}:
            eff_ctm = _concat_ctm(in_ctm, in_tm)
            if not (in_alpha or in_light) or not is_rotated_matrix(eff_ctm):
                return None
            total_text_ops += 1
            eff_font_size = in_font_size * math.hypot(eff_ctm[2], eff_ctm[3]) if in_font_size > 0 else 0.0
            max_eff_font_size = max(max_eff_font_size, in_font_size, eff_font_size)
            if max(in_font_size, eff_font_size) >= 28:
                has_big_font = True
            if sub_op in {"Tj", "TJ"} and is_short_text_operand(sub_operands):
                has_short_text = True
            raw_tok = _extract_text_from_operand(sub_operands)
            dec_tok = _decode_text_operand_with_font(sub_operands, font_decoders.get(in_font)) if font_decoders else raw_tok
            if raw_tok or sub_operands:
                raw_tokens.append(raw_tok)
                decoded_tokens.append(dec_tok)
            last_tx = eff_ctm[4]
            last_ty = eff_ctm[5]

    if total_text_ops == 0:
        return None
    return {
        "total_text_ops": total_text_ops,
        "has_big_font": has_big_font,
        "has_short_text": has_short_text,
        "max_eff_font_size": max_eff_font_size,
        "raw_tokens": raw_tokens,
        "decoded_tokens": decoded_tokens,
        "tx": last_tx,
        "ty": last_ty,
    }


def collect_repeated_transparent_text_blocks(
    content,
    low_alpha_states: set[str],
    allowed_texts: list[str] | set[str] | None = None,
    all_sample_texts: list[str] | set[str] | None = None,
    pair_map: dict[int, int] | None = None,
    resource_owner=None,
) -> list[tuple[int, int]]:
    candidate_blocks: list[tuple[int, int, list[str]]] = []
    operations = content.operations
    if pair_map is None:
        pair_map = build_operator_pair_map(operations)
    font_decoders = _build_resource_font_decoders(resource_owner) if resource_owner is not None else {}

    outer_stack: list[tuple[bool, bool, tuple[float, float, float, float, float, float], str, float]] = []
    active_low_alpha = False
    active_light_color = False
    cur_ctm = IDENTITY_MATRIX
    active_font = ""
    active_font_size = 0.0
    index = 0

    while index < len(operations):
        operands, operator = operations[index]
        op = operator_name(operator)
        matched_end = None

        if op == "q":
            end = pair_map.get(index)
            if end is not None and end - index <= 40:
                scan = _scan_faint_rotated_text_container(
                    operations,
                    index,
                    end,
                    low_alpha_states,
                    active_low_alpha,
                    active_light_color,
                    cur_ctm,
                    active_font,
                    active_font_size,
                    font_decoders=font_decoders,
                )
                if scan is not None and scan["has_big_font"] and scan["has_short_text"]:
                    candidate_blocks.append((index, end, scan["decoded_tokens"]))
                    matched_end = end

        if matched_end is not None:
            index = matched_end + 1
            continue

        if op == "q":
            outer_stack.append((active_low_alpha, active_light_color, cur_ctm, active_font, active_font_size))
        elif op == "Q":
            if outer_stack:
                active_low_alpha, active_light_color, cur_ctm, active_font, active_font_size = outer_stack.pop()
            else:
                active_low_alpha = False
                active_light_color = False
                cur_ctm = IDENTITY_MATRIX
        elif op == "gs":
            active_low_alpha = bool(operands and str(operands[0]) in low_alpha_states)
        elif (color_res := is_light_watermark_fill_color(operands, op)) is not None:
            active_light_color = color_res
        elif op == "cm":
            parsed_m = _parse_matrix_operands(operands)
            if parsed_m is not None:
                cur_ctm = _concat_ctm(cur_ctm, parsed_m)
        elif op == "Tf" and len(operands) >= 2:
            active_font = str(operands[0])
            try:
                active_font_size = abs(float(operands[1]))
            except (TypeError, ValueError):
                active_font_size = 0.0
        index += 1

    if len(candidate_blocks) < 3:
        return []
    return _filter_text_blocks_by_samples(candidate_blocks, allowed_texts, all_sample_texts)


def collect_tiled_rotated_text_blocks(
    content,
    low_alpha_states: set[str],
    allowed_texts: list[str] | set[str] | None = None,
    all_sample_texts: list[str] | set[str] | None = None,
    pair_map: dict[int, int] | None = None,
    resource_owner=None,
) -> list[tuple[int, int]]:
    matched_blocks: list[tuple[int, int, list[str]]] = []
    operations = content.operations
    if pair_map is None:
        pair_map = build_operator_pair_map(operations)
    font_decoders = _build_resource_font_decoders(resource_owner) if resource_owner is not None else {}

    outer_stack: list[tuple[bool, bool, tuple[float, float, float, float, float, float], str, float]] = []
    active_low_alpha = False
    active_light_color = False
    cur_ctm = IDENTITY_MATRIX
    active_font = ""
    active_font_size = 0.0
    index = 0

    candidate_individual_blocks: list[tuple[int, int, list[str]]] = []

    while index < len(operations):
        operands, operator = operations[index]
        op = operator_name(operator)
        matched_candidate = False

        if op in {"q", "BT"}:
            end = pair_map.get(index)
            if end is not None:
                scan = _scan_faint_rotated_text_container(
                    operations,
                    index,
                    end,
                    low_alpha_states,
                    active_low_alpha,
                    active_light_color,
                    cur_ctm,
                    active_font,
                    active_font_size,
                    font_decoders=font_decoders,
                )
                if scan is not None:
                    tokens = scan["decoded_tokens"]
                    total_text_ops = scan["total_text_ops"]
                    if total_text_ops >= 3:
                        counts = Counter(tokens)
                        if any(c >= 2 for c in counts.values()):
                            matched_blocks.append((index, end, tokens))
                            index = end + 1
                            matched_candidate = True
                    if not matched_candidate and total_text_ops >= 1 and op == "q":
                        candidate_individual_blocks.append((index, end, tokens))
                    elif not matched_candidate and total_text_ops >= 1 and op == "BT":
                        candidate_individual_blocks.append((index, end, tokens))

        if matched_candidate:
            continue

        if op == "q":
            outer_stack.append((active_low_alpha, active_light_color, cur_ctm, active_font, active_font_size))
        elif op == "Q":
            if outer_stack:
                active_low_alpha, active_light_color, cur_ctm, active_font, active_font_size = outer_stack.pop()
            else:
                active_low_alpha = False
                active_light_color = False
                cur_ctm = IDENTITY_MATRIX
        elif op == "gs":
            active_low_alpha = bool(operands and str(operands[0]) in low_alpha_states)
        elif (color_res := is_light_watermark_fill_color(operands, op)) is not None:
            active_light_color = color_res
        elif op == "cm":
            parsed_m = _parse_matrix_operands(operands)
            if parsed_m is not None:
                cur_ctm = _concat_ctm(cur_ctm, parsed_m)
        elif op == "Tf" and len(operands) >= 2:
            active_font = str(operands[0])
            try:
                active_font_size = abs(float(operands[1]))
            except (TypeError, ValueError):
                active_font_size = 0.0
        index += 1

    if candidate_individual_blocks:
        deduped_individuals: list[tuple[int, int, list[str]]] = []
        covered_end = -1
        for s, e, toks in sorted(candidate_individual_blocks, key=lambda x: (x[0], -x[1])):
            if s <= covered_end:
                continue
            deduped_individuals.append((s, e, toks))
            covered_end = e
        all_tokens = [t for _, _, toks in deduped_individuals for t in toks]
        counts = Counter(all_tokens)
        for s, e, toks in deduped_individuals:
            if any(counts[t] >= 2 for t in toks) or len(deduped_individuals) >= 3:
                matched_blocks.append((s, e, toks))

    return _filter_text_blocks_by_samples(matched_blocks, allowed_texts, all_sample_texts)


def collect_single_rotated_faint_text_candidates(
    content,
    low_alpha_states: set[str],
    pair_map: dict[int, int] | None = None,
    resource_owner=None,
) -> list[dict]:
    """Collect candidate standalone faint+rotated text blocks (e.g. a single centered watermark per page)."""
    operations = content.operations
    if pair_map is None:
        pair_map = build_operator_pair_map(operations)
    font_decoders = _build_resource_font_decoders(resource_owner) if resource_owner is not None else {}

    outer_stack: list[tuple[bool, bool, tuple[float, float, float, float, float, float], str, float]] = []
    active_low_alpha = False
    active_light_color = False
    cur_ctm = IDENTITY_MATRIX
    active_font = ""
    active_font_size = 0.0
    candidates: list[dict] = []
    index = 0

    while index < len(operations):
        operands, operator = operations[index]
        op = operator_name(operator)
        matched_end = None

        if op in {"q", "BT"}:
            end = pair_map.get(index)
            if end is not None:
                scan = _scan_faint_rotated_text_container(
                    operations,
                    index,
                    end,
                    low_alpha_states,
                    active_low_alpha,
                    active_light_color,
                    cur_ctm,
                    active_font,
                    active_font_size,
                    font_decoders=font_decoders,
                )
                if scan is not None and scan["total_text_ops"] >= 1:
                    if scan["max_eff_font_size"] <= 0 or scan["max_eff_font_size"] >= 10.0:
                        display_text = "".join(scan["decoded_tokens"]).strip()
                        norm_text = _normalize_wm_text(display_text)
                        raw_text = re.sub(r"\s+", "", "".join(scan["raw_tokens"]))
                        sig = ""
                        if 1 <= len(norm_text) <= 60:
                            sig = f"t:{norm_text}"
                        elif 1 <= len(raw_text) <= 60:
                            pos_x = int(round(scan["tx"] / 25.0))
                            pos_y = int(round(scan["ty"] / 25.0))
                            sig = f"r:{raw_text}:{pos_x}:{pos_y}"
                        if sig:
                            candidates.append({
                                "range": (index, end),
                                "tokens": scan["decoded_tokens"],
                                "sig": sig,
                                "display_text": display_text or raw_text,
                            })
                            matched_end = end

        if matched_end is not None:
            index = matched_end + 1
            continue

        if op == "q":
            outer_stack.append((active_low_alpha, active_light_color, cur_ctm, active_font, active_font_size))
        elif op == "Q":
            if outer_stack:
                active_low_alpha, active_light_color, cur_ctm, active_font, active_font_size = outer_stack.pop()
            else:
                active_low_alpha = False
                active_light_color = False
                cur_ctm = IDENTITY_MATRIX
        elif op == "gs":
            active_low_alpha = bool(operands and str(operands[0]) in low_alpha_states)
        elif (color_res := is_light_watermark_fill_color(operands, op)) is not None:
            active_light_color = color_res
        elif op == "cm":
            parsed_m = _parse_matrix_operands(operands)
            if parsed_m is not None:
                cur_ctm = _concat_ctm(cur_ctm, parsed_m)
        elif op == "Tf" and len(operands) >= 2:
            active_font = str(operands[0])
            try:
                active_font_size = abs(float(operands[1]))
            except (TypeError, ValueError):
                active_font_size = 0.0
        index += 1

    return candidates


def _collect_single_rotated_sigs_in_owner(owner_obj, pdf, depth: int = 0, visited: set | None = None) -> set[str]:
    if visited is None:
        visited = set()
    marker = getattr(owner_obj, "indirect_reference", None)
    marker_key = getattr(marker, "idnum", None) if marker is not None else id(owner_obj)
    if marker_key in visited:
        return set()
    visited.add(marker_key)

    sigs: set[str] = set()
    try:
        raw_stream = owner_obj.get_contents() if hasattr(owner_obj, "get_contents") else owner_obj
        if raw_stream is not None:
            cs = ContentStream(raw_stream, pdf)
            low_alpha = low_alpha_graphics_states(owner_obj)
            pmap = build_operator_pair_map(cs.operations)
            for c in collect_single_rotated_faint_text_candidates(cs, low_alpha, pair_map=pmap, resource_owner=owner_obj):
                sigs.add(c["sig"])
    except Exception:
        pass

    if depth < 2:
        for _name, xo_ref in form_xobjects(owner_obj).items():
            xo = resolved_object(xo_ref)
            if isinstance(xo, dict) and str(xo.get("/Subtype", "")) == "/Form":
                sigs.update(_collect_single_rotated_sigs_in_owner(xo, pdf, depth + 1, visited))
    return sigs


def collect_cross_page_rotated_watermark_sigs(
    reader: PdfReader,
    sample_page_indices: list[int] | None = None,
) -> set[str]:
    total_pages = len(reader.pages)
    if total_pages < 2:
        return set()
    if total_pages <= 30:
        indices = list(range(total_pages))
    else:
        step = max(1, (total_pages - 1) // 23)
        index_set = set(range(0, total_pages, step))
        index_set.add(0)
        index_set.add(total_pages - 1)
        if sample_page_indices:
            for idx in sample_page_indices:
                if 0 <= idx < total_pages:
                    index_set.add(idx)
        indices = sorted(index_set)[:24]
        if len(indices) < 2 and total_pages >= 2:
            indices = [0, total_pages - 1]

    sig_page_counts: Counter = Counter()
    for p_idx in indices:
        page = reader.pages[p_idx]
        page_sigs = _collect_single_rotated_sigs_in_owner(page, reader, depth=0, visited=set())
        for sig in page_sigs:
            sig_page_counts[sig] += 1
    return {sig for sig, count in sig_page_counts.items() if count >= 2}


def has_watermark_artifact_metadata(
    operands,
    extra_hints: list[str] | None = None,
    properties: dict | None = None,
) -> bool:
    if not operands:
        return False
    tag = str(operands[0])
    if tag == "/Watermark":
        return True
    if tag != "/Artifact" or len(operands) < 2:
        return False
    props = operands[1]
    if isinstance(properties, dict) and isinstance(props, (str, NameObject)) and str(props).startswith("/"):
        prop_val = properties.get(NameObject(str(props))) or properties.get(str(props))
        if prop_val is not None:
            props = resolved_object(prop_val)
    if isinstance(props, dict):
        if str(props.get("/Subtype", "")) == "/Watermark" or str(props.get("/Type", "")) == "/Watermark":
            return True
    hints = [*WATERMARK_HINTS, *(extra_hints or [])]
    return text_matches_hints(str(props), hints)


def collect_layer_blocks(
    content,
    layer_names: set[str],
    pair_map: dict[int, int] | None = None,
) -> list[tuple[int, int]]:
    if not layer_names:
        return []
    blocks: list[tuple[int, int]] = []
    operations = content.operations
    if pair_map is None:
        pair_map = build_operator_pair_map(operations)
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
        end = pair_map.get(index)
        if end is not None:
            blocks.append(expand_block_graphics_state(operations, index, end))
            index = end + 1
            continue
        index += 1
    return blocks


def collect_watermark_artifact_blocks(
    content,
    extra_hints: list[str] | None = None,
    properties: dict | None = None,
    pair_map: dict[int, int] | None = None,
) -> list[tuple[int, int]]:
    blocks: list[tuple[int, int]] = []
    operations = content.operations
    if pair_map is None:
        pair_map = build_operator_pair_map(operations)
    index = 0
    while index < len(operations):
        operands, operator = operations[index]
        op = operator_name(operator)
        if op not in {"BDC", "BMC"} or not has_watermark_artifact_metadata(operands, extra_hints=extra_hints, properties=properties):
            index += 1
            continue
        end = pair_map.get(index)
        if end is not None:
            blocks.append(expand_block_graphics_state(operations, index, end))
            index = end + 1
            continue
        index += 1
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


def _resource_box_bounds(page_or_form) -> tuple[float, float, float, float] | None:
    try:
        if hasattr(page_or_form, "mediabox") and page_or_form.mediabox is not None:
            return (
                float(page_or_form.mediabox.left),
                float(page_or_form.mediabox.bottom),
                float(page_or_form.mediabox.width),
                float(page_or_form.mediabox.height),
            )
        if isinstance(page_or_form, dict) and page_or_form.get("/BBox"):
            bbox = page_or_form.get("/BBox")
            if len(bbox) == 4:
                x0, y0, x1, y1 = [float(v) for v in bbox]
                return (min(x0, x1), min(y0, y1), abs(x1 - x0), abs(y1 - y0))
    except Exception:
        pass
    return None


def collect_pagination_header_vector_watermark_blocks(
    content,
    page,
    pair_map: dict[int, int] | None = None,
) -> list[tuple[int, int]]:
    bounds = _resource_box_bounds(page)
    if bounds is None:
        return []
    page_x0, page_y0, page_width, page_height = bounds
    operations = content.operations
    if pair_map is None:
        pair_map = build_operator_pair_map(operations)

    ctm_stack: list[tuple[float, float, float, float, float, float]] = []
    cur_ctm = IDENTITY_MATRIX
    index = 0

    while index < len(operations):
        operands, operator = operations[index]
        op = operator_name(operator)
        if op == "BDC" and pagination_header_artifact(operands):
            artifact_end = pair_map.get(index)
            if artifact_end is None:
                return []

            first_text = None
            for cursor in range(index + 1, artifact_end):
                if operator_name(operations[cursor][1]) == "BT":
                    first_text = cursor
                    break

            scan_end = min(first_text or artifact_end, artifact_end)
            current_gray = None
            inner_ctm = cur_ctm
            state_stack: list[tuple[float | None, tuple[float, float, float, float, float, float]]] = []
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
                    state_stack.append((current_gray, inner_ctm))
                elif next_op == "Q":
                    if state_stack:
                        current_gray, inner_ctm = state_stack.pop()
                    else:
                        current_gray = None
                        inner_ctm = cur_ctm
                elif next_op == "cm":
                    parsed_m = _parse_matrix_operands(next_operands)
                    if parsed_m is not None:
                        inner_ctm = _concat_ctm(inner_ctm, parsed_m)

                fill_gray = gray_fill_value(next_operands, next_op)
                if fill_gray is not None:
                    current_gray = fill_gray

                points = path_operation_points(next_operands, next_op)
                if points:
                    if path_start is None:
                        path_start = cursor
                    path_points.extend(_transform_point(inner_ctm, px, py) for px, py in points)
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
                center_x = (min(xs) + max(xs)) / 2 - page_x0
                center_y = (min(ys) + max(ys)) / 2 - page_y0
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

            for c in range(index + 1, artifact_end + 1):
                c_op = operator_name(operations[c][1])
                if c_op == "q":
                    ctm_stack.append(cur_ctm)
                elif c_op == "Q":
                    cur_ctm = ctm_stack.pop() if ctm_stack else IDENTITY_MATRIX
                elif c_op == "cm":
                    pm = _parse_matrix_operands(operations[c][0])
                    if pm is not None:
                        cur_ctm = _concat_ctm(cur_ctm, pm)
            index = artifact_end + 1
            continue

        if op == "q":
            ctm_stack.append(cur_ctm)
        elif op == "Q":
            cur_ctm = ctm_stack.pop() if ctm_stack else IDENTITY_MATRIX
        elif op == "cm":
            pm = _parse_matrix_operands(operands)
            if pm is not None:
                cur_ctm = _concat_ctm(cur_ctm, pm)
        index += 1

    return []


def collect_edge_vector_watermark_details(
    content,
    page,
    pair_map: dict[int, int] | None = None,
) -> list[dict]:
    operations = content.operations
    bounds = _resource_box_bounds(page)
    if bounds is None or bounds[3] <= 0:
        return []
    _page_x0, page_y0, _page_w, page_height = bounds
    bottom_zone = page_y0 + page_height * 0.08
    top_zone = page_y0 + page_height * 0.92
    if pair_map is None:
        pair_map = build_operator_pair_map(operations)

    blocks: list[dict] = []
    seen_ids: dict[str, int] = {}
    ctm_stack: list[tuple[float, float, float, float, float, float]] = []
    cur_ctm = IDENTITY_MATRIX
    index = 0

    while index < len(operations):
        operands, operator = operations[index]
        op = operator_name(operator)
        if op == "q":
            block_end = pair_map.get(index)
            if block_end is not None:
                aborted = False
                all_points: list[tuple[float, float]] = []
                fill_count = 0
                curve_count = 0
                gray_values: list[float] = []
                inner_stack: list[tuple[float, float, float, float, float, float]] = []
                inner_ctm = cur_ctm

                for sub_operands, sub_operator in operations[index : block_end + 1]:
                    s_op = operator_name(sub_operator)
                    if s_op in {"BT", "Do"}:
                        aborted = True
                        break
                    if s_op == "q":
                        inner_stack.append(inner_ctm)
                        continue
                    if s_op == "Q":
                        inner_ctm = inner_stack.pop() if inner_stack else cur_ctm
                        continue
                    if s_op == "cm":
                        pm = _parse_matrix_operands(sub_operands)
                        if pm is not None:
                            inner_ctm = _concat_ctm(inner_ctm, pm)
                        continue
                    g = gray_fill_value(sub_operands, s_op)
                    if g is not None:
                        if g < 0.50:
                            aborted = True
                            break
                        gray_values.append(g)
                    pts = path_operation_points(sub_operands, s_op)
                    if pts:
                        for px, py in pts:
                            tx, ty = _transform_point(inner_ctm, px, py)
                            if bottom_zone < ty < top_zone:
                                aborted = True
                                break
                            all_points.append((tx, ty))
                        if aborted:
                            break
                        if s_op in {"c", "v", "y"}:
                            curve_count += 1
                    if s_op in {"f", "f*", "B", "B*", "b", "b*"}:
                        fill_count += 1

                if not aborted and all_points and fill_count >= 10 and curve_count >= 30 and gray_values:
                    ys = [p[1] for p in all_points]
                    xs = [p[0] for p in all_points]
                    min_y, max_y = min(ys), max(ys)
                    min_x, max_x = min(xs), max(xs)
                    is_in_bottom = (max_y <= bottom_zone)
                    is_in_top = (min_y >= top_zone)

                    if is_in_bottom or is_in_top:
                        avg_gray = sum(gray_values) / len(gray_values)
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

        if op == "q":
            ctm_stack.append(cur_ctm)
        elif op == "Q":
            cur_ctm = ctm_stack.pop() if ctm_stack else IDENTITY_MATRIX
        elif op == "cm":
            pm = _parse_matrix_operands(operands)
            if pm is not None:
                cur_ctm = _concat_ctm(cur_ctm, pm)
        index += 1
    return blocks


def collect_edge_vector_watermark_blocks(
    content,
    page,
    selected_ids: set[str] | list[str] | None = None,
    pair_map: dict[int, int] | None = None,
) -> list[tuple[int, int]]:
    details = collect_edge_vector_watermark_details(content, page, pair_map=pair_map)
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


def collect_watermark_xobjects(page, extra_hints: list[str] | None = None) -> set[str]:
    resources = page.get("/Resources") or {}
    resources = resources.get_object() if hasattr(resources, "get_object") else resources
    if not isinstance(resources, dict):
        return set()
    xobjects = resources.get("/XObject") or {}
    xobjects = xobjects.get_object() if hasattr(xobjects, "get_object") else xobjects
    if not isinstance(xobjects, dict):
        return set()
    hints = [*WATERMARK_STRUCTURAL_HINTS, *(extra_hints or [])]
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
        if any(text_matches_hints(value, hints) for value in values):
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


def collect_tiled_form_watermark_xobjects(page, pdf=None) -> set[str]:
    resources = resolved_object(page.get("/Resources") or {})
    if not isinstance(resources, dict):
        return set()
    xobjects = resolved_object(resources.get("/XObject") or {})
    if not isinstance(xobjects, dict):
        return set()
    bounds = _resource_box_bounds(page)
    if bounds is None:
        return set()
    page_width, page_height = bounds[2], bounds[3]
    owner_pdf = pdf or getattr(page, "pdf", None)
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
        if is_repeated_tiled_form(obj, owner_pdf, page_width, page_height):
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
    resources = resolved_object(page.get("/Resources") or {})
    if not isinstance(resources, dict):
        return
    xobjects = resolved_object(resources.get("/XObject") or {})
    if not isinstance(xobjects, dict):
        return
    keys_to_remove = [NameObject(name) for name in names if NameObject(name) in xobjects]
    if not keys_to_remove:
        return
    new_xobjects = DictionaryObject(xobjects)
    for key in keys_to_remove:
        del new_xobjects[key]
    new_resources = DictionaryObject(resources)
    new_resources[NameObject("/XObject")] = new_xobjects
    page[NameObject("/Resources")] = new_resources


def form_xobject_internal_low_alpha(xobj, max_alpha: float = 0.35, pdf=None) -> bool:
    obj = resolved_object(xobj)
    if not isinstance(obj, dict) or str(obj.get("/Subtype", "")) != "/Form":
        return False
    low_alpha_names = low_alpha_graphics_states(obj, max_alpha=max_alpha)
    if not low_alpha_names:
        return False
    if pdf is None:
        pdf = getattr(obj, "pdf", None)
    try:
        content = ContentStream(obj, pdf)
    except Exception:
        return False
    gs_stack: list[bool] = [False]
    active_low_alpha = False
    used_low_alpha_gs = 0
    low_alpha_ops = 0
    opaque_text_ops = 0
    opaque_paint_ops = 0
    for operands, operator in content.operations:
        op = operator_name(operator)
        if op == "q":
            gs_stack.append(active_low_alpha)
        elif op == "Q":
            active_low_alpha = gs_stack.pop() if len(gs_stack) > 1 else False
        elif op == "gs":
            active_low_alpha = bool(operands and str(operands[0]) in low_alpha_names)
            if active_low_alpha:
                used_low_alpha_gs += 1
        elif op in {"Tj", "TJ", "'", '"'}:
            if active_low_alpha:
                low_alpha_ops += 1
            else:
                opaque_text_ops += 1
        elif op in {"f", "f*", "F", "B", "B*", "b", "b*", "S", "s", "Do"}:
            if active_low_alpha:
                low_alpha_ops += 1
            else:
                opaque_paint_ops += 1
    if used_low_alpha_gs == 0 or low_alpha_ops == 0 or opaque_text_ops > 0:
        return False
    return low_alpha_ops >= opaque_paint_ops


def is_vector_tiled_form(obj, pdf=None) -> bool:
    if not isinstance(obj, dict) or not hasattr(obj, "get_data"):
        return False
    try:
        data = obj.get_data().decode("latin1", errors="ignore")
    except Exception:
        return False
    if "BT" in data and "ET" in data:
        return False
    res = resolved_object(obj.get("/Resources") or {})
    if isinstance(res, dict):
        xobjs = resolved_object(res.get("/XObject") or {})
        if isinstance(xobjs, dict) and any(
            isinstance(resolved_object(v), dict) and str(resolved_object(v).get("/Subtype", "")) == "/Image"
            for v in xobjs.values()
        ):
            return False
    cms = re.findall(r'([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s+cm', data)
    if len(cms) < 3:
        return False
    positions_by_rot: dict[tuple[float, float, float, float], set[tuple[float, float]]] = {}
    for cm in cms:
        parsed = _parse_matrix_operands(cm)
        if parsed is None or not is_rotated_matrix(parsed):
            continue
        a, b, c, d, e, f = parsed
        sig = (round(a, 2), round(b, 2), round(c, 2), round(d, 2))
        pos = (round(e, 1), round(f, 1))
        positions_by_rot.setdefault(sig, set()).add(pos)
    return any(len(positions) >= 3 for positions in positions_by_rot.values())


def collect_transparent_form_xobject_blocks(
    content,
    page,
    max_alpha: float = 0.35,
    pdf=None,
) -> tuple[list[tuple[int, int]], set[str]]:
    resources = resolved_object(page.get("/Resources") or {})
    if not isinstance(resources, dict):
        return [], set()
    xobjects = resolved_object(resources.get("/XObject") or {})
    if not isinstance(xobjects, dict):
        return [], set()

    owner_pdf = pdf or getattr(page, "pdf", None)
    low_alpha_states = low_alpha_graphics_states(page, max_alpha=max_alpha)

    watermark_forms: set[str] = set()
    for name, ref in xobjects.items():
        obj = resolved_object(ref)
        if not isinstance(obj, dict) or str(obj.get("/Subtype", "")) != "/Form":
            continue
        if form_xobject_internal_low_alpha(ref, max_alpha=max_alpha, pdf=owner_pdf):
            watermark_forms.add(str(name))
        elif is_vector_tiled_form(obj, owner_pdf):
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


def _extract_dict_xref_targets(doc: fitz.Document, owner_xref: int, subkey: str) -> list[int]:
    xrefs: list[int] = []
    try:
        ktype, kval = doc.xref_get_key(owner_xref, subkey)
    except Exception:
        return xrefs
    dict_str = ""
    if ktype == "xref":
        try:
            ref_xref = int(kval.split()[0])
            dict_str = doc.xref_object(ref_xref)
        except Exception:
            return xrefs
    elif ktype == "dict":
        dict_str = kval
    else:
        return xrefs
    for match in re.findall(r"/[^\s/<>\[\]()#%]+\s+(\d+)\s+\d+\s+R", dict_str):
        xrefs.append(int(match))
    return xrefs


def _collect_pattern_image_xrefs_for_page(doc: fitz.Document, page_xref: int) -> set[int]:
    image_xrefs: set[int] = set()
    visited_forms: set[int] = set()
    for pat_xref in _extract_dict_xref_targets(doc, page_xref, "Resources/Pattern"):
        for xo_xref in _extract_dict_xref_targets(doc, pat_xref, "Resources/XObject"):
            try:
                subtype = doc.xref_get_key(xo_xref, "Subtype")
            except Exception:
                continue
            if subtype == ("name", "/Image"):
                image_xrefs.add(xo_xref)
            elif subtype == ("name", "/Form") and xo_xref not in visited_forms:
                visited_forms.add(xo_xref)
                for nested_xref in _extract_dict_xref_targets(doc, xo_xref, "Resources/XObject"):
                    try:
                        if doc.xref_get_key(nested_xref, "Subtype") == ("name", "/Image"):
                            image_xrefs.add(nested_xref)
                    except Exception:
                        pass
    return image_xrefs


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

            for ixr in _collect_pattern_image_xrefs_for_page(doc, page.xref):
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

            if cur_xrefs:
                page_xrefs[p_idx] = cur_xrefs
                for xr in cur_xrefs:
                    if xr in info_by_xref:
                        info_by_xref[xr]["pages"].append(p_idx + 1)

        return page_xrefs, info_by_xref
    finally:
        if opened_locally:
            doc.close()


def _reset_image_xref_to_1x1(doc: fitz.Document, xref: int, pixel_byte: bytes):
    for key in ("DecodeParms", "Decode", "Mask", "ImageMask", "ColorTransform", "Matte"):
        if doc.xref_get_key(xref, key)[0] != "null":
            doc.xref_set_key(xref, key, "null")
    doc.xref_set_key(xref, "Width", "1")
    doc.xref_set_key(xref, "Height", "1")
    doc.xref_set_key(xref, "BitsPerComponent", "8")
    doc.xref_set_key(xref, "ColorSpace", "/DeviceGray")
    doc.update_stream(xref, pixel_byte, compress=True)


def clean_background_watermark_images_in_doc(doc: fitz.Document, target_xrefs: set[int]) -> int:
    cleaned_count = 0
    for xref in target_xrefs:
        try:
            w_info = doc.xref_get_key(xref, "Width")
            h_info = doc.xref_get_key(xref, "Height")
            w = int(w_info[1]) if w_info and w_info[1] else 0
            h = int(h_info[1]) if h_info and h_info[1] else 0
            if w <= 0 or h <= 0:
                continue

            smask_info = doc.xref_get_key(xref, "SMask")
            if smask_info and smask_info[0] == "xref":
                m_xref = int(smask_info[1].split()[0])
                _reset_image_xref_to_1x1(doc, m_xref, b"\x00")
            _reset_image_xref_to_1x1(doc, xref, b"\xff")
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

            for ixr in _collect_pattern_image_xrefs_for_page(doc, page.xref):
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


_SOFT_WATERMARK_SCAN_CACHE: OrderedDict[tuple[str, int, int], tuple[dict, dict, dict, int]] = OrderedDict()
SOFT_WATERMARK_SCAN_CACHE_MAX = 4


def _soft_watermark_file_cache_key(file_path: str | None) -> tuple[str, int, int] | None:
    if not file_path:
        return None
    try:
        st = os.stat(file_path)
        return (os.path.normcase(os.path.abspath(file_path)), st.st_mtime_ns, st.st_size)
    except OSError:
        return None


def _clone_scan_assets(
    bg_page_xrefs: dict[int, set[int]],
    info_by_xref: dict[int, dict],
    footer_result: dict[int, set[int]],
) -> tuple[dict[int, set[int]], dict[int, dict], dict[int, set[int]]]:
    return (
        {p: set(xrefs) for p, xrefs in bg_page_xrefs.items()},
        {
            xr: {**info, "pages": list(info.get("pages", []))}
            for xr, info in info_by_xref.items()
        },
        {p: set(xrefs) for p, xrefs in footer_result.items()},
    )


def get_soft_watermark_scan_assets_cached(
    doc_or_path,
    password: str = "",
    page_progress=None,
    *,
    cache_path: str | None = None,
) -> tuple[dict[int, set[int]], dict[int, dict], dict[int, set[int]]]:
    cache_key = _soft_watermark_file_cache_key(cache_path)
    if cache_key is not None and cache_key in _SOFT_WATERMARK_SCAN_CACHE:
        _SOFT_WATERMARK_SCAN_CACHE.move_to_end(cache_key)
        bg_page_xrefs, info_by_xref, footer_result, total_pages = _SOFT_WATERMARK_SCAN_CACHE[cache_key]
        if page_progress and total_pages > 0:
            page_progress(max(1, int(total_pages * 0.5)), total_pages)
        return _clone_scan_assets(bg_page_xrefs, info_by_xref, footer_result)

    bg_page_xrefs, info_by_xref, footer_result = collect_soft_watermark_scan_assets(
        doc_or_path, password, page_progress=page_progress
    )
    if cache_key is not None:
        if isinstance(doc_or_path, fitz.Document):
            total_pages = len(doc_or_path)
        else:
            try:
                tmp_doc = fitz.open(doc_or_path)
                try:
                    if tmp_doc.needs_pass and password:
                        tmp_doc.authenticate(password)
                    total_pages = len(tmp_doc)
                finally:
                    tmp_doc.close()
            except Exception:
                total_pages = max(
                    max(bg_page_xrefs.keys(), default=-1) + 1,
                    max(footer_result.keys(), default=-1) + 1,
                )
        _SOFT_WATERMARK_SCAN_CACHE[cache_key] = (
            *_clone_scan_assets(bg_page_xrefs, info_by_xref, footer_result),
            total_pages,
        )
        while len(_SOFT_WATERMARK_SCAN_CACHE) > SOFT_WATERMARK_SCAN_CACHE_MAX:
            _SOFT_WATERMARK_SCAN_CACHE.popitem(last=False)
    return bg_page_xrefs, info_by_xref, footer_result


def collect_primary_page_image_xrefs(doc_or_path, password: str = "") -> dict[int, int]:
    opened_locally = False
    if isinstance(doc_or_path, fitz.Document):
        doc = doc_or_path
    else:
        doc = fitz.open(doc_or_path)
        opened_locally = True
        if doc.needs_pass:
            if not doc.authenticate(password or ""):
                doc.close()
                raise RuntimeError("PDF 已加密，打开密码不正确或未提供")

    primary_by_page: dict[int, int] = {}
    try:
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
        return primary_by_page
    finally:
        if opened_locally:
            doc.close()


def resolve_selected_image_xrefs(doc_or_path, password: str, options: dict) -> set[int] | None:
    remove_image_xrefs = options.get("removeImageXrefs")
    remove_image_hashes = options.get("removeImageHashes")
    if remove_image_xrefs is None and remove_image_hashes is None:
        return None
    selected_xrefs: set[int] = set()
    if remove_image_xrefs:
        selected_xrefs.update(int(x) for x in remove_image_xrefs)
    if remove_image_hashes:
        target_hashes = set(remove_image_hashes)
        opened_locally = False
        if isinstance(doc_or_path, fitz.Document):
            doc = doc_or_path
        else:
            doc = fitz.open(doc_or_path)
            opened_locally = True
        try:
            if opened_locally and doc.needs_pass:
                if not doc.authenticate(password or ""):
                    raise RuntimeError("PDF 已加密，打开密码不正确或未提供")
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
            if opened_locally:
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


def _pattern_stream_has_watermark_indicators(pattern_obj, pdf, hints: list[str]) -> bool:
    try:
        p_cs = ContentStream(pattern_obj, pdf)
    except Exception:
        return False
    low_alpha_states = low_alpha_graphics_states(pattern_obj, max_alpha=0.50)
    for operands, operator in p_cs.operations:
        op = operator_name(operator)
        if op == "gs" and operands and str(operands[0]) in low_alpha_states:
            return True
        if op in {"cm", "Tm"} and is_rotated_matrix(operands):
            return True
        if is_light_watermark_fill_color(operands, op) is True:
            return True
        if op in {"Tj", "TJ", "'", '"'}:
            txt = _extract_text_from_operand(operands)
            if txt and text_matches_hints(txt, hints):
                return True
    return False


def collect_watermark_patterns(
    page,
    extra_hints: list[str] | None = None,
    bg_xrefs: set[int] | None = None,
) -> set[str]:
    resources = resolved_object(page.get("/Resources") or {})
    if not isinstance(resources, dict):
        return set()
    patterns = resolved_object(resources.get("/Pattern") or {})
    if not isinstance(patterns, dict):
        return set()
    hints = [*WATERMARK_STRUCTURAL_HINTS, *(extra_hints or [])]
    owner_pdf = getattr(page, "pdf", None)
    bg_xref_set = bg_xrefs or set()
    watermark_patterns = set()
    for name, ref in patterns.items():
        obj = resolved_object(ref)
        if not isinstance(obj, dict):
            continue
        pt = obj.get("/PatternType")
        if pt != 1:
            continue
        if text_matches_hints(str(name), hints):
            watermark_patterns.add(str(name))
            continue
        p_res = resolved_object(obj.get("/Resources") or {})
        extg = resolved_object(p_res.get("/ExtGState") or {}) if isinstance(p_res, dict) else {}
        has_low_alpha = False
        if isinstance(extg, dict):
            for _, s_ref in extg.items():
                st = resolved_object(s_ref)
                if isinstance(st, dict):
                    ca = st.get("/ca")
                    CA = st.get("/CA")
                    try:
                        if (ca is not None and float(ca) <= 0.35) or (CA is not None and float(CA) <= 0.35):
                            has_low_alpha = True
                            break
                    except (TypeError, ValueError):
                        pass
        xobjs = resolved_object(p_res.get("/XObject") or {}) if isinstance(p_res, dict) else {}
        has_watermark_image = False
        if isinstance(xobjs, dict):
            for _, xo_ref in xobjs.items():
                xo_id = getattr(xo_ref, "idnum", None)
                if xo_id is not None and xo_id in bg_xref_set:
                    has_watermark_image = True
                    break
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
            if (xstep >= 200 or ystep >= 200) and _pattern_stream_has_watermark_indicators(obj, owner_pdf, hints):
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
            for b_idx in range(idx - 1, max(-1, idx - 6), -1):
                b_op = operator_name(operations[b_idx][1])
                b_opnds = operations[b_idx][0]
                if b_op in {"CS", "cs"} and b_opnds and str(b_opnds[0]) == "/Pattern":
                    start = b_idx
                elif b_op == "gs":
                    start = b_idx
                else:
                    break
            paint_idx = None
            for f_idx in range(idx + 1, min(len(operations), idx + 64)):
                f_op = operator_name(operations[f_idx][1])
                if f_op in {"f", "f*", "F", "B", "B*", "b", "b*", "S", "s"}:
                    paint_idx = f_idx
                    break
                if f_op in {"Q", "BT", "Do", "n", "cs", "CS", "scn", "SCN", "rg", "RG", "g", "G", "k", "K"}:
                    break
            if paint_idx is None:
                idx += 1
                continue
            end = paint_idx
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


def _expand_text_block_to_enclosing_q(operations: list, bt_idx: int, et_idx: int) -> tuple[int, int]:
    cand_start = bt_idx
    cand_end = et_idx
    q_found = -1
    has_non_text_before = False
    for k in range(bt_idx - 1, -1, -1):
        prev_op = operator_name(operations[k][1])
        if prev_op in TEXT_LAYER_NON_TEXT_OPERATORS:
            has_non_text_before = True
            break
        if prev_op in {"Q", "ET"}:
            break
        if prev_op == "q":
            q_found = k
            break

    Q_found = -1
    has_non_text_after = False
    if q_found != -1 and not has_non_text_before:
        for k in range(et_idx + 1, len(operations)):
            next_op = operator_name(operations[k][1])
            if next_op in TEXT_LAYER_NON_TEXT_OPERATORS:
                has_non_text_after = True
                break
            if next_op in {"q", "BT"}:
                break
            if next_op == "Q":
                Q_found = k
                break

    if q_found != -1 and Q_found != -1 and not has_non_text_before and not has_non_text_after:
        cand_start = q_found
        cand_end = Q_found
    return cand_start, cand_end


def collect_text_layer_blocks(content, pair_map: dict[int, int] | None = None) -> list[tuple[int, int]]:
    """Collect all text blocks (BT ... ET), safely expanding to wrapping dedicated q...Q
    if the enclosing block contains only text styling and no images or drawings.
    """
    blocks: list[tuple[int, int]] = []
    operations = content.operations
    if pair_map is None:
        pair_map = build_operator_pair_map(operations)
    n = len(operations)
    i = 0
    while i < n:
        op = operator_name(operations[i][1])
        if op == "BT":
            bt_idx = i
            et_idx = pair_map.get(bt_idx, n - 1)
            cand_start, cand_end = _expand_text_block_to_enclosing_q(operations, bt_idx, et_idx)
            blocks.append((cand_start, cand_end))
            i = cand_end + 1
        else:
            i += 1
    return blocks


def collect_keyword_text_blocks(
    content,
    keywords: list[str],
    resource_owner=None,
    pair_map: dict[int, int] | None = None,
) -> list[tuple[int, int]]:
    kw_norms = [_normalize_wm_text(k) for k in (keywords or []) if _normalize_wm_text(k)]
    if not kw_norms:
        return []
    operations = content.operations
    if pair_map is None:
        pair_map = build_operator_pair_map(operations)
    font_decoders = _build_resource_font_decoders(resource_owner) if resource_owner is not None else {}

    blocks: list[tuple[int, int]] = []
    font_stack: list[str] = []
    current_font = ""
    i = 0
    n = len(operations)

    while i < n:
        operands, operator = operations[i]
        op = operator_name(operator)
        if op == "q":
            font_stack.append(current_font)
        elif op == "Q":
            current_font = font_stack.pop() if font_stack else ""
        elif op == "Tf" and operands:
            current_font = str(operands[0])
        elif op == "BT":
            bt_idx = i
            et_idx = pair_map.get(bt_idx, n - 1)
            text_ops: list[tuple[int, str, str]] = []
            for cursor in range(bt_idx + 1, et_idx):
                c_opnds, c_operator = operations[cursor]
                c_op = operator_name(c_operator)
                if c_op == "Tf" and c_opnds:
                    current_font = str(c_opnds[0])
                elif c_op in {"Tj", "TJ", "'", '"'}:
                    raw_str = _extract_text_from_operand(c_opnds)
                    dec_str = _decode_text_operand_with_font(c_opnds, font_decoders.get(current_font)) if font_decoders else raw_str
                    text_ops.append((cursor, _normalize_wm_text(dec_str), _normalize_wm_text(raw_str)))

            if text_ops:
                joined_dec = "".join(nd for _, nd, _ in text_ops)
                joined_raw = "".join(nr for _, _, nr in text_ops)
                if any((kw in joined_dec) or (kw in joined_raw) for kw in kw_norms):
                    non_empty_ops = [(op_i, nd, nr) for op_i, nd, nr in text_ops if nd or nr]
                    matched_indices: set[int] = set()
                    for op_i, nd, nr in text_ops:
                        if any((kw in nd) or (kw in nr) for kw in kw_norms):
                            matched_indices.add(op_i)
                    for start_j in range(len(text_ops)):
                        win_dec = ""
                        win_raw = ""
                        for end_j in range(start_j, min(len(text_ops), start_j + 8)):
                            win_dec += text_ops[end_j][1]
                            win_raw += text_ops[end_j][2]
                            if any((kw in win_dec) or (kw in win_raw) for kw in kw_norms):
                                trim_start = start_j
                                while trim_start < end_j:
                                    sub_dec = "".join(text_ops[k][1] for k in range(trim_start + 1, end_j + 1))
                                    sub_raw = "".join(text_ops[k][2] for k in range(trim_start + 1, end_j + 1))
                                    if any((kw in sub_dec) or (kw in sub_raw) for kw in kw_norms):
                                        trim_start += 1
                                    else:
                                        break
                                for k in range(trim_start, end_j + 1):
                                    matched_indices.add(text_ops[k][0])
                                break
                    if non_empty_ops and all(op_i in matched_indices for op_i, _, _ in non_empty_ops):
                        blocks.append(_expand_text_block_to_enclosing_q(operations, bt_idx, et_idx))
                    else:
                        for op_i in sorted(matched_indices):
                            blocks.append((op_i, op_i))
            i = et_idx + 1
            continue
        i += 1
    return blocks


def _update_owner_xobject_resources(
    owner_obj,
    remove_names: set[str],
    replace_refs: dict[str, object],
):
    if not remove_names and not replace_refs:
        return
    resources = resolved_object(owner_obj.get("/Resources") or {})
    if not isinstance(resources, dict):
        return
    xobjects = resolved_object(resources.get("/XObject") or {})
    if not isinstance(xobjects, dict):
        return
    new_xobjects = DictionaryObject(xobjects)
    changed = False
    for name in remove_names:
        key = NameObject(name)
        if key in new_xobjects:
            del new_xobjects[key]
            changed = True
    for name, ref in replace_refs.items():
        new_xobjects[NameObject(name)] = ref
        changed = True
    if not changed:
        return
    new_resources = DictionaryObject(resources)
    new_resources[NameObject("/XObject")] = new_xobjects
    owner_obj[NameObject("/Resources")] = new_resources


def _serialize_updated_form_xobject(form_obj, operations: list, pdf):
    sanitized_operations = sanitize_content_operations(operations)
    cs = ContentStream(None, pdf)
    cs.operations = sanitized_operations
    new_stream = DecodedStreamObject()
    skip_keys = {"/Filter", "/DecodeParms", "/Length", "/F", "/FFilter", "/FDecodeParms"}
    for key, val in form_obj.items():
        if str(key) not in skip_keys:
            new_stream[NameObject(str(key))] = val
    new_stream.set_data(cs.get_data())
    try:
        encoded = new_stream.flate_encode()
    except Exception:
        encoded = new_stream
    if hasattr(pdf, "_add_object"):
        return pdf._add_object(encoded)
    return encoded


def _collect_content_watermark_blocks_for_owner(
    owner_obj,
    content,
    pdf,
    layer_names: set[str],
    options: dict,
    *,
    custom_keywords: list[str],
    cross_page_rotated_sigs: set[str] | None,
    footer_image_names: set[str] | None = None,
    removable_image_names: set[str] | None = None,
    target_bg_xrefs: set[int] | None = None,
    enable_edge_and_pagination: bool = True,
) -> tuple[list[tuple[int, int]], set[str]]:
    remove_tiled_text = options.get("removeTiledText", True)
    remove_large_rotated_text = options.get("removeLargeRotatedText", remove_tiled_text)
    remove_ocg_layers = options.get("removeOcgLayers", True)
    remove_artifacts = options.get("removeArtifacts", remove_ocg_layers)
    remove_footer_images = options.get("removeFooterImages", True)
    remove_form_watermarks = options.get("removeFormWatermarks", remove_tiled_text)
    remove_edge_vector_watermarks = options.get("removeEdgeVectorWatermarks", remove_footer_images)
    remove_watermark_text_layer = bool(options.get("removeWatermarkTextLayer") or options.get("removeTextLayer"))

    if not remove_footer_images:
        remove_edge_vector_watermarks = False

    remove_tiled_text_blocks = bool(remove_tiled_text)
    selected_tiled_text = options.get("selectedTiledTextIds")
    selected_tiled_samples = options.get("selectedTiledTextSamples")
    all_tiled_samples = options.get("allTiledTextSamples")
    allowed_tiled_texts = None
    all_known_tiled_texts = None
    if selected_tiled_text is not None:
        selected_tiled_set = set(selected_tiled_text)
        has_wildcard = "removeTiledText" in selected_tiled_set
        has_form_selected = has_wildcard or ("transparent_form_watermarks" in selected_tiled_set)
        has_text_selected = has_wildcard or any(
            item_id != "transparent_form_watermarks" for item_id in selected_tiled_set
        )
        if not has_form_selected:
            remove_form_watermarks = False
        if not has_text_selected:
            remove_tiled_text_blocks = False
            remove_large_rotated_text = False
        elif (
            not has_wildcard
            and "tiled_text_blocks" not in selected_tiled_set
            and isinstance(selected_tiled_samples, list)
            and len(selected_tiled_samples) > 0
        ):
            allowed_tiled_texts = selected_tiled_samples
            all_known_tiled_texts = all_tiled_samples if isinstance(all_tiled_samples, list) else selected_tiled_samples

    if not remove_tiled_text:
        remove_form_watermarks = False
        remove_tiled_text_blocks = False
        remove_large_rotated_text = False

    selected_edge_vector_ids = options.get("selectedEdgeVectorIds")
    if selected_edge_vector_ids is not None and len(selected_edge_vector_ids) == 0:
        remove_edge_vector_watermarks = False

    selected_ocg = options.get("selectedOcgLayers")
    active_layers = set(layer_names)
    if selected_ocg is not None:
        active_layers = {n for n in active_layers if n in set(selected_ocg)}

    pair_map = build_operator_pair_map(content.operations)
    owner_resources = resolved_object(owner_obj.get("/Resources") or {})
    owner_properties = resolved_object(owner_resources.get("/Properties") or {}) if isinstance(owner_resources, dict) else {}

    low_alpha_states = low_alpha_graphics_states(owner_obj)
    watermark_xobjects = collect_watermark_xobjects(owner_obj, extra_hints=custom_keywords)
    tiled_form_xobjects = collect_tiled_form_watermark_xobjects(owner_obj, pdf=pdf) if remove_form_watermarks else set()
    transparent_form_blocks: list[tuple[int, int]] = []
    transparent_form_names: set[str] = set()
    if remove_form_watermarks:
        transparent_form_blocks, transparent_form_names = collect_transparent_form_xobject_blocks(content, owner_obj, pdf=pdf)

    remove_bg_images = options.get("removeBackgroundImages", True)
    selected_bg_ids = options.get("selectedBackgroundImageIds")
    bg_active = bool(remove_bg_images) and (selected_bg_ids is None or len(selected_bg_ids) > 0)
    pattern_blocks: list[tuple[int, int]] = []
    if bg_active or remove_tiled_text_blocks or remove_form_watermarks:
        watermark_patterns = collect_watermark_patterns(
            owner_obj,
            extra_hints=custom_keywords,
            bg_xrefs=target_bg_xrefs if bg_active else None,
        )
        pattern_blocks = collect_pattern_watermark_blocks(content, watermark_patterns)

    edge_vector_blocks: list[tuple[int, int]] = []
    if remove_edge_vector_watermarks and enable_edge_and_pagination:
        edge_vector_blocks = collect_edge_vector_watermark_blocks(
            content,
            owner_obj,
            selected_ids=selected_edge_vector_ids,
            pair_map=pair_map,
        )

    blocks: list[tuple[int, int]] = []

    if remove_ocg_layers and active_layers:
        blocks.extend(collect_layer_blocks(content, active_layers, pair_map=pair_map))
    if remove_artifacts:
        blocks.extend(
            collect_watermark_artifact_blocks(
                content,
                extra_hints=custom_keywords,
                properties=owner_properties if isinstance(owner_properties, dict) else None,
                pair_map=pair_map,
            )
        )
        if enable_edge_and_pagination:
            blocks.extend(collect_pagination_header_vector_watermark_blocks(content, owner_obj, pair_map=pair_map))
    if remove_large_rotated_text:
        blocks.extend(
            collect_repeated_transparent_text_blocks(
                content,
                low_alpha_states,
                allowed_texts=allowed_tiled_texts,
                all_sample_texts=all_known_tiled_texts,
                pair_map=pair_map,
                resource_owner=owner_obj,
            )
        )
    if remove_tiled_text_blocks:
        blocks.extend(
            collect_tiled_rotated_text_blocks(
                content,
                low_alpha_states,
                allowed_texts=allowed_tiled_texts,
                all_sample_texts=all_known_tiled_texts,
                pair_map=pair_map,
                resource_owner=owner_obj,
            )
        )
    if (remove_tiled_text_blocks or remove_large_rotated_text) and cross_page_rotated_sigs:
        single_cands = collect_single_rotated_faint_text_candidates(
            content,
            low_alpha_states,
            pair_map=pair_map,
            resource_owner=owner_obj,
        )
        matched_single = [
            (c["range"][0], c["range"][1], c["tokens"])
            for c in single_cands
            if c["sig"] in cross_page_rotated_sigs
        ]
        if matched_single:
            blocks.extend(
                _filter_text_blocks_by_samples(matched_single, allowed_tiled_texts, all_known_tiled_texts)
            )
    if remove_watermark_text_layer:
        blocks.extend(collect_text_layer_blocks(content, pair_map=pair_map))
    if custom_keywords:
        blocks.extend(
            collect_keyword_text_blocks(
                content,
                custom_keywords,
                resource_owner=owner_obj,
                pair_map=pair_map,
            )
        )

    if remove_form_watermarks or remove_tiled_text_blocks or bg_active:
        blocks.extend(collect_transparent_xobject_blocks(content, low_alpha_states, watermark_xobjects))
    if remove_form_watermarks:
        blocks.extend(collect_named_xobject_blocks(content, tiled_form_xobjects))
        blocks.extend(transparent_form_blocks)
    blocks.extend(pattern_blocks)
    blocks.extend(edge_vector_blocks)

    if remove_footer_images and footer_image_names:
        blocks.extend(collect_footer_image_blocks(content, footer_image_names))
    if removable_image_names:
        blocks.extend(collect_footer_image_blocks(content, removable_image_names))

    clean_xobjects: set[str] = set()
    if remove_footer_images and footer_image_names:
        clean_xobjects.update(footer_image_names)
    if removable_image_names:
        clean_xobjects.update(removable_image_names)
    clean_xobjects.update(tiled_form_xobjects)
    clean_xobjects.update(transparent_form_names)

    return blocks, clean_xobjects


def _filter_nested_form_xobjects(
    owner_obj,
    pdf,
    page_bounds: tuple[float, float, float, float] | None,
    layer_names: set[str],
    options: dict,
    *,
    custom_keywords: list[str],
    cross_page_rotated_sigs: set[str] | None,
    remaining_ops: list,
    target_bg_xrefs: set[int] | None = None,
    depth: int = 1,
    ancestors: set | None = None,
) -> dict[str, object]:
    if depth > 3:
        return {}
    ancestors = ancestors or set()
    referenced_names = {
        str(opnd[0])
        for opnd, op in remaining_ops
        if operator_name(op) == "Do" and opnd
    }
    if not referenced_names:
        return {}
    resources = resolved_object(owner_obj.get("/Resources") or {})
    if not isinstance(resources, dict):
        return {}
    xobjects = resolved_object(resources.get("/XObject") or {})
    if not isinstance(xobjects, dict):
        return {}

    replacements: dict[str, object] = {}
    for name in referenced_names:
        ref = xobjects.get(NameObject(name))
        if ref is None:
            continue
        form_obj = resolved_object(ref)
        if not isinstance(form_obj, dict) or str(form_obj.get("/Subtype", "")) != "/Form":
            continue
        if not hasattr(form_obj, "get_data"):
            continue
        marker = getattr(ref, "idnum", None) or id(form_obj)
        if marker in ancestors:
            continue

        try:
            form_content = ContentStream(form_obj, pdf)
        except Exception:
            continue

        form_bounds = _resource_box_bounds(form_obj)
        is_fullpage = bool(
            page_bounds is not None
            and form_bounds is not None
            and page_bounds[2] > 0
            and page_bounds[3] > 0
            and form_bounds[2] >= page_bounds[2] * 0.70
            and form_bounds[3] >= page_bounds[3] * 0.70
        )

        blocks, clean_xobjects = _collect_content_watermark_blocks_for_owner(
            form_obj,
            form_content,
            pdf,
            layer_names,
            options,
            custom_keywords=custom_keywords,
            cross_page_rotated_sigs=cross_page_rotated_sigs,
            target_bg_xrefs=target_bg_xrefs,
            enable_edge_and_pagination=is_fullpage,
        )

        skip_indexes: set[int] = set()
        for start, end in blocks:
            skip_indexes.update(range(start, end + 1))

        self_modified = bool(skip_indexes)
        next_ops = (
            [op for idx, op in enumerate(form_content.operations) if idx not in skip_indexes]
            if self_modified
            else form_content.operations
        )

        child_replacements = _filter_nested_form_xobjects(
            form_obj,
            pdf,
            page_bounds,
            layer_names,
            options,
            custom_keywords=custom_keywords,
            cross_page_rotated_sigs=cross_page_rotated_sigs,
            remaining_ops=next_ops,
            target_bg_xrefs=target_bg_xrefs,
            depth=depth + 1,
            ancestors=ancestors | {marker},
        )

        if self_modified or child_replacements:
            encoded_form = _serialize_updated_form_xobject(form_obj, next_ops, pdf)
            target_obj = resolved_object(encoded_form)
            if isinstance(target_obj, dict):
                _update_owner_xobject_resources(
                    target_obj,
                    clean_xobjects if self_modified else set(),
                    child_replacements,
                )
            replacements[name] = encoded_form

    return replacements


def filter_content_watermarks(
    page,
    layer_names: set[str],
    footer_image_names: set[str] | None = None,
    removable_image_names: set[str] | None = None,
    options: dict | None = None,
    *,
    cross_page_rotated_sigs: set[str] | None = None,
    target_bg_xrefs: set[int] | None = None,
) -> bool:
    options = options or {}
    contents = page.get_contents()
    if contents is None:
        return False

    content = ContentStream(contents, page.pdf)
    custom_keywords = parse_soft_watermark_keywords(options)
    page_bounds = _resource_box_bounds(page)

    blocks, clean_xobjects = _collect_content_watermark_blocks_for_owner(
        page,
        content,
        page.pdf,
        layer_names,
        options,
        custom_keywords=custom_keywords,
        cross_page_rotated_sigs=cross_page_rotated_sigs,
        footer_image_names=footer_image_names,
        removable_image_names=removable_image_names,
        target_bg_xrefs=target_bg_xrefs,
        enable_edge_and_pagination=True,
    )

    skip_indexes = set()
    for start, end in blocks:
        skip_indexes.update(range(start, end + 1))

    self_modified = bool(skip_indexes)
    remaining_ops = (
        [operation for index, operation in enumerate(content.operations) if index not in skip_indexes]
        if self_modified
        else content.operations
    )

    nested_replacements = _filter_nested_form_xobjects(
        page,
        page.pdf,
        page_bounds,
        layer_names,
        options,
        custom_keywords=custom_keywords,
        cross_page_rotated_sigs=cross_page_rotated_sigs,
        remaining_ops=remaining_ops,
        target_bg_xrefs=target_bg_xrefs,
        depth=1,
        ancestors=set(),
    )

    if not self_modified and not nested_replacements:
        return False

    _update_owner_xobject_resources(
        page,
        clean_xobjects if self_modified else set(),
        nested_replacements,
    )

    if self_modified:
        write_content_stream(page, remaining_ops)
    return True


def remove_watermark_annotations_in_doc(
    doc: fitz.Document,
    options: dict | None = None,
    target_pages: set[int] | None = None,
    page_index_map: dict[int, int] | None = None,
) -> int:
    options = options or {}
    selected_annot_ids = options.get("selectedWatermarkAnnotIds")
    selected_annot_set = set(selected_annot_ids) if selected_annot_ids is not None else None
    custom_keywords = parse_soft_watermark_keywords(options)

    removed = 0
    for p_idx, page in enumerate(doc):
        orig_p_idx = page_index_map[p_idx] if page_index_map is not None else p_idx
        if target_pages is not None and orig_p_idx not in target_pages:
            continue
        annotations = list(page.annots() or [])
        for annot_idx, annot in enumerate(annotations):
            annot_id = f"annot_{orig_p_idx}_{annot_idx}"
            if selected_annot_set is not None and annot_id not in selected_annot_set:
                continue
            if is_watermark_annotation(annot, extra_hints=custom_keywords):
                page.delete_annot(annot)
                removed += 1
    return removed


def remove_watermark_annotations(input_path: str, output_path: str, password: str, options: dict = None) -> bool:
    doc = fitz.open(input_path)
    tmp_path = None
    try:
        if doc.needs_pass:
            if not doc.authenticate(password or ""):
                raise RuntimeError("PDF 已加密，打开密码不正确或未提供")

        removed = remove_watermark_annotations_in_doc(doc, options)
        if removed == 0:
            return False

        if same_file_path(input_path, output_path):
            out_dir = os.path.dirname(os.path.abspath(output_path)) or "."
            Path(out_dir).mkdir(parents=True, exist_ok=True)
            fd, tmp_path = tempfile.mkstemp(dir=out_dir, prefix=".wm_annot_", suffix=".pdf")
            os.close(fd)
            doc.save(tmp_path, garbage=4, deflate=True, clean=True)
            doc.close()
            doc = None
            os.replace(tmp_path, output_path)
            tmp_path = None
        else:
            doc.save(output_path, garbage=4, deflate=True, clean=True)
        return True
    finally:
        if doc is not None:
            try:
                doc.close()
            except Exception:
                pass
        if tmp_path and os.path.exists(tmp_path):
            try:
                os.unlink(tmp_path)
            except Exception:
                pass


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


SOFT_WATERMARK_FILE_SPECIFIC_KEYS = (
    "selectedFooterImageXrefs",
    "selectedEdgeVectorIds",
    "selectedOcgLayers",
    "selectedWatermarkAnnotIds",
    "selectedTiledTextIds",
    "selectedTiledTextSamples",
    "allTiledTextSamples",
    "selectedBackgroundImageIds",
    "removeImageXrefs",
    "removeImageHashes",
)


def resolve_soft_watermark_options_for_file(options: dict | None, file_path: str | None) -> dict:
    opts = dict(options or {})
    by_file = opts.get("softWatermarkSelectionsByFile")
    if not isinstance(by_file, dict) or not by_file:
        return opts

    matched_sel = None
    if file_path:
        for key_path, sel in by_file.items():
            if isinstance(sel, dict) and same_file_path(str(key_path), str(file_path)):
                matched_sel = sel
                break

    for key in SOFT_WATERMARK_FILE_SPECIFIC_KEYS:
        opts.pop(key, None)

    if matched_sel is not None:
        for key, value in matched_sel.items():
            if value is not None:
                opts[key] = value
    elif opts.get("removeNonPrimaryImages"):
        shared_hashes: list[str] = []
        for sel in by_file.values():
            if isinstance(sel, dict) and sel.get("removeImageHashes"):
                for h in sel["removeImageHashes"]:
                    if h and h not in shared_hashes:
                        shared_hashes.append(h)
        if shared_hashes:
            opts["removeImageXrefs"] = []
            opts["removeImageHashes"] = shared_hashes
    return opts


def _apply_soft_watermark_cleanup(
    doc_or_path,
    password: str,
    options: dict | None,
    *,
    page_progress=None,
    target_pages: set[int] | None = None,
    single_page_output: bool = False,
    source_file_path: str | None = None,
) -> dict:
    opened_locally = False
    original_input_path = None
    if isinstance(doc_or_path, fitz.Document):
        doc = doc_or_path
    else:
        original_input_path = doc_or_path
        doc = fitz.open(doc_or_path)
        opened_locally = True
        if doc.needs_pass:
            if not doc.authenticate(password or ""):
                doc.close()
                raise RuntimeError("PDF 已加密，打开密码不正确或未提供")

    options = resolve_soft_watermark_options_for_file(options, source_file_path or original_input_path)

    intermediate_bytes = None
    bg_cleaned_count = 0
    non_primary_image_pages = 0
    removed_content_pages = 0
    removed_annots = 0
    working_bytes = None
    is_single_page_bytes = False
    total_pages = 0

    try:
        bg_page_xrefs, _bg_info, footer_image_xrefs = get_soft_watermark_scan_assets_cached(
            doc, password, page_progress=page_progress, cache_path=original_input_path
        )
        remove_bg_images = options.get("removeBackgroundImages", True)
        selected_bg_ids = options.get("selectedBackgroundImageIds")
        target_bg_xrefs: set[int] = set()
        if selected_bg_ids is not None:
            allowed_bg_set = {int(x) for x in selected_bg_ids if str(x).isdigit() and int(x) > 0}
            target_bg_xrefs = {
                x
                for p, xrefs in bg_page_xrefs.items()
                if (target_pages is None or p in target_pages)
                for x in xrefs
                if x in allowed_bg_set
            }
        elif remove_bg_images:
            target_bg_xrefs = {
                x
                for p, xrefs in bg_page_xrefs.items()
                if (target_pages is None or p in target_pages)
                for x in xrefs
            }

        if options.get("selectedFooterImageXrefs") is not None:
            allowed_footer_set = set(options["selectedFooterImageXrefs"])
            footer_image_xrefs = {
                p: {x for x in xrefs if x in allowed_footer_set}
                for p, xrefs in footer_image_xrefs.items()
            }
        elif not options.get("removeFooterImages", True):
            footer_image_xrefs = {}

        remove_non_primary_images = bool(options.get("removeNonPrimaryImages"))
        selected_specific_xrefs = resolve_selected_image_xrefs(doc, password, options)
        has_specific_selection = selected_specific_xrefs is not None
        primary_image_xrefs = (
            collect_primary_page_image_xrefs(doc, password)
            if (remove_non_primary_images and not has_specific_selection)
            else {}
        )

        if target_bg_xrefs:
            bg_cleaned_count = clean_background_watermark_images_in_doc(doc, target_bg_xrefs)

        if bg_cleaned_count > 0 or original_input_path is None:
            buf_bg = io.BytesIO()
            doc.save(buf_bg, garbage=0, deflate=True)
            intermediate_bytes = buf_bg.getvalue()
    finally:
        if opened_locally and doc is not None:
            doc.close()
            doc = None

    reader_source = io.BytesIO(intermediate_bytes) if intermediate_bytes is not None else original_input_path
    reader_password = "" if intermediate_bytes is not None else password
    reader = open_reader(reader_source, reader_password)
    try:
        total_pages = len(reader.pages)
        if total_pages == 0:
            return {
                "modified": False,
                "pdf_bytes": None,
                "page_count": 0,
                "removed_content_pages": 0,
                "bg_cleaned_count": bg_cleaned_count,
                "removed_annots": 0,
                "non_primary_image_pages": 0,
                "is_single_page_bytes": False,
            }

        custom_keywords = parse_soft_watermark_keywords(options)
        layer_names = collect_soft_watermark_properties(reader, custom_keywords)
        if options.get("selectedOcgLayers") is not None:
            layer_names = {n for n in layer_names if n in set(options["selectedOcgLayers"])}

        if target_pages is not None:
            page_indices = sorted(p for p in target_pages if 0 <= p < total_pages)
        else:
            page_indices = list(range(total_pages))

        cross_page_rotated_sigs = (
            collect_cross_page_rotated_watermark_sigs(reader, sample_page_indices=page_indices)
            if (options.get("removeTiledText", True) and total_pages >= 2)
            else set()
        )

        per_page_names: dict[int, tuple[set[str], set[str]]] = {}
        for page_index in page_indices:
            r_page = reader.pages[page_index]
            names_by_xref = page_xobject_names_by_xref(r_page)
            footer_image_names = {
                names_by_xref[xref]
                for xref in footer_image_xrefs.get(page_index, set())
                if xref in names_by_xref
            }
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
                    removable_image_names = page_image_xobject_names(r_page) - {primary_name}
                    if removable_image_names:
                        non_primary_image_pages += 1
            if target_bg_xrefs:
                bg_names_on_page = {
                    names_by_xref[xref]
                    for xref in target_bg_xrefs
                    if xref in names_by_xref
                }
                if bg_names_on_page:
                    removable_image_names = removable_image_names | bg_names_on_page
            per_page_names[page_index] = (footer_image_names, removable_image_names)

        output_page_index_map: dict[int, int] | None = None
        if single_page_output and target_pages is not None:
            writer = PdfWriter()
            output_page_index_map = {}
            for out_idx, page_index in enumerate(page_indices):
                if page_progress and total_pages > 0:
                    page_progress(max(1, int(total_pages * 0.5 + (out_idx + 1) * 0.5)), total_pages)
                page = reader.pages[page_index]
                footer_image_names, removable_image_names = per_page_names[page_index]
                if filter_content_watermarks(
                    page,
                    layer_names,
                    footer_image_names,
                    removable_image_names,
                    options,
                    cross_page_rotated_sigs=cross_page_rotated_sigs,
                    target_bg_xrefs=target_bg_xrefs,
                ):
                    removed_content_pages += 1
                writer.add_page(page)
                output_page_index_map[out_idx] = page_index
            if reader.metadata:
                writer.add_metadata(dict(reader.metadata))
        else:
            writer = PdfWriter()
            cloned = False
            try:
                writer.clone_document_from_reader(reader)
                if len(writer.pages) == total_pages:
                    cloned = True
            except Exception:
                cloned = False

            if not cloned:
                if hasattr(reader, "stream") and hasattr(reader.stream, "close") and not isinstance(reader_source, io.BytesIO):
                    try:
                        reader.stream.close()
                    except Exception:
                        pass
                if isinstance(reader_source, io.BytesIO):
                    reader_source.seek(0)
                reader = open_reader(reader_source, reader_password)
                writer = PdfWriter()
                for r_page in reader.pages:
                    writer.add_page(r_page)
                if reader.metadata:
                    writer.add_metadata(dict(reader.metadata))

            for pos_idx, page_index in enumerate(page_indices):
                if page_progress and total_pages > 0:
                    progress_idx = (page_index + 1) if target_pages is None else (pos_idx + 1)
                    page_progress(max(1, int(total_pages * 0.5 + progress_idx * 0.5)), total_pages)
                page = writer.pages[page_index]
                footer_image_names, removable_image_names = per_page_names[page_index]
                if filter_content_watermarks(
                    page,
                    layer_names,
                    footer_image_names,
                    removable_image_names,
                    options,
                    cross_page_rotated_sigs=cross_page_rotated_sigs,
                    target_bg_xrefs=target_bg_xrefs,
                ):
                    removed_content_pages += 1

        if removed_content_pages > 0:
            out_buf = io.BytesIO()
            writer.write(out_buf)
            working_bytes = out_buf.getvalue()
            is_single_page_bytes = bool(single_page_output and target_pages is not None)
        elif bg_cleaned_count > 0:
            working_bytes = intermediate_bytes
            is_single_page_bytes = False
        else:
            working_bytes = None
            is_single_page_bytes = False
    finally:
        if hasattr(reader, "stream") and hasattr(reader.stream, "close") and not isinstance(reader_source, io.BytesIO):
            try:
                reader.stream.close()
            except Exception:
                pass

    if options.get("removeWatermarkAnnots", True):
        if working_bytes is not None:
            doc_annot = fitz.open("pdf", working_bytes)
            try:
                removed_annots = remove_watermark_annotations_in_doc(
                    doc_annot,
                    options,
                    target_pages=None if is_single_page_bytes else target_pages,
                    page_index_map=output_page_index_map if is_single_page_bytes else None,
                )
                if removed_annots > 0:
                    annot_buf = io.BytesIO()
                    doc_annot.save(
                        annot_buf,
                        garbage=0 if single_page_output else 4,
                        deflate=True,
                        clean=True,
                    )
                    working_bytes = annot_buf.getvalue()
            finally:
                doc_annot.close()
        else:
            if intermediate_bytes is not None:
                doc_annot = fitz.open("pdf", intermediate_bytes)
            else:
                doc_annot = fitz.open(original_input_path)
            try:
                if intermediate_bytes is None and doc_annot.needs_pass:
                    if not doc_annot.authenticate(password or ""):
                        raise RuntimeError("PDF 已加密，打开密码不正确或未提供")
                removed_annots = remove_watermark_annotations_in_doc(
                    doc_annot,
                    options,
                    target_pages=target_pages,
                )
                if removed_annots > 0:
                    annot_buf = io.BytesIO()
                    doc_annot.save(
                        annot_buf,
                        garbage=0 if single_page_output else 4,
                        deflate=True,
                        clean=True,
                    )
                    working_bytes = annot_buf.getvalue()
            finally:
                doc_annot.close()

    modified = bool(
        working_bytes is not None
        and (removed_content_pages > 0 or bg_cleaned_count > 0 or removed_annots > 0)
    )
    return {
        "modified": modified,
        "pdf_bytes": working_bytes,
        "page_count": total_pages,
        "removed_content_pages": removed_content_pages,
        "bg_cleaned_count": bg_cleaned_count,
        "removed_annots": removed_annots,
        "non_primary_image_pages": non_primary_image_pages,
        "is_single_page_bytes": is_single_page_bytes,
    }


def remove_soft_watermark(
    input_path: str,
    output_path: str,
    password: str,
    options: dict,
    page_progress=None,
    source_file_path: str | None = None,
) -> int:
    res = _apply_soft_watermark_cleanup(
        input_path,
        password,
        options,
        page_progress=page_progress,
        target_pages=None,
        single_page_output=False,
        source_file_path=source_file_path,
    )
    if not res["modified"] or not res["pdf_bytes"]:
        raise RuntimeError("未发现可安全自动移除的浮水印")
    Path(output_path).parent.mkdir(parents=True, exist_ok=True)
    with open(output_path, "wb") as file:
        file.write(res["pdf_bytes"])
    return res["non_primary_image_pages"]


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


def _analyze_owner_soft_watermark_metrics(
    owner_obj,
    pdf,
    page_bounds: tuple[float, float, float, float] | None,
    layer_names: set[str],
    custom_keywords: list[str],
    cross_page_rotated_sigs: set[str],
    depth: int = 0,
    visited: set | None = None,
) -> dict:
    if visited is None:
        visited = set()
    metrics = {
        "tiled_text_count": 0,
        "large_rotated_count": 0,
        "single_rotated_samples": [],
        "keyword_hits": 0,
        "artifact_count": 0,
        "layer_count": 0,
        "form_watermark_count": 0,
        "edge_vector_details": [],
        "text_layer_count": 0,
        "has_invisible_text": False,
    }
    marker = getattr(owner_obj, "indirect_reference", None)
    marker_key = getattr(marker, "idnum", None) if marker is not None else id(owner_obj)
    if marker_key in visited:
        return metrics
    visited = visited | {marker_key}

    try:
        raw_stream = owner_obj.get_contents() if hasattr(owner_obj, "get_contents") else owner_obj
    except Exception:
        raw_stream = None
    if raw_stream is None:
        return metrics

    try:
        content = ContentStream(raw_stream, pdf)
    except Exception:
        return metrics

    pair_map = build_operator_pair_map(content.operations)
    low_alpha_states = low_alpha_graphics_states(owner_obj)
    owner_res = resolved_object(owner_obj.get("/Resources") or {})
    owner_props = resolved_object(owner_res.get("/Properties") or {}) if isinstance(owner_res, dict) else {}

    tiled_blocks = collect_tiled_rotated_text_blocks(
        content,
        low_alpha_states,
        pair_map=pair_map,
        resource_owner=owner_obj,
    )
    if tiled_blocks:
        for s, e in tiled_blocks:
            for _opnd, op in content.operations[s : e + 1]:
                if operator_name(op) in {"Tj", "TJ"}:
                    metrics["tiled_text_count"] += 1

    large_blocks = collect_repeated_transparent_text_blocks(
        content,
        low_alpha_states,
        pair_map=pair_map,
        resource_owner=owner_obj,
    )
    metrics["large_rotated_count"] += len(large_blocks)

    if cross_page_rotated_sigs:
        for cand in collect_single_rotated_faint_text_candidates(
            content,
            low_alpha_states,
            pair_map=pair_map,
            resource_owner=owner_obj,
        ):
            if cand["sig"] in cross_page_rotated_sigs:
                metrics["tiled_text_count"] += 1
                disp = str(cand.get("display_text") or "").strip()
                if disp and disp not in metrics["single_rotated_samples"]:
                    metrics["single_rotated_samples"].append(disp)

    if custom_keywords:
        kw_blocks = collect_keyword_text_blocks(
            content,
            custom_keywords,
            resource_owner=owner_obj,
            pair_map=pair_map,
        )
        metrics["keyword_hits"] += len(kw_blocks)

    metrics["layer_count"] += len(collect_layer_blocks(content, layer_names, pair_map=pair_map))
    metrics["artifact_count"] += len(
        collect_watermark_artifact_blocks(
            content,
            extra_hints=custom_keywords,
            properties=owner_props if isinstance(owner_props, dict) else None,
            pair_map=pair_map,
        )
    )

    form_blocks, form_names = collect_transparent_form_xobject_blocks(content, owner_obj, pdf=pdf)
    tiled_form_xobjects = collect_tiled_form_watermark_xobjects(owner_obj, pdf=pdf)
    form_ranges = {tuple(r) for r in form_blocks}
    for r in collect_named_xobject_blocks(content, tiled_form_xobjects):
        form_ranges.add(tuple(r))
    metrics["form_watermark_count"] += len(form_ranges)

    if depth == 0:
        metrics["edge_vector_details"] = collect_edge_vector_watermark_details(content, owner_obj, pair_map=pair_map)
    elif page_bounds is not None and page_bounds[2] > 0 and page_bounds[3] > 0:
        fb = _resource_box_bounds(owner_obj)
        if fb is not None and fb[2] >= page_bounds[2] * 0.70 and fb[3] >= page_bounds[3] * 0.70:
            edge_in_form = collect_edge_vector_watermark_details(content, owner_obj, pair_map=pair_map)
            metrics["edge_vector_details"].extend(edge_in_form)

    for _opnd, op in content.operations:
        op_n = operator_name(op)
        if op_n == "BT":
            metrics["text_layer_count"] += 1
        elif op_n == "Tr" and _opnd:
            try:
                if float(_opnd[0]) == 3:
                    metrics["has_invisible_text"] = True
            except (TypeError, ValueError):
                pass
    if not metrics["has_invisible_text"]:
        try:
            c_data = raw_stream.get_data() if hasattr(raw_stream, "get_data") else b""
            if b"3 Tr" in c_data or b"3.0 Tr" in c_data or b"/Tr 3" in c_data:
                metrics["has_invisible_text"] = True
        except Exception:
            pass

    if depth < 2:
        removed_xobj_names = set(form_names) | set(tiled_form_xobjects)
        referenced = {
            str(opnd[0])
            for opnd, op in content.operations
            if operator_name(op) == "Do" and opnd and str(opnd[0]) not in removed_xobj_names
        }
        xobjects = resolved_object(owner_res.get("/XObject") or {}) if isinstance(owner_res, dict) else {}
        if isinstance(xobjects, dict):
            for name in referenced:
                xo = resolved_object(xobjects.get(NameObject(name)))
                if isinstance(xo, dict) and str(xo.get("/Subtype", "")) == "/Form":
                    sub_m = _analyze_owner_soft_watermark_metrics(
                        xo,
                        pdf,
                        page_bounds,
                        layer_names,
                        custom_keywords,
                        cross_page_rotated_sigs,
                        depth=depth + 1,
                        visited=visited,
                    )
                    metrics["tiled_text_count"] += sub_m["tiled_text_count"]
                    metrics["large_rotated_count"] += sub_m["large_rotated_count"]
                    metrics["keyword_hits"] += sub_m["keyword_hits"]
                    metrics["artifact_count"] += sub_m["artifact_count"]
                    metrics["layer_count"] += sub_m["layer_count"]
                    metrics["form_watermark_count"] += sub_m["form_watermark_count"]
                    metrics["text_layer_count"] += sub_m["text_layer_count"]
                    metrics["has_invisible_text"] = metrics["has_invisible_text"] or sub_m["has_invisible_text"]
                    for s in sub_m["single_rotated_samples"]:
                        if s not in metrics["single_rotated_samples"]:
                            metrics["single_rotated_samples"].append(s)
    return metrics


def analyze_soft_watermark_targets(input_path: str, password: str, page_number: int, options: dict = None) -> dict:
    if not os.path.isfile(input_path):
        raise RuntimeError("文件不存在")
    options = options or {}
    reader = open_reader(input_path, password)
    doc = fitz.open(input_path)
    try:
        page_count = len(reader.pages)
        if page_count == 0:
            raise RuntimeError("PDF 没有可分析页面")
        selected_page_idx = max(0, min(int(page_number or 0), page_count - 1))
        page = reader.pages[selected_page_idx]

        if doc.needs_pass and not doc.authenticate(password or ""):
            raise RuntimeError("PDF 已加密，打开密码不正确或未提供")
        fitz_page = doc[selected_page_idx]

        custom_keywords = parse_soft_watermark_keywords(options)
        layer_names = collect_soft_watermark_properties(reader, custom_keywords)
        bg_page_xrefs, bg_info, footer_image_xrefs = get_soft_watermark_scan_assets_cached(
            doc, password, cache_path=input_path
        )

        cross_page_rotated_sigs = (
            collect_cross_page_rotated_watermark_sigs(reader, sample_page_indices=[selected_page_idx])
            if page_count >= 2
            else set()
        )

        metrics = _analyze_owner_soft_watermark_metrics(
            page,
            page.pdf,
            _resource_box_bounds(page),
            layer_names,
            custom_keywords,
            cross_page_rotated_sigs,
            depth=0,
            visited=set(),
        )
        tiled_text_count = metrics["tiled_text_count"]
        large_rotated_count = metrics["large_rotated_count"]
        single_rotated_samples = metrics["single_rotated_samples"]
        keyword_hits = metrics["keyword_hits"]
        artifact_count = metrics["artifact_count"]
        layer_count = metrics["layer_count"]
        form_watermark_count = metrics["form_watermark_count"]
        edge_vector_details = metrics["edge_vector_details"]
        text_layer_count = metrics["text_layer_count"]
        has_invisible_text = metrics["has_invisible_text"]

        fitz_blocks = fitz_page.get_text("blocks")
        if not text_layer_count and fitz_blocks:
            text_layer_count = len(fitz_blocks)
        text_list = [b[4].strip() for b in fitz_blocks if b[4].strip() and len(b[4].strip()) <= 40]
        text_counts = Counter(text_list)
        repeated_samples = [t for t, c in text_counts.items() if c >= 2]
        sample_candidates = repeated_samples[:2] if repeated_samples else single_rotated_samples[:2]
        sample_str = "、".join(sample_candidates) if sample_candidates else ""

        page_area = max(fitz_page.rect.get_area(), 1e-9)
        image_candidates: list[tuple[int, str, float]] = []
        for img_info in fitz_page.get_image_info(xrefs=True):
            xr = int(img_info.get("xref") or 0)
            if xr <= 0:
                continue
            rect = fitz.Rect(img_info.get("bbox")) & fitz_page.rect
            coverage = (rect.get_area() / page_area) if not rect.is_empty else 0.0
            w = int(img_info.get("width") or 0)
            h = int(img_info.get("height") or 0)
            image_candidates.append((xr, f"xref{xr} ({w}×{h})", coverage))
        primary_xref = None
        if image_candidates:
            best_xr, _best_label, best_cov = max(image_candidates, key=lambda item: item[2])
            if best_cov >= 0.65:
                primary_xref = best_xr
        seen_non_primary: set[int] = set()
        image_items = []
        for xr, label, _cov in image_candidates:
            if xr == primary_xref or xr in seen_non_primary:
                continue
            seen_non_primary.add(xr)
            image_items.append(label)

        tiled_items = []
        if repeated_samples and (tiled_text_count > 0 or large_rotated_count > 0):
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
                "detail": f"检测到约 {cnt} 处半透明或浅色倾斜文本水印图元",
                "count": cnt,
                "pages": [selected_page_idx + 1],
            })

        if keyword_hits > 0:
            tiled_items.append({
                "id": "keyword_text_blocks",
                "title": "自定义关键词文本匹配",
                "text": "、".join(custom_keywords[:3]),
                "detail": f"命中自定义关键词 {keyword_hits} 处文本块，将在处理时同步清除",
                "count": keyword_hits,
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

        MAX_ANNOT_THUMBNAILS = 12
        annot_candidates: list[tuple[int, fitz.Page, fitz.Rect, dict]] = []
        for p_idx in range(doc.page_count):
            p = doc[p_idx]
            for annot_idx, annot in enumerate(list(p.annots() or [])):
                if is_watermark_annotation(annot, extra_hints=custom_keywords):
                    content_str = (annot.info or {}).get("content", "")
                    title_str = (annot.info or {}).get("title", "")
                    annot_type = str(annot.type[1] if annot.type else "")
                    item = {
                        "id": f"annot_{p_idx}_{annot_idx}",
                        "title": title_str or f"{annot_type} 水印",
                        "type": annot_type,
                        "text": content_str,
                        "detail": f"类型: {annot_type}" + (f"，内容: {content_str[:30]}" if content_str else ""),
                        "pages": [p_idx + 1],
                        "thumbnail": "",
                    }
                    annot_candidates.append((p_idx, p, annot.rect, item))

        annot_candidates_ordered = [
            c for c in annot_candidates if c[0] == selected_page_idx
        ] + [
            c for c in annot_candidates if c[0] != selected_page_idx
        ]
        rendered_thumbs = 0
        for _p_idx, p, rect, item in annot_candidates_ordered:
            if rendered_thumbs >= MAX_ANNOT_THUMBNAILS:
                break
            try:
                if not rect.is_empty and rect.width > 2 and rect.height > 2:
                    clip = rect + (-4, -4, 4, 4) & p.rect
                    pix = p.get_pixmap(clip=clip, dpi=120)
                    if pix.width > 0 and pix.height > 0:
                        item["thumbnail"] = "data:image/png;base64," + base64.b64encode(pix.tobytes("png")).decode("ascii")
                        rendered_thumbs += 1
            except Exception:
                pass
        annot_items = [item for _p_idx, _p, _rect, item in annot_candidates]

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
        img_detail = f"包含 {img_count} 张非主体图片（{', '.join(image_items[:2])}），默认保留以防误删公文徽标/条码" if img_count > 0 else "无非主体图片"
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
        if hasattr(reader, "stream") and hasattr(reader.stream, "close"):
            try:
                reader.stream.close()
            except Exception:
                pass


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
            wm_res = _apply_soft_watermark_cleanup(
                document,
                password,
                options,
                target_pages={selected_page},
                single_page_output=False,
                source_file_path=input_path,
            )
            if wm_res["modified"] and wm_res["pdf_bytes"]:
                document.close()
                document = fitz.open("pdf", wm_res["pdf_bytes"])
                if wm_res["bg_cleaned_count"] > 0:
                    info_parts.append("软水印：已移除平铺底图/浅色背景水印")
                if wm_res["removed_content_pages"] > 0:
                    info_parts.append(f"软水印：已移除 {wm_res['removed_content_pages']} 页浮水印图层/对象")
                if wm_res["removed_annots"] > 0:
                    info_parts.append(f"软水印：已移除 {wm_res['removed_annots']} 个水印注释对象")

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
        document, _page, selected_page = open_pdf_preview_page(input_path, password, page_number)
        try:
            page_count = document.page_count
            wm_res = _apply_soft_watermark_cleanup(
                input_path,
                password,
                options,
                target_pages={selected_page},
                single_page_output=True,
                source_file_path=input_path,
            )

            def render_preview_target(target_page):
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
                return pixmap, render_scale, preview_image

            if wm_res["modified"] and wm_res["pdf_bytes"]:
                preview_doc = fitz.open("pdf", wm_res["pdf_bytes"])
                try:
                    render_idx = 0 if wm_res["is_single_page_bytes"] else selected_page
                    pixmap, render_scale, preview_image = render_preview_target(preview_doc[render_idx])
                finally:
                    preview_doc.close()

                removed_parts = []
                if wm_res["removed_content_pages"] > 0:
                    removed_parts.append("浮水印图层/对象")
                if wm_res["bg_cleaned_count"] > 0:
                    removed_parts.append("平铺背景底图/底纹水印")
                if wm_res["removed_annots"] > 0:
                    removed_parts.append(f"{wm_res['removed_annots']} 个水印注释对象")
                if removed_parts:
                    sep = " " if removed_parts[0][0].isdigit() else ""
                    info = "已成功移除" + sep + "、".join(removed_parts)
                else:
                    info = "已成功移除软水印"
                warning = ""
            else:
                pixmap, render_scale, preview_image = render_preview_target(document[selected_page])
                info = "未发现可安全自动移除的软水印"
                warning = "此页面未检测到可自动去除的软水印/浮水印图层。如果水印已与正文压平为图片，请切换至【去硬水印】功能。"

            return {
                "ok": True,
                "page": selected_page,
                "pageCount": page_count,
                "width": pixmap.width,
                "height": pixmap.height,
                "renderScale": render_scale,
                "dataUrl": "data:image/jpeg;base64," + base64.b64encode(preview_image).decode("ascii"),
                "info": info,
                "warning": warning,
            }
        finally:
            document.close()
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
                        current_file,
                        step_output,
                        current_password,
                        options,
                        page_progress=page_progress,
                        source_file_path=file_path,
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


WORKER_PRODUCT_ID = "pdf-guard-remover"
WORKER_TRIAL_LIMIT = 1
WORKER_TRIAL_CHECKSUM_SALT = "pdf-guard-remover-trial-v2"
WORKER_CLOCK_ROLLBACK_TOLERANCE_MS = 5 * 60 * 1000
WORKER_IPC_MAX_SKEW_MS = 120 * 1000
WORKER_IPC_SECRET = "pdfgr-worker-ipc-hmac-2026-9f4c2b8e7a1d6035"
WORKER_WINDOWS_REG_KEY = r"Software\PDFGuardRemover"
WORKER_LEGACY_PDFGR1_PUBLIC_KEY_PEM = """-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAfcyDVCbH9FZvXrWpQrt+bAuR1QkUdk7KLUQx1gd7OI0=
-----END PUBLIC KEY-----"""
WORKER_CLOUD_LEASE_PUBLIC_KEY_PEM = """-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEA+hmOcGnvXjRhtaQsT26p0N5ceOk33FQKBZrk6m0bRq0=
-----END PUBLIC KEY-----"""


def _b64url_decode(value: str) -> bytes:
    raw = str(value or "").strip()
    padding = "=" * ((4 - len(raw) % 4) % 4)
    return base64.urlsafe_b64decode((raw + padding).encode("ascii"))


def _normalize_worker_machine_code(value: str) -> str:
    hex_chars = re.sub(r"[^0-9A-F]", "", str(value or "").strip().upper())
    if not hex_chars:
        return ""
    return "-".join(hex_chars[i : i + 4] for i in range(0, len(hex_chars), 4))


def _is_valid_worker_machine_code(value: str) -> bool:
    return bool(re.fullmatch(r"(?:[0-9A-F]{4}-){7}[0-9A-F]{4}", _normalize_worker_machine_code(value)))


def _parse_iso_or_ms(value):
    if value is None or value == "":
        return None
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        return int(value) if math.isfinite(value) else None
    text = str(value).strip()
    if not text:
        return None
    if text.isdigit():
        return int(text)
    try:
        iso_text = text[:-1] + "+00:00" if text.endswith("Z") else text
        dt = datetime.fromisoformat(iso_text)
        return int(dt.timestamp() * 1000)
    except Exception:
        return None


def _worker_backup_dirs(extra_dirs=None) -> list[str]:
    if extra_dirs is not None:
        raw_dirs = [str(d) for d in extra_dirs if d]
    elif sys.platform == "win32":
        local_app_data = os.environ.get("LOCALAPPDATA") or os.path.join(
            os.path.expanduser("~"), "AppData", "Local"
        )
        raw_dirs = [
            os.path.join(local_app_data, "PDF Guard Remover", "activation-backup"),
            os.path.join(local_app_data, "PDF Guard Remover"),
        ]
    elif sys.platform == "darwin":
        home = os.path.expanduser("~")
        raw_dirs = [
            os.path.join(home, "Library", "Preferences", "PDF Guard Remover Activation"),
            os.path.join(home, "Library", "Application Support", "PDF Guard Remover"),
            os.path.join(home, ".pdf-guard-remover", "activation-backup"),
        ]
    else:
        raw_dirs = [os.path.join(os.path.expanduser("~"), ".pdf-guard-remover", "activation-backup")]

    seen = set()
    unique = []
    for d in raw_dirs:
        norm = os.path.normpath(d).lower()
        if norm not in seen:
            seen.add(norm)
            unique.append(d)
    return unique


def _read_win_reg_str(value_name: str):
    if sys.platform != "win32":
        return None
    try:
        import winreg

        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, WORKER_WINDOWS_REG_KEY, 0, winreg.KEY_READ) as key:
            val, _ = winreg.QueryValueEx(key, value_name)
            return str(val).strip() if val is not None else None
    except Exception:
        return None


def _write_win_reg_str(value_name: str, value_data: str) -> bool:
    if sys.platform != "win32" or value_data is None:
        return False
    try:
        import winreg

        with winreg.CreateKeyEx(winreg.HKEY_CURRENT_USER, WORKER_WINDOWS_REG_KEY, 0, winreg.KEY_SET_VALUE) as key:
            winreg.SetValueEx(key, value_name, 0, winreg.REG_SZ, str(value_data))
        return True
    except Exception:
        return False


def _read_worker_max_observed_utc_ms(extra_dirs=None, use_registry: bool = True) -> int:
    best = 0
    for dir_path in _worker_backup_dirs(extra_dirs):
        cfg_path = os.path.join(dir_path, "cloud-clock-guard.json")
        try:
            if os.path.isfile(cfg_path):
                with open(cfg_path, "r", encoding="utf-8") as fh:
                    data = json.load(fh)
                ms = _parse_iso_or_ms((data or {}).get("maxObservedUtcMs"))
                if ms is not None and ms > best:
                    best = ms
        except Exception:
            pass
    if use_registry and sys.platform == "win32":
        reg_ms = _parse_iso_or_ms(_read_win_reg_str("LastCloudSyncMs"))
        if reg_ms is not None and reg_ms > best:
            best = reg_ms
    return best


def _verify_ed25519_signature(public_key_pem: str, payload_bytes: bytes, signature_bytes: bytes) -> bool:
    try:
        from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
        from cryptography.hazmat.primitives.serialization import load_pem_public_key

        key = load_pem_public_key(public_key_pem.encode("utf-8"))
        if not isinstance(key, Ed25519PublicKey):
            return False
        key.verify(signature_bytes, payload_bytes)
        return True
    except Exception:
        return False


def _verify_worker_ipc_token(ipc_obj, now_ms=None) -> bool:
    if not isinstance(ipc_obj, dict):
        return False
    ts = ipc_obj.get("ts")
    nonce = str(ipc_obj.get("nonce") or "").strip()
    sig = str(ipc_obj.get("sig") or "").strip().lower()
    if isinstance(ts, bool) or not isinstance(ts, (int, float)) or not math.isfinite(ts):
        return False
    if len(nonce) < 8 or len(nonce) > 128 or not re.fullmatch(r"[0-9a-fA-F]+", sig):
        return False
    current_ms = int(now_ms if now_ms is not None else time.time() * 1000)
    if abs(current_ms - int(ts)) > WORKER_IPC_MAX_SKEW_MS:
        return False
    expected = hmac.new(
        WORKER_IPC_SECRET.encode("utf-8"),
        f"pdfgr-ipc-v1|{int(ts)}|{nonce}".encode("utf-8"),
        hashlib.sha256,
    ).hexdigest()
    return hmac.compare_digest(expected, sig)


def _verify_cloud_lease_token(
    lease_token: str,
    machine_code: str,
    *,
    now_ms=None,
    public_key_pem=None,
    max_observed_utc_ms=None,
    extra_dirs=None,
    use_registry: bool = True,
) -> tuple[bool, str]:
    normalized_token = str(lease_token or "").strip()
    parts = normalized_token.split(".")
    if len(parts) != 3 or parts[0] != "LEASE1" or not parts[1] or not parts[2]:
        return False, "云端离线授权凭据无效，请重新登录后重试"

    effective_pem = (
        WORKER_CLOUD_LEASE_PUBLIC_KEY_PEM
        if getattr(sys, "frozen", False)
        else (public_key_pem or WORKER_CLOUD_LEASE_PUBLIC_KEY_PEM)
    )
    try:
        payload_bytes = _b64url_decode(parts[1])
        sig_bytes = _b64url_decode(parts[2])
    except Exception:
        return False, "云端离线授权凭据格式损坏，请重新登录后重试"

    if not _verify_ed25519_signature(effective_pem, payload_bytes, sig_bytes):
        return False, "云端离线授权签名校验失败，请通过官方客户端联网验证"

    try:
        payload = json.loads(payload_bytes.decode("utf-8"))
    except Exception:
        return False, "云端离线授权内容损坏，请重新登录后重试"

    if not isinstance(payload, dict) or payload.get("v") != 1 or payload.get("product") != WORKER_PRODUCT_ID:
        return False, "云端离线授权不适用于当前软件"

    norm_mc = _normalize_worker_machine_code(machine_code)
    if not norm_mc or _normalize_worker_machine_code(payload.get("deviceId") or "") != norm_mc:
        return False, "云端离线授权与当前设备不匹配，请重新登录后重试"

    issued_ms = _parse_iso_or_ms(payload.get("issuedAt"))
    grace_ms = _parse_iso_or_ms(payload.get("graceUntil"))
    expires_ms = _parse_iso_or_ms(payload.get("expiresAt")) if payload.get("expiresAt") else None
    if issued_ms is None or grace_ms is None or grace_ms < issued_ms:
        return False, "云端离线授权时间戳无效，请重新登录后重试"

    current_ms = int(now_ms if now_ms is not None else time.time() * 1000)
    observed = (
        int(max_observed_utc_ms)
        if max_observed_utc_ms is not None
        else _read_worker_max_observed_utc_ms(extra_dirs=extra_dirs, use_registry=use_registry)
    )
    watermark = max(observed, issued_ms)
    if current_ms + WORKER_CLOCK_ROLLBACK_TOLERANCE_MS < watermark:
        return False, "检测到系统时间异常回拨，请校准系统时间并联网刷新授权"

    if current_ms > grace_ms:
        return False, "离线授权已超过 24 小时宽限期，请联网验证后重试"

    permanent = bool(payload.get("permanent") is True or payload.get("planType") == "permanent")
    entitled = permanent or (expires_ms is not None and current_ms <= expires_ms)
    if not entitled:
        return False, "当前账号授权已到期或未激活，请兑换卡密后重试"

    return True, "OK"


def _verify_signed_legacy_license_key(
    license_key: str,
    machine_code: str,
    *,
    remote_public_key_pem=None,
) -> tuple[bool, str]:
    normalized_key = re.sub(r"\s+", "", str(license_key or ""))
    if normalized_key.startswith("PLAIN1."):
        return False, "旧版无签名离线密钥已停用，请登录账号兑换卡密或联系客服换发签名密钥"

    parts = normalized_key.split(".")
    if len(parts) != 3 or not parts[1] or not parts[2]:
        return False, "离线激活密钥格式不正确"

    prefix = parts[0]
    if prefix == "PDFGR1":
        pem = WORKER_LEGACY_PDFGR1_PUBLIC_KEY_PEM
        expected_v = 1
    elif prefix == "PDFGR2":
        pem = (
            WORKER_CLOUD_LEASE_PUBLIC_KEY_PEM
            if getattr(sys, "frozen", False)
            else (remote_public_key_pem or WORKER_CLOUD_LEASE_PUBLIC_KEY_PEM)
        )
        expected_v = 2
    else:
        return False, "离线激活密钥格式不正确"

    try:
        payload_bytes = _b64url_decode(parts[1])
        sig_bytes = _b64url_decode(parts[2])
    except Exception:
        return False, "离线激活密钥内容损坏"

    if not _verify_ed25519_signature(pem, payload_bytes, sig_bytes):
        return False, "离线激活密钥签名校验失败"

    try:
        payload = json.loads(payload_bytes.decode("utf-8"))
    except Exception:
        return False, "离线激活密钥内容损坏"

    if (
        not isinstance(payload, dict)
        or payload.get("v") != expected_v
        or payload.get("product") != WORKER_PRODUCT_ID
        or payload.get("license") != "permanent"
    ):
        return False, "离线激活密钥不适用于此软件"

    norm_mc = _normalize_worker_machine_code(machine_code)
    if not norm_mc or _normalize_worker_machine_code(payload.get("machineCode") or "") != norm_mc:
        return False, "离线激活密钥与当前设备机器码不匹配"

    return True, "OK"


def _worker_trial_checksum(machine_code: str, trial_exports: int) -> str:
    return hashlib.sha256(
        f"{WORKER_TRIAL_CHECKSUM_SALT}|{machine_code}|{trial_exports}".encode("utf-8")
    ).hexdigest()


def _read_worker_trial_used(machine_code: str, *, extra_dirs=None, use_registry: bool = True) -> int:
    norm_mc = _normalize_worker_machine_code(machine_code)
    best_exports = None
    for dir_path in _worker_backup_dirs(extra_dirs):
        trial_path = os.path.join(dir_path, "activation-trial-v2.json")
        if not os.path.exists(trial_path):
            continue
        try:
            with open(trial_path, "r", encoding="utf-8") as fh:
                data = json.load(fh)
            exports = (data or {}).get("trialExports")
            if (
                not isinstance(exports, int)
                or isinstance(exports, bool)
                or data.get("machineCode") != norm_mc
                or data.get("checksum") != _worker_trial_checksum(norm_mc, exports)
            ):
                if best_exports is None or WORKER_TRIAL_LIMIT > best_exports:
                    best_exports = WORKER_TRIAL_LIMIT
                continue
            normalized = max(0, min(WORKER_TRIAL_LIMIT, exports))
            if best_exports is None or normalized > best_exports:
                best_exports = normalized
        except Exception:
            if best_exports is None or WORKER_TRIAL_LIMIT > best_exports:
                best_exports = WORKER_TRIAL_LIMIT

    if use_registry and sys.platform == "win32":
        reg_mc = _read_win_reg_str("TrialMachineCode")
        reg_used_raw = _read_win_reg_str("TrialUsed")
        reg_cs = _read_win_reg_str("TrialChecksum")
        if reg_mc or reg_used_raw is not None or reg_cs:
            try:
                reg_used = int(str(reg_used_raw or ""))
                if reg_mc == norm_mc and reg_cs == _worker_trial_checksum(norm_mc, reg_used):
                    normalized_reg = max(0, min(WORKER_TRIAL_LIMIT, reg_used))
                    if best_exports is None or normalized_reg > best_exports:
                        best_exports = normalized_reg
                elif reg_mc == norm_mc and (best_exports is None or WORKER_TRIAL_LIMIT > best_exports):
                    best_exports = WORKER_TRIAL_LIMIT
            except Exception:
                if reg_mc == norm_mc and (best_exports is None or WORKER_TRIAL_LIMIT > best_exports):
                    best_exports = WORKER_TRIAL_LIMIT

    return best_exports if best_exports is not None else 0


def _record_worker_trial_export(machine_code: str, count: int = 1, *, extra_dirs=None, use_registry: bool = True) -> int:
    norm_mc = _normalize_worker_machine_code(machine_code)
    current = _read_worker_trial_used(norm_mc, extra_dirs=extra_dirs, use_registry=use_registry)
    next_val = max(0, min(WORKER_TRIAL_LIMIT, current + max(0, int(count))))
    checksum = _worker_trial_checksum(norm_mc, next_val)
    record = {
        "machineCode": norm_mc,
        "trialExports": next_val,
        "checksum": checksum,
    }
    for dir_path in _worker_backup_dirs(extra_dirs):
        target = os.path.join(dir_path, "activation-trial-v2.json")
        tmp_path = f"{target}.{os.getpid()}.tmp"
        try:
            os.makedirs(dir_path, exist_ok=True)
            with open(tmp_path, "w", encoding="utf-8") as fh:
                json.dump(record, fh)
            os.replace(tmp_path, target)
        except Exception:
            try:
                if os.path.exists(tmp_path):
                    os.unlink(tmp_path)
            except Exception:
                pass
    if use_registry and sys.platform == "win32":
        _write_win_reg_str("TrialMachineCode", norm_mc)
        _write_win_reg_str("TrialUsed", str(next_val))
        _write_win_reg_str("TrialChecksum", checksum)
    return next_val


def _should_enforce_worker_auth(enforce_auth=None) -> bool:
    if enforce_auth is not None:
        return bool(enforce_auth)
    if getattr(sys, "frozen", False):
        return True
    return os.environ.get("PDF_GUARD_WORKER_ENFORCE_AUTH") == "1"


def verify_worker_auth(
    payload: dict,
    *,
    action: str = "export",
    now_ms=None,
    enforce_auth=None,
    public_key_pem=None,
    extra_dirs=None,
    use_registry: bool = True,
) -> dict:
    if not _should_enforce_worker_auth(enforce_auth):
        return {"allowed": True, "activated": True, "proofType": "dev_bypass"}

    auth = payload.get("_workerAuth")
    if not isinstance(auth, dict) or not _verify_worker_ipc_token(auth.get("ipc"), now_ms=now_ms):
        if action == "recover":
            return {"allowed": True, "activated": False, "proofType": "trial"}
        raise RuntimeError("授权校验失败，请通过官方客户端启动处理任务")

    proof_type = str(auth.get("proofType") or "").strip()
    machine_code = _normalize_worker_machine_code(auth.get("machineCode") or "")

    if proof_type == "cloud_lease":
        ok, err_msg = _verify_cloud_lease_token(
            auth.get("leaseToken") or "",
            machine_code,
            now_ms=now_ms,
            public_key_pem=public_key_pem,
            extra_dirs=extra_dirs,
            use_registry=use_registry,
        )
        if ok:
            return {"allowed": True, "activated": True, "proofType": "cloud_lease", "machineCode": machine_code}
        if action == "recover":
            return {"allowed": True, "activated": False, "proofType": "trial"}
        raise RuntimeError(err_msg)

    if proof_type == "legacy_license":
        ok, err_msg = _verify_signed_legacy_license_key(
            auth.get("licenseKey") or "",
            machine_code,
            remote_public_key_pem=public_key_pem,
        )
        if ok:
            return {"allowed": True, "activated": True, "proofType": "legacy_license", "machineCode": machine_code}
        if action == "recover":
            return {"allowed": True, "activated": False, "proofType": "trial"}
        raise RuntimeError(err_msg)

    if action == "recover":
        return {"allowed": True, "activated": False, "proofType": "trial"}

    if proof_type == "trial":
        if not _is_valid_worker_machine_code(machine_code):
            raise RuntimeError("设备识别信息无效，请通过官方客户端重试")
        files = payload.get("files") or []
        used = _read_worker_trial_used(machine_code, extra_dirs=extra_dirs, use_registry=use_registry)
        remaining = max(0, WORKER_TRIAL_LIMIT - used)
        if remaining <= 0:
            raise RuntimeError(
                f"未激活版本的 {WORKER_TRIAL_LIMIT} 次试用导出额度已用完，请先登录账号并兑换卡密激活"
            )
        if len(files) > remaining:
            raise RuntimeError(f"未激活版本还可试用导出 {remaining} 个文件，请减少本次任务数量或先激活软件")
        return {"allowed": True, "activated": False, "proofType": "trial", "machineCode": machine_code}

    raise RuntimeError("软件尚未激活，请先登录账号并兑换卡密后再导出")


def run(payload, progress_callback=None, input_callback=None, enforce_auth=None):
    mode = payload.get("mode")
    if mode == "unload-lama":
        return unload_lama_sessions()
    if mode == "recover-password":
        # 找回口令不产生输出文件，也不需要输出目录，故在通用批处理校验之前处理。
        recover_auth = verify_worker_auth(payload, action="recover", enforce_auth=enforce_auth)
        recover_options = dict(payload.get("options") or {})
        if not recover_auth.get("activated"):
            requested_limit = recover_options.get("recoverTimeLimitSeconds")
            try:
                parsed_limit = int(float(requested_limit)) if requested_limit is not None else 300
            except Exception:
                parsed_limit = 300
            recover_options["recoverTimeLimitSeconds"] = max(1, min(300, parsed_limit if parsed_limit > 0 else 300))
        return recover_pdf_password(
            payload.get("file") or "",
            recover_options,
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

    auth_decision = verify_worker_auth(payload, action="export", enforce_auth=enforce_auth)

    modes = payload.get("modes")
    if (modes and isinstance(modes, list) and len(modes) > 0) or mode == "pipeline":
        pipeline_modes = modes if (modes and isinstance(modes, list) and len(modes) > 0) else (options.get("modes") or ["unlock"])
        result = run_pipeline_batch(
            pipeline_modes,
            files,
            output_dir,
            options,
            progress_callback,
            input_callback,
        )
    elif mode in ("unlock", "watermark", "annotations"):
        result = run_generic_batch(
            mode,
            files,
            output_dir,
            options,
            progress_callback,
            input_callback,
        )
    else:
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
        result = {"ok": True, "items": results}

    if auth_decision.get("proofType") == "trial":
        successful_exports = sum(
            1 for item in (result.get("items") or []) if item.get("ok") and item.get("output")
        )
        if successful_exports > 0:
            _record_worker_trial_export(auth_decision["machineCode"], successful_exports)

    return result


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
