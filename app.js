(() => {
  "use strict";

  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
  const STORAGE_KEY = "maxem-state-v1";
  const DEFAULT_STATE = {
    theme: "system", archive: [], minutes: 0, points: 0, sessions: 0,
    adminHash: "", settings: { mode: "local", workerUrl: "/api/lesson", geminiKey: "" }
  };
  let state = loadState();
  let uploadedFiles = [];
  let currentLessons = [];
  let currentLessonIndex = 0;
  let currentTab = "summary";
  let quizState = null;
  let ocrWorker = null;
  let cancelOCR = false;
  let timerInterval = null;
  let timerStartedAt = 0;
  let timerElapsed = 0;

  function loadState() {
    try {
      const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || "null");
      return saved ? { ...structuredClone(DEFAULT_STATE), ...saved, settings: { ...DEFAULT_STATE.settings, ...(saved.settings || {}) } } : structuredClone(DEFAULT_STATE);
    } catch (error) { console.warn("Maxem state could not be read", error); return structuredClone(DEFAULT_STATE); }
  }
  function saveState() {
    try {
      // API keys are deliberately excluded from exported backups, but remain local when user opts in.
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch (error) { toast("تعذر حفظ البيانات محليًا. قد تكون مساحة التخزين ممتلئة."); }
  }
  function escapeHTML(value) {
    return String(value ?? "").replace(/[&<>"']/g, char => ({ "&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;", "'":"&#39;" }[char]));
  }
  function toast(message) {
    const node = document.createElement("div");
    node.className = "toast"; node.textContent = message;
    $("#toastRegion").append(node);
    window.setTimeout(() => node.remove(), 3400);
  }
  function showNotice(id, message, error = false) {
    const node = $(id); node.textContent = message; node.classList.remove("hidden", "error");
    if (error) node.classList.add("error");
  }
  function hideNotice(id) { $(id).classList.add("hidden"); }
  function applyTheme() {
    document.documentElement.dataset.theme = state.theme === "system" ? (matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark") : state.theme;
  }
  function navigate(page) {
    $$(".page").forEach(el => el.classList.toggle("active", el.id === `page-${page}`));
    $$(".dock-item").forEach((el, index) => el.classList.toggle("active", el.dataset.page === page));
    const index = ["home", "studio", "archive", "progress"].indexOf(page);
    $("#dockIndicator").style.transform = `translateX(${-index * 100}%)`;
    if (page === "archive") renderArchive();
    if (page === "progress") renderProgress();
    window.scrollTo({ top: 0, behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
  }
  function bindNavigation() {
    $$("[data-nav]").forEach(btn => btn.addEventListener("click", () => navigate(btn.dataset.nav)));
    $$(".dock-item").forEach(btn => btn.addEventListener("click", () => navigate(btn.dataset.page)));
    $("#themeToggle").addEventListener("click", () => {
      state.theme = state.theme === "dark" ? "light" : state.theme === "light" ? "system" : "dark";
      applyTheme(); saveState(); toast(`المظهر: ${state.theme === "system" ? "تلقائي" : state.theme === "dark" ? "داكن" : "فاتح"}`);
    });
    matchMedia("(prefers-color-scheme: light)").addEventListener?.("change", () => { if (state.theme === "system") applyTheme(); });
  }

  function switchSource(source) {
    $$(".source-tab").forEach(tab => tab.classList.toggle("active", tab.dataset.source === source));
    $$(".source-pane").forEach(pane => pane.classList.toggle("active", pane.id === `source-${source}`));
  }
  function bindInput() {
    $$(".source-tab").forEach(tab => tab.addEventListener("click", () => switchSource(tab.dataset.source)));
    $("#sourceText").addEventListener("input", () => $("#charCount").textContent = `${$("#sourceText").value.length.toLocaleString("ar-EG")} حرف`);
    $("#insertBreak").addEventListener("click", () => {
      const area = $("#sourceText"), start = area.selectionStart, end = area.selectionEnd;
      area.setRangeText("\n\n--- درس جديد ---\n\n", start, end, "end"); area.dispatchEvent(new Event("input"));
    });
    $("#fileInput").addEventListener("change", event => addFiles(event.target.files));
    const zone = $("#dropzone");
    ["dragenter","dragover"].forEach(type => zone.addEventListener(type, event => { event.preventDefault(); zone.classList.add("dragover"); }));
    ["dragleave","drop"].forEach(type => zone.addEventListener(type, event => { event.preventDefault(); zone.classList.remove("dragover"); }));
    zone.addEventListener("drop", event => addFiles(event.dataTransfer.files));
    $("#extractFiles").addEventListener("click", extractUploadedFiles);
    $("#cancelOcr").addEventListener("click", () => { cancelOCR = true; toast("سيتم إيقاف OCR بعد الصفحة الحالية..."); });
    $("#fetchUrl").addEventListener("click", fetchSourceUrl);
    $("#analyzeBtn").addEventListener("click", analyzeCurrentText);
    $("#reanalyzeBtn").addEventListener("click", analyzeCurrentText);
    $("#lessonTitle").value = "";
  }
  function addFiles(fileList) {
    const accepted = [...fileList].filter(file => file.type === "application/pdf" || file.type.startsWith("image/"));
    uploadedFiles.push(...accepted);
    renderFileList();
    if (accepted.length !== fileList.length) toast("تم تجاهل الملفات غير المدعومة. ارفع PDF أو صورًا.");
  }
  function renderFileList() {
    $("#fileList").replaceChildren();
    uploadedFiles.forEach((file, index) => {
      const row = document.createElement("div"); row.className = "file-item";
      const name = document.createElement("span"); name.textContent = `${file.name} · ${(file.size / 1024 / 1024).toFixed(1)} MB`;
      const remove = document.createElement("button"); remove.type = "button"; remove.textContent = "إزالة"; remove.addEventListener("click", () => { uploadedFiles.splice(index,1); renderFileList(); });
      row.append(name, remove); $("#fileList").append(row);
    });
  }
  function normalizeDriveUrl(raw) {
    try {
      const url = new URL(raw);
      if (!/drive\.google\.com$/.test(url.hostname)) return url.href;
      const match = url.pathname.match(/\/file\/d\/([^/]+)/) || url.search.match(/[?&]id=([^&]+)/);
      const id = match?.[1];
      return id ? `https://drive.google.com/uc?export=download&id=${encodeURIComponent(id)}` : url.href;
    } catch { return raw; }
  }
  async function fetchSourceUrl() {
    const raw = $("#sourceUrl").value.trim();
    if (!raw) return showNotice("#inputNotice", "أدخل رابطًا أولًا.", true);
    const url = normalizeDriveUrl(raw);
    showNotice("#inputNotice", "جارٍ محاولة جلب الملف...");
    try {
      const response = await fetch(url);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const blob = await response.blob();
      if (blob.type && !blob.type.includes("pdf") && !blob.type.startsWith("image/")) throw new Error("الرابط لم يُرجع ملف PDF أو صورة.");
      const file = new File([blob], "maxem-source.pdf", { type: blob.type || "application/pdf" });
      addFiles([file]); switchSource("file");
      showNotice("#inputNotice", "تم جلب الملف. اضغط «استخراج النص من الملفات» للمتابعة.");
    } catch (error) {
      showNotice("#inputNotice", "تعذر جلب الرابط مباشرة بسبب CORS أو صلاحيات Google Drive أو أن الرابط لا يشير إلى ملف مباشر. نزّل الملف وارفعه من جهازك. (" + error.message + ")", true);
    }
  }
  async function extractUploadedFiles() {
    if (!uploadedFiles.length) return showNotice("#inputNotice", "اختر ملف PDF أو صورة أولًا.", true);
    const output = [];
    cancelOCR = false;
    const progressWrap = $("#ocrProgressWrap"); progressWrap.classList.remove("hidden");
    $("#extractFiles").disabled = true;
    try {
      for (const file of uploadedFiles) {
        if (cancelOCR) break;
        if (file.type === "application/pdf") {
          const text = await extractPdf(file);
          if (text.trim().length > 80) output.push(text);
          else output.push(await ocrPdf(file));
        } else {
          output.push(await ocrImage(file));
        }
      }
      if (output.length) {
        $("#sourceText").value = [$("#sourceText").value.trim(), ...output].filter(Boolean).join("\n\n");
        $("#sourceText").dispatchEvent(new Event("input"));
        switchSource("text");
        showNotice("#inputNotice", cancelOCR ? "تم إيقاف المعالجة. أُضيف النص الذي اكتمل استخراجه." : "اكتمل استخراج النص. راجعه وعدّل الأخطاء قبل التحليل.");
      }
    } catch (error) {
      console.error(error); showNotice("#inputNotice", `حدث خطأ أثناء الاستخراج: ${error.message}`, true);
    } finally {
      $("#extractFiles").disabled = false;
      $("#ocrStatus").textContent = cancelOCR ? "تم الإيقاف" : "انتهى الاستخراج";
      if (ocrWorker) { try { await ocrWorker.terminate(); } catch {} ocrWorker = null; }
    }
  }
  async function extractPdf(file) {
    if (!window.pdfjsLib) throw new Error("تعذر تحميل PDF.js. تحقق من اتصال الإنترنت ثم أعد المحاولة.");
    pdfjsLib.GlobalWorkerOptions.workerSrc = "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js";
    const pdf = await pdfjsLib.getDocument({ data: await file.arrayBuffer() }).promise;
    const from = Math.max(1, Number($("#fromPage").value) || 1);
    const to = Math.min(pdf.numPages, Math.max(from, Number($("#toPage").value) || pdf.numPages));
    let result = "";
    for (let pageNo = from; pageNo <= to; pageNo++) {
      if (cancelOCR) break;
      updateProgress(pageNo - from + 1, to - from + 1, `استخراج نص PDF: صفحة ${pageNo} من ${to}`);
      const page = await pdf.getPage(pageNo);
      const content = await page.getTextContent();
      result += content.items.map(item => item.str).join(" ") + "\n\n";
    }
    return result;
  }
  async function getOCRWorker() {
    if (ocrWorker) return ocrWorker;
    if (!window.Tesseract) throw new Error("تعذر تحميل Tesseract.js. تحقق من اتصال الإنترنت.");
    ocrWorker = await Tesseract.createWorker("ara+eng", 1, {
      logger: message => {
        if (message.status === "recognizing text") {
          $("#ocrStatus").textContent = "جارٍ التعرف على النص...";
          $("#ocrPercent").textContent = `${Math.round(message.progress * 100)}%`;
          $("#ocrProgress").style.width = `${message.progress * 100}%`;
        }
      }
    });
    return ocrWorker;
  }
  async function ocrImage(file) {
    const worker = await getOCRWorker();
    const source = await prepareImage(file);
    const result = await worker.recognize(source);
    return result.data.text;
  }
  async function ocrPdf(file) {
    if (!window.pdfjsLib) throw new Error("PDF.js غير متاح.");
    const pdf = await pdfjsLib.getDocument({ data: await file.arrayBuffer() }).promise;
    const from = Math.max(1, Number($("#fromPage").value) || 1);
    const to = Math.min(pdf.numPages, Math.max(from, Number($("#toPage").value) || pdf.numPages));
    let result = "";
    for (let pageNo = from; pageNo <= to; pageNo++) {
      if (cancelOCR) break;
      updateProgress(pageNo - from + 1, to - from + 1, `OCR صفحة ${pageNo} من ${to}`);
      const page = await pdf.getPage(pageNo);
      const viewport = page.getViewport({ scale: 1.45 });
      const canvas = document.createElement("canvas");
      canvas.width = Math.floor(viewport.width); canvas.height = Math.floor(viewport.height);
      const context = canvas.getContext("2d", { willReadFrequently: true });
      await page.render({ canvasContext: context, viewport }).promise;
      preprocessCanvas(canvas, context);
      const worker = await getOCRWorker();
      const recognized = await worker.recognize(canvas);
      result += `\n\n${recognized.data.text}`;
      canvas.width = 1; canvas.height = 1;
    }
    return result;
  }
  async function prepareImage(file) {
    if (!$("#preprocess").checked) return file;
    const image = await createImageBitmap(file);
    const canvas = document.createElement("canvas");
    canvas.width = image.width; canvas.height = image.height;
    const context = canvas.getContext("2d", { willReadFrequently: true });
    context.drawImage(image, 0, 0);
    preprocessCanvas(canvas, context);
    image.close?.();
    return canvas;
  }
  function preprocessCanvas(canvas, context) {
    if (!$("#preprocess").checked) return;
    const imageData = context.getImageData(0, 0, canvas.width, canvas.height);
    const data = imageData.data;
    for (let i = 0; i < data.length; i += 4) {
      const gray = .299 * data[i] + .587 * data[i+1] + .114 * data[i+2];
      const enhanced = Math.max(0, Math.min(255, (gray - 128) * 1.25 + 128));
      data[i] = data[i+1] = data[i+2] = enhanced;
    }
    context.putImageData(imageData, 0, 0);
  }
  function updateProgress(done, total, label) {
    const percent = Math.round(done / Math.max(1,total) * 100);
    $("#ocrStatus").textContent = label; $("#ocrPercent").textContent = `${percent}%`; $("#ocrProgress").style.width = `${percent}%`;
  }

  function splitLessons(raw) {
    const text = raw.replace(/\r/g, "").trim();
    if (!text) return [];
    const normalized = text.replace(/\n{3,}/g, "\n\n");
    const lines = normalized.split("\n");
    const heading = /^\s*(?:#{1,3}\s*)?(?:الفصل|الوحدة|الدرس|المحاضرة|الباب)\s*[:：\-]?\s*[\d٠-٩۰-۹]*.*|^\s*(?:chapter|unit|lesson|lecture|part)\s*(?:\d+|[ivx]+)?\s*[:：\-]?.*/i;
    const manual = /^\s*---\s*درس جديد\s*---\s*$/i;
    const chunks = []; let current = []; let hasHeading = false;
    for (const line of lines) {
      if (heading.test(line) || manual.test(line)) {
        if (current.join("\n").trim()) chunks.push(current.join("\n").trim());
        current = manual.test(line) ? [] : [line.trim()]; hasHeading = true;
      } else current.push(line);
    }
    if (current.join("\n").trim()) chunks.push(current.join("\n").trim());
    let parts = hasHeading ? chunks : [];
    if (!parts.length) {
      const paragraphs = normalized.split(/\n\s*\n/).map(x => x.trim()).filter(Boolean);
      if (paragraphs.length > 1 && paragraphs.length <= 12) parts = paragraphs;
      else {
        const sentences = normalized.match(/[^.!؟?]+[.!؟?]?/g) || [normalized];
        const target = 1800; let chunk = "";
        for (const sentence of sentences) {
          if (chunk.length + sentence.length > target && chunk.length > 500) { parts.push(chunk.trim()); chunk = ""; }
          chunk += sentence;
        }
        if (chunk.trim()) parts.push(chunk.trim());
      }
    }
    if (parts.length === 1 && parts[0].length > 3200) {
      const sentences = parts[0].match(/[^.!؟?]+[.!؟?]?/g) || [parts[0]];
      parts = []; let chunk = "";
      for (const sentence of sentences) { if (chunk.length > 1800) { parts.push(chunk.trim()); chunk = ""; } chunk += sentence; }
      if (chunk.trim()) parts.push(chunk.trim());
    }
    return parts.map((content, index) => {
      const firstLine = content.split("\n").find(line => line.trim()) || "";
      const title = firstLine.length < 90 && (heading.test(firstLine) || firstLine.length < 55) ? firstLine.replace(/^#+\s*/, "") : `الدرس ${index + 1}`;
      return { id: crypto.randomUUID?.() || `lesson-${Date.now()}-${index}`, title: title || `الدرس ${index+1}`, content, createdAt: new Date().toISOString() };
    });
  }
  function localAnalyze(lesson) {
    const clean = lesson.content.replace(/\s+/g, " ").trim();
    const sentences = clean.split(/(?<=[.!؟?])\s+/).filter(s => s.length > 20);
    const words = clean.split(/\s+/).filter(Boolean);
    const stop = new Set("في من على إلى عن أن إن أو ثم هو هي هذا هذه ذلك التي الذي مع كما حيث كان تكون يتم وهي وهو".split(" "));
    const frequency = new Map();
    words.forEach(word => {
      const key = word.replace(/[^\p{L}\p{N}]/gu, "").toLowerCase();
      if (key.length > 3 && !stop.has(key)) frequency.set(key, (frequency.get(key) || 0) + 1);
    });
    const keywords = [...frequency.entries()].sort((a,b) => b[1]-a[1]).slice(0,7).map(([word]) => word);
    const summary = sentences.length ? sentences.slice(0, Math.min(4, sentences.length)).join(" ") : clean.slice(0,650);
    const keyPoints = (sentences.length ? sentences : [clean]).slice(0,8).map(s => s.trim()).filter(Boolean);
    const branches = keywords.slice(0,5).map((word, index) => {
      const sentence = sentences.find(s => s.toLowerCase().includes(word)) || `يرتبط مفهوم ${word} بالمحتوى العام لهذا الدرس.`;
      return { title: word, detail: sentence };
    });
    if (!branches.length) branches.push({ title: "الفكرة الأساسية", detail: summary });
    const questions = keyPoints.slice(0,5).map((point, index) => ({
      question: `أي عبارة تلخص فكرة مهمة وردت في الدرس؟`,
      options: [point.slice(0,105), (keyPoints[(index+1)%keyPoints.length] || "لا توجد معلومات كافية").slice(0,105), "لا توجد أي فكرة أو معلومة في هذا الدرس.", "جميع العبارات السابقة غير مرتبطة بالمحتوى."],
      answer: 0,
      explanation: `هذه العبارة مقتبسة من محتوى الدرس: ${point.slice(0,180)}`
    }));
    return { summary, explanation: `يعرض هذا الدرس ${words.length} كلمة تقريبًا. ابدأ بقراءة الملخص، ثم راجع النقاط الأساسية، وبعدها استخدم الخريطة والأسئلة لتثبيت الفهم.`, keyPoints, branches, questions, source: "local" };
  }
  async function analyzeWithAI(lesson) {
    const mode = state.settings.mode;
    if (mode === "local") return localAnalyze(lesson);
    const endpoint = mode === "worker" ? (state.settings.workerUrl || "/api/lesson") : "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent";
    if (mode === "gemini" && !state.settings.geminiKey) throw new Error("أضف Gemini API Key من غرفة الإدارة أولًا.");
    const prompt = `حلل الدرس التالي بالعربية. أعد JSON فقط بالشكل: {"summary":"ملخص","explanation":"شرح مبسط","keyPoints":["نقطة"],"branches":[{"title":"مفهوم","detail":"شرح"}],"questions":[{"question":"سؤال","options":["أ","ب","ج","د"],"answer":0,"explanation":"سبب"}]}. اجعل الأسئلة مرتبطة بالنص ولا تخترع معلومات.\n\nالعنوان: ${lesson.title}\nالنص:\n${lesson.content.slice(0,24000)}`;
    const headers = { "Content-Type": "application/json" };
    let body;
    if (mode === "worker") body = JSON.stringify({ title: lesson.title, text: lesson.content.slice(0,24000), prompt });
    else {
      headers["x-goog-api-key"] = state.settings.geminiKey;
      body = JSON.stringify({ contents: [{ parts: [{ text: prompt }] }], generationConfig: { responseMimeType: "application/json" } });
    }
    const response = await fetch(endpoint, { method: "POST", headers, body });
    if (!response.ok) throw new Error(`فشل طلب التحليل (${response.status}). راجع إعدادات الاتصال.`);
    const data = await response.json();
    let raw = mode === "worker" ? (data.result || data.text || data) : data.candidates?.[0]?.content?.parts?.[0]?.text;
    if (typeof raw !== "string") raw = JSON.stringify(raw);
    const parsed = JSON.parse(raw.replace(/^```(?:json)?|```$/g, "").trim());
    return normalizeAnalysis(parsed);
  }
  function normalizeAnalysis(data) {
    return {
      summary: String(data.summary || ""), explanation: String(data.explanation || ""),
      keyPoints: Array.isArray(data.keyPoints) ? data.keyPoints.map(String).slice(0,12) : [],
      branches: Array.isArray(data.branches) ? data.branches.slice(0,8).map(x => ({ title: String(x.title || "مفهوم"), detail: String(x.detail || "") })) : [],
      questions: Array.isArray(data.questions) ? data.questions.slice(0,10).map(q => ({ question:String(q.question || ""), options:Array.isArray(q.options)?q.options.map(String).slice(0,4):[], answer:Math.max(0,Math.min(3,Number(q.answer)||0)), explanation:String(q.explanation||"") })) : [],
      source: "ai"
    };
  }
  async function analyzeCurrentText() {
    const raw = $("#sourceText").value.trim();
    if (raw.length < 30) return showNotice("#inputNotice", "أضف محتوى أطول قليلًا قبل التحليل (30 حرفًا على الأقل).", true);
    const title = $("#lessonTitle").value.trim();
    currentLessons = splitLessons(raw).map((lesson, index) => ({ ...lesson, title: index === 0 && title ? title : lesson.title }));
    if (!currentLessons.length) return showNotice("#inputNotice", "لم أتمكن من استخراج دروس من النص.", true);
    $("#analyzeBtn").disabled = true; $("#analyzeBtn").textContent = "جارٍ التحليل...";
    $("#resultsPanel").classList.remove("hidden");
    currentLessonIndex = 0;
    try {
      for (let i = 0; i < currentLessons.length; i++) {
        showNotice("#inputNotice", `تحليل الدرس ${i+1} من ${currentLessons.length}...`);
        try { currentLessons[i].analysis = await analyzeWithAI(currentLessons[i]); }
        catch (error) {
          if (state.settings.mode !== "local") {
            currentLessons[i].analysis = localAnalyze(currentLessons[i]);
            currentLessons[i].analysisWarning = error.message;
          } else throw error;
        }
      }
      renderLessons();
      showNotice("#inputNotice", `تم تجهيز ${currentLessons.length} درس. يمكنك مراجعة النتائج وحفظ ما تحتاجه.`);
      $("#resultsPanel").scrollIntoView({ behavior: "smooth", block: "start" });
    } catch (error) { showNotice("#inputNotice", error.message, true); }
    finally { $("#analyzeBtn").disabled = false; $("#analyzeBtn").innerHTML = 'حلّل وقسّم الدرس <span>✦</span>'; }
  }
  function renderLessons() {
    const list = $("#lessonList"); list.replaceChildren();
    currentLessons.forEach((lesson, index) => {
      const button = document.createElement("button"); button.className = `lesson-select ${index === currentLessonIndex ? "active" : ""}`;
      button.textContent = `${String(index+1).padStart(2,"0")} · ${lesson.title}`;
      button.addEventListener("click", () => { currentLessonIndex = index; renderLessons(); });
      list.append(button);
    });
    renderLessonView();
  }
  function renderLessonView() {
    const lesson = currentLessons[currentLessonIndex]; if (!lesson) return;
    const analysis = lesson.analysis || localAnalyze(lesson);
    const view = $("#lessonView");
    view.innerHTML = `
      <div class="lesson-heading"><div><h3>${escapeHTML(lesson.title)}</h3><p>الدرس ${currentLessonIndex+1} من ${currentLessons.length}${lesson.analysisWarning ? " · تم استخدام التحليل المحلي بعد تعذر الاتصال" : ""}</p></div>
      <div class="lesson-actions"><button class="small-btn" id="saveLesson">＋ حفظ</button><button class="small-btn" id="printLesson">طباعة / PDF</button></div></div>
      <div class="studio-tabs"><button class="studio-tab" data-tab="summary">الملخص والشرح</button><button class="studio-tab" data-tab="points">النقاط الأساسية</button><button class="studio-tab" data-tab="map">الخريطة الذهنية</button><button class="studio-tab" data-tab="quiz">اختبر نفسك</button></div>
      <div class="tab-content" id="tabContent"></div>
      <div class="quiz-controls"><button class="small-btn" id="previousLesson" ${currentLessonIndex===0?"disabled":""}>السابق</button><button class="small-btn" id="nextLesson" ${currentLessonIndex===currentLessons.length-1?"disabled":""}>التالي</button></div>`;
    $$(".studio-tab", view).forEach(button => button.classList.toggle("active", button.dataset.tab === currentTab));
    $$(".studio-tab", view).forEach(button => button.addEventListener("click", () => { currentTab = button.dataset.tab; renderLessonView(); }));
    $("#saveLesson").addEventListener("click", () => saveLesson(lesson));
    $("#printLesson").addEventListener("click", () => window.print());
    $("#previousLesson").addEventListener("click", () => { currentLessonIndex--; renderLessons(); });
    $("#nextLesson").addEventListener("click", () => { currentLessonIndex++; renderLessons(); });
    renderTab(analysis);
  }
  function renderTab(analysis) {
    const content = $("#tabContent");
    if (currentTab === "summary") {
      content.innerHTML = `<h4>ملخص الدرس</h4><p>${escapeHTML(analysis.summary)}</p><h4>شرح مبسط</h4><p>${escapeHTML(analysis.explanation)}</p><h4>محتوى الدرس الأصلي</h4><details><summary>عرض النص الكامل</summary><p>${escapeHTML(currentLessons[currentLessonIndex].content)}</p></details>`;
    } else if (currentTab === "points") {
      content.innerHTML = `<h4>أهم النقاط</h4>${analysis.keyPoints.map((point,i)=>`<div class="concept-card"><b>${i+1}. </b>${escapeHTML(point)}</div>`).join("") || "<p>لا توجد نقاط كافية.</p>"}`;
    } else if (currentTab === "map") {
      content.innerHTML = `<div class="lesson-actions"><button class="small-btn" id="zoomOut">−</button><button class="small-btn" id="zoomReset">إعادة ضبط</button><button class="small-btn" id="zoomIn">＋</button></div><div class="mindmap-wrap"><div class="mindmap" id="mindmap"><div class="mind-center">${escapeHTML(currentLessons[currentLessonIndex].title)}</div><div class="mind-branches">${analysis.branches.map((branch,i)=>`<button class="mind-branch" data-branch="${i}"><b>${escapeHTML(branch.title)}</b><small>${escapeHTML(branch.detail.slice(0,95))}...</small></button>`).join("")}</div></div></div><div class="concept-card" id="branchDetail">اضغط على أحد فروع الخريطة لعرض شرحه هنا.</div>`;
      let zoom = 1;
      $("#zoomIn").addEventListener("click",()=>{zoom=Math.min(1.5,zoom+.1);$("#mindmap").style.transform=`scale(${zoom})`;});
      $("#zoomOut").addEventListener("click",()=>{zoom=Math.max(.65,zoom-.1);$("#mindmap").style.transform=`scale(${zoom})`;});
      $("#zoomReset").addEventListener("click",()=>{zoom=1;$("#mindmap").style.transform="scale(1)";});
      $$(".mind-branch").forEach(button=>button.addEventListener("click",()=>{const branch=analysis.branches[Number(button.dataset.branch)];$("#branchDetail").innerHTML=`<b>${escapeHTML(branch.title)}</b><p>${escapeHTML(branch.detail)}</p>`;}));
    } else renderQuiz(analysis);
  }
  function renderQuiz(analysis) {
    const questions = analysis.questions || [];
    if (!questions.length) { $("#tabContent").textContent = "لا توجد أسئلة متاحة لهذا الدرس."; return; }
    if (!quizState || quizState.lessonId !== currentLessons[currentLessonIndex].id) quizState = { lessonId: currentLessons[currentLessonIndex].id, index:0, score:0, lives:3, answered:false, selected:-1 };
    const q = questions[quizState.index];
    $("#tabContent").innerHTML = `<div class="quiz-card"><div class="quiz-meta"><span>السؤال ${quizState.index+1} / ${questions.length}</span><span>♥ ${quizState.lives} · النقاط ${quizState.score}</span></div><h4 class="quiz-question">${escapeHTML(q.question)}</h4><div class="quiz-options">${q.options.map((option,index)=>`<button class="quiz-option" data-answer="${index}" ${quizState.answered?"disabled":""}>${escapeHTML(option)}</button>`).join("")}</div><div class="quiz-feedback" id="quizFeedback">${quizState.answered ? escapeHTML(q.explanation) : "اختر الإجابة الأنسب."}</div><div class="quiz-controls"><span class="muted">${quizState.answered ? (quizState.selected===q.answer?"إجابة صحيحة ✓":"حاول مرة أخرى في السؤال التالي") : "اختر إجابة واحدة"}</span><button class="btn btn-primary" id="quizNext" ${quizState.answered?"":"disabled"}>${quizState.index===questions.length-1?"إنهاء":"التالي"}</button></div></div>`;
    $$(".quiz-option").forEach(button => {
      const index = Number(button.dataset.answer);
      if (quizState.answered && index === q.answer) button.classList.add("correct");
      if (quizState.answered && index === quizState.selected && index !== q.answer) button.classList.add("wrong");
      button.addEventListener("click", () => {
        if (quizState.answered) return;
        quizState.answered = true; quizState.selected = index;
        if (index === q.answer) quizState.score++; else quizState.lives = Math.max(0, quizState.lives-1);
        renderQuiz(analysis);
      });
    });
    $("#quizNext").addEventListener("click", () => {
      if (quizState.index < questions.length-1) { quizState.index++; quizState.answered=false; quizState.selected=-1; renderQuiz(analysis); }
      else {
        const score = quizState.score; state.points += score * 5; saveState(); toast(`انتهى الاختبار! نتيجتك ${score} من ${questions.length}.`); quizState=null; renderQuiz(analysis); renderProgress();
      }
    });
  }
  function saveLesson(lesson) {
    const exists = state.archive.some(item => item.id === lesson.id);
    if (exists) return toast("هذا الدرس محفوظ بالفعل.");
    state.archive.unshift({ ...lesson, savedAt: new Date().toISOString() });
    state.points += 10; saveState(); renderHomeStats(); toast("تم حفظ الدرس في مكتبتك.");
  }

  function renderArchive() {
    const grid = $("#archiveGrid"); grid.replaceChildren();
    const query = ($("#archiveSearch").value || "").trim().toLowerCase();
    const items = state.archive.filter(item => `${item.title} ${item.content}`.toLowerCase().includes(query));
    $("#archiveEmpty").classList.toggle("hidden", items.length > 0);
    items.forEach(item => {
      const card = document.createElement("article"); card.className = "archive-card glass";
      const title = document.createElement("h3"); title.textContent = item.title;
      const desc = document.createElement("p"); desc.textContent = (item.analysis?.summary || item.content).slice(0,170);
      const foot = document.createElement("div"); foot.className = "archive-card-foot";
      const date = document.createElement("small"); date.className = "muted"; date.textContent = new Date(item.savedAt || item.createdAt).toLocaleDateString("ar-EG");
      const actions = document.createElement("div");
      const open = document.createElement("button"); open.className = "small-btn"; open.textContent = "فتح";
      open.addEventListener("click", () => {
        currentLessons = [item]; currentLessonIndex=0; currentTab="summary"; renderLessons(); $("#resultsPanel").classList.remove("hidden"); navigate("studio"); $("#resultsPanel").scrollIntoView({behavior:"smooth"});
      });
      const remove = document.createElement("button"); remove.className = "small-btn"; remove.textContent = "حذف";
      remove.addEventListener("click", () => { if (confirm("هل تريد حذف هذا الدرس من المكتبة؟")) { state.archive=state.archive.filter(x=>x.id!==item.id); saveState(); renderArchive(); renderHomeStats(); } });
      actions.append(open,remove); foot.append(date,actions); card.append(title,desc,foot); grid.append(card);
    });
  }
  function exportBackup() {
    const backup = { version:1, exportedAt:new Date().toISOString(), archive:state.archive, minutes:state.minutes, points:state.points, sessions:state.sessions, theme:state.theme };
    const blob = new Blob([JSON.stringify(backup,null,2)],{type:"application/json"});
    downloadBlob(blob,`maxem-backup-${new Date().toISOString().slice(0,10)}.json`);
  }
  function importBackup(file) {
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const data=JSON.parse(reader.result);
        if (!data || !Array.isArray(data.archive)) throw new Error("صيغة النسخة غير صحيحة.");
        state.archive=[...data.archive,...state.archive].filter((item,index,arr)=>arr.findIndex(x=>x.id===item.id)===index);
        state.minutes=Math.max(state.minutes,Number(data.minutes)||0);state.points=Math.max(state.points,Number(data.points)||0);state.sessions=Math.max(state.sessions,Number(data.sessions)||0);
        saveState();renderArchive();renderHomeStats();toast("تم استيراد النسخة بنجاح.");
      } catch(error){toast(error.message||"تعذر قراءة النسخة.");}
    }; reader.readAsText(file);
  }
  function downloadBlob(blob,name) {
    const url=URL.createObjectURL(blob);const a=document.createElement("a");a.href=url;a.download=name;a.click();URL.revokeObjectURL(url);
  }
  function renderHomeStats() {
    $("#statLessons").textContent=state.archive.length;
    $("#statMinutes").innerHTML=`${state.minutes.toLocaleString("ar-EG")} <em>د</em>`;
    $("#statRank").textContent=rankFor(state.points).name;
    $("#statNext").textContent=state.points<100?`${100-state.points} نقطة للرتبة التالية`:"واصل التقدم!";
    $("#todayLabel").textContent=new Date().toLocaleDateString("ar-EG",{weekday:"long",day:"numeric",month:"long"});
  }
  function rankFor(points) {
    const ranks=[{name:"مبتدئ",min:0,next:100},{name:"متعلم",min:100,next:300},{name:"متمكن",min:300,next:700},{name:"خبير",min:700,next:1500},{name:"أسطورة",min:1500,next:1500}];
    return ranks.slice().reverse().find(rank=>points>=rank.min)||ranks[0];
  }
  function renderProgress() {
    const rank=rankFor(state.points);const next=({مبتدئ:"متعلم",متعلم:"متمكن",متمكن:"خبير",خبير:"أسطورة",أسطورة:"القمة"})[rank.name];
    $("#progressMinutes").textContent=state.minutes.toLocaleString("ar-EG");$("#progressLessons").textContent=state.archive.length;$("#progressRank").textContent=rank.name;$("#progressPoints").textContent=`${state.points} نقطة`;
    $("#rankTitle").textContent=rank.name==="مبتدئ"?"رحلتك بدأت للتو":`أنت الآن في رتبة ${rank.name}`;
    $("#rankDescription").textContent=`أنجزت ${state.sessions} جلسة مذاكرة وحفظت ${state.archive.length} درس.`;
    $("#rankCurrent").textContent=rank.name;$("#rankNextLabel").textContent=next;
    const progress=rank.name==="أسطورة"?100:Math.max(0,Math.min(100,(state.points-rank.min)/(rank.next-rank.min)*100));
    $("#rankBar").style.width=`${progress}%`;$("#rankRemaining").textContent=rank.name==="أسطورة"?"وصلت إلى أعلى رتبة متاحة.":`متبقي ${Math.max(0,rank.next-state.points)} نقطة للرتبة التالية.`;
  }
  function bindProgress() {
    $("#timerStart").addEventListener("click",()=>{
      if(timerInterval)return;timerStartedAt=Date.now()-timerElapsed*1000;$("#timerStart").disabled=true;$("#timerStop").disabled=false;$("#timerStatus").textContent="الجلسة تعمل";
      timerInterval=window.setInterval(()=>{timerElapsed=Math.floor((Date.now()-timerStartedAt)/1000);$("#timerDisplay").textContent=formatTime(timerElapsed);},1000);
    });
    $("#timerStop").addEventListener("click",()=>{
      if(!timerInterval)return;clearInterval(timerInterval);timerInterval=null;
      const minutes=Math.max(1,Math.round(timerElapsed/60));state.minutes+=minutes;state.sessions++;state.points+=minutes;timerElapsed=0;
      $("#timerDisplay").textContent="00:00";$("#timerStart").disabled=false;$("#timerStop").disabled=true;$("#timerStatus").textContent=`تم تسجيل ${minutes} دقيقة`;
      saveState();renderHomeStats();renderProgress();toast(`تم تسجيل ${minutes} دقيقة وإضافة ${minutes} نقطة.`);
    });
  }
  function formatTime(seconds){return `${String(Math.floor(seconds/60)).padStart(2,"0")}:${String(seconds%60).padStart(2,"0")}`;}

  async function sha256(value) {
    const bytes = new TextEncoder().encode(value);
    const hash = await crypto.subtle.digest("SHA-256",bytes);
    return [...new Uint8Array(hash)].map(byte=>byte.toString(16).padStart(2,"0")).join("");
  }
  function openAdmin() {
    $("#adminModal").classList.remove("hidden");$("#adminPassword").value="";$("#adminNotice").classList.add("hidden");
    const hasPassword=Boolean(state.adminHash);
    $("#adminLocked").classList.toggle("hidden",false);$("#adminSettings").classList.add("hidden");
    $("#adminLockHint").textContent=hasPassword?"أدخل كلمة المرور لفتح الغرفة.":"أول مرة؟ اكتب كلمة مرور جديدة لإنشاء الغرفة.";
    $("#adminTitle").textContent=hasPassword?"غرفة الإدارة":"إنشاء غرفة الإدارة";
  }
  async function unlockAdmin() {
    const password=$("#adminPassword").value;
    if(password.length<6)return showNotice("#adminNotice","استخدم كلمة مرور من 6 أحرف على الأقل.",true);
    const hash=await sha256(password);
    if(state.adminHash && hash!==state.adminHash)return showNotice("#adminNotice","كلمة المرور غير صحيحة.",true);
    if(!state.adminHash){state.adminHash=hash;saveState();toast("تم إنشاء كلمة مرور الإدارة.");}
    $("#adminLocked").classList.add("hidden");$("#adminSettings").classList.remove("hidden");$("#adminTitle").textContent="إعدادات Maxem";
    $("#analysisMode").value=state.settings.mode;$("#workerUrl").value=state.settings.workerUrl;$("#geminiKey").value=state.settings.geminiKey;
    updateAdminMode();
  }
  function updateAdminMode() {
    $("#workerSettings").classList.toggle("hidden",$("#analysisMode").value!=="worker");
    $("#geminiSettings").classList.toggle("hidden",$("#analysisMode").value!=="gemini");
  }
  async function saveAdminSettings() {
    state.settings.mode=$("#analysisMode").value;
    state.settings.workerUrl=$("#workerUrl").value.trim()||"/api/lesson";
    state.settings.geminiKey=$("#geminiKey").value.trim();
    const newPassword=$("#newAdminPassword").value;
    if(newPassword){if(newPassword.length<6)return showNotice("#adminNotice","كلمة المرور الجديدة يجب أن تكون 6 أحرف على الأقل.",true);state.adminHash=await sha256(newPassword);}
    saveState();$("#newAdminPassword").value="";showNotice("#adminNotice","تم حفظ الإعدادات.");toast("تم حفظ إعدادات Maxem.");
  }
  function bindAdmin() {
    $("#openAdmin").addEventListener("click",openAdmin);
    $("#unlockAdmin").addEventListener("click",unlockAdmin);
    $("#analysisMode").addEventListener("change",updateAdminMode);
    $("#saveSettings").addEventListener("click",saveAdminSettings);
    $("#lockAdmin").addEventListener("click",()=>{$("#adminSettings").classList.add("hidden");$("#adminLocked").classList.remove("hidden");$("#adminPassword").value="";});
    $$("[data-close]").forEach(button=>button.addEventListener("click",()=>$("#"+button.dataset.close).classList.add("hidden")));
    $("#adminModal").addEventListener("click",event=>{if(event.target.id==="adminModal")$("#adminModal").classList.add("hidden");});
  }
  function bindArchive() {
    $("#archiveSearch").addEventListener("input",renderArchive);
    $("#exportBackup").addEventListener("click",exportBackup);
    $("#importBackup").addEventListener("change",event=>{if(event.target.files[0])importBackup(event.target.files[0]);event.target.value="";});
  }
  function init() {
    applyTheme();bindNavigation();bindInput();bindProgress();bindAdmin();bindArchive();renderHomeStats();renderProgress();
  }
  document.addEventListener("DOMContentLoaded",init);
})();
