// ============================================================
// app.js — PDF Dark Mode Reader (Orchestrator)
// Thin coordinator that wires together the modular subsystems:
//   DarkModeProcessor, RenderEngine, ThumbnailManager, UIController
// ============================================================

class PDFDarkMode {
  constructor() {
    // Core state
    this.originalPdfData = null;
    this.originalFileName = '';
    this.pdfDocument = null;
    this.currentTheme = 'claude';
    this.currentScale = 1.0;
    this.currentRotation = 0;
    this.docHash = null; // ponytail: hash of first 4KB, used as storage key
    this._saveTimer = null;
    this._fileInputBound = false;

    // Subsystems (initialized when a PDF is loaded)
    this.darkModeProcessor = new DarkModeProcessor();
    this.annotationManager = new AnnotationManager();
    this.annotationManager.onStateChange = () => this._debouncedSave();
    this.renderEngine = null;
    this.thumbnailManager = null;
    this.outlineManager = null;
    this.uiController = null;

    this.init();
  }

  // ---------------------------------------------------------------
  // Initialization
  // ---------------------------------------------------------------

  init() {
    // Configure PDF.js worker
    if (typeof pdfjsLib !== 'undefined') {
      try {
        if (typeof chrome !== 'undefined' && chrome.runtime && typeof chrome.runtime.getURL === 'function') {
          pdfjsLib.GlobalWorkerOptions.workerSrc = chrome.runtime.getURL('lib/pdf.worker.min.js');
        } else {
          pdfjsLib.GlobalWorkerOptions.workerSrc = 'lib/pdf.worker.min.js';
        }
      } catch (e) {
        pdfjsLib.GlobalWorkerOptions.workerSrc = 'lib/pdf.worker.min.js';
      }
    }

    // Check if we were passed a URL to convert directly
    const urlParams = new URLSearchParams(window.location.search);
    const pdfUrl = urlParams.get('url');
    const pdfTitle = urlParams.get('title');

    if (pdfUrl) {
      this.originalFileName = pdfTitle ? pdfTitle.replace(/\.pdf$/i, '') : 'Document';
      this.fetchAndRenderPDF(pdfUrl);
      return; // Skip file input setup until after fetch
    }

    this._setupFileInput();
  }

  _setupFileInput() {
    if (this._fileInputBound) return;
    this._fileInputBound = true;

    // File input
    const fileInput = document.getElementById('pdfFileInput');
    if (fileInput) {
      fileInput.addEventListener('change', (e) => this._handleFileSelect(e));
    }

    // Drop zone click
    const dropZone = document.getElementById('dropZone');
    if (dropZone) {
      dropZone.addEventListener('click', () => fileInput?.click());
    }

    // Global drag-and-drop so dropping anywhere on the window (even across screens or over an open PDF) works
    document.addEventListener('dragover', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (dropZone) dropZone.classList.add('drag-over');
    });

    document.addEventListener('dragleave', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.relatedTarget === null && dropZone) {
        dropZone.classList.remove('drag-over');
      }
    });

    document.addEventListener('drop', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (dropZone) dropZone.classList.remove('drag-over');
      if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length > 0) {
        this._handleFile(e.dataTransfer.files[0]);
      }
    });
  }

  // ---------------------------------------------------------------
  // File Handling
  // ---------------------------------------------------------------

  _handleFileSelect(event) {
    if (event.target.files.length > 0) {
      this._handleFile(event.target.files[0]);
    }
  }

  _handleFile(file) {
    const isPdf = file && (file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf'));
    if (!isPdf) {
      alert('Please select a valid PDF file.');
      return;
    }

    this.originalFileName = file.name.replace(/\.pdf$/i, '');
    const fileReader = new FileReader();

    fileReader.onload = async () => {
      const fileData = new Uint8Array(fileReader.result);
      this.originalPdfData = fileData;
      this._showPreview();
      await this._loadPDF(fileData);
    };

    fileReader.readAsArrayBuffer(file);
  }

  async fetchAndRenderPDF(url) {
    this._showPreview();
    const progressText = document.getElementById('progressText');
    if (progressText) progressText.textContent = 'Downloading PDF...';

    try {
      let response;
      try {
        response = await fetch(url, { credentials: 'include' });
      } catch (includeErr) {
        response = await fetch(url, { credentials: 'omit' });
      }
      if (!response.ok) throw new Error(`HTTP ${response.status}`);

      const arrayBuffer = await response.arrayBuffer();
      const fileData = new Uint8Array(arrayBuffer);

      // Verify %PDF- magic header before passing to PDF.js
      const isPdfBytes =
        fileData.length >= 5 &&
        fileData[0] === 0x25 &&
        fileData[1] === 0x50 &&
        fileData[2] === 0x44 &&
        fileData[3] === 0x46;

      if (!isPdfBytes) {
        throw new Error('NOT_A_PDF');
      }

      this.originalPdfData = fileData;
      if (progressText) progressText.textContent = '';
      await this._loadPDF(fileData);
    } catch (err) {
      console.error('Fetch error:', err);
      if (progressText) progressText.textContent = '';

      if (url.startsWith('file://')) {
        alert('Browser security blocks extensions from reading local file:// URLs directly. Drag and drop the PDF anywhere onto this window or click Browse to open it.');
      } else if (err.message === 'NOT_A_PDF') {
        alert('This URL did not return a PDF file (it may require login or redirect). Please save the PDF and drop it onto this window.');
      } else {
        alert('Could not download this PDF automatically (it might be blocked or require login). Please save the PDF and drop it onto this window.');
      }
      this._goBack();
    }
  }

  // ---------------------------------------------------------------
  // PDF Loading & Subsystem Setup
  // ---------------------------------------------------------------

  async _loadPDF(pdfData) {
    const progressText = document.getElementById('progressText');

    try {
      // Destroy previous subsystems if any
      this._destroySubsystems();

      if (progressText) progressText.textContent = 'Loading PDF...';

      // Hash document for storage key
      this.docHash = await StorageManager.hash(pdfData);

      // Restore saved state if available
      const saved = await StorageManager.load(this.docHash);
      if (saved) {
        this.currentTheme = saved.theme || this.currentTheme;
        this.currentScale = saved.zoom || this.currentScale;
        this.currentRotation = saved.rotation || this.currentRotation;
        if (saved.annotations) {
          this.annotationManager.loadAnnotations(saved.annotations);
        }
      }

      // Load PDF document
      this.pdfDocument = await pdfjsLib.getDocument({ data: pdfData }).promise;

      if (progressText) progressText.textContent = '';

      // Set up file input for future uploads (in case we came from URL)
      this._setupFileInput();

      // Initialize subsystems
      await this._initSubsystems();

      // Restore saved page position after subsystems are ready
      if (saved && saved.page > 0) {
        this.renderEngine.jumpToPage(saved.page);
      }

      // Restore theme selector UI
      const themeSelector = document.getElementById('themeSelector');
      if (themeSelector) themeSelector.value = this.currentTheme;

    } catch (error) {
      console.error('PDF loading error:', error);
      if (progressText) progressText.textContent = '';
      alert('Error processing PDF. Please try another file.');
      this._goBack();
    }
  }

  async _initSubsystems() {
    const mainPreview = document.getElementById('mainPreview');
    const thumbnailContainer = document.getElementById('thumbnailContainer');
    const sidebarPanel = document.getElementById('sidebarPanel') || document.getElementById('thumbnailSidebar');

    if (!mainPreview || !thumbnailContainer) {
      console.error('Required DOM elements not found');
      return;
    }

    // 1. Initialize Render Engine
    this.renderEngine = new RenderEngine({
      pdfDocument: this.pdfDocument,
      container: mainPreview,
      darkModeProcessor: this.darkModeProcessor,
      annotationManager: this.annotationManager,
      theme: this.currentTheme,
      scale: this.currentScale,
      rotation: this.currentRotation
    });

    await this.renderEngine.init();

    // 2. Initialize Thumbnail Manager (lazy — initializes on first sidebar open)
    this.thumbnailManager = new ThumbnailManager({
      container: thumbnailContainer,
      sidebarElement: sidebarPanel,
      pdfDocument: this.pdfDocument,
      darkModeProcessor: this.darkModeProcessor,
      theme: this.currentTheme,
      onThumbnailClick: (pageIndex) => {
        this.renderEngine.jumpToPage(pageIndex);
      }
    });

    // 3. Initialize Outline Manager (if PDF has bookmarks)
    const outlineContainer = document.getElementById('outlineContainer');
    const toggleOutlineBtn = document.getElementById('toggleOutlineBtn');
    if (outlineContainer) {
      try {
        const outline = await this.pdfDocument.getOutline();
        if (outline && outline.length > 0) {
          this.outlineManager = new OutlineManager(
            outlineContainer,
            (pageIndex) => this.renderEngine.jumpToPage(pageIndex)
          );
          const hasOutline = await this.outlineManager.init(outline, this.pdfDocument);
          if (hasOutline && toggleOutlineBtn) {
            toggleOutlineBtn.disabled = false;
            toggleOutlineBtn.title = 'Document Outline (Ctrl+Shift+O)';
          }
        } else {
          if (toggleOutlineBtn) {
            toggleOutlineBtn.disabled = true;
            toggleOutlineBtn.title = 'No outline available';
          }
        }
      } catch (err) {
        console.warn('Could not load PDF outline:', err);
        if (toggleOutlineBtn) {
          toggleOutlineBtn.disabled = true;
          toggleOutlineBtn.title = 'No outline available';
        }
      }
    }

    // 4. Initialize UI Controller
    this.uiController = new UIController({
      renderEngine: this.renderEngine,
      thumbnailManager: this.thumbnailManager,
      outlineManager: this.outlineManager,
      darkModeProcessor: this.darkModeProcessor,
      annotationManager: this.annotationManager,
      onThemeChange: (themeName) => this._handleThemeChange(themeName),
      onBackClick: () => this._goBack(),
      onScrollSettle: () => this._debouncedSave()
    });

    this.uiController.init();

    // Load persisted bookmarks
    this.uiController.loadBookmarks();

    // Update initial UI state
    const fileNameDisplay = document.getElementById('fileNameDisplay');
    const displayName = (this.originalFileName || 'Document') + '.pdf';
    if (fileNameDisplay) {
      fileNameDisplay.textContent = displayName;
    }
    document.title = displayName;

    const zoomText = document.getElementById('zoomLevelText');
    if (zoomText) {
      zoomText.textContent = `${Math.round(this.currentScale * 100)}%`;
    }

    const pageCountText = document.getElementById('pageCountText');
    if (pageCountText) {
      pageCountText.textContent = `/ ${this.renderEngine.getTotalPages()}`;
    }
  }

  // ---------------------------------------------------------------
  // Theme Management
  // ---------------------------------------------------------------

  _handleThemeChange(themeName) {
    this.currentTheme = themeName;

    // Update all subsystems (CSS-based, no re-render needed!)
    if (this.renderEngine) {
      this.renderEngine.setTheme(themeName);
    }
    if (this.thumbnailManager) {
      this.thumbnailManager.setTheme(themeName);
    }
    this._debouncedSave();
  }

  // ponytail: one debounced save covers scroll, theme, zoom, and annotations
  _debouncedSave() {
    if (this._saveTimer) clearTimeout(this._saveTimer);
    this._saveTimer = setTimeout(async () => {
      this._saveTimer = null;
      if (!this.docHash || !this.renderEngine) return;
      const existing = await StorageManager.load(this.docHash);
      StorageManager.save(this.docHash, {
        page: this.renderEngine.getCurrentPage(),
        theme: this.currentTheme,
        zoom: this.renderEngine.getScale(),
        rotation: this.renderEngine.getRotation ? this.renderEngine.getRotation() : 0,
        bookmarks: existing?.bookmarks || [],
        annotations: this.annotationManager ? this.annotationManager.serialize() : {}
      });
    }, 1000);
  }

  // ---------------------------------------------------------------
  // UI State Management
  // ---------------------------------------------------------------

  _showPreview() {
    const uploadSection = document.getElementById('uploadSection');
    const previewSection = document.getElementById('previewSection');
    const fileNameDisplay = document.getElementById('fileNameDisplay');

    uploadSection?.classList.add('hidden');
    previewSection?.classList.remove('hidden');

    const displayName = (this.originalFileName || 'Document') + '.pdf';
    if (fileNameDisplay) {
      fileNameDisplay.textContent = displayName;
    }
    document.title = displayName;
  }

  _goBack() {
    document.title = 'PDF Dark Mode Reader';
    // Destroy all subsystems
    this._destroySubsystems();

    // Reset state
    this.originalPdfData = null;
    this.originalFileName = '';
    this.pdfDocument = null;

    // Clear containers
    const tc = document.getElementById('thumbnailContainer');
    const mp = document.getElementById('mainPreview');
    const oc = document.getElementById('outlineContainer');
    if (tc) tc.innerHTML = '';
    if (mp) {
      mp.innerHTML = '';
    }
    if (oc) {
      oc.innerHTML = '';
      oc.style.display = 'none';
    }
    const bc = document.getElementById('bookmarksContainer');
    if (bc) {
      bc.innerHTML = '<div class="bookmarks-empty" id="bookmarksEmpty"><p>No bookmarks yet</p><p class="drop-hint">Press Ctrl+D to bookmark the current page</p></div><div class="bookmarks-list" id="bookmarksList"></div>';
      bc.style.display = 'none';
    }

    // Reset sidebar state (restore thumbnails view, disable outline)
    const toggleOutlineBtn = document.getElementById('toggleOutlineBtn');
    const toggleThumbnailsBtn = document.getElementById('toggleThumbnailsBtn');
    if (toggleOutlineBtn) {
      toggleOutlineBtn.disabled = true;
      toggleOutlineBtn.title = 'Document Outline';
      toggleOutlineBtn.classList.remove('active');
    }
    if (toggleThumbnailsBtn) {
      toggleThumbnailsBtn.classList.add('active');
    }
    if (tc) tc.style.display = '';

    // Reset file input
    const fileInput = document.getElementById('pdfFileInput');
    if (fileInput) fileInput.value = '';

    // Clear progress
    const progressText = document.getElementById('progressText');
    if (progressText) progressText.textContent = '';

    // If there's a URL parameter, strip it to prevent reload loop
    if (window.location.search) {
      window.history.replaceState({}, document.title, window.location.pathname);
    }

    // Show upload section
    const uploadSection = document.getElementById('uploadSection');
    const previewSection = document.getElementById('previewSection');
    uploadSection?.classList.remove('hidden');
    previewSection?.classList.add('hidden');
  }

  _destroySubsystems() {
    if (this.uiController) {
      this.uiController.destroy();
      this.uiController = null;
    }
    if (this.outlineManager) {
      this.outlineManager.destroy();
      this.outlineManager = null;
    }
    if (this.thumbnailManager) {
      this.thumbnailManager.destroy();
      this.thumbnailManager = null;
    }
    if (this.renderEngine) {
      this.renderEngine.destroy();
      this.renderEngine = null;
    }
  }
}

// ---------------------------------------------------------------
// Bootstrap
// ---------------------------------------------------------------
document.addEventListener('DOMContentLoaded', () => {
  window.pdfDarkMode = new PDFDarkMode();
});
