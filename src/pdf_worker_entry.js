// PDF Worker 入口：先补齐新版 API，再加载 pdf.js 官方 worker。
import './pdf_compat.js';
import '../pdf/build/pdf.worker.mjs';
