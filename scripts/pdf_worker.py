import base64
import io
import json
import os
import re
import sys
import tempfile
from concurrent.futures import FIRST_COMPLETED, ProcessPoolExecutor, wait
from dataclasses import dataclass
from pathlib import Path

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
    field_type = inherited_field_value(annotation, "/FT")
    value = inherited_field_value(annotation, "/V")
    value = value.get_object() if hasattr(value, "get_object") else value
    return field_type == "/Sig" or (hasattr(value, "get") and value.get("/Type") == "/Sig")


def convert_signature_to_stamp(annotation):
    annotation[NameObject("/Subtype")] = NameObject("/Stamp")
    for key in ("/FT", "/V", "/T", "/TU", "/TM", "/Parent", "/Kids", "/Lock", "/SV", "/Ff"):
        annotation.pop(NameObject(key), None)


def remove_signature_certification(writer: PdfWriter) -> tuple[int, bool]:
    removed_signatures = 0
    certification_removed = "/Perms" in writer._root_object

    for page_index, page in enumerate(writer.pages):
        annotations = page.get("/Annots")
        if not annotations:
            continue
        kept_annotations = ArrayObject()
        for annotation_ref in annotations:
            annotation = annotation_ref.get_object()
            if not is_signature_field(annotation):
                kept_annotations.append(annotation_ref)
                continue

            removed_signatures += 1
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
    if acroform_ref is not None:
        acroform = acroform_ref.get_object()
        fields = acroform.get("/Fields") or []
        kept_fields = ArrayObject(
            field_ref
            for field_ref in fields
            if not is_signature_field(field_ref.get_object())
        )
        if kept_fields:
            acroform[NameObject("/Fields")] = kept_fields
            acroform.pop(NameObject("/SigFlags"), None)
        else:
            writer._root_object.pop(NameObject("/AcroForm"), None)

    writer._root_object.pop(NameObject("/Perms"), None)
    return removed_signatures, certification_removed


def remove_signature_lock(input_path: str) -> int:
    reader = PdfReader(input_path, strict=False)
    writer = PdfWriter()
    writer.clone_document_from_reader(reader)
    removed_signatures, certification_removed = remove_signature_certification(writer)
    if not removed_signatures and not certification_removed:
        return 0

    input_path_obj = Path(input_path)
    temporary_path = None
    try:
        with tempfile.NamedTemporaryFile(
            prefix=f".{input_path_obj.stem}-signature-",
            suffix=".pdf",
            dir=input_path_obj.parent,
            delete=False,
        ) as temporary:
            temporary_path = temporary.name
            writer.write(temporary)
        os.replace(temporary_path, input_path)
        temporary_path = None
    finally:
        if temporary_path:
            try:
                os.unlink(temporary_path)
            except FileNotFoundError:
                pass
    return removed_signatures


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
                if not is_screen_annotation(document, annot):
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


def remove_edit_lock(input_path: str, output_path: str, password: str, convert_screens: bool = True) -> tuple[int, int]:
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
    removed_signatures = remove_signature_lock(output_path)
    return removed_signatures, converted_screens


def remove_edit_lock_job(file_path: str, output_path: str, password: str, options: dict = None):
    options = options or {}
    convert_screens = bool(options.get("convertScreenAnnotations", True))
    removed_signatures, converted_screens = remove_edit_lock(file_path, output_path, password, convert_screens=convert_screens)
    details = []
    if removed_signatures:
        details.append("已保留签章外观并移除数字签名验证")
    if converted_screens:
        details.append(f"已将 {converted_screens} 个 Screen 注释转换为普通图片")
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
        properties = resources.get("/Properties") or {}
        properties = properties.get_object() if hasattr(properties, "get_object") else properties
        for prop_name, prop_ref in properties.items():
            try:
                prop = prop_ref.get_object()
            except Exception:
                prop = prop_ref
            values = [str(prop_name)]
            for key in ("/Name", "/Intent", "/Usage"):
                if key in prop:
                    values.append(str(prop.get(key)))
            if any(text_matches_hints(value, hints) for value in values):
                matches.add(str(prop_name))

    try:
        for ocg in reader.trailer["/Root"].get("/OCProperties", {}).get("/OCGs", []):
            ocg_obj = ocg.get_object()
            name = str(ocg_obj.get("/Name", ""))
            if text_matches_hints(name, hints):
                for page in reader.pages:
                    resources = page.get("/Resources") or {}
                    properties = resources.get("/Properties") or {}
                    properties = properties.get_object() if hasattr(properties, "get_object") else properties
                    for prop_name, prop_ref in properties.items():
                        if getattr(prop_ref, "idnum", None) == getattr(ocg, "idnum", None):
                            matches.add(str(prop_name))
    except Exception:
        pass

    return matches


def low_alpha_graphics_states(page) -> set[str]:
    resources = page.get("/Resources") or {}
    states = resources.get("/ExtGState") or {}
    states = states.get_object() if hasattr(states, "get_object") else states
    matches: set[str] = set()
    for name, value in states.items():
        try:
            state = value.get_object()
        except Exception:
            state = value
        fill_alpha = state.get("/ca")
        stroke_alpha = state.get("/CA")
        if (fill_alpha is not None and float(fill_alpha) <= 0.35) or (stroke_alpha is not None and float(stroke_alpha) <= 0.35):
            matches.add(str(name))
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


def collect_transparent_xobject_blocks(content, low_alpha_states: set[str], watermark_xobjects: set[str]) -> list[tuple[int, int]]:
    if not low_alpha_states:
        return []
    blocks: list[tuple[int, int]] = []
    operations = content.operations
    active_low_alpha = False
    for index, (operands, operator) in enumerate(operations):
        op = operator_name(operator)
        if op == "gs":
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
    xobjects = resources.get("/XObject") or {}
    xobjects = xobjects.get_object() if hasattr(xobjects, "get_object") else xobjects
    matches: set[str] = set()
    for name, ref in xobjects.items():
        try:
            obj = ref.get_object()
        except Exception:
            obj = ref
        values = [str(name)]
        for key in ("/Name", "/Subtype", "/Type"):
            if key in obj:
                values.append(str(obj.get(key)))
        if any(text_matches_hints(value, list(WATERMARK_HINTS)) for value in values):
            matches.add(str(name))
    return matches


def resolved_object(value):
    try:
        return value.get_object()
    except Exception:
        return value


def form_xobjects(value) -> dict:
    obj = resolved_object(value)
    resources = resolved_object(obj.get("/Resources") or {})
    return resolved_object(resources.get("/XObject") or {})


def form_bbox_size(value) -> tuple[float, float]:
    bbox = resolved_object(value).get("/BBox") or []
    if len(bbox) != 4:
        return 0.0, 0.0
    try:
        return abs(float(bbox[2]) - float(bbox[0])), abs(float(bbox[3]) - float(bbox[1]))
    except (TypeError, ValueError):
        return 0.0, 0.0


def form_structure_signature(value, pdf):
    obj = resolved_object(value)
    try:
        content = ContentStream(obj, pdf)
    except Exception:
        return None
    child_types = []
    for _name, child_ref in form_xobjects(obj).items():
        child = resolved_object(child_ref)
        child_types.append((str(child.get("/Subtype", "")), form_bbox_size(child)))
    return obj.get_data(), form_bbox_size(obj), tuple(sorted(child_types))


def contains_text_or_image(value, pdf, visited=None) -> bool:
    visited = visited if visited is not None else set()
    obj = resolved_object(value)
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
    if str(obj.get("/Subtype", "")) != "/Form":
        return False
    try:
        content = ContentStream(obj, pdf)
    except Exception:
        return False

    calls = [str(operands[0]) for operands, operator in content.operations if operator_name(operator) == "Do" and operands]
    xobjects = form_xobjects(obj)
    children = [xobjects.get(NameObject(name)) for name in calls]
    children = [child for child in children if child is not None and str(resolved_object(child).get("/Subtype", "")) == "/Form"]

    if len(calls) == 1 and len(children) == 1:
        return is_repeated_tiled_form(children[0], pdf, page_width, page_height, depth + 1)
    if len(calls) < 8 or len(children) != len(calls):
        return False

    signatures = [form_structure_signature(child, pdf) for child in children]
    if not signatures[0] or any(signature != signatures[0] for signature in signatures[1:]):
        return False

    tile_width, tile_height = form_bbox_size(children[0])
    if not tile_width or not tile_height or tile_width * tile_height > page_width * page_height * 0.08:
        return False

    placements = []
    for child in children:
        matrix = resolved_object(child).get("/Matrix") or []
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
    xobjects = resolved_object(resources.get("/XObject") or {})
    page_width = float(page.mediabox.width)
    page_height = float(page.mediabox.height)
    matches = set()
    for name, ref in xobjects.items():
        obj = resolved_object(ref)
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
    xobjects = resources.get("/XObject") or {}
    xobjects = xobjects.get_object() if hasattr(xobjects, "get_object") else xobjects
    names: dict[int, str] = {}
    for name, ref in xobjects.items():
        xref = getattr(ref, "idnum", None)
        if xref is not None:
            names[int(xref)] = str(name)
    return names


def page_image_xobject_names(page) -> set[str]:
    resources = resolved_object(page.get("/Resources") or {})
    xobjects = resolved_object(resources.get("/XObject") or {})
    return {
        str(name)
        for name, ref in xobjects.items()
        if str(resolved_object(ref).get("/Subtype", "")) == "/Image"
    }


def remove_xobject_resource_entries(page, names: set[str]):
    if not names:
        return
    resources = page.get("/Resources") or {}
    xobjects = resources.get("/XObject") or {}
    xobjects = xobjects.get_object() if hasattr(xobjects, "get_object") else xobjects
    for name in names:
        key = NameObject(name)
        if key in xobjects:
            del xobjects[key]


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


def filter_content_watermarks(
    page,
    layer_names: set[str],
    footer_image_names: set[str] | None = None,
    removable_image_names: set[str] | None = None,
) -> bool:
    contents = page.get_contents()
    if contents is None:
        return False

    content = ContentStream(contents, page.pdf)
    low_alpha_states = low_alpha_graphics_states(page)
    watermark_xobjects = collect_watermark_xobjects(page)
    tiled_form_xobjects = collect_tiled_form_watermark_xobjects(page)
    blocks: list[tuple[int, int]] = []
    blocks.extend(collect_layer_blocks(content, layer_names))
    blocks.extend(collect_watermark_artifact_blocks(content))
    blocks.extend(collect_pagination_header_vector_watermark_blocks(content, page))
    blocks.extend(collect_repeated_transparent_text_blocks(content, low_alpha_states))
    blocks.extend(collect_transparent_xobject_blocks(content, low_alpha_states, watermark_xobjects))
    blocks.extend(collect_named_xobject_blocks(content, tiled_form_xobjects))
    blocks.extend(collect_footer_image_blocks(content, footer_image_names or set()))
    blocks.extend(collect_footer_image_blocks(content, removable_image_names or set()))

    if not blocks:
        return False

    skip_indexes = set()
    for start, end in blocks:
        skip_indexes.update(range(start, end + 1))
    if not skip_indexes:
        return False

    content.operations = [operation for index, operation in enumerate(content.operations) if index not in skip_indexes]
    remove_xobject_resource_entries(
        page,
        (footer_image_names or set()) | (removable_image_names or set()) | tiled_form_xobjects,
    )

    write_content_stream(page, content.operations)
    return True


def remove_watermark_annotations(input_path: str, output_path: str, password: str) -> bool:
    doc = fitz.open(input_path)
    if doc.needs_pass:
        if not doc.authenticate(password or ""):
            raise RuntimeError("PDF 已加密，打开密码不正确或未提供")

    removed = 0
    for page in doc:
        annotations = list(page.annots() or [])
        for annot in annotations:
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
            for rect in page_ranges:
                page.add_redact_annot(rect, fill=(1, 1, 1))
                removed += 1
            if page_ranges:
                page.apply_redactions()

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
        for rect, text, _zone in candidates:
            normalized = normalize_footer_text(text)
            appears_in_header_and_footer = zones_by_text.get(normalized, set()) == {"header", "footer"}
            zone_allowed = (_zone == "header" and auto_clear_header) or (_zone == "footer" and auto_clear_footer)
            should_remove = text_counts.get(normalized, 0) >= 2 or appears_in_header_and_footer or is_page_number_text(text)
            if not zone_allowed or not should_remove:
                continue
            redaction_rect = rect + (-2, -1, 2, 1)
            page.add_redact_annot(redaction_rect, fill=(1, 1, 1))
            removed += 1
            page_removed += 1
        if page_removed:
            page.apply_redactions()
    return removed


def remove_soft_watermark(input_path: str, output_path: str, password: str, options: dict) -> int:
    reader = open_reader(input_path, password)
    layer_names = collect_soft_watermark_properties(reader, [])
    footer_image_xrefs = collect_repeated_footer_image_xrefs(input_path, password)
    remove_non_primary_images = bool(options.get("removeNonPrimaryImages"))
    primary_image_xrefs = collect_primary_page_image_xrefs(input_path, password) if remove_non_primary_images else {}
    writer = PdfWriter()
    removed_content = 0
    non_primary_image_pages = 0

    for page_index, page in enumerate(reader.pages):
        names_by_xref = page_xobject_names_by_xref(page)
        footer_image_names = {names_by_xref[xref] for xref in footer_image_xrefs.get(page_index, set()) if xref in names_by_xref}
        removable_image_names: set[str] = set()
        primary_xref = primary_image_xrefs.get(page_index)
        if primary_xref is not None and primary_xref in names_by_xref:
            primary_name = names_by_xref[primary_xref]
            removable_image_names = page_image_xobject_names(page) - {primary_name}
            if removable_image_names:
                non_primary_image_pages += 1
        if filter_content_watermarks(page, layer_names, footer_image_names, removable_image_names):
            removed_content += 1
        writer.add_page(page)

    if reader.metadata:
        writer.add_metadata(dict(reader.metadata))

    if removed_content:
        with open(output_path, "wb") as file:
            writer.write(file)
        return non_primary_image_pages

    if remove_watermark_annotations(input_path, output_path, password):
        return non_primary_image_pages

    raise RuntimeError("未发现可安全自动移除的浮水印")


def remove_all_annotations(input_path: str, output_path: str, password: str, options: dict) -> tuple[int, int]:
    doc = fitz.open(input_path)
    if doc.needs_pass:
        if not doc.authenticate(password or ""):
            raise RuntimeError("PDF 已加密，打开密码不正确或未提供")

    removed_annotations = 0
    for page in doc:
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
}

HARD_WATERMARK_DPI_PRESETS = {
    "balanced": 216,
    "high": 300,
}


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
    }


def clean_hard_watermark_pixels(pixmap, cleanup_options: dict) -> tuple[object, int]:
    min_rgb = cleanup_options["min_rgb"]
    max_rgb = cleanup_options["max_rgb"]
    neutral_tolerance = cleanup_options["neutral_tolerance"]
    pixels = np.frombuffer(pixmap.samples, dtype=np.uint8).reshape(-1, 3).copy()
    picked_colors = cleanup_options["picked_colors"]
    picked_tolerance = cleanup_options["picked_color_tolerance"]
    if picked_colors:
        packed = (
            (pixels[:, 0].astype(np.uint32) << 16)
            | (pixels[:, 1].astype(np.uint32) << 8)
            | pixels[:, 2].astype(np.uint32)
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
        matches = unique_matches[inverse]
        pixels[matches] = 255
        removed = int(matches.sum())
    else:
        brightest = pixels.max(axis=1)
        darkest = pixels.min(axis=1)
        chroma = brightest - darkest
        neutral_mask = (
            (darkest >= min_rgb)
            & (brightest <= max_rgb)
            & (chroma <= neutral_tolerance)
        )
        pixels[neutral_mask] = 255
        removed = int(neutral_mask.sum())

    cleaned = fitz.Pixmap(fitz.csRGB, pixmap.width, pixmap.height, pixels.tobytes(), False)
    return cleaned, removed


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
        analyzed_pixels = int(pixels.shape[0])
        if analyzed_pixels == 0:
            raise RuntimeError("框选区域内未发现非白色水印像素")

        unique_colors, color_counts = np.unique(pixels, axis=0, return_counts=True)
        remaining = {
            tuple(int(channel) for channel in color): int(count)
            for color, count in zip(unique_colors, color_counts)
        }
        palette = []
        covered_pixels = 0
        while remaining and len(palette) < HARD_WATERMARK_MAX_ANALYZED_COLORS:
            sample = max(remaining, key=remaining.get)
            palette.append(sample)
            covered = [color for color in remaining if analyzed_color_matches(color, sample, tolerance)]
            for color in covered:
                covered_pixels += remaining.pop(color)

        colors = [
            {
                "r": red,
                "g": green,
                "b": blue,
                "hex": f"#{red:02x}{green:02x}{blue:02x}",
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
            "truncated": bool(remaining),
            "nativeResolution": native_matrix is not None,
            "analysisDpi": ((render_matrix.a + render_matrix.d) / 2) * 72,
            "analysisWidth": pixmap.width,
            "analysisHeight": pixmap.height,
        }
    finally:
        document.close()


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


def render_and_clean_hard_watermark_page(input_path: str, password: str, page_index: int, cleanup_options: dict):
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
        cleaned, page_removed_pixels = clean_hard_watermark_pixels(pixmap, cleanup_options)
        png_bytes = cleaned.tobytes("png")
        return page_index, page_width, page_height, png_bytes, page_removed_pixels, is_native
    finally:
        source.close()


def remove_watermark_job(file_path: str, output_path: str, password: str, options: dict):
    non_primary_image_pages = remove_soft_watermark(
        file_path,
        output_path,
        password,
        options,
    )
    message = "已清理浮水印"
    if options.get("removeNonPrimaryImages"):
        message += f"，{non_primary_image_pages} 页已删除主体图片以外的图片"
    return Result(file_path, True, output_path, message).__dict__


def remove_annotations_job(file_path: str, output_path: str, password: str, options: dict):
    removed_annotations, removed_header_footer_text = remove_all_annotations(
        file_path,
        output_path,
        password,
        options,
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


def remove_hard_watermark(input_path: str, output_path: str, password: str, options: dict, page_progress=None):
    source = fitz.open(input_path)
    if source.needs_pass:
        if not source.authenticate(password or ""):
            source.close()
            raise RuntimeError("PDF 已加密，打开密码不正确或未提供")

    cleanup_options = hard_watermark_options(options)
    total_pages = source.page_count
    source_metadata = dict(source.metadata) if source.metadata else None
    source.close()

    removed_pixels = 0
    native_resolution_pages = 0
    output = fitz.open()

    if total_pages > 1 and DEFAULT_CONCURRENCY > 1:
        max_workers = min(DEFAULT_CONCURRENCY, total_pages)
        futures = {}
        with ProcessPoolExecutor(max_workers=max_workers) as executor:
            for p_idx in range(total_pages):
                fut = executor.submit(
                    render_and_clean_hard_watermark_page,
                    input_path,
                    password,
                    p_idx,
                    cleanup_options,
                )
                futures[fut] = p_idx

            page_results = {}
            done_count = 0
            for fut in futures:
                p_idx, width, height, png_bytes, page_removed, is_native = fut.result()
                page_results[p_idx] = (width, height, png_bytes, page_removed, is_native)
                done_count += 1
                if page_progress:
                    page_progress(done_count, total_pages)

        for p_idx in range(total_pages):
            width, height, png_bytes, page_removed, is_native = page_results[p_idx]
            removed_pixels += page_removed
            if is_native:
                native_resolution_pages += 1
            target_page = output.new_page(width=width, height=height)
            target_page.insert_image(target_page.rect, stream=png_bytes)
    else:
        source = fitz.open(input_path)
        if source.needs_pass and password:
            source.authenticate(password)
        scale = cleanup_options["dpi"] / 72
        fallback_matrix = fitz.Matrix(scale, scale)
        for page_number, page in enumerate(source, start=1):
            matrix = native_scan_page_matrix(page)
            if matrix is None:
                matrix = fallback_matrix
            else:
                native_resolution_pages += 1
            pixmap = page.get_pixmap(matrix=matrix, alpha=False, colorspace=fitz.csRGB)
            cleaned, page_removed_pixels = clean_hard_watermark_pixels(pixmap, cleanup_options)
            removed_pixels += page_removed_pixels
            target_page = output.new_page(width=page.rect.width, height=page.rect.height)
            target_page.insert_image(target_page.rect, pixmap=cleaned)
            pixmap = None
            cleaned = None
            if page_progress:
                page_progress(page_number, total_pages)
        source.close()

    if source_metadata:
        output.set_metadata(source_metadata)

    if removed_pixels == 0:
        output.close()
        raise RuntimeError("未发现符合阈值的浅色硬水印像素")

    output.save(output_path, garbage=4, deflate=True)
    output.close()
    return native_resolution_pages, total_pages - native_resolution_pages, cleanup_options["dpi"]


def inspect_pdf_edit_lock(document: fitz.Document) -> dict:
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

    has_sig_lock = False
    try:
        catalog_xref = document.pdf_catalog()
        if catalog_xref:
            catalog_str = document.xref_object(catalog_xref)
            if "/SigFlags" in catalog_str or "/Perms" in catalog_str:
                has_sig_lock = True
                restrictions.append("包含数字签名/只读锁定标记")
    except Exception:
        pass

    screen_annot_count = 0
    try:
        for p in document:
            for a in p.annots():
                if is_screen_annotation(document, a):
                    screen_annot_count += 1
    except Exception:
        pass

    if screen_annot_count > 0:
        restrictions.append(f"包含 {screen_annot_count} 个 Screen 多媒体注释（将转为普通图片）")

    has_lock = len(restrictions) > 0 or has_sig_lock or document.is_encrypted or (perms not in (-4, 0xFFFFFFFC))
    if has_lock:
        details = "、".join(restrictions) if restrictions else "设置了权限密码保护"
        return {
            "hasLock": True,
            "canRemove": True,
            "restrictions": restrictions,
            "lockStatus": "locked",
            "info": f"已检测到编辑锁与权限限制（{details}）。本软件支持 100% 完全去除此编辑锁，处理后将彻底恢复全部编辑、打印与复制权限！",
        }
    else:
        return {
            "hasLock": False,
            "canRemove": True,
            "restrictions": [],
            "lockStatus": "unlocked",
            "info": "未检测到编辑锁（当前文档无编辑、打印或复制限制，已具备完整权限）。",
        }


def render_pdf_preview_effect(input_path: str, password: str, page_number: int, process_mode: str, options: dict = None):
    if not os.path.isfile(input_path):
        raise RuntimeError("文件不存在")
    options = options or {}
    mode = process_mode or "watermark"

    if mode == "unlock":
        document, page, selected_page = open_pdf_preview_page(input_path, password, page_number)
        try:
            lock_info = inspect_pdf_edit_lock(document)
            if options.get("convertScreenAnnotations", True):
                try:
                    convert_screen_annotations_to_images(document)
                except Exception:
                    pass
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
            document.close()

    elif mode == "hardWatermark":
        document, page, selected_page = open_pdf_preview_page(input_path, password, page_number)
        try:
            cleanup_options = hard_watermark_options(options)
            scale = cleanup_options["dpi"] / 72
            fallback_matrix = fitz.Matrix(scale, scale)
            matrix = native_scan_page_matrix(page) or fallback_matrix
            pixmap = page.get_pixmap(matrix=matrix, alpha=False, colorspace=fitz.csRGB)
            cleaned, removed_pixels = clean_hard_watermark_pixels(pixmap, cleanup_options)
            preview_image = cleaned.tobytes("jpeg", jpg_quality=PDF_PREVIEW_DISPLAY_JPEG_QUALITY)
            info = f"已识别并清理 {removed_pixels:,} 个硬水印像素" if removed_pixels > 0 else "未检测到符合设定阈值的浅色硬水印像素（若水印较深或为彩色，请框选区域分析色阶）"
            return {
                "ok": True,
                "page": selected_page,
                "pageCount": document.page_count,
                "width": cleaned.width,
                "height": cleaned.height,
                "renderScale": matrix.a,
                "removedPixels": removed_pixels,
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
        reader = open_reader(input_path, password)
        page_count = len(reader.pages)
        if page_count == 0:
            raise RuntimeError("PDF 没有可预览页面")
        selected_page = max(0, min(int(page_number or 0), page_count - 1))

        layer_names = collect_soft_watermark_properties(reader, [])
        footer_image_xrefs = collect_repeated_footer_image_xrefs(input_path, password)
        remove_non_primary_images = bool(options.get("removeNonPrimaryImages"))
        primary_image_xrefs = collect_primary_page_image_xrefs(input_path, password) if remove_non_primary_images else {}

        writer = PdfWriter()
        removed_content = 0
        for p_idx, p in enumerate(reader.pages):
            names_by_xref = page_xobject_names_by_xref(p)
            footer_image_names = {names_by_xref[xref] for xref in footer_image_xrefs.get(p_idx, set()) if xref in names_by_xref}
            removable_image_names = set()
            primary_xref = primary_image_xrefs.get(p_idx)
            if primary_xref is not None and primary_xref in names_by_xref:
                primary_name = names_by_xref[primary_xref]
                removable_image_names = page_image_xobject_names(p) - {primary_name}
            if filter_content_watermarks(p, layer_names, footer_image_names, removable_image_names):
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

        doc = fitz.open(input_path)
        try:
            if doc.needs_pass and not doc.authenticate(password or ""):
                raise RuntimeError("PDF 已加密，打开密码不正确或未提供")
            removed_annots = 0
            for p in doc:
                for annot in list(p.annots() or []):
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


def run_generic_batch(mode, files, output_dir, options, progress_callback, input_callback):
    total_files = len(files)
    results = [None] * total_files
    jobs = []
    reserved_paths = set()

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
            suffix = suffix_map.get(mode, "-processed")
            output_path = safe_output_path(file_path, output_dir, suffix, reserved_paths)
            jobs.append((index, file_path, output_path, source_password))
        except Exception as exc:
            emit_result(index, Result(file_path, False, "", str(exc)).__dict__)

    if not jobs:
        return {"ok": True, "items": results}

    concurrency = min(DEFAULT_CONCURRENCY, len(jobs) or 1)
    runner = job_fn_map[mode]
    next_job = 0
    active = {}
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
                active[future] = (index, file_path)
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
                index, file_path = active.pop(future)
                try:
                    item = future.result()
                except Exception as exc:
                    item = Result(file_path, False, "", str(exc)).__dict__
                emit_result(index, item)

    return {"ok": True, "items": results}


def run_unlock_batch(files, output_dir, options, progress_callback, input_callback):
    return run_generic_batch("unlock", files, output_dir, options, progress_callback, input_callback)


def run(payload, progress_callback=None, input_callback=None):
    mode = payload.get("mode")
    if mode == "check-password":
        options = payload.get("options") or {}
        return check_pdf_password(
            payload.get("file") or "",
            options.get("sourcePassword", ""),
        )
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
    if not files:
        raise RuntimeError("请选择至少一个 PDF 文件")
    if not output_dir:
        raise RuntimeError("请选择输出目录")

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
    for index, file_path in enumerate(files):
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
                output = safe_output_path(file_path, output_dir, "-hard-watermark-removed")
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
                )
                if options.get("hardWatermarkColors"):
                    message = f"已按 {len(options['hardWatermarkColors'])} 个分析色阶清理硬水印"
                else:
                    message = "已实验性清理硬水印"
                if native_resolution_pages:
                    message += f"，{native_resolution_pages} 页保持原图分辨率"
                if fallback_pages:
                    message += f"，{fallback_pages} 页按 {fallback_dpi} DPI 处理"
                results.append(Result(file_path, True, output, message).__dict__)
            else:
                raise RuntimeError("未知处理模式")
        except Exception as exc:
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
