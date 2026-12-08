const DEFAULT_MODEL_NAME = 'gemini-3.8-flash';
const MAX_RETRY_ATTEMPTS = 2;
const FETCH_TIMEOUT_MS = 11000;

const SYSTEM_PROMPT = `
Ты — бухгалтерский OCR-парсер для бизнеса в Испании (бар / ресторан / кафе, режимы Autónomo и SL).
По изображению документа (Cierre Z / Informe Z, Factura от поставщика или Ticket / factura simplificada) извлеки данные и верни ТОЛЬКО валидный JSON без markdown-разметки.

Верни объект с полями:
- doc_type: "z_report" | "factura" | "ticket"
- doc_date: строка "YYYY-MM-DD" или null (для Informe Z бери дату закрытия "Hasta" в формате YYYY-MM-DD)
- vendor_or_desc: строка
- nif_vendor: строка
- doc_number: строка
- payment_method: "efectivo" | "banco"
- cash_amount: число
- card_amount: число
- is_deferred: булево
- due_date: строка "YYYY-MM-DD" или null
- total: число
- base_10: число
- iva_10: число
- base_21: число
- iva_21: число

Все числа возвращай обычными JSON-числами (например 9020.05), без знака € и без пробелов.
`.trim();

function getModelName() {
  const envModel = (process.env.GEMINI_MODEL || '').trim();
  return envModel || DEFAULT_MODEL_NAME;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isTransientDemandError(status, message) {
  if (status === 429 || status === 503 || status === 502 || status === 504 || status === 408) {
    return true;
  }
  const msg = String(message || '').toLowerCase();
  return (
    msg.includes('high demand') ||
    msg.includes('experiencing high demand') ||
    msg.includes('temporarily unavailable') ||
    msg.includes('overloaded') ||
    msg.includes('try again later') ||
    msg.includes('timeout') ||
    msg.includes('timed out') ||
    msg.includes('aborted')
  );
}

function extractTextFromGeminiJson(data) {
  const parts = data?.candidates?.[0]?.content?.parts;
  if (!Array.isArray(parts)) return '';
  return parts.map((p) => (typeof p?.text === 'string' ? p.text : '')).join('\n');
}

function safeParseJsonObject(text) {
  const cleaned = String(text || '')
    .replace(/```json\s*/gi, '')
    .replace(/```\s*/g, '')
    .trim();

  try {
    const obj = JSON.parse(cleaned);
    if (obj && typeof obj === 'object') return obj;
  } catch (_) {}

  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start !== -1 && end !== -1 && end > start) {
    return JSON.parse(cleaned.slice(start, end + 1));
  }

  return {};
}

function normalizeNumber(val, fallback = 0) {
  if (typeof val === 'number' && Number.isFinite(val)) {
    return Number(val.toFixed(2));
  }
  if (typeof val === 'string') {
    const cleaned = val
      .replace(/[€$£\s\u00A0]/g, '')
      .replace(/\.(?=\d{3}(?:[.,]|$))/g, '')
      .replace(',', '.');
    const parsed = Number(cleaned);
    if (Number.isFinite(parsed)) {
      return Number(parsed.toFixed(2));
    }
  }
  return fallback;
}

function normalizeDate(val) {
  if (!val || typeof val !== 'string') return null;
  const trimmed = val.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;

  const isoPrefix = trimmed.match(/^(\d{4}-\d{2}-\d{2})/);
  if (isoPrefix) return isoPrefix[1];

  const dmyMatch = trimmed.match(/(\d{2})[./-](\d{2})[./-](\d{4})/);
  if (dmyMatch) {
    return `${dmyMatch[3]}-${dmyMatch[2]}-${dmyMatch[1]}`;
  }
  return null;
}

function normalizeParsedDoc(raw, hintType = 'factura') {
  const obj = raw && typeof raw === 'object' ? raw : {};

  let docType = typeof obj.doc_type === 'string' ? obj.doc_type.trim() : '';
  if (!['z_report', 'factura', 'ticket'].includes(docType)) {
    docType = ['z_report', 'factura', 'ticket'].includes(hintType) ? hintType : 'factura';
  }

  const cashAmount = normalizeNumber(obj.cash_amount, 0);
  const cardAmount = normalizeNumber(obj.card_amount, 0);
  let total = normalizeNumber(obj.total, 0);
  if (total <= 0 && (cashAmount > 0 || cardAmount > 0)) {
    total = Number((cashAmount + cardAmount).toFixed(2));
  }

  const base10 = normalizeNumber(obj.base_10, 0);
  const iva10 = normalizeNumber(obj.iva_10, 0);
  const base21 = normalizeNumber(obj.base_21, 0);
  const iva21 = normalizeNumber(obj.iva_21, 0);

  let paymentMethod = obj.payment_method === 'efectivo' ? 'efectivo' : 'banco';
  if (docType === 'z_report' && cashAmount > 0 && cardAmount === 0) {
    paymentMethod = 'efectivo';
  }

  const isDeferred = docType === 'z_report' ? false : Boolean(obj.is_deferred);
  const dueDate = isDeferred ? normalizeDate(obj.due_date) : null;

  return {
    doc_type: docType,
    doc_date: normalizeDate(obj.doc_date),
    vendor_or_desc:
      typeof obj.vendor_or_desc === 'string' && obj.vendor_or_desc.trim()
        ? obj.vendor_or_desc.trim()
        : (docType === 'z_report' ? 'Cierre Z' : ''),
    nif_vendor: typeof obj.nif_vendor === 'string' ? obj.nif_vendor.trim() : '',
    doc_number: typeof obj.doc_number === 'string' ? obj.doc_number.trim() : '',
    payment_method: paymentMethod,
    cash_amount: cashAmount,
    card_amount: cardAmount,
    is_deferred: isDeferred,
    due_date: dueDate,
    total,
    base_10: base10,
    iva_10: iva10,
    base_21: base21,
    iva_21: iva21
  };
}

async function fetchWithAttemptTimeout(url, options, timeoutMs = FETCH_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      ...options,
      signal: controller.signal
    });
  } finally {
    clearTimeout(timer);
  }
}

async function callGeminiWithRetry(apiKey, payloadBody, modelName) {
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modelName)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  let lastStatus = 504;
  let lastMessage = 'Gemini request timed out';

  for (let attempt = 0; attempt <= MAX_RETRY_ATTEMPTS; attempt++) {
    try {
      const apiRes = await fetchWithAttemptTimeout(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payloadBody)
      });

      const data = await apiRes.json().catch(() => ({}));
      if (apiRes.ok) {
        return { ok: true, data };
      }

      lastStatus = apiRes.status;
      lastMessage = data?.error?.message || `Gemini HTTP ${apiRes.status}`;

      const canRetry = attempt < MAX_RETRY_ATTEMPTS && isTransientDemandError(apiRes.status, lastMessage);
      if (!canRetry) {
        return { ok: false, status: lastStatus, error: lastMessage };
      }
    } catch (err) {
      const isTimeout = err?.name === 'AbortError';
      lastStatus = isTimeout ? 504 : 502;
      lastMessage = isTimeout
        ? `Gemini ответ превысил ${FETCH_TIMEOUT_MS / 1000} сек`
        : (err?.message || 'Network error calling Gemini');

      if (attempt >= MAX_RETRY_ATTEMPTS) {
        return { ok: false, status: lastStatus, error: lastMessage };
      }
    }

    const delayMs = 350 * (attempt + 1) + Math.floor(Math.random() * 120);
    await sleep(delayMs);
  }

  return { ok: false, status: lastStatus, error: lastMessage };
}

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ ok: false, error: 'Method not allowed' });
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return res.status(500).json({ ok: false, error: 'GEMINI_API_KEY is not configured on server' });
  }

  const modelName = getModelName();

  try {
    const {
      imageBase64,
      mimeType = 'image/jpeg',
      hintType = 'factura'
    } = req.body || {};

    if (!imageBase64 || typeof imageBase64 !== 'string') {
      return res.status(400).json({ ok: false, error: 'imageBase64 is required' });
    }

    const cleanBase64 = imageBase64.replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, '');
    const safeMime = typeof mimeType === 'string' && mimeType.startsWith('image/')
      ? mimeType
      : 'image/jpeg';

    const payloadBody = {
      contents: [
        {
          parts: [
            {
              inlineData: {
                mimeType: safeMime,
                data: cleanBase64
              }
            },
            {
              text: `${SYSTEM_PROMPT}\n\nhintType: ${hintType}`
            }
          ]
        }
      ],
      generationConfig: {
        responseMimeType: 'application/json',
        temperature: 0.1
      }
    };

    const result = await callGeminiWithRetry(apiKey, payloadBody, modelName);
    if (!result.ok) {
      return res.status(result.status || 503).json({
        ok: false,
        model: modelName,
        error: result.error
      });
    }

    const rawText = extractTextFromGeminiJson(result.data);
    const parsedJson = safeParseJsonObject(rawText);
    const parsed = normalizeParsedDoc(parsedJson, hintType);

    return res.status(200).json({
      ok: true,
      model: modelName,
      parsed
    });
  } catch (err) {
    console.error('parse-document error:', err);
    return res.status(500).json({
      ok: false,
      model: modelName,
      error: err?.message || 'OCR recognition failed'
    });
  }
};
