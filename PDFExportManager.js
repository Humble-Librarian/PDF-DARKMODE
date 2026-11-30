// ============================================================
// PDFExportManager.js — Dark Mode & Annotated PDF Exporter
// Renders each page with the active dark mode theme and vector
// annotations, then packages them into a standard PDF 1.4 file.
// ============================================================

class PDFExportManager {
  static exportViaPrint() {
    window.print();
  }

  /**
   * Export the full PDF with active dark mode theme and annotations.
   * @param {Object} opts
   * @param {Object} opts.pdfDocument - PDF.js document instance
   * @param {DarkModeProcessor} opts.darkModeProcessor
   * @param {AnnotationManager|null} opts.annotationManager
   * @param {string} opts.themeName
   * @param {number} [opts.rotation=0]
   * @param {string} [opts.fileName='Document']
   * @param {Function} [opts.onProgress]
   */
  static async exportDarkPDF({
    pdfDocument,
    darkModeProcessor,
    annotationManager,
    themeName = 'claude',
    rotation = 0,
    fileName = 'Document',
    onProgress
  }) {
    if (!pdfDocument) return;

    const totalPages = pdfDocument.numPages;
    const exportScale = 1.5;
    const theme = (darkModeProcessor && darkModeProcessor.themes[themeName]) || {
      cssFilter: 'invert(0.92) hue-rotate(180deg) sepia(0.08)',
      cssBg: '#2a2522'
    };

    const pageEntries = [];

    for (let i = 0; i < totalPages; i++) {
      if (typeof onProgress === 'function') {
        onProgress(i + 1, totalPages);
      }

      const page = await pdfDocument.getPage(i + 1);
      const baseVp = page.getViewport({ scale: 1, rotation });
      const viewport = page.getViewport({ scale: exportScale, rotation });

      const widthPx = Math.max(1, Math.floor(viewport.width));
      const heightPx = Math.max(1, Math.floor(viewport.height));

      const srcCanvas = document.createElement('canvas');
      srcCanvas.width = widthPx;
      srcCanvas.height = heightPx;
      const srcCtx = srcCanvas.getContext('2d');

      await page.render({ canvasContext: srcCtx, viewport }).promise;

      const outCanvas = document.createElement('canvas');
      outCanvas.width = widthPx;
      outCanvas.height = heightPx;
      const outCtx = outCanvas.getContext('2d');

      // 1. Dark mode background + CSS filter
      outCtx.fillStyle = theme.cssBg;
      outCtx.fillRect(0, 0, widthPx, heightPx);

      outCtx.save();
      outCtx.filter = theme.cssFilter;
      outCtx.drawImage(srcCanvas, 0, 0);
      outCtx.restore();

      // 2. Composite annotations in unscaled PDF point space
      if (annotationManager) {
        const pageMap = annotationManager.getAnnotationsForPage(i);
        if (pageMap && pageMap.size > 0) {
          PDFExportManager._drawAnnotations(outCtx, pageMap, exportScale);
        }
      }

      const jpegBytes = await new Promise((resolve, reject) => {
        outCanvas.toBlob(
          async (blob) => {
            if (!blob) return reject(new Error('Canvas JPEG export failed'));
            resolve(new Uint8Array(await blob.arrayBuffer()));
          },
          'image/jpeg',
          0.9
        );
      });

      pageEntries.push({
        jpegBytes,
        widthPx,
        heightPx,
        widthPt: baseVp.width,
        heightPt: baseVp.height
      });

      // Reclaim canvas & PDF.js page memory immediately
      srcCanvas.width = 0;
      srcCanvas.height = 0;
      outCanvas.width = 0;
      outCanvas.height = 0;
      if (typeof page.cleanup === 'function') {
        page.cleanup();
      }

      // Yield to UI thread so progress text updates smoothly
      await new Promise((r) => setTimeout(r, 0));
    }

    const pdfBytes = PDFExportManager._buildPdfFromJpegs(pageEntries);
    const blob = new Blob([pdfBytes], { type: 'application/pdf' });
    const url = URL.createObjectURL(blob);

    const a = document.createElement('a');
    a.href = url;
    a.download = `${fileName}-dark.pdf`;
    document.body.appendChild(a);
    a.click();
    a.remove();

    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }

  static _drawAnnotations(ctx, pageMap, scale) {
    ctx.save();
    ctx.scale(scale, scale);

    for (const annot of pageMap.values()) {
      if (!annot || !annot.type) continue;

      if (annot.type === 'rect_highlight') {
        ctx.save();
        ctx.globalAlpha = annot.opacity !== undefined ? annot.opacity : 0.4;
        ctx.fillStyle = annot.color || '#fffa65';
        PDFExportManager._fillRoundRect(ctx, annot.x, annot.y, annot.width || 120, annot.height || 24, 3);
        ctx.restore();
      } else if (annot.type === 'ink' && annot.d) {
        ctx.save();
        ctx.globalAlpha = annot.opacity !== undefined ? annot.opacity : 1.0;
        ctx.strokeStyle = annot.color || '#ff4757';
        ctx.lineWidth = annot.strokeWidth || 3;
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.stroke(new Path2D(annot.d));
        ctx.restore();
      } else if (annot.type === 'text' && annot.text) {
        ctx.save();
        const fontSize = annot.fontSize || 16;
        ctx.font = `500 ${fontSize}px sans-serif`;
        const approxWidth = Math.max(60, annot.text.length * 9);
        ctx.fillStyle = 'rgba(0, 0, 0, 0.7)';
        PDFExportManager._fillRoundRect(ctx, annot.x - 4, annot.y - 18, approxWidth, 24, 4);
        ctx.fillStyle = annot.color || '#ff4757';
        ctx.fillText(annot.text, annot.x, annot.y);
        ctx.restore();
      }
    }

    ctx.restore();
  }

  static _fillRoundRect(ctx, x, y, w, h, r) {
    ctx.beginPath();
    if (typeof ctx.roundRect === 'function') {
      ctx.roundRect(x, y, w, h, r);
    } else {
      ctx.rect(x, y, w, h);
    }
    ctx.fill();
  }

  // ponytail: minimal dependency-free PDF 1.4 writer for JPEG-backed pages
  static _buildPdfFromJpegs(pages) {
    const encoder = new TextEncoder();
    const chunks = [];
    const offsets = [0]; // object 0 is free
    let byteLength = 0;

    const pushBytes = (bytes) => {
      chunks.push(bytes);
      byteLength += bytes.length;
    };
    const pushStr = (str) => pushBytes(encoder.encode(str));

    pushStr('%PDF-1.4\n%\xFF\xFF\xFF\xFF\n');

    const pageObjNums = [];
    let nextObjNum = 3;
    const bodyObjects = [];

    for (const p of pages) {
      const imgObj = nextObjNum++;
      const contentObj = nextObjNum++;
      const pageObj = nextObjNum++;
      pageObjNums.push(pageObj);

      const contentStr = `q ${p.widthPt.toFixed(2)} 0 0 ${p.heightPt.toFixed(2)} 0 0 cm /Im1 Do Q\n`;
      const contentBytes = encoder.encode(contentStr);

      bodyObjects.push({
        num: imgObj,
        header: `${imgObj} 0 obj\n<< /Type /XObject /Subtype /Image /Width ${p.widthPx} /Height ${p.heightPx} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${p.jpegBytes.length} >>\nstream\n`,
        stream: p.jpegBytes,
        footer: '\nendstream\nendobj\n'
      });

      bodyObjects.push({
        num: contentObj,
        header: `${contentObj} 0 obj\n<< /Length ${contentBytes.length} >>\nstream\n`,
        stream: contentBytes,
        footer: '\nendstream\nendobj\n'
      });

      bodyObjects.push({
        num: pageObj,
        text: `${pageObj} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${p.widthPt.toFixed(2)} ${p.heightPt.toFixed(2)}] /Resources << /XObject << /Im1 ${imgObj} 0 R >> >> /Contents ${contentObj} 0 R >>\nendobj\n`
      });
    }

    const totalObjects = nextObjNum - 1;
    offsets[1] = byteLength;
    pushStr('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');

    offsets[2] = byteLength;
    const kidsRef = pageObjNums.map((n) => `${n} 0 R`).join(' ');
    pushStr(`2 0 obj\n<< /Type /Pages /Kids [ ${kidsRef} ] /Count ${pageObjNums.length} >>\nendobj\n`);

    for (const obj of bodyObjects) {
      offsets[obj.num] = byteLength;
      if (obj.text) {
        pushStr(obj.text);
      } else {
        pushStr(obj.header);
        pushBytes(obj.stream);
        pushStr(obj.footer);
      }
    }

    const xrefOffset = byteLength;
    pushStr(`xref\n0 ${totalObjects + 1}\n`);
    pushStr('0000000000 65535 f \n');
    for (let i = 1; i <= totalObjects; i++) {
      pushStr(String(offsets[i]).padStart(10, '0') + ' 00000 n \n');
    }

    pushStr(`trailer\n<< /Size ${totalObjects + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`);

    const out = new Uint8Array(byteLength);
    let pos = 0;
    for (const c of chunks) {
      out.set(c, pos);
      pos += c.length;
    }
    return out;
  }
}
