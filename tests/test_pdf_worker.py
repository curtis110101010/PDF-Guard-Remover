import base64
import itertools
import json
import multiprocessing
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

# Add project root to sys.path
sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

multiprocessing.freeze_support()

import fitz
import numpy as np
import pypdf
import scripts.pdf_worker as worker


class TestPdfWorker(unittest.TestCase):
    def setUp(self):
        self.temp_dir = tempfile.TemporaryDirectory()
        self.dir_path = self.temp_dir.name

    def tearDown(self):
        self.temp_dir.cleanup()

    def create_sample_pdf(self, name="sample.pdf", pages=2, add_annotation=False):
        pdf_path = os.path.join(self.dir_path, name)
        doc = fitz.open()
        for i in range(pages):
            page = doc.new_page(width=595, height=842)
            page.insert_text((50, 100), f"Page {i + 1} Content", fontsize=20, color=(0, 0, 0))
            if add_annotation:
                page.add_highlight_annot(fitz.Rect(50, 90, 200, 110))
        doc.save(pdf_path)
        doc.close()
        return pdf_path

    def create_hard_watermark_pdf(self, name="hard_wm.pdf", pages=2):
        pdf_path = os.path.join(self.dir_path, name)
        doc = fitz.open()
        for i in range(pages):
            page = doc.new_page(width=595, height=842)
            page.insert_text((50, 100), f"Main Black Text {i + 1}", fontsize=24, color=(0, 0, 0))
            # Insert light gray watermark (around rgb 210, 210, 210)
            page.insert_text((100, 300), "CONFIDENTIAL WATERMARK", fontsize=36, color=(0.82, 0.82, 0.82))
        doc.save(pdf_path)
        doc.close()
        return pdf_path

    def create_tiled_rotated_watermark_pdf(self, name="tiled_wm.pdf", pages=2):
        import io
        from pypdf import PdfReader, PdfWriter
        from pypdf.generic import DictionaryObject, FloatObject, NameObject, DecodedStreamObject

        pdf_path = os.path.join(self.dir_path, name)
        doc = fitz.open()
        for i in range(pages):
            page = doc.new_page(width=595, height=842)
            page.insert_text((85, 200), f"Legitimate Document Content {i + 1}", fontsize=18)
            pix1 = fitz.Pixmap(fitz.csRGB, (0, 0, 50, 50), 0)
            pix1.clear_with(200)
            page.insert_image(fitz.Rect(100, 50, 150, 100), pixmap=pix1)
            pix2 = fitz.Pixmap(fitz.csRGB, (0, 0, 40, 40), 0)
            pix2.clear_with(150)
            page.insert_image(fitz.Rect(100, 300, 140, 340), pixmap=pix2)
        pdf_bytes = doc.tobytes()
        doc.close()

        reader = PdfReader(io.BytesIO(pdf_bytes))
        writer = PdfWriter()
        for p in reader.pages:
            gs1 = DictionaryObject({NameObject("/ca"): FloatObject(0.4), NameObject("/Type"): NameObject("/ExtGState")})
            res = p["/Resources"].get_object()
            if "/ExtGState" not in res:
                res[NameObject("/ExtGState")] = DictionaryObject()
            ext = res["/ExtGState"].get_object() if hasattr(res["/ExtGState"], "get_object") else res["/ExtGState"]
            ext[NameObject("/GS1")] = gs1

            wm_ops = """q
BT
/GS1 gs
/Helvetica 10 Tf
0.5 0.5 0.5 rg
0.93969 0.34202 -0.34202 0.93969 100 500 Tm
(TILED WATERMARK) Tj
0.93969 0.34202 -0.34202 0.93969 100 400 Tm
(TILED WATERMARK) Tj
0.93969 0.34202 -0.34202 0.93969 100 300 Tm
(TILED WATERMARK) Tj
ET
S
Q
"""
            orig_content = p.get_contents().get_data().decode("latin1")
            new_stream = DecodedStreamObject()
            new_stream.set_data((wm_ops + orig_content).encode("latin1"))
            p[NameObject("/Contents")] = new_stream
            writer.add_page(p)

        with open(pdf_path, "wb") as f:
            writer.write(f)
        return pdf_path

    def test_remove_tiled_rotated_text_watermark(self):
        pdf_path = self.create_tiled_rotated_watermark_pdf(pages=2)
        out_path = os.path.join(self.dir_path, "out_no_tiled_wm.pdf")
        res = worker.remove_soft_watermark(pdf_path, out_path, "", {})
        self.assertEqual(res, 0)
        self.assertTrue(os.path.isfile(out_path))

        doc = fitz.open(out_path)
        try:
            self.assertEqual(len(doc), 2)
            for page in doc:
                text = page.get_text()
                self.assertNotIn("TILED WATERMARK", text)
                self.assertIn("Legitimate Document Content", text)
                self.assertEqual(len(page.get_images()), 2)
        finally:
            doc.close()

    def test_worker_concurrency_configured(self):
        self.assertGreaterEqual(worker.DEFAULT_CONCURRENCY, 1)
        self.assertLessEqual(worker.DEFAULT_CONCURRENCY, 8)

    def test_check_password_on_clean_pdf(self):
        pdf_path = self.create_sample_pdf()
        res = worker.check_pdf_password(pdf_path, "")
        self.assertTrue(res["ok"])
        self.assertFalse(res["requiresPassword"])

    def test_preview_pdf_page(self):
        pdf_path = self.create_sample_pdf(pages=3)
        res = worker.render_pdf_preview(pdf_path, "", 1)
        self.assertTrue(res["ok"])
        self.assertEqual(res["page"], 1)
        self.assertEqual(res["pageCount"], 3)
        self.assertTrue(res["dataUrl"].startswith("data:image/jpeg;base64,"))

    def test_remove_annotations(self):
        pdf_path = self.create_sample_pdf(add_annotation=True)
        out_path = os.path.join(self.dir_path, "out_no_annots.pdf")
        removed_annots, _ = worker.remove_all_annotations(pdf_path, out_path, "", {})
        self.assertGreaterEqual(removed_annots, 2)
        self.assertTrue(os.path.isfile(out_path))

    def test_remove_hard_watermark_parallel(self):
        pdf_path = self.create_hard_watermark_pdf(pages=3)
        out_path = os.path.join(self.dir_path, "out_no_hard_wm.pdf")
        options = {
            "hardWatermarkPreset": "standard",
            "hardWatermarkQuality": "balanced",
        }
        native_pages, fallback_pages, dpi = worker.remove_hard_watermark(
            pdf_path, out_path, "", options
        )
        self.assertTrue(os.path.isfile(out_path))
        self.assertEqual(native_pages + fallback_pages, 3)

    def test_daemon_mode_jsonrpc(self):
        pdf_path = self.create_sample_pdf(pages=2)
        py_exe = sys.executable
        worker_script = str(Path(__file__).resolve().parent.parent / "scripts" / "pdf_worker.py")
        
        proc = subprocess.Popen(
            [py_exe, "-u", worker_script, "--daemon"],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        
        req = {
            "id": "test_req_1",
            "payload": {
                "mode": "preview",
                "file": pdf_path,
                "page": 0,
            },
        }
        proc.stdin.write(json.dumps(req) + "\n")
        proc.stdin.flush()
        response_line = proc.stdout.readline()
        proc.stdin.close()
        proc.stdout.close()
        proc.stderr.close()
        proc.terminate()
        proc.wait(timeout=2)
        
        self.assertTrue(response_line)
        res = json.loads(response_line)
        self.assertEqual(res.get("type"), "response")
        self.assertEqual(res.get("id"), "test_req_1")
        self.assertTrue(res.get("payload", {}).get("ok"))

    def test_run_unlock_batch(self):
        pdf_path = self.create_sample_pdf(pages=2)
        payload = {
            "mode": "unlock",
            "files": [pdf_path],
            "outputDir": self.dir_path,
            "options": {},
        }
        res = worker.run(payload)
        self.assertTrue(res.get("ok"))
        items = res.get("items", [])
        self.assertEqual(len(items), 1)
        self.assertTrue(items[0].get("ok"))
        self.assertTrue(os.path.isfile(items[0].get("output")))

    def test_run_watermark_batch(self):
        pdf_path = self.create_sample_pdf(pages=2)
        payload = {
            "mode": "watermark",
            "files": [pdf_path],
            "outputDir": self.dir_path,
            "options": {},
        }
        res = worker.run(payload)
        self.assertTrue(res.get("ok"))
        items = res.get("items", [])
        self.assertEqual(len(items), 1)
        self.assertFalse(items[0].get("ok"))
        self.assertIn("未发现可安全自动移除的浮水印", items[0].get("message"))

    def test_run_annotations_batch(self):
        pdf_path = self.create_sample_pdf(pages=2, add_annotation=True)
        payload = {
            "mode": "annotations",
            "files": [pdf_path],
            "outputDir": self.dir_path,
            "options": {},
        }
        res = worker.run(payload)
        self.assertTrue(res.get("ok"))
        items = res.get("items", [])
        self.assertEqual(len(items), 1)
        self.assertTrue(items[0].get("ok"))
        self.assertTrue(os.path.isfile(items[0].get("output")))

    def test_run_hard_watermark_batch(self):
        pdf_path = self.create_hard_watermark_pdf(pages=2)
        payload = {
            "mode": "hardWatermark",
            "files": [pdf_path],
            "outputDir": self.dir_path,
            "options": {
                "hardWatermarkPreset": "standard",
                "hardWatermarkQuality": "balanced",
            },
        }
        res = worker.run(payload)
        self.assertTrue(res.get("ok"))
        items = res.get("items", [])
        self.assertEqual(len(items), 1)
        self.assertTrue(items[0].get("ok"))
        self.assertTrue(os.path.isfile(items[0].get("output")))

    def test_run_multi_file_batch(self):
        pdf1 = self.create_sample_pdf("doc1.pdf", pages=1)
        pdf2 = self.create_sample_pdf("doc2.pdf", pages=1)
        payload = {
            "mode": "unlock",
            "files": [pdf1, pdf2],
            "outputDir": self.dir_path,
            "options": {},
        }
        res = worker.run(payload)
        self.assertTrue(res.get("ok"))
        items = res.get("items", [])
        self.assertEqual(len(items), 2)
        self.assertTrue(items[0].get("ok"))
        self.assertTrue(items[1].get("ok"))

    def test_preview_region(self):
        pdf_path = self.create_sample_pdf(pages=1)
        payload = {
            "mode": "preview-region",
            "file": pdf_path,
            "page": 0,
            "options": {
                "clip": {"x0": 0.1, "y0": 0.1, "x1": 0.5, "y1": 0.5},
                "scale": 2.0,
            },
        }
        res = worker.run(payload)
        self.assertTrue(res.get("ok"))
        self.assertTrue(res.get("dataUrl").startswith("data:image/png;base64,"))

    def test_analyze_watermark_colors(self):
        pdf_path = self.create_hard_watermark_pdf(pages=1)
        payload = {
            "mode": "analyze-watermark-colors",
            "file": pdf_path,
            "page": 0,
            "options": {
                "clip": {"x0": 0.0, "y0": 0.0, "x1": 1.0, "y1": 1.0},
                "tolerance": 24,
            },
        }
        res = worker.run(payload)
        self.assertTrue(res.get("ok"))
        self.assertIn("colors", res)
        self.assertGreater(len(res["colors"]), 0)


    def create_locked_pdf(self, name="locked.pdf", pages=2):
        pdf_path = os.path.join(self.dir_path, name)
        doc = fitz.open()
        for i in range(pages):
            page = doc.new_page(width=595, height=842)
            page.insert_text((50, 100), f"Locked Doc Page {i + 1}", fontsize=20)
        doc.save(
            pdf_path,
            encryption=fitz.PDF_ENCRYPT_AES_256,
            owner_pw="owner_pass_test",
            permissions=fitz.PDF_PERM_PRINT,
        )
        doc.close()
        return pdf_path

    def test_preview_effect_all_modes(self):
        # 1. Unlock preview - without lock
        pdf_unlock = self.create_sample_pdf("unlock_sample.pdf", pages=2)
        res_unlock = worker.render_pdf_preview_effect(pdf_unlock, "", 0, "unlock", {})
        self.assertTrue(res_unlock["ok"])
        self.assertEqual(res_unlock["page"], 0)
        self.assertFalse(res_unlock.get("hasLock"))
        self.assertTrue(res_unlock.get("canRemove"))
        self.assertTrue(res_unlock["dataUrl"].startswith("data:image/jpeg;base64,"))

        # 1b. Unlock preview - with lock
        pdf_locked = self.create_locked_pdf("locked_sample.pdf", pages=2)
        res_locked = worker.render_pdf_preview_effect(pdf_locked, "", 0, "unlock", {})
        self.assertTrue(res_locked["ok"])
        self.assertTrue(res_locked.get("hasLock"))
        self.assertTrue(res_locked.get("canRemove"))
        self.assertIn("100% 完全去除", res_locked.get("info", ""))
        self.assertGreater(len(res_locked.get("restrictions", [])), 0)

        # 2. Hard Watermark preview
        pdf_hard = self.create_hard_watermark_pdf("hard_sample.pdf", pages=2)
        res_hard = worker.render_pdf_preview_effect(
            pdf_hard, "", 0, "hardWatermark", {
                "hardWatermarkPreset": "standard",
                "hardWatermarkQuality": "balanced",
            }
        )
        self.assertTrue(res_hard["ok"])
        self.assertTrue(res_hard["dataUrl"].startswith("data:image/jpeg;base64,"))
        self.assertIn("个硬水印像素", res_hard.get("info", ""))

        # 3. Annotations preview
        pdf_annot = self.create_sample_pdf("annot_sample.pdf", pages=2, add_annotation=True)
        res_annot = worker.render_pdf_preview_effect(pdf_annot, "", 0, "annotations", {})
        self.assertTrue(res_annot["ok"])
        self.assertTrue(res_annot["dataUrl"].startswith("data:image/jpeg;base64,"))

        # 4. Soft Watermark preview
        pdf_wm = self.create_sample_pdf("wm_sample.pdf", pages=2)
        res_wm = worker.render_pdf_preview_effect(pdf_wm, "", 0, "watermark", {})
        self.assertTrue(res_wm["ok"])
        self.assertTrue(res_wm["dataUrl"].startswith("data:image/jpeg;base64,"))

        # 5. Through worker.run payload
        res_run = worker.run({
            "mode": "preview-effect",
            "file": pdf_hard,
            "page": 0,
            "processMode": "hardWatermark",
            "options": {"hardWatermarkPreset": "standard"},
        })
        self.assertTrue(res_run["ok"])
        self.assertTrue(res_run["dataUrl"].startswith("data:image/jpeg;base64,"))

    def test_screen_annotation_conversion(self):
        input_pdf = os.path.join(self.temp_dir.name, "screen_input.pdf")
        output_pdf = os.path.join(self.temp_dir.name, "screen_output.pdf")
        doc = fitz.open()
        page = doc.new_page(width=400, height=400)
        rect = fitz.Rect(50, 50, 250, 150)
        annot = page.add_stamp_annot(rect)
        doc.xref_set_key(annot.xref, "Subtype", "/Screen")
        doc.save(input_pdf)
        doc.close()

        # 检查 inspect_pdf_edit_lock 检测到 Screen 注释
        doc_check = fitz.open(input_pdf)
        lock_info = worker.inspect_pdf_edit_lock(doc_check)
        doc_check.close()
        self.assertTrue(any("Screen" in r for r in lock_info.get("restrictions", [])))

        # 执行解锁任务并转换 Screen 注释
        job_result = worker.remove_edit_lock_job(input_pdf, output_pdf, "", {"convertScreenAnnotations": True})
        self.assertTrue(job_result["ok"])
        self.assertIn("Screen 注释", job_result["message"])

        # 验证输出文件
        out_doc = fitz.open(output_pdf)
        out_page = out_doc[0]
        self.assertEqual(len(list(out_page.annots())), 0)
        self.assertGreaterEqual(len(out_page.get_images()), 1)
        out_doc.close()

    def test_stamp_annotation_conversion(self):
        input_pdf = os.path.join(self.temp_dir.name, "stamp_input.pdf")
        output_pdf = os.path.join(self.temp_dir.name, "stamp_output.pdf")
        doc = fitz.open()
        page = doc.new_page(width=400, height=400)
        rect = fitz.Rect(50, 50, 250, 150)
        annot = page.add_stamp_annot(rect)
        doc.xref_set_key(annot.xref, "F", "84")
        doc.save(input_pdf)
        doc.close()

        # 检查 inspect_pdf_edit_lock 检测到图章注释
        doc_check = fitz.open(input_pdf)
        lock_info = worker.inspect_pdf_edit_lock(doc_check)
        doc_check.close()
        self.assertTrue(any("图章" in r for r in lock_info.get("restrictions", [])))

        # 执行解锁任务并转换图章注释
        job_result = worker.remove_edit_lock_job(input_pdf, output_pdf, "", {"convertScreenAnnotations": True})
        self.assertTrue(job_result["ok"])
        self.assertIn("转换为普通图片", job_result["message"])

        # 验证输出文件：注释已彻底移除，页面内已生成普通图片
        out_doc = fitz.open(output_pdf)
        out_page = out_doc[0]
        self.assertEqual(len(list(out_page.annots())), 0)
        self.assertGreaterEqual(len(out_page.get_images()), 1)
        out_doc.close()

    def test_signature_and_stamp_lock_inspection(self):
        input_pdf = os.path.join(self.temp_dir.name, "signed_indirect_acro.pdf")
        doc = fitz.open()
        page = doc.new_page()
        catalog = doc.pdf_catalog()
        sig_field_xref = doc.get_new_xref()
        doc.update_object(sig_field_xref, "<< /FT /Sig /T (Sign_1) /V << /Type /Sig >> >>")
        acro_xref = doc.get_new_xref()
        doc.update_object(acro_xref, f"<< /SigFlags 3 /Fields [ {sig_field_xref} 0 R ] >>")
        doc.xref_set_key(catalog, "AcroForm", f"{acro_xref} 0 R")
        doc.save(input_pdf)
        doc.close()

        doc_check = fitz.open(input_pdf)
        lock_info = worker.inspect_pdf_edit_lock(doc_check, input_path=input_pdf)
        doc_check.close()
        self.assertTrue(lock_info.get("hasLock"))
        self.assertEqual(lock_info.get("lockStatus"), "locked")
        self.assertTrue(any("签名" in r or "SigFlags" in r for r in lock_info.get("restrictions", [])))

        output_pdf = os.path.join(self.temp_dir.name, "unlocked_indirect_acro.pdf")
        removed_sigs, _ = worker.remove_edit_lock(input_pdf, output_pdf, "")
        self.assertGreaterEqual(removed_sigs, 1)

        doc_out = fitz.open(output_pdf)
        out_lock_info = worker.inspect_pdf_edit_lock(doc_out, input_path=output_pdf)
        self.assertEqual(doc_out.get_sigflags(), -1)
        doc_out.close()
        self.assertFalse(out_lock_info.get("hasLock"))

    def test_delete_all_signatures_option_unlock_and_preview(self):
        import io
        from pypdf import PdfReader, PdfWriter
        from pypdf.generic import (
            ArrayObject,
            DecodedStreamObject,
            DictionaryObject,
            NameObject,
            NumberObject,
            TextStringObject,
        )

        input_pdf = os.path.join(self.temp_dir.name, "signed_visible_red.pdf")
        doc = fitz.open()
        page = doc.new_page(width=400, height=400)
        page.insert_text((40, 60), "Normal Document Text", fontsize=16, color=(0, 0, 0))
        buf = io.BytesIO(doc.tobytes())
        doc.close()

        reader = PdfReader(buf)
        writer = PdfWriter()
        writer.clone_document_from_reader(reader)
        p0 = writer.pages[0]

        red_ap = DecodedStreamObject()
        red_ap.set_data(b"1 0 0 rg 0 0 100 50 re f")
        red_ap[NameObject("/Type")] = NameObject("/XObject")
        red_ap[NameObject("/Subtype")] = NameObject("/Form")
        red_ap[NameObject("/BBox")] = ArrayObject(
            [NumberObject(0), NumberObject(0), NumberObject(100), NumberObject(50)]
        )
        red_ap_ref = writer._add_object(red_ap)

        green_ap = DecodedStreamObject()
        green_ap.set_data(b"0 1 0 rg 0 0 60 60 re f")
        green_ap[NameObject("/Type")] = NameObject("/XObject")
        green_ap[NameObject("/Subtype")] = NameObject("/Form")
        green_ap[NameObject("/BBox")] = ArrayObject(
            [NumberObject(0), NumberObject(0), NumberObject(60), NumberObject(60)]
        )
        green_ap_ref = writer._add_object(green_ap)

        sig_val_ref = writer._add_object(DictionaryObject({NameObject("/Type"): NameObject("/Sig")}))
        sig_widget = DictionaryObject({
            NameObject("/Type"): NameObject("/Annot"),
            NameObject("/Subtype"): NameObject("/Widget"),
            NameObject("/FT"): NameObject("/Sig"),
            NameObject("/T"): TextStringObject("Sig1"),
            NameObject("/Rect"): ArrayObject(
                [NumberObject(100), NumberObject(100), NumberObject(200), NumberObject(150)]
            ),
            NameObject("/V"): sig_val_ref,
            NameObject("/AP"): DictionaryObject({NameObject("/N"): red_ap_ref}),
        })
        sig_ref = writer._add_object(sig_widget)

        text_widget = DictionaryObject({
            NameObject("/Type"): NameObject("/Annot"),
            NameObject("/Subtype"): NameObject("/Widget"),
            NameObject("/FT"): NameObject("/Tx"),
            NameObject("/T"): TextStringObject("TextField1"),
            NameObject("/Rect"): ArrayObject(
                [NumberObject(40), NumberObject(200), NumberObject(180), NumberObject(220)]
            ),
        })
        text_ref = writer._add_object(text_widget)

        stamp_annot = DictionaryObject({
            NameObject("/Type"): NameObject("/Annot"),
            NameObject("/Subtype"): NameObject("/Stamp"),
            NameObject("/Rect"): ArrayObject(
                [NumberObject(280), NumberObject(280), NumberObject(340), NumberObject(340)]
            ),
            NameObject("/AP"): DictionaryObject({NameObject("/N"): green_ap_ref}),
        })
        stamp_ref = writer._add_object(stamp_annot)

        p0[NameObject("/Annots")] = ArrayObject([sig_ref, text_ref, stamp_ref])
        writer._root_object[NameObject("/AcroForm")] = writer._add_object(DictionaryObject({
            NameObject("/SigFlags"): NumberObject(3),
            NameObject("/Fields"): ArrayObject([sig_ref, text_ref]),
        }))
        writer._root_object[NameObject("/Perms")] = DictionaryObject({
            NameObject("/DocMDP"): sig_val_ref,
        })
        writer._root_object[NameObject("/DSS")] = DictionaryObject()

        with open(input_pdf, "wb") as f:
            writer.write(f)

        def count_red_pixels(pixmap: fitz.Pixmap) -> int:
            arr = np.frombuffer(pixmap.samples, dtype=np.uint8).reshape(-1, pixmap.n)
            return int(np.sum((arr[:, 0] > 180) & (arr[:, 1] < 70) & (arr[:, 2] < 70)))

        # 1. 默认不勾选（deleteAllSignatures=False）：保留签章外观并移除锁定
        keep_pdf = os.path.join(self.temp_dir.name, "unlocked_keep_sig.pdf")
        res_keep = worker.remove_edit_lock_job(
            input_pdf,
            keep_pdf,
            "",
            {"deleteAllSignatures": False, "convertScreenAnnotations": False},
        )
        self.assertTrue(res_keep["ok"])
        self.assertIn("已保留签章外观并移除数字签名验证", res_keep["message"])
        doc_keep = fitz.open(keep_pdf)
        try:
            self.assertGreater(count_red_pixels(doc_keep[0].get_pixmap(alpha=False)), 500)
            self.assertEqual(doc_keep.get_sigflags(), -1)
            keep_lock = worker.inspect_pdf_edit_lock(doc_keep, input_path=keep_pdf)
            self.assertFalse(
                any(
                    "签名" in r or "SigFlags" in r or "Perms" in r or "DocMDP" in r
                    for r in keep_lock["restrictions"]
                )
            )
        finally:
            doc_keep.close()

        # 2. 勾选（deleteAllSignatures=True）：彻底删除签名及外观，同时保留正文、普通表单和普通图章
        del_pdf = os.path.join(self.temp_dir.name, "unlocked_delete_sig.pdf")
        res_del = worker.remove_edit_lock_job(
            input_pdf,
            del_pdf,
            "",
            {"deleteAllSignatures": True, "convertScreenAnnotations": False},
        )
        self.assertTrue(res_del["ok"])
        self.assertIn("已自动删除", res_del["message"])
        self.assertIn("数字签名", res_del["message"])
        doc_del = fitz.open(del_pdf)
        try:
            self.assertEqual(count_red_pixels(doc_del[0].get_pixmap(alpha=False)), 0)
            self.assertEqual(doc_del.get_sigflags(), -1)
            self.assertIn("Normal Document Text", doc_del[0].get_text())
            widgets = list(doc_del[0].widgets() or [])
            self.assertEqual(len(widgets), 1)
            self.assertEqual(widgets[0].field_name, "TextField1")
            annots = list(doc_del[0].annots() or [])
            self.assertEqual(len(annots), 1)
            self.assertTrue(worker.is_stamp_annotation(doc_del, annots[0]))
            del_lock = worker.inspect_pdf_edit_lock(doc_del, input_path=del_pdf)
            self.assertFalse(
                any(
                    "签名" in r or "SigFlags" in r or "Perms" in r or "DocMDP" in r
                    for r in del_lock["restrictions"]
                )
            )
        finally:
            doc_del.close()

        # 2b. 默认同时开启 convertScreenAnnotations=True 时，图章转为普通图片且文档完全无锁定
        del_full_pdf = os.path.join(self.temp_dir.name, "unlocked_delete_sig_full.pdf")
        res_del_full = worker.remove_edit_lock_job(
            input_pdf,
            del_full_pdf,
            "",
            {"deleteAllSignatures": True, "convertScreenAnnotations": True},
        )
        self.assertTrue(res_del_full["ok"])
        doc_del_full = fitz.open(del_full_pdf)
        try:
            self.assertEqual(count_red_pixels(doc_del_full[0].get_pixmap(alpha=False)), 0)
            self.assertGreaterEqual(len(doc_del_full[0].get_images()), 1)
            self.assertFalse(worker.inspect_pdf_edit_lock(doc_del_full, input_path=del_full_pdf)["hasLock"])
        finally:
            doc_del_full.close()

        # 3. 效果预览：False 保留红色外观，True 彻底清除红色外观
        prev_keep = worker.render_pdf_preview_effect(
            input_pdf, "", 0, "unlock", {"deleteAllSignatures": False, "convertScreenAnnotations": False}
        )
        self.assertTrue(prev_keep["ok"])
        self.assertIn("保留签章外观", prev_keep["info"])
        prev_keep_img = fitz.open("jpeg", base64.b64decode(prev_keep["dataUrl"].split(",", 1)[1]))
        try:
            self.assertGreater(count_red_pixels(prev_keep_img[0].get_pixmap(alpha=False)), 500)
        finally:
            prev_keep_img.close()

        prev_del = worker.render_pdf_preview_effect(
            input_pdf, "", 0, "unlock", {"deleteAllSignatures": True, "convertScreenAnnotations": False}
        )
        self.assertTrue(prev_del["ok"])
        self.assertIn("自动删除所有数字签名", prev_del["info"])
        prev_del_img = fitz.open("jpeg", base64.b64decode(prev_del["dataUrl"].split(",", 1)[1]))
        try:
            self.assertEqual(count_red_pixels(prev_del_img[0].get_pixmap(alpha=False)), 0)
        finally:
            prev_del_img.close()

    def test_unlock_preserves_nested_bt_graphics_state_content_stream(self):
        import io
        from pypdf import PdfReader, PdfWriter
        from pypdf.generic import (
            ArrayObject,
            DecodedStreamObject,
            DictionaryObject,
            NameObject,
            NumberObject,
            TextStringObject,
        )

        input_pdf = os.path.join(self.temp_dir.name, "nested_bt_unlock.pdf")
        doc = fitz.open()
        page = doc.new_page(width=400, height=500)
        page.insert_text((40, 60), "Main Content", fontsize=14, color=(0, 0, 0))
        buf = io.BytesIO(doc.tobytes())
        doc.close()

        reader = PdfReader(buf)
        writer = PdfWriter()
        writer.clone_document_from_reader(reader)
        p0 = writer.pages[0]

        font_dict = DictionaryObject({
            NameObject("/Type"): NameObject("/Font"),
            NameObject("/Subtype"): NameObject("/Type1"),
            NameObject("/BaseFont"): NameObject("/Helvetica"),
        })
        font_ref = writer._add_object(font_dict)
        if "/Resources" not in p0:
            p0[NameObject("/Resources")] = DictionaryObject()
        p0["/Resources"][NameObject("/Font")] = DictionaryObject({NameObject("/F_WM"): font_ref})

        # 模拟社保/政务平台 PDF 中常见的非规范内容流：一对 BT...ET 包裹多个 q...cm...Tj...Q
        nested_stream = DecodedStreamObject()
        nested_stream.set_data(
            b"q\n0.5 0.5 0.5 rg\nBT\n/F_WM 16 Tf\n"
            b"q 1 0 0 1 40 120 cm 0 0 Td (WM_TILE_1)Tj Q\n"
            b"q 1 0 0 1 40 260 cm 0 0 Td (WM_TILE_2)Tj Q\n"
            b"q 1 0 0 1 40 400 cm 0 0 Td (WM_TILE_3)Tj Q\n"
            b"ET\nQ\n"
        )
        nested_ref = writer._add_object(nested_stream)
        existing_contents = p0["/Contents"]
        if isinstance(existing_contents, ArrayObject):
            existing_contents.append(nested_ref)
        else:
            p0[NameObject("/Contents")] = ArrayObject([existing_contents, nested_ref])

        sig_val_ref = writer._add_object(DictionaryObject({NameObject("/Type"): NameObject("/Sig")}))
        sig_widget = DictionaryObject({
            NameObject("/Type"): NameObject("/Annot"),
            NameObject("/Subtype"): NameObject("/Widget"),
            NameObject("/FT"): NameObject("/Sig"),
            NameObject("/T"): TextStringObject("Sig1"),
            NameObject("/Rect"): ArrayObject([NumberObject(0), NumberObject(0), NumberObject(0), NumberObject(0)]),
            NameObject("/V"): sig_val_ref,
        })
        sig_ref = writer._add_object(sig_widget)
        p0[NameObject("/Annots")] = ArrayObject([sig_ref])
        writer._root_object[NameObject("/AcroForm")] = writer._add_object(DictionaryObject({
            NameObject("/SigFlags"): NumberObject(3),
            NameObject("/Fields"): ArrayObject([sig_ref]),
        }))
        raw_pdf = os.path.join(self.temp_dir.name, "nested_bt_raw.pdf")
        with open(raw_pdf, "wb") as f:
            writer.write(f)
        enc_doc = fitz.open(raw_pdf)
        enc_doc.save(
            input_pdf,
            encryption=fitz.PDF_ENCRYPT_AES_256,
            owner_pw="owner_pass",
            permissions=fitz.PDF_PERM_PRINT,
            garbage=0,
            clean=False,
        )
        enc_doc.close()

        output_pdf = os.path.join(self.temp_dir.name, "nested_bt_unlocked.pdf")
        res = worker.remove_edit_lock_job(
            input_pdf,
            output_pdf,
            "",
            {"convertScreenAnnotations": False, "deleteAllSignatures": False},
        )
        self.assertTrue(res["ok"])

        doc_in = fitz.open(input_pdf)
        doc_out = fitz.open(output_pdf)
        try:
            self.assertFalse(worker.inspect_pdf_edit_lock(doc_out, input_path=output_pdf)["hasLock"])
            out_text = doc_out[0].get_text()
            for token in ("Main Content", "WM_TILE_1", "WM_TILE_2", "WM_TILE_3"):
                self.assertIn(token, out_text)
            pix_in = np.frombuffer(doc_in[0].get_pixmap(dpi=120, alpha=False).samples, dtype=np.uint8)
            pix_out = np.frombuffer(doc_out[0].get_pixmap(dpi=120, alpha=False).samples, dtype=np.uint8)
            self.assertEqual(int(np.sum(np.abs(pix_in.astype(int) - pix_out.astype(int)) > 10)), 0)
        finally:
            doc_in.close()
            doc_out.close()

    def test_delete_all_signatures_sm2_parent_kid_and_pipeline(self):
        import io
        from pypdf import PdfReader, PdfWriter
        from pypdf.generic import (
            ArrayObject,
            DecodedStreamObject,
            DictionaryObject,
            NameObject,
            NumberObject,
            TextStringObject,
        )

        input_pdf = os.path.join(self.temp_dir.name, "signed_sm2_parent_kid.pdf")
        doc = fitz.open()
        page = doc.new_page(width=400, height=400)
        page.insert_text((40, 60), "Contract Body", fontsize=16, color=(0, 0, 0))
        buf = io.BytesIO(doc.tobytes())
        doc.close()

        reader = PdfReader(buf)
        writer = PdfWriter()
        writer.clone_document_from_reader(reader)
        p0 = writer.pages[0]

        blue_ap = DecodedStreamObject()
        blue_ap.set_data(b"0 0 1 rg 0 0 80 40 re f")
        blue_ap[NameObject("/Type")] = NameObject("/XObject")
        blue_ap[NameObject("/Subtype")] = NameObject("/Form")
        blue_ap[NameObject("/BBox")] = ArrayObject(
            [NumberObject(0), NumberObject(0), NumberObject(80), NumberObject(40)]
        )
        blue_ap_ref = writer._add_object(blue_ap)

        sig_val_ref = writer._add_object(DictionaryObject({NameObject("/Type"): NameObject("/Sig")}))
        sm2_annot = DictionaryObject({
            NameObject("/Type"): NameObject("/Annot"),
            NameObject("/Subtype"): NameObject("/SM2:Annot"),
            NameObject("/V"): sig_val_ref,
            NameObject("/Rect"): ArrayObject(
                [NumberObject(50), NumberObject(100), NumberObject(130), NumberObject(140)]
            ),
            NameObject("/AP"): DictionaryObject({NameObject("/N"): blue_ap_ref}),
        })
        sm2_ref = writer._add_object(sm2_annot)

        parent_field = DictionaryObject({
            NameObject("/FT"): NameObject("/Sig"),
            NameObject("/T"): TextStringObject("ParentSig"),
            NameObject("/V"): sig_val_ref,
        })
        parent_ref = writer._add_object(parent_field)
        kid_widget = DictionaryObject({
            NameObject("/Type"): NameObject("/Annot"),
            NameObject("/Subtype"): NameObject("/Widget"),
            NameObject("/Parent"): parent_ref,
            NameObject("/Rect"): ArrayObject(
                [NumberObject(200), NumberObject(100), NumberObject(280), NumberObject(140)]
            ),
            NameObject("/AP"): DictionaryObject({NameObject("/N"): blue_ap_ref}),
        })
        kid_ref = writer._add_object(kid_widget)
        parent_field[NameObject("/Kids")] = ArrayObject([kid_ref])

        p0[NameObject("/Annots")] = ArrayObject([sm2_ref, kid_ref])
        writer._root_object[NameObject("/AcroForm")] = writer._add_object(DictionaryObject({
            NameObject("/SigFlags"): NumberObject(3),
            NameObject("/Fields"): ArrayObject([parent_ref]),
        }))

        with open(input_pdf, "wb") as f:
            writer.write(f)

        def count_blue_pixels(pixmap: fitz.Pixmap) -> int:
            arr = np.frombuffer(pixmap.samples, dtype=np.uint8).reshape(-1, pixmap.n)
            return int(np.sum((arr[:, 0] < 70) & (arr[:, 1] < 70) & (arr[:, 2] > 180)))

        # 效果预览（单模式与组合流水线）均应彻底清除 SM2 与 Parent/Kid 签名外观
        prev_keep = worker.render_pdf_preview_effect(
            input_pdf, "", 0, "unlock", {"deleteAllSignatures": False, "convertScreenAnnotations": False}
        )
        prev_keep_img = fitz.open("jpeg", base64.b64decode(prev_keep["dataUrl"].split(",", 1)[1]))
        try:
            self.assertGreater(count_blue_pixels(prev_keep_img[0].get_pixmap(alpha=False)), 500)
        finally:
            prev_keep_img.close()

        prev_del_pipe = worker.render_pdf_preview_effect_pipeline(
            input_pdf,
            "",
            0,
            ["unlock", "watermark"],
            {"deleteAllSignatures": True, "convertScreenAnnotations": False},
        )
        self.assertTrue(prev_del_pipe["ok"])
        prev_del_img = fitz.open("jpeg", base64.b64decode(prev_del_pipe["dataUrl"].split(",", 1)[1]))
        try:
            self.assertEqual(count_blue_pixels(prev_del_img[0].get_pixmap(alpha=False)), 0)
        finally:
            prev_del_img.close()

        # 通过 worker.run 组合流水线执行，验证两类签名及外观均被彻底删除
        out_dir = os.path.join(self.temp_dir.name, "pipe_out")
        os.makedirs(out_dir, exist_ok=True)
        run_res = worker.run({
            "mode": "pipeline",
            "modes": ["unlock", "watermark"],
            "files": [input_pdf],
            "outputDir": out_dir,
            "options": {"deleteAllSignatures": True, "convertScreenAnnotations": False},
        })
        self.assertTrue(run_res["ok"])
        items = run_res["items"]
        self.assertEqual(len(items), 1)
        self.assertTrue(items[0]["ok"])
        out_pdf = items[0]["output"]
        self.assertTrue(os.path.isfile(out_pdf))

        doc_out = fitz.open(out_pdf)
        try:
            self.assertEqual(count_blue_pixels(doc_out[0].get_pixmap(alpha=False)), 0)
            self.assertEqual(doc_out.get_sigflags(), -1)
            self.assertEqual(len(list(doc_out[0].widgets() or [])), 0)
            self.assertIn("Contract Body", doc_out[0].get_text())
            self.assertFalse(worker.inspect_pdf_edit_lock(doc_out, input_path=out_pdf)["hasLock"])
        finally:
            doc_out.close()

    def test_sanitize_content_operations(self):
        # 1. Stray Q underflow when depth == 0 should be discarded
        ops = [
            ([], b"Q"),
            ([], b"BT"),
            ([], b"ET"),
        ]
        sanitized = worker.sanitize_content_operations(ops)
        self.assertEqual(len(sanitized), 2)
        self.assertEqual(sanitized[0][1], b"BT")
        self.assertEqual(sanitized[1][1], b"ET")

        # 2. Unclosed q should be closed at the end with Q
        ops = [
            ([], b"q"),
            ([], b"BT"),
            ([], b"ET"),
        ]
        sanitized = worker.sanitize_content_operations(ops)
        self.assertEqual(len(sanitized), 4)
        self.assertEqual(sanitized[-1][1], b"Q")

        # 3. Stray EMC and unclosed BDC
        ops = [
            ([], b"EMC"),
            (["/OC", "/Layer1"], b"BDC"),
        ]
        sanitized = worker.sanitize_content_operations(ops)
        self.assertEqual(len(sanitized), 2)
        self.assertEqual(sanitized[0][1], b"BDC")
        self.assertEqual(sanitized[1][1], b"EMC")

    def test_expand_block_graphics_state(self):
        # BDC -> q -> EMC -> Q
        ops = [
            (["/Artifact", {"/Subtype": "/Watermark"}], b"BDC"),
            ([], b"q"),
            ([], b"EMC"),
            ([], b"Q"),
            ([], b"BT"),
            ([], b"ET"),
        ]
        # Initially, artifact block matches (0, 2)
        start, end = worker.expand_block_graphics_state(ops, 0, 2)
        self.assertEqual(start, 0)
        self.assertEqual(end, 3)  # Expands to include Q at index 3

    def test_find_xobject_block_bounds(self):
        # q -> cm -> Do -> Q
        ops = [
            ([], b"q"),
            ([1, 0, 0, 1, 0, 0], b"cm"),
            (["/Im1"], b"Do"),
            ([], b"Q"),
        ]
        start, end = worker.find_xobject_block_bounds(ops, 2)
        self.assertEqual(start, 0)
        self.assertEqual(end, 3)

        # cm -> Do without Q: should only include cm and Do, never unbalance Q
        ops2 = [
            ([1, 0, 0, 1, 0, 0], b"cm"),
            (["/Im1"], b"Do"),
            ([], b"BT"),
            ([], b"ET"),
        ]
        start2, end2 = worker.find_xobject_block_bounds(ops2, 1)
        self.assertEqual(start2, 0)
        self.assertEqual(end2, 1)

    def test_extract_and_selective_remove_non_primary_images(self):
        pdf_path = self.create_tiled_rotated_watermark_pdf("two_images.pdf", pages=1)
        res = worker.extract_non_primary_images(pdf_path, "")
        self.assertTrue(res["ok"])
        self.assertEqual(len(res["images"]), 2)
        img1 = res["images"][0]
        img2 = res["images"][1]
        self.assertTrue(img1["thumbnail"].startswith("data:image/png;base64,"))
        self.assertTrue(img2["thumbnail"].startswith("data:image/png;base64,"))
        self.assertTrue(bool(img1["hash"]))

        # Selectively remove ONLY the first image
        out_path = os.path.join(self.dir_path, "out_selected_img.pdf")
        ret = worker.remove_soft_watermark(
            pdf_path,
            out_path,
            "",
            {"removeNonPrimaryImages": True, "removeImageXrefs": [img1["xref"]]},
        )
        self.assertEqual(ret, 1)

        doc = fitz.open(out_path)
        try:
            p = doc[0]
            remaining_imgs = p.get_images()
            self.assertEqual(len(remaining_imgs), 1)
            # The remaining image should be img2 (width & height match)
            self.assertEqual(remaining_imgs[0][2], img2["width"])
            self.assertEqual(remaining_imgs[0][3], img2["height"])
        finally:
            doc.close()

    def test_soft_watermark_targets_analysis_and_selective_removal(self):
        # 1. Test analysis on tiled rotated watermark PDF
        pdf_path = self.create_tiled_rotated_watermark_pdf("analysis_test.pdf", pages=2)
        res = worker.analyze_soft_watermark_targets(pdf_path, "", 0)
        self.assertTrue(res["ok"])
        self.assertIn("targets", res)
        targets_by_key = {t["key"]: t for t in res["targets"]}

        # Check that the 4 soft watermark keys are present
        for expected_key in ("removeTiledText", "removeOcgLayers", "removeFooterImages", "removeWatermarkAnnots"):
            self.assertIn(expected_key, targets_by_key)
            target = targets_by_key[expected_key]
            self.assertIn("detected", target)
            self.assertIn("count", target)
            self.assertIn("items", target)
            if target["detected"]:
                self.assertGreater(target["count"], 0)
                self.assertGreater(len(target["items"]), 0)
                for item in target["items"]:
                    self.assertIn("id", item)
                    self.assertIn("title", item)
                    self.assertIn("pages", item)
            else:
                self.assertEqual(target["count"], 0)
                self.assertEqual(len(target["items"]), 0)

        # 2. Test selective watermark annotations removal
        doc = fitz.open()
        p = doc.new_page()
        # Add 2 watermark annotations
        a1 = p.add_text_annot((50, 50), "watermark 1")
        a1.set_info({"title": "Watermark", "content": "CONFIDENTIAL"})
        a2 = p.add_text_annot((100, 100), "watermark 2")
        a2.set_info({"title": "Watermark", "content": "DO NOT COPY"})
        annot_pdf = os.path.join(self.dir_path, "annot_test.pdf")
        doc.save(annot_pdf)
        doc.close()

        annot_analysis = worker.analyze_soft_watermark_targets(annot_pdf, "", 0)
        annot_target = next(t for t in annot_analysis["targets"] if t["key"] == "removeWatermarkAnnots")
        self.assertTrue(annot_target["detected"])
        self.assertEqual(annot_target["count"], 2)
        self.assertEqual(len(annot_target["items"]), 2)
        selected_id = annot_target["items"][0]["id"]

        # Only remove the first annotation
        out_annot_pdf = os.path.join(self.dir_path, "annot_out.pdf")
        ret = worker.remove_watermark_annotations(annot_pdf, out_annot_pdf, "", {"selectedWatermarkAnnotIds": [selected_id]})
        self.assertTrue(ret)

        verify_doc = fitz.open(out_annot_pdf)
        remaining = list(verify_doc[0].annots())
        self.assertEqual(len(remaining), 1)
        self.assertEqual(remaining[0].info.get("content"), "DO NOT COPY")
        verify_doc.close()

    def test_form_xobject_and_edge_vector_watermark_removal(self):
        # Create a PDF with Form XObject (internal alpha 0.08) and bottom edge vector drawings
        test_pdf = os.path.join(self.dir_path, "cnki_style_test.pdf")
        writer = worker.PdfWriter()
        page = writer.add_blank_page(width=595, height=842)

        # Create Form XObject with private low-alpha ExtGState
        from pypdf.generic import DictionaryObject, NameObject, DecodedStreamObject, ArrayObject, FloatObject
        form_xobj = DecodedStreamObject()
        form_xobj.set_data(b"q /GS1 gs 10 10 m 50 50 l f Q")
        form_res = DictionaryObject()
        form_extg = DictionaryObject()
        gs1 = DictionaryObject()
        gs1[NameObject("/ca")] = FloatObject(0.08)
        gs1[NameObject("/CA")] = FloatObject(0.08)
        form_extg[NameObject("/GS1")] = gs1
        form_res[NameObject("/ExtGState")] = form_extg
        form_xobj[NameObject("/Type")] = NameObject("/XObject")
        form_xobj[NameObject("/Subtype")] = NameObject("/Form")
        form_xobj[NameObject("/BBox")] = ArrayObject([FloatObject(0), FloatObject(0), FloatObject(100), FloatObject(100)])
        form_xobj[NameObject("/Resources")] = form_res

        page_res = DictionaryObject()
        page_xobjs = DictionaryObject()
        page_xobjs[NameObject("/Xi0")] = form_xobj
        page_res[NameObject("/XObject")] = page_xobjs
        page[NameObject("/Resources")] = page_res

        # Page content: text + rotated Form XObject + edge vector drawings at y=25
        curves_code = " ".join(f"20 20 m 22 25 24 25 26 22 c 28 20 30 20 32 25 c f*" for _ in range(35))
        content_code = (
            "BT /F1 12 Tf 100 500 Td (Master Thesis Body Content) Tj ET "
            "q 0.86603 0.5 -0.5 0.86603 200 200 cm /Xi0 Do Q "
            f"q 0.7 g 0.7 G n {curves_code} Q"
        )
        stream = DecodedStreamObject()
        stream.set_data(content_code.encode("latin1"))
        page[NameObject("/Contents")] = stream

        with open(test_pdf, "wb") as f:
            writer.write(f)

        # Test analyze targets detects it
        analysis = worker.analyze_soft_watermark_targets(test_pdf, "", 0)
        tiled_target = next(t for t in analysis["targets"] if t["key"] == "removeTiledText")
        footer_target = next(t for t in analysis["targets"] if t["key"] == "removeFooterImages")
        self.assertTrue(any(i.get("id") == "transparent_form_watermarks" for i in tiled_target.get("items", [])))
        edge_items = [i for i in footer_target.get("items", []) if i.get("id", "").startswith("edge_vector_")]
        self.assertTrue(len(edge_items) > 0)
        edge_id = edge_items[0]["id"]

        # Test selective retention: when selectedEdgeVectorIds is empty, edge vector drawings are kept
        out_keep_pdf = os.path.join(self.dir_path, "cnki_style_keep_edge.pdf")
        worker.remove_soft_watermark(test_pdf, out_keep_pdf, "", {"selectedEdgeVectorIds": []})
        doc_keep = fitz.open(out_keep_pdf)
        self.assertTrue(len(doc_keep[0].get_drawings()) > 0)
        doc_keep.close()

        # Test removal: default removes both
        out_pdf = os.path.join(self.dir_path, "cnki_style_cleaned.pdf")
        ret = worker.remove_soft_watermark(test_pdf, out_pdf, "", {})

        doc = fitz.open(out_pdf)
        p = doc[0]
        self.assertEqual(len(p.get_drawings()), 0)
        self.assertIn("Master Thesis Body Content", p.get_text())
        doc.close()

    def test_get_output_subfolder_map(self):
        f1 = os.path.join(self.dir_path, "FolderA", "1.pdf")
        f2 = os.path.join(self.dir_path, "FolderB", "2.pdf")
        mapping = worker.get_output_subfolder_map([f1, f2])
        self.assertEqual(mapping[f1], "FolderA")
        self.assertEqual(mapping[f2], "FolderB")

        f3 = os.path.join(self.dir_path, "SingleFolder", "3.pdf")
        f4 = os.path.join(self.dir_path, "SingleFolder", "4.pdf")
        mapping2 = worker.get_output_subfolder_map([f3, f4])
        self.assertEqual(mapping2[f3], "SingleFolder")
        self.assertEqual(mapping2[f4], "SingleFolder")

    def test_export_options_preserve_dir_structure(self):
        dir_a = os.path.join(self.dir_path, "SrcA")
        dir_b = os.path.join(self.dir_path, "SrcB")
        os.makedirs(dir_a, exist_ok=True)
        os.makedirs(dir_b, exist_ok=True)
        f1 = self.create_sample_pdf(os.path.join("SrcA", "f1.pdf"))
        f2 = self.create_sample_pdf(os.path.join("SrcB", "f2.pdf"))

        out_dir = os.path.join(self.dir_path, "ExportRoot")
        payload = {
            "mode": "unlock",
            "files": [f1, f2],
            "outputDir": out_dir,
            "options": {
                "preserveDirStructure": True,
                "appendSuffix": True,
            },
        }
        res = worker.run(payload)
        self.assertTrue(res["ok"])
        out_f1 = res["items"][0]["output"]
        out_f2 = res["items"][1]["output"]
        self.assertTrue("SrcA" in out_f1)
        self.assertTrue("SrcB" in out_f2)
        self.assertTrue(os.path.exists(out_f1))
        self.assertTrue(os.path.exists(out_f2))

    def test_export_options_replace_original(self):
        test_file = self.create_sample_pdf("replace_me.pdf")

        payload = {
            "mode": "unlock",
            "files": [test_file],
            "options": {
                "replaceOriginal": True,
            },
        }
        res = worker.run(payload)
        self.assertTrue(res["ok"])
        self.assertEqual(res["items"][0]["output"], test_file)
        self.assertTrue(os.path.exists(test_file))

    def test_export_options_append_suffix_toggle(self):
        test_file = self.create_sample_pdf("suffix_test.pdf")
        out_dir = os.path.join(self.dir_path, "SuffixExport")

        payload = {
            "mode": "unlock",
            "files": [test_file],
            "outputDir": out_dir,
            "options": {
                "appendSuffix": False,
            },
        }
        res = worker.run(payload)
        self.assertTrue(res["ok"])
        out_path = res["items"][0]["output"]
        self.assertEqual(os.path.basename(out_path), "suffix_test.pdf")
        self.assertTrue(os.path.exists(out_path))

    def test_background_watermark_image_detection_and_removal(self):
        # Create a test PDF with light-gray background watermark image (794x1123, 98% white, 2% light gray 244)
        doc = fitz.open()
        page = doc.new_page(width=595.28, height=841.89)

        w, h = 600, 800
        # Create image samples: mostly 255 (white), with some 244 (light gray text watermark)
        samples = bytearray(b"\xff" * (w * h * 3))
        # Draw some light-gray watermark pixels (color 244, 244, 244)
        for i in range(100, 300):
            for j in range(100, 300):
                offset = (i * w + j) * 3
                samples[offset] = 244
                samples[offset + 1] = 244
                samples[offset + 2] = 244

        pix = fitz.Pixmap(fitz.csRGB, w, h, bytes(samples), False)
        img_bytes = pix.tobytes("png")
        page.insert_image(page.rect, stream=img_bytes)
        page.insert_text((50, 200), "Real Textbook Content Line", fontsize=16)

        test_pdf = os.path.join(self.dir_path, "bg_watermark_test.pdf")
        doc.save(test_pdf)
        doc.close()

        # 1. Analyze targets
        analysis = worker.analyze_soft_watermark_targets(test_pdf, "", 0)
        bg_target = next((t for t in analysis["targets"] if t["key"] == "removeBackgroundImages"), None)
        self.assertIsNotNone(bg_target)
        self.assertTrue(bg_target["detected"])
        self.assertEqual(bg_target["count"], 1)

        # 2. Preview effect
        prev = worker.render_pdf_preview_effect(test_pdf, "", 0, "watermark")
        self.assertTrue(prev["ok"])
        self.assertIn("已成功移除", prev["info"])

        # 3. Removal
        out_pdf = os.path.join(self.dir_path, "bg_watermark_cleaned.pdf")
        worker.remove_soft_watermark(test_pdf, out_pdf, "", {})

        doc_clean = fitz.open(out_pdf)
        p_clean = doc_clean[0]
        self.assertIn("Real Textbook Content Line", p_clean.get_text())

        # Verify pixels: the light gray (244) in the watermark area was 40,000+ pixels, now only <= 10 antialiasing pixels
        clean_pix = p_clean.get_pixmap(dpi=72)
        import numpy as np
        arr = np.frombuffer(clean_pix.samples, dtype=np.uint8).reshape((clean_pix.height, clean_pix.width, clean_pix.n))
        count_244 = int(np.sum((arr[:, :, 0] == 244) & (arr[:, :, 1] == 244) & (arr[:, :, 2] == 244)))
        self.assertLess(count_244, 15)
        clean_pix = None
        p_clean = None
        doc_clean.close()

    def test_pipeline_batch_execution(self):
        # Create PDF with annotation
        pdf_path = self.create_sample_pdf("pipeline_sample.pdf", pages=2, add_annotation=True)
        out_dir = os.path.join(self.dir_path, "pipeline_out")
        os.makedirs(out_dir, exist_ok=True)

        res = worker.run({
            "modes": ["unlock", "annotations"],
            "files": [pdf_path],
            "outputDir": out_dir,
            "options": {"appendSuffix": True},
        })
        self.assertTrue(res["ok"])
        self.assertEqual(len(res["items"]), 1)
        item = res["items"][0]
        self.assertTrue(item["ok"])
        self.assertTrue(item["output"].endswith("-processed.pdf"))
        self.assertTrue(os.path.exists(item["output"]))

        # Verify annotations were stripped
        doc = fitz.open(item["output"])
        for p in doc:
            self.assertEqual(len(list(p.annots() or [])), 0)
        doc.close()

    def test_pipeline_tolerance_when_target_missing(self):
        # PDF with annotations but NO watermark
        pdf_path = self.create_sample_pdf("pipeline_no_wm.pdf", pages=2, add_annotation=True)
        out_dir = os.path.join(self.dir_path, "pipeline_tol_out")
        os.makedirs(out_dir, exist_ok=True)

        # In pipeline mode, watermark step finds nothing but must NOT abort annotations or unlock
        res = worker.run({
            "modes": ["unlock", "watermark", "annotations"],
            "files": [pdf_path],
            "outputDir": out_dir,
            "options": {"appendSuffix": True},
        })
        self.assertTrue(res["ok"])
        item = res["items"][0]
        self.assertTrue(item["ok"])
        self.assertIn("清理", item["message"])

        doc = fitz.open(item["output"])
        for p in doc:
            self.assertEqual(len(list(p.annots() or [])), 0)
        doc.close()

    def test_pipeline_preview_effect(self):
        pdf_path = self.create_sample_pdf("pipeline_prev.pdf", pages=1, add_annotation=True)
        prev = worker.render_pdf_preview_effect(
            pdf_path,
            "",
            0,
            "pipeline",
            {"modes": ["unlock", "annotations"]},
        )
        self.assertTrue(prev["ok"])
        self.assertTrue(prev["dataUrl"].startswith("data:image/jpeg;base64,"))
        self.assertIn("注释", prev["info"])

    def test_pipeline_all_modes_execution(self):
        # Create PDF with both hard watermark and annotation
        pdf_path = self.create_hard_watermark_pdf("pipeline_all.pdf", pages=1)
        doc = fitz.open(pdf_path)
        doc[0].add_highlight_annot(fitz.Rect(50, 90, 200, 110))
        doc.saveIncr()
        doc.close()

        out_dir = os.path.join(self.dir_path, "pipeline_all_out")
        os.makedirs(out_dir, exist_ok=True)

        res = worker.run({
            "modes": ["unlock", "watermark", "annotations", "hardWatermark"],
            "files": [pdf_path],
            "outputDir": out_dir,
            "options": {"appendSuffix": True},
        })
        self.assertTrue(res["ok"])
        item = res["items"][0]
        self.assertTrue(item["ok"])
        self.assertTrue(os.path.exists(item["output"]))
    def test_target_output_file_export(self):
        pdf_path = self.create_sample_pdf("target_out_src.pdf", pages=1, add_annotation=True)
        custom_out = os.path.join(self.dir_path, "CustomSubfolder", "exported_custom.pdf")

        res = worker.run({
            "mode": "pipeline",
            "modes": ["unlock", "annotations"],
            "files": [pdf_path],
            "options": {"targetOutputFile": custom_out},
        })
        self.assertTrue(res["ok"])
        item = res["items"][0]
        self.assertTrue(item["ok"])
        self.assertEqual(os.path.abspath(item["output"]), os.path.abspath(custom_out))
        self.assertTrue(os.path.exists(custom_out))

    def test_remove_header_footer_editable_text_preserves_background(self):
        pdf_path = os.path.join(self.dir_path, "header_editable_bg.pdf")
        doc = fitz.open()
        p = doc.new_page(width=300, height=400)
        # Blue banner
        p.draw_rect(fitz.Rect(0, 0, 300, 50), fill=(0.2, 0.4, 0.8))
        p.insert_text((50, 30), "Company Confidential", fontsize=12, color=(1, 1, 1))
        doc.save(pdf_path)
        doc.close()

        doc2 = fitz.open(pdf_path)
        removed = worker.remove_header_footer_text(
            doc2,
            clear_header=True,
            clear_footer=False,
            header_range={"x0": 0.0, "y0": 0.0, "x1": 1.0, "y1": 0.15},
        )
        self.assertGreater(removed, 0)
        p2 = doc2[0]
        self.assertEqual(p2.get_text().strip(), "")
        pix = p2.get_pixmap()
        # Verify blue banner is preserved (not whitened out)
        banner_color = pix.pixel(20, 25)
        self.assertEqual(banner_color, (51, 102, 204))
        # Verify where text was is now the blue background color, NOT white (255, 255, 255)
        text_pos_color = pix.pixel(50, 30)
        self.assertEqual(text_pos_color, (51, 102, 204))
        doc2.close()

    def test_remove_header_footer_non_editable_text_whitens_background(self):
        pdf_path = os.path.join(self.dir_path, "footer_non_editable.pdf")
        doc = fitz.open()
        p = doc.new_page(width=300, height=400)
        # Red footer banner with non-editable raster image
        p.draw_rect(fitz.Rect(0, 350, 300, 400), fill=(0.8, 0.2, 0.2))
        img_doc = fitz.open()
        img_p = img_doc.new_page(width=100, height=30)
        img_p.draw_rect(fitz.Rect(0, 0, 100, 30), fill=(0.5, 0.1, 0.1))
        pix_img = img_p.get_pixmap()
        p.insert_image(fitz.Rect(50, 360, 150, 390), pixmap=pix_img)
        img_doc.close()
        doc.save(pdf_path)
        doc.close()

        doc2 = fitz.open(pdf_path)
        removed = worker.remove_header_footer_text(
            doc2,
            clear_header=False,
            clear_footer=True,
            footer_range={"x0": 0.0, "y0": 0.85, "x1": 1.0, "y1": 1.0},
        )
        self.assertGreater(removed, 0)
        p2 = doc2[0]
        pix = p2.get_pixmap()
        # Verify non-editable footer is whitened out along with background
        footer_pixel = pix.pixel(20, 375)
        self.assertEqual(footer_pixel, (255, 255, 255))
        image_pixel = pix.pixel(60, 375)
        self.assertEqual(image_pixel, (255, 255, 255))
        doc2.close()

    def test_remove_header_footer_auto_mode_preserves_background(self):
        pdf_path = os.path.join(self.dir_path, "auto_header_bg.pdf")
        doc = fitz.open()
        for i in range(2):
            p = doc.new_page(width=300, height=400)
            p.draw_rect(fitz.Rect(0, 0, 300, 40), fill=(0.3, 0.6, 0.9))
            p.insert_text((50, 25), "Repeated Header", fontsize=11, color=(1, 1, 1))
            p.insert_text((50, 200), f"Body content page {i + 1}")
        doc.save(pdf_path)
        doc.close()

        doc2 = fitz.open(pdf_path)
        removed = worker.remove_header_footer_text(
            doc2,
            clear_header=True,
            clear_footer=False,
        )
        self.assertGreater(removed, 0)
        for p2 in doc2:
            self.assertNotIn("Repeated Header", p2.get_text())
            self.assertIn("Body content", p2.get_text())
            pix = p2.get_pixmap()
            # Banner background is preserved (not turned white)
            self.assertEqual(pix.pixel(20, 20), (76, 153, 229))
            self.assertEqual(pix.pixel(50, 25), (76, 153, 229))
        doc2.close()


    def test_remove_soft_watermark_vector_tiled_form_and_pattern(self):
        sample_path = os.path.join(os.path.dirname(__file__), "sample_tiled_watermark.pdf")
        if not os.path.isfile(sample_path):
            return

        res0 = worker.analyze_soft_watermark_targets(sample_path, "", 0)
        t_tiled0 = next(t for t in res0["targets"] if t["key"] == "removeTiledText")
        self.assertTrue(t_tiled0["detected"])

        res1 = worker.analyze_soft_watermark_targets(sample_path, "", 1)
        t_bg1 = next(t for t in res1["targets"] if t["key"] == "removeBackgroundImages")
        self.assertTrue(t_bg1["detected"])

        out_path = os.path.join(self.dir_path, "sample_tiled_clean.pdf")
        worker.remove_soft_watermark(sample_path, out_path, "", {})

        doc = fitz.open(out_path)
        orig = fitz.open(sample_path)
        self.assertEqual(doc[0].get_text(), orig[0].get_text())
        self.assertEqual(doc[1].get_text(), orig[1].get_text())

        c0 = doc.xref_stream(doc[0].get_contents()[0]).decode("latin1", errors="ignore")
        self.assertNotIn("/X5 Do", c0)

        c1 = doc.xref_stream(doc[1].get_contents()[0]).decode("latin1", errors="ignore")
        self.assertNotIn("/P56 scn", c1)
        doc.close()
        orig.close()

    def test_remove_soft_watermark_with_dangling_xobjects_and_individual_tiled_text(self):
        # Create a PDF with dangling XObject reference and individual rotated low-alpha text blocks
        pdf_path = os.path.join(self.dir_path, "dangling_and_individual_tiled.pdf")
        out_path = os.path.join(self.dir_path, "dangling_and_individual_tiled_clean.pdf")

        writer = pypdf.PdfWriter()
        page = pypdf.PageObject.create_blank_page(width=400, height=600)

        # Set ExtGState with low alpha
        gs1 = pypdf.generic.DictionaryObject({
            pypdf.generic.NameObject("/Type"): pypdf.generic.NameObject("/ExtGState"),
            pypdf.generic.NameObject("/ca"): pypdf.generic.FloatObject(0.2),
            pypdf.generic.NameObject("/CA"): pypdf.generic.FloatObject(0.2),
        })
        gs1_ref = writer._add_object(gs1)

        # Dangling indirect object pointing to non-existent xref (e.g. 99999)
        dangling_ref = pypdf.generic.IndirectObject(99999, 0, writer)

        extg_dict = pypdf.generic.DictionaryObject({
            pypdf.generic.NameObject("/Gs1"): gs1_ref
        })
        xobj_dict = pypdf.generic.DictionaryObject({
            pypdf.generic.NameObject("/DanglingX"): dangling_ref
        })

        res_dict = pypdf.generic.DictionaryObject({
            pypdf.generic.NameObject("/ExtGState"): extg_dict,
            pypdf.generic.NameObject("/XObject"): xobj_dict,
        })
        page[pypdf.generic.NameObject("/Resources")] = res_dict

        # Build content: 5 individual rotated watermark blocks + 1 normal text block
        stream_parts = []
        for i in range(5):
            stream_parts.append(
                f"q BT /Gs1 gs /F1 12 Tf 0.70711 -0.70711 0.70711 0.70711 100 {100 + i * 80} Tm (WATERMARK_CONFIDENTIAL) Tj ET Q\n"
            )
        stream_parts.append(
            "q BT /F1 14 Tf 1 0 0 1 50 500 Tm (Important Document Content) Tj ET Q\n"
        )
        content_stream = pypdf.generic.DecodedStreamObject()
        content_stream.set_data("".join(stream_parts).encode("latin1"))
        page[pypdf.generic.NameObject("/Contents")] = writer._add_object(content_stream)

        writer.add_page(page)
        with open(pdf_path, "wb") as f:
            writer.write(f)

        # 1. Verify analyze_soft_watermark_targets does not crash on dangling XObject and detects tiled text
        analysis = worker.analyze_soft_watermark_targets(pdf_path, "", 0)
        self.assertTrue(analysis["ok"])
        t_tiled = next(t for t in analysis["targets"] if t["key"] == "removeTiledText")
        self.assertTrue(t_tiled["detected"])

        # 2. Verify remove_soft_watermark cleanly removes the 5 watermark blocks and keeps body text
        res = worker.remove_soft_watermark(pdf_path, out_path, "", {})
        self.assertGreaterEqual(res, 0)

        doc_clean = fitz.open(out_path)
        clean_text = doc_clean[0].get_text()
        self.assertNotIn("WATERMARK_CONFIDENTIAL", clean_text)
        self.assertIn("Important Document Content", clean_text)
        doc_clean.close()



    def test_remove_watermark_text_layer_dual_layer_ocr(self):
        """Verify removing text layer in dual-layer OCR PDF cleans OCR watermark residue while preserving images."""
        pdf_path = os.path.join(self.temp_dir.name, "test_ocr_dual_layer.pdf")
        out_default = os.path.join(self.temp_dir.name, "test_ocr_out_default.pdf")
        out_removed = os.path.join(self.temp_dir.name, "test_ocr_out_removed.pdf")

        # Create a synthetic document with 1 image and OCR invisible text layer
        doc = fitz.open()
        page = doc.new_page(width=600, height=800)

        # Insert a synthetic scan image
        img_pix = fitz.Pixmap(fitz.csRGB, (0, 0, 100, 100), 1)
        img_pix.clear_with(240)
        page.insert_image(page.rect, pixmap=img_pix)
        doc.save(pdf_path)
        doc.close()

        # Add OCR text (3 Tr mode) and normal text to contents
        reader = pypdf.PdfReader(pdf_path)
        writer = pypdf.PdfWriter()
        p = reader.pages[0]
        orig_contents = p.get_contents()
        orig_stream = orig_contents.get_data().decode("latin1") if orig_contents else ""
        
        # Add 3 Tr invisible text simulating OCR watermark residue
        ocr_stream = (
            orig_stream
            + "\nq BT /F0 12 Tf 3 Tr 1 0 0 1 100 200 Tm (WATERMARK_OCR_RESIDUE_1991) Tj ET Q\n"
            + "q BT /F0 14 Tf 3 Tr 1 0 0 1 100 300 Tm (NORMAL_OCR_BODY_TEXT) Tj ET Q\n"
        )
        new_c = pypdf.generic.DecodedStreamObject()
        new_c.set_data(ocr_stream.encode("latin1"))
        p[pypdf.generic.NameObject("/Contents")] = writer._add_object(new_c)
        writer.add_page(p)
        with open(pdf_path, "wb") as f:
            writer.write(f)

        # 1. Check analyze_soft_watermark_targets detects removeWatermarkTextLayer
        analysis = worker.analyze_soft_watermark_targets(pdf_path, "", 0)
        self.assertTrue(analysis["ok"])
        target = next(t for t in analysis["targets"] if t["key"] == "removeWatermarkTextLayer")
        self.assertTrue(target["detected"])
        self.assertFalse(target["safe"])
        self.assertFalse(target["default"])
        self.assertIn("双层 OCR", target["detail"])

        # 2. When option is NOT set (default) and no other watermark exists, safely raises error without modifying
        with self.assertRaises(RuntimeError) as ctx:
            worker.remove_soft_watermark(pdf_path, out_default, "", {"removeWatermarkTextLayer": False})
        self.assertIn("未发现可安全自动移除的浮水印", str(ctx.exception))

        # 3. When removeWatermarkTextLayer is True, text layer is stripped cleanly, image intact
        worker.remove_soft_watermark(pdf_path, out_removed, "", {"removeWatermarkTextLayer": True})
        doc_rem = fitz.open(out_removed)
        rem_text = doc_rem[0].get_text()
        self.assertEqual(rem_text.strip(), "")
        self.assertEqual(len(doc_rem[0].get_images()), 1)
        doc_rem.close()



    def test_render_brush_strokes_to_mask(self):
        strokes = [
            {
                "points": [{"x": 0.2, "y": 0.3}, {"x": 0.5, "y": 0.3}],
                "size": 24,
                "page": 0,
            }
        ]
        mask = worker.render_brush_strokes_to_mask(strokes, 800, 600, page_index=0, scope="currentPage")
        self.assertEqual(mask.shape, (600, 800))
        self.assertGreater(mask.sum(), 0)
        self.assertEqual(mask[180, 280], 255)

        mask_p1 = worker.render_brush_strokes_to_mask(strokes, 800, 600, page_index=1, scope="currentPage")
        self.assertEqual(mask_p1.sum(), 0)

        mask_all = worker.render_brush_strokes_to_mask(strokes, 800, 600, page_index=1, scope="allPages")
        self.assertGreater(mask_all.sum(), 0)

        strokes_with_eraser = [
            {"points": [{"x": 0.2, "y": 0.3}, {"x": 0.5, "y": 0.3}], "size": 24, "page": 0},
            {"points": [{"x": 0.35, "y": 0.3}], "size": 30, "page": 0, "isEraser": True},
        ]
        mask_erased = worker.render_brush_strokes_to_mask(strokes_with_eraser, 800, 600, page_index=0, scope="currentPage")
        self.assertEqual(mask_erased[180, 280], 0)

    def test_generate_auto_watermark_mask(self):
        img = np.ones((100, 100, 3), dtype=np.uint8) * 255
        img[30:50, 30:50] = [200, 200, 200]
        options = worker.hard_watermark_options({"hardWatermarkPreset": "standard"})
        mask = worker.generate_auto_watermark_mask(img, options)
        self.assertEqual(mask.shape, (100, 100))
        self.assertGreater(mask.sum(), 0)
        self.assertEqual(mask[40, 40], 255)

        # Colored red watermark test
        img_red = np.ones((100, 100, 3), dtype=np.uint8) * 255
        img_red[30:50, 30:50] = [210, 80, 80]
        options_red = worker.hard_watermark_options({"hardWatermarkPreset": "standard", "hardWatermarkAiAutoTarget": "color"})
        mask_red = worker.generate_auto_watermark_mask(img_red, options_red)
        self.assertGreater(mask_red.sum(), 0)
        self.assertEqual(mask_red[40, 40], 255)

    def test_hard_watermark_lama_ai_and_levels_preview(self):
        pdf_path = self.create_hard_watermark_pdf("hard_ai_sample.pdf", pages=1)
        res = worker.render_pdf_preview_effect(
            pdf_path, "", 0, "hardWatermark",
            {
                "hardWatermarkAiEnabled": True,
                "hardWatermarkAiMode": "brush",
                "hardWatermarkLevelsEnabled": True,
                "hardWatermarkBrushStrokes": [
                    {
                        "points": [{"x": 0.2, "y": 0.3}, {"x": 0.6, "y": 0.3}],
                        "size": 30,
                        "page": 0,
                    }
                ],
            }
        )
        self.assertTrue(res["ok"])
        self.assertIn("LaMa", res["info"])
        self.assertIn("色阶差", res["info"])
        self.assertGreater(res["removedPixels"], 0)

    def test_hard_watermark_manual_brush_preview(self):
        pdf_path = self.create_hard_watermark_pdf("hard_brush_sample.pdf", pages=1)
        res = worker.render_pdf_preview_effect(
            pdf_path, "", 0, "hardWatermark",
            {
                "hardWatermarkAiEnabled": True,
                "hardWatermarkAiMode": "brush",
                "hardWatermarkLevelsEnabled": False,
                "hardWatermarkBrushStrokes": [
                    {
                        "points": [{"x": 0.1, "y": 0.3}, {"x": 0.4, "y": 0.3}],
                        "size": 30,
                        "page": 0,
                    }
                ],
            }
        )
        self.assertTrue(res["ok"])
        self.assertIn("LaMa", res["info"])
        self.assertGreater(res["removedPixels"], 0)

    def test_hard_watermark_skip_pages_preview_and_output(self):
        self.assertEqual(worker.parse_page_numbers_spec("1, 3-5，8"), {0, 2, 3, 4, 7})

        pdf_path = Path(self.temp_dir.name) / "hard_skip_pages.pdf"
        doc = fitz.open()
        for idx in range(3):
            page = doc.new_page(width=400, height=400)
            page.insert_text((40, 80), f"Page {idx + 1} Original", fontsize=16, color=(0, 0, 0))
            page.draw_rect(fitz.Rect(80, 150, 320, 240), fill=(0.82, 0.82, 0.82), color=None)
        doc.save(str(pdf_path))
        doc.close()

        options = {
            "hardWatermarkSkipPagesByFile": {str(pdf_path): [1, 3]},
        }

        res_skip = worker.render_pdf_preview_effect(str(pdf_path), "", 0, "hardWatermark", options)
        self.assertTrue(res_skip["ok"])
        self.assertTrue(res_skip["skipped"])
        self.assertEqual(res_skip["removedPixels"], 0)
        self.assertIn("跳过", res_skip["info"])

        res_active = worker.render_pdf_preview_effect(str(pdf_path), "", 1, "hardWatermark", options)
        self.assertTrue(res_active["ok"])
        self.assertFalse(res_active["skipped"])
        self.assertGreater(res_active["removedPixels"], 0)

        out_path = Path(self.temp_dir.name) / "hard_skip_pages_out.pdf"
        worker.remove_hard_watermark(
            str(pdf_path),
            str(out_path),
            "",
            options,
            source_file_path=str(pdf_path),
        )
        out_doc = fitz.open(str(out_path))
        try:
            self.assertEqual(out_doc.page_count, 3)
            # Page 1 and Page 3 were skipped -> untouched original vector text preserved
            self.assertIn("Page 1 Original", out_doc[0].get_text())
            self.assertEqual(len(out_doc[0].get_images()), 0)
            self.assertIn("Page 3 Original", out_doc[2].get_text())
            self.assertEqual(len(out_doc[2].get_images()), 0)
            # Page 2 was cleaned -> rasterized image with watermark removed
            self.assertEqual(len(out_doc[1].get_images()), 1)
            p2_pix = out_doc[1].get_pixmap(alpha=False, colorspace=fitz.csRGB)
            p2_arr = np.frombuffer(p2_pix.samples, dtype=np.uint8).reshape((p2_pix.height, p2_pix.width, 3))
            self.assertGreaterEqual(int(p2_arr[p2_pix.height // 2, p2_pix.width // 2].min()), 250)
        finally:
            out_doc.close()

    def test_hard_watermark_brush_file_isolation_and_rect_shape(self):
        strokes = [
            {
                "file": "/tmp/file_a.pdf",
                "page": 0,
                "shape": "rect",
                "rect": {"x0": 0.1, "y0": 0.2, "x1": 0.3, "y1": 0.4},
            },
            {
                "file": "/tmp/file_b.pdf",
                "page": 0,
                "points": [{"x": 0.7, "y": 0.7}],
                "size": 24,
            },
            {
                "file": "/tmp/file_a.pdf",
                "page": 0,
                "applyAllFiles": True,
                "shape": "rect",
                "rect": {"x0": 0.5, "y0": 0.1, "x1": 0.6, "y1": 0.2},
            },
        ]
        mask_a = worker.render_brush_strokes_to_mask(
            strokes, 800, 600, page_index=0, scope="allPages", source_file_path="/tmp/file_a.pdf"
        )
        self.assertEqual(mask_a[180, 160], 255)   # file_a rect
        self.assertEqual(mask_a[420, 560], 0)     # file_b stroke excluded
        self.assertEqual(mask_a[90, 440], 255)    # applyAllFiles rect included

        mask_b = worker.render_brush_strokes_to_mask(
            strokes, 800, 600, page_index=0, scope="allPages", source_file_path="/tmp/file_b.pdf"
        )
        self.assertEqual(mask_b[180, 160], 0)     # file_a rect excluded
        self.assertEqual(mask_b[420, 560], 255)   # file_b stroke included
        self.assertEqual(mask_b[90, 440], 255)    # applyAllFiles rect included

    def test_hard_watermark_ai_current_page_preserves_untouched_pages_and_toc(self):
        pdf_path = os.path.join(self.dir_path, "ai_toc_preserve.pdf")
        out_path = os.path.join(self.dir_path, "ai_toc_preserve_out.pdf")
        doc = fitz.open()
        for idx in range(3):
            page = doc.new_page(width=400, height=400)
            page.insert_text((40, 80), f"Vector Page {idx + 1}", fontsize=18, color=(0, 0, 0))
            page.draw_rect(fitz.Rect(100, 150, 300, 220), fill=(0.8, 0.8, 0.8), color=None)
        doc.set_toc([[1, "Section One", 1], [1, "Section Two", 2], [1, "Section Three", 3]])
        doc.save(pdf_path)
        doc.close()

        class DummyIO:
            def __init__(self, name, shape):
                self.name = name
                self.shape = shape

        class DummySession:
            def get_inputs(self):
                return [DummyIO("image", [1, 3, 512, 512]), DummyIO("mask", [1, 1, 512, 512])]

            def get_outputs(self):
                return [DummyIO("output", [1, 3, 512, 512])]

            def run(self, _out_names, feed):
                return [np.ones_like(feed["image"], dtype=np.float32) * 255.0]

        options = {
            "hardWatermarkAiEnabled": True,
            "hardWatermarkLevelsEnabled": False,
            "hardWatermarkBrushScope": "currentPage",
            "hardWatermarkBrushStrokes": [
                {
                    "file": pdf_path,
                    "page": 1,
                    "shape": "rect",
                    "rect": {"x0": 0.25, "y0": 0.35, "x1": 0.75, "y1": 0.55},
                }
            ],
        }
        with mock.patch.object(worker, "get_lama_session", return_value=(DummySession(), "dummy.onnx")):
            worker.remove_hard_watermark(pdf_path, out_path, "", options, source_file_path=pdf_path)

        out_doc = fitz.open(out_path)
        try:
            self.assertEqual(out_doc.page_count, 3)
            self.assertIn("Vector Page 1", out_doc[0].get_text())
            self.assertEqual(len(out_doc[0].get_images()), 0)
            self.assertEqual(len(out_doc[1].get_images()), 1)
            self.assertIn("Vector Page 3", out_doc[2].get_text())
            self.assertEqual(len(out_doc[2].get_images()), 0)
            toc = out_doc.get_toc()
            self.assertEqual([item[:3] for item in toc], [[1, "Section One", 1], [1, "Section Two", 2], [1, "Section Three", 3]])
        finally:
            out_doc.close()

    def test_hard_watermark_pipeline_multi_file_no_nested_pool_crash(self):
        pdf1 = self.create_hard_watermark_pdf("pipe_hw_1.pdf", pages=2)
        pdf2 = self.create_hard_watermark_pdf("pipe_hw_2.pdf", pages=2)
        out_dir = os.path.join(self.dir_path, "pipe_hw_out")
        res = worker.run({
            "mode": "pipeline",
            "modes": ["unlock", "hardWatermark"],
            "files": [pdf1, pdf2],
            "outputDir": out_dir,
            "options": {
                "hardWatermarkPreset": "standard",
                "hardWatermarkQuality": "balanced",
            },
        })
        self.assertTrue(res.get("ok"))
        items = res.get("items") or []
        self.assertEqual(len(items), 2)
        for item in items:
            self.assertTrue(item.get("ok"), msg=item.get("message"))
            self.assertTrue(os.path.isfile(item.get("output", "")))

    def test_hard_watermark_adaptive_background_and_output_compression(self):
        pdf_path = os.path.join(self.dir_path, "cream_paper.pdf")
        out_adaptive = os.path.join(self.dir_path, "cream_adaptive.pdf")
        out_white = os.path.join(self.dir_path, "cream_white.pdf")

        doc = fitz.open()
        page = doc.new_page(width=400, height=400)
        page.draw_rect(fitz.Rect(0, 0, 400, 400), fill=(240 / 255.0, 232 / 255.0, 210 / 255.0), color=None)
        page.draw_rect(fitz.Rect(120, 140, 280, 260), fill=(195 / 255.0, 195 / 255.0, 195 / 255.0), color=None)
        doc.save(pdf_path)
        doc.close()

        worker.remove_hard_watermark(
            pdf_path,
            out_adaptive,
            "",
            {"hardWatermarkPreset": "standard", "hardWatermarkBgFill": "adaptive"},
        )
        doc_a = fitz.open(out_adaptive)
        try:
            pix_a = doc_a[0].get_pixmap(alpha=False, colorspace=fitz.csRGB)
            arr_a = np.frombuffer(pix_a.samples, dtype=np.uint8).reshape((pix_a.height, pix_a.width, 3))
            center_a = arr_a[pix_a.height // 2, pix_a.width // 2]
            self.assertGreater(int(center_a[0]), int(center_a[2]) + 15)
            self.assertLess(int(center_a[2]), 225)
        finally:
            doc_a.close()

        worker.remove_hard_watermark(
            pdf_path,
            out_white,
            "",
            {"hardWatermarkPreset": "standard", "hardWatermarkBgFill": "white"},
        )
        doc_w = fitz.open(out_white)
        try:
            pix_w = doc_w[0].get_pixmap(alpha=False, colorspace=fitz.csRGB)
            arr_w = np.frombuffer(pix_w.samples, dtype=np.uint8).reshape((pix_w.height, pix_w.width, 3))
            center_w = arr_w[pix_w.height // 2, pix_w.width // 2]
            self.assertGreaterEqual(int(center_w.min()), 250)
        finally:
            doc_w.close()

        rng = np.random.default_rng(42)
        noisy_rgb = rng.integers(30, 230, size=(300, 300, 3), dtype=np.uint8)
        noisy_pix = fitz.Pixmap(fitz.csRGB, 300, 300, noisy_rgb.tobytes(), False)
        dummy_doc = fitz.open()
        dummy_page = dummy_doc.new_page(width=300, height=300)
        try:
            jpg_bytes = worker.encode_cleaned_page_image(noisy_pix, dummy_page, "jpeg")
            png_bytes = worker.encode_cleaned_page_image(noisy_pix, dummy_page, "png")
            auto_bytes = worker.encode_cleaned_page_image(noisy_pix, dummy_page, "auto")
            self.assertTrue(jpg_bytes.startswith(b"\xff\xd8"))
            self.assertTrue(png_bytes.startswith(b"\x89PNG"))
            self.assertTrue(auto_bytes.startswith(b"\xff\xd8"))
            self.assertLess(len(jpg_bytes), len(png_bytes))
        finally:
            dummy_doc.close()

    def test_hard_watermark_color_analysis_exclude_dark_and_vectorized(self):
        pdf_path = os.path.join(self.dir_path, "color_exclude_dark.pdf")
        doc = fitz.open()
        page = doc.new_page(width=400, height=400)
        page.insert_text((40, 120), "BLACK TEXT BODY", fontsize=28, color=(0, 0, 0))
        page.draw_rect(fitz.Rect(40, 200, 260, 280), fill=(210 / 255.0, 90 / 255.0, 90 / 255.0), color=None)
        doc.save(pdf_path)
        doc.close()

        res_excluded = worker.analyze_watermark_colors(
            pdf_path, "", 0, {"clip": {"x0": 0.0, "y0": 0.0, "x1": 1.0, "y1": 1.0}, "tolerance": 24, "excludeDarkText": True}
        )
        self.assertTrue(res_excluded["ok"])
        self.assertFalse(any(c.get("isDark") for c in res_excluded["colors"]))
        self.assertTrue(any(c["r"] > 170 and c["g"] < 130 for c in res_excluded["colors"]))

        res_included = worker.analyze_watermark_colors(
            pdf_path, "", 0, {"clip": {"x0": 0.0, "y0": 0.0, "x1": 1.0, "y1": 1.0}, "tolerance": 24, "excludeDarkText": False}
        )
        self.assertTrue(res_included["ok"])
        self.assertTrue(any(c.get("isDark") for c in res_included["colors"]))

    def test_lama_inpaint_non_square_roi_normalized_output_and_dark_text_protection(self):
        class DummyIO:
            def __init__(self, name, shape):
                self.name = name
                self.shape = shape

        class NormalizedOutputSession:
            def __init__(self):
                self.observed_shapes = []

            def get_inputs(self):
                return [DummyIO("image", [1, 3, 512, 512]), DummyIO("mask", [1, 1, 512, 512])]

            def get_outputs(self):
                return [DummyIO("output", [1, 3, 512, 512])]

            def run(self, _out_names, feed):
                self.observed_shapes.append(feed["image"].shape)
                # Return normalized [0, 1] white image to verify automatic 0..1 -> 0..255 scaling
                return [np.ones_like(feed["image"], dtype=np.float32)]

        img = np.ones((400, 900, 3), dtype=np.uint8) * 245
        img[180:220, 100:800] = [180, 120, 120]
        mask = np.zeros((400, 900), dtype=np.uint8)
        mask[180:220, 100:800] = 255

        session = NormalizedOutputSession()
        out = worker.inpaint_image_with_lama(img, mask, session)
        self.assertEqual(out.shape, (400, 900, 3))
        self.assertTrue(len(session.observed_shapes) >= 1)
        for shp in session.observed_shapes:
            self.assertEqual(shp, (1, 3, 512, 512))
        self.assertGreaterEqual(int(out[200, 450].min()), 240)

        # Verify dark text protection clears dark pixels from mask while keeping watermark pixels
        prot_img = np.ones((120, 120, 3), dtype=np.uint8) * 240
        prot_img[30:50, 30:50] = [20, 20, 20]
        prot_mask = np.ones((120, 120), dtype=np.uint8) * 255
        protected = worker.apply_dark_text_protection(prot_img, prot_mask)
        self.assertEqual(int(protected[40, 40]), 0)
        self.assertEqual(int(protected[10, 10]), 255)

    def test_unload_lama_session_cache_and_32bit_guard(self):
        worker._LAMA_SESSION_CACHE["dummy_key"] = object()
        res = worker.run({"mode": "unload-lama"})
        self.assertTrue(res.get("ok"))
        self.assertEqual(len(worker._LAMA_SESSION_CACHE), 0)

        with mock.patch.object(worker, "is_64bit_python", return_value=False):
            with self.assertRaises(RuntimeError) as ctx:
                worker.get_lama_session()
            self.assertIn("64 位", str(ctx.exception))

    def test_soft_watermark_combined_content_and_annotation_removal(self):
        base_pdf = self.create_tiled_rotated_watermark_pdf("combined_base.pdf", pages=2)
        same_path_annot_pdf = os.path.join(self.dir_path, "same_path_annot.pdf")
        doc_annot = fitz.open()
        p = doc_annot.new_page(width=400, height=500)
        p.insert_text((50, 80), "Body Text Only", fontsize=14)
        a = p.add_text_annot((60, 120), "wm")
        a.set_info({"title": "Watermark", "content": "CONFIDENTIAL WM"})
        doc_annot.save(same_path_annot_pdf)
        doc_annot.close()

        # Verify in-place overwrite works without ValueError
        self.assertTrue(worker.remove_watermark_annotations(same_path_annot_pdf, same_path_annot_pdf, "", {}))
        verify_same = fitz.open(same_path_annot_pdf)
        self.assertEqual(len(list(verify_same[0].annots() or [])), 0)
        verify_same.close()

        # Create combined PDF containing both tiled content watermark and watermark annotation
        combined_pdf = os.path.join(self.dir_path, "combined_content_annot.pdf")
        doc = fitz.open(base_pdf)
        a0 = doc[0].add_text_annot((100, 120), "wm")
        a0.set_info({"title": "Watermark", "content": "STAMP_WM"})
        doc.save(combined_pdf)
        doc.close()

        prev = worker.render_pdf_preview_effect(combined_pdf, "", 0, "watermark", {})
        self.assertTrue(prev["ok"])
        self.assertIn("浮水印图层/对象", prev["info"])
        self.assertIn("水印注释对象", prev["info"])

        out_pdf = os.path.join(self.dir_path, "combined_cleaned.pdf")
        worker.remove_soft_watermark(combined_pdf, out_pdf, "", {})
        doc_clean = fitz.open(out_pdf)
        try:
            self.assertNotIn("TILED WATERMARK", doc_clean[0].get_text())
            self.assertIn("Legitimate Document Content", doc_clean[0].get_text())
            self.assertEqual(len(list(doc_clean[0].annots() or [])), 0)
        finally:
            doc_clean.close()

    def test_soft_watermark_bg_image_grayscale_overlay_and_footer_xref_alignment(self):
        pdf_path = os.path.join(self.dir_path, "gray_overlay_and_footer.pdf")
        out_path = os.path.join(self.dir_path, "gray_overlay_and_footer_cleaned.pdf")

        # 1. Body image (80x80 in middle of page)
        body_pix = fitz.Pixmap(fitz.csRGB, (0, 0, 80, 80), 0)
        body_pix.clear_with(60)
        body_bytes = body_pix.tobytes("png")

        # 2. Footer image (40x40 in bottom-right corner)
        footer_pix = fitz.Pixmap(fitz.csRGB, (0, 0, 40, 40), 0)
        footer_pix.clear_with(130)
        footer_bytes = footer_pix.tobytes("png")

        # 3. Grayscale light background watermark image (600x800, 5% light-gray 244, 95% white 255)
        w, h = 600, 800
        gray_samples = bytearray(b"\xff" * (w * h))
        for y in range(100, 260):
            row_off = y * w
            for x in range(100, 350):
                gray_samples[row_off + x] = 244
        bg_pix = fitz.Pixmap(fitz.csGRAY, w, h, bytes(gray_samples), False)
        bg_bytes = bg_pix.tobytes("png")

        doc = fitz.open()
        footer_xref = 0
        bg_xref = 0
        for p_idx in range(2):
            page = doc.new_page(width=595, height=842)
            page.insert_text((80, 180), f"Important Body Text {p_idx + 1}", fontsize=24, color=(0, 0, 0))
            page.insert_image(fitz.Rect(100, 300, 180, 380), stream=body_bytes)
            if p_idx == 0:
                footer_xref = page.insert_image(fitz.Rect(450, 740, 490, 780), stream=footer_bytes)
                bg_xref = page.insert_image(page.rect, stream=bg_bytes)
            else:
                page.insert_image(fitz.Rect(450, 740, 490, 780), xref=footer_xref)
                page.insert_image(page.rect, xref=bg_xref)
        doc.save(pdf_path)
        doc.close()

        worker.remove_soft_watermark(pdf_path, out_path, "", {})

        doc_clean = fitz.open(out_path)
        try:
            for p_idx in range(2):
                p = doc_clean[p_idx]
                self.assertIn(f"Important Body Text {p_idx + 1}", p.get_text())
                imgs = p.get_images()
                # Body image (80x80) preserved; footer image (40x40) removed
                self.assertTrue(any(img[2] == 80 and img[3] == 80 for img in imgs))
                self.assertFalse(any(img[2] == 40 and img[3] == 40 for img in imgs))

            # Render page 0 and ensure black text underneath the overlaid grayscale bg image is still visible
            pm = doc_clean[0].get_pixmap(dpi=72)
            arr = np.frombuffer(pm.samples, dtype=np.uint8).reshape((pm.height, pm.width, pm.n))
            text_crop = arr[140:210, 70:360]
            dark_pixels = int(np.sum(text_crop.min(axis=2) < 80))
            self.assertGreater(dark_pixels, 50)
            count_244 = int(np.sum((arr[:, :, 0] == 244) & (arr[:, :, 1] == 244) & (arr[:, :, 2] == 244)))
            self.assertLess(count_244, 15)
        finally:
            doc_clean.close()

    def test_soft_watermark_preserves_bookmarks_and_compresses_content_stream(self):
        base_pdf = self.create_tiled_rotated_watermark_pdf("toc_base.pdf", pages=2)
        pdf_path = os.path.join(self.dir_path, "with_bookmarks.pdf")
        out_path = os.path.join(self.dir_path, "with_bookmarks_clean.pdf")
        toc = [
            [1, "Section One", 1],
            [2, "Subsection 1.1", 1],
            [1, "Section Two", 2],
        ]
        doc = fitz.open(base_pdf)
        doc.set_toc(toc)
        doc.save(pdf_path)
        doc.close()

        worker.remove_soft_watermark(pdf_path, out_path, "", {})

        doc_out = fitz.open(out_path)
        try:
            self.assertEqual(doc_out.get_toc(), toc)
            content_xrefs = doc_out[0].get_contents()
            self.assertTrue(len(content_xrefs) > 0)
            content_dict = doc_out.xref_object(content_xrefs[0])
            self.assertIn("/FlateDecode", content_dict)
        finally:
            doc_out.close()

    def test_soft_watermark_shared_resources_dict_isolation(self):
        from pypdf.generic import DecodedStreamObject, DictionaryObject, NameObject

        pdf_path = os.path.join(self.dir_path, "shared_res.pdf")
        writer = pypdf.PdfWriter()
        img1 = DecodedStreamObject()
        img1[NameObject("/Type")] = NameObject("/XObject")
        img1[NameObject("/Subtype")] = NameObject("/Image")
        img1[NameObject("/Width")] = pypdf.generic.NumberObject(1)
        img1[NameObject("/Height")] = pypdf.generic.NumberObject(1)
        img1[NameObject("/BitsPerComponent")] = pypdf.generic.NumberObject(8)
        img1[NameObject("/ColorSpace")] = NameObject("/DeviceGray")
        img1.set_data(b"\x80")

        img2 = DecodedStreamObject()
        img2[NameObject("/Type")] = NameObject("/XObject")
        img2[NameObject("/Subtype")] = NameObject("/Image")
        img2[NameObject("/Width")] = pypdf.generic.NumberObject(1)
        img2[NameObject("/Height")] = pypdf.generic.NumberObject(1)
        img2[NameObject("/BitsPerComponent")] = pypdf.generic.NumberObject(8)
        img2[NameObject("/ColorSpace")] = NameObject("/DeviceGray")
        img2.set_data(b"\xff")

        shared_xobjs = DictionaryObject({
            NameObject("/ImKeep"): writer._add_object(img1),
            NameObject("/ImExtra"): writer._add_object(img2),
        })
        shared_res = DictionaryObject({
            NameObject("/XObject"): writer._add_object(shared_xobjs),
        })
        shared_res_ref = writer._add_object(shared_res)

        for _ in range(2):
            p = pypdf.PageObject.create_blank_page(width=200, height=200)
            p[NameObject("/Resources")] = shared_res_ref
            writer.add_page(p)

        with open(pdf_path, "wb") as f:
            writer.write(f)

        reader = pypdf.PdfReader(pdf_path)
        worker.remove_xobject_resource_entries(reader.pages[0], {"/ImExtra"})
        p0_xobjs = reader.pages[0]["/Resources"].get_object()["/XObject"].get_object()
        p1_xobjs = reader.pages[1]["/Resources"].get_object()["/XObject"].get_object()
        self.assertNotIn(NameObject("/ImExtra"), p0_xobjs)
        self.assertIn(NameObject("/ImKeep"), p0_xobjs)
        self.assertIn(NameObject("/ImExtra"), p1_xobjs)

    def test_pipeline_preview_watermark_preserves_xrefs_and_applies_annotations(self):
        pdf_path = os.path.join(self.dir_path, "pipeline_wm_preview.pdf")
        footer_pix = fitz.Pixmap(fitz.csRGB, (0, 0, 40, 40), 0)
        footer_pix.clear_with(130)
        footer_bytes = footer_pix.tobytes("png")

        w, h = 600, 800
        gray_samples = bytearray(b"\xff" * (w * h))
        for y in range(100, 260):
            row_off = y * w
            for x in range(100, 350):
                gray_samples[row_off + x] = 244
        bg_pix = fitz.Pixmap(fitz.csGRAY, w, h, bytes(gray_samples), False)
        bg_bytes = bg_pix.tobytes("png")

        doc = fitz.open()
        footer_xref = 0
        bg_xref = 0
        for p_idx in range(2):
            page = doc.new_page(width=595, height=842)
            page.insert_text((80, 180), f"Pipeline Body {p_idx + 1}", fontsize=18)
            if p_idx == 0:
                footer_xref = page.insert_image(fitz.Rect(450, 740, 490, 780), stream=footer_bytes)
                bg_xref = page.insert_image(page.rect, stream=bg_bytes)
                annot = page.add_text_annot((120, 120), "wm")
                annot.set_info({"title": "Watermark", "content": "DRAFT"})
            else:
                page.insert_image(fitz.Rect(450, 740, 490, 780), xref=footer_xref)
                page.insert_image(page.rect, xref=bg_xref)
        doc.save(pdf_path)
        doc.close()

        res = worker.render_pdf_preview_effect(
            pdf_path,
            "",
            0,
            "pipeline",
            {"modes": ["unlock", "watermark"]},
        )
        self.assertTrue(res["ok"])
        self.assertEqual(res["pageCount"], 2)
        self.assertTrue(res["dataUrl"].startswith("data:image/jpeg;base64,"))
        self.assertIn("软水印", res["info"])
        self.assertIn("平铺底图", res["info"])
        self.assertIn("水印注释对象", res["info"])

    def test_soft_watermark_scan_cache_hit_and_invalidation(self):
        worker._SOFT_WATERMARK_SCAN_CACHE.clear()
        pdf_path = self.create_tiled_rotated_watermark_pdf("cache_test.pdf", pages=2)
        progress_calls = []

        with mock.patch.object(
            worker,
            "collect_soft_watermark_scan_assets",
            wraps=worker.collect_soft_watermark_scan_assets,
        ) as spy_scan:
            bg1, info1, footer1 = worker.get_soft_watermark_scan_assets_cached(
                pdf_path, "", cache_path=pdf_path
            )
            self.assertEqual(spy_scan.call_count, 1)
            # Mutate returned dict/set to confirm cached entry is isolated
            footer1[0] = {999999}
            bg1[0] = {888888}

            bg2, info2, footer2 = worker.get_soft_watermark_scan_assets_cached(
                pdf_path,
                "",
                page_progress=lambda p, t: progress_calls.append((p, t)),
                cache_path=pdf_path,
            )
            self.assertEqual(spy_scan.call_count, 1)
            self.assertEqual(progress_calls, [(1, 2)])
            self.assertNotIn(999999, footer2.get(0, set()))
            self.assertNotIn(888888, bg2.get(0, set()))

            # Modify file size/mtime to trigger cache invalidation
            doc = fitz.open(pdf_path)
            doc.new_page(width=400, height=400)
            tmp_updated = os.path.join(self.dir_path, "cache_test_updated.pdf")
            doc.save(tmp_updated)
            doc.close()
            os.replace(tmp_updated, pdf_path)

            worker.get_soft_watermark_scan_assets_cached(pdf_path, "", cache_path=pdf_path)
            self.assertEqual(spy_scan.call_count, 2)

    def test_analyze_soft_watermark_targets_excludes_primary_image_and_caps_annot_thumbs(self):
        # 1. Single full-page scan image + normal repeated short text (no low-alpha rotation)
        scan_pdf = os.path.join(self.dir_path, "scan_primary_only.pdf")
        doc = fitz.open()
        p = doc.new_page(width=400, height=600)
        scan_pix = fitz.Pixmap(fitz.csRGB, (0, 0, 200, 300), 0)
        scan_pix.clear_with(250)
        p.insert_image(p.rect, stream=scan_pix.tobytes("png"))
        p.insert_text((50, 100), "备注", fontsize=12)
        p.insert_text((50, 200), "备注", fontsize=12)
        doc.save(scan_pdf)
        doc.close()

        analysis_scan = worker.analyze_soft_watermark_targets(scan_pdf, "", 0)
        self.assertTrue(analysis_scan["ok"])
        targets_scan = {t["key"]: t for t in analysis_scan["targets"]}
        self.assertFalse(targets_scan["removeNonPrimaryImages"]["detected"])
        self.assertEqual(targets_scan["removeNonPrimaryImages"]["count"], 0)
        self.assertFalse(targets_scan["removeTiledText"]["detected"])
        self.assertEqual(targets_scan["removeTiledText"]["count"], 0)

        # 2. Many watermark annotations across 2 pages -> thumbnails capped at 12, current page prioritized
        annot_pdf = os.path.join(self.dir_path, "many_wm_annots.pdf")
        doc2 = fitz.open()
        for p_idx in range(2):
            page = doc2.new_page(width=500, height=700)
            for idx in range(8):
                a = page.add_text_annot((40 + idx * 40, 80 + idx * 40), f"wm_{p_idx}_{idx}")
                a.set_info({"title": "Watermark", "content": f"WM_{p_idx}_{idx}"})
        doc2.save(annot_pdf)
        doc2.close()

        analysis_annots = worker.analyze_soft_watermark_targets(annot_pdf, "", 1)
        annot_target = next(t for t in analysis_annots["targets"] if t["key"] == "removeWatermarkAnnots")
        self.assertTrue(annot_target["detected"])
        self.assertEqual(annot_target["count"], 16)
        self.assertEqual(len(annot_target["items"]), 16)
        thumb_items = [item for item in annot_target["items"] if item.get("thumbnail")]
        self.assertLessEqual(len(thumb_items), 12)
        page2_items = [item for item in annot_target["items"] if item.get("pages") == [2]]
        self.assertEqual(len(page2_items), 8)
        self.assertTrue(all(bool(item.get("thumbnail")) for item in page2_items))

    def test_soft_watermark_granular_selection_and_toggle_gates(self):
        import io
        from pypdf.generic import ArrayObject, DecodedStreamObject, DictionaryObject, FloatObject, NameObject

        pdf_path = os.path.join(self.dir_path, "granular_soft_wm.pdf")
        out_selective = os.path.join(self.dir_path, "granular_selective.pdf")
        out_disabled = os.path.join(self.dir_path, "granular_disabled.pdf")

        doc = fitz.open()
        p = doc.new_page(width=595, height=842)
        p.insert_text((60, 120), "Legitimate Body Content", fontsize=16)
        raw_bytes = doc.tobytes()
        doc.close()

        reader = pypdf.PdfReader(io.BytesIO(raw_bytes))
        writer = pypdf.PdfWriter()
        page = reader.pages[0]

        res = page["/Resources"].get_object()
        if "/ExtGState" not in res:
            res[NameObject("/ExtGState")] = DictionaryObject()
        ext = res["/ExtGState"].get_object()
        ext[NameObject("/GS1")] = DictionaryObject({
            NameObject("/Type"): NameObject("/ExtGState"),
            NameObject("/ca"): FloatObject(0.3),
            NameObject("/CA"): FloatObject(0.3),
        })

        form_xobj = DecodedStreamObject()
        form_xobj.set_data(b"q /GS1 gs 10 10 m 50 50 l f Q")
        form_xobj[NameObject("/Type")] = NameObject("/XObject")
        form_xobj[NameObject("/Subtype")] = NameObject("/Form")
        form_xobj[NameObject("/BBox")] = ArrayObject([FloatObject(0), FloatObject(0), FloatObject(100), FloatObject(100)])
        form_xobj[NameObject("/Resources")] = DictionaryObject({
            NameObject("/ExtGState"): DictionaryObject({
                NameObject("/GS1"): DictionaryObject({
                    NameObject("/ca"): FloatObject(0.1),
                    NameObject("/CA"): FloatObject(0.1),
                })
            })
        })
        if "/XObject" not in res:
            res[NameObject("/XObject")] = DictionaryObject()
        res["/XObject"].get_object()[NameObject("/Xi0")] = form_xobj

        wm_parts = []
        for i in range(3):
            wm_parts.append(
                f"q BT /GS1 gs /F1 12 Tf 0.70711 -0.70711 0.70711 0.70711 100 {200 + i * 80} Tm (CONFIDENTIAL) Tj ET Q\n"
            )
            wm_parts.append(
                f"q BT /GS1 gs /F1 12 Tf 0.70711 -0.70711 0.70711 0.70711 300 {200 + i * 80} Tm (DRAFT_WM) Tj ET Q\n"
            )
        wm_parts.append("q 0.86603 0.5 -0.5 0.86603 220 400 cm /Xi0 Do Q\n")
        wm_parts.append("/Artifact << /Subtype /Watermark >> BDC BT /F1 12 Tf 1 0 0 1 80 60 Tm (ARTIFACT_WM) Tj ET EMC\n")

        orig_c = page.get_contents().get_data().decode("latin1")
        stream = DecodedStreamObject()
        stream.set_data(("".join(wm_parts) + orig_c).encode("latin1"))
        page[NameObject("/Contents")] = stream
        writer.add_page(page)
        with open(pdf_path, "wb") as f:
            writer.write(f)

        # Verify selective sample filtering removes ONLY CONFIDENTIAL while keeping DRAFT_WM and Form XObject
        worker.remove_soft_watermark(
            pdf_path,
            out_selective,
            "",
            {
                "removeTiledText": True,
                "removeOcgLayers": False,
                "removeBackgroundImages": False,
                "removeFooterImages": False,
                "removeWatermarkAnnots": False,
                "selectedTiledTextIds": ["tiled_0"],
                "selectedTiledTextSamples": ["CONFIDENTIAL"],
                "allTiledTextSamples": ["CONFIDENTIAL", "DRAFT_WM"],
            },
        )
        doc_sel = fitz.open(out_selective)
        try:
            text_sel = doc_sel[0].get_text()
            self.assertNotIn("CONFIDENTIAL", text_sel)
            self.assertIn("DRAFT_WM", text_sel)
            self.assertIn("ARTIFACT_WM", text_sel)
            self.assertIn("Legitimate Body Content", text_sel)
            stream_sel = doc_sel.xref_stream(doc_sel[0].get_contents()[0]).decode("latin1", errors="ignore")
            self.assertIn("/Xi0 Do", stream_sel)
        finally:
            doc_sel.close()

        # Verify disabling all 5 categories leaves everything untouched and raises no-watermark error
        with self.assertRaises(RuntimeError) as ctx:
            worker.remove_soft_watermark(
                pdf_path,
                out_disabled,
                "",
                {
                    "removeTiledText": False,
                    "removeBackgroundImages": False,
                    "removeOcgLayers": False,
                    "removeFooterImages": False,
                    "removeWatermarkAnnots": False,
                },
            )
        self.assertIn("未发现可安全自动移除的浮水印", str(ctx.exception))

    def test_soft_watermark_multi_file_selection_isolation_and_pipeline_source_lookup(self):
        file_a = os.path.join(self.dir_path, "multi_a.pdf")
        file_b = os.path.join(self.dir_path, "multi_b.pdf")
        out_dir = os.path.join(self.dir_path, "multi_out")
        pipe_out_dir = os.path.join(self.dir_path, "pipe_out")
        os.makedirs(out_dir, exist_ok=True)
        os.makedirs(pipe_out_dir, exist_ok=True)

        pix_logo = fitz.Pixmap(fitz.csRGB, (0, 0, 30, 30), 0)
        pix_logo.clear_with(90)
        logo_bytes = pix_logo.tobytes("png")

        pix_keep_a = fitz.Pixmap(fitz.csRGB, (0, 0, 35, 35), 0)
        pix_keep_a.clear_with(180)
        keep_a_bytes = pix_keep_a.tobytes("png")

        pix_keep_b = fitz.Pixmap(fitz.csRGB, (0, 0, 45, 45), 0)
        pix_keep_b.clear_with(210)
        keep_b_bytes = pix_keep_b.tobytes("png")

        doc_a = fitz.open()
        pa = doc_a.new_page(width=500, height=700)
        pa.insert_image(fitz.Rect(60, 200, 90, 230), stream=logo_bytes)
        pa.insert_image(fitz.Rect(150, 200, 185, 235), stream=keep_a_bytes)
        doc_a.save(file_a)
        doc_a.close()

        doc_b = fitz.open()
        pb = doc_b.new_page(width=500, height=700)
        # Insert keepB first so its XRef collides with logo1's XRef in file_a
        pb.insert_image(fitz.Rect(150, 200, 195, 245), stream=keep_b_bytes)
        pb.insert_image(fitz.Rect(60, 200, 90, 230), stream=logo_bytes)
        doc_b.save(file_b)
        doc_b.close()

        ext_a = worker.extract_non_primary_images(file_a, "")
        self.assertTrue(ext_a["ok"])
        logo_item_a = next(i for i in ext_a["images"] if i["width"] == 30 and i["height"] == 30)

        options = {
            "removeNonPrimaryImages": True,
            "softWatermarkSelectionsByFile": {
                file_a: {
                    "removeImageXrefs": [logo_item_a["xref"]],
                    "removeImageHashes": [logo_item_a["hash"]],
                }
            },
        }
        res = worker.run({
            "mode": "watermark",
            "files": [file_a, file_b],
            "outputDir": out_dir,
            "options": options,
        })
        self.assertTrue(res["ok"])
        self.assertEqual(len(res["items"]), 2)
        self.assertTrue(res["items"][0]["ok"])
        self.assertTrue(res["items"][1]["ok"])

        doc_out_a = fitz.open(res["items"][0]["output"])
        try:
            imgs_a = doc_out_a[0].get_images()
            self.assertEqual(len(imgs_a), 1)
            self.assertEqual((imgs_a[0][2], imgs_a[0][3]), (35, 35))
        finally:
            doc_out_a.close()

        doc_out_b = fitz.open(res["items"][1]["output"])
        try:
            imgs_b = doc_out_b[0].get_images()
            self.assertEqual(len(imgs_b), 1)
            self.assertEqual((imgs_b[0][2], imgs_b[0][3]), (45, 45))
        finally:
            doc_out_b.close()

        # Verify pipeline mode preserves source_file_path lookup even after unlock creates step_0.pdf
        res_pipe = worker.run({
            "mode": "pipeline",
            "modes": ["unlock", "watermark"],
            "files": [file_a],
            "outputDir": pipe_out_dir,
            "options": options,
        })
        self.assertTrue(res_pipe["ok"])
        self.assertTrue(res_pipe["items"][0]["ok"])
        doc_pipe_a = fitz.open(res_pipe["items"][0]["output"])
        try:
            imgs_pa = doc_pipe_a[0].get_images()
            self.assertEqual(len(imgs_pa), 1)
            self.assertEqual((imgs_pa[0][2], imgs_pa[0][3]), (35, 35))
        finally:
            doc_pipe_a.close()

    def test_batch3_false_positive_guards(self):
        from pypdf import PdfWriter
        from pypdf.generic import (
            ArrayObject,
            DecodedStreamObject,
            DictionaryObject,
            FloatObject,
            NameObject,
            NumberObject,
            TextStringObject,
        )

        pdf_path = os.path.join(self.dir_path, "batch3_fp_guards.pdf")
        out_path = os.path.join(self.dir_path, "batch3_fp_guards_clean.pdf")
        writer = PdfWriter()
        page = writer.add_blank_page(width=595, height=842)

        font_dict = DictionaryObject({
            NameObject("/Type"): NameObject("/Font"),
            NameObject("/Subtype"): NameObject("/Type1"),
            NameObject("/BaseFont"): NameObject("/Helvetica"),
            NameObject("/Encoding"): NameObject("/WinAnsiEncoding"),
        })
        fonts_dict = DictionaryObject({NameObject("/F1"): writer._add_object(font_dict)})

        # OCG layers: "Layer 1" (normal) and "WatermarkLayer" (watermark)
        ocg_norm = DictionaryObject({
            NameObject("/Type"): NameObject("/OCG"),
            NameObject("/Name"): TextStringObject("Layer 1"),
        })
        ocg_wm = DictionaryObject({
            NameObject("/Type"): NameObject("/OCG"),
            NameObject("/Name"): TextStringObject("WatermarkLayer"),
        })
        ocg_norm_ref = writer._add_object(ocg_norm)
        ocg_wm_ref = writer._add_object(ocg_wm)
        writer._root_object[NameObject("/OCProperties")] = DictionaryObject({
            NameObject("/OCGs"): ArrayObject([ocg_norm_ref, ocg_wm_ref]),
        })
        props_dict = DictionaryObject({
            NameObject("/L1"): ocg_norm_ref,
            NameObject("/WM1"): ocg_wm_ref,
        })

        # Normal translated chart Form XObject (repeated pure translation, NO rotation)
        chart_form = DecodedStreamObject()
        chart_form[NameObject("/Type")] = NameObject("/XObject")
        chart_form[NameObject("/Subtype")] = NameObject("/Form")
        chart_form[NameObject("/BBox")] = ArrayObject([FloatObject(0), FloatObject(0), FloatObject(200), FloatObject(200)])
        chart_form[NameObject("/Resources")] = DictionaryObject()
        chart_ops = "\n".join(f"q 1 0 0 1 {10 * i} {20 * i} cm 0 0 10 10 re f Q" for i in range(4))
        chart_form.set_data(chart_ops.encode("latin1"))
        chart_form_ref = writer._add_object(chart_form)

        # Form XObject with unused low-alpha ExtGState and opaque body text
        unused_alpha_gs = writer._add_object(DictionaryObject({NameObject("/ca"): FloatObject(0.1)}))
        opaque_form = DecodedStreamObject()
        opaque_form[NameObject("/Type")] = NameObject("/XObject")
        opaque_form[NameObject("/Subtype")] = NameObject("/Form")
        opaque_form[NameObject("/BBox")] = ArrayObject([FloatObject(0), FloatObject(0), FloatObject(300), FloatObject(100)])
        opaque_form[NameObject("/Resources")] = DictionaryObject({
            NameObject("/Font"): fonts_dict,
            NameObject("/ExtGState"): DictionaryObject({NameObject("/GSUnused"): unused_alpha_gs}),
        })
        opaque_form.set_data(b"BT /F1 12 Tf 20 20 Td (Opaque Form Body Text) Tj ET")
        opaque_form_ref = writer._add_object(opaque_form)

        # Large-step opaque Pattern (no low alpha, no SMask, black fill)
        opaque_pat = DecodedStreamObject()
        opaque_pat[NameObject("/Type")] = NameObject("/Pattern")
        opaque_pat[NameObject("/PatternType")] = NumberObject(1)
        opaque_pat[NameObject("/PaintType")] = NumberObject(1)
        opaque_pat[NameObject("/TilingType")] = NumberObject(1)
        opaque_pat[NameObject("/XStep")] = FloatObject(300)
        opaque_pat[NameObject("/YStep")] = FloatObject(300)
        opaque_pat[NameObject("/BBox")] = ArrayObject([FloatObject(0), FloatObject(0), FloatObject(300), FloatObject(300)])
        opaque_pat.set_data(b"0 g 0 0 10 10 re f")
        opaque_pat_ref = writer._add_object(opaque_pat)

        # Low-alpha Pattern (for unpaired scn test)
        wm_pat_gs = writer._add_object(DictionaryObject({NameObject("/ca"): FloatObject(0.2)}))
        wm_pat = DecodedStreamObject()
        wm_pat[NameObject("/Type")] = NameObject("/Pattern")
        wm_pat[NameObject("/PatternType")] = NumberObject(1)
        wm_pat[NameObject("/PaintType")] = NumberObject(1)
        wm_pat[NameObject("/TilingType")] = NumberObject(1)
        wm_pat[NameObject("/XStep")] = FloatObject(300)
        wm_pat[NameObject("/YStep")] = FloatObject(300)
        wm_pat[NameObject("/BBox")] = ArrayObject([FloatObject(0), FloatObject(0), FloatObject(300), FloatObject(300)])
        wm_pat[NameObject("/Resources")] = DictionaryObject({
            NameObject("/ExtGState"): DictionaryObject({NameObject("/GsWm"): wm_pat_gs}),
        })
        wm_pat.set_data(b"/GsWm gs 0 0 10 10 re f")
        wm_pat_ref = writer._add_object(wm_pat)

        page[NameObject("/Resources")] = DictionaryObject({
            NameObject("/Font"): fonts_dict,
            NameObject("/Properties"): props_dict,
            NameObject("/XObject"): DictionaryObject({
                NameObject("/ChartForm"): chart_form_ref,
                NameObject("/OpaqueForm"): opaque_form_ref,
            }),
            NameObject("/Pattern"): DictionaryObject({
                NameObject("/PatGrid"): opaque_pat_ref,
                NameObject("/PatWm"): wm_pat_ref,
            }),
        })

        stream_code = "\n".join([
            "/Artifact << /Type /Layout >> BDC BT /F1 12 Tf 1 0 0 1 50 750 Tm (Layout Border Text) Tj ET EMC",
            "/Watermark BMC BT /F1 12 Tf 1 0 0 1 50 700 Tm (BMC Watermark Text) Tj ET EMC",
            "/Artifact << /Subtype /Watermark >> BDC BT /F1 12 Tf 1 0 0 1 50 650 Tm (Subtype Watermark Text) Tj ET EMC",
            "/OC /L1 BDC BT /F1 12 Tf 1 0 0 1 50 600 Tm (Normal Layer Text) Tj ET EMC",
            "/OC /WM1 BDC BT /F1 12 Tf 1 0 0 1 50 550 Tm (Watermark Layer Text) Tj ET EMC",
            "q /ChartForm Do Q",
            "q /OpaqueForm Do Q",
            "q /Pattern cs /PatGrid scn 40 40 30 30 re f Q",
            "q /Pattern cs /PatWm scn Q",
        ])
        cs = DecodedStreamObject()
        cs.set_data(stream_code.encode("latin1"))
        page[NameObject("/Contents")] = writer._add_object(cs)
        with open(pdf_path, "wb") as f:
            writer.write(f)

        # Verify unpaired Pattern scn without paint operator is not removed
        reader_check = worker.PdfReader(pdf_path)
        try:
            wm_patterns = worker.collect_watermark_patterns(reader_check.pages[0])
            self.assertIn("/PatWm", wm_patterns)
            self.assertNotIn("/PatGrid", wm_patterns)
            page_cs = worker.ContentStream(reader_check.pages[0].get_contents(), reader_check)
            self.assertEqual(worker.collect_pattern_watermark_blocks(page_cs, wm_patterns), [])
        finally:
            if hasattr(reader_check, "stream") and hasattr(reader_check.stream, "close"):
                reader_check.stream.close()

        worker.remove_soft_watermark(pdf_path, out_path, "", {})
        doc = fitz.open(out_path)
        try:
            text = doc[0].get_text()
            self.assertIn("Layout Border Text", text)
            self.assertIn("Normal Layer Text", text)
            self.assertIn("Opaque Form Body Text", text)
            self.assertNotIn("BMC Watermark Text", text)
            self.assertNotIn("Subtype Watermark Text", text)
            self.assertNotIn("Watermark Layer Text", text)

            cleaned_stream = doc.xref_stream(doc[0].get_contents()[0]).decode("latin1", errors="ignore")
            self.assertIn("/ChartForm Do", cleaned_stream)
            self.assertIn("/OpaqueForm Do", cleaned_stream)
            self.assertIn("/PatGrid scn", cleaned_stream)
            self.assertIn("/PatWm scn", cleaned_stream)
        finally:
            doc.close()

        # Verify Stamp annotations without watermark hints are preserved while Watermark/hinted Stamps are removed
        annot_pdf = os.path.join(self.dir_path, "batch3_stamp_guards.pdf")
        annot_out = os.path.join(self.dir_path, "batch3_stamp_guards_clean.pdf")
        d_ann = fitz.open()
        try:
            p_ann = d_ann.new_page(width=400, height=400)
            a_keep = p_ann.add_stamp_annot(fitz.Rect(20, 20, 120, 60), stamp=0)
            a_keep.set_info({"title": "Approved", "content": "Company Seal"})
            a_drop = p_ann.add_stamp_annot(fitz.Rect(140, 20, 240, 60), stamp=0)
            a_drop.set_info({"title": "Draft", "content": "内部水印"})
            d_ann.save(annot_pdf)
        finally:
            d_ann.close()

        analysis_ann = worker.analyze_soft_watermark_targets(annot_pdf, "", 0)
        ann_target = next(t for t in analysis_ann["targets"] if t["key"] == "removeWatermarkAnnots")
        self.assertEqual(ann_target["count"], 1)
        worker.remove_soft_watermark(annot_pdf, annot_out, "", {})
        d_ann_out = fitz.open(annot_out)
        try:
            rem = list(d_ann_out[0].annots() or [])
            self.assertEqual(len(rem), 1)
            self.assertEqual(rem[0].info.get("title"), "Approved")
        finally:
            d_ann_out.close()

    def test_batch3_light_gray_scaled_rotation_and_cross_page_single_watermark(self):
        from pypdf import PdfWriter
        from pypdf.generic import DecodedStreamObject, DictionaryObject, NameObject

        def _make_font_res(w):
            fd = DictionaryObject({
                NameObject("/Type"): NameObject("/Font"),
                NameObject("/Subtype"): NameObject("/Type1"),
                NameObject("/BaseFont"): NameObject("/Helvetica"),
                NameObject("/Encoding"): NameObject("/WinAnsiEncoding"),
            })
            return DictionaryObject({NameObject("/Font"): DictionaryObject({NameObject("/F1"): w._add_object(fd)})})

        # 1. Light-gray (0.8 g, NO /ca ExtGState) tiled rotated watermark under 0.24 Chrome/Skia CTM scale
        scaled_pdf = os.path.join(self.dir_path, "batch3_scaled_light_gray.pdf")
        scaled_out = os.path.join(self.dir_path, "batch3_scaled_light_gray_clean.pdf")
        w1 = PdfWriter()
        p1 = w1.add_blank_page(width=595, height=842)
        p1[NameObject("/Resources")] = _make_font_res(w1)
        ops1 = "\n".join([
            "q 0.24 0 0 -0.24 0 842 cm",
            "q 0 g BT /F1 50 Tf 1 0 0 -1 300 400 Tm (Normal Scaled Body) Tj ET Q",
            "q 0.8 g BT /F1 60 Tf 0.7071 0.7071 -0.7071 0.7071 400 800 Tm (LIGHT GRAY WM) Tj ET Q",
            "q 0.8 g BT /F1 60 Tf 0.7071 0.7071 -0.7071 0.7071 400 1400 Tm (LIGHT GRAY WM) Tj ET Q",
            "q 0.8 g BT /F1 60 Tf 0.7071 0.7071 -0.7071 0.7071 400 2000 Tm (LIGHT GRAY WM) Tj ET Q",
            "Q",
        ])
        s1 = DecodedStreamObject()
        s1.set_data(ops1.encode("latin1"))
        p1[NameObject("/Contents")] = w1._add_object(s1)
        with open(scaled_pdf, "wb") as f:
            w1.write(f)

        worker.remove_soft_watermark(scaled_pdf, scaled_out, "", {})
        d1 = fitz.open(scaled_out)
        try:
            txt1 = d1[0].get_text()
            self.assertIn("Normal Scaled Body", txt1)
            self.assertNotIn("LIGHT GRAY WM", txt1)
        finally:
            d1.close()

        # 2. Single centered rotated light-gray watermark repeated across 2 pages -> removed
        multi_pdf = os.path.join(self.dir_path, "batch3_cross_page_single.pdf")
        multi_out = os.path.join(self.dir_path, "batch3_cross_page_single_clean.pdf")
        w2 = PdfWriter()
        res2 = _make_font_res(w2)
        for idx in range(2):
            pg = w2.add_blank_page(width=595, height=842)
            pg[NameObject("/Resources")] = res2
            code = "\n".join([
                f"q 0 g BT /F1 14 Tf 1 0 0 1 60 720 Tm (Real Contract Page {idx + 1}) Tj ET Q",
                "q 0.78 g BT /F1 36 Tf 0.7071 0.7071 -0.7071 0.7071 200 400 Tm (CONFIDENTIAL) Tj ET Q",
            ])
            st = DecodedStreamObject()
            st.set_data(code.encode("latin1"))
            pg[NameObject("/Contents")] = w2._add_object(st)
        with open(multi_pdf, "wb") as f:
            w2.write(f)

        analysis2 = worker.analyze_soft_watermark_targets(multi_pdf, "", 0)
        tiled2 = next(t for t in analysis2["targets"] if t["key"] == "removeTiledText")
        self.assertTrue(tiled2["detected"])
        worker.remove_soft_watermark(multi_pdf, multi_out, "", {})
        d2 = fitz.open(multi_out)
        try:
            for idx in range(2):
                txt = d2[idx].get_text()
                self.assertIn(f"Real Contract Page {idx + 1}", txt)
                self.assertNotIn("CONFIDENTIAL", txt)
        finally:
            d2.close()

        # 3. 1-page PDF with ONLY a single faint rotated text block -> NOT falsely auto-removed
        single_pdf = os.path.join(self.dir_path, "batch3_single_page_chart_label.pdf")
        single_out = os.path.join(self.dir_path, "batch3_single_page_chart_label_clean.pdf")
        w3 = PdfWriter()
        p3 = w3.add_blank_page(width=595, height=842)
        p3[NameObject("/Resources")] = _make_font_res(w3)
        s3 = DecodedStreamObject()
        s3.set_data(
            b"q 0 g BT /F1 12 Tf 1 0 0 1 60 700 Tm (Page Body) Tj ET Q\n"
            b"q 0.78 g BT /F1 18 Tf 0.7071 0.7071 -0.7071 0.7071 200 300 Tm (Chart Axis) Tj ET Q"
        )
        p3[NameObject("/Contents")] = w3._add_object(s3)
        with open(single_pdf, "wb") as f:
            w3.write(f)

        with self.assertRaises(RuntimeError) as ctx:
            worker.remove_soft_watermark(single_pdf, single_out, "", {})
        self.assertIn("未发现可安全自动移除的浮水印", str(ctx.exception))

    def test_batch3_ctm_edge_vector_and_nested_form_and_generic_pattern_image(self):
        from pypdf import PdfReader, PdfWriter
        from pypdf.generic import (
            ArrayObject,
            DecodedStreamObject,
            DictionaryObject,
            FloatObject,
            NameObject,
            NumberObject,
        )

        # 1. Edge vector watermark under flipped 0.24 Chrome/Skia CTM + Nested container Form XObject
        pdf_path = os.path.join(self.dir_path, "batch3_ctm_nested.pdf")
        out_path = os.path.join(self.dir_path, "batch3_ctm_nested_clean.pdf")
        writer = PdfWriter()
        page = writer.add_blank_page(width=595, height=842)

        font_dict = DictionaryObject({
            NameObject("/Type"): NameObject("/Font"),
            NameObject("/Subtype"): NameObject("/Type1"),
            NameObject("/BaseFont"): NameObject("/Helvetica"),
            NameObject("/Encoding"): NameObject("/WinAnsiEncoding"),
        })
        fonts_dict = DictionaryObject({NameObject("/F1"): writer._add_object(font_dict)})

        container_form = DecodedStreamObject()
        container_form[NameObject("/Type")] = NameObject("/XObject")
        container_form[NameObject("/Subtype")] = NameObject("/Form")
        container_form[NameObject("/BBox")] = ArrayObject([FloatObject(0), FloatObject(0), FloatObject(595), FloatObject(842)])
        container_form[NameObject("/Resources")] = DictionaryObject({NameObject("/Font"): fonts_dict})
        form_ops = "\n".join([
            "q 0 g BT /F1 14 Tf 1 0 0 1 80 700 Tm (Body Inside Form) Tj ET Q",
            "q 0.8 g BT /F1 24 Tf 0.7071 0.7071 -0.7071 0.7071 150 200 Tm (FORM_WM) Tj ET Q",
            "q 0.8 g BT /F1 24 Tf 0.7071 0.7071 -0.7071 0.7071 150 400 Tm (FORM_WM) Tj ET Q",
            "q 0.8 g BT /F1 24 Tf 0.7071 0.7071 -0.7071 0.7071 150 600 Tm (FORM_WM) Tj ET Q",
        ])
        container_form.set_data(form_ops.encode("latin1"))
        encoded_form = container_form.flate_encode()

        page[NameObject("/Resources")] = DictionaryObject({
            NameObject("/Font"): fonts_dict,
            NameObject("/XObject"): DictionaryObject({NameObject("/BodyForm"): writer._add_object(encoded_form)}),
        })

        # Under flipped 0.24 CTM: y_skia = 3400..3460 maps to y_pdf = 842 - 0.24*3460 = 11.6..26 (bottom zone <= 67.36)
        edge_curves = " ".join("100 3420 m 120 3400 140 3400 160 3430 c 180 3460 200 3460 220 3420 c f*" for _ in range(35))
        page_code = "\n".join([
            "q /BodyForm Do Q",
            f"q 0.24 0 0 -0.24 0 842 cm q 0.72 g n {edge_curves} Q Q",
        ])
        cs = DecodedStreamObject()
        cs.set_data(page_code.encode("latin1"))
        page[NameObject("/Contents")] = writer._add_object(cs)
        with open(pdf_path, "wb") as f:
            writer.write(f)

        worker.remove_soft_watermark(pdf_path, out_path, "", {})
        doc = fitz.open(out_path)
        try:
            txt = doc[0].get_text()
            self.assertIn("Body Inside Form", txt)
            self.assertNotIn("FORM_WM", txt)
            self.assertEqual(len(doc[0].get_drawings()), 0)
        finally:
            doc.close()

        # 2. Generic Pattern image detection with indirect /Resources and custom names /PatWm + /ImgTile
        pat_pdf = os.path.join(self.dir_path, "batch3_indirect_pat_img.pdf")
        pat_out = os.path.join(self.dir_path, "batch3_indirect_pat_img_clean.pdf")
        w, h = 600, 600
        raw_img = np.full((h, w), 255, dtype=np.uint8)
        raw_img[100:130, 100:250] = 232  # faint light-gray watermark pixels (~3.7% non-white, min=232 >= 210)
        img_stream = DecodedStreamObject()
        img_stream[NameObject("/Type")] = NameObject("/XObject")
        img_stream[NameObject("/Subtype")] = NameObject("/Image")
        img_stream[NameObject("/Width")] = NumberObject(w)
        img_stream[NameObject("/Height")] = NumberObject(h)
        img_stream[NameObject("/BitsPerComponent")] = NumberObject(8)
        img_stream[NameObject("/ColorSpace")] = NameObject("/DeviceGray")
        img_stream.set_data(raw_img.tobytes())

        pw = PdfWriter()
        ppg = pw.add_blank_page(width=595, height=842)
        img_ref = pw._add_object(img_stream.flate_encode())

        pat_stream = DecodedStreamObject()
        pat_stream[NameObject("/Type")] = NameObject("/Pattern")
        pat_stream[NameObject("/PatternType")] = NumberObject(1)
        pat_stream[NameObject("/PaintType")] = NumberObject(1)
        pat_stream[NameObject("/TilingType")] = NumberObject(1)
        pat_stream[NameObject("/XStep")] = FloatObject(600)
        pat_stream[NameObject("/YStep")] = FloatObject(600)
        pat_stream[NameObject("/BBox")] = ArrayObject([FloatObject(0), FloatObject(0), FloatObject(600), FloatObject(600)])
        pat_res_ref = pw._add_object(DictionaryObject({
            NameObject("/XObject"): DictionaryObject({NameObject("/ImgTile"): img_ref}),
        }))
        pat_stream[NameObject("/Resources")] = pat_res_ref
        pat_stream.set_data(b"q 600 0 0 600 0 0 cm /ImgTile Do Q")
        pat_ref = pw._add_object(pat_stream)

        indirect_page_res = pw._add_object(DictionaryObject({
            NameObject("/Pattern"): DictionaryObject({NameObject("/PatWm"): pat_ref}),
        }))
        ppg[NameObject("/Resources")] = indirect_page_res
        p_cs = DecodedStreamObject()
        p_cs.set_data(b"q /Pattern cs /PatWm scn 0 0 595 842 re f Q")
        ppg[NameObject("/Contents")] = pw._add_object(p_cs)
        with open(pat_pdf, "wb") as f:
            pw.write(f)

        bg_xrefs, bg_info, _footer = worker.collect_soft_watermark_scan_assets(pat_pdf, "")
        self.assertIn(0, bg_xrefs)
        self.assertEqual(len(bg_xrefs[0]), 1)
        self.assertTrue(any(info["width"] == 600 and info["height"] == 600 for info in bg_info.values()))

        worker.remove_soft_watermark(pat_pdf, pat_out, "", {})
        d_pat = fitz.open(pat_out)
        try:
            c_pat = d_pat.xref_stream(d_pat[0].get_contents()[0]).decode("latin1", errors="ignore")
            self.assertNotIn("/PatWm scn", c_pat)
        finally:
            d_pat.close()

    def test_batch3_custom_keywords_and_linear_pair_map(self):
        import io
        from pypdf import PdfReader, PdfWriter
        from pypdf.generic import DecodedStreamObject, NameObject

        # 1. Verify linear O(N) bracket pair map on 1,200 nested & sequential blocks
        ops = []
        for _ in range(400):
            ops.append(([], b"q"))
        for _ in range(400):
            ops.append(([], b"Q"))
        for _ in range(200):
            ops.extend([([], b"BT"), ([], b"ET"), ([NameObject("/Artifact")], b"BMC"), ([], b"EMC")])
        pmap = worker.build_operator_pair_map(ops)
        self.assertEqual(pmap[0], 799)
        self.assertEqual(pmap[399], 400)
        self.assertEqual(pmap[800], 801)
        self.assertEqual(pmap[802], 803)

        # 2. Custom keywords across Chinese (china-s UTF-16-BE), shared BT..ET, OCR 3 Tr, and Stamp annotation
        pdf_path = os.path.join(self.dir_path, "batch3_keywords.pdf")
        out_path = os.path.join(self.dir_path, "batch3_keywords_clean.pdf")
        doc = fitz.open()
        try:
            p = doc.new_page(width=595, height=842)
            p.insert_text((60, 100), "正常合同正文内容", fontname="china-s", fontsize=14, color=(0, 0, 0))
            p.insert_text((180, 300), "内部资料", fontname="china-s", fontsize=26, color=(0.2, 0.2, 0.2))
            p.insert_text((60, 420), "SECRET_TAG", fontsize=12, render_mode=3)
            a_drop = p.add_stamp_annot(fitz.Rect(50, 500, 150, 540), stamp=0)
            a_drop.set_info({"title": "Note", "content": "SECRET_TAG"})
            a_keep = p.add_stamp_annot(fitz.Rect(200, 500, 320, 540), stamp=0)
            a_keep.set_info({"title": "Official Seal", "content": "Approved"})
            raw_bytes = doc.tobytes()
        finally:
            doc.close()

        # Also inject a mixed multi-line BT..ET containing both normal body line and SECRET_TAG
        reader = PdfReader(io.BytesIO(raw_bytes))
        writer = PdfWriter()
        writer.clone_document_from_reader(reader)
        pg = writer.pages[0]
        orig_data = pg.get_contents().get_data()
        mixed_bt = (
            b"\nq BT /helv 12 Tf 1 0 0 1 60 220 Tm "
            b"(Normal Paragraph Line) Tj 0 -30 Td (SECRET_TAG) Tj ET Q\n"
        )
        new_stream = DecodedStreamObject()
        new_stream.set_data(orig_data + mixed_bt)
        pg[NameObject("/Contents")] = writer._add_object(new_stream.flate_encode())
        with open(pdf_path, "wb") as f:
            writer.write(f)
        if hasattr(reader, "stream") and hasattr(reader.stream, "close"):
            reader.stream.close()

        opts = {"softWatermarkKeywords": ["内部资料", "SECRET_TAG"]}
        analysis = worker.analyze_soft_watermark_targets(pdf_path, "", 0, opts)
        t_tiled = next(t for t in analysis["targets"] if t["key"] == "removeTiledText")
        t_annots = next(t for t in analysis["targets"] if t["key"] == "removeWatermarkAnnots")
        self.assertTrue(any(i.get("id") == "keyword_text_blocks" for i in t_tiled.get("items", [])))
        self.assertEqual(t_annots["count"], 1)

        worker.remove_soft_watermark(pdf_path, out_path, "", opts)
        d_out = fitz.open(out_path)
        try:
            text_out = d_out[0].get_text()
            self.assertIn("正常合同正文内容", text_out)
            self.assertIn("Normal Paragraph Line", text_out)
            self.assertNotIn("内部资料", text_out)
            self.assertNotIn("SECRET_TAG", text_out)
            rem_annots = list(d_out[0].annots() or [])
            self.assertEqual(len(rem_annots), 1)
            self.assertEqual(rem_annots[0].info.get("title"), "Official Seal")
        finally:
            d_out.close()


class TestPasswordRecovery(unittest.TestCase):
    """找回 PDF 打开密码：复用 pypdf / cryptography，无新增第三方依赖。"""

    def setUp(self):
        self.temp_dir = tempfile.TemporaryDirectory()
        self.dir_path = self.temp_dir.name

    def tearDown(self):
        self.temp_dir.cleanup()

    def create_encrypted_pdf(self, name="encrypted.pdf", password="1234", algorithm="RC4-128", owner_password=None):
        from pypdf import PdfWriter

        pdf_path = os.path.join(self.dir_path, name)
        writer = PdfWriter()
        writer.add_blank_page(width=200, height=200)
        writer.encrypt(password, owner_password=owner_password, algorithm=algorithm)
        writer.write(pdf_path)
        return pdf_path

    def create_plain_pdf(self, name="plain.pdf"):
        pdf_path = os.path.join(self.dir_path, name)
        doc = fitz.open()
        doc.new_page(width=200, height=200)
        doc.save(pdf_path)
        doc.close()
        return pdf_path

    def test_describe_encryption(self):
        rc4 = self.create_encrypted_pdf("rc4.pdf")
        aes = self.create_encrypted_pdf("aes.pdf", algorithm="AES-256")
        plain = self.create_plain_pdf()
        self.assertTrue(worker.describe_pdf_encryption(rc4)["encrypted"])
        self.assertEqual(worker.describe_pdf_encryption(aes)["R"], 6)
        self.assertIn("AES-256", worker.describe_pdf_encryption(aes)["algorithm"])
        self.assertFalse(worker.describe_pdf_encryption(plain)["encrypted"])

    def test_builtin_dictionary_sizes(self):
        self.assertEqual(worker.builtin_dictionary_size("common-weak"), 111)
        self.assertEqual(worker.builtin_dictionary_size("digits6"), 1_000_000)
        self.assertEqual(worker.builtin_dictionary_size("birthday"), 44_560)
        self.assertEqual(worker.builtin_dictionary_size("none"), 0)
        self.assertEqual(worker.builtin_dictionary_size("not-exist"), 0)
        self.assertEqual(
            sum(1 for _ in worker.BUILTIN_DICTIONARY_SPECS["common-weak"]["generate"]()), 111
        )
        self.assertEqual(
            sum(1 for _ in worker.BUILTIN_DICTIONARY_SPECS["birthday"]["generate"]()), 44_560
        )
        digits = worker.BUILTIN_DICTIONARY_SPECS["digits6"]["generate"]()
        self.assertEqual(next(digits), "000000")
        self.assertEqual(list(itertools.islice(digits, 3)), ["000001", "000002", "000003"])

    def test_builtin_dictionary_candidate_order(self):
        dictionary = os.path.join(self.dir_path, "words.txt")
        with open(dictionary, "w", encoding="utf-8") as handle:
            handle.write("dictword\n")
        options = {
            "recoverManualCandidates": "manualword",
            "recoverBuiltinDictionary": "common-weak",
            "recoverDictionaryPath": dictionary,
            "recoverBruteEnabled": False,
        }
        candidates = list(worker.recovery_candidates(options))
        self.assertEqual(candidates[0], "manualword")
        self.assertEqual(candidates[1], "000000")
        self.assertEqual(candidates[-1], "dictword")
        self.assertEqual(len(candidates), 113)

    def test_builtin_dictionary_recovers_password(self):
        path = self.create_encrypted_pdf(password="123456", algorithm="AES-256")
        result = worker.recover_pdf_password(path, {
            "recoverBuiltinDictionary": "common-weak",
            "recoverWorkers": 1,
        })
        self.assertTrue(result["found"])
        self.assertEqual(result["password"], "123456")

    def test_estimate_includes_builtin_dictionary(self):
        self.assertEqual(
            worker.estimate_recovery_candidates({"recoverBuiltinDictionary": "digits6"}, 2_000_000),
            1_000_000,
        )
        self.assertEqual(
            worker.estimate_recovery_candidates(
                {"recoverBuiltinDictionary": "common-weak", "recoverManualCandidates": "x\ny"},
                2_000_000,
            ),
            113,
        )

    def test_unknown_builtin_dictionary_is_ignored(self):
        options = {"recoverBuiltinDictionary": "not-exist", "recoverBruteEnabled": False}
        self.assertEqual(list(worker.recovery_candidates(options)), [])
        self.assertEqual(worker.estimate_recovery_candidates(options, 100), 1)

    def test_run_dispatch_with_builtin_dictionary(self):
        path = self.create_encrypted_pdf(password="123456")
        result = worker.run({
            "mode": "recover-password",
            "file": path,
            "options": {"recoverBuiltinDictionary": "common-weak", "recoverWorkers": 1},
        })
        self.assertTrue(result["found"])
        self.assertEqual(result["password"], "123456")

    def test_default_workers_leave_one_core(self):
        cores = max(1, os.cpu_count() or 1)
        expected = max(1, cores - 1)
        self.assertEqual(worker.recommended_recovery_workers(), expected)
        self.assertGreaterEqual(expected, 1)
        self.assertLessEqual(expected, cores)
        if cores > 1:
            self.assertEqual(expected, cores - 1)

    def test_recovery_uses_recommended_workers_when_omitted(self):
        path = self.create_encrypted_pdf(password="ok")
        seen = []
        with mock.patch.object(worker.os, "cpu_count", return_value=1):
            result = worker.recover_pdf_password(
                path,
                {"recoverManualCandidates": "ok"},
                progress_callback=lambda payload: seen.append(payload),
            )
        self.assertTrue(result["found"])
        self.assertTrue(seen)
        self.assertEqual(seen[0]["recover"]["workers"], 1)

    def test_recovery_caps_workers_at_cpu_count(self):
        path = self.create_encrypted_pdf(password="ok")
        seen = []
        with mock.patch.object(worker.os, "cpu_count", return_value=1):
            worker.recover_pdf_password(
                path,
                {"recoverManualCandidates": "ok", "recoverWorkers": 999},
                progress_callback=lambda payload: seen.append(payload),
            )
        self.assertEqual(seen[0]["recover"]["workers"], 1)

    def test_manual_candidates_rc4(self):
        path = self.create_encrypted_pdf(password="abcd", owner_password="owner-secret")
        result = worker.recover_pdf_password(path, {
            "recoverManualCandidates": "guess\nabcd\nother",
            "recoverWorkers": 1,
        })
        self.assertTrue(result["ok"])
        self.assertTrue(result["found"])
        self.assertEqual(result["password"], "abcd")
        self.assertEqual(result["passwordType"], "user")
        self.assertEqual(result["tried"], 2)
        self.assertEqual(result["reason"], "found")

    def test_manual_candidates_aes256(self):
        path = self.create_encrypted_pdf(password="Zx9!", algorithm="AES-256")
        result = worker.recover_pdf_password(path, {
            "recoverManualCandidates": "Zx9!",
            "recoverWorkers": 1,
        })
        self.assertTrue(result["found"])
        self.assertEqual(result["password"], "Zx9!")
        self.assertEqual(result["encryption"]["R"], 6)

    def test_dictionary_with_unicode_password(self):
        dictionary = os.path.join(self.dir_path, "words.txt")
        with open(dictionary, "w", encoding="utf-8") as handle:
            handle.write("foo\n中文密码\nbar\n")
        path = self.create_encrypted_pdf(password="中文密码", algorithm="AES-256")
        result = worker.recover_pdf_password(path, {
            "recoverDictionaryPath": dictionary,
            "recoverWorkers": 1,
        })
        self.assertTrue(result["found"])
        self.assertEqual(result["password"], "中文密码")

    def test_candidate_order_and_dedup(self):
        dictionary = os.path.join(self.dir_path, "words.txt")
        with open(dictionary, "w", encoding="utf-8") as handle:
            handle.write("b\na\nb\n")
        candidates = list(worker.recovery_candidates({
            "recoverManualCandidates": "a\nc\n",
            "recoverDictionaryPath": dictionary,
            "recoverBruteEnabled": True,
            "recoverCharset": "custom",
            "recoverCustomCharset": "12",
            "recoverMinLength": 1,
            "recoverMaxLength": 1,
        }))
        self.assertEqual(candidates, ["a", "c", "b", "1", "2"])

    def test_brute_digits(self):
        path = self.create_encrypted_pdf(password="42")
        result = worker.recover_pdf_password(path, {
            "recoverBruteEnabled": True,
            "recoverCharset": "digits",
            "recoverMinLength": 1,
            "recoverMaxLength": 2,
            "recoverWorkers": 1,
        })
        self.assertTrue(result["found"])
        self.assertEqual(result["password"], "42")

    def test_brute_prefix_suffix(self):
        path = self.create_encrypted_pdf(password="ab42!")
        result = worker.recover_pdf_password(path, {
            "recoverBruteEnabled": True,
            "recoverCharset": "digits",
            "recoverMinLength": 2,
            "recoverMaxLength": 2,
            "recoverPrefix": "ab",
            "recoverSuffix": "!",
            "recoverWorkers": 1,
        })
        self.assertTrue(result["found"])
        self.assertEqual(result["password"], "ab42!")

    def test_brute_parallel(self):
        path = self.create_encrypted_pdf(password="88")
        result = worker.recover_pdf_password(path, {
            "recoverBruteEnabled": True,
            "recoverCharset": "digits",
            "recoverMinLength": 2,
            "recoverMaxLength": 2,
            "recoverWorkers": 2,
        })
        self.assertTrue(result["found"])
        self.assertEqual(result["password"], "88")

    def test_not_found(self):
        path = self.create_encrypted_pdf(password="secret")
        result = worker.recover_pdf_password(path, {
            "recoverManualCandidates": "nope\nwrong",
            "recoverWorkers": 1,
        })
        self.assertTrue(result["ok"])
        self.assertFalse(result["found"])
        self.assertEqual(result["password"], "")
        self.assertEqual(result["reason"], "exhausted")
        self.assertEqual(result["tried"], 2)

    def test_unencrypted_pdf(self):
        path = self.create_plain_pdf()
        result = worker.recover_pdf_password(path, {"recoverWorkers": 1})
        self.assertTrue(result["found"])
        self.assertEqual(result["reason"], "not-encrypted")
        self.assertEqual(result["password"], "")

    def test_max_candidates_limit(self):
        path = self.create_encrypted_pdf(password="99999999")
        result = worker.recover_pdf_password(path, {
            "recoverBruteEnabled": True,
            "recoverCharset": "digits",
            "recoverMinLength": 1,
            "recoverMaxLength": 8,
            "recoverMaxCandidates": 20,
            "recoverWorkers": 1,
        })
        self.assertFalse(result["found"])
        self.assertEqual(result["reason"], "limit")
        self.assertLessEqual(result["tried"], 20)

    def test_progress_callback(self):
        path = self.create_encrypted_pdf(password="7")
        events = []
        result = worker.recover_pdf_password(path, {
            "recoverBruteEnabled": True,
            "recoverCharset": "digits",
            "recoverMinLength": 1,
            "recoverMaxLength": 1,
            "recoverWorkers": 1,
        }, lambda payload: events.append(payload))
        self.assertTrue(result["found"])
        self.assertGreaterEqual(len(events), 2)
        self.assertEqual(events[0]["status"], "processing")
        self.assertIn("recover", events[0])
        self.assertEqual(events[0]["recover"]["total"], 10)
        self.assertGreater(events[-1]["recover"]["tried"], 0)

    def test_estimate_candidates(self):
        estimated = worker.estimate_recovery_candidates({
            "recoverManualCandidates": "a\nb",
            "recoverBruteEnabled": True,
            "recoverCharset": "digits",
            "recoverMinLength": 1,
            "recoverMaxLength": 2,
        }, 2_000_000)
        self.assertEqual(estimated, 112)

    def test_run_dispatch(self):
        path = self.create_encrypted_pdf(password="q1")
        result = worker.run({
            "mode": "recover-password",
            "file": path,
            "options": {"recoverManualCandidates": "q1", "recoverWorkers": 1},
        })
        self.assertEqual(result["password"], "q1")
        info = worker.run({"mode": "encryption-info", "file": path})
        self.assertTrue(info["ok"])
        self.assertTrue(info["encryption"]["encrypted"])


class TestWorkerAuthEnforcement(unittest.TestCase):
    def setUp(self):
        from cryptography.hazmat.primitives import serialization
        from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

        self.temp_dir = tempfile.TemporaryDirectory()
        self.dir_path = self.temp_dir.name
        self.auth_dir = os.path.join(self.dir_path, "auth-backup")
        self.out_dir = os.path.join(self.dir_path, "out")
        os.makedirs(self.auth_dir, exist_ok=True)
        os.makedirs(self.out_dir, exist_ok=True)

        self.priv_key = Ed25519PrivateKey.generate()
        self.pub_pem = self.priv_key.public_key().public_bytes(
            encoding=serialization.Encoding.PEM,
            format=serialization.PublicFormat.SubjectPublicKeyInfo,
        ).decode("utf-8")
        self.wrong_priv_key = Ed25519PrivateKey.generate()
        self.machine_code = "1111-2222-3333-4444-5555-6666-7777-8888"

    def tearDown(self):
        self.temp_dir.cleanup()

    def create_sample_pdf(self, name="auth_sample.pdf"):
        pdf_path = os.path.join(self.dir_path, name)
        doc = fitz.open()
        page = doc.new_page(width=595, height=842)
        page.insert_text((50, 100), "Auth Test PDF", fontsize=20, color=(0, 0, 0))
        doc.save(pdf_path)
        doc.close()
        return pdf_path

    def make_ipc(self, ts_ms=None, bad_sig=False):
        import hashlib
        import hmac as _hmac
        import time as _time

        ts = int(ts_ms if ts_ms is not None else _time.time() * 1000)
        nonce = "0123456789abcdef01234567"
        sig = _hmac.new(
            worker.WORKER_IPC_SECRET.encode("utf-8"),
            f"pdfgr-ipc-v1|{ts}|{nonce}".encode("utf-8"),
            hashlib.sha256,
        ).hexdigest()
        if bad_sig:
            sig = "0" * len(sig)
        return {"ts": ts, "nonce": nonce, "sig": sig}

    def sign_lease(self, overrides=None, priv_key=None):
        import time as _time

        now_ms = int(_time.time() * 1000)
        payload = {
            "v": 1,
            "product": "pdf-guard-remover",
            "userId": "usr_test",
            "email": "user@example.com",
            "sessionId": "sess_test",
            "deviceId": self.machine_code,
            "planType": "monthly",
            "activated": True,
            "permanent": False,
            "expiresAt": str(now_ms + 7 * 86400 * 1000),
            "maxOnlineDevices": 1,
            "issuedAt": str(now_ms - 1000),
            "graceUntil": str(now_ms + 24 * 3600 * 1000),
        }
        if overrides:
            payload.update(overrides)
        payload_bytes = json.dumps(payload, separators=(",", ":")).encode("utf-8")
        key = priv_key or self.priv_key
        sig_bytes = key.sign(payload_bytes)
        b64_payload = base64.urlsafe_b64encode(payload_bytes).rstrip(b"=").decode("ascii")
        b64_sig = base64.urlsafe_b64encode(sig_bytes).rstrip(b"=").decode("ascii")
        return f"LEASE1.{b64_payload}.{b64_sig}"

    def sign_pdfgr2(self, machine_code=None, priv_key=None):
        payload = {
            "v": 2,
            "product": "pdf-guard-remover",
            "license": "permanent",
            "machineCode": machine_code or self.machine_code,
            "grantId": "grant_worker_test",
        }
        payload_bytes = json.dumps(payload, separators=(",", ":")).encode("utf-8")
        key = priv_key or self.priv_key
        sig_bytes = key.sign(payload_bytes)
        b64_payload = base64.urlsafe_b64encode(payload_bytes).rstrip(b"=").decode("ascii")
        b64_sig = base64.urlsafe_b64encode(sig_bytes).rstrip(b"=").decode("ascii")
        return f"PDFGR2.{b64_payload}.{b64_sig}"

    def test_rejects_missing_or_invalid_ipc(self):
        pdf_path = self.create_sample_pdf()
        with self.assertRaises(RuntimeError) as ctx1:
            worker.run({"mode": "unlock", "files": [pdf_path], "outputDir": self.out_dir}, enforce_auth=True)
        self.assertIn("授权校验失败", str(ctx1.exception))

        with self.assertRaises(RuntimeError):
            worker.run({
                "mode": "unlock",
                "files": [pdf_path],
                "outputDir": self.out_dir,
                "_workerAuth": {
                    "ipc": self.make_ipc(bad_sig=True),
                    "proofType": "trial",
                    "machineCode": self.machine_code,
                },
            }, enforce_auth=True)

        import time as _time

        stale_ts = int(_time.time() * 1000) - 300_000
        with self.assertRaises(RuntimeError):
            worker.run({
                "mode": "unlock",
                "files": [pdf_path],
                "outputDir": self.out_dir,
                "_workerAuth": {
                    "ipc": self.make_ipc(ts_ms=stale_ts),
                    "proofType": "trial",
                    "machineCode": self.machine_code,
                },
            }, enforce_auth=True)

    def test_cloud_lease_verification_and_rejection_cases(self):
        import time as _time

        pdf_path = self.create_sample_pdf()
        now_ms = int(_time.time() * 1000)
        valid_lease = self.sign_lease()

        with mock.patch.object(worker, "WORKER_CLOUD_LEASE_PUBLIC_KEY_PEM", self.pub_pem), \
             mock.patch.object(worker, "_worker_backup_dirs", return_value=[self.auth_dir]), \
             mock.patch.object(worker, "_read_win_reg_str", return_value=None):
            res = worker.run({
                "mode": "unlock",
                "files": [pdf_path],
                "outputDir": self.out_dir,
                "_workerAuth": {
                    "ipc": self.make_ipc(ts_ms=now_ms),
                    "proofType": "cloud_lease",
                    "machineCode": self.machine_code,
                    "leaseToken": valid_lease,
                },
            }, enforce_auth=True)
            self.assertTrue(res.get("ok"))
            self.assertTrue(res["items"][0]["ok"])

            # Wrong signature
            bad_sig_lease = self.sign_lease(priv_key=self.wrong_priv_key)
            with self.assertRaises(RuntimeError):
                worker.run({
                    "mode": "unlock",
                    "files": [pdf_path],
                    "outputDir": self.out_dir,
                    "_workerAuth": {
                        "ipc": self.make_ipc(ts_ms=now_ms),
                        "proofType": "cloud_lease",
                        "machineCode": self.machine_code,
                        "leaseToken": bad_sig_lease,
                    },
                }, enforce_auth=True)

            # Tampered payload
            parts = valid_lease.split(".")
            tampered_b64 = base64.urlsafe_b64encode(b'{"v":1,"permanent":true}').rstrip(b"=").decode("ascii")
            with self.assertRaises(RuntimeError):
                worker.run({
                    "mode": "unlock",
                    "files": [pdf_path],
                    "outputDir": self.out_dir,
                    "_workerAuth": {
                        "ipc": self.make_ipc(ts_ms=now_ms),
                        "proofType": "cloud_lease",
                        "machineCode": self.machine_code,
                        "leaseToken": f"{parts[0]}.{tampered_b64}.{parts[2]}",
                    },
                }, enforce_auth=True)

            # Expired 24h grace
            expired_grace = self.sign_lease({
                "issuedAt": str(now_ms - 25 * 3600 * 1000),
                "graceUntil": str(now_ms - 1000),
            })
            with self.assertRaises(RuntimeError):
                worker.run({
                    "mode": "unlock",
                    "files": [pdf_path],
                    "outputDir": self.out_dir,
                    "_workerAuth": {
                        "ipc": self.make_ipc(ts_ms=now_ms),
                        "proofType": "cloud_lease",
                        "machineCode": self.machine_code,
                        "leaseToken": expired_grace,
                    },
                }, enforce_auth=True)

            # Expired plan inside grace
            expired_plan = self.sign_lease({
                "expiresAt": str(now_ms - 1000),
            })
            with self.assertRaises(RuntimeError):
                worker.run({
                    "mode": "unlock",
                    "files": [pdf_path],
                    "outputDir": self.out_dir,
                    "_workerAuth": {
                        "ipc": self.make_ipc(ts_ms=now_ms),
                        "proofType": "cloud_lease",
                        "machineCode": self.machine_code,
                        "leaseToken": expired_plan,
                    },
                }, enforce_auth=True)

            # Clock rollback beyond 5 min behind clock-guard watermark
            with open(os.path.join(self.auth_dir, "cloud-clock-guard.json"), "w", encoding="utf-8") as fh:
                json.dump({"maxObservedUtcMs": now_ms + 20 * 60 * 1000}, fh)
            with self.assertRaises(RuntimeError):
                worker.run({
                    "mode": "unlock",
                    "files": [pdf_path],
                    "outputDir": self.out_dir,
                    "_workerAuth": {
                        "ipc": self.make_ipc(ts_ms=now_ms),
                        "proofType": "cloud_lease",
                        "machineCode": self.machine_code,
                        "leaseToken": valid_lease,
                    },
                }, enforce_auth=True)

    def test_legacy_signed_vs_unsigned_plain1(self):
        pdf_path = self.create_sample_pdf()
        valid_pdfgr2 = self.sign_pdfgr2()
        plain1_payload = base64.urlsafe_b64encode(json.dumps({
            "v": 2,
            "product": "pdf-guard-remover",
            "license": "permanent",
            "machineCode": self.machine_code,
        }).encode("utf-8")).rstrip(b"=").decode("ascii")
        plain1_key = f"PLAIN1.{plain1_payload}"

        with mock.patch.object(worker, "WORKER_CLOUD_LEASE_PUBLIC_KEY_PEM", self.pub_pem):
            res = worker.run({
                "mode": "unlock",
                "files": [pdf_path],
                "outputDir": self.out_dir,
                "_workerAuth": {
                    "ipc": self.make_ipc(),
                    "proofType": "legacy_license",
                    "machineCode": self.machine_code,
                    "licenseKey": valid_pdfgr2,
                },
            }, enforce_auth=True)
            self.assertTrue(res.get("ok"))

            with self.assertRaises(RuntimeError):
                worker.run({
                    "mode": "unlock",
                    "files": [pdf_path],
                    "outputDir": self.out_dir,
                    "_workerAuth": {
                        "ipc": self.make_ipc(),
                        "proofType": "legacy_license",
                        "machineCode": self.machine_code,
                        "licenseKey": plain1_key,
                    },
                }, enforce_auth=True)

    def test_trial_quota_persisted_and_enforced_by_worker(self):
        pdf1 = self.create_sample_pdf("trial1.pdf")
        pdf2 = self.create_sample_pdf("trial2.pdf")

        with mock.patch.object(worker, "_worker_backup_dirs", return_value=[self.auth_dir]), \
             mock.patch.object(worker, "_read_win_reg_str", return_value=None), \
             mock.patch.object(worker, "_write_win_reg_str", return_value=True):
            # Batch of 2 files exceeds trial limit of 1
            with self.assertRaises(RuntimeError):
                worker.run({
                    "mode": "unlock",
                    "files": [pdf1, pdf2],
                    "outputDir": self.out_dir,
                    "_workerAuth": {
                        "ipc": self.make_ipc(),
                        "proofType": "trial",
                        "machineCode": self.machine_code,
                    },
                }, enforce_auth=True)

            # Single file succeeds once and writes trial file
            res1 = worker.run({
                "mode": "unlock",
                "files": [pdf1],
                "outputDir": self.out_dir,
                "_workerAuth": {
                    "ipc": self.make_ipc(),
                    "proofType": "trial",
                    "machineCode": self.machine_code,
                },
            }, enforce_auth=True)
            self.assertTrue(res1.get("ok"))
            self.assertTrue(os.path.isfile(os.path.join(self.auth_dir, "activation-trial-v2.json")))

            # Second trial export is blocked by worker directly
            with self.assertRaises(RuntimeError) as ctx2:
                worker.run({
                    "mode": "unlock",
                    "files": [pdf2],
                    "outputDir": self.out_dir,
                    "_workerAuth": {
                        "ipc": self.make_ipc(),
                        "proofType": "trial",
                        "machineCode": self.machine_code,
                    },
                }, enforce_auth=True)
            self.assertIn("试用导出额度已用完", str(ctx2.exception))

    def test_recover_password_time_limit_enforcement(self):
        pdf_path = self.create_sample_pdf("recover.pdf")
        captured = []

        def fake_recover(file_path, options, progress_callback=None):
            captured.append(dict(options))
            return {"ok": True, "found": False, "password": "", "tried": 0}

        with mock.patch.object(worker, "recover_pdf_password", side_effect=fake_recover), \
             mock.patch.object(worker, "WORKER_CLOUD_LEASE_PUBLIC_KEY_PEM", self.pub_pem), \
             mock.patch.object(worker, "_worker_backup_dirs", return_value=[self.auth_dir]), \
             mock.patch.object(worker, "_read_win_reg_str", return_value=None):
            # Unactivated caller trying to request 86400s gets clamped to 300s
            worker.run({
                "mode": "recover-password",
                "file": pdf_path,
                "options": {"recoverTimeLimitSeconds": 86400},
            }, enforce_auth=True)
            self.assertEqual(captured[-1]["recoverTimeLimitSeconds"], 300)

            # Activated caller with valid LEASE1 keeps 86400s
            worker.run({
                "mode": "recover-password",
                "file": pdf_path,
                "options": {"recoverTimeLimitSeconds": 86400},
                "_workerAuth": {
                    "ipc": self.make_ipc(),
                    "proofType": "cloud_lease",
                    "machineCode": self.machine_code,
                    "leaseToken": self.sign_lease(),
                },
            }, enforce_auth=True)
            self.assertEqual(captured[-1]["recoverTimeLimitSeconds"], 86400)

    def test_subprocess_enforced_auth_and_empty_smoke_test(self):
        pdf_path = self.create_sample_pdf("subproc.pdf")
        worker_script = str(Path(__file__).resolve().parent.parent / "scripts" / "pdf_worker.py")
        env = {**os.environ, "PDF_GUARD_WORKER_ENFORCE_AUTH": "1"}

        # Empty payload smoke check (matches CI echo '{}' | pdf-worker)
        smoke = subprocess.run(
            [sys.executable, worker_script],
            input="{}\n",
            capture_output=True,
            text=True,
            env=env,
            timeout=15,
        )
        self.assertEqual(smoke.returncode, 0)
        smoke_json = json.loads(smoke.stdout.strip())
        self.assertFalse(smoke_json.get("ok"))
        self.assertEqual(smoke_json.get("error"), "请选择至少一个 PDF 文件")

        # Direct export without _workerAuth must be rejected
        unauth = subprocess.run(
            [sys.executable, worker_script],
            input=json.dumps({"mode": "unlock", "files": [pdf_path], "outputDir": self.out_dir}) + "\n",
            capture_output=True,
            text=True,
            env=env,
            timeout=15,
        )
        self.assertEqual(unauth.returncode, 0)
        unauth_json = json.loads(unauth.stdout.strip())
        self.assertFalse(unauth_json.get("ok"))
        self.assertIn("授权校验失败", unauth_json.get("error", ""))


if __name__ == "__main__":
    unittest.main()

