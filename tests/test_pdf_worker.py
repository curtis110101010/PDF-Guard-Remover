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


if __name__ == "__main__":
    unittest.main()
