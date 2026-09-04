import base64
import json
import multiprocessing
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

# Add project root to sys.path
sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

multiprocessing.freeze_support()

import fitz
import numpy as np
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


if __name__ == "__main__":
    unittest.main()

