import json
import os
import sys
from dataclasses import dataclass
from pathlib import Path

if hasattr(sys.stdout, "reconfigure"):
    sys.stdin.reconfigure(encoding="utf-8")
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")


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
    if missing:
        raise RuntimeError(
            "缺少 Python 依赖："
            + ", ".join(missing)
            + "。请在项目目录运行：python -m pip install -r requirements.txt"
        )


ensure_deps()

import fitz
from pypdf import PdfReader, PdfWriter
from pypdf.generic import ContentStream, DecodedStreamObject, NameObject


@dataclass
class Result:
    file: str
    ok: bool
    output: str = ""
    message: str = ""


def safe_output_path(input_path: str, output_dir: str, suffix: str) -> str:
    source = Path(input_path)
    target_dir = Path(output_dir)
    target_dir.mkdir(parents=True, exist_ok=True)
    base = source.stem
    candidate = target_dir / f"{base}{suffix}.pdf"
    index = 2
    while candidate.exists():
        candidate = target_dir / f"{base}{suffix}-{index}.pdf"
        index += 1
    return str(candidate)


def open_reader(input_path: str, password: str):
    reader = PdfReader(input_path)
    if reader.is_encrypted:
        result = reader.decrypt(password or "")
        if result == 0:
            raise RuntimeError("PDF 已加密，打开密码不正确或未提供")
    return reader


def remove_edit_lock(input_path: str, output_path: str, password: str):
    reader = open_reader(input_path, password)
    writer = PdfWriter()
    for page in reader.pages:
        writer.add_page(page)
    if reader.metadata:
        writer.add_metadata(dict(reader.metadata))
    with open(output_path, "wb") as file:
        writer.write(file)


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


def write_content_stream(page, operations):
    content = ContentStream(page.get_contents(), page.pdf)
    content.operations = operations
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
                    blocks.append((index, cursor))
                    index = cursor + 1
                    break
        else:
            index += 1
            continue
    return blocks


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
        start = index
        end = index
        if index >= 2 and operator_name(operations[index - 1][1]) == "cm" and (is_rotated_matrix(operations[index - 1][0]) or is_large_matrix(operations[index - 1][0])):
            start = index - 2 if operator_name(operations[index - 2][1]) == "q" else index - 1
        if start < index and index + 1 < len(operations) and operator_name(operations[index + 1][1]) == "Q":
            end = index + 1
        blocks.append((start, end))
    return blocks if len(blocks) >= 2 or watermark_xobjects else []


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


def filter_content_watermarks(page, layer_names: set[str]) -> bool:
    contents = page.get_contents()
    if contents is None:
        return False

    content = ContentStream(contents, page.pdf)
    low_alpha_states = low_alpha_graphics_states(page)
    watermark_xobjects = collect_watermark_xobjects(page)
    blocks: list[tuple[int, int]] = []
    blocks.extend(collect_watermark_artifact_blocks(content))
    blocks.extend(collect_repeated_transparent_text_blocks(content, low_alpha_states))
    blocks.extend(collect_transparent_xobject_blocks(content, low_alpha_states, watermark_xobjects))

    if layer_names:
        filtered = []
        skip_depth = 0
        changed = False
        for operands, operator in content.operations:
            op = operator_name(operator)
            starts_matching_layer = (
                op == "BDC"
                and len(operands) >= 2
                and str(operands[0]) == "/OC"
                and str(operands[1]) in layer_names
            )
            if starts_matching_layer:
                skip_depth = 1
                changed = True
                continue
            if skip_depth:
                if op in {"BDC", "BMC"}:
                    skip_depth += 1
                elif op == "EMC":
                    skip_depth -= 1
                continue
            filtered.append((operands, operator))
        if changed:
            content.operations = filtered

    if not blocks and len(content.operations) == len(ContentStream(contents, page.pdf).operations):
        return False

    skip_indexes = set()
    for start, end in blocks:
        skip_indexes.update(range(start, end + 1))
    if skip_indexes:
        content.operations = [operation for index, operation in enumerate(content.operations) if index not in skip_indexes]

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


def remove_soft_watermark(input_path: str, output_path: str, password: str):
    reader = open_reader(input_path, password)
    layer_names = collect_soft_watermark_properties(reader, [])
    writer = PdfWriter()
    removed_content = 0

    for page in reader.pages:
        if filter_content_watermarks(page, layer_names):
            removed_content += 1
        writer.add_page(page)

    if reader.metadata:
        writer.add_metadata(dict(reader.metadata))

    if removed_content:
        with open(output_path, "wb") as file:
            writer.write(file)
        return

    if remove_watermark_annotations(input_path, output_path, password):
        return

    raise RuntimeError("未发现可安全自动移除的浮水印")


def remove_all_annotations(input_path: str, output_path: str, password: str):
    doc = fitz.open(input_path)
    if doc.needs_pass:
        if not doc.authenticate(password or ""):
            raise RuntimeError("PDF 已加密，打开密码不正确或未提供")

    removed = 0
    for page in doc:
        for annot in list(page.annots() or []):
            page.delete_annot(annot)
            removed += 1

    if removed == 0:
        doc.close()
        raise RuntimeError("未发现可清理的 PDF 注释")

    doc.save(output_path, garbage=4, deflate=True, clean=True)
    doc.close()


def run(payload):
    mode = payload.get("mode")
    files = payload.get("files") or []
    output_dir = payload.get("outputDir") or ""
    options = payload.get("options") or {}
    if not files:
        raise RuntimeError("请选择至少一个 PDF 文件")
    if not output_dir:
        raise RuntimeError("请选择输出目录")

    results = []
    for file_path in files:
        try:
            if not os.path.isfile(file_path):
                raise RuntimeError("文件不存在")
            if mode == "unlock":
                output = safe_output_path(file_path, output_dir, "-unlocked")
                remove_edit_lock(file_path, output, options.get("sourcePassword", ""))
                results.append(Result(file_path, True, output, "已移除编辑限制").__dict__)
            elif mode == "watermark":
                output = safe_output_path(file_path, output_dir, "-watermark-removed")
                remove_soft_watermark(
                    file_path,
                    output,
                    options.get("sourcePassword", ""),
                )
                results.append(Result(file_path, True, output, "已清理浮水印").__dict__)
            elif mode == "annotations":
                output = safe_output_path(file_path, output_dir, "-annotations-removed")
                remove_all_annotations(file_path, output, options.get("sourcePassword", ""))
                results.append(Result(file_path, True, output, "已清理所有注释").__dict__)
            else:
                raise RuntimeError("未知处理模式")
        except Exception as exc:
            results.append(Result(file_path, False, "", str(exc)).__dict__)
    return {"ok": True, "items": results}


def main():
    payload = json.loads(sys.stdin.read() or "{}")
    try:
        print(json.dumps(run(payload), ensure_ascii=True))
    except Exception as exc:
        print(json.dumps({"ok": False, "error": str(exc), "items": []}, ensure_ascii=True))


if __name__ == "__main__":
    main()
